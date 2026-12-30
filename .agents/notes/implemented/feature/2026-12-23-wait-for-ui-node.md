# Agent Note: 用新快照等待目标节点或 Android 页面

Status: implemented

> 后续决策：[2026-12-30-fail-fast-wait-and-android-targeted-text.md](../architecture/2026-12-30-fail-fast-wait-and-android-targeted-text.md) 部分取代了本篇“超时默认返回 `null`”的语义，改为默认抛 `wait_timeout`（附 `err.snapshot`）并对超过 `10000 ms` 的 `timeoutMs` 限幅告警，同时保留 `{ optional: true }` 探测分支与其余读树/协议机制。

## Problem

[将元素查询集中到 UI 树](../simplification/2026-12-23-tree-only-element-queries.md)后，已经拿到引用的控件可以重新定位，尚未出现的控件只能反复抓树。普通读取之间的间隔足以让一个可操作按钮出现又消失；树中已有按钮时，转场也可能还没完成。同时，直接把等待做成按轮询写盘、写日志的循环，还会引发限流状态分散、并发等待争抢会话、重复树文件膨胀、时间线刷屏，以及无随树前台信息时旧页面名回填等问题。

## Decision

由调用者在[沙箱等待封装](../../../../mcp_server/src/repl/worker-wait.ts)里对每棵新树执行同一个同步选择函数，决定是否已有可用目标。只接受当次快照的节点，后续点击仍由调用者发起。这项决定取代上篇中由调用者手写轮询的部分，保留本地筛选、引用校验和不自动改选目标的原则。公开接口、超时范围与执行约束统一以[内置手册](../../../../mcp_server/src/guidance.ts)为真源。

**回调快照无 `savedPath` 与只读范围加固。** 传给选择函数的快照省略 `savedPath`（保留前台字段 `page` / `app`、`tree` 与查询方法，[内置手册](../../../../mcp_server/src/guidance.ts)声明为 `Omit<UiTreeSnapshot, "savedPath">`），中间帧不落盘。[本地查询](../../../../mcp_server/src/repl/worker-query.ts)与[等待封装](../../../../mcp_server/src/repl/worker-wait.ts)共用同步回调约束：[Worker](../../../../mcp_server/src/repl/worker-entry.ts)经 `AsyncLocalStorage`（`bridge.query`）在回调内同步封禁 RPC 与定时器，并让派生的异步任务继承该只读范围；[等待封装](../../../../mcp_server/src/repl/worker-wait.ts)在 `catch` 读取 `err?.code` / `err?.message` 时同样包裹在 `bridge.query` 内，防止异常属性 getter 逃逸。调用者取到节点后可在回调外正常操作。

**限流收归 `Session`（`SessionTreeReads`）。** 读树节奏与活跃等待收归[读树状态机](../../../../mcp_server/src/session/tree-reads.ts)（`SessionTreeReads`、`TreeWait`），挂载于[会话](../../../../mcp_server/src/session.ts)的 `Session.treeReads`（`lastUiTreeFinishedAtMs` 代理至 `treeReads.lastFinishedAtMs`）。调用路径拆分为 `beforeRead(regularMs, signal?, wait?)` 与 `attempt<T>(request, wait?)`：`beforeRead` 仅执行节奏等待与 `deadlineMs` 判定、不改写共享冷却状态（仅在满足条件开启快采窗时计算 `wait.fastUntil`）；仅当真正进入 `session.serialize()` 并调 `attempt()` 发起设备读树时，才记录 `lastStartedAtMs = Date.now()`、在 `!wait || wait.polls === 0` 时消耗 `fastAvailable = false`、累加 `wait.polls++`，并在 `finally` 中无条件记录 `lastFinishedAtMs = Date.now()`。快采窗参数为 `FAST_INTERVAL_MS = 100`、最多 `FAST_POLLS = 6` 次且限于 `FAST_WINDOW_MS = 600`ms 内，之后恢复常规间隔（默认 `DEFAULT_UI_TREE_MIN_INTERVAL_MS = 500`，见[内核常量](../../../../mcp_server/src/kernel/types.ts)）。除 `set_clipboard` 外的成功动作在[内核执行入口](../../../../mcp_server/src/kernel/index.ts)调用 `actionSucceeded()` 重置 `lastFinishedAtMs = null` 与 `fastAvailable = true`；动作后首次显式 `uiTree()` 实际读树同样消耗 `fastAvailable`，后续无动作 `waitFor` 直接走 500ms 常规节奏而不再开启 600ms 快采窗；失败、超时或超 `deadlineMs` 才返回的实际读树同样记录冷却；睡眠期取消或预检超 `deadlineMs` 跳过的未发起读树不污染限流状态。

**区分等待控件与等待页面。** 仅 Android 提供 `tea.waitForPage`，用于确认目标 Activity 已在前台。沙箱本地匹配页面名，每轮从头执行正则，命中后交回完整快照，超时返回 `null`。控件是否可用仍由 `tea.waitFor` 的选择函数结合当前树和页面判断。两者共用采样节奏和设备队列。

**两种等待互斥。** [等待执行器](../../../../mcp_server/src/kernel/wait-for.ts)在进入设备队列前占用 `SessionTreeReads.active`。并发等待会收到 `invalid_argument`，不干扰在途等待，也不写额外 trace。单次等待内以 `polling` 防重入。取消、超时、回调或设备异常、未 `await` 以及 `Session.close()` 均幂等释放槽位。

**三阶段内部协议与单条汇总日志。** 两种等待共用[协议 Schema](../../../../mcp_server/src/protocol/schemas.ts)的 `WaitForStepSchema`（`start` / `poll` / `finish`），平台适用范围见[方法注册表](../../../../mcp_server/src/protocol/method-specs.ts)。[内核执行入口](../../../../mcp_server/src/kernel/index.ts)让内部阶段直通 `dispatch`。结束时以实际方法名各写一条 trace 和时间线记录，保留轮询次数、命中与超时结果，包括失败时的汇总。

**末帧独立落盘。** 每次普通观察和每次有完成帧的等待都由[运行目录写入器](../../../../mcp_server/src/run-dir.ts)独立分配顺序文件，即使树内容相同也能从文件名区分不同观察。等待只在 `finish()` 保存最后一帧，中间帧和零帧超时都不写树文件。对外快照使用与普通观察相同的工作区相对路径，trace 保留运行目录相对路径。

**按需返回同一帧。** `tea.waitFor` 默认仍交回节点或 `null`，避免破坏已有的判空逻辑。启用 `includeSnapshot` 后，调用者可以核对命中时的上下文，超时也可以检查最后一帧，无需再抓一棵可能已经变化的树。Worker 收到有效帧先记住它，再判断是否还有时间执行选择函数。即使回包跨过截止时间，或下一次轮询未取得新帧，返回的快照也与主进程保存的末帧一致。超时不返回节点，完全没有完成帧时快照也为 `null`。正常结束后用 `finish()` 返回的路径构造[带路径的快照](../../../../mcp_server/src/repl/worker-sandbox.ts)，与回调视图共享解析结果和节点归属，既保留节点身份，也不让旧节点通过下一次等待的校验。选项在发起请求前校验，选择函数的异常原样抛出。

**前台信息与末帧。** Android 每轮复用[普通观察](../../../../mcp_server/src/kernel/observe.ts)并行读取树和 Activity，双边结算后才释放设备队列。任一边撞到等待截止时间都按超时处理，外层取消和其他读取错误向上传递。iOS 等待只取随树返回的 `app`。中间帧不更新 `observedPages`，结束时仅用最后一对完整结果调用 `session.observePage`。缺失或空前台记为 `null`，不从[后台事件轮询器](../../../../mcp_server/src/session/poller.ts)的旧基线回填。没有完成帧时保留会话原值，trace 前台为空。

## Alternatives considered

**普通抓树循环。** 双端原生定时按钮试验中，改变出现时刻就能让同样时长的按钮落在两次观察之间。缩短全局间隔会让普通观察也承担额外请求。

**Android 等待只读树。** 早期隔离原型中，串行和并行读取都找到全部短暂按钮，应用收到点击的次数分别为十次中的零次和三次，另一组只读树时八次均收到点击。此前为缩短单轮耗时选用只读树。现在需要按 Activity 区分同名控件并确认切页，因此接受并行读取时等待较慢一项的开销。

**让选择函数返回 `boolean`。** 暂缓。布尔命中没有对应节点，会让现有调用者难以区分命中结果和超时。页面等待有明确的快照返回值，节点选择仍只接受当前帧节点或空值。

**重新引入设备端条件匹配。** 等待和选择可以分开。把匹配移回设备会重新引入双端的正则、排序和歧义处理差异。

**只拒绝返回的 Promise。** 选择函数可能已经安排了后续点击。iOS 原生计数探针中，调用报错后按钮仍被触发。加入只读范围后，非法查询没有增加计数，随后的正常点击生效。

**逐帧落盘与逐轮记录日志。** 每次轮询都保存 UI 树并写入一条 trace 与时间线会快速产生大量重复快照、淹没操作主线。单条汇总记录与一次末帧落盘已能留下等待结果。

**按完整字节做 SHA-256 去重。** 现代动态 App 中，FPS 浮标、倒计时、时间、弹幕、呼吸动画和计数等都可能改变树的原始字节。预计相邻整棵树完全一致的命中率几乎为零，为此维护摘要、待写文件、失败重试与路径复用状态只会增加状态机复杂度。

**过滤动态元素后判断整棵树未变化。** 严禁忽略或过滤特定动态元素来判定整棵树未变化。倒计时结束、计数变化等本身可能就是需要核验的业务结果。针对某个 App 的过滤规则极易误吞真实变化，也会过拟合该 App。

**允许并发等待或沿用旧页面。** 并发等待会争抢同一会话的读树冷却并混淆末帧归属。缺少前台信息时回填旧页面或合成切换事件会伪造页面上下文。

## Consequences

Android 的树与 Activity 并行读取并非原子操作，转场时可能出现新页面名配旧树。要点击控件时仍需核对目标上下文，设备派发成功也不证明应用响应。

即使连续观察到相同内容，也会占用独立文件。中间轮询帧不留独立树文件，排查中间瞬态需按需在回调外记录或改用显式观察。需要同时等待多个条件时，把条件合并到同一个选择回调中。

上述小样本用于解释取舍，不能推断普遍命中率。若真实任务仍频繁漏检、观察干扰操作或等待造成明显负担，应按目标实际存续时间、应用响应、误触和请求成本重新评估。回归覆盖见[读树状态机测试](../../../../mcp_server/test/tree-reads.test.ts)、[运行时回归](../../../../mcp_server/test/repl-kernel.test.ts)、[取消与超时测试](../../../../mcp_server/test/cancellation.test.ts)与[契约门禁测试](../../../../mcp_server/test/contract-gates.test.ts)。
