# Checkpointed 增量 Beancheck 引擎设计文档

本文档总结 `beancount-lsp` 中基于检查点（Checkpoint）的增量 `bean-check` 诊断与余额计算引擎的架构设计、实现原理、正确性保障、端到端管线优化以及性能实测结果。

## 1. 背景与瓶颈

在优化之前，每次编辑 Beancount 文件时，系统会经历以下高开销链路：

1. **全量求值**：`beancheck.py` 调用 Beancount 原生 `loader.load_file`（重新解析/合并、全量 booking、全量插件、全量校验）并调用 `realization.realize(entries)` 构建完整账户树。在 5.5 万条记录的账本上单次耗时约 `1.2 s`（浏览器 Pyodide WASM 下更高）。
2. **双次重复执行**：Node 和 Browser 端的 `BeancountManager` 在每次编辑时会先后触发一次 `mode='diagnostics'`（防抖 `250 ms`）和一次 `mode='full'`（防抖 `1200 ms`），等于每次修改把整个账本跑两遍。
3. **诊断层重复开销**：每次收到 `BeancountUpdate` 时，对所有打开文档重复发起 `workspace/configuration` 请求，并对未变更文档重新遍历 Tree-sitter AST。

核心洞察：**Beancount 的求值流水线（booking → pad → balance → validation → 余额汇总）本质上是按日期单调递增推进的状态机**。绝大多数日常编辑发生在账本尾部或单一文件，历史日期之前的状态完全不变。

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
  └─ 增量求值引擎 (IncrementalLedgerEngine)
       ├─ Fast Path 0: 无变更命中 (< 1 ms)
       ├─ Fast Path 1: 仅 Price / 注释变更 (~1–7 ms)
       ├─ Fast Path 2: 检查点后缀恢复 (~6–12 ms)
       └─ Fallback:    结构性变更 / 未知插件 / option "documents" 全量回退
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
- `non_price_entries` / `price_entries`：解析时即完成拆分（大账本中 `Price` 条目常占一半以上，但完全不参与 booking/pad/balance）；
- `min_non_price_date` / `max_non_price_date`：用于后缀收集时跳过整个早于检查点的历史文件；
- `options_fingerprint`：排除无关元数据后对文件级 `options` 生成的稳定指纹；
- `price_currencies`：供 `check_commodity` 在 Price-only 快速路径中直接复用。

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

### 3.3 非均匀日期边界检查点（`_Checkpoint`）

1. **严格日期边界**：只在 `entries[i].date > entries[i-1].date` 的跨天处打检查点，绝不在同一天多条指令之间切分。
2. **前疏后密分布**：历史部分每 `400` 条非 Price 条目打 1 个检查点；最后 `400` 条尾部窗口每 `50` 条打 1 个检查点，使日常尾部编辑通常只需重算几十条记录。
3. **后缀检查点自动重建（`_resume_with_suffix_checkpoints`）**：当年中编辑导致后缀重算超过 `150` 条时，引擎在恢复的同时重建该后缀区间及尾部加密检查点，确保后续尾部编辑立刻回到毫秒级。
4. **检查点保存的完整状态**：
   - `booking` 阶段库存快照与错误前缀；
   - 各增量插件阶段的中间状态（如 `check_commodity` 币种集合、`split_income` 已开净收入账户、`pad` 的 `pre_pad_balances` / `pad_running_balances` / 未满足 `active_pads`、`balance` 的库存与错误、`check_non_negative` 监控库存等）；
   - 校验状态（活跃账户集、已开账户集、重复 `balance` 记录、交易平衡校验错误等）；
   - 增量余额视图（`own_cost_by_account`、`total_cost_by_account`、`formatted_accounts`、`formatted_pads`）。

---

### 3.4 三层快速路径（`IncrementalLedgerEngine.evaluate`）

每次评估先按 `include` 做 BFS（`_resolve_files`）获取文件列表与版本号，再进入三级路径：

1. **Fast Path 0（无变更命中，`< 1 ms`）**
   - `_can_reuse_identical` 确认入口文件、文件顺序、全部 `file_versions`、`load_errors` 与外部 `Document` 存在性快照均无变化，且当前账本可安全缓存（`all_plugins_incremental == True`）时，直接返回缓存的 `diag_output_cache` 或 `full_output_cache`。
   - `interpolate_incomplete_posting` 同步利用惰性构建的 `(normpath, lineno) -> Transaction` 索引实现亚毫秒级查询。

2. **Fast Path 1（仅 `Price` 或不引起后续条目行号偏移的注释变更，`~1–7 ms`）**
   - `_compute_file_diff` 发现所有改动文件的 `non_price_entries` 均未变化（注：若增删行导致后续条目 `lineno` 偏移，为保证诊断/pad/排序行号精确，会进入 Fast Path 2 或在涉及结构性指令时触发全量重建）。
   - 完全跳过 booking、pad、balance、validation 与余额重算，仅更新解析错误、`check_commodity`（如启用）和显式 `Document` 文件存在性错误。

3. **Fast Path 2（检查点后缀恢复，`~6–12 ms`）**
   - `_compute_file_diff` 通过前后缀裁剪精确定位最小变更日期 `dirty_date`。
   - `_select_safe_checkpoint` 选取 `<= dirty_date` 且无 `Pad` 跨界的安全检查点。
   - 仅收集 `date >= cp.date` 的后缀条目，从检查点恢复全部阶段状态并运行后缀流水线。
   - 余额计算绕过 `realization.realize`，直接按成本累加库存，并只重算脏账户及其祖先账户的 `own_cost`、`total_cost` 与 JSON 格式化结果。

---

## 4. Beancount 正确性保障（7 道防线）

增量引擎的设计原则是：**只在数学上可证明与全量求值完全等价时走增量；任何可能改变全局语义的变化都立即回退检查点或触发全量重建。**

### 防线 1：严格日期边界切分

Beancount 同一天内的指令按固定优先级（`Open` → `Balance` → `Pad` → `Transaction` → `Close`）与行号排序。检查点严格落在跨日边界，不会拆散同一天的指令依赖。

### 防线 2：结构性指令与全局配置变更强制全量重建

- `_STRUCTURAL_TYPES = (Open, Close, Commodity, Document, Custom)`：任何结构性指令的新增、删除或修改均立即退出增量路径，走 `_build_full`。
- 任何文件的 `options_fingerprint`（容差配置、插件列表、`booking_method` 等）或主入口文件变化，同样强制全量重建。

### 防线 3：保留 `Decimal` 精度的条目比较（`_entry_equal_exact`）

Python 中 `Decimal('1.0') == Decimal('1.00')` 为 `True`，但 Beancount 会依据小数位数（`Decimal.as_tuple().exponent`）推导默认容差。`_compute_file_diff` 的整表比较及前后缀裁剪统一使用 `_entry_equal_exact`，通过 `Decimal.as_tuple()` 精确比对 `Transaction`（`units`/`cost`/`price`/`meta`）、`Balance`（`amount`/`tolerance`）、`Price` 与 `Custom` 中的全部数值，杜绝精度变更漏报不平衡。

### 防线 4：`Pad` 跨检查点检测与精确运行余额

`Pad` 指令可能跨数月甚至数年影响后续 `Balance`：

- **历史跨界检查**：缓存上次求值中每个 `Pad` 到其最晚触发 `Balance` 的区间 `non_price_straddling_pads`；若存在 `pad_date < cp_date` 且 `max_bal_date >= dirty_date`，自动将检查点继续往前退到该 `Pad` 之前。
- **新跨界检查**：检查点记录未满足的 `unfulfilled_pads`；若新后缀中出现对应账户的 `Balance`（在被更新的 `Pad` 覆盖之前），同样回退到该 `Pad` 之前。
- **逐位一致的运行余额快照**：`_run_pad_full` 与 `_run_pad_suffix` 复刻原生 `beancount.ops.pad.pad` 的 `pad_running_balances` 语义（含归零账户保留 `_EMPTY_INVENTORY`），确保补账金额精确到 28 位 `Decimal`。

### 防线 5：插件白名单与外部状态缓存隔离

- 增量白名单仅包含语义明确并逐一适配的内置 ops 和常用插件：`beancount.ops.documents`、`beancount.ops.pad`、`beancount.ops.balance`、`beancount.plugins.check_commodity`、`fava_plugins.split_income`、`fengkx_beancount_plugins.check_non_negative`。
- 遇到**未知自定义插件**或配置了 **`option "documents"` 目录**时，自动走 `_build_with_unknown_plugins`（调用原生 `booking.book` + `loader.run_transformations` + `validation.validate`），并将 `all_plugins_incremental = False`，在 `_can_reuse_identical` 中**禁用最终结果缓存**，确保依赖外部目录/文件的插件不会返回陈旧结果。
- 即使未配置 `option "documents"`，内置 `beancount.ops.documents` 阶段仍会执行 `verify_document_files_exist` 检查显式 `document` 指令指向的文件是否存在，并将路径存在性快照纳入缓存失效判断，外部附件增删后无需编辑 `.bean` 文件即可立即刷新诊断。

### 防线 6：复用原生 Booking 与 Validation

核心记账直接调用 Beancount 自身的 `booking_full._book`（同时适配 v3 `initial_balances` 参数与 v2 接口），校验直接复用 `beancount.ops.validation`，避免重写记账核心带来的隐蔽语义偏差。

### 防线 7：全量对拍测试

所有核心场景（冷启动、尾部编辑、不平衡报错、`Decimal` 精度变更、跨检查点 `Pad`、Price-only + `check_commodity`、显式 `document` 与 `option "documents"` 外部附件变更、未完成 posting 插值）均与原生 `loader.load_file` + `realization.realize` 逐字段对拍验证 100% 一致，并覆盖 Node 与 Pyodide WASM（Beancount v2 & v3）双运行时。

---

## 5. 典型场景走查

| 场景                                                   | 触发路径                              | 处理方式                                                                                             |
| ------------------------------------------------------ | ------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| 修改/新增末尾 1 笔普通交易                             | Fast Path 2                           | 只重解析 1 个文件，从尾部检查点恢复并重算最后几十条记录，只重算脏账户及祖先余额                      |
| 仅将 `1.0 USD` 改为 `1.00 USD`                         | Fast Path 2                           | `_entry_equal_exact` 检出 `Decimal` 指数变化，重新 booking 并按更严格容差报错                        |
| 修改了被早期 `Pad` 跨检查点影响的交易                  | Fast Path 2（回退检查点）             | `_select_safe_checkpoint` 检测到 `Pad` 跨界，自动退到该 `Pad` 之前的安全检查点重算                   |
| 粘贴大量 `price` 行或修改不改变后续行号的注释          | Fast Path 1                           | 跳过 booking/pad/balance/余额，仅刷新解析错误与 `check_commodity`                                    |
| 外部磁盘创建/删除 `document` 指向的 PDF                | Fast Path 0 失效 → Fast Path 1 或全量 | 检测到 `document_exists_snapshot` 变化（或 `option "documents"` 禁用缓存），立即更新 `DocumentError` |
| 新增/修改 `open`/`close`/`commodity`/`option`/`plugin` | `_build_full`                         | 结构性/全局配置变更，触发完整重建并生成新的检查点集                                                  |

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

## 7. 性能基准与验证

### 7.1 Node 桌面端实测（真实账本：70 文件 / 55,551 条目 / 354 账户 / 3 插件）

| 场景                                               | 优化前 (HEAD) |             优化后 |         加速比 | 一致性    |
| -------------------------------------------------- | ------------: | -----------------: | -------------: | --------- |
| 冷启动 `full`                                      |   1,339.15 ms |        1,279.19 ms |          1.05x | 100% 一致 |
| 无变更命中 (`full` / `diagnostics`)                |     ~1,200 ms |  0.87 ms / 0.60 ms | ~1,400x–2,000x | 100% 一致 |
| 尾部交易编辑 (`full`)                              |   1,197.90 ms |     6.86 ms 中位数 |     **174.7x** | 100% 一致 |
| 尾部不平衡错误 (`full`)                            |   1,197.90 ms |            7.12 ms |     **168.1x** | 100% 一致 |
| 尾部 balance 断言失败 (`full`)                     |   1,197.90 ms |            6.53 ms |     **183.5x** | 100% 一致 |
| 尾部 `pad` + `balance` (`full`)                    |   1,197.90 ms |            7.88 ms |     **152.1x** | 100% 一致 |
| 仅价格编辑 (`full`)                                |   1,197.90 ms |            6.85 ms |     **174.9x** | 100% 一致 |
| 年中账本编辑                                       |   1,197.90 ms |           55.45 ms |          21.6x | 100% 一致 |
| 未完成 posting 插值（编辑后 / 缓存命中）           |     ~1,150 ms | 12.29 ms / 0.88 ms | **93x–1,300x** | 100% 一致 |
| 端到端 JSON-RPC stdio 每次编辑（对比旧版双次运行） |     ~2,050 ms | **8.32 ms** 中位数 |      **~246x** | 100% 一致 |

### 7.2 Web / Pyodide WASM 实测（`beancount-wasm` v3 + `install_incremental_parse_cache("/work")`）

| 账本规模                 | 优化前单次 `full` | 优化前双次编辑 | 优化后尾部编辑 `full` | 无变更命中 | 加速比（单次 / 旧版双次） | 一致性    |
| ------------------------ | ----------------: | -------------: | --------------------: | ---------: | ------------------------: | --------- |
| 3,000 笔交易（10 文件）  |          174.5 ms |        ~330 ms |           **12.2 ms** |    0.48 ms |          **14.3x / ~27x** | 100% 一致 |
| 18,000 笔交易（60 文件） |        1,260.7 ms |      ~2,400 ms |            **9.6 ms** |    0.89 ms |        **131.7x / ~250x** | 100% 一致 |

### 7.3 自动化测试覆盖

- 单元测试：`pnpm test`（含单次全量管线与诊断解冻测试）
- Node 集成测试：`packages/lsp-server/src/test/node/live-buffer-runtime.integration.test.ts`（含 600+ 条目多检查点对拍、`Decimal` 精度变更、显式 `document` 检查、外部文件状态缓存失效）
- Pyodide WASM 集成测试：`packages/lsp-server/src/test/browser/incremental-parse-cache.wasm.test.ts`（覆盖 Beancount v2 与 v3）
