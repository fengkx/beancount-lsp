# Checkpointed 增量 Beancheck 引擎设计文档

本文档总结 `beancount-lsp` 中基于通用两阶段检查点（Generic Two-Stage Checkpoints）的增量 `bean-check` 诊断与余额计算引擎的架构设计、实现原理、正确性保障、端到端管线优化以及性能实测结果。

## 1. 背景与瓶颈

在优化之前，每次编辑 Beancount 文件时，系统会经历以下高开销链路：

1. **全量求值**：`beancheck.py` 调用 Beancount 原生 `loader.load_file`（重新解析/合并、全量 booking、全量插件、全量校验）并调用 `realization.realize(entries)` 构建完整账户树。在 5.5 万条记录的账本上单次耗时约 `0.8–1.0 s`（浏览器 Pyodide WASM 下更高）。
2. **双次重复执行**：Node 和 Browser 端的 `BeancountManager` 在每次编辑时会先后触发一次 `mode='diagnostics'`（防抖 `250 ms`）和一次 `mode='full'`（防抖 `1200 ms`），等于每次修改把整个账本跑两遍（端到端约 `1.6–1.9 s`）。
3. **诊断层重复开销**：每次收到 `BeancountUpdate` 时，对所有打开文档重复发起 `workspace/configuration` 请求，并对未变更文档重新遍历 Tree-sitter AST。

核心洞察：**Beancount 的求值流水线（booking → 用户插件 → pad → balance → validation → 余额汇总）的两端本质上是按日期单调递增推进的状态机**。绝大多数日常编辑发生在账本尾部或单一文件，历史日期之前的 booking 与后置校验/余额状态完全不变。

同时，**引擎绝不硬编码任何第三方或用户插件逻辑**（例如 `check_commodity`、`fava_plugins.split_income`、`check_non_negative` 等），所有用户插件均通过 Beancount 原生接口执行，以保证零维护负担与任意自定义插件的 100% 兼容性。

---

## 2. 总体架构

本次优化由三层组成：

```text
编辑器改动
  │
  ▼
[LSP Server: Node / Browser BeancountManager]
  - 单次全量管线：合并 diagnostics + full 为单次 mode='full'（Node 150ms / Web 200ms）
  - 缓存失效通知：Node 通过 JSON-RPC beancheck/invalidate；Web 通过 worker sync/reset
  │
  ▼
[Python Engine: packages/lsp-client/pythonFiles/beancheck.py]
  ├─ 解析缓存层 (_ParsedFileRecord)
  │    按文件缓存 raw parse、预拆分 non_price / price、记录日期边界与 options 指纹
  │
  └─ 通用两阶段检查点增量引擎 (IncrementalLedgerEngine)
       ├─ builtin_only（无用户插件，仅内置 ops: documents / pad / balance）
       │    ├─ Fast Path 0: 无变更命中 (< 1 ms)
       │    ├─ Fast Path 1: 仅 Price / 不改行号注释变更 (~4 ms)
       │    └─ Fast Path 2: 检查点后缀恢复 (~6 ms)
       │
       ├─ two_stage（含任意用户/第三方插件，零硬编码）
       │    ├─ Stage 1: Booking 检查点增量恢复 (~3 ms)
       │    ├─ Stage 2: 防污染克隆 + 原生执行用户插件 (_run_user_plugins_native)
       │    └─ Stage 3: 对插件输出做精确 diff (_diff_entry_lists_exact) → Post 检查点恢复 (~3 ms)
       │
       └─ fallback: 结构性变更 / 非标准插件顺序 / option "documents" 全量回退
  │
  ▼
[LSP Server: DiagnosticsFeature]
  - 缓存 DiagnosticsConfig（配置变更失效）
  - 按 (uri, version, configKey, optionsRevision) 缓存本地 Tree-sitter 诊断
```

涉及核心文件：

- `packages/lsp-client/pythonFiles/beancheck.py`（`packages/lsp-server/src/node/beancheck.py` 为其符号链接）
- `packages/lsp-server/src/node/beancount-manager.ts`
- `packages/lsp-server/src/browser/beancount-manager.ts`
- `packages/lsp-server/src/common/features/diagnostics.ts`

---

## 3. 核心实现原理

### 3.1 文件级解析缓存与预拆分（`_ParsedFileRecord`）

每个 `.bean` 文件解析后缓存为 `_ParsedFileRecord`，包含：

- `version`：单调递增整数版本号，用于 O(1) 判定文件是否改动；
- `non_price_entries` / `price_entries`：解析时即完成拆分（大账本中 `Price` 条目常占 70% 以上，但不参与 booking/pad/balance）；
- `min_non_price_date` / `max_non_price_date`：用于后缀收集时跳过整个早于检查点的历史文件；
- `options_fingerprint`：排除无关元数据后对文件级 `options` 生成的稳定指纹。

#### Node 与 Web (Pyodide) 两种失效策略

| 运行环境                         | `stat_validate` | 缓存失效机制                                                                                                                    | 说明                                                                         |
| -------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Node 桌面端（`--rpc-stdio`）** | `True`          | 显式 `beancheck/invalidate` + `(st_ino, st_mtime_ns, st_size)` 双保险                                                           | 可感知外部进程直接改盘（如 `git checkout`）                                  |
| **VSCode Web（Pyodide WASM）**   | `False`         | `beancount-worker.ts` 在 `sync()` / `reset()` 中显式调用 `invalidate_incremental_parse_cache` / `clear_incremental_parse_cache` | 避免 Emscripten MEMFS 毫秒级 `Date.now()` `mtime` 在同毫秒等长覆写时发生碰撞 |

---

### 3.2 零拷贝写时复制库存（`_CowInventoryMap`）

在 350+ 账户、数十个检查点的账本上，若每个检查点都深拷贝全部 `Inventory`，冷启动会产生数万次 `Inventory.__copy__()` 调用。

`_CowInventoryMap` 继承自 `dict`（同时兼容 Beancount v2 与 v3）：

- 读取未修改账户时直接返回 `_base` 中的共享引用；
- 仅在某账户被写入（`__getitem__` 触发可变访问或 `__setitem__`）时才按需拷贝该账户的 `Inventory` 并记入 `_owned`；
- 在检查点边界调用 `commit_snapshot()`，**零拷贝**冻结成新的不可变快照字典，未变动的账户继续共享引用。

---

### 3.3 通用两阶段检查点（`_BookingCheckpoint` + `_PostCheckpoint`）

引擎将 Beancount 插件管线通过 `_split_plugin_pipeline` 自动划分为三段：

1. **前置内置 ops**：`beancount.ops.documents`（显式 `Document` 存在性校验）；
2. **中间用户插件（`middle_plugins`）**：所有非内置 ops 插件（含 Beancount 官方可选插件与任意第三方/自定义插件）；
3. **后置内置 ops（`post_ops`）**：`beancount.ops.pad`、`beancount.ops.balance`，随后是 `validation` 与余额/摘要提取。

基于此划分，引擎维护两套互相解耦的非均匀日期边界检查点（历史每 `400` 条 1 个，最后 `400` 条尾部窗口每 `50` 条 1 个；后缀重算超过 `150` 条时自动重建后缀检查点）：

- **Stage 1（`_BookingCheckpoint`）**：只保存 `booking` 阶段的账户库存快照与错误前缀。尾部编辑时仅对 `date >= cp.date` 的后缀条目调用原生 `booking_full._book`。
- **Stage 2（`_run_stage2_tracked` + `_run_user_plugins_native`，仅 `two_stage` 模式）**：
  - **零克隆写时追踪（`_TrackedDict` / `_TrackedList` / `_PluginInputList`）**：为缓存条目中的 `meta`、`postings`、`posting.meta` 与 `Open.currencies` 包装零读开销的追踪子类（读操作 100% 走 CPython 原生 C 路径），对其他任意包含可变容器字段的条目（如 `Custom.values` 或含嵌套容器的 `meta`）自动标记 `always_clone` 在入参前深克隆，并与 `tracked_prices` 维护预归并列表 `tracked_merged_entries`（尾部编辑仅二分切分并重排最后几十条，避免每次克隆/合并 5.5 万条条目）；
  - 仅在某个用户插件真正原地修改了条目容器时，将受污染条目剥离克隆给 Stage 3 并在 `finally` 中把缓存精准回滚至原状（对 `Custom` 或含嵌套可变值的元数据则直接按位深拷贝隔离；对 `copy.copy`/`copy.deepcopy` 自动返回原生 `dict`/`list`）；
  - 完全复用 Beancount 原生 `loader.run_transformations` 语义（含 `pythonpath` 注入、`ImportError`/`Exception` 转为 `LoadError`），且若插件未改动外层列表与 `meta` 则跳过冗余的 5.5 万条 `entries.sort`。
- **Stage 3（`_PostCheckpoint`，`builtin_only` 与 `two_stage` 共用）**：
  - 在 `two_stage` 下，将 Stage 2 输出的 `post_input_non_price` 与上次运行做保留 `Decimal` 精度的精确 diff（`_diff_entry_lists_exact`），未修改的历史条目直接通过对象地址 `a is b` 在 `< 1 ms` 内短路跳过，定位插件输出中的最小变更日期 `post_dirty_date`（若插件改变了 `options_map` 或增删了结构性指令则直接全量重建 Stage 3）；
  - 从安全后置检查点恢复 `pad`、`balance`、`validation`（活跃账户/已开账户/重复 balance/交易平衡校验）与增量余额视图（`own_cost_by_account`、`total_cost_by_account`、`formatted_accounts`、`formatted_pads`），绕过 `realization.realize` 并仅重算脏账户及其祖先。

### 3.4 瞬态分配期暂停循环 GC

由于缓存中常驻数十万个无环 AST 字典/元组，Stage 2 克隆与插件运行期间会产生大量短生命周期无环容器对象，触发 CPython 默认循环 GC（阈值 `(700, 10, 10)`）在单次评估内高频执行数百次 gen0–gen2 全堆扫描（实测单次可额外消耗 `110–200 ms`）。

`_evaluate_state` 在评估期间临时暂停循环 GC（`gc.disable()`，并在 `finally` 中恢复原状态）：CPython 引用计数仍会在临时对象离开作用域时立刻回收内存，同时消除了 `110–200 ms` 的无效 GC 抖动。

---

## 4. Beancount 正确性保障（7 道防线）

增量引擎的设计原则是：**只在数学上可证明与全量求值完全等价时走增量；任何可能改变全局语义的变化都立即回退检查点或触发全量重建。**

### 防线 1：严格日期边界切分

Beancount 同一天内的指令按固定优先级（`Open` → `Balance` → `Pad` → `Transaction` → `Close`）与行号排序。检查点严格落在 `entries[i].date > entries[i-1].date` 的跨日边界，不会拆散同一天的指令依赖。

### 防线 2：结构性指令、文件顺序与全局配置变更强制全量重建

- `_STRUCTURAL_TYPES = (Open, Close, Commodity, Document, Custom)`：任何结构性指令的新增、删除或修改均立即退出增量路径，走 `_build_full`。
- 任何文件的 `options_fingerprint`、`include` 产生的文件加载顺序 `file_order`（影响同日同行号条目 FIFO 排序）或主入口文件变化，同样强制全量重建。

### 防线 3：保留 `Decimal` 精度的条目比较（`_entry_equal_exact`）

Python 中 `Decimal('1.0') == Decimal('1.00')` 为 `True`，但 Beancount 会依据小数位数（`Decimal.as_tuple().exponent`）推导默认容差。`_compute_file_diff` 与 Stage 3 的 `_diff_entry_lists_exact` 统一使用 `_entry_equal_exact`，通过 `Decimal.as_tuple()` 精确比对全部数值，杜绝精度变更漏报不平衡。

### 防线 4：`Pad` 跨检查点检测与精确运行余额

`Pad` 指令可能跨数月甚至数年影响后续 `Balance`：

- **历史跨界检查**：缓存上次求值中每个 `Pad` 到其最晚触发 `Balance` 的区间 `straddling_pads`；若存在 `pad_date < cp_date` 且 `max_bal_date >= dirty_date`，自动将检查点继续往前退到该 `Pad` 之前。
- **新跨界检查**：检查点记录未满足的 `unfulfilled_pads`；若新后缀中出现对应账户的 `Balance`（在被更新的 `Pad` 覆盖之前），同样回退到该 `Pad` 之前。
- **逐位一致的运行余额快照**：`_run_pad_full` 与 `_run_pad_suffix` 复刻原生 `beancount.ops.pad.pad` 的 `pad_running_balances` 语义（含归零账户保留 `_EMPTY_INVENTORY`），确保补账金额精确到 28 位 `Decimal`。

### 防线 5：零硬编码插件隔离与外部状态安全

- 内置白名单仅包含 Beancount 核心内置 ops（`beancount.ops.documents`、`beancount.ops.pad`、`beancount.ops.balance`），不硬编码任何可选或第三方插件。
- 在 `two_stage` 模式下，**禁用 Fast Path 0 最终结果缓存**，每次评估都会在防污染克隆副本上重新执行用户插件，确保读取外部文件/环境变量/动态状态的插件永不返回陈旧结果；若插件修改了 `options_map`，Stage 3 会通过 `_compute_options_fingerprint` 自动全量重建。
- 即使未配置 `option "documents"`，内置 `beancount.ops.documents` 阶段仍会执行 `verify_document_files_exist` 检查显式 `document` 指令指向的文件是否存在，并将路径存在性快照纳入缓存失效判断；若配置了 `option "documents"` 目录，则直接走全量并禁用 Fast Path 0。

### 防线 6：复用原生 Booking 与 Validation

核心记账直接调用 Beancount 自身的 `booking_full._book`（同时适配 v3 `initial_balances` 参数与 v2 接口），校验直接复用 `beancount.ops.validation`，避免重写记账核心带来的隐蔽语义偏差。

### 防线 7：全量对拍测试

所有核心场景（冷启动、尾部编辑、不平衡报错、`Decimal` 精度变更、跨检查点 `Pad`、Price-only + `check_commodity`、显式 `document` 与 `option "documents"` 外部附件变更、未完成 posting 插值、第三方插件 `fava_plugins.split_income` / `check_non_negative`）均与原生 `loader.load_file` + `realization.realize` 逐字段对拍验证 100% 一致，并覆盖 Node 与 Pyodide WASM（Beancount v2 & v3）双运行时。

---

## 5. 典型场景走查

| 场景                                                   | 触发路径                                   | 处理方式                                                                                             |
| ------------------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| 无用户插件：修改/新增末尾 1 笔普通交易                 | `builtin_only` Fast Path 2                 | 只重解析 1 个文件，从尾部检查点恢复并重算最后几十条记录，只重算脏账户及祖先余额（`~6 ms`）           |
| 含任意用户插件：修改/新增末尾 1 笔普通交易             | `two_stage`（Stage 1 + Stage 2 + Stage 3） | Booking 增量恢复（`~3 ms`）→ 原生运行用户插件 → diff 后置输出并从 Post 检查点恢复（`~3 ms`）         |
| 仅将 `1.0 USD` 改为 `1.00 USD`                         | `builtin_only` / `two_stage`               | `_entry_equal_exact` 检出 `Decimal` 指数变化，重新 booking 并按更严格容差报错                        |
| 修改了被早期 `Pad` 跨检查点影响的交易                  | 检查点安全回退                             | `_select_safe_post_checkpoint` 检测到 `Pad` 跨界，自动退到该 `Pad` 之前的安全检查点重算              |
| 无用户插件：粘贴大量 `price` 行或不改后续行号的注释    | `builtin_only` Fast Path 1                 | 跳过 booking/pad/balance/余额，仅刷新解析错误（`~4 ms`）                                             |
| 外部磁盘创建/删除 `document` 指向的 PDF                | 存在性快照失效                             | 检测到 `document_exists_snapshot` 变化（或 `option "documents"` 禁用缓存），立即更新 `DocumentError` |
| 新增/修改 `open`/`close`/`commodity`/`option`/`plugin` | `_build_full`                              | 结构性/全局配置变更，触发完整重建并生成新的检查点集                                                  |

---

## 6. 端到端 LSP 管线优化

除 Python 引擎外，LSP Server 侧同步消除了非必要的重复调用：

1. **Node Manager (`packages/lsp-server/src/node/beancount-manager.ts`)**
   - 合并原先每次编辑先后运行的 `diagnostics`（250 ms）+ `full`（1200 ms）为单次 `mode='full'`（150 ms 防抖），同时更新诊断与余额/pad 数据。
   - 在 `ShadowWorkspace` 的 `sync` / `reset` / `ensureMaterialized` / `onDocumentSaved` 路径接入 `beancheck/invalidate` 与 `beancheck/clearCache` RPC。
   - 按作用域缓存 `python3Path`（监听 `GlobalEvents.ConfigurationChanged` 失效）。
2. **Browser WASM Manager (`packages/lsp-server/src/browser/beancount-manager.ts`)**
   - 同样将双次 WASM worker 调用合并为单次 `mode='full'`（200 ms 防抖），同时发出 `BeancountDiagnosticsUpdated` 与 `BeancountDerivedDataUpdated`。
3. **Diagnostics Feature (`packages/lsp-server/src/common/features/diagnostics.ts`)**
   - 按 `scopeUri` 缓存 `DiagnosticsConfig`（配置变更时清空）。
   - 按 `(uri, version, configKey, optionsRevision)` 缓存本地 Tree-sitter 诊断，收到 `BeancountUpdate` 时直接合并新诊断，跳过未变更文档的 AST 遍历。

---

## 7. 性能基准与架构权衡

### 7.1 Node 桌面端实测（真实账本：70 文件 / 55,551 条目（含 40,096 Price）/ 354 账户）

对比旧版架构（每次编辑跑 `diagnostics + full` 双次）、原生单次 `loader.load_file` 与通用两阶段检查点引擎（均验证 100% 逐字段对拍一致）：

| 插件配置                                                                      | 原生单次 `full` | 旧版双次 (`diag+full`) | 新版冷启动 | 新版无变更命中 | 新版尾部编辑（中位数） | 加速比（vs 单次 / vs 旧版双次） | 一致性    |
| ----------------------------------------------------------------------------- | --------------: | ---------------------: | ---------: | -------------: | ---------------------: | ------------------------------: | --------- |
| **0 用户插件**（`builtin_only`）                                              |        882.8 ms |             1,736.5 ms |   709.9 ms |     **0.7 ms** |             **5.4 ms** |          **163.2× / 321.1×**    | 100% 一致 |
| **2 轻量插件**（`check_commodity` + `split_income`，`two_stage`）             |        856.4 ms |             1,696.3 ms |   766.3 ms |       138.7 ms |            **46.7 ms** |           **18.3× / 36.3×**     | 100% 一致 |
| **3 插件**（另含 `fengkx-beancount-plugins 0.1.2` `check_non_negative`）      |        922.0 ms |             1,818.0 ms |   724.9 ms |        65.4 ms |            **71.7 ms** |           **12.9× / 25.3×**     | 100% 一致 |

**`two_stage` 尾部编辑耗时拆解**（55,551 条目 + 3 插件）：

- 解析 + 文件 diff + Stage 1 Booking 恢复 + 追踪后缀归并：`~5 ms`（原全量 booking ~260 ms）
- Stage 2 原生执行 3 个用户插件（写时追踪零克隆 + 跳过无变动列表重排）：`~55 ms`
- Stage 3 精确 diff（`is` 地址短路 `~0.8 ms`）+ Post 检查点恢复：`~3 ms`（原全量 pad/balance/validation/realize ~350 ms）

**与「硬编码特定插件」方案的权衡**：

- 若在引擎中硬编码重写 3 个特定插件，尾部编辑可进一步压至 `~7–16 ms`，但需要维护约 600 行高耦合插件复刻代码，上游插件更新易引发语义漂移，且对其他任何自定义插件毫无加速效果。
- 采用**通用两阶段检查点 + 写时追踪零克隆**后，引擎零硬编码、任意第三方插件自动受益：无插件账本达 **5.4 ms（163×–321×）**，含 2–3 个原生插件达 **46.7–71.7 ms（13×–36×）**，实际耗时几乎已贴近用户插件自身的原生执行下界。

### 7.2 Web / Pyodide WASM 实测（`beancount-wasm` v3 + `install_incremental_parse_cache("/work")`）

| 账本规模                 | 优化前单次 `full` | 优化前双次编辑 | 优化后尾部编辑 `full` | 无变更命中 | 加速比（单次 / 旧版双次） | 一致性    |
| ------------------------ | ----------------: | -------------: | --------------------: | ---------: | ------------------------: | --------- |
| 3,000 笔交易（10 文件）  |          174.5 ms |        ~330 ms |           **12.2 ms** |    0.48 ms |          **14.3× / ~27×** | 100% 一致 |
| 18,000 笔交易（60 文件） |        1,260.7 ms |      ~2,400 ms |            **9.6 ms** |    0.89 ms |        **131.7× / ~250×** | 100% 一致 |

### 7.3 自动化测试覆盖

- 单元测试：`pnpm test`（含单次全量管线与诊断缓存测试）
- Node 集成测试：`packages/lsp-server/src/test/node/live-buffer-runtime.integration.test.ts`（含 600+ 条目多检查点对拍、`Decimal` 精度变更、显式 `document` 检查、外部文件状态缓存失效、`beancheck/invalidate` RPC 端到端验证）
- Pyodide WASM 集成测试：`packages/lsp-server/src/test/browser/incremental-parse-cache.wasm.test.ts`（覆盖 Beancount v2 与 v3，含 `fava-plugins` 与 `fengkx-beancount-plugins`）
