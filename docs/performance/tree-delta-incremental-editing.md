# TreeDelta 与增量编辑管线原理笔记

本文档记录 `beancount-lsp` 中基于 Tree-sitter 的全链路增量编辑机制，重点解释以下核心模块的设计思路与具体运行示例：

- `packages/lsp-server/src/common/document-store.ts`：`sequentialEdits` 逐变更偏移计算
- `packages/lsp-server/src/common/utils/top-level-nodes.ts`：`getNodeInclusiveEndRow`、`getTopLevelNamedNodesInRowRange`、`expandRowRangeToTopLevelBounds`
- `packages/lsp-server/src/common/trees.ts`：`computeTreeDelta` 四步脏区间计算与三段拼接模型

---

## 1. 整体思路：为什么需要 `TreeDelta`？

在大文件（例如数千至上万行 `.bean` 文件）中，用户通常只在局部修改一两行。如果每次按键都对整棵语法树全量重算语义高亮、本地诊断、代码折叠，在桌面端会卡顿，在 VSCode Web（WASM）下更明显。

`TreeDelta` 的目标是为下游提供一个**精确的局部替换补丁**：

```ts
export interface TreeDelta {
	readonly previousTreeId: number;
	readonly dirtyOldStartRow: number; // 旧树需要丢弃的起始行（闭区间）
	readonly dirtyOldEndRow: number; // 旧树需要丢弃的结束行（闭区间）
	readonly dirtyNewStartRow: number; // 新树需要重算的起始行（闭区间）
	readonly dirtyNewEndRow: number; // 新树需要重算的结束行（闭区间）
	readonly lineDelta: number; // 本次编辑导致的净行数变化（新行数 - 旧行数）
}
```

下游缓存（Semantic Tokens、Diagnostics、Folding Ranges）只要校验 `delta.previousTreeId === cachedTreeId`，就可以把结果切成**三段拼接**：

1. **前缀**（旧行号 `< dirtyOldStartRow`）：未受影响，直接复用旧缓存；
2. **脏区间**（扔掉旧 `[dirtyOldStartRow, dirtyOldEndRow]`，只重算新 `[dirtyNewStartRow, dirtyNewEndRow]`）；
3. **后缀**（旧行号 `> dirtyOldEndRow`）：未受影响，直接复用旧缓存并把行号统一平移 `+ lineDelta`。

为了保证“三段拼接”的结果与全量重算**逐项等价**，最关键的不变量是：**任何一条顶层指令都不能横跨脏区间的上下边界**。

---

## 2. 上游：`DocumentStore` 的 `sequentialEdits` 逐变更计算

按 LSP 规范，一次 `didChange` 通知里的 `changes` 数组是**按顺序叠加生效**的：`changes[i].range` 的行列坐标基于应用完 `changes[0..i-1]` 之后的文档状态。

在 `packages/lsp-server/src/common/document-store.ts` 中，循环内通过推进 `currentDoc -> nextDoc` 逐个计算每个 `Parser.Edit`：

1. **改前偏移（`startIndex` / `oldEndIndex`）**：基于当前中间态 `currentDoc.offsetAt(...)` 计算；
2. **单步推进文档**：`nextDoc = TextDocument.update(currentDoc, [change], version)` 只应用当前这一个变更；
3. **改后终点（`newEndPosition`）**：基于 `nextDoc.positionAt(rangeOffset + change.text.length)` 计算，避免受后续 `changes[i+1..]` 行列偏移的干扰；
4. **滚动推进**：`currentDoc = nextDoc`，继续下一轮。

如果只拿最初的 `doc` 和全部应用后的最终文档来计算，单变更时虽然正确，但在多光标编辑、格式化等**多变更**场景下中间态偏移会错位。

下游 `Trees.parseAndCache` 会把 `sequentialEdits` 依次喂给 `incrementalBase.edit(edit)`，使旧 AST 的坐标与最终文本严格对齐，再交给 `parser.parse(text, incrementalBase)` 做增量解析。

---

## 3. 顶层节点工具函数（`top-level-nodes.ts`）

### 3.1 `TopLevel` 与 `Named` 的区别

在 `packages/tree-sitter-beancount/grammar.js` 中，文件根节点 `file` 的定义为：

```js
file: $ =>
	repeat(
		choice(
			$.section,
			$._declarations,
			$._nl,
		),
	),
```

- **TopLevel（顶层）**：指 `root`（`file`）的直接子节点，不包含嵌套在指令内部的子节点（例如 `transaction` 里的 `posting`）。对于 Org-mode/Markdown 标题形成的 `section` 容器（可嵌套 `subsection`），`getRecoverableTopLevelNodes`、`getTopLevelNamedNodesInRowRange`、`expandRowRangeToTopLevelBounds` 均会透明向下递归，保证大节内依然享受 O(log N) 定位与增量 `TreeDelta`。
- **Named（命名节点）**：tree-sitter 中 `root.child(i)` 包含空行换行符 `\n`（来自 `_nl`）等匿名 token；`root.namedChild(i)` 会跳过匿名 token，只保留有语法规则名的节点（`transaction`、`open`、`balance`、`section`、`comment`、`ERROR` 等）。

### 3.2 `getNodeInclusiveEndRow`

Tree-sitter 使用左闭右开的 `[startPosition, endPosition)` 区间；顶层指令通常会把末尾的换行符 `\n` 包含进节点范围，导致 `endPosition` 落到下一行的第 0 列。

```ts
export function getNodeInclusiveEndRow(node: Parser.SyntaxNode): number {
	const end = node.endPosition;
	return end.column === 0 && end.row > node.startPosition.row ? end.row - 1 : end.row;
}
```

三种情况示例（行号、列号从 0 开始）：

1. **带末尾换行符（最常见）**：
   ```beancount
   row 0: 2024-01-02 * "Lunch"\n
   row 1:   Expenses:Food 10 USD\n
   row 2:   Assets:Cash\n
   row 3: 2024-01-03 * "Coffee"\n
   ```
   第一笔 `transaction` 的 `start = { row: 0, column: 0 }`、`end = { row: 3, column: 0 }`。命中 `end.column === 0 && end.row > start.row`，返回 `2`，避免与第 3 行开始的下一笔交易重叠。
2. **文件末尾无换行符（或行内子节点）**：
   ```beancount
   row 0: 2024-01-01 open Assets:Cash
   ```
   `start = { row: 0, column: 0 }`、`end = { row: 0, column: 27 }`。`end.column !== 0`，直接返回 `0`。
3. **行首零宽节点（如语法错误恢复产生的 `MISSING` 节点）**：
   `start = { row: 2, column: 0 }`、`end = { row: 2, column: 0 }`。虽然 `end.column === 0`，但 `end.row === start.row`，并未跨行包含 `\n`，因此保留返回 `2` 而不是误减成 `1`。

### 3.3 `getTopLevelNamedNodesInRowRange`

用于在 `O(log N + K)` 时间内查出与行区间 `[startRow, endRow]` 重叠的所有顶层命名子节点：

1. 二分查找 `root.namedChild(i)`，找到第一个满足 `getNodeInclusiveEndRow(node) >= startRow` 的位置 `lo`；
2. 从 `lo` 向后线性收集，直到 `node.startPosition.row > endRow` 立即 `break`。

**示例**：

```beancount
row 0: 2024-01-01 open Assets:Cash          ; child[0]: [0, 0]
row 1:                                      ; (空行)
row 2: 2024-01-02 * "Lunch"                 ; child[1]: [2, 4]
row 3:   Expenses:Food 10 USD
row 4:   Assets:Cash
row 5:                                      ; (空行)
row 6: 2024-01-03 * "Coffee"                ; child[2]: [6, 8]
row 7:   Expenses:Food 5 USD
row 8:   Assets:Cash
row 9: 2024-01-04 balance Assets:Cash 0 USD ; child[3]: [9, 9]
```

- 查 `[3, 6]`：二分跳过 `child[0]` 停在 `lo = 1`，收集 `child[1]`、`child[2]`，遇到 `child[3]`（`start = 9 > 6`）停止，返回 `[child[1], child[2]]`。
- 查 `[5, 5]`（空行）：二分停在 `lo = 2`（`child[2]`），`start = 6 > 5` 立即停止，返回 `[]`。

**实际应用场景**：

- **Code Actions（`code-actions.ts`）**：光标移动时只取当前行/选区对应的 1~2 个顶层指令，用于 `balance` 缺失金额补全、交易分录取反、算术表达式求值，避免全树 `descendantsOfType` 扫描。
- **Folding Ranges（`folding-ranges.ts`）**：增量更新时只取出 `TreeDelta` 脏区间内的顶层节点重算折叠区间，其余部分直接复用或平移。

---

## 4. 核心：`computeTreeDelta` 四步详解与实战示例

### 实战场景：把一笔交易从中间拆成两笔

假设一个 9000+ 行的大账本，前 9 行如下：

**旧文件（`oldTree`）**：

```beancount
row 0: 2024-01-01 open Assets:Cash USD       ─┐ 顶层节点1: [0, 0]
row 1: 2024-01-01 open Expenses:Food USD     ─┘ 顶层节点2: [1, 1]
row 2: 2024-01-02 * "Lunch"                  ─┐
row 3:   Expenses:Food 10 USD                 │ 顶层节点3 (旧 Lunch): [2, 5]
row 4:   Expenses:Food 5 USD                  │
row 5:   Assets:Cash -15 USD                 ─┘
row 6: 2024-01-04 * "Dinner"                 ─┐
row 7:   Expenses:Food 20 USD                 │ 顶层节点4 (Dinner): [6, 8]
row 8:   Assets:Cash -20 USD                 ─┘
... (后面还有 9000 行)
```

**用户操作**：在 `row 4` 行首插入一行 `2024-01-03 * "Coffee"\n`。

**新文件（`newTree`）**：

```beancount
row 0: 2024-01-01 open Assets:Cash USD       ─┐ [0, 0]  (没变)
row 1: 2024-01-01 open Expenses:Food USD     ─┘ [1, 1]  (没变)
row 2: 2024-01-02 * "Lunch"                  ─┐ [2, 3]  ← 少了一笔分录，变成不平衡！
row 3:   Expenses:Food 10 USD                ─┘
row 4: 2024-01-03 * "Coffee"                 ─┐ ← 新插入的行
row 5:   Expenses:Food 5 USD                  │ [4, 6]  ← 5 - 15 != 0，也不平衡！
row 6:   Assets:Cash -15 USD                 ─┘
row 7: 2024-01-04 * "Dinner"                 ─┐ [7, 9]  ← 内容没变，仅下移 1 行
row 8:   Expenses:Food 20 USD                 │
row 9:   Assets:Cash -20 USD                 ─┘
... (后面 9000 行均仅下移 1 行)
```

---

### 第 1 步：`computeEditedRowSpan` — 计算编辑波及的行与净行差

汇总 `flatEdits` 触及的所有行，并统一换算到**最终新文档**的行坐标系中。

- 本例只有 1 个 edit：在 `{ row: 4, column: 0 }` 插入带 `\n` 的一行，即 `eStart = 4`、`eOldEnd = 4`、`eNewEnd = 5`。
- 结果：新文档脏区间 `[4, 5]`，`totalLineDelta = +1`。

**多 edit 坐标平移说明**：如果同一次重解析前攒了多个 edit（如多光标编辑），第 1 个 edit 改了第 20 行，第 2 个 edit 在第 5 行插入 2 行（`eDelta = +2`），函数会先把已记录的 `[20, 20]` 平移到最终文档坐标 `[22, 22]`，再与 `[5, 7]` 取并集得到 `[5, 22]`。

---

### 第 2 步：`mergeTreeChangedRanges` — 合并语法树实际结构变化范围

仅看文本编辑行不够（例如删掉一个引号会影响后面多行的语法结构）。调用 Tree-sitter 自带的 `editedBase.getChangedRanges(newTree)` 获取 AST 实际变化区间，并入脏区间：

- 本例中 `getChangedRanges` 报告新树的 `[4, 6]`（新 `"Coffee"` 节点）发生了结构变化。
- 合并后：
  - `dirtyNew = [4, 6]`
  - 按 `totalLineDelta = +1` 反推旧树对应区间：`dirtyOld = [4, 6 - 1] = [4, 5]`。

> **此刻的隐患**：脏区间只覆盖了新 `"Coffee"`（`[4, 6]`），**尚未覆盖受拆单影响的新 `"Lunch"`（`[2, 3]`）**。如果直接用 `[4, 6]` 做增量更新，`"Lunch"` 会沿用旧缓存，漏报“交易不平衡”错误。

---

### 第 3 步：新旧树双向扩张到顶层指令边界（最多 2 轮收敛）

在 `for (let pass = 0; pass < 2; pass++)` 中交替对 `newTree` 和 `oldTree` 调用 `expandRowRangeToTopLevelBounds`：

**第 1 轮（`pass = 0`）**：

1. **按 `newTree` 扩张**：检查 `[4, 6]` 在新树中的顶层节点边界 → 正好是完整的 `"Coffee"`（`[4, 6]`），边界不变。
2. **按 `oldTree` 扩张**：检查对应的旧区间 `[4, 5]` 在旧树中的顶层节点边界 → 第 4~5 行落在**旧 `"Lunch"`（`[2, 5]`）**的下半截！
   - 旧树强制向上扩张成完整顶层指令：**`dirtyOld = [2, 5]`**。
   - 映射回新树坐标：
     - `dirtyNewStartRow = min(4, 2) = 2`
     - `dirtyNewEndRow = max(6, 5 + 1) = 6`
     - 得到 **`dirtyNew = [2, 6]`**，成功把新 `"Lunch"`（`[2, 3]`）拉进脏区间。

**第 2 轮（`pass = 1`）**：

1. 检查 `[2, 6]` 在 `newTree` 中：正好完整包住新 `"Lunch"`（`[2, 3]`）与新 `"Coffee"`（`[4, 6]`），边界不变。
2. 检查 `[2, 5]` 在 `oldTree` 中：正好完整包住旧 `"Lunch"`（`[2, 5]`），边界不变。
3. 新旧四个边界均未再变化，触发收敛条件直接 `break`。

---

### 第 4 步：超 50% 熔断回退

```ts
if (totalLineCount > 0 && (dirtyNewEndRow - dirtyNewStartRow + 1) > Math.max(200, totalLineCount * 0.5)) {
	return undefined;
}
```

- **本例**：脏区间仅 `6 - 2 + 1 = 5` 行，远小于阈值，返回有效 `TreeDelta`：
  ```ts
  {
  	dirtyOldStartRow: 2,
  	dirtyOldEndRow: 5,
  	dirtyNewStartRow: 2,
  	dirtyNewEndRow: 6,
  	lineDelta: +1,
  }
  ```
- **触发熔断的例子**：如果在 `row 2` 删掉右引号变成 `2024-01-02 * "Lunch`（未闭合字符串），tree-sitter 会把后面几千行吞进字符串里，`getChangedRanges` 报出 `[2, 9000]`。此时脏区间同时超过 200 行与总行数的 50%，切三段拼接反而比全量重算更慢，返回 `undefined` 让下游自动回退到全量计算。

---

### 下游如何使用这个 `TreeDelta`（以诊断为例）

拿到上述 `TreeDelta` 后，本地诊断只做三步：

1. **前缀（旧行 `< 2`，即 `row 0~1`）**：原样保留旧结果，**0 重算**；
2. **中段（丢弃旧 `[2, 5]`，只重算新 `[2, 6]`）**：
   - 重算新 `"Lunch"`（`row 2~3`）→ 检出“不平衡”错误；
   - 重算新 `"Coffee"`（`row 4~6`）→ 检出“不平衡”错误；
3. **后缀（旧行 `> 5`，即 `"Dinner"` 及后续 9000 行）**：**0 重算**，直接把旧结果中的行号统一 `+ 1`（`"Dinner"` 从第 6 行平移到第 7 行）。

Semantic Tokens 与 Folding Ranges 采用完全相同的三段拼接模式，从而把 9000 行文件的单次编辑重算范围压缩到 5 行，且结果与全量计算逐字节等价（由 `packages/lsp-server/src/test/features/incremental-editing-equivalence.test.ts` 回归验证）。
