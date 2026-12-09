# TEA iOS 模拟器核心代码改造计划

> **当前状态**：**全部技术方案与边角口径已同步定稿（待执行）**（纯核心代码 + 配套单元测试 + 契约文档对齐；不含 GitHub Workflow / CI、npm 发包脚本与实测用例清单）。  
> **For agentic workers:** 按 Task 顺序逐项实现与单测验证；严格遵守仓库 `AGENTS.md`，未经用户明确同意不得执行任何 `git add` / `git commit` / `git push`。

**Goal:** 修复当前 iOS 模拟器底座遗留的代码缺陷，按 Maestro 轻量 Swift XCTest 思想（定向吸收 Appium/WDA 底层机制）并严格对齐 DSH 单原语与诚实工程宪法迁入平台分叉架构，补齐 Swift 与 TypeScript 单元测试，并打开 `PlatformSchema` 的 `"ios"` 闸门。

**Architecture:** 保留现有 `apps/ios-helper`（纯 Swift `TeaIosCore` + 薄 `TeaIosHelperUITests` 环回 HTTP 服务）与 `mcp_server/src/device/ios-simulator.ts`（`xcrun simctl`），**零修改 Android APK（`apps/android-helper/`）与 Android 既有观察/页面语义**；在统一入口内按 `platform` 清晰分叉逻辑（不硬凹多平台）：`parseTree` 严禁向 iOS 节点塞入 Android 假字段，按 Maestro 做法不做 live `XCUIElement.isHittable` 反查（遮挡拦截聚焦基于快照的跨窗口遮挡），按 Maestro 方案去掉安全区估算/夹紧并采用真实三信号跨进程偏移，iOS 切换为 App 级 `app` / `app_changed`，`px ↔ pt` 与横屏反演 100% 锁死在 Swift 底层；将两步合体 `tea.paste` 彻底按 DSH 拆分为双端通用单原语 `tea.setClipboard(text)` + Android `tea.pressKey("paste")`。

**Spec:**
- [docs/development/decisions.md](../../development/decisions.md)（DSH 四条宪法铁律）
- [docs/research/ios-alignment-tracker.md](../../research/ios-alignment-tracker.md)
- [docs/research/ios-deep-dive-mechanisms-distribution-tree.md](../../research/ios-deep-dive-mechanisms-distribution-tree.md)

---

## Global Constraints（含 DSH 复审已拍板项）

- **零修改 Android APK，最小化共享契约收口**：不动 `apps/android-helper/`、`android-input-monitor.ts` 及 Android 侧 `page` / `page_changed` / `parseTree` 行为；仅按 DSH 方案 B 在 MCP 层（含 `android.ts`）将两步合体 `tea.paste` 拆分为双端通用的 `tea.setClipboard(text)`（Android 复用 APK 现成 `/clipboard` 路由，无需重编 APK）与 Android `tea.pressKey("paste")`（`input keyevent 279`）。
- **入口内按平台分叉，不硬凹多平台**：`parseTree`、`Session`、`TeaKernel`、`tools`、`guidance` 遇到双端天然差异时直接按 `platform` 走各自逻辑和返回形状。
- **DSH 原语正交化（方案 B）**：
  - 废弃两步合体 `tea.paste(text)`；
  - 新增双端通用纯单原语 **`tea.setClipboard(text)`**（Android 走 `/clipboard`，iOS 走 `xcrun simctl pbcopy`，零 UI 副作用）；
  - **`tea.pressKey("paste")`** 归入 `PressKeySchema`，仅 Android `supportedKeys` 包含 `"paste"`（`input keyevent 279`），iOS `supportedKeys` 保持 `["home", "enter", "backspace"]`（调 `"paste"` 直报 `unsupported_key`）；
  - Swift 侧不写 iPhone 编辑菜单粘贴复合宏（移除 `PasteStrategy` 与 `performEditMenuPaste`）。
  - `guidance.ts` **按平台独立视角撰写（去 Android 中心化）**：假设另一平台不存在，每个平台段落只如实讲清自身能力与返回形状，绝不写“无 Android 假字段”“不支持 Android 的某某参数”等对比式措辞；Android 侧提示 `tea.setClipboard(text)` 可衔接 `tea.pressKey("paste")` 完成粘贴；iOS 侧诚实说明 `inputText` / `pressKey("enter" | "backspace")` 仅负责派发键盘事件、不保证输入一定生效（操作后通过 `uiTree()` / `screenshot()` 观察确认），剪贴板粘贴引导先 `tea.setClipboard(text)` 再点击/长按（`longPress: true`）输入框呼出系统编辑菜单点击 `"Paste"` / `"粘贴"`（若出现 `"Allow Paste"` / `"允许粘贴"` 弹窗则点击允许）；不提中文/输入法，也不写软键盘或硬件键盘设置。
- **DSH 手势与输入边界**：
  - **触控与 `swipe` 零安全区估算、零夹紧、零 `safe_area` 字段（#1）**：点击/长按/滑动保持现有公开 `XCUICoordinate` 不动；彻底删除 `OrientationGeometry.estimateSafeAreaPx`、`cachedStatusBarHeightPt` / `findStatusBarHeightPt`、`SafeAreaGeometry.clampSwipe`、`SafeAreaInsetsPx` 以及 `/ping` 与 `IosSimulatorConnection` 里的 `safe_area` / `safeArea` 字段；`swipe` 按调用方传入坐标原样换算 `pt` 后派发，并保持 `thenHoldForDuration: 0.0`（不暗加停顿篡改手势动力学）；
  - **输入与键盘事件走 Maestro/WDA 私有键盘事件合成（#10，一次性直发不拆段）**：
    - `POST /text` 与 `POST /key`（`enter`、`backspace`）统一通过运行时安全探测 `XCPointerEventPath.initForTextInput` + `XCSynthesizedEventRecord.initWithName:` + `XCTRunnerDaemonSession._XCT_synthesizeEvent:completion:` 一次性派发文本/按键（不拆首字、不硬睡 500ms；符号缺失时诚实抛结构化错误，不强解包崩进程）；
    - **无 `target` 打字与 `enter`/`backspace` 不做光标/焦点预检**（对齐 Maestro、WDA `/wda/keys`、`mobile-mcp`、TEA Android `pressKey` 与 DSH `Dispatched != Verified Effect`，并彻底删除整套 `resolveXCUIElement` / `resolveLiveXCUIElement` / `resolveFocusedInputTarget` / `resolveKeyboardTargetElement` / `reverseElementTypeMap` 反查兜底代码）；
    - **带 `target` 的 `setText(target)`**：匹配 `target` + 跨窗口遮挡校验 + `isEnabled` 校验；若未聚焦则点击 `target`，短暂等待后重新匹配 `target`（**严禁复用点击前的旧 `match`，移除 `?? match`**——若换页/目标消失/变歧义直接报错），确认目标仍在后一次性派发文本。
- **DSH 诚实报错与零静默虚构**：
  - **抓树单通道诚实报错**：删除 `getHierarchyWithFallback` 隐式跨路径降级；`activeApp.snapshot()` 用 `do/catch` 捕获真实异常并抛结构化错误，绝不返回只有屏幕头的空 `200 OK`；常规体积由 `maxTreeDepth = 50` / `maxTreeNodes = 4000` / 独立预算（SpringBoard 1.2s、App 3.0s）+ 显式 `... truncated (...)` 尾行保护；
  - **显示标尺零兜底**：`readScreenMetrics` 删除隐藏 `XCUIScreen.main.screenshot()` 与 `scale = 2.0` 硬编兜底，优先读 `windowScene?.screen` → `UIScreen.main` + `springboard.frame`，读不到有效正数直接抛 `display_metrics_unavailable`；
  - **未知旋转方向不硬猜且直接不显示（#2）**：`OrientationGeometry.clockwiseRotationDegrees` 返回 `Int?`；当 `XCUIDevice.shared.orientation` 为 `.unknown` / `.faceUp` / `.faceDown` 时返回 `nil`（不做 `90°` 猜测与坐标反演）；树头直接输出 `[WxH]`（省略 `rotation=`）；`PingResponse.rotation`、`ParsedUiTree.rotation` 与 `parseCompactTreeDimensions` 的 `rotation` 均为可选字段，未知时直接省略该键，不显示 `rotation: null`；
  - **删除 `ForegroundAppResolver` 类与文件，绝不硬编 `"com.apple.springboard"`**：前台应用探测直接内联在 `XCTestDriver.swift`，只如实返回系统探针查到的前台 `bundleId` 或 `nil`；查不到前台 App 时，`/state` 返回 `active_app: null`，`/tree` 直接返回自然语言报错（说明无法获取当前前台应用），绝不用 SpringBoard 顶替；
  - **Runner 请求串行化 + 全路由 `XCTIssue` 拦截**：`XCTestDriver.handle` 入口对除 `/ping` 外的全部路由加 FIFO 异步串行门，消灭 `@MainActor` `await` 重入导致的单槽位覆盖；`withIssueCapture` 覆盖全部触碰 XCTest 的读写路由（`/tree`、`/find_elements`、`/state`、`/wait_transient`、`/click_*`、`/swipe`、`/text`、`/key`）；
  - **`ios-simulator.ts` 协议严格报错**：`parseIosUiSignals` 遇到损坏 `/state` JSON 或 `ok !== true` 直接抛 `DeviceError.command(...)`，缺失有效时间戳不填 `0`；`waitTransient` 收到 `matched: true` 且 `kind !== "notification"` 直接抛 `DeviceError.command(...)`；`uiSignals` 不将 `/state` 故障静默伪装成空正常信号。
  - **遮挡拦截按 Maestro 去掉 live `XCUIElement` 反查（#8）**：点击/长按/定向输入前不做 `resolveXCUIElement` + `element.isHittable` 二次反查；遮挡检测仅基于已有窗口快照检查更高 Z-layer 窗口（软键盘 `.ime`、SpringBoard 弹窗/横幅），并跳过空 `boundsPt` 窗口（不假装占满全屏）；
  - **跨进程窗口偏移按 Maestro 真实三信号计算（#14）**：删除 `convertSnapshot` 里 `origin <= 0.5 && width 差 <= 4.0pt` 的几何猜值，改用苹果 `XCUIElementSnapshot` KVC 真实三信号（`windowContextID` 切换 + `isRemote` 远程子树 + 有限 `visibleFrame`，偏移为 `visibleFrame.origin - rawFrame.origin`）。
- **节点状态字段已定稿**：
  - 双端共有状态：`focused`、`selected`、`checked`、`disabled`（沿用现行规则：正常不输出、禁用才输出 `disabled`）、`password`（以及共有语义 `tag`、`appId`、`text`、`label`、`id`、`hint`、`bounds`、`clipped`、`visible`）；
  - Android 保持现有扩展：`clickable`、`longClickable`、`focusable`、`checkable`、`inputType`；
  - **iOS 严禁塞入 Android 假字段**：`parseTree` 解析 iOS 树时完全省略 `clickable` / `longClickable` / `focusable` / `checkable` / `inputType`（绝不出现 `clickable: false`），保留 iOS 原生 `value`。
- **遮挡拦截与 `isHittable` 边界**：不在抓树阶段输出 `hittable`（避免伪 `clickable`），也不在点击前做 live `XCUIElement.isHittable` 二次反查（对齐 Maestro）；点击/输入前仅基于快照窗口做跨窗口遮挡拦截（软键盘 `.ime` / SpringBoard 浮层 → `target_occluded`）。
- **App 级身份已定稿**：iOS 返回字段固定为 **`app`**、切换事件固定为 **`app_changed`**（不发假 `page` / `page_changed`）。
- **`px` / `pt` 严格分层隔离**：上层 API 全程只认物理像素 `px`，不感知 `pt` 与 `scale`；全部 `px ↔ pt` 换算与横屏反演收敛在 Swift `apps/ios-helper` 底层出入口。
- **明确暂不做**：不做通用设备运行日志主动捕获（保持现有 Crash / Watchdog 自动诊断）、不接 `WKWebView` Web Inspector、不做 GitHub Workflow / CI 与 npm 发包。

## Review Focus（每项已绑定到对应 Task 的单元测试）

1. **React Native `XCUIElementTypeOther` 带 `id`（`testID`）不被空壳压扁误删** → Task 1 `CompactTreeFormatterTests.testHoistSemanticEmptyPreservesOtherWithIdentifier`。
2. **滚动列表屏外同名按钮不触发假 `ambiguous_element`** → Task 1 `SelectorMatcherTests.testVisibleOnlyActionMatchingIgnoresOffscreenDuplicates`。
3. **`continueAfterFailure = true` 下读写路由的 `XCTIssue` 不静默返回 `200 OK`，且 FIFO 串行门杜绝 `@MainActor` 重入竞态** → Task 2 `XCTIssueCollectorTests`（作用域捕获 + `AsyncSerialGate` FIFO 串行单测）。
4. **横屏坐标反演、未知旋转不硬猜 `90°`、`swipe` 无安全区夹紧与 `thenHoldForDuration == 0`、标尺缺失直报 `display_metrics_unavailable`、跨进程三信号偏移、无隐式 `paste` 复合宏** → Task 3 `OrientationGeometryTests` + `XCTestDriver`。
5. **模拟器系统 App `.ips` 崩溃（`platform === 7` + `os_version: macOS`）不被误杀，双端 `setClipboard` + Android `pressKey("paste")`（iOS 拒 `"paste"`），同 `app_id` 双端档案不撞车** → Task 4 `ios-simulator.test.ts`、`map.test.ts`、`repl-kernel.test.ts`、`tools-and-e2e.test.ts`。

---

## File Structure Map

- **纯 Swift 核心 (`apps/ios-helper/Packages/TeaIosCore/`)**：
  - Modify: `Sources/TeaIosCore/ProtocolModels.swift`, `CompactTreeFormatter.swift`, `SelectorMatcher.swift`, `SafeAreaGeometry.swift`
  - Create: `Sources/TeaIosCore/XCTIssueCollector.swift`（含 `AsyncSerialGate`）, `OrientationGeometry.swift`
  - Tests: `Tests/TeaIosCoreTests/CompactTreeFormatterTests.swift`, `SelectorMatcherTests.swift`, `XCTIssueCollectorTests.swift`, `OrientationGeometryTests.swift`, `SafeAreaGeometryTests.swift`
- **XCTest Runner (`apps/ios-helper/Runner/` & `TeaIosHelper.xcodeproj/`)**：
  - Modify: `Runner/TeaIosHelperUITests.swift`, `Runner/XCTestDriver.swift`, `TeaIosHelper.xcodeproj/project.pbxproj`, `scripts/build-simulator.sh`
  - Delete: `Runner/ForegroundAppResolver.swift`（移除多余封装类，前台探测内联到 `XCTestDriver.swift`）
- **MCP 服务端 (`mcp_server/`)**：
  - Modify: `src/tree-parser.ts`, `src/text.ts`, `src/repl/worker-source.ts`, `src/repl/manager.ts`
  - Modify: `src/timeline.ts`, `src/device/types.ts`, `src/device/android.ts`, `src/device/ios-simulator.ts`
  - Modify: `src/session.ts`, `src/execution.ts`, `src/kernel.ts`, `src/tools.ts`, `src/server.ts`, `src/map/frontmatter.ts`, `src/map/index.ts`, `src/map/cache.ts`
  - Modify: `src/params.ts`, `src/guidance.ts`, `src/failure.ts`
  - Tests: `test/tree-parser.test.ts`, `test/ios-simulator.test.ts`, `test/map.test.ts`, `test/repl-kernel.test.ts`, `test/tools-and-e2e.test.ts`
- **跨产物同步文档与 Skill**：
  - Modify: `skills/tea/SKILL.md` 及 `skills/tea/references/`、`docs/development/decisions.md`、`docs/development/architecture.md`、`docs/development/mcp.md`、`docs/development/helper-protocol.md` 中涉及 `tea.paste` / `tea.setClipboard` / `pressKey("paste")` / `PlatformSchema` 的契约表述。

---

### Task 1：`TeaIosCore` 轻度树裁剪、截断尾行与可见动作匹配

**Files:**
- Modify: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ProtocolModels.swift`
- Modify: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/CompactTreeFormatter.swift`
- Modify: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/SelectorMatcher.swift`
- Test: `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/CompactTreeFormatterTests.swift`, `SelectorMatcherTests.swift`

**Interfaces:**
- Produces:
  - `public struct TreeTruncationInfo: Codable, Equatable, Sendable { public let reason: String; public let nodeCount: Int }`
  - `CompactTreeFormatter.format(windows:screenWidthPt:screenHeightPt:scale:rotation:collapseOffscreen:truncation:)`
  - `CompactTreeFormatter.sortWindowsDescending(_:)`
  - `SelectorMatcher.match(selector:windows:scale:screenWidthPx:screenHeightPx:visibleOnly:)`

- [x] **Step 1–4**：已完成并验证 31/31 Swift 单测通过。

---

### Task 2：Runner 诚实 `XCTIssue` 全路由拦截、FIFO 串行门 & 轻状态/横幅解耦

**Files:**
- Create/Modify: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/XCTIssueCollector.swift`（含 `AsyncSerialGate`）
- Create/Modify: `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/XCTIssueCollectorTests.swift`
- Delete: `apps/ios-helper/Runner/ForegroundAppResolver.swift`
- Modify: `apps/ios-helper/Runner/TeaIosHelperUITests.swift`, `apps/ios-helper/Runner/XCTestDriver.swift`, `apps/ios-helper/TeaIosHelper.xcodeproj/project.pbxproj`

**Interfaces:**
- Consumes: Task 1 `TreeTruncationInfo`、`SelectorMatcher.match(..., visibleOnly:)`.
- Produces:
  - `public final class XCTIssueCollector: @unchecked Sendable`（`beginScope()`, `record(summary:)`, `endScope(_:) -> [String]`）
  - `public final class AsyncSerialGate: @unchecked Sendable`（`withPermit<T>(_ operation: @Sendable () async throws -> T) async throws -> T` 或 `@MainActor` FIFO 队列，严格按到达顺序串行放行）
  - `XCTestDriver.resolveForegroundBundleId(springboardSnapshot:) -> String?`（内联探测，仅返回系统实报前台 `bundleId` 或 `nil`，严禁硬编 `"com.apple.springboard"`）
  - `XCTestDriver.init(issueCollector:)`

- [ ] **Step 1: 在 `XCTIssueCollectorTests.swift` 补齐单测**
  - `testScopedCaptureIsolatesRequestIssuesAndSurfacesFailure`（单请求作用域隔离捕获、上限 10 条、作用域外记录安全忽略）
  - `testAsyncSerialGateExecutesOverlappingOperationsStrictlyInFifoOrder`（并发发起 3 个含 `Task.sleep` 的异步任务，验证严格 FIFO 串行且无重叠）
- [ ] **Step 2: 运行 `swift test --package-path apps/ios-helper/Packages/TeaIosCore --filter XCTIssueCollectorTests` 确认新单测先失败后通过**
- [ ] **Step 3: 实现 `AsyncSerialGate`，删除 `Runner/ForegroundAppResolver.swift` 并清理 `project.pbxproj` 对应引用，将无虚构的 `resolveForegroundBundleId() -> String?` 内联进 `XCTestDriver.swift`**
- [ ] **Step 4: 改造 Runner**
  - `TeaIosHelperUITests.swift`：覆写 `record(_ issue: XCTIssue)` 转发到 `issueCollector`，保护性调用 `setShouldHaltWhenReceivesControl(false)`；
  - `XCTestDriver.swift`：
    - 除 `/ping` 外的全部路由经 `AsyncSerialGate` 严格串行化，杜绝 `@MainActor` `await` 重入竞态；
    - 全部触碰 XCTest 的读写路由（`/tree`、`/find_elements`、`/state`、`/wait_transient`、`/click_*`、`/swipe`、`/text`、`/key`）均包裹 `withIssueCapture(...)`，捕获即抛结构化错误，不再静默回 `200 OK`；
    - `GET /state` 与 `POST /wait_transient` 彻底移除 `activeApp.snapshot()`；
    - `captureSnapshotContext` 拆分 SpringBoard（1.2s）与 Active App（3.0s）独立预算；**去掉 `getHierarchyWithFallback` 隐式降级**，`activeApp.snapshot()` 用 `do/catch` 捕获失败直接抛结构化错误（绝不返回只有屏幕头的空 `200 OK`）；常规截断传 `truncation` 到格式化器；
    - 动作匹配传 `visibleOnly: true`。
- [ ] **Step 5: 运行 `swift test --package-path apps/ios-helper/Packages/TeaIosCore && bash apps/ios-helper/scripts/build-simulator.sh --force` 确认单测与 Xcode 26 编译通过**

---

### Task 3：跨窗口遮挡、横屏坐标反演、Maestro 跨进程偏移与 DSH 手势/输入/标尺边界

**Files:**
- Modify: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/OrientationGeometry.swift`, `ProtocolModels.swift`, `CompactTreeFormatter.swift`, `SafeAreaGeometry.swift`
- Modify: `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/OrientationGeometryTests.swift`, `CompactTreeFormatterTests.swift`, `SafeAreaGeometryTests.swift`
- Modify: `apps/ios-helper/Runner/XCTestDriver.swift`

**Interfaces:**
- Consumes: `SafeAreaGeometry`（仅 `pxToPt`）, `XCTIssueCollector`.
- Produces:
  - `public enum OrientationGeometry`：`clockwiseRotationDegrees(deviceOrientationRaw:) -> Int?`（未知朝向返回 `nil`，绝不猜 `90°`）、`toSpringboardPortraitPt(pointPt:appWidthPt:appHeightPt:rotationDegrees:)`（移除 `PasteStrategy` 与 `estimateSafeAreaPx`）

- [ ] **Step 1: 在 `OrientationGeometryTests.swift` 确认/更新单测**
  - `testClockwiseRotationMatchesUIInterfaceOrientation`（`portrait=0`, `landscapeLeft=90`, `upsideDown=180`, `landscapeRight=270`, `.unknown`/`.faceUp`/`.faceDown` 返回 `nil`）
  - `testLandscapePointInvertsToPortraitSpringboardSpace`（验证 `90°: (W_p - y, x)`、`270°: (y, H_p - x)`、`180°: (W - x, H - y)`、`0°` 恒等）
  - 移除 `PasteStrategy` 与 `estimateSafeAreaPx` 及其单测
- [ ] **Step 2: 改造 `XCTestDriver.swift`**
  - **跨窗口遮挡检测（`checkOcclusion` → `target_occluded`）**：按窗口 `layer` 降序检查跨窗口遮挡（软键盘 / SpringBoard 弹窗），跳过空 `boundsPt` 窗口（不假装占满全屏）；**按 Maestro 方案移除同窗口 `resolveXCUIElement` + `isHittable` 反查**；移除抓树阶段的 `applyHittableFlags` 遍历；
  - **跨进程偏移按 Maestro 三信号计算（`convertSnapshot`）**：移除 `origin <= 0.5 && width 差 <= 4.0pt` 几何猜测，改用 KVC 读取 `windowContextID` 切换 + `isRemote` 远程子树 + 有限 `visibleFrame` 计算 `visibleFrame.origin - rawFrame.origin`；
  - **显示标尺零兜底（`readScreenMetrics`）**：彻底移除隐藏 `XCUIScreen.main.screenshot()`、`scale = cachedScale ?? 2.0`、`cachedStatusBarHeightPt` / `findStatusBarHeightPt` 与 `estimateSafeAreaPx`；优先读 `windowScene?.screen` → `UIScreen.main` 配合 `springboard.frame`，读不到有效正数直接抛出 `HelperCommandError(code: .displayMetricsUnavailable, ...)`；
  - **未知旋转方向不硬猜且不显示**：`rotation` 改为 `Int?`，未知时不触发横屏 `90°` 反演，树头直接输出 `[WxH]` 省略 `rotation=`，`PingResponse` 移除 `safe_area` 且 `rotation: Int?` 为 `nil` 时 JSON 自动省略；
  - `screenCoordinate` 接入 `OrientationGeometry.toSpringboardPortraitPt`（所有 `px ↔ pt` 与横屏反演锁死在 Swift 底层）；
  - `swipe`：**去掉安全区夹紧**，按调用方传入坐标原样换算 `pt` 派发，并保持 **`thenHoldForDuration: 0.0`**（不暗加停顿）；
  - `setText` & `pressKey`：
    - 移除 `"paste"` 分支与 `performEditMenuPaste`（`pressKey` 仅支持 `home`、`enter`、`backspace`，其他键直报 `unsupported_key`）；
    - `enter` / `backspace` 与 `setText` 统一走单次直发的私有键盘事件合成（`XCPointerEventPath.initForTextInput` + `XCSynthesizedEventRecord.initWithName:` + `XCTRunnerDaemonSession._XCT_synthesizeEvent:completion:`，不拆首字、不硬睡 500ms，运行时安全探测、符号缺失直报结构化错误）；
    - 无 `target` 打字及 `enter`/`backspace` 不做光标/焦点预检；彻底删除 `resolveXCUIElement`、`resolveLiveXCUIElement`、`resolveFocusedTargetWithinMatch`、`resolveFocusedInputTarget`、`resolveKeyboardTargetElement`、`reverseElementTypeMap` 及键盘剥离占位黑魔法；
    - 带 `target` 的 `setText(target)`：匹配 + 跨窗口遮挡 + `isEnabled` 校验，未聚焦则点击 `target`，短暂等待后重匹配（移除 `?? match`，换页/消失/歧义直接报错），通过后一次性派发文本。
- [ ] **Step 3: 运行 `swift test --package-path apps/ios-helper/Packages/TeaIosCore && bash apps/ios-helper/scripts/build-simulator.sh --force` 确认全部通过**

---

### Task 4：按平台分叉 `parseTree`、iOS `app`/`app_changed`、DSH `setClipboard` + `pressKey("paste")` 拆解与 `ios-simulator.ts` 修复

**Files:**
- Modify: `mcp_server/src/tree-parser.ts`, `mcp_server/src/text.ts`, `mcp_server/src/repl/worker-source.ts`, `mcp_server/src/repl/manager.ts`
- Modify: `mcp_server/src/timeline.ts`, `mcp_server/src/device/types.ts`, `mcp_server/src/device/android.ts`, `mcp_server/src/device/ios-simulator.ts`
- Modify: `mcp_server/src/session.ts`, `mcp_server/src/execution.ts`, `mcp_server/src/kernel.ts`, `mcp_server/src/params.ts`（`PressKeySchema` + `SetClipboardParamsSchema`）, `mcp_server/src/tools.ts`, `mcp_server/src/failure.ts`
- Modify: `mcp_server/src/server.ts`, `mcp_server/src/map/frontmatter.ts`, `mcp_server/src/map/index.ts`, `mcp_server/src/map/cache.ts`
- Modify: `apps/ios-helper/scripts/build-simulator.sh`
- Test: `mcp_server/test/tree-parser.test.ts`, `mcp_server/test/ios-simulator.test.ts`, `mcp_server/test/map.test.ts`, `mcp_server/test/repl-kernel.test.ts`, `mcp_server/test/tools-and-e2e.test.ts`

**Interfaces:**
- Produces:
  - `parseCompactTree(input, opts?: { platform?: "android" | "ios" })`（REPL 中 `parseTree(input)` 自动感知当前会话 `platform` 或 `{ app }` / `{ page }`；Android 分支原样，iOS 分支严格不附加 `clickable` / `longClickable` / `focusable` / `checkable` / `inputType`）
  - `EventKind` 新增 `"app_changed"`；`UiSignals.activeApp?: string | null`；`Session.currentApp: string | null`
  - `execution.ts`: `foregroundHeader(platform, value)`（Android 输出 `page: ...`，iOS 输出 `app: ...`）
  - `DeviceProvider.setClipboard(c, text): Promise<string>`（替换 `paste`）；`PressKeySchema` 新增 `"paste"`（Android `supportedKeys` 含 `"paste"` → `input keyevent 279`；iOS `supportedKeys` 仅含 `["home", "enter", "backspace"]`）
  - `TEA_METHOD_NAMES` / Worker `tea.*`：以 `setClipboard` 替代 `paste`
  - `MapRuntimeContext` 新增 `activePlatform?: TargetPlatform | null`、`currentApp?: string | null`

- [ ] **Step 1: 编写/更新失败单测**
  - `test/tree-parser.test.ts`：`omits Android-only boolean flags when parsing iOS trees`
  - `test/ios-simulator.test.ts`：
    - `retains Simulator system app .ips crashes when platform === 7 even if header os_version starts with macOS`
    - `returns activeApp from uiSignals and excludes dev.tea.ioshelper.* from listApps`
    - `treats simctl terminate on non-running app as idempotent and invalidates cache on source hash change`
    - 更新剪贴板用例：`setClipboard()` 只调 `xcrun simctl pbcopy`（不发 `/key`）；`pressKey("paste")` 报 `unsupported_key`
  - `test/map.test.ts`：`disambiguates -android and -ios projects sharing the same app_id via activePlatform`
  - `test/repl-kernel.test.ts`：
    - `returns app on iOS uiTree/findElements/screenshot/getCapabilities and emits app_changed instead of page_changed`
    - 更新剪贴板/粘贴用例：验证双端 `tea.setClipboard(text)` + Android `tea.pressKey("paste")`、iOS `tea.pressKey("paste")` 报 `unsupported_key`、不再暴露 `tea.paste`
- [ ] **Step 2: 运行定向 Vitest 确认新单测先失败**
- [ ] **Step 3: 实现平台分叉、正交剪贴板拆解与 `ios-simulator.ts` 修复**
  - `tree-parser.ts` + `repl/worker-source.ts` + `repl/manager.ts`：按平台分叉 `parseTree` 与 `ScreenshotHandle`（iOS 携带 `app` 而非 `page`）；
  - `params.ts`、`device/types.ts`、`device/android.ts`、`device/ios-simulator.ts`、`kernel.ts`、`worker-source.ts`：落地双端 `setClipboard` + Android `pressKey("paste")`，废弃 `tea.paste`；
  - `timeline.ts`、`session.ts`、`execution.ts`、`kernel.ts`、`tools.ts`：落地 iOS `app` / `app_changed` 与自动 `trackedPackages` 跟踪，`TeaServer.dispose()` 等待 `provider.dispose()`；Android `page` / `page_changed` 路径零改动；
  - `server.ts`、`map/frontmatter.ts`、`map/index.ts`、`map/cache.ts`：按 `activePlatform` + `currentApp`/`currentPage` 消歧 `-android` / `-ios` 项目；
  - `device/ios-simulator.ts` & `build-simulator.sh`：移除 `/ping` 的 `safe_area` / `safeArea`；修复 `.ips` `platform === 7`、`uiSignals().activeApp`、`listApps` 过滤 `dev.tea.ioshelper.*`、`closeApp` 幂等、缓存键加入 Swift 源码哈希及缓存优先查找；**`parseIosUiSignals` 损坏 `/state` 与 `waitTransient` 异常 `kind` 直接抛 `DeviceError.command(...)`，`uiSignals` 不静默吞错**；`tree-parser.ts` 与 `text.ts`（`parseCompactTreeDimensions`）兼容 `[WxH]` 且无 `rotation` 时直接省略 `rotation` 键（不输出 `rotation: null`）。
- [ ] **Step 4: 运行 `cd mcp_server && npm run typecheck && npm test` 确认全部单测通过**

---

### Task 5：打开 `"ios"` 闸门、`guidance.ts` 与跨产物契约文档同步

**Files:**
- Modify: `mcp_server/src/params.ts:6`
- Modify: `mcp_server/src/guidance.ts`
- Modify: `skills/tea/SKILL.md` 及 `skills/tea/references/`、`docs/development/decisions.md`、`docs/development/architecture.md`、`docs/development/mcp.md`、`docs/development/helper-protocol.md`（仅同步 `tea.setClipboard` / `tea.pressKey("paste")` 替换 `tea.paste`、iOS `app`/`app_changed` 与 `"ios"` 闸门状态）
- Test: `mcp_server/test/tools-and-e2e.test.ts`

**Interfaces:**
- Produces:
  - `PlatformSchema = z.enum(["android", "ios"])`
  - 更新后的 `guidance.ts`（按目标平台独立视角撰写，不以 Android 为参照系）：
    - 公共区按请求 `platform` 使用对应前景标识（`app` / `page`），并记录双端通用的 `tea.setClipboard(text)`（纯写系统剪贴板、零 UI 副作用）；
    - `ANDROID_PLATFORM_SECTION`：保留 Android 自身字段与能力说明，补充 `tea.setClipboard(text)` 可衔接 `tea.pressKey("paste")` 完成粘贴（含 `"paste"` 在 `pressKey` 签名中）；
    - `IOS_PLATFORM_SECTION`：**假设 Android 不存在、纯粹讲清 iOS 自身契约**——`appId`（bundle ID）、`app`/`app_changed`、物理像素坐标系、树头 `[WxH]` / 截断尾行 / 节点属性（通用字段 + `.value`）与 `SpringBoard` 窗口合并、跨窗口 `target_occluded`、`inputText` / `pressKey("home" | "enter" | "backspace")` 诚实说明只负责派发键盘事件不保证一定生效（操作后通过观察确认结果）、`setClipboard` 配合点击或长按输入框点 `"Paste"` / `"粘贴"` 完成粘贴、`waitTransient` 系统通知横幅、`.ips` Crash & Watchdog 诊断（不提中文/输入法、不提硬件/软键盘设置、不出现任何与 Android 的对比措辞）。

- [ ] **Step 1: 在 `mcp_server/test/tools-and-e2e.test.ts` 编写/更新单测**
  - `accepts platform: 'ios' in offline tea_get_api_reference through real PlatformSchema`
  - `exposes platform enum ['android', 'ios'] in tools/list with platform-neutral shared tool descriptions`
  - 校验 Android `tea_get_api_reference` 包含 `setClipboard` + 衔接 `pressKey("paste")` 提示，iOS `tea_get_api_reference` 包含 `setClipboard` + 长按输入框点粘贴引导且不含 `tea.paste(`
- [ ] **Step 2: 运行 `cd mcp_server && npx vitest run test/tools-and-e2e.test.ts` 确认失败**
- [ ] **Step 3: 放开 `PlatformSchema` 为 `z.enum(["android", "ios"])`，同步更新 `guidance.ts`、`skills/tea/` 与 `docs/development/` 对应契约**
- [ ] **Step 4: 运行全量验证 `cd mcp_server && npm run verify && cd .. && swift test --package-path apps/ios-helper/Packages/TeaIosCore && bash apps/ios-helper/scripts/build-simulator.sh --force` 并回读 `tools/list` schema 及关键词扫描确认零旧范式残留**
