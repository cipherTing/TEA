# TEA iOS 真机支持（`ios-device`）与平台解耦重构实施计划

> **文档状态（历史实施计划）**：本计划已于 `2026-12-09` 完成主体落地；随后的 `2026-12-10` 实测收口对其做了增量演进——包括三端统一准备脚本（`skills/tea/scripts/setup-helper.mjs` + `mcp_server/src/device/setup.ts`）与轻量化只读 `preflight`（`helper_setup_required`）、`ios-simulator` 统一走设备内 Helper `GET /screenshot`、iOS 真实屏幕尺寸解析与热路径优化、单调 `timeline:` 锚点，以及清理 `AGENTS.md` 中的旧安装细节。现行权威设计与契约请以 [docs/development/](../../development/README.md) 为准。

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Strictly follow `AGENTS.md` Git rules: never run `git add` / `git commit` / `git push` without explicit user consent for that exact action.

**Goal:** 在保持归档输出层统一为 `projects/<name>-ios/`（`platform: ios`）的前提下，将执行层 `platform` 枚举清晰拆分为 `"android" | "ios-simulator" | "ios-device"`，重构拆解现有的 Swift 与 TypeScript 单体大文件以达到高内聚低耦合，并为 `ios-device` 落地「100% 自研 `apps/ios-helper` 预编译未签名 `.ipa` + `.mobileprovision` 自动推导 Bundle ID 原地重签（0 编译）+ 参考 Appium/WDA 十年交互内核强化设备端 + 纯 Node.js `/var/run/usbmuxd` 转发 + `xcrun devicectl`」的完整真机支持。

**Architecture:** 执行层定义单一真源 `TARGET_PLATFORMS = ["android", "ios-simulator", "ios-device"]` 与归档家族 `OsFamily = "android" | "ios"`（经 `platformOsFamily()` / `isIosPlatform()` / `normalizeOsFamily()` 转换），使 `parseTree`、REPL、`map/cache.ts` 与 `check_notes.py` 对 `ios-simulator` / `ios-device` 无缝共享同一套 `-ios` 档案。设备端 100% 沿用 TEA 自研 `apps/ios-helper/`（不引入 WDA 二进制或 Appium Server），将 `XCTestDriver.swift` 中的纯 Swift 逻辑下沉至 `TeaIosCore` 并按职责拆分为 5 个薄适配器，吸收 WDA 的 `XCAXClient_iOS` 有界快照/超时探测、`XCPointerEventPath` 触摸滑动合成（绕开 XCTest 空闲等待）、设备内 JPEG 截屏、诚实剪贴板、系统 URL 打开、应用终止与 iOS 18+ 独立权限弹窗/锁屏检测，并新增构建脚本产出剥离 `XC*.framework`/`Testing.framework`/`libXCTestSwiftSupport.dylib` 的未签名 `arm64` `.ipa`。宿主机侧将 `ios-simulator.ts` 拆解为高内聚的 `mcp_server/src/device/ios/` 组合模块，新增纯 TypeScript `resigner.ts`（`security` + `codesign` 由内向外重签）、`usbmuxd.ts`（原生 Unix Socket plist v1 转发）、`devicectl.ts`（临时文件 `--json-output` 封装）与 `IosDeviceProvider`。

**Tech Stack:** Swift 5.9 (`TeaIosCore` SwiftPM + `TeaIosHelper` Xcode UI Test Runner)、TypeScript / Node.js 22+ (`@modelcontextprotocol/server`, Vitest)、macOS 原生工具链（`security`, `codesign`, `plutil`, `xcrun devicectl`, `/var/run/usbmuxd`, `xcodebuild test-without-building`）、Python 3 (`check_notes.py` + `unittest`)。

**Spec:**
- [docs/development/decisions.md](../../development/decisions.md)（DSH 单原语与诚实工程宪法）
- [docs/research/ios-alignment-tracker.md](../../research/ios-alignment-tracker.md)（已拍板 `ios-simulator` / `ios-device` 拆分与 `-ios` 统一归档边界）
- [docs/research/ios-real-device-architecture-comparison.md](../../research/ios-real-device-architecture-comparison.md)（Mobile-MCP 零编译重签 + Appium/WDA 十年交互内核调研依据）
- [docs/research/ios-deep-dive-mechanisms-distribution-tree.md](../../research/ios-deep-dive-mechanisms-distribution-tree.md)（树裁剪、坐标反演与跨进程三信号依据）

---

## Global Constraints

- **零修改 Android APK 与既有 Android 行为**：不动 `apps/android-helper/` 与 `android-input-monitor.ts`；仅在 `mcp_server/src/device/android.ts` 同步共享基础设施收口（`AndroidConnection.refreshing`、`abortableSleep`、`computePerformBudgetMs`、`parseScreenshotResponse`、`validateOpenUrl`），保持全部 Android 单测与行为 100% 等价。
- **执行层与归档层严格正交**：
  - 执行层 `TargetPlatform = "android" | "ios-simulator" | "ios-device"`（`PlatformSchema = z.enum(TARGET_PLATFORMS)`）；
  - 归档/OS 家族层 `OsFamily = "android" | "ios"`；`projects/<name>-ios/`、frontmatter `platform: ios`、`result.md` `platform: ios` 与 `check_notes.py` 始终保持 `-android` / `-ios` 与 `android` / `ios` 不分裂。
- **100% 自研设备端 Helper（零 WDA 打包、零 Appium Server、零外部 Go/Python 依赖）**：设备侧完全基于 `apps/ios-helper/`；参考 WDA 源码思想在 Swift 中自研实现；宿主机保持单一 Node.js 运行时（直接调 macOS 原生 `security`、`codesign`、`plutil`、`xcrun devicectl` 与 `/var/run/usbmuxd`，无需用户安装 `iproxy` / `go-ios` / `pymobiledevice3`，无需 `sudo`）。
- **真机零编译分发**：预编译未签名 `arm64` `.ipa` 剥离 `Frameworks/XC*.framework`、`Frameworks/Testing.framework`、`Frameworks/_Testing_Foundation.framework`、`Frameworks/libXCTestSwiftSupport.dylib` 及 `_CodeSignature`；宿主机根据 `.mobileprovision` 自动推导实际 Bundle ID 与具体 `application-identifier` 权限原地重签，绝不向 `codesign` 传通配符 `TEAM.*` 权限，绝不在重签失败时静默触发 `xcodebuild` 源码编译。
- **DSH 单原语与诚实工程铁律**：
  - **`POST /clipboard` 遵循 DSH“只承诺派发，不暗切前台也不校验 OS 后台结果”**：`tea.setClipboard(text)` 保持零 UI 副作用；真机端直接执行 `UIPasteboard.general.string = text` 后即返回 `ok: true`（`clipboard dispatched (N chars)`），绝不暗中切前台、也不做会误触粘贴弹窗或不稳定猜测的回读校验；仅参数非法或运行时异常时报错，并在 `guidance.ts` 诚实说明只负责派发。
  - **`preflight` 诚实透出真机处理过程（DSH 透明原则）**：`PrepareResult` 支持平台中立的 `setupNotes?: string[]`；`ios-device` 必须将本次真实处理过程（未签名 `.ipa` 来源与哈希、`.mobileprovision` 是显式指定还是自动扫描命中及其名称/UUID、推导出的具体 Bundle ID、签名缓存命中或重签、安装状态、拉起路径 `devicectl`/`xctestrun`、以及 `usbmuxd` 转发端口）原样返回在 `preflight` 工具结果中并写入 `trace.jsonl` `session_start`；找不到未签名 `.ipa` 时直接报错让用户补充，绝不偷偷触发源码编译。
  - **触控/滑动单通道与真实动力学**：`EventSynthesizer` 走二进制已验证的 `XCPointerEventPath` + `XCSynthesizedEventRecord` + `XCTRunnerDaemonSession.synthesizeEvent:completion:`（与文本输入同一通道）；`initForTouchAtPoint:offset:` 已内置 touch-down，严禁重复调用 `pressDownAtOffset:`；滑动终点严禁暗加防飞滚停顿；若私有符号缺失直接抛结构化错误，不静默降级至带动画空等的 `XCUICoordinate`。
  - **抓树有界且不静默回空**：IPC 层传入 `maxDepth`（默认 `50`，硬上限 `62`）与 `maxChildren`（默认 `2000`），抓树前做轻量 `accessibilityDeadline` 响应探测，失败直抛结构化错误。
  - **锁屏绝不盲点**：`preflight` 经 `devicectl device info lockState`（`passcodeRequired === true || unlockedSinceBoot === false`）前置拦截；运行期设备侧结合 `isProtectedDataAvailable` 与 SpringBoard `lockscreen-date-view` / CoverSheet 检测，锁屏时明确报 `device_locked`。
  - **真机零竞态销毁**：`SessionManager.start()` 与 `executeLanding()` 必须 `await` 旧会话 `dispose()` 完成（关 `usbmuxd` 转发 + 停 Runner），再启动新会话。
- **MCP 工具契约平台中立 + 去 Android 中心化提示词**：`tools/list` 描述与参数文案严禁出现平台专属词汇；`guidance.ts` 中 `ios-simulator` 与 `ios-device` 共享公共 iOS 段落（单一真源、无复制粘贴）并各自独立陈述自身边界，不与 Android 对比。

## Review Focus

1. **通配符 `.mobileprovision` 覆盖升级失败 & 吊销证书误选**：向 `codesign` 传入字面量 `TEAM.*` 会被 `installd` 拒装升级；Keychain 含吊销/过期证书时会签出无效包 → 绑定 Task 5 `ios-resigner.test.ts`（通配符转具体 `application-identifier`、精确 ID、吊销行过滤、UDID 越界拒签、由内向外签名顺序与 `--generate-entitlement-der`）。
2. **`usbmuxd` 二进制协议 4 大暗坑**：`PortNumber` 未做 `htons` 字节序翻转导致 `RESULT_CONNREFUSED`；plist 响应粘包丢弃后续 TCP 首帧字节；`devicectl` 带连字符 UDID 与 `usbmuxd` 无连字符 `SerialNumber` 匹配失败；同设备 `USB`/`Network` 双条目误选 `Network` → 绑定 Task 5 `ios-usbmuxd.test.ts`（基于真实本地 Unix/TCP mock socket 全链路测试）。
3. **3 值运行时 `platform` 泄漏导致 `parseTree` 退化为 Android、`map/cache` 丢 `-ios` 档案或 `result.md` 写错平台**：`worker-source.ts` / `tree-parser.ts` / `map/cache.ts` 若仍按 `=== "ios"` 判断会静默坏掉 → 绑定 Task 3 `tree-parser.test.ts`、`map.test.ts`、`repl-kernel.test.ts` 与 Task 7 `test_check_notes.py`。
4. **Swift 设备侧高危交互边界**：`XCPointerEventPath.initForTouchAtPoint` 重复 pressDown、`XCAXClient_iOS.defaultParameters` 无限深度挂起、iOS 18 `ContactsUI.LimitedAccessPromptView` 被宿主页遮盖、锁屏盲点 → 绑定 Task 1 `PointerGesturePlannerTests` / `SnapshotPolicyTests` / `WindowPartitionerTests` 与 Task 2 / Task 6 `ios-device.test.ts`。
5. **单 Runner 真机竞态、iOS 27 `devicectl` 后台失效（`appium#22636`）与主机-设备时钟偏移**：旧会话未等 `dispose()` 完就起新会话导致 Runner/端口冲突；iOS 27+ 走 `devicectl` 拉起 Runner 永不进后台；真机用宿主机 `Date.now()` 导致 `.ips` 崩溃水位线漏报或误报 → 绑定 Task 3 `core.test.ts` 与 Task 6 `ios-device.test.ts`。

---

## File Structure Map

- **纯 Swift 核心 (`apps/ios-helper/Packages/TeaIosCore/`)**：
  - Modify: `Sources/TeaIosCore/ProtocolModels.swift`, `Sources/TeaIosCore/SafeAreaGeometry.swift`
  - Create: `Sources/TeaIosCore/WindowPartitioner.swift`, `Sources/TeaIosCore/OcclusionChecker.swift`, `Sources/TeaIosCore/TransientEventBuffer.swift`, `Sources/TeaIosCore/PointerGesturePlanner.swift`, `Sources/TeaIosCore/SnapshotPolicy.swift`
  - Tests: Modify `Tests/TeaIosCoreTests/SafeAreaGeometryTests.swift`; Create `WindowPartitionerTests.swift`, `OcclusionCheckerTests.swift`, `TransientEventBufferTests.swift`, `PointerGesturePlannerTests.swift`, `ScreenshotContractTests.swift`, `SnapshotPolicyTests.swift`
- **Swift XCTest Runner & 打包 (`apps/ios-helper/`)**：
  - Modify: `Runner/LoopbackHttpServer.swift`, `Runner/TeaIosHelperUITests.swift`, `Runner/XCTestDriver.swift`, `TeaIosHelper.xcodeproj/project.pbxproj`
  - Create: `Runner/EventSynthesizer.swift`, `Runner/SnapshotEngine.swift`, `Runner/AppAndAlertObserver.swift`, `Runner/DeviceMediaAndSystem.swift`, `scripts/build-device-unsigned.sh`
- **MCP 共享基础设施与平台契约 (`mcp_server/src/`)**：
  - Modify: `src/abort.ts`, `src/device/types.ts`, `src/device/helper-http.ts`, `src/device/android.ts`, `src/params.ts`, `src/execution.ts`, `src/tree-parser.ts`, `src/repl/worker-source.ts`, `src/session.ts`, `src/kernel.ts`, `src/tools.ts`, `src/server.ts`, `src/map/index.ts`, `src/map/cache.ts`, `src/guidance.ts`
- **高内聚 iOS Provider 模块 (`mcp_server/src/device/ios/`)**：
  - Delete: `src/device/ios-simulator.ts`（拆解迁移完毕后删除）
  - Create: `src/device/ios/index.ts`, `src/device/ios/process.ts`, `src/device/ios/jpeg.ts`, `src/device/ios/helper-client.ts`, `src/device/ios/ips.ts`, `src/device/ios/simulator-build.ts`, `src/device/ios/simulator-provider.ts`
  - Create (`ios-device` 专属层): `src/device/ios/device/resigner.ts`, `src/device/ios/device/usbmuxd.ts`, `src/device/ios/device/devicectl.ts`, `src/device/ios/device/device-provider.ts`
- **MCP 单测 (`mcp_server/test/`)**：
  - Modify: `test/tree-parser.test.ts`, `test/map.test.ts`, `test/repl-kernel.test.ts`, `test/core.test.ts`, `test/ios-simulator.test.ts`, `test/tools-and-e2e.test.ts`
  - Create: `test/ios-resigner.test.ts`, `test/ios-usbmuxd.test.ts`, `test/ios-devicectl.test.ts`, `test/ios-device.test.ts`
- **跨产物同步文档、Skill 与校验脚本**：
  - Modify: `skills/tea/references/test-results.md`, `skills/tea-archive/references/app-map.md`, `skills/tea-archive/scripts/check_notes.py`, `tests/test_check_notes.py`, `docs/development/{README,architecture,mcp,helper-protocol,repo-layout,storage,decisions}.md`, `README.md`, `README_EN.md`

---

### Task 1：纯 Swift `TeaIosCore` 模块下沉与真机协议模型

**Files:**
- Modify: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ProtocolModels.swift`
- Modify: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/SafeAreaGeometry.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/WindowPartitioner.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/OcclusionChecker.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/TransientEventBuffer.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/PointerGesturePlanner.swift`
- Create: `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/SnapshotPolicy.swift`
- Test: Modify `SafeAreaGeometryTests.swift`; Create `WindowPartitionerTests.swift`, `OcclusionCheckerTests.swift`, `TransientEventBufferTests.swift`, `PointerGesturePlannerTests.swift`, `ScreenshotContractTests.swift`, `SnapshotPolicyTests.swift` under `apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/`

**Interfaces:**
- Consumes: 既有 `ProtocolModels.swift`、`OrientationGeometry.swift`、`SafeAreaGeometry.swift`、`CompactTreeFormatter.swift`。
- Produces:
  - `HelperErrorCode`: 新增 `.screenshotFailed = "screenshot_failed"`, `.clipboardFailed = "clipboard_failed"`, `.deviceLocked = "device_locked"`
  - `SetClipboardRequest(text: String)`, `OpenUrlRequest(url: String)`, `TerminateAppRequest(appId: String)`
  - `PingResponse`: 新增 `public let nowEpochMs: Int64?`（JSON 键 `now_epoch_ms`）
  - `StateResponse`: 新增 `public let locked: Bool?`（仅 `true` 时或明确赋值时序列化）
  - `WindowPartitioner`: `SpringBoardPartition`, `partitionSpringBoardNode(_:rootOffsetPt:)`, `extractKeyboards(from:rootOffsetPt:)`, `deduplicateKeyboards(_:)`, `containsLockScreenMarker(in:) -> Bool`, `hasFocusInSubtree(_:)`, `clampedCenterPx(...)`, `extractReadableText(_:)`, `unionRectPt(_:_:)`
  - `OcclusionChecker.checkCrossWindowOcclusion(targetWindow:targetBoundsPt:allWindows:) throws`
  - `TransientEventBuffer`: `init(ttlSec: TimeInterval = 30, dedupeSec: TimeInterval = 6, maxEvents: Int = 80, lookbackSec: TimeInterval = 2)`, `markActionBoundary(nowUptime:)`, `clear()`, `recordObservations(keyboardVisible:banners:nowUptime:nowEpochMs:)`, `drainUnseenEvents(nowUptime:) -> [TransientEventDTO]`, `findMatchingEvent(kind:mode:pattern:nowUptime:) -> TransientEventDTO?`
  - `PointerGesturePlanner`: `struct PointerGesturePlan: Equatable, Sendable`（`startPt: IosPointPt`, `endPt: IosPointPt?`, `liftOffsetSec: Double`, `moveOffsetSec: Double?`, `portraitInterfaceOrientation: Int = 1`）, `planTap(atScreenPt:screenSizePt:rotation:holdSec:)`, `planClickScreen(_:screenWidthPx:screenHeightPx:scale:rotation:) throws`, `planSwipe(_:screenWidthPx:screenHeightPx:scale:rotation:) throws`
  - `SnapshotPolicy`: `maxTreeDepth = 50`（硬上限 `62`）, `maxSnapshotChildren = 2000`, `maxTreeNodes = 4000`, `accessibilityDeadlineSec = 2.0`, `springboardBudgetSec = 1.2`, `activeAppBudgetSec = 3.0`, `systemAlertBundleIds = ["com.apple.springboard", "com.apple.ContactsUI.LimitedAccessPromptView"]`, `buildSnapshotParameters(maxDepth:maxChildren:) -> [String: Any]`, `extractSceneBundleIds(from:) -> [String]`, `isIgnoredHelperBundleId(_:ownBundleIds:) -> Bool`, `parseScreenshotQuality(query:) throws -> Int`, `normalizeScreenshotPixelSize(width:height:isRotated90:) -> (Int, Int)`

- [ ] **Step 1: 编写失败的纯 Swift 单元测试**
  - 在 `SafeAreaGeometryTests.swift` 新增 `testNewRealDeviceProtocolModelsRoundTrip`（覆盖 `screenshot_failed` / `clipboard_failed` / `device_locked`、`SetClipboardRequest`、`OpenUrlRequest`、`TerminateAppRequest`、`PingResponse.nowEpochMs`、`StateResponse.locked` 省略与序列化）。
  - 新建 `WindowPartitionerTests.swift`（覆盖 SpringBoard 分区为 keyboard/alert/banner/chrome、跨进程偏移透传、IoU ≥ 0.5 键盘去重优先保留更多叶节点、CoverSheet/`lockscreen-date-view` 锁屏节点识别）。
  - 新建 `OcclusionCheckerTests.swift`（覆盖 IME 遮挡 app 报 `.targetOccluded`、IME 内点击放行、focused system alert 遮挡、unfocused chrome 不误拦）。
  - 新建 `TransientEventBufferTests.swift`（覆盖可注入 `nowUptime` 下键盘边沿触发、6s 动作边界内去重、动作边界后重新记录、30s TTL 淘汰、80 条环形上限、2s lookback 匹配）。
  - 新建 `PointerGesturePlannerTests.swift`（覆盖 `px`/`percent` 边界与非法坐标、`expected_width`/`expected_height` 半缺报 `.badRequest`/不符报 `.screenGeometryChanged`、点击 `0.05s` 与长按 `40..10_000ms` 夹紧、滑动 `50..5_000ms` 夹紧且终点无额外防飞滚停顿、横屏 90°/180°/270° 转为 SpringBoard 竖屏系坐标 + `portraitInterfaceOrientation == 1`）。
  - 新建 `ScreenshotContractTests.swift`（覆盖 `quality` 缺省 `80`/越界夹紧 `1..100`/非法参数报 `.badRequest`、JPEG SOI 校验与 `X-Tea-Width`/`X-Tea-Height`/`X-Tea-Format` 头生成）。
  - 新建 `SnapshotPolicyTests.swift`（覆盖 `maxDepth` 硬钳 `1..62`、`maxChildren` 正数钳制、`sceneID:` 提取、动态重签 `*.xctrunner` 与 `dev.tea.ioshelper.*` 忽略、`systemAlertBundleIds` 包含 SpringBoard 与 `com.apple.ContactsUI.LimitedAccessPromptView`）。
- [ ] **Step 2: 运行单测确认全部新增测试失败**
  - Run: `swift test --package-path apps/ios-helper/Packages/TeaIosCore`
  - Expected: FAIL（编译报错，新增符号与模块尚不存在）。
- [ ] **Step 3: 实现 `ProtocolModels.swift` 扩展与 5 个纯 Swift 核心模块**
  - 按 `Interfaces` 签名在 `Sources/TeaIosCore/` 实现上述 5 个文件，并更新 `ProtocolModels.swift` 与清理 `SafeAreaGeometry.swift` 模拟器限定注释。
  - `WindowPartitioner`、`OcclusionChecker`、`TransientEventBuffer` 逻辑与当前 `XCTestDriver.swift` 保持严格行为等价并补齐锁屏标记检测；`PointerGesturePlanner` 严格输出单次 touch-down（offset `0.0`）时间轴，无任何防飞滚停顿。
- [ ] **Step 4: 运行纯 Swift 全套单测验证通过**
  - Run: `swift test --package-path apps/ios-helper/Packages/TeaIosCore`
  - Expected: PASS，0 warnings，全部既有 34 个与新增单测全部通过。

---

### Task 2：Swift `Runner/` 模块拆分、WDA 交互内核与未签名真机 `.ipa` 打包脚本

**Files:**
- Modify: `apps/ios-helper/Runner/LoopbackHttpServer.swift`
- Modify: `apps/ios-helper/Runner/TeaIosHelperUITests.swift`
- Modify: `apps/ios-helper/Runner/XCTestDriver.swift`（重构精简为 ~280 行路由与串行编排器）
- Create: `apps/ios-helper/Runner/EventSynthesizer.swift`
- Create: `apps/ios-helper/Runner/SnapshotEngine.swift`
- Create: `apps/ios-helper/Runner/AppAndAlertObserver.swift`
- Create: `apps/ios-helper/Runner/DeviceMediaAndSystem.swift`
- Modify: `apps/ios-helper/TeaIosHelper.xcodeproj/project.pbxproj`（注册 4 个新建 `Runner/*.swift` 文件的 `PBXFileReference`、`PBXBuildFile`、`Runner` group 与 `Sources` build phase）
- Create: `apps/ios-helper/scripts/build-device-unsigned.sh`

**Interfaces:**
- Consumes: Task 1 全部 `TeaIosCore` 新增模块与 DTO。
- Produces:
  - 新增 HTTP 路由（均纳入 `AsyncSerialGate` + `withIssueCapture`，除 `/ping` 外）：
    - `GET /screenshot?quality=80` → `200 OK`, `Content-Type: image/jpeg`, `X-Tea-Width`, `X-Tea-Height`, `X-Tea-Format: jpeg`（失败返回 `screenshot_failed`）
    - `POST /clipboard` (`{"text":"..."}`) → `SimpleResponse`（只负责派发写入，零切前台副作用）
    - `POST /open_url` (`{"url":"..."}`) → `SimpleResponse`
    - `POST /terminate_app` (`{"app_id":"..."}`) → `SimpleResponse`（幂等终止，已停止亦返回 `ok: true`）
  - 扩展路由响应：
    - `GET /ping` 附带 `now_epoch_ms`（设备真实时钟毫秒数）
    - `GET /state` 附带 `locked: true`（仅检测到锁屏时输出，未锁省略）
  - 无签名真机打包脚本：`bash apps/ios-helper/scripts/build-device-unsigned.sh [--output <dir>] [--force]` → 产出 `TeaIosHelper-unsigned-arm64.ipa`（及 `.sha256`）。

- [ ] **Step 1: 升级 `LoopbackHttpServer.swift` 与 `TeaIosHelperUITests.swift`**
  - `HttpResponse` 增加 `extraHeaders: [String: String] = [:]` 与 `static func jpeg(_ data: Data, widthPx: Int, heightPx: Int) -> HttpResponse`（输出 `Content-Type: image/jpeg` + `X-Tea-Width` / `X-Tea-Height` / `X-Tea-Format: jpeg`）；修正鉴权报错文案中的环境变量名为 `TEA_HELPER_TOKEN` / `TEST_RUNNER_TEA_HELPER_TOKEN`。
  - `TeaIosHelperUITests.setUpWithError` 通过 `NSClassFromString("XCTTimeoutControls")` + `responds(to:)` 安全配置 `setDefaultMainThreadResponsivenessTimeout:`（`3.0`）与 `setDefaultQueryExecutionTimeout:`（`5.0`），并在 `XCAXClient_iOS` 上配置 `setAXTimeout:`（`5.0`）。
- [ ] **Step 2: 创建 4 个职责单一的 `Runner/` 适配器并重构 `XCTestDriver.swift`**
  - `Runner/EventSynthesizer.swift`：统一封装 `XCPointerEventPath` + `XCSynthesizedEventRecord` + `XCTRunnerDaemonSession.synthesizeEvent:completion:`（已于 Xcode 26 `iPhoneOS` 二进制验证签名：`initForTouchAtPoint:offset:`、`moveToPoint:atOffset:`、`liftUpAtOffset:`、`initForTextInput`、`initWithName:interfaceOrientation:`、`addPointerEventPath:`）。**严禁在 `initForTouchAtPoint:offset:` 后再调 `pressDownAtOffset:`**；传入 `PointerGesturePlanner` 算出的竖屏系坐标与 `interfaceOrientation = 1`；缺失私有符号直接抛 `.internalError`（不静默降级至 `XCUICoordinate`）。
  - `Runner/SnapshotEngine.swift`：
    - 启动时（仅一次，复用 WDA `FBXCAXClientProxy` 做法）安全 swizzle `-[XCAXClient_iOS defaultParameters]`（已于 Xcode 26 `iPhoneOS` 确认 `XCAXClient_iOS` 内部通过 `objc_msgSend$defaultParameters` 读取参数），在苹果原默认字典上覆写 `maxDepth = 50`、`maxChildren = 2000`、`maxArrayCount = 2000`，让标准 `activeApp.snapshot()` / `springboard.snapshot()` 既完整保留苹果原生属性集（`visibleFrame` / `windowContextID` / `isRemote` / `hasFocus` 等），又在 `testmanagerd` IPC 层硬截断深度与子节点数；
    - 抓前景 App 快照前执行轻量 `accessibilityDeadline` 探测（对 `activeApp.accessibilityElement` 查单属性并受 deadline 约束，超时直抛结构化错误，不挂死 `testmanagerd`）；保留 `convertSnapshot` 的深度/节点/时间预算与三信号跨进程偏移作为纵深防线。
  - `Runner/AppAndAlertObserver.swift`：
    - 前台探测逻辑保留无虚构规则（返回真实 `bundleId` 或 `nil`，忽略 `ownBundleIds` 与重签 `*.xctrunner`）；
    - 多进程系统弹窗归并：除 SpringBoard 外，独立探测 `com.apple.ContactsUI.LimitedAccessPromptView`（`.runningForeground` 且非空快照时以 `type: .system, layer: 100, focused: true` 合并在前景 App 之上，修复原代码被宿主 App 提前返回屏蔽的缺陷）；
    - 锁屏检测：结合 `UIApplication.shared.isProtectedDataAvailable == false` 与 `WindowPartitioner.containsLockScreenMarker(in: springboardRoot)`；锁屏时 `/state` 输出 `locked: true`，`/tree` 与全部交互动作直接抛 `.deviceLocked`。
  - `Runner/DeviceMediaAndSystem.swift`：
    - `captureScreenshot(quality:)`：单通道公开 API——在 `autoreleasepool` 内调 `XCUIScreen.main.screenshot()`，若 `image.imageOrientation != .up` 通过 `UIGraphicsImageRenderer`（`scale = image.scale, opaque = true`）归一化为正向像素，编码 `.jpegData(compressionQuality:)` 并返回精确物理像素宽高与 JPEG 字节，零私有 SPI 漂移且防 jetsam 内存膨胀，失败抛 `.screenshotFailed`；
    - `setClipboard(text:)`（严守 DSH `Dispatched != Verified Effect`）：直接执行 `UIPasteboard.general.string = text`，零切前台、零回读猜测，成功派发即返回 `SimpleResponse(ok: true, detail: "clipboard dispatched (\(text.count) chars)")`（空串仍按 `.badRequest` 拒掉）；
    - `openUrl(_:)`：校验非空且含合法 scheme、无空白控制符，调用公开 `XCUIDevice.shared.system.open(url)`；
    - `terminateApp(bundleId:)`：调用 `XCUIApplication(bundleIdentifier: bundleId).terminate()`（未运行亦幂等成功）。
  - 精简 `Runner/XCTestDriver.swift` 仅保留路由分发、`AsyncSerialGate`、`withIssueCapture` 与协作编排，并把 `pressKey` 不支持按键报错里的 `"on iOS Simulator"` 改为 `"on iOS"`。
  - 更新 `TeaIosHelper.xcodeproj/project.pbxproj` 注册 4 个新建 Swift 文件。
- [ ] **Step 3: 编写 `apps/ios-helper/scripts/build-device-unsigned.sh`**
  - 使用 `xcodebuild build-for-testing -project TeaIosHelper.xcodeproj -scheme TeaIosHelperUITests -configuration Release -sdk iphoneos -destination "generic/platform=iOS" ARCHS=arm64 ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=""` 构建未签名真机产物。
  - 将 `Release-iphoneos/TeaIosHelperUITests-Runner.app` 拷入暂存 `Payload/`，删除 `Frameworks/XC*.framework`、`Frameworks/Testing.framework`、`Frameworks/_Testing_Foundation.framework`、`Frameworks/libXCTestSwiftSupport.dylib`、`PlugIns/TeaIosHelperUITests.xctest/Frameworks/XC*.framework`、全部 `_CodeSignature` 与 `*.dSYM`。
  - 校验 `lipo -info` 为纯 `arm64`、`PlugIns/TeaIosHelperUITests.xctest/Info.plist` 含 `NSPrincipalClass == TeaIosHelperUITests`、无任何残留 `XC*.framework` / `Testing.framework` / `_CodeSignature`，打包输出 `apps/ios-helper/build/device/TeaIosHelper-unsigned-arm64.ipa` 与 `.sha256`（同步确认 `apps/ios-helper/.gitignore` 已忽略 `build/`，防止二进制入库）。
- [ ] **Step 4: 执行 Swift 三重构建与单测验证**
  - Run: `swift test --package-path apps/ios-helper/Packages/TeaIosCore`
  - Run: `bash apps/ios-helper/scripts/build-simulator.sh --force`
  - Run: `bash apps/ios-helper/scripts/build-device-unsigned.sh --force`
  - Expected: Swift 单测全绿，模拟器构建 `** TEST BUILD SUCCEEDED **`，真机未签名 `.ipa` 成功产出且全部结构断言通过。

---

### Task 3：MCP 平台契约拆分（`ios-simulator` / `ios-device`）、统一归档家族（`ios`）与共享工具收口

**Files:**
- Modify: `mcp_server/src/abort.ts`
- Modify: `mcp_server/src/device/types.ts`
- Modify: `mcp_server/src/device/helper-http.ts`
- Modify: `mcp_server/src/device/android.ts`
- Modify: `mcp_server/src/params.ts`
- Modify: `mcp_server/src/execution.ts`
- Modify: `mcp_server/src/tree-parser.ts`
- Modify: `mcp_server/src/repl/worker-source.ts`
- Modify: `mcp_server/src/session.ts`
- Modify: `mcp_server/src/kernel.ts`
- Modify: `mcp_server/src/tools.ts`
- Modify: `mcp_server/src/server.ts`
- Modify: `mcp_server/src/map/index.ts`
- Modify: `mcp_server/src/map/cache.ts`
- Test: `mcp_server/test/tree-parser.test.ts`, `mcp_server/test/map.test.ts`, `mcp_server/test/repl-kernel.test.ts`, `mcp_server/test/core.test.ts`

**Interfaces:**
- Produces:
  - `device/types.ts`:
    - `export const TARGET_PLATFORMS = ["android", "ios-simulator", "ios-device"] as const;`
    - `export type TargetPlatform = (typeof TARGET_PLATFORMS)[number];`
    - `export type OsFamily = "android" | "ios";`
    - `export function platformOsFamily(platform: TargetPlatform | OsFamily): OsFamily`
    - `export function isIosPlatform(platform: TargetPlatform | OsFamily | null | undefined): boolean`
    - `export function normalizeOsFamily(raw: string | null | undefined): OsFamily | null`
    - `Connection`: 精简为 `{ serial: string; token: string }`（`refreshing` 下沉至 `android.ts` `AndroidConnection`）
    - `PrepareResult`: 新增可选平台中立字段 `setupNotes?: string[]`（由 `Session` 持久化为 `readonly setupNotes: readonly string[]`，`executePreflight` 原样输出到工具返回文本并写入 `trace.jsonl` `session_start`）
    - `DeviceOp`: 移除已作为一级方法的 `"set_clipboard"`
  - `abort.ts`: `export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void>`
  - `device/helper-http.ts`: `export function computePerformBudgetMs(body: Record<string, unknown>): number`, `export function parseScreenshotResponse(res: Response, bytes: Buffer): Frame`（复用 `isAbortLikeError`）
  - `params.ts`: `PlatformSchema = z.enum(TARGET_PLATFORMS)`, `export function validateOpenUrl(raw: string): string`
  - `execution.ts`: `export function foregroundField(platform: TargetPlatform, value: string | null): { app: string | null } | { page: string | null }`, `export function currentForegroundField(platform: TargetPlatform, value: string | null)`
  - `session.ts`: `SessionManager.stopAsync(): Promise<void>`，且 `SessionManager.start()` 在调用 `provider.prepare()` 前必须 `await prev.close()`。

- [ ] **Step 1: 编写失败的跨平台与归档家族单测**
  - `test/tree-parser.test.ts`：新增 `parseTree(raw, { platform: "ios-simulator" })` 与 `parseTree(raw, { platform: "ios-device" })` 用例，断言省略 `clickable` / `longClickable` / `focusable` / `checkable` / `inputType` 并保留 `value`。
  - `test/map.test.ts`：新增 `activePlatform: "ios-simulator"` 与 `activePlatform: "ios-device"` 双用例，断言在 `projects/shop-android` 与 `projects/shop-ios` 同 `app_id` 共存时均准确命中 `projects/shop-ios`，且仅存在 `shop-android` 时不跨平台误命中。
  - `test/repl-kernel.test.ts`：将旧 `"ios"` 迁移为 `"ios-simulator"` 并补充 `"ios-device"` 用例，断言 REPL 内隐式 `parseTree(snap.tree)` 不退化为 Android，且返回 `app`/`currentApp`/`app_changed`。
  - `test/core.test.ts`：新增测试验证 `SessionManager.start()` 在调新 provider `prepare()` 前**已等待**前一个会话的 `dispose()` 完成（记录顺序 `["dispose:start", "dispose:end", "prepare:start"]`）；新增 `platformOsFamily` / `isIosPlatform` / `normalizeOsFamily` 边界单测。
- [ ] **Step 2: 运行定向单测确认失败**
  - Run: `cd mcp_server && npx vitest run test/tree-parser.test.ts test/map.test.ts test/repl-kernel.test.ts test/core.test.ts`
  - Expected: FAIL。
- [ ] **Step 3: 实施平台契约拆分、OS 家族归一化与共享工具收口**
  - 按 `Interfaces` 更新 `device/types.ts`、`abort.ts`、`device/helper-http.ts`、`device/android.ts`、`params.ts`、`execution.ts`。
  - 更新 `tree-parser.ts`（`TREE_PARSER_JS_SOURCE` 将 `"ios" | "ios-simulator" | "ios-device"` 归一化为 iOS 分支）与 `repl/worker-source.ts`（L136、L350 放行全部 4 个令牌）。
  - 更新 `map/cache.ts`（`inferProjectPlatform` 与 `narrowByPlatform` 统一走 `normalizeOsFamily`）与 `server.ts`（用 `isIosPlatform` 填 `currentApp`）。
  - 更新 `session.ts`（用 `isIosPlatform` 替代 3 处 `=== "ios"`；`start()` `await prev.close()`；新增 `stopAsync()`；`createDefaultProvider` 路由 `"ios-simulator"` → `new IosSimulatorProvider()`，`"ios-device"` 暂抛明确错误 `"ios-device provider is wired in Task 6"` 以保证 Task 3 独立通过 `typecheck` 并由 Task 6 替换为 `new IosDeviceProvider()`）。
  - 更新 `kernel.ts` 与 `tools.ts`（全部前台字段改用 `foregroundField`/`currentForegroundField`；`executePreflight` 若 `session.setupNotes.length > 0` 则将其原样附入工具返回文本并记录至 `session_start` trace；`executeLanding` `await server.sessions.stopAsync()` 并在收尾提示中输出 `platform=${platformOsFamily(session.platform)}` 引导 `result.md` 写 `platform: ios`）。
- [ ] **Step 4: 运行定向单测与 TypeScript 检查验证通过**
  - Run: `cd mcp_server && npx vitest run test/tree-parser.test.ts test/map.test.ts test/repl-kernel.test.ts test/core.test.ts`
  - Expected: PASS（注：`ios-simulator.ts` 内的 `platform = "ios-simulator"` 同步更新以保持编译通过）。

---

### Task 4：拆解 `ios-simulator.ts` 单体为高内聚 `mcp_server/src/device/ios/` 模块群

**Files:**
- Create: `mcp_server/src/device/ios/process.ts`
- Create: `mcp_server/src/device/ios/jpeg.ts`
- Create: `mcp_server/src/device/ios/helper-client.ts`
- Create: `mcp_server/src/device/ios/ips.ts`
- Create: `mcp_server/src/device/ios/simulator-build.ts`
- Create: `mcp_server/src/device/ios/simulator-provider.ts`
- Create: `mcp_server/src/device/ios/index.ts`
- Delete: `mcp_server/src/device/ios-simulator.ts`
- Modify: `mcp_server/src/session.ts`（导入路径切至 `./device/ios/index.js`）
- Modify: `mcp_server/test/ios-simulator.test.ts`

**Interfaces:**
- Consumes: Task 3 `device/types.ts`, `device/helper-http.ts`, `abort.ts`, `params.ts`。
- Produces:
  - `device/ios/process.ts`: `IosSpawnedProcess`, `ExecFileOptions`, `ExecFileResult`, `defaultExecFile`, `defaultAllocatePort`, `terminateRunner`, `execFailureDetail`, `asTextOutput`, `asRecord`, `nonEmptyString`, `parseJsonObject`
  - `device/ios/jpeg.ts`: `parseJpegDimensions(bytes: Buffer): { width: number; height: number } | null`
  - `device/ios/helper-client.ts`:
    - `export interface IosHelperConnection extends Connection { port: number; scale: number; widthPx: number; heightPx: number; deviceEpochMs?: number; name?: string; }`
    - `export class IosHelperClient`：`capabilities(platform)`, `waitForPing(port, token, opts) -> PingInfo`, `page(c)`, `tree(c, opts)`, `pressKey(c, key)`, `perform(c, op, body)`, `waitTransient(c, opts)`, `uiSignals(c)`, `shot(c, opts)`（调 `GET /screenshot` + `parseScreenshotResponse`）, `setClipboard(c, text)`（调 `POST /clipboard`）, `openUrl(c, url)`（调 `POST /open_url`）, `terminateApp(c, appId)`（调 `POST /terminate_app`）, `deviceEpochMs(c)`（优先用 `/state` 或 `/ping` 真实设备时钟）, `sendBestEffortLanding(c)`
  - `device/ios/ips.ts`:
    - `export function parseIpsDiagnosticReport(raw: string, opts?: { fallbackEpochMs?: number; fallbackSummary?: string }): ParsedIpsReport | null`
    - `export class IpsDiagnosticsScanner`（配置项：`expectedPlatformCode: 7 | 2`, `fallbackCrashSummary: string`, `resolveReportsDir`, `matchesConnection`, `readDir/readFile/stat`），提供 `pollCrashes(c, sinceEpochMs)` 与 `pollWatchdogs(c, sinceEpochMs, tracked)`，保留并发扫描合并（in-flight coalescing）与 `(fullPath, mtimeMs)` LRU 缓存。
  - `device/ios/simulator-provider.ts`: `export class IosSimulatorProvider implements DeviceProvider`（`readonly platform = "ios-simulator" as const`），组合 `IosHelperClient` + `IpsDiagnosticsScanner(7)` + `simulator-build.ts`。

- [ ] **Step 1: 为 `helper-client.ts` 新路由与 `ips.ts` 真机码（`platform === 2`）补齐失败单测**
  - 在 `test/ios-simulator.test.ts` 更新导入路径至 `../src/device/ios/index.js`，断言 `platform === "ios-simulator"`，并新增单测覆盖：
    - `IosHelperClient.shot()` 解析 `GET /screenshot` 响应头与 JPEG 数据，`screenshot_failed` 映射错误；
    - `IosHelperClient.setClipboard()` / `openUrl()` / `terminateApp()` 正常路径与 `clipboard_failed` / `device_locked` 透传；
    - `IpsDiagnosticsScanner({ expectedPlatformCode: 2 })` 放行真机 `.ips`（`platform === 2`）并拒掉宿主机 macOS（`platform === 1`）与模拟器（`platform === 7`）。
- [ ] **Step 2: 运行单测确认失败**
  - Run: `cd mcp_server && npx vitest run test/ios-simulator.test.ts`
  - Expected: FAIL（`device/ios/` 尚不存在）。
- [ ] **Step 3: 按模块地图拆解实现 `device/ios/` 并删除旧 `device/ios-simulator.ts`**
  - 将原 `ios-simulator.ts` 按职责干净拆分到 6 个聚焦文件 + `index.ts`，确保每个子模块依赖注入接口极简（不再有 15 字段大杂烩接口）；原 `IosSimulatorProvider` 对外构造签名保持兼容，便于测试迁移。
  - 删除 `mcp_server/src/device/ios-simulator.ts`。
- [ ] **Step 4: 运行全量模拟器单测与类型检查验证零回归**
  - Run: `cd mcp_server && npm run typecheck && npx vitest run test/ios-simulator.test.ts`
  - Expected: PASS，所有既有模拟器用例与新增 `helper-client`/`ips(platform=2)` 用例全绿。

---

### Task 5：纯 TypeScript 真机零编译重签器、`usbmuxd` 转发器与 `devicectl` 适配器

**Files:**
- Create: `mcp_server/src/device/ios/device/resigner.ts`
- Create: `mcp_server/src/device/ios/device/usbmuxd.ts`
- Create: `mcp_server/src/device/ios/device/devicectl.ts`
- Test: `mcp_server/test/ios-resigner.test.ts`, `mcp_server/test/ios-usbmuxd.test.ts`, `mcp_server/test/ios-devicectl.test.ts`

**Interfaces:**
- Consumes: Task 4 `device/ios/process.ts`。
- Produces:
  - `device/ios/device/resigner.ts`:
    - `export interface ParsedProvisioningProfile { uuid: string; name: string; appIdPrefix: string; bundlePattern: string; teamId: string; getTaskAllow: boolean; developerCertSha1s: string[]; provisionedDevices: string[]; provisionsAllDevices: boolean; expirationEpochMs: number; filePath: string; }`
    - `export function parseProvisioningProfilePlist(xml: string, filePath: string): ParsedProvisioningProfile`
    - `export function deriveConcreteBundleIdAndEntitlements(profile: ParsedProvisioningProfile, defaultRunnerBundleId: string): { bundleId: string; applicationIdentifier: string; entitlementsXml: string }`
    - `export function parseValidCodesignIdentities(stdout: string): Array<{ sha1: string; name: string }>`（严格正则过滤，排除 `(CSSMERR_TP_CERT_REVOKED)` / `(CSSMERR_TP_CERT_EXPIRED)`）
    - `export function resolveProvisioningProfileAndIdentity(opts: { udid: string; explicitProfilePath?: string; homeDir: string; ... }): Promise<{ profile: ParsedProvisioningProfile; certSha1: string }>`（优先 `TEA_IOS_PROVISIONING_PROFILE`，否则按序扫描 `~/Library/Developer/Xcode/UserData/Provisioning Profiles/` → `~/Library/MobileDevice/Provisioning Profiles/` 按 `UUID` 去重筛选排序）
    - `export function ensureResignedDeviceRunner(opts: { udid: string; ipaPath: string; cacheRootDir: string; explicitProfilePath?: string; ... }): Promise<{ signedAppPath: string; runnerBundleId: string; helperBundleIds: string[]; cacheKey: string; reusedCache: boolean }>`（解压未签名 `.ipa` → 校验无残留 `XC*.framework` → 改 `Info.plist` `CFBundleIdentifier` → 写 `embedded.mobileprovision` → 严格由内向外 `codesign --force --sign <SHA1> --timestamp=none` 签 `Frameworks/*` 与 `PlugIns/*.xctest`（不带 app entitlements）→ 最后签外层 `*-Runner.app`（带 `--entitlements <concrete.plist> --generate-entitlement-der --timestamp=none`）→ 缓存复用）
  - `device/ios/device/usbmuxd.ts`:
    - `export function normalizeIosUdid(raw: string): string`（去 `-` 转小写）
    - `export function htons(port: number): number`（`((port & 0xff) << 8) | ((port >> 8) & 0xff)`）
    - `export function encodeUsbmuxPacket(tag: number, plistXml: string): Buffer`（16 字节小端头 `length, version=1, message=8, tag`）
    - `export interface UsbmuxDevice { deviceId: number; serialNumber: string; connectionType: string; }`
    - `export class UsbmuxForwarder`: `start(udid: string, devicePort: number, opts?: { socketPath?: string; localPort?: number }): Promise<{ localPort: number; close(): Promise<void> }>`（`ListDevices` 按归一化 UDID 严选 `ConnectionType === "USB"`，每个本地入站连接新开 `/var/run/usbmuxd` socket 发 `Connect(DeviceID, htons(devicePort))`，校验 `Result.Number === 0`，把响应帧后紧跟的粘包尾字节无损 `unshift`/透传后双向 pipe）
  - `device/ios/device/devicectl.ts`:
    - `export interface PhysicalIosDevice { identifier: string; udid: string; name: string; osVersion: string; osMajorVersion: number; tunnelState: string; pairingState: string; developerModeStatus: string; ddiServicesAvailable: boolean; transportType: string; }`
    - `export interface DeviceLockState { passcodeRequired: boolean; unlockedSinceBoot: boolean; }`
    - `export interface DeviceCrashFile { name: string; relativePath: string; sizeBytes?: number; modifiedEpochMs?: number; }`
    - `export class DevicectlClient`: `listDevices()`, `getLockState(device)`, `installApp(device, appPath)`, `listApps(device)`（`--include-all-apps`）, `hasInstalledApp(device, bundleId)`（`--bundle-id`）, `launchProcess(device, bundleId, opts: { env?: Record<string, string>; activate?: boolean; terminateExisting?: boolean }) -> { pid: number }`, `terminateProcess(device, pid)`（Xcode 16+ `process terminate --kill`，遇 `Unknown subcommand` 回退 Xcode 15 `process signal --signal SIGKILL`）, `listCrashFiles(device)`（`device info files --domain-type systemCrashLogs`）, `copyCrashFile(device, relativePath, destPath)`（`device copy from --domain-type systemCrashLogs`）。所有 JSON 子命令统一通过临时文件 `--json-output <tmp>` + `finally` 删除，且所有 flags 严格置于位置参数之前。

- [ ] **Step 1: 编写 3 个独立单测文件（纯 mock，零真机硬件依赖）**
  - `test/ios-resigner.test.ts`：
    - 精确 App ID vs 通配符 `TEAM.*` / `TEAM.com.acme.*` 推导：断言写入 entitlements 的 `application-identifier` 始终是具体 `<prefix>.<bundleId>`（绝不含 `*`）；
    - `parseValidCodesignIdentities` 正确忽略 `(CSSMERR_TP_CERT_REVOKED)` 与 `(CSSMERR_TP_CERT_EXPIRED)`；
    - 自动发现按 Xcode 16+ 目录优先、按 `UUID` 去重、校验 UDID 归一化匹配、拒过期/无 `ProvisionedDevices` 且非 `ProvisionsAllDevices` 的 App Store 描述文件；
    - 断言 `codesign` 调用顺序严格为 `Frameworks/*`（无 `--entitlements`）→ `PlugIns/*.xctest`（无 `--entitlements`）→ `*-Runner.app`（带 `--entitlements` + `--generate-entitlement-der` + `--timestamp=none`），且第二次相同输入直接命中签名缓存不重复签名。
  - `test/ios-usbmuxd.test.ts`：
    - 校验 `htons(8100) === 42015`、`htons(18889)`、`encodeUsbmuxPacket` 16 字节小端头；
    - 在临时 Unix domain socket 上启 mock `usbmuxd` 服务：返回带连字符/无连字符、同 UDID `USB` + `Network` 双条目，验证 `UsbmuxForwarder` 选中 `USB` `DeviceID`、发送 `htons` 端口、当 mock 在 `Result=0` plist 同一个 `write()` 里紧跟发送 HTTP 首包字节时客户端完整收到零丢包、`Result=3` 时报清晰连接拒绝错误、`close()` 关闭所有连接与监听端口。
  - `test/ios-devicectl.test.ts`：
    - 解析真实结构的 `list devices` JSON（过滤非物理机/非 iOS、正确区分 CoreDevice `identifier` 与 `hardwareProperties.udid`、解析 `osMajorVersion`）；
    - 解析 `lockState` 的 `passcodeRequired` / `unlockedSinceBoot`；
    - 验证 `launchProcess` 参数顺序（flags 全部在 `<bundleId>` 前）、`--environment-variables` JSON 序列化、`--no-activate` 与 `--terminate-existing`；
    - 验证 `terminateProcess` 在 Xcode 15 `Unknown subcommand 'terminate'` 时自动改调 `process signal --signal SIGKILL`；
    - 验证 `listApps` 传 `--include-all-apps`、`listCrashFiles` 与 `copyCrashFile` 传 `--domain-type systemCrashLogs`，且临时 JSON 文件在成功与异常路径均被清理。
- [ ] **Step 2: 运行 3 个新测试文件确认失败**
  - Run: `cd mcp_server && npx vitest run test/ios-resigner.test.ts test/ios-usbmuxd.test.ts test/ios-devicectl.test.ts`
  - Expected: FAIL。
- [ ] **Step 3: 实现 `resigner.ts`、`usbmuxd.ts`、`devicectl.ts`**
  - 按 `Interfaces` 精准实现，保持纯 TypeScript 零新增第三方运行时依赖（XML plist 解析/生成针对 Apple 标准 `<plist><dict>/<array>/<string>/<integer>/<data>/<true/>/<false/>/<date>` 写轻量严格解析器，零外部 bloat）。
- [ ] **Step 4: 运行单测验证全部通过**
  - Run: `cd mcp_server && npx vitest run test/ios-resigner.test.ts test/ios-usbmuxd.test.ts test/ios-devicectl.test.ts`
  - Expected: PASS。

---

### Task 6：`IosDeviceProvider` 集成、零编译拉起生命周期与真机诊断

**Files:**
- Create: `mcp_server/src/device/ios/device/device-provider.ts`
- Modify: `mcp_server/src/device/ios/index.ts`（导出 `IosDeviceProvider`）
- Modify: `mcp_server/src/session.ts`（`createDefaultProvider("ios-device")` 返回 `new IosDeviceProvider()`）
- Test: `mcp_server/test/ios-device.test.ts`

**Interfaces:**
- Consumes: Task 4 (`IosHelperClient`, `IpsDiagnosticsScanner`, `process.ts`), Task 5 (`Resigner`, `UsbmuxForwarder`, `DevicectlClient`)。
- Produces:
  - `export interface IosDeviceConnection extends IosHelperConnection { udid: string; coreDeviceId: string; osMajorVersion: number; helperBundleIds: ReadonlySet<string>; runnerBundleId: string; runnerPid?: number; runnerProcess?: IosSpawnedProcess; forwarderClose: () => Promise<void>; crashStagingDir: string; copiedCrashFiles: Set<string>; }`
  - `export class IosDeviceProvider implements DeviceProvider`（`readonly platform = "ios-device" as const`）
  - 环境变量契约（与 `storage.md` 同步）：
    - `TEA_IOS_HELPER_IPA`：显式指定未签名 `.ipa` 路径（未设时查找随包 `apps/ios-helper/build/device/TeaIosHelper-unsigned-arm64.ipa` 与 `~/.TEA/ios-helper/device/<version>/TeaIosHelper-unsigned-arm64.ipa`；找不到直接报清晰操作提示，**绝不静默编译源码**）
    - `TEA_IOS_PROVISIONING_PROFILE`：显式指定 `.mobileprovision` 路径（未设时自动发现本机有效描述文件）
    - `TEA_IOS_DEVICE_LAUNCH_MODE`：可选 `"devicectl" | "xctestrun"`（默认按真机 `osMajorVersion` 确定性分派：`< 27` 走 `devicectl device process launch --no-activate`；`>= 27` 走基于已重签 `.app` 生成临时 `.xctestrun` 的 `xcodebuild test-without-building`——两者均为 0 编译、0 `sudo`）。

- [ ] **Step 1: 编写失败的 `test/ios-device.test.ts` 综合单测**
  - 正常 `prepare()` 全链路（iOS 18/26 走 `devicectl` 零编译拉起 + `usbmuxd` 转发 + `/ping` 读设备真实 `now_epoch_ms` 作为 `deviceEpochMs`），并断言 `PrepareResult.setupNotes` 诚实包含 `.ipa` 来源/哈希、`.mobileprovision` 发现方式（`explicit`/`auto-scanned` + 名称/UUID）、推导出的 `bundle_id`、重签/缓存状态、拉起方式（`devicectl`/`xctestrun`）及 `usbmuxd` 映射端口；
  - iOS 27+ 自动分派走零编译 `.xctestrun` + `xcodebuild test-without-building`（验证生成的 `.xctestrun` 指向已重签 `.app` 与 `PlugIns/TeaIosHelperUITests.xctest`，不含 `TeaIosHelperHost`，且 `setupNotes` 如实报告 `xctestrun`）；
  - 异常拦截：无设备/多设备报错列候选；`pairingState !== "paired"`、`developerModeStatus !== "enabled"`、`passcodeRequired === true` / `unlockedSinceBoot === false` 均在 `preflight` 快速报错；找不到未签名 `.ipa` 直报清晰提示让用户补充、绝不触源码编译；`/ping` 失败时回滚关闭 `usbmuxd` 转发并终止 Runner 进程；
  - 操作路由：`shot` 走 `GET /screenshot`、`setClipboard` 走 `POST /clipboard`（纯派发不切前台）、`apps` 过滤掉动态重签的 `runnerBundleId` 与 `dev.tea.ioshelper.*`、`launch` 走 `devicectl.launchProcess`、`stop` 走 `POST /terminate_app`、`openUrl` 走 `POST /open_url`；
  - 增量 `.ips` 诊断：仅对 `listCrashFiles` 返回的新增 `.ips` 调 `copyCrashFile`，由 `IpsDiagnosticsScanner(platformCode: 2)` 产出 `CrashReport` / `WatchdogReport`（且校验时钟偏移时不依赖宿主机 `Date.now()`）；
  - `dispose()` 严格按序：best-effort `/landing` → 终止 Runner → 关闭 `usbmuxd` 转发 → 清理临时目录。
- [ ] **Step 2: 运行单测确认失败**
  - Run: `cd mcp_server && npx vitest run test/ios-device.test.ts`
  - Expected: FAIL。
- [ ] **Step 3: 实现 `device-provider.ts` 并接入 `device/ios/index.ts` 与 `session.ts`**
  - 按 `Interfaces` 实现 `IosDeviceProvider`，生成临时 `.xctestrun` plist 仅用于 iOS 27+（或显式 `TEA_IOS_DEVICE_LAUNCH_MODE=xctestrun`），并确保在 `dispose()` 或异常回滚中清理临时 `.xctestrun` 与 `crashStagingDir`。
  - 在 `session.ts` 中将 `createDefaultProvider("ios-device")` 指向 `new IosDeviceProvider()`。
- [ ] **Step 4: 运行全量真机与核心单测验证通过**
  - Run: `cd mcp_server && npm run typecheck && npx vitest run test/ios-device.test.ts test/core.test.ts`
  - Expected: PASS。

---

### Task 7：平台文档分流（`guidance.ts`）、跨产物同步与全量回归验收

**Files:**
- Modify: `mcp_server/src/guidance.ts`
- Modify: `mcp_server/test/tools-and-e2e.test.ts`
- Modify: `skills/tea/references/test-results.md`
- Modify: `skills/tea-archive/references/app-map.md`
- Modify: `skills/tea-archive/scripts/check_notes.py`
- Modify: `tests/test_check_notes.py`
- Modify: `docs/development/README.md`, `docs/development/architecture.md`, `docs/development/mcp.md`, `docs/development/helper-protocol.md`, `docs/development/repo-layout.md`, `docs/development/storage.md`, `docs/development/decisions.md`
- Modify: `README.md`, `README_EN.md`

**Interfaces:**
- Consumes: Task 3 `TARGET_PLATFORMS` / `isIosPlatform` / `platformOsFamily`, Task 6 `IosDeviceProvider`。
- Produces:
  - `guidance.ts`: `buildApiReference("android" | "ios-simulator" | "ios-device")`——共享 `buildIosPlatformSection(platform)` 单一真源，清晰区分 `ios-simulator` 与 `ios-device` 的真实行为边界（截屏来源、剪贴板 `simctl pbcopy` vs 设备 `UIPasteboard` 纯派发语义、`.ips` 诊断来源、锁屏与开发者模式/签名信任前置、iOS 18+ 独立系统权限弹窗），且每份文档均以该平台自身独立视角撰写（绝不提 Android）。
  - `check_notes.py`: 保持 `VALID_RESULT_PLATFORMS = {"android", "ios"}` 与 `VALID_PROJECT_PLATFORM_SUFFIXES = ("-android", "-ios")`；当 `result.md` 误填 `ios-simulator` 或 `ios-device` 时给出明确纠偏提示（`"archive reports use OS family 'ios'"`）。

- [ ] **Step 1: 编写失败的 `tools-and-e2e.test.ts` 与 `tests/test_check_notes.py` 契约单测**
  - `test/tools-and-e2e.test.ts`：
    - 断言 `tools/list` 中 `preflight` 与 `tea_get_api_reference` 的 `platform` 枚举均为 `["android", "ios-simulator", "ios-device"]`；
    - 断言全量 `tools/list` schema 无 `outputSchema` 且所有工具/参数 `description` 通过 `FORBIDDEN_CONTRACT_TERMS` 平台中立检查；
    - 断言 `tea_get_api_reference({ platform: "ios-simulator" })` 与 `tea_get_api_reference({ platform: "ios-device" })` 返回各自准确的差异段落、均不出现 `"Android"` 对比措辞，且活跃 `ios-simulator` 会话传 `platform: "ios-device"` 触发跨平台不匹配提醒；
    - 断言 `preflight` 返回文本与 `trace.jsonl` `session_start` 原样透出 `PrepareResult.setupNotes` 中的真机准备明细。
  - `tests/test_check_notes.py`：新增用例验证 `result.md` 写入 `platform: ios-device` / `ios-simulator` 或目录命名为 `projects/demo-ios-device` 时被明确拒绝，且报错提示归档层应使用 `ios` / `-ios`。
- [ ] **Step 2: 运行单测确认失败**
  - Run: `cd mcp_server && npx vitest run test/tools-and-e2e.test.ts` 及 `python3 -m unittest discover -s tests -v`
  - Expected: FAIL。
- [ ] **Step 3: 实现 `guidance.ts` 单一真源分流与全仓跨产物同步**
  - 更新 `guidance.ts`（提取 `buildIosPlatformSection` + `IOS_VARIANT_NOTES`，零复制粘贴）。
  - 更新 `skills/tea/references/test-results.md`（L37/L45 明确运行期 `ios-simulator`/`ios-device` 在 `result.md` 归档时均写 `platform: ios`）、`skills/tea-archive/references/app-map.md`、`skills/tea-archive/scripts/check_notes.py`。
  - 同步更新 `docs/development/` 7 份开发文档与根目录 `README.md` / `README_EN.md`（确保 `storage.md` 补齐 `TEA_IOS_HELPER_IPA` / `TEA_IOS_PROVISIONING_PROFILE` / `TEA_IOS_DEVICE_LAUNCH_MODE` 与现行缓存路径，各文档无旧 `"ios"` 枚举或 `device/ios-simulator.ts` 旧路径残留）。
- [ ] **Step 4: 全量构建、单测、`tools/list` 回读与关键词扫描验收**
  - Run: `swift test --package-path apps/ios-helper/Packages/TeaIosCore`
  - Run: `bash apps/ios-helper/scripts/build-simulator.sh --force`
  - Run: `bash apps/ios-helper/scripts/build-device-unsigned.sh --force`
  - Run: `cd mcp_server && npm run typecheck && npm run build && npm test`
  - Run: `python3 -m unittest discover -s tests -v`
  - 回读编译产物 `mcp_server/dist/main.js` 真实 `tools/list` 输出，确认 5 工具、`platform` 3 值枚举、无 `outputSchema`、描述平台中立。
  - 关键词扫描确认全仓无废弃 `device/ios-simulator.ts` 路径残留、无 `platform === "ios"` 漏网硬编码、`apps/android-helper/` 与 `AGENTS.md` 零改动。
  - 真机/模拟器实测验收按 `AGENTS.md` 硬性规则：由 AI Agent 亲自调用 TEA MCP 工具逐步观察与操作并输出真实体验报告（禁止编写设备驱动测试脚本）。
