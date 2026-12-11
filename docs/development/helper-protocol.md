# helper 协议（MCP ↔ Android APK / iOS Helper）

> 实现：`apps/android-helper/.../helper/CommandServer.kt`、`HelperCommandExecutor.kt`、
> `protocol/Commands.kt`、`protocol/Responses.kt`、`protocol/Errors.kt`；
> 调用侧：`mcp_server/src/device/android.ts`（平台路由、HTTP 请求、共享鉴权）。

## 通道

| 项 | 值 |
|---|---|
| 服务端 | APK 内的 Ktor + CIO，绑定 `127.0.0.1:18888` |
| 主机侧接入 | `adb forward tcp:18888 tcp:18888`（由 `preflight` 建立，`dispose()` best-effort 执行 `adb -s <serial> forward --remove tcp:18888` 清理） |
| 端口常量 | `HELPER_PORT = 18888`（两侧写死，不是配置项） |
| 启动重试 | 端口被上次进程占住时，每 400 ms 重试一次，最多 15 次 |

服务随 `HelperAccessibilityService.onServiceConnected` 启动，在 `onUnbind` / `onDestroy` 时停止。

## 兼容性与平台边界

- **SDK 范围**：`minSdk = 26`（Android 8.0+）、`compileSdk = 36`、`targetSdk = 36`；无头无 Activity，仅依赖 Android Framework SDK、Ktor CIO 与 kotlinx.serialization（零 AndroidX / Compose 依赖）。
- **API 26–33 适配**：`HelperAccessibilityService` 使用 `Handler(Looper.getMainLooper())` 投递主线程任务；`TreeDumper` 截屏（API 30+）使用独立的守护单线程调度器 `screenshotExecutor`（`tea-screenshot-worker`），仅做全屏截图。
- **共享物理显示尺寸标尺（`physicalDisplaySize`）**：`TreeDumper.kt` 提供唯一 `internal fun physicalDisplaySize(service: AccessibilityService): Point`（内部通过纯 Kotlin `resolvePhysicalDisplaySize` 在 API 30+ 读取 `WindowManager.maximumWindowMetrics.bounds`、API 26–29 调用 `Display.getRealSize`；若读取失败或 `<= 0` 直接抛出 `DISPLAY_METRICS_UNAVAILABLE`，绝不悄然回退错尺子），供 `TreeDumper.dump`、`TreeDumper.dumpMatches`、`HelperCommandExecutor`（`pinch`）与 `AccessibilityActions` 共享。

## 鉴权（仅 Android；iOS 环回无 Token）

- **Android**：除 `GET /ping` 外，所有请求必须带 `X-Tea-Token` 头（也接受 `?token=` 查询参数）。
  - token 由 MCP 在 `preflight` 时生成（32 位 hex），通过广播推给 APK：
    `am broadcast -n dev.tea.androidhelper/.helper.TokenReceiver -a dev.tea.androidhelper.SET_TOKEN --es token <hex>`
  - APK 未收到 token 时返回 `no_token_set`；token 不匹配返回 `unauthorized`。
  - **自愈**：MCP 遇到 token 类错误会重新广播一个新 token、更新会话并重试一次原请求。
  - **反向断开**：`POST /landing` 会清掉 APK 侧的 token——设备端主动放弃控制权。
- **iOS（模拟器与真机）**：严格绑定 `127.0.0.1` 回环（真机经 USB `usbmuxd` 转发），**不做每会话随机 Token 轮换**（无 `X-Tea-Token` 头、无 `tokenSet`、无 401 分支；详见下文 iOS 协议节）。

## 响应形状

| 情况 | 形状 |
|---|---|
| 普通成功 | `{"ok":true,"detail":"...","warning"?: "..."}`（`warning` 为 `null`/`nil` 时省略；用于透传如多匹配选择器默认命中 `matchIndex=0` 等告警） |
| `/apps` | `{"ok":true,"apps":[{"package":"...","label":"..."}]}`（Helper 内部响应格式，由 `AndroidProvider` 映射为平台中立 `AppInfo.appId`） |
| `/state` | `{"ok":true,"now_epoch_ms":long,"keyboard_visible":bool,"events":[{"kind":"...","epoch_ms":long,"pkg":"...","text":"..."}]}` |
| `/wait_transient` | 命中：`{"ok":true,"matched":true,"timed_out":false,"kind":"toast"\|"notification","text":"...","elapsed_ms":long}`；超时：`{"ok":true,"matched":false,"timed_out":true,"elapsed_ms":long}` |
| 树 | `text/plain`，紧凑缩进层级快照（首行 `[WxH rotation=R]`，`R` 为顺时针角度 `0`/`90`/`180`/`270`；`GET /tree` 折叠纯屏外子树；`POST /find_elements` 保留屏外匹配行，0 命中时返回空字符串 `""` 而不抛 `element_not_found`） |
| 截图 | `image/jpeg` 二进制 + 响应头 `X-Tea-Width` / `X-Tea-Height` / `X-Tea-Format` |
| 命令失败 | `{"ok":false,"error":{"code":"...","message":"..."}}` |

HTTP 状态码基本固定为 200，例外映射：

- `bad_request` / `invalid_argument`（iOS）→ 400（Android `StatusPages` 将 `ErrorCode.BAD_REQUEST` 与非法 JSON body 均显式映射为 HTTP `400`；iOS 非法参数如 `POST /text` 空串或多余键同样返回 `400`）
- `no_token_set` / `unauthorized`（仅 Android）→ 401
- `timeout`（iOS）→ 408（避开 504，防止 `helper-http.ts` 误判为 `device_unreachable`）
- `app_not_ready` → 409（iOS 冷启动目标应用无障碍尚未就绪或 `kAXErrorServerNotFound`，快速拦截以避开 60s `target session` 阻塞；`kAXErrorIPCTimeout` 如实报 408 `timeout`，不映射为 `app_not_ready`）
- `screenshot_unsupported` → 501（`HttpStatusCode.NotImplemented`，非 2xx 使直调方或校验逻辑识别不支持）
- `screenshot_failed` → 500
- 未捕获异常 → 500 `internal`

> Android 侧 MCP 遇到 401/403 刷新共享 token 后重试一次；再次失败返回鉴权错误。请求超时与通道不可达均原样上报错误（不会暗中关闭会话，由调用方核实后重新 `preflight`）。`ok:false` 为命令失败。

## 错误码（封闭集合）

`bad_request` `invalid_argument`（iOS） `timeout`（iOS） `no_focus`（Android） `not_editable`（Android） `set_text_rejected`（Android） `set_text_failed`（iOS） `clipboard_failed` `key_failed` `unsupported_key`
`interrupted`（Android） `screenshot_unsupported`（Android） `screenshot_failed` `display_metrics_unavailable` `screen_geometry_changed` `no_token_set`（Android） `unauthorized`（Android） `internal`
`invalid_selector` `element_not_found` `element_index_out_of_range` `target_occluded`
`device_locked`（iOS） `app_not_ready`（仅 iOS）

选择器匹配与候选行为（Android 与 iOS 统一口径）：
- **同边界幽灵节点去重**：仅当节点处于**同一窗口**、具备**相同控件类型/类名**、**相同语义文本/标签/ID（及 iOS `value`）**且**像素边界（`left, top, right, bottom`）完全一致**时去重；不同位置的同名元素完整保留。
- **真实多匹配默认命中 `index=0` 并附带 `warning`**：在选择器动作（`/click_element`、`/long_press_element` 及带 `within` 选择器的滑动定位）中，去重后若仍命中多个元素且未显式指定 `index`，Helper 默认作用于 `matches[0]` 并在 `SimpleResponse.warning` 返回明确告警（供 MCP 透传至 `ActionResult.warning` 与 `timeline:`），**不再以 `ambiguous_element` 硬失败中断**。
- **0 命中与越界仍强报错**：0 命中报 `element_not_found`（message 附 `Closest: text="..." ; ...`，编辑距离 + 字符二元组 Dice 系数 ≥ 0.45 的最近 3 条）；存在匹配候选但显式 `index` 超出范围报 `element_index_out_of_range`；`POST /find_elements` 完整返回全部去重匹配。
- **纯事实 `detail` 边界**：Helper 只报告客观事实与候选信息，不夹带恢复建议句子；所有 `next:` 恢复指引由 MCP `failure.ts` 单一真源追加。

## 路由

### 读

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/ping` | 健康检查，**免鉴权**，返回 `{"ok":true,"service":"tea-helper","tokenSet":bool,"sdk_int":int}` |
| GET | `/tree[?system=1]` | 紧凑缩进无障碍层级文本（首行 `[WxH rotation=R]`，`R` 为顺时针角度 `0`/`90`/`180`/`270`；节点使用 `app-id="..."` 与 `label="..."`；始终剔除 `TYPE_ACCESSIBILITY_OVERLAY`；默认仅剔除未聚焦的系统窗口 `TYPE_SYSTEM && !isFocused && !isActive` 如常驻状态栏与导航栏，保留全部应用窗口、弹窗、权限框、输入法与获得焦点的系统面板；`?system=1` 时一并保留未聚焦的系统窗口；仅在多窗口并存时按 Z-order 降序输出 `[window type=... layer=N bounds=[...] focused]` 头；不含瞬态提示行；方向性 `clipped=<edges>` 与 `... off-screen <dir> (N)` 折叠；不对外输出 `scroll=` / `scrollable`；窗口节点为空时按 `roots.isEmpty()` 兜底回退活动根窗口） |
| GET | `/screenshot[?quality=1..100]` | API 30+ 返回全屏原始像素 JPEG（默认质量 `82`）；API < 30 返回 HTTP 501 `screenshot_unsupported` |
| GET | `/apps` | helper 可见的全部已安装应用与显示名，包含系统应用；无筛选、无数量上限，按应用标识排序 |
| GET | `/state` | 返回 helper 设备时钟 `now_epoch_ms`、当前软键盘是否可见（`TYPE_INPUT_METHOD`），并按增量游标取走新事件（`toast` / `notification` / `window_changed` / `keyboard_shown` / `keyboard_hidden`，无障碍播报与通知统一归入 `notification`） |

### 写

| 方法 | 路径 | body |
|---|---|---|
| POST | `/landing` | （忽略请求体） |
| POST | `/click_element` | `{selector, timeout_ms?}`（`timeout_ms` 默认 `0` 不轮询重试、上限夹紧 `500`；宿主机 `computePerformBudgetMs` 默认等待 `0ms`，Android 最小预算 `6000ms`、iOS 最小预算 `10_000ms`；同边界幽灵节点去重；多匹配且未传 `index` 时默认点击 `index=0` 并在 `SimpleResponse.warning` 返回告警） |
| POST | `/click_screen` | `{x, y, unit?, description, duration_ms?, expected_width?, expected_height?}` |
| POST | `/long_press_element` | `{selector, duration_ms?, timeout_ms?}`（`timeout_ms` 默认 `0`、上限夹紧 `500`；同边界幽灵节点去重；多匹配且未传 `index` 时默认长按 `index=0` 并在 `SimpleResponse.warning` 返回告警） |
| POST | `/find_elements` | `{selector, include_system_ui?, limit?}`（同边界幽灵节点去重并返回全部去重匹配；0 命中返回 HTTP 200 空 `text/plain` `""`，不抛 `element_not_found`；非法选择器报 `invalid_selector`，有命中且 `index` 越界报 `element_index_out_of_range`） |
| POST | `/swipe` | `{x1, y1, x2, y2, duration?}`（物理像素两点滑动；方向滑屏与容器坐标计算全部在 MCP 侧统一完成） |
| POST | `/text` | `{text, append?}`（纯已聚焦单步输入，不接受 `target`、`timeout_ms`、`include_system_ui`，无隐藏点击与焦点轮询；单次调用 `service.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)` 跨多窗口（Dialog / PopupWindow / 分屏）精准探测已聚焦输入框，无焦点立即报 `no_focus`，不可编辑立即报 `not_editable`；严格单路径 `ACTION_SET_TEXT`，默认 `append=false` 覆盖且 `""` 原子清空、`append=true` 追加，被拒直接报 `set_text_rejected`，绝不暗切剪贴板或降级） |
| POST | `/clipboard` | `{text}`（仅负责将明文写入设备系统剪贴板，失败报 `clipboard_failed`；由 MCP 纯单原语 `setClipboard` 调用，可衔接 `pressKey("paste")` 发送 `KEYCODE_PASTE`） |
| POST | `/wait_transient` | `{text, match_mode?, timeout_ms?}`（事件驱动等待匹配的 `toast` / `notification`，`timeout_ms` 范围 `100..5000` 默认 `3000`；先检查最近动作边界后的 2s 窗口内已到达事件，未命中则挂起等待至命中或超时，超时不抛异常返回 `matched:false, timed_out:true`） |
| POST | `/key` | `{key}`：`home` / `back` / `recents` / `notifications`（仅全局系统导航动作；`enter` / `backspace` / `paste` 不经 Helper，由 MCP 通过 ADB 直接发送 `KEYCODE_ENTER` / `KEYCODE_DEL` / `KEYCODE_PASTE` 系统按键事件） |
| POST | `/double_tap` `/drag` `/pinch` | 见 `Commands.kt`；**MCP 工具面目前没有暴露** |

### selector 字段名

`tea.*` 运行时严格 camelCase 选择器（`Selector`）经 MCP 转译为 Helper 协议字段：

| `tea.*` (`Selector`) | helper (`ElementSelector`) |
|---|---|
| `matchText` | `text` |
| `matchLabel` | `label` |
| `matchType` | `element_type` |
| `matchId` | `id` |
| `anchorText` | `anchor_text`（在 `text` / `label` 上匹配后沿父树上寻最小卡片/条目容器，遇 `scrollable` 或超大根节点即止） |
| `matchIndex` | `index` |
| `matchMode` | `match_mode`（exact / contains / regex） |
| `includeSystemUi` | `include_system_ui`（始终剔除 `TYPE_ACCESSIBILITY_OVERLAY`；默认 `false` 仅剔除未聚焦的系统窗口 `TYPE_SYSTEM && !isFocused && !isActive` 如常驻状态栏与导航栏，保留全部应用窗口、弹窗、权限框、输入法与聚焦的系统面板；`true` 时一并保留未聚焦的系统窗口） |

非空字段之间是 **AND**；字段为空表示不约束。MCP 限定公共正则子集并转译 ASCII 简写；helper 用 Kotlin `Regex` 执行转译结果，统一加 `IGNORE_CASE` 和 `DOT_MATCHES_ALL`，编译失败返回 `invalid_selector`。

## 截图

- API 30+ 走 `AccessibilityService.takeScreenshot`（使用独立守护线程 `screenshotExecutor`，仅全屏截图），得到 hardware buffer 后转 ARGB_8888 再压 JPEG（已完全移除 `dHash` 计算与 `X-Tea-DHash` 响应头）。
- API < 30 的设备在会话启动读取 `/ping.sdk_int` 后，MCP `AndroidProvider.shot()` 直接走 `adb exec-out screencap -p` 并解析 PNG `IHDR` 像素尺寸；API >= 30 固定走 Helper `/screenshot`，运行期不跨路线降级。
- 原始像素尺寸写进 `X-Tea-Width` / `X-Tea-Height`（或 PNG `IHDR`），与截图像素空间一致；`/click_screen` 可选校验 `expected_width` / `expected_height`，不一致时返回 `screen_geometry_changed`。

## 手势与完成等待

全部通过 `AccessibilityService.dispatchGesture`（`GestureDescription`），不是 `adb shell input`。所有手势请求均挂起等待 `GestureResultCallback.onCompleted` / `onCancelled` 后再返回 HTTP 200（超时或取消返回 `interrupted`），保证脚本内连续调用不会互相打断：

- 点击 = 单点 `StrokeDescription`，时长默认 60 ms（`/click_screen` 可通过 `duration_ms` 覆盖，夹在 40–10000）；
- 长按 = 同一点位，时长 = `duration_ms`（200–10000，视觉/坐标长按统一复用 `/click_screen`）；
- 滑动 = 两点直线，时长夹在 50–5000 之间（MCP 统一计算像素 `x1,y1,x2,y2,duration` 下发）；
- 跨窗口遮挡预检（`ClickOcclusionGuard`）= 树路线点击（`/click_element`、`/long_press_element`）在派发手势前直接检查目标元素常规中心点是否被更高 Z 层级的软键盘、应用弹窗/浮层或获得焦点的系统窗口遮挡，同时忽略未聚焦的系统窗口（`TYPE_SYSTEM && !isFocused && !isActive`）；`ClickOcclusionGuard` 与 `AccessibilityActions` 均先按 `win.layer <= targetWindowLayer` 过滤不高于目标窗口的层级，再判定 `win.isInputMethod`，使浮在软键盘之上的高 Z 层系统权限弹窗/对话框不被误判为 `target_occluded`（与 iOS `OcclusionChecker` 对齐）；命中遮挡时拒绝派发并返回 `target_occluded`。

同一套机制下的 `double_tap` / `drag` / `pinch` 已实现，只是没有对应的 MCP 工具。

## iOS Helper 协议（Simulator 与真机共享）

> 权威实现与线协议模型见：
> - 纯 Swift 核心：`apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/`（`ProtocolModels.swift`、`CompactTreeFormatter.swift`、`OrientationGeometry.swift`、`SafeAreaGeometry.swift`、`WindowPartitioner.swift`、`OcclusionChecker.swift`、`TransientEventBuffer.swift`、`PointerGesturePlanner.swift`、`SnapshotPolicy.swift`、`SelectorMatcher.swift`、`HttpRequestParser.swift`、`XCTIssueCollector.swift`）；
> - 轻量 XCTest HTTP 协议壳与 WDA 桥接：`apps/ios-helper/Runner/`（`LoopbackHttpServer.swift`、`TeaHelperUITests.swift`、`XCTestDriver.swift`、`SnapshotEngine.swift`、`AppAndAlertObserver.swift`、`DeviceMediaAndSystem.swift`、`WDABridge.h`、`WDABridge.m`、`TeaHelperUITests-Bridging-Header.h`；已移除手写 `EventSynthesizer.swift`）；
> - WDA 核心设备引擎：通过 `apps/ios-helper/scripts/ensure-wda.sh` 按需拉取并缓存固定版本 `appium/WebDriverAgent`（`v16.15.3`，BSD-3-Clause），链接并内嵌 `WebDriverAgentLib.framework` 作为全部底层设备交互的核心引擎（由 `TEAWDABridge` 直接 `#import` WDA 头文件调用，不启动 `FBWebServer`，不向 TEA 仓库 vendor WDA 源码），TEA 仅保留无 Token 环回 HTTP/串行协议壳、`TeaIosCore` 树格式化/匹配/事件层与冷启动 `app_not_ready` 守卫；缓存路径与覆盖环境变量见 [storage.md](storage.md)；
> - 宿主侧调用实现：`mcp_server/src/device/ios/helper-client.ts`（由 `device/ios/simulator-provider.ts` 与 `device/ios/device/device-provider.ts` 共享）。

### 通道、拉起、无 Token 与零残留生命周期

- **`ios-simulator`**：构建阶段由 `apps/ios-helper/scripts/build-simulator.sh` 自动调用 `ensure-wda.sh` 并把 `WebDriverAgentLib.framework` 动态内嵌到 `TeaHelperUITests-Runner.app/PlugIns/TeaHelperUITests.xctest/Frameworks/`（Scheme `TeaHelperUITests.xcscheme` 配置 `SystemAttachmentLifetime = keepNever` 与 `UserAttachmentLifetime = keepNever`）；运行时 `preflight` 先 best-effort 执行 `xcrun simctl terminate <udid> dev.tea.helper.uitests.xctrunner` 清理潜在僵尸进程，再由宿主机 `xcodebuild test-without-building`（`-only-testing:TeaHelperUITests/TeaHelperUITests/testRunner`）启动 XCTest Runner 并在 `127.0.0.1` 绑定动态分配端口（仅注入 `TEST_RUNNER_TEA_HELPER_PORT`，**无 Token 环境变量**，不复用固定端口 `18888` 或广播刷新）；`landing` / `dispose()` 带幂等守卫发送 `/landing` 并 `await terminateRunner(proc)`（检查 `exitCode` 与 `signalCode`，`SIGTERM` → 最多 `2s` → `SIGKILL` → 等待退出），绝不留后台 Runner。
- **`ios-device`**：基于 `apps/ios-helper/scripts/build-device-unsigned.sh`（自动调用 `ensure-wda.sh`）产出的预编译未签名 `arm64` `TeaHelper-unsigned-arm64.ipa`——保留并校验内嵌纯 `arm64` 的 `PlugIns/TeaHelperUITests.xctest/Frameworks/WebDriverAgentLib.framework`（已剥离 `Headers`/`PrivateHeaders`/`Modules`），同时继续剥离 `Frameworks/XC*.framework`、`Frameworks/Testing.framework`、`Frameworks/_Testing_Foundation.framework`、`Frameworks/libXCTestSwiftSupport.dylib`、`PlugIns/TeaHelperUITests.xctest/Frameworks/XC*.framework`（及同目录 `Testing`/`_Testing_Foundation`/`libXCTestSwiftSupport`）、`_CodeSignature` 与 `*.dSYM`；由准备脚本 `skills/tea/scripts/setup-helper.mjs`（底层调用 `device/setup.ts` 与 `device/ios/device/resigner.ts`）按 `.mobileprovision` 推导具体 Bundle ID（默认 `dev.tea.helper.uitests.xctrunner`）与具体 `application-identifier` 权限原地由内向外 `codesign` 重签（先无 entitlements 重签 `WebDriverAgentLib.framework` 等内嵌框架，再签 `.xctest` 与 `-Runner.app`）并经 `devicectl` 安装；`preflight` 仅只读核对重签缓存与设备已装状态，清理残留旧 Runner（`devicectl` 模式使用 `terminateExisting: true`，`xctestrun` 模式经 `devicectl device info processes` + `terminateProcess` 清理）后按真机 `osMajorVersion` 确定性选择拉起方式（`< 27` 走 `xcrun devicectl device process launch --no-activate`，`>= 27` 或显式 `TEA_IOS_DEVICE_LAUNCH_MODE=xctestrun` 走临时 `.xctestrun` + `xcodebuild test-without-building`——`buildDeviceXctestrunPlist` 同样显式写入 `SystemAttachmentLifetime = keepNever` 与 `UserAttachmentLifetime = keepNever`、指定 `OnlyTestIdentifiers: ["TeaHelperUITests/testRunner"]` 且无 Token 环境变量，两者均零编译、零 `sudo`）；宿主机 `device/ios/device/usbmuxd.ts` 通过纯 Node.js 原生 Unix Socket 连接 `/var/run/usbmuxd`（plist v1、USB 优先、`htons` 端口字节序翻转、粘包尾字节无损透传）将本地动态端口转发至设备端 Runner；`landing` / `dispose()` 发送 best-effort `/landing` 后 `await terminateRunner(proc)` 与 `devicectl.terminateProcess`，确认进程彻底退出后再关闭 `usbmuxd` 转发并删除临时 `.xctestrun` 与崩溃暂存目录，零后台 Runner 残留。
- **串行、无 Token 环回与全路由语义错误**：iOS Helper（模拟器与真机）严格绑定 `127.0.0.1` 回环，**不设每会话随机 Token 鉴权**（移除 `X-Tea-Token`、`tokenSet` 与 HTTP 401 分支，`LoopbackHttpServer` 队列标签为 `dev.tea.helper.http`）；除 `GET /ping` 外，全部路由经 FIFO `AsyncSerialGate` 串行化并包裹全路由 `XCTIssue` 作用域拦截；全部非抓树路由（`/text`、`/key`、`/screenshot`、`/clipboard`、`/open_url`、指针手势）与未捕获兜底统一经 `SnapshotPolicy.extractShortErrorName` 输出语义化原因 + 简短错误名，不倾倒原始 `localizedDescription`。

### 完整 17 条路由与响应扩展

- **既有 12 条路由（模拟器与真机共用）**：`GET /ping`、`GET /tree[?system=1][&target_app=<bundleId>]`、`GET /state`、`POST /find_elements`、`POST /click_element`、`POST /long_press_element`、`POST /click_screen`、`POST /swipe`、`POST /text`、`POST /key`、`POST /wait_transient`、`POST /landing`。
  - `GET /ping`：返回 `{"ok":true,"service":"tea-helper","width_pt":...,"height_pt":...,"scale":...,"rotation"?:...,"now_epoch_ms":...}`——**省略 `tokenSet`**，`service` 固定为 `"tea-helper"`（宿主机 `IosHelperClient` 校验 `service === "tea-helper"`），未知朝向省略 `rotation`、不返回 `safe_area`，`now_epoch_ms` 为设备真实时钟毫秒数（供真机校准主机-设备时钟偏移与 `.ips` 崩溃水位线）。
  - `GET /tree[?system=1][&target_app=<bundleId>]`：保持 `text/plain; charset=utf-8` 紧凑树正文，并由 `SnapshotPolicy.treeHeaders(activeApp:)` 附带 HTTP 响应头 **`X-Tea-Active-App: <activeBundleId>`**，将本次抓树对应的前景应用 `bundleId` 与树正文原子返回；宿主机 `IosHelperClient.tree()` 解析该头返回 `{ tree, page }`，供 `TeaKernel.uiTree()` 单次调用同步更新前景状态（不再在抓树前多发一次 `GET /state`）。传入可选 `target_app` 或检测当前前景应用无障碍尚未就绪（或底层抛出 `kAXErrorServerNotFound`）时，立即返回 HTTP 409 `app_not_ready`；主 App、SpringBoard 覆盖层或活跃外部系统弹窗抓树失败一律直接诚实报错（输出语义化原因与简短错误名，如 `kAXErrorIPCTimeout` 报 HTTP 408 `timeout`）。
  - **快照依赖的选择器路由可选 `target_app`、`0..500ms` 等待与 `10_000ms` HTTP 预算**：`POST /find_elements`、`POST /click_element`、`POST /long_press_element` 接受可选 JSON 字段 `target_app?: string` 并透传给 `captureSnapshotContext`；当目标应用或前景应用处于冷启动且无障碍未就绪（或遇 `kAXErrorServerNotFound`）时，统一立即返回 HTTP 409 `app_not_ready`（不触发 60s `target session` 阻塞）。`clickElement` / `longPressElement` / `awaitMatch` 的 `timeout_ms` 默认 **`0`**、上限夹紧 **`500`**（`min(500, max(0, timeoutMs ?? 0))`）；宿主机 `IosHelperClient` 对 `find_elements`、`click_element`、`long_press`、`swipe` 采用 `computePerformBudgetMs(body, 10_000)`（最小 HTTP 预算基线 **`10_000ms`**），避免慢 AX 快照期间 Host 抢先掐断 Helper 的语义超时报错。选择器动作执行同边界幽灵节点去重，去重后若仍命中多个真实元素且未显式传 `index`，默认作用于 `index = 0` 并在 `SimpleResponse.warning` 返回告警。
  - `POST /text`：纯已聚焦单步键入，请求体严格仅接受 `{"text":"..."}`（自定义 `Decodable` 拒绝 `target`、`timeout_ms`、`include_system_ui`、`target_app`、`append` 等多余键并报 HTTP 400 `invalid_argument`，无任何选择器查找、隐藏点击、`hasFocus` 检查、80ms 休眠与二次重查）；`text` 为空串 `""` 时同样直接抛 HTTP 400 `invalid_argument`（说明 iOS 空串不会清空文本，需显式退格或点击清除按钮）；仅执行锁屏校验（`ensureDeviceUnlocked`）后经 WDA `FBTypeText` 一次性派发键盘事件并返回 `{"ok":true,"detail":"typed (N chars)"}`（失败统一报 **`set_text_failed`** + 语义原因与简短错误名）；不查树、不受 `app_not_ready` 或 `target_occluded` 拦截。
  - `GET /state`：纯轻量状态探针（**绝不扫描 `springboard.descendants` 全树，也绝不发起 `XCUIElementQuery.exists` 键盘查询**），仅执行轻量锁屏检查 + WDA 活跃前景 `bundleId` 读取 + 返回最近一次快照观测缓存的 `keyboard_visible`（未采样时向 `TransientEventBuffer.recordObservations` 传入 `keyboardVisible: nil`，避免 `/state` 与 `/wait_transient` 捏造键盘显隐事件），并增量排空 `events`，锁屏时输出可选 **`locked: true`**（未锁省略）。通知横幅仅在 `POST /wait_transient` 轮询或完整 `captureSnapshotContext` 抓树期间通过有界 SpringBoard 快照 + `WindowPartitioner` 采集；`POST /landing` 同步清零 `eventBuffer`、`observer` 的瞬态键盘缓存与 `TEAWDABridge` 的就绪 PID 缓存（不再涉及 token 清理）。
- **5 条 iOS 扩展路由（就绪探测 + 设备内媒体与系统控制）**：
  - `GET /accessibility_ready[?app_id=<bundleId>]`：非阻塞检查目标应用（省略 `app_id` 时查当前前景应用）的无障碍服务是否就绪（宿主机 `IosHelperClient` 请求预算 `3000ms`），返回 `{"ok":true,"ready":bool,"app":string|null,"detail"?:string}`（`app` 为空时显式输出 `null`，`ready: true` 时省略 `detail`；`ready: false` 时 `detail` 仅输出纯事实状态；锁屏等前置故障按错误响应返回如 `device_locked`）。内部严格依托加锁内存态已确认就绪 PID 缓存与有界 `withAXTimeout:0.35` 浅层 AX 探针（`inDepth:NO`，兼容冷启动及 Helper 启动前已运行的应用），绝不读取 `automationSession` 触发 60s 等待。
  - `GET /screenshot[?quality=1..100]`（默认 `80`）：经 `TEAWDABridge` 调用 `FBScreen` + `FBScreenshot`（原生分辨率 JPEG + `5.0s` 超时保护）并原样委托 WDA `FBImageProcessor` 执行方向归一与压缩，返回 `Content-Type: image/jpeg` + `X-Tea-Width` / `X-Tea-Height` / `X-Tea-Format: jpeg`；截屏超时报 HTTP 408 `timeout`（如实报告 `5.0s` 语义超时，不透出 WDA 内部 `20000 ms` 误导文案），其余截屏失败统一报 `screenshot_failed` 及语义原因 + 简短错误名。
  - `POST /clipboard`（`{"text":"..."}`）：遵循 DSH 纯派发原则（`Dispatched != Verified Effect`）——校验非空后经 `TEAWDABridge` 调用 `FBPasteboard`（`setData:forType:@"plaintext"` 写入 `UIPasteboard.generalPasteboard`），**绝不暗切前台、不做后台回读猜测**，返回 `{"ok":true,"detail":"clipboard dispatched (N chars)"}`（空串报 `bad_request`，运行时异常报 `clipboard_failed` + 语义原因与简短错误名）。
  - `POST /open_url`（`{"url":"..."}`）：校验非空且含合法 scheme、无空白控制符，经 `TEAWDABridge` 调用 `XCUIDevice.sharedDevice fb_openUrl:error:`（失败输出语义原因 + 简短错误名）。
  - `POST /terminate_app`（`{"app_id":"..."}`）：经 `TEAWDABridge` 在 `FBXCAXClientProxy withApplicationStateTimeout:5.0` 保护下调用 `terminateApplicationWithBundleId`（返回 `BOOL` + `NSError`，超时或终止失败如实报错，绝不吞错伪造 `ok: true`），并清理对应 PID 就绪缓存（对未运行应用保持幂等返回 `ok: true`）。
- **iOS 扩展错误码与纯事实 `detail` 边界**：iOS `HelperErrorCode` 封闭枚举新增 `set_text_failed`（`POST /text` 失败）并移除 iOS 不使用的 `no_token_set`、`unauthorized`、`no_focus`、`not_editable`、`interrupted`，除共享错误码外包含 `unsupported_key`、`screenshot_failed`、`clipboard_failed`、`device_locked`、`app_not_ready`（HTTP 409）、`timeout`（HTTP 408，`kAXErrorIPCTimeout` 等 IPC 超时）与 `invalid_argument`（HTTP 400，如 `POST /text` 空串或多余键）。所有路由（含 `/text`、`/key`、`/screenshot`、`/clipboard`、`/open_url`、指针手势及未捕获兜底）统一输出语义原因 + 简短错误名，且仅陈述客观事实 `detail`，不包含恢复指引文案（`next:` 指引由 `mcp_server/src/failure.ts` 单一真源负责）。

### Provider 侧分工与设备端交互内核

- **Simulator vs Device 路由分工**：
  - `ios-simulator`（`IosSimulatorProvider`）：截图统一走设备内 Helper `GET /screenshot`（WDA `FBScreenshot` + `FBImageProcessor`）；应用清单/启停/URL 打开与剪贴板由宿主机 `xcrun simctl`（`listapps`、`launch`、`terminate`、`openurl`、`pbcopy`）执行；`.ips` 诊断扫描宿主机模拟器报告目录（`platform === 7`）。
  - `ios-device`（`IosDeviceProvider`）：截图（`GET /screenshot`）、剪贴板（`POST /clipboard`）、URL 打开（`POST /open_url`）与应用终止（`POST /terminate_app`）均经设备内 Helper HTTP 路由执行；应用清单（`--include-all-apps`，自动过滤动态重签的 `runnerBundleId` 与 `dev.tea.helper.*`）、应用启动（`launchProcess`）、锁屏前置检查（`device info lockState`）及增量 `.ips` 崩溃拉取（`--domain-type systemCrashLogs`，`platform === 2`）经 `xcrun devicectl` 执行。
- **`WebDriverAgentLib` 核心引擎、无障碍就绪守卫与直连 AX 快照（`TEAWDABridge` + `FBFailureProofTestCase` + `SnapshotEngine` + `SnapshotPolicy`）**：`TeaHelperUITests` 继承 `FBFailureProofTestCase`（覆写 `record(_ issue: XCTIssue)`、`_recordIssue:`、`recordFailure(withDescription:...)` 与 `_enqueueFailureWithDescription:` 将全部失败路径写入 `issueCollector`，防止基类吞错并保证请求级真失败真报错，移除手写 halt/超时反射）；启动期经 `TEAWDABridge.configure(...)` 直接配置 `FBConfiguration.sharedInstance`（`waitForIdleTimeout = 0`、`animationCoolOffTimeout = 0`、`accessibilityDeadline = 0`、`snapshotMaxDepth = 50`、`snapshotMaxChildren = 2000`、`shouldUseCompactResponses = YES`，关闭远程查询求值、UI 中断处理、截屏与录屏，并补设 `DisableDiagnosticScreenshots = YES`，模拟器 Scheme 与真机 `.xctestrun` 均设 `SystemAttachmentLifetime`/`UserAttachmentLifetime = keepNever`，**绝不启动 `FBWebServer`**）并经 `FBSetCustomParameterForElementSnapshot(@"maxArrayCount", ...)` 统一由 WDA 管理快照参数（WDA 桥接错误域为 `dev.tea.helper.wda`）。抓树前先执行非阻塞无障碍就绪检查，未就绪立即抛出 `app_not_ready`（HTTP 409）；快照阶段严格仅在 `kAXErrorServerNotFound` 时映射为 `app_not_ready` 并驱逐该 `bundleId` 的 PID 就绪缓存，`kAXErrorIPCTimeout` 如实报 `timeout`，所有快照失败统一经 `SnapshotPolicy.formatSnapshotErrorMessage` 输出清晰语义原因与简短错误名（不倾倒原始堆栈）。就绪后通过 `[FBXCAXClientProxy.sharedClient withAXTimeout:timeout do:...]` 直连 `snapshotForElement:attributes:inDepth:YES`（沿用 WDA / `XCElementSnapshot` 标准标量属性集 + 跨进程偏移 + `XC_kAXXCAttributeTraits`，树节点 `.focused` 仅读取 `hasKeyboardFocus` 避免 `WKWebView` 原生 `hasFocus` 污染；Active App 默认 `4.0s`、SpringBoard `2.0s`，`springBoardFrameWithTimeout` `1.5s` 且错误如实透传、绝不回退 `CGRectZero`/`UIScreen.bounds`），彻底绕过 `XCUIElementQuery._executeWithError:` 中无条件触发 `automationSession` 的 60s `target session` 阻塞。SpringBoard（`1.2s`）与 Active App（`3.0s`）的内存态 `convertSnapshot(...)` 遍历截止点统一在快照返回之后计算，绝不因 IPC 耗时将已取回的快照截成 `reason=timeout nodes=0`；跨进程偏移保留 Maestro 三信号（`windowContextID` + `isRemote` + `visibleFrame`）；大树末尾附 `... truncated (...)`；图片节点 `id` 保持系统原值不改写。
- **WDA 手势、文本与系统动作委托（`TEAWDABridge` + `PointerGesturePlanner` + `DeviceMediaAndSystem`）**：已彻底删除 `EventSynthesizer.swift` 的手写 `unsafeBitCast` 代码；点击、长按与滑动经 `TEAWDABridge` 构造 `XCSynthesizedEventRecord`（拖拽/滑动走 `XCUIApplication.fb_pressDragEventFromPoint:...`，点击/长按走强类型 `XCPointerEventPath`）并统一通过 `FBXCTestDaemonsProxy.synthesizeEventWithRecord:error:` 派发（竖屏系坐标，`POST /swipe` 零安全区夹紧且终点无防飞滚停顿；引擎失败直抛语义原因 + 简短错误名的结构化错误，绝不静默降级至 `XCUICoordinate`）；文本（失败报 `set_text_failed`）、`enter` 与 `backspace`（失败报 `key_failed`）经 WDA `FBTypeText` 派发，`home` 键经 `XCUIDevice+FBHelpers` `fb_pressButton:` 派发（失败报 `key_failed`）；截图尺寸严格仅经 `ImageIO` 头解析（移除 `UIImage` 全图解码回退）；遮挡校验仅基于快照高 Z-layer 窗口做跨窗口拦截（不做 live `XCUIElement.isHittable` 二次反查）。
- **多进程权限弹窗、屏内键盘判定、锁屏与按键边界（`AppAndAlertObserver` + `WindowPartitioner`）**：前景应用识别直接委托 `FBXCAXClientProxy.sharedClient.activeApplications` 与 `XCUIApplication.fb_appsInfoWithAxElements:`；主 App、SpringBoard 及活跃外部系统权限弹窗（`com.apple.ContactsUI.LimitedAccessPromptView`）快照失败一律直接带语义原因诚实报错（无 `try?` 吞错、无 `X-Tea-Warning` 降级）；独立探测 iOS 18+ 独立系统权限弹窗并以 `type=system, layer=100, focused=true` 归并至前景 App 之上；软键盘提取采用 Appium 风格**仅屏内可见**策略（`WindowPartitioner.visibleKeyboardScreenFrame`）：`Keyboard` 子树必须包含与屏幕视口相交的可见 `Key`/`Button`（或自定义键盘的非全屏背景可见叶节点），并按屏内可见内容计算 `ime` 窗口 `bounds`，当外接硬件键盘导致所有按键均位于屏幕视口外时自动剔除、不输出虚假全屏 `ime` 窗口且回报 `keyboardVisible: false`；结合 `XCUIDevice.sharedDevice.fb_isScreenLocked`、`UIApplication.sharedApplication.isProtectedDataAvailable` 与 SpringBoard CoverSheet/`lockscreen-date-view` 标记检测锁屏（锁屏时 `/state` 输出 `locked: true`，`/tree` 与全部交互动作直接报错 `device_locked`）；`POST /key` 支持 `home`、`enter`、`backspace`（失败报 `key_failed` + 语义短错误名，其他键直报 `unsupported_key`）；`POST /text` 为纯已聚焦键入（仅接受 `{"text":"..."}`，空串或多余键直报 HTTP 400 `invalid_argument`，解锁校验后经 WDA `FBTypeText` 一次性派发，失败报 `set_text_failed` + 语义短错误名，无选择器/隐藏点击/焦点轮询）。
