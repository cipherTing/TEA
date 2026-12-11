# TEA iOS 适配对齐清单（持续更新）

> **文档用途**：作为 TEA 进入 iOS 开发前的**活文档**，记录已统一/已拍板的共识与待逐轮对齐的核心议题，不含主观选型推荐。  
> **关联调研文档**：
> - 生态全景：[ios-automation-ecosystem-survey.md](ios-automation-ecosystem-survey.md)
> - 模拟器 4 路深度调研（Context7 + 源码实证）：[ios-deep-dive-mechanisms-distribution-tree.md](ios-deep-dive-mechanisms-distribution-tree.md)
> - 真机方案深度剖析与评估（Mobile-MCP vs Appium 及其他大项目）：[ios-real-device-architecture-comparison.md](ios-real-device-architecture-comparison.md)  
> **最后更新**：2026-12-11

---

## 一、已统一与已拍板（当前共识）

### 1.1 总体路线与边界共识

| 维度 | 当前共识 |
|---|---|
| **平台拆分与归档统一** | 执行层 `platform` 枚举拆分为 **`android` / `ios-simulator` / `ios-device`**（各自直连对应 `DeviceProvider`，`tea_get_api_reference({ platform })` 各自如实呈现 API 差异与约束）；**归档输出层统一归属 `android` / `ios`**，无论模拟器还是真机，项目档案均共用同一份 `projects/<name>-ios/`（`platform: ios`），不分裂两套文档。 |
| **多平台差异哲学** | **不强求 100% 拟合 Android，同一入口内允许按平台分叉两套逻辑，绝不硬凹**；`parseTree`、`Session`、`TeaKernel`、`tea_run_code` 调用形态与返回结构按平台各自合理分化，由 `tea_get_api_reference({ platform })` 分别定义。 |
| **底层参考基准** | 演进为以按需内嵌的 **`WebDriverAgentLib`（`v16.15.3`）** 作为底层设备核心引擎（不启动 `FBWebServer`，不向仓库 vendor 源码），搭配 TEA 自研轻量 Swift HTTP/串行协议壳、`TeaIosCore` 与 `simctl` / `devicectl` / 纯 Node.js `usbmuxd`。 |
| **感知与树方向** | 沿用 **轻度裁剪的结构化无障碍树 + 截图（含视觉补位）**，整体做成类似当前 Android 的紧凑结构化树（层级 + 大小方位 + 通用语义属性），不强求 100% 与 Android 一致。 |
| **分发核心原则** | 对标 Android 内置 APK，**不能太复杂**。 |
| **MCP 顶层壳与档案** | 5 个顶层工具、持久化 REPL、`inspect` / `ScreenshotHandle`、`fastFindByImage`、`runs/<id>/` 落盘与 `tea-archive`（`-ios` 后缀 + `platform: ios`）保持统一。 |

### 1.2 已拍板的平台差异处理边界

| 议题 | 已拍板结论 |
|---|---|
| **页面标识（`page` / `page_changed`）** | 业界黑盒项目均拿不到 App 内部页面名；iOS 忽略 `page` 与 `page_changed`，定稿为 **App 级字段 `app` 与事件 `app_changed`**。AI 通过树和截图自然能判断页面变化，App Map 联动按常规走即可。 |
| **瞬态提示与系统事件** | 仅监听**系统通知横幅**，系统能提供什么事件就记什么。 |
| **人工触控监听（`user_interaction`）** | 忽略，不做。 |
| **容器吞并子节点（`isAccessibilityElement = true`）** | 暂不管，由截图/视觉兜底。 |
| **抓树深度/节点上限与频率** | 深度/节点上限参考业界成熟大项目（WDA 默认 `50` / 硬上限 `62`）；调用频率沿用现有节流机制。 |
| **模拟器商店包与硬件外设限制** | 跳过，作为纯模拟器既有前提。 |
| **节点状态字段与遮挡边界** | 双端共有状态定稿为 **`focused`、`selected`、`checked`、`disabled`（沿用现行规则：正常不输出、禁用才输出 `disabled`）与 `password`**；Android 保持既有 `clickable` 等扩展不动；**iOS 节点经 `parseTree` 解析后严禁塞入 `clickable: false` 等 Android 专属假字段**。抓树不输出 `hittable`，点击前亦按 Maestro 方案不做 live `XCUIElement.isHittable` 二次反查，仅基于快照窗口做跨窗口遮挡拦截（软键盘/系统弹窗 → `target_occluded`）。 |
| **设备运行日志主动捕获** | **暂不做**（维持现有后台自动 Crash / ANR / Watchdog 落盘诊断即可）。 |
| **输入、剪贴板、粘贴、系统键与 `WKWebView`** | 按 DSH 单原语彻底正交拆解（方案 B）：废弃两步合体 `tea.paste`，文本输入定稿为纯已聚焦单步原语 **`tea.typeText`**（Android 支持 `append?` 与 `""` 原子清空，单次 `findFocusedInput()` + `ACTION_SET_TEXT`；iOS 仅接受文本字符串/对象并委托 WDA `FBTypeText` 向当前焦点一次性派发键盘事件，拒绝 `append` 与 `""`，双端均彻底移除选择器、隐藏点击与焦点轮询）；新增全端通用纯单原语 **`tea.setClipboard(text)`**（Android 复用 `/clipboard`，`ios-simulator` 走 `simctl pbcopy`，`ios-device` 走设备内 Helper `POST /clipboard` 委托 WDA `FBPasteboard` 纯派发写入剪贴板，零 UI 副作用）；**`tea.pressKey("paste")`** 仅在 Android 支持（`KEYCODE_PASTE 279`），iOS 保持 `home`/`enter`/`backspace`（调 `"paste"` 直报 `unsupported_key`）。Android 文档引导 `setClipboard` 衔接 `pressKey("paste")`；iOS 文档按自身独立视角说明 `typeText` / `pressKey` 仅负责派发键盘事件（不保证一定生效，动作后通过观察确认）以及 `setClipboard` 配合点击/长按输入框点 `"Paste"` / `"粘贴"` 完成粘贴。不管 `WKWebView` `isInspectable`。 |

---

## 二、已在模拟器对齐阶段落地的机制（`dev/0.1.2`）

> 以下机制已完成 4 路并行调研（详见 [深度调研报告](ios-deep-dive-mechanisms-distribution-tree.md)）并已按计划 [2026-12-08-ios-simulator-maestro-alignment.md](../superpowers/plans/2026-12-08-ios-simulator-maestro-alignment.md) 落地合入 `dev/0.1.2`：

- **Maestro 轻底座 + 定向吸收 Appium/WDA 机制（已按 DSH 宪法复审收口）**：
  - 防抓树卡死与预算拆分：SpringBoard（1.2s）与 Active App（3.0s）独立预算 + `maxTreeDepth = 50` / `maxTreeNodes = 4000` + `... truncated (...)` 显式尾行；**不做 `getHierarchyWithFallback` 隐式降级**，`activeApp.snapshot()` 失败直接抛结构化错误（绝不回空 `200 OK`）；`GET /state` 与 `/wait_transient` 彻底剥离 `activeApp.snapshot()`；抓树阶段移除 `applyHittableFlags`。
  - 真失败真报错与零竞态：覆写 `record(_ issue: XCTIssue)` + 保护性 `setShouldHaltWhenReceivesControl(false)` + 请求级 `XCTIssueCollector` + `XCTestDriver` 入口 FIFO 异步串行门（除 `/ping` 外全路由串行化，消灭 `@MainActor` `await` 重入），**全部读写路由**统一纳入 `XCTIssue` 拦截，不再静默回 `200 OK`。
  - 横屏、手势、跨进程与标尺边界：iPhone 横屏坐标反演至 SpringBoard 竖屏系（`px ↔ pt` 全锁死在 Swift 底层）；未知旋转方向返回 `nil` 且直接省略显示（绝不硬猜 `90°`，树头输出 `[WxH]`，解析对象不输出 `rotation: null`）；彻底移除安全区估算、`swipe` 坐标夹紧与 `/ping` `safe_area` 字段（触控/滑动保持公开 `XCUICoordinate` 不动且 `swipe` `thenHoldForDuration: 0.0`）；跨进程偏移改用 Maestro 真实三信号（`windowContextID` + `isRemote` + `visibleFrame`）；`readScreenMetrics` 删除隐藏抓图与 `scale = 2.0` 硬编兜底，拿不到有效标尺直报 `display_metrics_unavailable`；输入与 `enter`/`backspace` 对齐 Maestro/WDA 走单次直发私有键盘事件合成（不拆首字、不硬睡 500ms，无 `target` 不做光标预检，带 `target` 点击后禁复用旧 `match`）。
  - 诊断、协议校验与前台识别：`.ips` 识别放行 `platform === 7`；`parseIosUiSignals` 遇到损坏 `/state` 与 `waitTransient` 异常 `kind` 直接报错；前台识别内联在 `XCTestDriver.swift`（删除独立 `ForegroundAppResolver` 类），只如实返回系统实报前台 `bundleId` 或 `nil`（绝不硬编 `"com.apple.springboard"`；查不到前台时 `/state` 返 `active_app: null`，`/tree` 直接报错）。
- **轻度裁剪树与平台分叉**：
  - `CompactTreeFormatter` 补齐空壳压扁（`hoistSemanticEmpty`），并保留带非空 `id` 的 `Other`（防误删 React Native `testID`）；动作定位默认 `visibleOnly: true`。
  - `tree-parser.ts` 按 `platform` 分叉：Android 保持原样不动，iOS 完全省略 `clickable` / `longClickable` / `focusable` / `checkable` / `inputType`。
  - 已打开 `PlatformSchema` 的 `"ios"` 闸门并补齐 Swift（34 tests）+ TypeScript（167 tests）+ Python（30 tests）单元测试。

---

## 三、iOS 真机 Provider 与三端收口（已落地于 `dev/0.1.2`）

- **已拍板并落地约束**：
  - `platform` 枚举定稿为 **`ios-simulator`** 与 **`ios-device`**（与 `android` 并列），各自返回真实的运行时 API 差异；
  - 归档输出（App 档案 `projects/<name>-ios/`、地图缓存查表、YAML `platform: ios` 与自检）保持统一，模拟器和真机读写同一份 `-ios` 文档；
  - 设备端 Helper 保留 TEA 轻量 Swift HTTP/串行协议壳与 `TeaIosCore`（不启动 `FBWebServer`、不引入 Appium Server、不向 TEA Git 仓库 vendor WDA 源码），并通过方案 A（`scripts/ensure-wda.sh` 按固定版本拉取缓存 `appium/WebDriverAgent` `v16.15.3`，BSD-3-Clause）内嵌 `WebDriverAgentLib.framework` 作为底层设备核心引擎（详见 3.2）；真机延续 **Mobile-MCP 式的预编译未签名 `.ipa`（保留纯 `arm64` `WebDriverAgentLib.framework`）+ 自动推导 Bundle ID 本地由内向外重签装机（零编译）**；
  - **模拟器与真机统一设备内截屏与真实尺寸解析**：`ios-simulator` 已移除 `simctl io screenshot` 外部路径，与 `ios-device` 统一走设备内 Helper `GET /screenshot`（已切入 WDA `FBScreenshot` + `FBImageProcessor`）；屏幕尺寸以 `springboard.frame` + `UIScreen.main.nativeBounds` 为准，避开 `XCTRunner.app` 3.5 寸兼容模式截断；
  - **真机剪贴板（`setClipboard`）**：遵循 DSH 只承诺派发（经 WDA `FBPasteboard` 写入系统剪贴板，不切前台、不校验系统后台拦截，与 `typeText` 口径一致）；
  - **真机零编译拉起**：iOS 17–26 走 `xcrun devicectl device process launch --no-activate`；iOS 27+ 用已重签 `.app` 生成临时 `.xctestrun` 走 `xcodebuild test-without-building`（0 编译、0 `sudo`）；
  - **三端统一准备脚本与轻量化 `preflight`（方案 A）**：首次构建、重签、安装与升级全部拆出 `preflight`，收口到 `skills/tea/scripts/setup-helper.mjs`（实时输出进度与排错）；`preflight` 仅只读校验就绪、拉起已装 Helper 并握手，缺失/未构建/未重签/版本不匹配时统一返回 `helper_setup_required`（绝不静默编译或装包）；未指定 `.mobileprovision` 时自动扫描本机 Xcode 描述文件目录，且 `preflight` 返回结果与 `trace.jsonl` 通过 `setupNotes` 如实透出本次 `.ipa`、描述文件来源、推导 Bundle ID、缓存与拉起路径；
  - **真机 `closeApp` / `openUrl`**：归入设备侧 `apps/ios-helper/`（经 `TEAWDABridge` 委托 WDA `fb_openUrl:` 与带 5s 状态超时的 `terminate`，与 Appium/WDA、Mobile-MCP/`devicekit-ios`、Midscene、Maestro 真机做法一致）。
- **调研材料**：Mobile-MCP（`mobilecli` + `devicekit-ios`）、Appium（`xcodebuild` / `devicectl` / `appium-ios-remotexpc` / WDA 源码机制）、Mobilerun、Midscene、Maestro 社区及 `pymobiledevice3` / `go-ios` 真机深度对比见 [ios-real-device-architecture-comparison.md](ios-real-device-architecture-comparison.md)；初始实施方案见 [2026-12-09-ios-real-device-support.md](../superpowers/plans/2026-12-09-ios-real-device-support.md)（后续方案 A、统一设备内截屏与热路径优化现行口径以 `docs/development/` 为准）。

### 3.1 实测驱动的 `WebDriverAgentLib` 嵌入与 5 项核心修复（2026-12-10）

真实复杂 App 回归中暴露出 XCTest 60s 动画空闲阻塞、`/state` 键盘查询超时、2.0s 响应探测误杀、已抓快照超时丢弃与外接硬件键盘假 `ime` 等问题，现已按以下定稿落地并同步至 [helper-protocol.md](../development/helper-protocol.md) 与 [storage.md](../development/storage.md)：

1. **方案 A 内嵌 `WebDriverAgentLib.framework` 并关闭 XCTest 空闲等待**：新增 `apps/ios-helper/scripts/ensure-wda.sh`（被 `build-simulator.sh` 与 `build-device-unsigned.sh` 自动调用，缓存于 `${TEA_WDA_CACHE_DIR:-~/.TEA/cache/WebDriverAgent/v16.15.3}`，支持 `TEA_WDA_DIR` 本地覆盖），启动期由 `TEAWDABridge` 将 `FBConfiguration` 设为 `waitForIdleTimeout = 0`、`animationCoolOffTimeout = 0`、`accessibilityDeadline = 0` 及对齐的 `snapshotMaxDepth`/`snapshotMaxChildren`（不启动 `FBWebServer`）；真机未签名 `.ipa` 保留无头文件纯 `arm64` `WebDriverAgentLib.framework` 并由 `resigner.ts` 由内向外重签，模拟器源码哈希同步纳入 `.h`/`.m` 与 `scripts/ensure-wda.sh`。
2. **彻底移除 `2.0s` `accessibilityDeadline` / `probeAccessibilityResponsiveness` 前置探测**：删除 `SnapshotEngine.swift` 探测方法与 `SnapshotPolicy.accessibilityDeadlineSec`，消除动画页上 `uiTree`/选择器动作的误报中断。
3. **无阻塞 `GET /state` 与后置遍历预算**：删除 `AppAndAlertObserver.swift` 中 `/state` 的 `XCUIElementQuery.exists` 键盘探测（改为 O(1) 锁屏检查 + 轻量前景 `bundleId` + 快照缓存键盘状态，未采样时向 `TransientEventBuffer` 传 `keyboardVisible: nil`）；将 `sbDeadline`（`1.2s`）与 `appDeadline`（`3.0s`）移至 `snapshot()` 返回后计算，消灭已取回快照被截断为 `reason=timeout nodes=0` 的缺陷。
4. **Appium 风格仅屏内可见键盘判定**：`WindowPartitioner` 引入视口相交校验（`visibleKeyboardScreenFrame`），要求存在屏内可见 `Key`/`Button`（或非全屏背景可见叶节点）并按可见内容计算 `ime` 边界；外接硬件键盘导致的屏外键盘不再输出虚假全屏 `ime` 窗口，且回报 `keyboardVisible: false`。
5. **原子单次 `uiTree()`（`{ app, tree }` 严丝合缝）**：iOS `GET /tree` 保持 `text/plain` 正文并通过 `X-Tea-Active-App` 响应头原子携带前景 `bundleId`；`DeviceProvider.tree()` 支持返回 `TreeCaptureResult`（`{ tree, page? }`），`TeaKernel.uiTree()` 先抓树并直接消费原子 `page`（iOS 零冗余前置 `GET /state`），仅在缺省时回退 `provider.page()`（保持对 Android v0.1.1 APK 100% 兼容）。

### 3.2 全面切入 `WebDriverAgentLib` 核心引擎与冷启动无障碍就绪契约（2026-12-11）

为根除手写 XCTest 私有 API 维护债及 Rosetta / 重型 App 冷启动期间 `XCUIApplication.snapshot()` 触发 `testmanagerd` 60s `target session` 阻塞锁死串行门的问题，已落地以下全栈收敛并同步至 [helper-protocol.md](../development/helper-protocol.md)、[architecture.md](../development/architecture.md)、[mcp.md](../development/mcp.md) 与 [decisions.md](../development/decisions.md)：

1. **全量设备能力委托至内嵌 `WebDriverAgentLib.framework`（`v16.15.3`）**：通过 `TEAWDABridge` 直接 `#import` WDA 真实头文件，将用例基类（`FBFailureProofTestCase`）、配置（`FBConfiguration` + `FBSetCustomParameterForElementSnapshot`）、前景/锁屏探测（`FBXCAXClientProxy`、`XCUIApplication+FBHelpers`、`XCUIDevice+FBHelpers`）、直连 AX 快照与短超时（`withAXTimeout:do:` + `snapshotForElement:attributes:inDepth:YES`，绕过 `XCUIElementQuery._executeWithError:` 的 `automationSession` 60s 阻塞）、手势（`FBTouchAction`/`FBXCTestDaemonsProxy`）、输入与按键（`FBTypeText`、`fb_pressButton:`）、截屏（`FBScreenshot` + `FBImageProcessor`）、剪贴板（`FBPasteboard`）、URL（`fb_openUrl:`）与杀进程统一收敛至 WDA 核心引擎；彻底删除 `EventSynthesizer.swift` 与全部手写 `unsafeBitCast`/运行时反射/重复 `defaultParameters` swizzle，TEA 自身仅保留 17 路由 HTTP/串行协议壳、`TeaIosCore` 格式化/匹配/事件层与 `app_not_ready` 守卫（仍不启动 `FBWebServer`）。
2. **诚实的非阻塞 iOS `openApp` 契约 + 零参数 `tea.isAccessibilityReady()` + `app_not_ready`（HTTP 409）快速报错**：`openApp` 在 iOS 保持非阻塞纯派发并在 iOS 专属提示词中如实写明返回成功不等于无障碍就绪（Android 提示词与能力列表零变更）；`Session.pendingLaunchAppId` 透明跟踪待启动目标并在就绪、树/选择器操作成功或 `closeApp`/`openUrl`/`pressKey("home")` 派发后自动清零；暴露仅 iOS 可用的零参数 `tea.isAccessibilityReady()`（对应 `GET /accessibility_ready[?app_id=...]`，不计入 `uiTree` 500ms 节流）；`/tree` 与全部选择器路由透传可选 `target_app`，在目标应用或前景应用无障碍尚未就绪（或遇 `kAXErrorServerNotFound`）时立即返回 HTTP 409 `app_not_ready`（Helper 返回纯事实 `detail`，`next:` 轮询指引由 `failure.ts` 单一归口；`screenshot()`、坐标点击、纯已聚焦 `typeText()` 与系统按键不受拦截）。
3. **保留图片节点原始 `id` 不改写**：与 Appium、Maestro、mobile-mcp 一致，不对 iOS 图片节点的 `id`（`accessibilityIdentifier`）做截断或改写。

### 3.3 `tea.typeText` 纯聚焦拆分、诚实报错契约、同边界去重与多匹配告警（2026-12-11）

1. **纯已聚焦文本输入 `tea.typeText` 拆分**：双端移除选择器查找、隐藏点击与焦点轮询，HTTP `POST /text` 简化为 `{ text, append? }`（Android）与 `{ text }`（iOS，空串直报 `invalid_argument`，仅锁屏校验 + WDA `FBTypeText` 派发）；聚焦输入框一律由调用方显式 `tea.click(...)` + 等待 `>= 200ms` 后再调 `tea.typeText(...)`。
2. **跨端同边界幽灵节点去重与多匹配软告警**：Android 与 iOS 仅对同窗口、同控件类型、同语义文本/标签/ID（及 iOS `value`）且完全相同像素边界的重复幽灵节点去重；选择器动作（`click`/`longPress`/`swipe({ within })`）在去重后仍多匹配且未显式指定 `matchIndex` 时默认作用于 `matchIndex=0` 并经 `SimpleResponse.warning` → `ActionResult.warning` / `timeline:` 显式告警，不再以 `ambiguous_element` 硬失败。
3. **iOS Helper 零降级诚实报错契约与诊断截屏配置**：清除 `FBImageProcessor` 回退原图、`UIImage` 尺寸回退、`UIScreen.bounds` 假兜底、`terminateApplication` 吞错伪造 `ok: true`、`springBoardFrameWithTimeout` 回退 `CGRectZero` 及全部快照静默 `try?` / `X-Tea-Warning`；主 App、SpringBoard 及活跃外部系统弹窗快照失败一律直接带清晰语义与简短错误名诚实报错（严格仅 `kAXErrorServerNotFound` 映射为 `app_not_ready` 并驱逐 PID 缓存，`kAXErrorIPCTimeout` 如实报 `timeout`）；树节点 `.focused` 仅读取 `hasKeyboardFocus` 避免 `WKWebView` 原生 `hasFocus` 污染；通过 `.xctestrun` `SystemAttachmentLifetime`/`UserAttachmentLifetime = keepNever` 与 `DisableDiagnosticScreenshots = YES` 关闭 XCTest 自动诊断截屏。
4. **`timeline:` 折叠连续 `isAccessibilityReady ready=false` 轮询**：将连续的 `ready=false` 轮询折叠为单条汇总行，`ready=true`、错误行及原始 `trace.jsonl` 保持完整。

---

## 四、后期再议（发版与打包阶段）

- **纯模拟器 Helper 的长期分发模式**（当前开发期沿用本机源码编译 + 源码哈希缓存）：
  - **选项 1A（预编译免签模拟器包随 npm 或首次自动拉取，对齐 Maestro / `devicekit-ios`）**：用户端零编译、秒启动；需在 macOS CI 编 `arm64`/`x86_64` 包并设定低 Deployment Target，大版本 Xcode 变更时跟进发版。
  - **选项 1B（百 KB Swift 源码随 npm 包 + 按本机 Xcode 编译一次永久缓存）**：包体极小、跨 Xcode 最稳、无需 CI 产二进制；首次启动需等本机编一次（约 20–40s）。
  - **选项 1C（预编译优先 + 失败/不兼容时回退本机源码编译）**：兼顾多数人秒启与极端 Xcode 版本的兜底，工程维护量略高于单一选项。
- **GitHub Workflow / CI 与 npm / Release 打包升级清单**：结合三端 Helper 资产与实机/模拟器端到端回归，在正式发版前按 `.agents/skills/release-checklist/SKILL.md` 收口。
