# Agent Note: 在新快照中等待调用者选定的节点

Status: implemented

## Problem

[将元素查询集中到 UI 树](../simplification/2026-12-23-tree-only-element-queries.md)后，已经拿到引用的控件可以重新定位，尚未出现的控件只能反复抓树。普通读取之间的间隔足以让一个可操作按钮出现又消失；树中已有按钮时，转场也可能还没完成。同时，直接把等待做成按轮询写盘、写日志的循环，还会引发限流状态分散、并发等待争抢会话、重复树文件膨胀、时间线刷屏，以及无随树前台信息时旧页面名回填等问题。

## Decision

由调用者在[沙箱等待封装](../../../../mcp_server/src/repl/worker-wait.ts)里对每棵新树执行同一个同步选择函数，决定是否已有可用目标。只交回当次快照的节点，后续点击仍由调用者发起。这项决定取代上篇中由调用者手写轮询的部分，保留本地筛选、引用校验和不自动改选目标的原则。公开接口、超时范围与示例统一以[内置手册](../../../../mcp_server/src/guidance.ts)为真源。

**回调快照无 `savedPath` 与只读范围加固。** 传给选择函数的快照仅含前台字段（`page` / `app`）与 `tree`，省略 `savedPath`（[内置手册](../../../../mcp_server/src/guidance.ts)声明为 `Omit<UiTreeSnapshot, "savedPath">`），中间帧不落盘。[本地查询](../../../../mcp_server/src/repl/worker-query.ts)与[等待封装](../../../../mcp_server/src/repl/worker-wait.ts)共用同步回调约束：[Worker](../../../../mcp_server/src/repl/worker-entry.ts)经 `AsyncLocalStorage`（`bridge.query`）在回调内同步封禁 RPC 与定时器，并让派生的异步任务继承该只读范围；[等待封装](../../../../mcp_server/src/repl/worker-wait.ts)在 `catch` 读取 `err?.code` / `err?.message` 时同样包裹在 `bridge.query` 内，防止异常属性 getter 逃逸。调用者取到节点后可在回调外正常操作。

**限流收归 `Session`（`SessionTreeReads`）。** 读树节奏与活跃等待收归[读树状态机](../../../../mcp_server/src/session/tree-reads.ts)（`SessionTreeReads`、`TreeWait`），挂载于[会话](../../../../mcp_server/src/session.ts)的 `Session.treeReads`（`lastUiTreeFinishedAtMs` 代理至 `treeReads.lastFinishedAtMs`）。调用路径拆分为 `beforeRead(regularMs, signal?, wait?)` 与 `attempt<T>(request, wait?)`：`beforeRead` 仅执行节奏等待与 `deadlineMs` 判定、不改写共享冷却状态（仅在满足条件开启快采窗时计算 `wait.fastUntil`）；仅当真正进入 `session.serialize()` 并调 `attempt()` 发起设备读树时，才记录 `lastStartedAtMs = Date.now()`、在 `!wait || wait.polls === 0` 时消耗 `fastAvailable = false`、累加 `wait.polls++`，并在 `finally` 中无条件记录 `lastFinishedAtMs = Date.now()`。快采窗参数为 `FAST_INTERVAL_MS = 100`、最多 `FAST_POLLS = 6` 次且限于 `FAST_WINDOW_MS = 600`ms 内，之后恢复常规间隔（默认 `DEFAULT_UI_TREE_MIN_INTERVAL_MS = 500`，见[内核常量](../../../../mcp_server/src/kernel/types.ts)）。除 `set_clipboard` 外的成功动作在[内核执行入口](../../../../mcp_server/src/kernel/index.ts)调用 `actionSucceeded()` 重置 `lastFinishedAtMs = null` 与 `fastAvailable = true`；动作后首次显式 `uiTree()` 实际读树同样消耗 `fastAvailable`，后续无动作 `waitFor` 直接走 500ms 常规节奏而不再开启 600ms 快采窗；失败、超时或超 `deadlineMs` 才返回的实际读树同样记录冷却；睡眠期取消或预检超 `deadlineMs` 跳过的未发起读树不污染限流状态。

**禁止并发 `waitFor`。** [等待执行器](../../../../mcp_server/src/kernel/wait-for.ts)在进入设备队列前即抢占 `SessionTreeReads.active`；已有活跃等待时，新的 `start` 直接以 `invalid_argument` 拒绝（提示将条件合并到同一选择回调），不干扰在途等待且不写额外 trace。单次等待内以 `polling` 防重入；取消、超时、回调或设备异常、未 `await` 以及 `Session.close()` 均幂等释放活跃槽位。

**三阶段内部协议与单条汇总日志。** `waitFor` 采用内部三阶段协议（`start` / `poll` / `finish`，见[协议 Schema](../../../../mcp_server/src/protocol/schemas.ts)的 `WaitForStepSchema` 及[方法注册表](../../../../mcp_server/src/protocol/method-specs.ts)的 `TEA_METHOD_SPECS`）；[内核执行入口](../../../../mcp_server/src/kernel/index.ts)的 `invokeWithTrace` 对 `waitFor` 直通 `dispatch`，不按轮询拆分记录。每次逻辑 `waitFor` 仅在 `finish()` 写 1 条 `trace.jsonl` 与 1 条 `timeline:`：`trace.jsonl` 始终携带 `result: { polls, matched, timedOut }`（失败时同样保留），有末帧时附 `tree`，0 帧时省略 `tree`；`timeline:` 汇总为 `matched (polls=N)` / `timed out (polls=N)` / `error <code> (polls=N)`。

**末帧落盘与顺序安全去重（方案 A）。** 仅在 `finish()` 对末帧调用 `reads.save(session.runDir, last.tree, true)`，基于完整原始 UTF-8 字节的 SHA-256 摘要比对（无截断、无规范化）。`SessionTreeReads.save` 同步更新 `lastSaved`，配合[运行目录写入器](../../../../mcp_server/src/run-dir.ts)的 `RunDir.saveTree(content, tag, reuse?)` 与 `TreeWrite`（`pending` / `saved` / `failed`）状态机：同轮无中间 `flush()` 的 `A -> A` 共享预留路径并追加幂等保底写入（`writeTree`），若首写失败而队列中的后续补写成功，因 `enqueueWrite` 已将原首写错误压入 `writeErrors` 且后续成功不清空该数组，`RunDir.flush()` 仍会如实抛出原首写错误、不静默吞错；同轮 `A -> B -> A` 同步推进状态，不误复用旧路径且晚到回调不倒挂缓存；已失败、文件已删或跨 `RunDir` 均重新分配文件。

**随树前台三态。** 等待期间始终只调 `provider.tree(connection, false)`，不额外查询 `provider.page()`；中间帧仅向选择回调透传 `capture.page || null`，不调用 `session.observePage()`、不污染 `observedPages`。结束时若有末帧，统一调用 `session.observePage(last.page)`：非空字符串更新 `currentPage` 并入 `observedPages`；缺字段（`undefined`）与显式 `null` 均将 `currentPage` 与 `traceCtx.page` 置为 `null`，且[后台事件轮询器](../../../../mcp_server/src/session/poller.ts)在无新实时信号或切换事件时保持 `currentPage = null`，不回填旧 `eventBaselinePage`、不合成假切换；0 帧时 `traceCtx.page = null` 且不改写 `session.currentPage`。[普通观察](../../../../mcp_server/src/kernel/observe.ts)仍保持 Android 并行读取树与前台页面、iOS 优先使用随树返回信息的策略。

## Alternatives considered

**普通抓树循环。** 双端原生定时按钮试验中，改变出现时刻就能让同样时长的按钮落在两次观察之间。缩短全局间隔会让普通观察也承担额外请求。

**等待时并行读取前台页面。** Android 真机隔离原型中，现场对照串行和并行都找到全部短暂按钮，应用收到点击的次数分别为十次中的零次和三次。另一组只读取树时八次均收到点击。判断依据是应用自己的点击回调。前台查询独立且经常比抓树慢，同时开始仍需等待较慢的一项。

**重新引入设备端条件匹配。** 等待和选择可以分开。把匹配移回设备会重新引入双端的正则、排序和歧义处理差异。

**只拒绝返回的 Promise。** 选择函数可能已经安排了后续点击。iOS 原生计数探针中，调用报错后按钮仍被触发。加入只读范围后，非法查询没有增加计数，随后的正常点击生效。

**逐帧落盘与逐轮记录日志。** 每次轮询都保存 UI 树并写入一条 trace 与时间线会快速产生大量重复快照、淹没操作主线。改为三阶段内部协议收束为单条汇总记录，并仅在结束时对末帧做完整 UTF-8 字节 SHA-256 去重落盘（方案 A），既保留最终证据又避免中间噪音。

**允许并发 `waitFor` 或末帧缺前台时沿用旧页面。** 并发等待会争抢同一会话的读树冷却并交错污染末帧归属；无随树前台信息时回填旧 `eventBaselinePage` 或合成切换事件会伪造页面上下文。因此直接以 `invalid_argument` 拒绝并发等待，并在无前台信息时显式置空、绝不回填。

## Consequences

重复抓树仍有设备、传输和单次采样成本；单条汇总记录与末帧落盘意味着中间轮询帧不留独立树文件，排查中间瞬态需按需在回调外记录或改用显式观察。需要同时等待多个条件时，调用者必须合并到同一个选择回调中。没有随树提供页面名时，等待快照中的页面名与结束后的 `currentPage` 均为 `null`，直到下一次带页面信息的观察或事件到来。普通观察的两项读取并非原子操作，实测串行和并行都出现过新页面名配旧树。调用者应根据目标上下文判断是否就绪。控件出现不保证能点中，设备派发成功也不证明应用响应。

上述小样本用于解释取舍，不能推断普遍命中率。若真实任务仍频繁漏检、观察干扰操作或等待造成明显负担，应按目标实际存续时间、应用响应、误触和请求成本重新评估。回归覆盖见[读树状态机测试](../../../../mcp_server/test/tree-reads.test.ts)、[运行时回归](../../../../mcp_server/test/repl-kernel.test.ts)、[取消与超时测试](../../../../mcp_server/test/cancellation.test.ts)与[契约门禁测试](../../../../mcp_server/test/contract-gates.test.ts)。
