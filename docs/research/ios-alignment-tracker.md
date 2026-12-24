# TEA iOS 适配对齐清单（持续更新）

> **文档用途**：作为 TEA 进入 iOS 开发前的**活文档**，记录已统一/已拍板的共识与待逐轮对齐的核心议题，不含主观选型推荐。  
> **关联调研文档**：
> - 生态全景：[ios-automation-ecosystem-survey.md](ios-automation-ecosystem-survey.md)
> - 模拟器 4 路深度调研（Context7 + 源码实证）：[ios-deep-dive-mechanisms-distribution-tree.md](ios-deep-dive-mechanisms-distribution-tree.md)
> - 真机方案深度剖析与评估（Mobile-MCP vs Appium 及其他大项目）：[ios-real-device-architecture-comparison.md](ios-real-device-architecture-comparison.md)  
> **最后更新**：2026-12-24

---

## 一、已统一与已拍板（当前共识）

### 1.1 总体路线与边界共识

| 维度 | 当前共识 |
|---|---|
| **平台拆分与归档统一** | 执行层 `platform` 枚举拆分为 **`android` / `ios-simulator` / `ios-device`**（各自直连对应 `DeviceProvider`，`tea_get_api_reference({ platform })` 各自如实呈现 API 差异与约束）；**归档输出层统一归属 `android` / `ios`**，无论模拟器还是真机，项目档案均共用同一份 `projects/<name>-ios/`（`platform: ios`），不分裂两套文档。 |
| **多平台差异哲学** | **不强求 100% 拟合 Android，同一入口内允许按平台分叉两套逻辑，绝不硬凹**；`parseTree`、`Session`、`TeaKernel`、`tea_run_code` 调用形态与返回结构按平台各自合理分化，由 `tea_get_api_reference({ platform })` 分别定义。 |
| **底层参考基准** | Helper 内嵌 `WebDriverAgentLib.framework`，由 TEA 提供协议和 `TeaIosCore`。固定版本、下载来源与校验值见 [ensure-wda.sh](../../apps/ios-helper/scripts/ensure-wda.sh)。 |
| **感知与树方向** | 沿用 **轻度裁剪的结构化无障碍树 + 截图（含视觉补位）**，整体做成类似当前 Android 的紧凑结构化树（层级 + 大小方位 + 通用语义属性），不强求 100% 与 Android 一致。 |
| **分发核心原则** | 对标 Android 内置 APK，**不能太复杂**。 |
| **MCP 顶层壳与档案** | 4 个顶层工具（`preflight`、`landing`、`tea_get_api_reference`、`tea_run_code`，见 [tools.ts](../../mcp_server/src/tools.ts)）、持久化 REPL、`inspect` / `ScreenshotHandle`、`fastFindByImage`、`runs/<id>/` 落盘与 `tea-archive`（`-ios` 后缀 + `platform: ios`）保持统一。 |

### 1.2 已拍板的平台差异处理边界

| 议题 | 已拍板结论 |
|---|---|
| **页面标识（`page` / `page_changed`）** | 业界黑盒项目均拿不到 App 内部页面名；iOS 忽略 `page` 与 `page_changed`，定稿为 **App 级字段 `app` 与事件 `app_changed`**。AI 通过树和截图自然能判断页面变化，App Map 联动按常规走即可。 |
| **瞬态提示与系统事件** | 仅监听**系统通知横幅**，系统能提供什么事件就记什么。 |
| **人工触控监听（`user_interaction`）** | 忽略，不做。 |
| **容器吞并子节点（`isAccessibilityElement = true`）** | 暂不管，由截图/视觉兜底。 |
| **元素定位与动作** | 统一在本地 UI 树中选定节点并通过 `node.click({ durationMs?, offset?, timeoutMs? })`（统一经 `POST /click_element` 派发）与 `tea.click(point, ...)` 执行，已移除设备端选择器；设计取舍见[统一在 UI 树中选择操作目标](../../.agents/notes/implemented/simplification/2026-12-23-tree-only-element-queries.md)。 |
| **抓树深度与频率** | 当前深度保护和转换预算见 [SnapshotPolicy.swift](../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/SnapshotPolicy.swift)，读树节奏与冷却收归 [SessionTreeReads](../../mcp_server/src/session/tree-reads.ts) 控制。 |
| **模拟器商店包与硬件外设限制** | 跳过，作为纯模拟器既有前提。 |
| **节点状态字段与遮挡边界** | 双端共有状态定稿为 **`focused`、`selected`、`checked`、`disabled`（沿用现行规则：正常不输出、禁用才输出 `disabled`）与 `password`**；Android 保持既有 `clickable` 等扩展不动；**iOS 节点经 `parseTree` 解析后严禁塞入 `clickable: false` 等 Android 专属假字段**。抓树不输出 `hittable`。点击前对跨进程、跨窗口遮挡的判定见 [OcclusionChecker.swift](../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/OcclusionChecker.swift)。同窗遮挡的取舍及误点风险见 [Agent Note](../../.agents/notes/implemented/architecture/2026-12-08-ios-same-window-occlusion.md)。 |
| **设备运行日志主动捕获** | **暂不做**（维持现有后台自动 Crash / ANR / Watchdog 落盘诊断即可）。 |
| **输入、剪贴板、粘贴、系统键与 `WKWebView`** | 按 DSH 单原语彻底正交拆解（方案 B）：废弃两步合体 `tea.paste`，文本输入定稿为纯已聚焦单步原语 **`tea.typeText`**（Android 支持 `append?` 与 `""` 原子清空，单次 `findFocusedInput()` + `ACTION_SET_TEXT`；iOS 仅接受文本字符串并委托 WDA `FBTypeText` 向当前焦点一次性派发键盘事件，拒绝 `append` 与 `""`，双端均彻底移除选择器、隐藏点击与焦点轮询）；新增全端通用纯单原语 **`tea.setClipboard(text)`**（Android 复用 `/clipboard`，`ios-simulator` 走 `simctl pbcopy`，`ios-device` 走设备内 Helper `POST /clipboard` 委托 WDA `FBPasteboard` 纯派发写入剪贴板，零 UI 副作用）；**`tea.pressKey("paste")`** 仅在 Android 支持（`KEYCODE_PASTE 279`），iOS 保持 `home`/`enter`/`backspace`（调 `"paste"` 直报 `unsupported_key`）。Android 文档引导 `setClipboard` 衔接 `pressKey("paste")`；iOS 文档按自身独立视角说明 `typeText` / `pressKey` 仅负责派发键盘事件（不保证一定生效，动作后通过观察确认）以及 `setClipboard` 配合点击/长按输入框点 `"Paste"` / `"粘贴"` 完成粘贴。不管 `WKWebView` `isInspectable`。 |

---

## 二、已在模拟器对齐阶段落地的机制（`dev/0.1.2`）

> 以下机制已完成 4 路并行调研（详见 [深度调研报告](ios-deep-dive-mechanisms-distribution-tree.md)）并已按计划 [2026-12-08-ios-simulator-maestro-alignment.md](../superpowers/plans/2026-12-08-ios-simulator-maestro-alignment.md) 落地合入 `dev/0.1.2`：

- **Maestro 轻底座 + 定向吸收 Appium/WDA 机制（已按 DSH 宪法复审收口）**：
  - 防抓树卡死与预算拆分：SpringBoard（1.2s）与 Active App（3.0s）独立预算 + 环路保护深度上限 `wdaCycleGuardMaxDepth = 62`（已在 `0.1.4` 移除节点数上限与截断尾行）；**不做 `getHierarchyWithFallback` 隐式降级**，`activeApp.snapshot()` 失败直接抛结构化错误（绝不回空 `200 OK`）；`GET /state` 与 `/wait_transient` 彻底剥离 `activeApp.snapshot()`；抓树阶段移除 `applyHittableFlags`。
  - 真失败真报错与零竞态：覆写 `record(_ issue: XCTIssue)` + 保护性 `setShouldHaltWhenReceivesControl(false)` + 请求级 `XCTIssueCollector` + `XCTestDriver` 入口 FIFO 异步串行门（除 `/ping` 外全路由串行化，消灭 `@MainActor` `await` 重入），**全部读写路由**统一纳入 `XCTIssue` 拦截，不再静默回 `200 OK`。
  - 横屏、手势、跨进程与标尺边界：iPhone 横屏坐标反演至 SpringBoard 竖屏系（`px ↔ pt` 全锁死在 Swift 底层）；未知旋转方向返回 `nil` 且直接省略显示（绝不硬猜 `90°`，树头输出 `[WxH]`，解析对象不输出 `rotation: null`）；彻底移除安全区估算、`swipe` 坐标夹紧与 `/ping` `safe_area` 字段（`dev/0.1.2` 初期触控/滑动曾暂用公开 `XCUICoordinate` 且 `swipe` `thenHoldForDuration: 0.0`；现行实现已统一改由 [PointerGesturePlanner.swift](../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/PointerGesturePlanner.swift) 规划竖屏指针轨迹并经 [WDABridge.m](../../apps/ios-helper/Runner/WDABridge.m) 的 `XCPointerEventPath` / `XCSynthesizedEventRecord` 事件合成派发）；跨进程偏移改用 Maestro 真实三信号（`windowContextID` + `isRemote` + `visibleFrame`）；`readScreenMetrics` 删除隐藏抓图与 `scale = 2.0` 硬编兜底，拿不到有效标尺直报 `display_metrics_unavailable`；输入与 `enter`/`backspace` 对齐 Maestro/WDA 走单次直发私有键盘事件合成（不拆首字、不硬睡 500ms，纯已聚焦输入）。
  - 诊断、协议校验与前台识别：`.ips` 识别放行 `platform === 7`；`parseIosUiSignals` 遇到损坏 `/state` 与 `waitTransient` 异常 `kind` 直接报错；前台识别内联在 `XCTestDriver.swift`（删除独立 `ForegroundAppResolver` 类），只如实返回系统实报前台 `bundleId` 或 `nil`（绝不硬编 `"com.apple.springboard"`；查不到前台时 `/state` 返 `active_app: null`，`/tree` 直接报错）。
- **轻度裁剪树与平台分叉**：
  - `CompactTreeFormatter` 补齐空壳压扁（`hoistSemanticEmpty`），并保留带非空 `id` 的 `Other`（防误删 React Native `testID`）；元素定位与动作已收敛为本地查树 + 节点引用（无设备端选择器）。
  - `tree-parser.ts` 按 `platform` 分叉：Android 保持原样不动，iOS 完全省略 `clickable` / `longClickable` / `focusable` / `checkable` / `inputType`。
  - `PlatformSchema` 开放 `EXPOSED_PLATFORMS = ["android", "ios-simulator"]`（见 [schemas.ts](../../mcp_server/src/protocol/schemas.ts)），配套覆盖 Swift（`TeaIosCore`）、TypeScript（`mcp_server`）与 Python（`tests/`）单元测试。

---

## 三、iOS 真机 Provider 与三端收口（已落地于 `dev/0.1.2`）

- **已拍板并落地约束**：
  - `platform` 枚举定稿为 **`ios-simulator`** 与 **`ios-device`**（与 `android` 并列），各自返回真实的运行时 API 差异；
  - 归档输出（App 档案 `projects/<name>-ios/`、地图缓存查表、YAML `platform: ios` 与自检）保持统一，模拟器和真机读写同一份 `-ios` 文档；
  - 设备端 Helper 的嵌入方式见 1.1。真机延续预编译未签名 `.ipa`（保留纯 `arm64` 的框架）和本地由内向外重签装机的方式；
  - **模拟器与真机统一设备内截屏**，均通过 Helper `GET /screenshot` 取图，图像处理与屏幕标尺见 [WDABridge.m](../../apps/ios-helper/Runner/WDABridge.m)；
  - **真机剪贴板（`setClipboard`）**：遵循 DSH 只承诺派发（经 WDA `FBPasteboard` 写入系统剪贴板，不切前台、不校验系统后台拦截，与 `typeText` 口径一致）；
  - **真机零编译拉起**：iOS 17–26 走 `xcrun devicectl device process launch --no-activate`；iOS 27+ 用已重签 `.app` 生成临时 `.xctestrun` 走 `xcodebuild test-without-building`（0 编译、0 `sudo`）；
  - **三端统一准备脚本与轻量化 `preflight`（方案 A）**：首次构建、重签、安装与升级全部拆出 `preflight`，收口到 `skills/tea/scripts/setup-helper.mjs`（实时输出进度与排错）；`preflight` 仅只读校验就绪、拉起已装 Helper 并握手，缺失/未构建/未重签/版本不匹配时统一返回 `helper_setup_required`（绝不静默编译或装包）；未指定 `.mobileprovision` 时自动扫描本机 Xcode 描述文件目录；
  - **真机 `closeApp` / `openUrl`**：归入设备侧 `apps/ios-helper/`（经 `TEAWDABridge` 委托 WDA `fb_openUrl:` 与带 5s 状态超时的 `terminate`，与 Appium/WDA、Mobile-MCP/`devicekit-ios`、Midscene、Maestro 真机做法一致）。
- **调研材料**：Mobile-MCP（`mobilecli` + `devicekit-ios`）、Appium（`xcodebuild` / `devicectl` / `appium-ios-remotexpc` / WDA 源码机制）、Mobilerun、Midscene、Maestro 社区及 `pymobiledevice3` / `go-ios` 真机深度对比见 [ios-real-device-architecture-comparison.md](ios-real-device-architecture-comparison.md)；初始实施方案见 [2026-12-09-ios-real-device-support.md](../superpowers/plans/2026-12-09-ios-real-device-support.md)（现行运行时契约与协议以 [guidance.ts](../../mcp_server/src/guidance.ts)、[ProtocolModels.swift](../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ProtocolModels.swift) 与 [XCTestDriver.swift](../../apps/ios-helper/Runner/XCTestDriver.swift) 为准）。

### 3.1 实测驱动的 `WebDriverAgentLib` 嵌入与 5 项核心修复（2026-12-10）

真实复杂 App 回归中暴露出 XCTest 60s 动画空闲阻塞、`/state` 键盘查询超时、2.0s 响应探测误杀、已抓快照超时丢弃与外接硬件键盘假 `ime` 等问题，现已按以下定稿落地（协议模型见 [ProtocolModels.swift](../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ProtocolModels.swift)，运行时观察与落盘见 [observe.ts](../../mcp_server/src/kernel/observe.ts)）：

1. 模拟器与真机共用 1.1 的依赖脚本，模拟器源码缓存键包含该脚本。空闲等待、快照深度与无障碍超时的启动配置见 `TEAWDABridge.configureWithSnapshotMaxDepth:`。
2. **彻底移除 `2.0s` `accessibilityDeadline` / `probeAccessibilityResponsiveness` 前置探测**：删除 `SnapshotEngine.swift` 探测方法与 `SnapshotPolicy.accessibilityDeadlineSec`，消除动画页上 `uiTree`/节点动作的误报中断。
3. **无阻塞 `GET /state` 与后置遍历预算**：删除 `AppAndAlertObserver.swift` 中 `/state` 的 `XCUIElementQuery.exists` 键盘探测（改为 O(1) 锁屏检查 + 轻量前景 `bundleId` + 快照缓存键盘状态，未采样时向 `TransientEventBuffer` 传 `keyboardVisible: nil`）；将 `sbDeadline`（`1.2s`）与 `appDeadline`（`3.0s`）移至 `snapshot()` 返回后计算，消灭已取回快照被截断为 `reason=timeout nodes=0` 的缺陷。
4. **Appium 风格仅屏内可见键盘判定**：[WindowPartitioner.swift](../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/WindowPartitioner.swift) 的 `WindowPartitioner.hasVisibleKeyboard` 检查与视口相交的屏内可见 `Key`/`Button`（要求带非空标签/标题），并剪除无可见内容的屏外硬件键盘外壳窗口，避免外接硬件键盘误报 `keyboardVisible: true`。
5. **原子单次 `uiTree()`（`{ app, tree }` 严丝合缝）**：iOS `GET /tree` 保持 `text/plain` 正文并通过 `X-Tea-Active-App` 响应头原子携带前景 `bundleId`；`DeviceProvider.tree()` 支持返回 `TreeCaptureResult`（`{ tree, page? }`），`TeaKernel.uiTree()` 先抓树并直接消费原子 `page`（iOS 零冗余前置 `GET /state`），仅在缺省时回退 `provider.page()`（保持对 Android APK 100% 兼容）。

### 3.2 全面切入 `WebDriverAgentLib` 核心引擎与冷启动无障碍就绪契约（2026-12-11）

为根除手写 XCTest 私有 API 维护债及 Rosetta / 重型 App 冷启动期间 `XCUIApplication.snapshot()` 触发 `testmanagerd` 60s `target session` 阻塞锁死串行门的问题，已落地以下全栈收敛（现行实现见 [XCTestDriver.swift](../../apps/ios-helper/Runner/XCTestDriver.swift)、[WDABridge.m](../../apps/ios-helper/Runner/WDABridge.m)、[session.ts](../../mcp_server/src/session.ts) 与 [guidance.ts](../../mcp_server/src/guidance.ts)）：

1. Helper 复用 WDA 的 HTTP 服务、XCTest 和无障碍快照能力，不启动 Appium 会话。TEA 直接拿前台应用的无障碍元素取快照，保留自己的窗口选择、短引用和就绪错误。当前分工见 [XCTestDriver.swift](../../apps/ios-helper/Runner/XCTestDriver.swift) 和 [WDABridge.m](../../apps/ios-helper/Runner/WDABridge.m)。
2. **诚实的非阻塞 iOS `openApp` 契约 + `tea.isAccessibilityReady(appId?)` + `app_not_ready`（HTTP 409）快速报错**：`openApp` 在 iOS 保持非阻塞纯派发并在 iOS 专属提示词中如实写明返回成功不等于无障碍就绪（Android 提示词与能力列表零变更）；`Session` 通过 `readinessWaitStartedAt`（见 [session.ts](../../mcp_server/src/session.ts)）跟踪各目标应用或前台等待耗时并在就绪或 `closeApp` 后清理；暴露仅 iOS 可用的 `tea.isAccessibilityReady(appId?: string)`（对应 `GET /accessibility_ready[?app_id=...]`，不计入 `uiTree` 500ms 节流；常规未就绪时返回 HTTP 200 + `ready=false` 及纯事实 `detail`，仅锁屏报 `device_locked`）；`GET /tree` 在前景应用尚未报告无障碍就绪或抓树遇 `kAXErrorServerNotFound` 时立即返回 HTTP 409 `app_not_ready`（Helper 返回纯事实错误消息，`next:` 轮询指引由 `failure.ts` 单一归口；`screenshot()`、坐标点击、纯已聚焦 `typeText()` 与系统按键不受拦截）。
3. **保留图片节点原始 `id` 不改写**：与 Appium、Maestro、mobile-mcp 一致，不对 iOS 图片节点的 `id`（`accessibilityIdentifier`）做截断或改写。

### 3.3 `tea.typeText` 纯聚焦拆分、诚实报错契约与同边界去重（2026-12-11，已对齐 `dev/0.1.5`）

1. **纯已聚焦文本输入 `tea.typeText` 拆分**：双端移除选择器查找、隐藏点击与焦点轮询，HTTP `POST /text` 简化为 `{ text, append? }`（Android）与 `{ text }`（iOS，空串直报 `invalid_argument`，仅锁屏校验 + WDA `FBTypeText` 派发）；聚焦输入框一律由调用方显式点击节点并确认焦点后再调 `tea.typeText(...)`。
2. **跨端同边界幽灵节点去重与统一点击契约**：Android 与 iOS 仅对同窗口、同控件类型、同语义文本/标签/ID（及 iOS `value`）且完全相同像素边界的重复幽灵节点去重；设备端选择器与多匹配默认动作已整体移除，统一改为本地 UI 树查询选定节点后调用 `node.click({ durationMs?, offset?, timeoutMs? })`（双端均经统一 `POST /click_element` 派发，并通过 `/ping` 的 `supportsClickElementDuration: true` 能力位协商）。
3. **iOS Helper 零降级诚实报错契约与诊断截屏配置**：截图转换后校验格式、方向与尺寸，拒绝把不合格的原图当成转换结果。清除 `UIImage` 尺寸回退、`UIScreen.bounds` 假兜底、`terminateApplication` 吞错伪造 `ok: true`、`springBoardFrameWithTimeout` 回退 `CGRectZero` 及全部快照静默 `try?` / `X-Tea-Warning`；主 App、SpringBoard 及活跃外部系统弹窗快照失败一律直接带清晰语义与简短错误名诚实报错（严格仅 `kAXErrorServerNotFound` 映射为 `app_not_ready` 并驱逐 PID 缓存，`kAXErrorIPCTimeout` 如实报 `timeout`）；树节点 `.focused` 仅读取 `hasKeyboardFocus` 避免 `WKWebView` 原生 `hasFocus` 污染；通过 `.xctestrun` `SystemAttachmentLifetime`/`UserAttachmentLifetime = keepNever` 与 `DisableDiagnosticScreenshots = YES` 关闭 XCTest 自动诊断截屏。
4. **`timeline:` 折叠连续 `isAccessibilityReady ready=false` 轮询**：将连续的 `ready=false` 轮询折叠为单条汇总行，`ready=true`、错误行及原始 `trace.jsonl` 保持完整。

### 3.4 内嵌 WDA 升级与应用内弹层（2026-12-21）

- 在 iOS 模拟器的同窗测试中，弹层和背景都可能被标记为模态。按标记裁剪会漏掉另一侧的控件。**直接抓树时保留系统能提供的两侧节点，由 Agent 选择目标**，代价是部分页面返回的节点更多、抓树耗时增加。
- 独立窗口可按 [API 参考](../../mcp_server/src/guidance.ts) 选择。同窗浮层没有独立窗口 ID，按节点区分。系统没有提供的正文仍需由调用方另行查看截图。
- [模拟器冒烟测试](../../apps/ios-helper/scripts/smoke-simulator.mjs) 会检查选窗和全树恢复。复测同窗弹层时，在同一窗口放两个各有按钮的同级视图，分别让上层、下层声明 `accessibilityViewIsModal`。每次冷启动 Helper 后，按全树、指定该窗口、再读全树的顺序核对两枚按钮。点击效果以应用实际收到的事件为准，遮挡边界见 1.2。

---

## 四、发版分发与持续跟进

- **纯模拟器 Helper 分发现状（已落地预编译包 + 本机源码缓存双轨）**：
  - 预编译免签通用模拟器包（`arm64` + `x86_64`）已通过 [build-simulator.sh](../../apps/ios-helper/scripts/build-simulator.sh)（`--package <out-dir>`）与 [release.yml](../../.github/workflows/release.yml) 流水线发布至 GitHub Release；本机源码开发模式仍保留 `~/.TEA/ios-helper/<version>-<arch>-<xcode>-<hash>` 编译缓存路径。
- **发版与真机能力开放跟进**：`ios-device` 暂未加入 `EXPOSED_PLATFORMS`（见 [schemas.ts](../../mcp_server/src/protocol/schemas.ts)）；每次正式发版均按 [release-checklist](../../.agents/skills/release-checklist/SKILL.md) 校验两端构建产物（Android APK + iOS 模拟器包）与版本号对齐。
