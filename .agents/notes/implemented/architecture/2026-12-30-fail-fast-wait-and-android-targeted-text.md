# Agent Note: 必达等待默认超时中断、10 秒限幅告警与 Android 目标绑定输入

Status: implemented

## Problem

在匿名 Android 真机多步脚本实测回放中，连续暴露出两类串联的结构性失效：

1. **无目标文本输入触发跨框焦点竞态与 `SecretRef` 错灌**：高速连发多步脚本时，点击密码框结束数毫秒后即发出无目标 `tea.typeText({ secretRef })`，而 Android UI 线程切焦与安全键盘切换耗时约 `178–204 ms`（同一回放中显式等 `focused` 的实测值）。旧版 [Android Helper 执行器](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/HelperCommandExecutor.kt) 查询全局 `findFocus(FOCUS_INPUT)` 命中了前一个仍保有焦点的明文输入框，将凭据直接写入非密码框并落进后续 UI 树，且输入调用未报错。
2. **等待超时静默返空导致连环超时与假 `ok`**：[等待决策](../feature/2026-12-23-wait-for-ui-node.md) 最初让 `tea.waitFor` / `tea.waitForPage` 超时返回 `null` / `{ node: null, snapshot }`。当脚本写成单行取 `.snapshot`（跳过 `if (!res.node)` 判空）时，非空末帧快照掩盖了超时失败，后续继续点击禁用按钮并连吃第二轮长超时（如 `11.7 s`），最终整段 `tea_run_code` 仍返回 `status: ok`。此外，部分脚本在缺少合理等待上限时会填入数十秒超时，失控空转耗时过长。

## Decision

本决策部分取代 [用新快照等待目标节点或 Android 页面](../feature/2026-12-23-wait-for-ui-node.md) 的“超时默认返回 `null`”语义，并部分取代 [用平台中立的执行模型公理指导多步脚本并守住单源边界](2026-12-29-mcp-execution-model-and-neutrality.md) 中“双端对称通过 `tea.typeText` 输入”及“暂不改造 `waitFor` 签名”的阶段性决定；继续严守单原语诚实执行原则（一个动作对应一次原子 OS 操作，不隐式代点、不隐式轮询）。

- **`waitFor` / `waitForPage` 默认超时抛 `wait_timeout` + `{ optional: true }` 探测分支**：
  - 在 [等待封装](../../../../mcp_server/src/repl/worker-wait.ts) 与 [等待执行器](../../../../mcp_server/src/kernel/wait-for.ts) 中，超时默认先执行 `finish()` 落盘末帧并释放 `SessionTreeReads.active`，随后抛出 `code: "wait_timeout"` 的 `Error`，将末帧 `UiTreeSnapshot | null` 挂载在不可枚举属性 `err.snapshot` 上，并在错误消息中携带有效耗时、轮询次数、前台页面与 `savedPath`。
  - 未捕获冒泡出 `tea_run_code` 时归类为 `ACTION_FAILURES`（[响应构造器](../../../../mcp_server/src/repl/response-builder.ts)，返回 `status: error` 与 `isError: false`），立即阻断后续动作；探测可选浮层或空态时显式传 `{ optional: true }` 保留返回 `null` / `{ node: null, snapshot }`。
  - 取消信号、断连、选择回调异常与外层超时仍原样向上抛出，不被 `optional: true` 吞掉。
- **单次等待 `10000 ms` 限幅并显式告警**：
  - [协议 Schema](../../../../mcp_server/src/protocol/schemas.ts) 与 [等待封装](../../../../mcp_server/src/repl/worker-wait.ts) 共用唯一常量 `MAX_WAIT_TIMEOUT_MS = 10_000` 与 `MAX_WAIT_REQUESTED_TIMEOUT_MS = 600_000`。入参 `timeoutMs > 10000` 时限幅至 `10000 ms`，并在 [调度器](../../../../mcp_server/src/kernel/dispatch.ts) 与 [时间线](../../../../mcp_server/src/timeline.ts) 统一输出告警（无论该次等待最终命中、超时还是报错，`trace.jsonl` 与 `timeline:` 均保留 `warning` 与 `requestedTimeoutMs`）。
  - [内置手册](../../../../mcp_server/src/guidance.ts) 仅声明 API 边界与 `optional: true` 用法，绝不按具体场景硬编码建议毫秒数（防过拟合）。
- **Android 强制目标绑定输入 `node.typeText(text, opts?)`（iOS 暂保留 `tea.typeText`）**：
  - 延续 [坐标与控件请求联合体模式](../simplification/2026-12-23-point-only-screen-clicks.md)，[协议 Schema](../../../../mcp_server/src/protocol/schemas.ts) 将输入请求拆为 `kind: "node"` 与 `kind: "focused"`，[方法注册表](../../../../mcp_server/src/protocol/method-specs.ts) 将 `tea.typeText` 标为 `iosOnly: true`。Android 调 `tea.typeText(...)`（无论参数个数）均在 [动作执行器](../../../../mcp_server/src/kernel/actions.ts) 报错指引改用 `node.typeText(text, opts?)`；iOS 仍由 `tea.typeText(text)` 保持 [非阻断焦点告警](2026-12-29-helper-zorder-bounds-and-ios-focus.md) 兼容自绘输入控件。
  - [Android Helper 服务端](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/CommandServer.kt) `POST /text` 强制要求非空、非 `null` 的 `ref`（否则返回 `400 invalid_argument`）。[Helper 执行器](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/HelperCommandExecutor.kt) 以 `timeoutMs = 0` 单次解析目标句柄，依次校验 `isEditable`（`not_editable`）与**节点焦点 + 目标窗口焦点**（复用 `resolveRefForAction` 已采集的 `windowSnapshots.isFocusedOrActive`，0 额外 IPC，避免模态弹窗覆盖时穿透写后台框；不满足报 `no_focus`），仅在校验全部通过后调用 `markActionBoundary()` 并在目标句柄上直接执行 `ACTION_SET_TEXT`；成功 `detail` 与异常消息仅引用 `ref`（绝不回带控件原有 `text`，防止非掩码敏感值泄漏与覆盖后展示旧值）。
  - [Ping 响应](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/protocol/Responses.kt) 新增 `supportsTargetedText = true`，MCP 侧在 [Helper HTTP 封装](../../../../mcp_server/src/device/helper-http.ts) 派发前拦截旧版 Helper 并抛 `helper_setup_required`。
  - [TreeDumper](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/TreeDumper.kt) 的 `isSemanticEmpty` 保留 `node.editable` 节点，确保无文本/提示/ID 的裸自定义输入框不被剪枝而失去 `@ref`。

## Alternatives considered

**在提示词或动作原语中为每次动作增加固定等待时间（`sleep`）。** 放弃原因：固定延时在大多数无切焦动作上白白拖慢多步流程，而遇到低端机或安全键盘冷启慢切焦时仍会错灌，且与按活体状态推进的原则冲突。

**保留 `waitFor` 默认返回 `null`，新增 `{ required: true }` 或新方法（如 `expectFor`），或仅靠提示词模板 `must()` 兜底。** 放弃原因：多步脚本中绝大多数等待属于必达门禁，实测已证明紧凑脚本易省略判空或忘传开关；默认抛错配合 `optional: true` 不增加顶层方法，且在 `v0.2.x` 阶段由 AI 读取最新手册实时生成脚本，不会破坏人工维护的静态代码库。

**在 `node.typeText` 内部隐式代点聚焦并轮询等待焦点，或仅在 MCP 层通过反复 `provider.tree()` 轮询实现。** 放弃原因：违背 TEA 单原语诚实执行原则——自动点击可能改变焦点事件、触发意外监听或重复点击已触发切焦的框，全树轮询既增加耗时又无法彻底闭合 TOCTOU；由调用方显式控制点击与 `waitFor(focused)`，Helper 单次严格校验目标节点与窗口焦点，职责最清晰。

**将 `waitFor` 最大超时硬限为 3 秒、保持 30 秒，或超过 10 秒直接报错 `invalid_argument`。** 放弃原因：匿名真机回放中正常网络登录实测耗时 `6.2 s`（14 polls），3 秒会误杀正常流程；30 秒空转过久；直接报错会无谓中断本可在 10 秒内命中的调用，限幅至 `10000 ms` 并显式输出告警兼顾安全上限与容错。

**同步改造 iOS 为强制 `node.typeText`。** 本轮暂缓。源码核查显示 iOS `XCTestDriver` 走全局 `FBTypeText` 且存在无 `@ref` 的自绘输入场景，强制要求 `ref` 会锁死该类用例；待后续专门设计 iOS 可选 `ref` + 单元素 `hasKeyboardFocus` 校验后再推进。

## Consequences

- 多步脚本遇到前置条件未达成时会立刻抛出带 `err.snapshot` 的 `wait_timeout`，不再连环超时并误报 `status: ok`；Android `node.typeText` 从物理上消除了跨框焦点竞态与 `SecretRef` 错灌风险，且旧版 Android Helper 会在调用前明确提示升级。
- 代价在于：Android 与 iOS 文本输入接口现阶段存在有意不对称（Android `node.typeText` vs iOS `tea.typeText`），由 [内置手册](../../../../mcp_server/src/guidance.ts)、[方法注册表](../../../../mcp_server/src/protocol/method-specs.ts) 与双语 README 显式标注；调用方在 Android 上必须先确认目标输入框获得焦点再输入，遇 `no_focus` 需自行补等或重新点击。
- 若后续实测发现某类合法等待普遍超过 10 秒导致高频触发限幅超时，或 iOS 端频繁暴露同键盘跨框错输，应依据实测日志重新评估上限值与 iOS 目标绑定输入方案。回归覆盖见 [Android Helper 单测](../../../../apps/android-helper/app/src/test/java/dev/tea/androidhelper/helper/HelperCommandExecutorTest.kt)、[Android 路由测试](../../../../apps/android-helper/app/src/test/java/dev/tea/androidhelper/helper/HelperApiTest.kt)、[运行时内核测试](../../../../mcp_server/test/repl-kernel.test.ts) 与 [取消与超时测试](../../../../mcp_server/test/cancellation.test.ts)。
