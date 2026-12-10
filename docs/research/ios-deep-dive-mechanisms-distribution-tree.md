# iOS 模拟器底层机制、分发模式与轻度界面树深度调研报告

> **文档性质**：基于 Context7 官方文档库与头部项目源码核查的**纯客观技术调研存档**，不含任何选型结论或主观倾向。  
> **调研日期**：2026-12-09  
> **对标项目（仅一线活跃大项目）**：`mobile-dev-inc/Maestro`、`appium/appium-xcuitest-driver` & `appium/WebDriverAgent`、`mobile-next/mobile-mcp`（`mobilecli` / `devicekit-ios` / `mobilewright`）、`web-infra-dev/midscene`（`@midscene/ios`）、`droidrun/mobilerun`、`getsentry/MobileBuildMCP` & `cameroncooke/AXe`。  
> **主要 Context7 文档源**：`/appium/appium-xcuitest-driver`、`/mobile-dev-inc/maestro`（辅以各项目 2025–2026 GitHub 源码与发布说明交叉核实）。

---

## 一、Maestro 底座机制 & Appium/WDA 可借鉴的底层技术

### 1.1 Maestro iOS Simulator Runner 真实机制（`maestro-ios-xctest-runner`）

- **进程与服务形态**：
  - 入口为无限循环 `XCTestCase`（`maestro_driver_iosUITests.testHttpServer()`），内部绑定 `FlyingFox.HTTPServer` 在 `127.0.0.1`（端口通过 `PORT` / `SIMCTL_CHILD_PORT` 注入，默认 `22087`，超时 `100s`），对外提供 23 条 HTTP 路由（`status`、`viewHierarchy`、`touch`、`swipe`、`swipeV2`、`inputText`、`screenshot`、`isScreenStatic`、`pressKey`、`eraseText`、`deviceInfo`、`setOrientation`、`setPermissions`、`keyboard`、`runningApp` 等）。
  - 宿主机 `LocalXCTestInstaller.kt` / `LocalSimulatorUtils.kt` 支持两种启动路径：常规 `xcodebuild test-without-building -xctestrun ...`，以及本地模拟器直接 `xcrun simctl launch --console --terminate-running-process <UDID> dev.mobile.maestro-driver-iosUITests.xctrunner`（通过 `SIMCTL_CHILD_PORT` 传参）。
  - 健康探测轮询 `GET /status`（iOS 默认启动超时 `120s`）；异常时自动杀进程重装拉起（默认 `reinstallDriver = true`）。
- **抓树与窗口归并（`ViewHierarchyHandler.swift`）**：
  - 节点模型 `AXElement` 来自 `XCUIElement.snapshot().dictionaryRepresentation`。
  - **超深树回退（`getHierarchyWithFallback`）**：当页面超过 XCTest 约 60 层快照上限导致 `snapshot()` 抛错时，自动降级为递归分片抓取子元素快照。
  - **远程跨进程子窗坐标修正（`crossProcessWindowOffset`）**：针对系统 Picker / Share Sheet 等远程子窗返回局部坐标而非屏幕坐标的问题，用 **3 信号守卫**（`windowContextID` 边界变化 + `containsRemoteSubtree(snapshot)` + 有限 `visibleFrame`）计算 `CGVector(dx: visibleFrame.x - rawFrame.x, dy: visibleFrame.y - rawFrame.y)` 累加到子树，避免把普通进程内裁切（如 `UITextEffectsWindow`）误当成坐标偏移。
  - 显式合并前景 App、SpringBoard 状态栏（`fullStatusBars`）与 `com.apple.SafariViewService` WebView，支持 `SIMCTL_CHILD_snapshotKeyHonorModalViews`（控制是否穿透模态遮罩）。
- **绕开 XCTest 手势静默等待**：
  - `TouchRouteHandler` / `SwipeRouteHandler` 不走高层 `XCUIElement` 点击，而是构造 `EventRecord` 并经 `RunnerDaemonProxy` 调私有 `_XCT_synthesizeEvent:completion:` 直接注入触摸，绕开 XCTest 内置动画静默卡顿；需要等页面稳定时，独立提供 `GET /isScreenStatic`（连续两帧 `XCUIScreen.main.screenshot()` PNG 做 SHA-256 哈希比对）。
- **已知痛点（2025–2026）**：
  - 跨大版本 Xcode（如 Xcode 16 / 26）升级时，预编译 `.xctestrun` 可能出现 `test-without-building` 立刻退出或端口绑定超时（`IOSDriverTimeoutException`），需维护者重编发版；依赖私有 `activeAppsInfo()` 与 `_XCT_synthesizeEvent:completion:` 存在随 SDK 升级维护的成本。

### 1.2 Appium / WebDriverAgent (WDA) 核心底层机制清单

| 机制 / 设置项 | 所在位置与版本事实 | 解决的问题与实现原理 | 代价 / 边界 |
|---|---|---|---|
| **`snapshotMaxDepth`** | `FBXCAXClientProxy.m` / `FBConfiguration.snapshotRequestParameters`（默认 `50`，有效范围 `1..62`） | 传入 `XCAXClient_iOS` 快照 IPC 参数，限制递归深度，防 `testmanagerd` 抓树超时与 OOM。超过 `62` 是 XCTest 硬上限，会直接报 `kAXErrorIllegalArgument`。 | 需代理/调用私有 `XCAXClient_iOS`（公开 `XCUIElement.snapshot()` 默认无此 IPC 参数，但公开路径更快更省内存、抗 Xcode 升级更强）。 |
| **`snapshotMaxChildren`** | `appium-xcuitest-driver` v10.25.0+（默认 `INT_MAX`） | 限制单个父节点下返回的子节点上限，防止超宽列表/网格撑爆快照。 | 设过低可能漏掉长列表靠后元素。 |
| **`accessibilityDeadline`** | WDA 16.8.0 / `appium-xcuitest-driver` v12.8.0+（默认 `0` 关闭） | **抓树前先探测前台 App 主线程 RunLoop 是否在指定秒数内响应**；解决 XCTest 抓树 IPC 本身没有超时上限、遇主线程死锁或高帧动画永久挂起的问题。 | 阈值设太短会在正常长动画期间触发误报。 |
| **跳过昂贵属性**<br>`pageSourceExcludedAttributes` & `includeHittableInPageSource` | `lib/commands/source.ts`、`docs/reference/settings.md`（`includeHittableInPageSource` **默认 `false`**） | WDA 的 `visible`（`fb_isVisible`）、`accessible`（`fb_isAccessibilityElement`）和 `hittable`（`isHittable`）都不是快照免费属性，需逐节点向无障碍层做几何/命中测试；默认关闭 `hittable`、按需排除 `visible,accessible` 可显著提速。 | 排除后整棵树不再附带对应布尔标记（改为在真正点击目标时按需检查）。 |
| **空闲/动画静默控制**<br>`waitForIdleTimeout` & `animationCoolOffTimeout` | `XCUIApplicationProcess+FBQuiescence.m`（默认 `10s` / `2s`，设 `0` 禁用）；注：`waitForQuiescence` 已于 2026-04 v11.0.0 移除 | 截断 XCTest 对主线程空闲与动画结束的无限等待，防止持续动画/视频页卡死交互。 | Xcode 16 曾改断 `waitForQuiescenceIncludingAnimationsIdle:` 选择器（WDA 8.9.1 修复），私有 swizzling 需随 Xcode 维护。 |
| **错误与 `XCTIssue` 拦截**<br>`FBFailureProofTestCase` | `WebDriverAgentLib/Utilities/FBFailureProofTestCase.m` | 解决长驻 XCTest 服务中 `continueAfterFailure = YES` 导致动作失败被静默吞掉并返回 `200 OK` 的问题：同时设 `shouldHaltWhenReceivesControl = NO` 并覆写 `recordIssue:(XCTIssue *)` 捕获每次失败。 | 与 Maestro 在热路径直接调用可抛错 API（`do/catch`）形成两条可选容错路径。 |
| **手势合成** | 私有 `XCPointerEventPath` / `XCSynthesizedEventRecord`；公开 `XCUICoordinate.press(forDuration:thenDragTo:withVelocity:thenHoldForDuration:)` | 私有路径支持多指、曲线、毫秒级时间轴与零静默等待；公开 `press(...withVelocity:thenHoldForDuration:)` 抗 Xcode 升级且提供速度与终点停顿参数（通过 `holdDuration` 可消除松手惯性）。 | 公开 API 仅限单指直线；私有路径依赖 `XCTestCore` 内部类。 |
| **横屏坐标反演** | `WebDriverAgentLib/Utilities/FBMathUtils.m`（`FBInvertPointForApplication` / `FBAdjustDimensionsForApplication`） | iPhone 上 SpringBoard 锁定竖屏，App 切横屏后 XCTest 触控与尺寸空间可能仍锚在竖屏坐标；按 `application.interfaceOrientation` 做宽高交换与 90° 坐标反演。 | Maestro 用 `ScreenSizeHelper.orientationAwarePoint` + `EventRecord(orientation: .portrait)` 实现等价变换。 |
| **系统弹窗识别（含 iOS 18+ 变更）** | `FBAlert.m`、`respectSystemAlerts`、`defaultActiveApplication` | 显式查询 `com.apple.springboard`（而非依赖被动且不可靠的 `addUIInterruptionMonitor`）；**iOS 18+ 受限通讯录权限框迁出 SpringBoard**，改为独立进程 `com.apple.ContactsUI.LimitedAccessPromptView`。 | `respectSystemAlerts=true` 会在每次查前台 App 时增加一次弹窗检查耗时。 |

---

## 二、纯模拟器 Helper 分发、打包与启动模式（对标 Android 内置 APK）

经核查各大一线项目的真实构建脚本、发布包与源码，纯模拟器生态中实际存在 **4 种成熟分发范式**：

### 2.1 各大项目实况核查

1. **`mobile-dev-inc/Maestro`（预编译进发布包，用户零编译）**：
   - 维护者/CI 运行 `build-maestro-ios-runner.sh`，把 3 个免签名模拟器产物直接打进 CLI 发布 JAR：`maestro-driver-ios.zip`、`maestro-driver-iosUITests-Runner.zip`、`maestro-driver-ios-config.xctestrun`。
   - 用户端**不编译源码**；运行时解压到系统临时目录，用 `xcodebuild test-without-building` 或 `xcrun simctl launch` 拉起。
   - **跨 Xcode 实况**：多数小版本平滑通用，但遇到 Xcode 16 / Xcode 26 等大版本升级时，预编译 `.xctestrun` 会偶发退出/超时，需要维护者重编发新 CLI 版本。
2. **`mobile-next/mobile-mcp` + `mobilecli` + `devicekit-ios`（分架构 CLI + 预编译模拟器/真机包，用户零编译）**：
   - `@mobilenext/mobilecli` 通过 npm `optionalDependencies` 按 OS/CPU 分包（如 `@mobilenext/mobilecli-darwin-arm64`）。
   - 2026-05 起模拟器用自研 Swift XCTest JSON-RPC 服务端 `devicekit-ios` 替代 WDA；发布构建按架构打预编译 zip（`devicekit-ios-Sim-arm64.zip` / `x86_64.zip`），**显式指定低目标版本 `IPHONEOS_DEPLOYMENT_TARGET=14.0`** 以获得向上兼容新 iOS 运行时的二进制兼容能力；用户首次连接时自动安装，几秒就绪。
   - 2026-09 起真机也同步切至 `devicekit-ios-unsigned.ipa` + `mobilecli` 自动读取 `.mobileprovision` 重签部署与后台隧道守护，并彻底移除外部 `go-ios` CLI 依赖（真机拆解见 [ios-real-device-architecture-comparison.md](ios-real-device-architecture-comparison.md)）。
3. **`appium/appium-xcuitest-driver` + WDA（双模式：默认源码本地编 / v11.5+ 预编译免 `xcodebuild`）**：
   - **默认模式**：npm 里只放 `WebDriverAgent.xcodeproj` 源码，首次在用户本机执行 `xcodebuild build-for-testing` 缓存进 `DerivedData`（冷启动 ~20–40s+），后续复用缓存。
   - **v11.5.0+ / WDA v13+ 预编译模式（要求 iOS 17+）**：CI 在 GitHub Releases 发布预编译模拟器 `.app`（注：模拟器包因需内嵌 XCTest 框架，体积大于真机包）；用户通过 `download-wda --kind=sim` 拉取后配 `usePreinstalledWDA: true` + `prebuiltWDAPath`，**启动会话时完全跳过 `xcodebuild`**（因 XCTest 包无 `CFBundleVersion`，每次会话重新安装 `.app`）。
4. **`getsentry/MobileBuildMCP` + `cameroncooke/AXe`（宿主机预编译二进制，无模拟器内 App）**：
   - 将 `axe` 通用二进制 + Meta IDB XCFrameworks（`FBSimulatorControl` 等）直接打进 npm `bundled/axe/`，毫秒级启动；但依赖本机 Xcode 私有框架，Xcode 26.5 / 27 更新已出现多次手势丢事件或接口中断，需上游同步发版。
5. **`droidrun/mobilerun`**：原模拟器工程 `droidrun/ios-portal` 已归档弃用，目前活跃版本 `mobilerun-ios` 主攻真机预编译 CLI + WDA 签名管理。

### 2.2 四种纯模拟器分发范式客观对比

| 分发范式 | 代表项目 | 分发物 | 用户需装 Xcode？ | 用户本机编译？ | 首次冷启动速度 | 跨 Xcode 版本稳定性 | 复杂度与维护负担 |
|---|---|---|---|---|---|---|---|
| **A. 预编译免签模拟器 `.app` + `.xctestrun` 随包内置** | Maestro | 已编好的 `.app` zip + `.xctestrun` 直接进发布包 | 是（运行时需 `xcodebuild` / `simctl`） | **否** | 快（解压+拉起，数秒） | 中（大版本 Xcode 升级偶尔需维护者重编发版） | 包体积较大；需 macOS CI 编产物；用户侧极简 |
| **B. 轻量 CLI + 按架构预编译模拟器包（低 Deployment Target）** | `mobile-mcp`/`mobilecli` (`devicekit-ios`)；Appium WDA v13+ (`download-wda`) | 精简 npm 包 + `arm64`/`x86_64` 预编译 `.app`（内置或首次拉取） | 是（Appium WDA v13+ 在 iOS 17+ 可跳过 `xcodebuild`） | **否** | 最快之一（几秒） | 较好（通过 `IPHONEOS_DEPLOYMENT_TARGET=14.0` 向上兼容） | 需 macOS CI 按架构产包并做版本匹配；用户侧极简 |
| **C. 轻量 Swift 源码随包 + 本机按版本缓存编译** | Appium 默认；TEA 现有 `build-simulator.sh` | 约百 KB Swift 源码 + `.xcodeproj` 进 npm 包 | 是（含完整编译器与 SDK） | **是**（每个 Xcode 版本编一次） | 慢（首次 ~20–40s+；缓存命中后数秒） | **最高**（始终贴合用户本机 Xcode 与 SDK） | 打包极简、无二进制矩阵负担；需处理首次冷编译等待体验 |
| **D. 宿主机预编译二进制（跳过 XCTest）** | MobileBuildMCP + AXe | 通用 macOS 二进制 + IDB XCFrameworks | 是（动态加载 Xcode 私有框架） | **否** | **毫秒级** | 较低（强绑定未公开私有框架符号，Xcode 升级易断） | 无模拟器内安装管理；但架构受限模拟器且需维护 IDB 分支 |

---

## 三、轻度裁剪的结构化界面树 & 跨平台通用语义属性

### 3.1 各大项目裁剪后的真实输出形态（对照 TEA 现有 Android 紧凑树）

1. **TEA 现有 Android 紧凑树（基线参考，[TreeDumper.kt](../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/TreeDumper.kt)）**：
   - 结构化缩进文本 + 物理像素边界 `[l,t][r,b]` + 头部 `[WxH rotation=R]` + `[window ...]` + 方向性屏外折叠 `... off-screen below (N): "sample"`。
   - 已做两遍裁剪：`mergeDecorativeSiblings`（合并可交互父节点下的文字叶与纯装饰图标）+ `hoistSemanticEmpty`（压扁无文本、非交互、非图像的纯空壳容器）。
   - TEA 现有 iOS [CompactTreeFormatter.swift](../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/CompactTreeFormatter.swift) 复用同一文本语法与屏外折叠，并已落地 `hoistSemanticEmpty` 空壳压扁（同时保留带非空 `id` 的 `Other` 防误删 React Native `testID`）与截断尾行 `... truncated (...)`（未引入 `mergeDecorativeSiblings`）。
2. **Maestro MCP `inspect_screen`（`ViewHierarchyFormatters.kt` 紧凑 JSON）**：
   - 保留嵌套树结构，键名缩写：`b`（bounds）、`txt`（text）、`a11y`（accessibilityText）、`val`（value）、`rid`（resource-id）、`cls`（class）、`hint`（hintText）、`c`（children）；省略空字段与默认值。
   - **剪枝规则**：`compactTreeData` 压扁零尺寸或全默认值壳节点（`hasZeroSize || !hasNonDefaultValues`）；已知痛点（Issue #3574）：仅带 `b` 与 `c` 的结构壳仍会占 ~4k–6k Token。
3. **`mobile-mcp` / `mobilecli`（`devicekit-ios`）& `mobilewright`**：
   - `mobile-mcp` `ScreenElement` JSON 扁平列表：必需 `type`、`rect: {x, y, width, height}`；可选 `label`、`text`、`name`、`value`、`identifier`、`focused`。
   - `mobilewright` 缩进文本快照：`- <role> "<name>" [ref=e9] [testid="..."] [placeholder="..."] [disabled/checked/selected/focused]`（剥离 `android.widget.` 与 `XCUIElementType` 映射为统一语义角色）。
   - **剪枝规则（含 RN 防误杀）**：`mobilecli` ≥1.0.13 固定保留 10 类核心 iOS 交互控件（`Button`/`TextField`/`SecureTextField`/`SearchField`/`TextView`/`Switch`/`WebView`/`Slider`/`Picker`/`PickerWheel`），其余类型仅在 `label`/`name`/`accessibilityIdentifier` 非空时保留——**明确修复了早期版本砍掉带 `testID` 的 React Native `XCUIElementTypeOther` 的问题**；同时保留 `--format raw` 原样兜底。
4. **Mobilerun（`a11y_tree` / `state_full`）**：
   - iOS `get_state()` 输出扁平可交互元素列表（含 `index`、`type`/`className`、`text`、`label`、`identifier`、`placeholder`、`value`、`bounds`/`rect`/`center_x`/`center_y`）+ `phone_state: {current_activity, keyboard_shown}`；Android 端 `Portal` 过滤可见面积 `< 1%` 的叶节点，仅在节点自身通过或有存活子节点时保留父容器。
5. **AXe（`describe-ui --agent`）**：
   - 扁平管道符行 `ref|actions|role|label|value`（如 `e9|tap|button|Sign in|`），把可做动作前置标出；坐标留在快照缓存里不吐给模型（快照 60s 过期）。

### 3.2 跨平台通用语义属性收敛表（Android ↔ iOS ↔ 头部大项目）

各大跨平台移动项目在结构化树上高度收敛于以下 **8 类通用语义维度**，同时对平台独有布尔位普遍采取“有则出、无则省”策略：

| 通用语义维度 | Android 原生来源 | iOS 原生来源 | Maestro | `mobile-mcp` / `mobilewright` | Mobilerun | TEA 现有 `parseTree` 映射现状 |
|---|---|---|---|---|---|---|
| **角色 / 类型** | `className`（剥离 `android.widget.`） | `elementType`（剥离 `XCUIElementType`） | Android `cls`；iOS 不透出 | `type` / 统一 `role` | `className` / `type` | `tag`（双端均输出短类型名） |
| **主文本** | `text`（含进度值） | 控件分流：`title` / `label` / 输入框 `value` | `text` (`txt`) | `text` | `text` | `text`（iOS 输入框已将非占位 `value` 归入 `text`） |
| **无障碍标签** | `contentDescription` | `label` | `accessibilityText` (`a11y`) | `label` | `contentDescription` / `label` | `label`（已统一命名） |
| **当前值** | 并入 `text` / `rangeInfo` | `value`（开关 `"1"`/`"0"`、滑块等） | `value` (`val`) | `value` | `value` | `value`（iOS 输出，输入框归入 `text` 后省略） |
| **占位提示** | `hintText` | `placeholderValue` | `hintText` (`hint`) | `placeholder` | `placeholder` | `hint`（已统一命名） |
| **唯一标识** | `viewIdResourceName` | `identifier`（含 RN `testID`） | `resource-id` (`rid`) | `identifier` / `testid` | `resourceId` / `identifier` | `id`（已统一命名） |
| **大小与方位** | `boundsInScreen` (px) | `frame` (pt → ×`scale` 得 px) | `bounds` (`b`) | `rect: {x,y,w,h}` | `bounds` / `rect` | `bounds` `[l,t][r,b]`（双端统一物理像素 + `clipped=`） |
| **通用状态** | `enabled`, `focused`, `checked`, `selected`, `password` | `isEnabled`, `hasFocus`, `Switch`+`value=="1"`, `isSelected`, `SecureTextField` | `enabled`, `focused`, `checked`, `selected` | `disabled`, `focused`, `checked`, `selected` | `isEnabled`, `isFocused`, `isChecked`, `isSelected`, `isPassword` | `disabled`, `focused`, `checked`, `selected`, `password`（已统一） |
| **平台独有交互位（各项目均不强行拉齐）** | `clickable`, `longClickable`, `focusable`, `checkable`, `inputType` | `hittable`（WDA 默认关闭整树计算，按需开启） | **iOS 明确将 `clickable` 置 `null` 省略** | 不强行输出 `clickable` | Android 保留 `clickable`，iOS 省略 | `tree-parser.ts` 已按 `platform` 分叉：Android 保留 `clickable` 等；iOS 省略 `hittable` 与全部 Android 专属布尔位 |

### 3.3 剪枝与安全上限共性规律

- **空壳容器压扁的关键守卫**：不能仅按“无文本”粗暴删除容器——必须保留带非空 `identifier`（保护 React Native `XCUIElementTypeOther` + `testID`）、交互控件、图像或有意义状态（`checked`/`selected`/`focused`/`hint`/`value`）的节点；仅压扁纯布局空壳并把其子节点上提。
- **深度与截断保护**：WDA 默认深度 `50`（XCTest 硬天花板 `62`），`snapshotMaxChildren` 防宽列表；Maestro 超过 ~60 层自动降级递归分片抓子树；`mobile-mcp` 无截断保护曾在大列表触发 Node 缓冲区溢出（Issue #514 `ENOBUFS`）。

---

## 四、App 级状态（`app_changed`）与核心实务核查

### 4.1 前台 `bundleId` 检测（支撑 `app` / `app_changed`）

| 手段 | 采用项目 | 客观表现与 iOS 17–26 实测边界 |
|---|---|---|
| **私有 `XCAXClient_iOS.activeApplications` / `activeAppsInfo()` + 公开 `XCUIApplication.state == .runningForeground` 组合** | WDA (`/wda/activeAppInfo`)、Maestro (`RunningApp.swift`) | 发现任意前台 App 无需预先枚举；用 `.state == .runningForeground` 过滤掉尚在 Splash 过渡态的进程，防止抓树抛出 `"Application is not running"`，未就绪时回退 `com.apple.springboard`。注意极端高负载下 `XC_kAXXCAttributeFocusedApplications` 可能超时。 |
| **仅公开 `XCUIApplication(bundleIdentifier:).state`** | Maestro (`getForegroundAppId(appIds)`) | 公开 API 跨 Xcode 16–26 最稳，但需传入候选 `bundleId` 列表逐个查；且系统弹窗覆盖时仍返回原 App（不自动切 SpringBoard）。 |
| **检查 SpringBoard `sceneID:<bundleId>-...`** | 部分轻封装方案 | 需抓取 SpringBoard 树，开销大于 `activeApplications`；且属 FrontBoard 内部命名约定，在多窗/分屏及 iOS 18+ 独立系统弹窗进程下易歧义。 |
| **`xcrun simctl`** | 无项目用于前台探测 | `simctl` **不存在查询当前前台 App 的命令**（`launchctl list` 无法区分前台与后台挂起进程）。 |

### 4.2 输入文本、清空、剪贴板与 Simulator 键盘实务事实

1. **重大实证：`XCUIElement.typeKey(_:modifierFlags:)` 在 iPhone 上无效**：
   - 据 Context7 `/appium/appium-xcuitest-driver` (`docs/reference/execute-methods.md`) 明确记载：`XCUIElement.typeKey:modifierFlags:`（即 `Cmd+V` 等组合键）在 **Xcode 15 / iOS 17+ 仅限 iPad 生效，在 iPhone 上调用无任何效果**。
2. **各家文本输入与清空实务**：
   - **WDA**：`_XCT_sendString:maximumFrequency:`（`maxTypingFrequency` 默认 `60` 次/分，降速可减少丢字）；清空通过聚焦后逐字 `XCUIKeyboardKeyDelete`；剪贴板写入在模拟器走 `simctl pbcopy`。
   - **Maestro**：等待键盘弹出后直接传 UTF-8 字符串给 XCTest 输入（注意 1.39.9 前在自定义数字键盘上会因硬等 1s 报错，后续已放宽）；清空用 `eraseText`（退格，默认 50 上限 100，大段文本用长按→全选→退格）。
   - **Midscene (`@midscene/ios`)**：提供 `legacy` / `sequential` / `bulk` 三模式；单字发送时改用 `/wda/keys`（`typeRawKeys`）规避 `typeText` 自动 trim 丢掉空格与换行的坑；清空前先确认焦点并校验清空成功。
3. **模拟器「连接物理键盘（`ConnectHardwareKeyboard`）」与剪贴板两难**：
   - 开启物理键盘连接时，点击输入框**不会弹出软键盘**（导致 WDA 报 `"Keyboard is not present"`、`keyboard.isVisible()` 为 `false`）；Appium 默认关闭物理键盘连接并开启软件键盘强制显示（`connectHardwareKeyboard: false`）。
   - iOS 16+ 跨通道读取剪贴板可能弹出系统“允许粘贴”框（在模拟器可于“设置 → 目标 App → 从其他 App 粘贴”设为允许，或通过 XCTest 权限/弹窗处理）。
   - **Xcode 27 变更预警**（`appium-xcuitest-driver` 故障文档）：Xcode 27 用沙盒化 `DeviceHub` 替代 `Simulator.app`，修改键盘/剪贴板同步偏好从 `com.apple.iphonesimulator.plist` 迁至受保护容器，在 macOS 27+ 无 Full Disk Access 时写入会被拒。

### 4.3 系统弹窗、通知横幅与诊断实务事实

- **权限预授权与运行时弹窗**：
  - 模拟器宿主机 `xcrun simctl privacy <udid> grant <service> <bundleId>` 支持相册、定位、通讯录、日历、麦克风、Siri 等（注意：`location` 授权会重启目标进程，且 **`simctl privacy` 不支持通知 `notifications`、Face ID、ATT**，这类仍需运行时点击 SpringBoard 弹窗）。
  - 系统通知横幅在 `com.apple.springboard` 进程中对应 `NotificationShortLookView`；iOS 18+ 受限通讯录权限框位于独立进程 `com.apple.ContactsUI.LimitedAccessPromptView`。
- **模拟器 `.ips` 崩溃与 Watchdog 权威识别字段**：
  - 宿主机 `~/Library/Logs/DiagnosticReports/*.ips` 为双段 JSON：第 1 行元数据中的 `os_version` 在模拟器上**固定报告宿主机 `macOS ...`**（不是 `iOS`），若按 `os_version` 排除 macOS 会把模拟器系统 App 崩溃全部误杀。
  - Apple 官方权威的模拟器区分字段是第 2 行 Payload JSON 中的 **`platform == 7`（`PLATFORM_IOSSIMULATOR`）**（`1`=macOS、`2`=真机 iOS），结合 `procPath` 中的 `<UDID>`（用户装的 App）或 `CoreSimulator`/`simruntime`（系统 App）与 `bug_type == "309"`（含 `0x8badf00d` Watchdog 强杀）。
  - 实时或事后日志补充：`xcrun simctl spawn <udid> log stream` / `log show --last 5m`。
