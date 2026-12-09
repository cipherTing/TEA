# helper 协议（MCP ↔ Android APK）

> 实现：`apps/android-helper/.../helper/CommandServer.kt`、`HelperCommandExecutor.kt`、
> `protocol/Commands.kt`、`protocol/Responses.kt`、`protocol/Errors.kt`；
> 调用侧：`mcp_server/src/device/android.ts`（平台路由、HTTP 请求、共享鉴权）。

## 通道

| 项 | 值 |
|---|---|
| 服务端 | APK 内的 Ktor + CIO，绑定 `127.0.0.1:18888` |
| 主机侧接入 | `adb forward tcp:18888 tcp:18888`（由 `preflight` 建立） |
| 端口常量 | `HELPER_PORT = 18888`（两侧写死，不是配置项） |
| 启动重试 | 端口被上次进程占住时，每 400 ms 重试一次，最多 15 次 |

服务随 `HelperAccessibilityService.onServiceConnected` 启动，在 `onUnbind` / `onDestroy` 时停止。

## 兼容性与平台边界

- **SDK 范围**：`minSdk = 26`（Android 8.0+）、`compileSdk = 36`、`targetSdk = 36`；无头无 Activity，仅依赖 Android Framework SDK、Ktor CIO 与 kotlinx.serialization（零 AndroidX / Compose 依赖）。
- **API 26–33 适配**：`HelperAccessibilityService` 使用 `Handler(Looper.getMainLooper())` 投递主线程任务；`TreeDumper` 截图回调（API 30+ / 34+）直接使用 `service.mainExecutor`。
- **共享物理显示尺寸标尺（`physicalDisplaySize`）**：`TreeDumper.kt` 提供唯一 `internal fun physicalDisplaySize(service: AccessibilityService): Point`（内部通过纯 Kotlin `resolvePhysicalDisplaySize` 在 API 30+ 读取 `WindowManager.maximumWindowMetrics.bounds`、API 26–29 调用 `Display.getRealSize`；若读取失败或 `<= 0` 直接抛出 `DISPLAY_METRICS_UNAVAILABLE`，绝不悄然回退错尺子），供 `TreeDumper.dump`、`TreeDumper.dumpMatches`、`HelperCommandExecutor`（`pinch`）与 `AccessibilityActions` 共享。

## 鉴权

- 除 `GET /ping` 外，所有请求必须带 `X-Tea-Token` 头（也接受 `?token=` 查询参数）。
- token 由 MCP 在 `preflight` 时生成（32 位 hex），通过广播推给 APK：
  `am broadcast -n dev.tea.androidhelper/.helper.TokenReceiver -a dev.tea.androidhelper.SET_TOKEN --es token <hex>`
- APK 未收到 token 时返回 `no_token_set`；token 不匹配返回 `unauthorized`。
- **自愈**：MCP 遇到 token 类错误会重新广播一个新 token、更新会话并重试一次原请求。
- **反向断开**：`POST /landing` 会清掉 APK 侧的 token——设备端主动放弃控制权。

## 响应形状

| 情况 | 形状 |
|---|---|
| 普通成功 | `{"ok":true,"detail":"..."}` |
| `/apps` | `{"ok":true,"apps":[{"package":"...","label":"..."}]}`（Helper 内部响应格式，由 `AndroidProvider` 映射为平台中立 `AppInfo.appId`） |
| `/state` | `{"ok":true,"now_epoch_ms":long,"keyboard_visible":bool,"events":[{"kind":"...","epoch_ms":long,"pkg":"...","text":"..."}]}` |
| `/wait_transient` | 命中：`{"ok":true,"matched":true,"timed_out":false,"kind":"toast"\|"notification","text":"...","elapsed_ms":long}`；超时：`{"ok":true,"matched":false,"timed_out":true,"elapsed_ms":long}` |
| 树 | `text/plain`，紧凑缩进层级快照（首行 `[WxH rotation=R]`，`R` 为顺时针角度 `0`/`90`/`180`/`270`；`GET /tree` 折叠纯屏外子树；`POST /find_elements` 保留屏外匹配行，0 命中时返回空字符串 `""` 而不抛 `element_not_found`） |
| 截图 | `image/jpeg` 二进制 + 响应头 `X-Tea-Width` / `X-Tea-Height` / `X-Tea-Format` |
| 命令失败 | `{"ok":false,"error":{"code":"...","message":"..."}}` |

HTTP 状态码基本固定为 200，例外映射：

- `no_token_set` / `unauthorized` → 401
- `screenshot_unsupported` → 501（`HttpStatusCode.NotImplemented`，非 2xx 使直调方或校验逻辑识别不支持）
- `screenshot_failed` → 500
- JSON body 解析失败 → 400 `bad_request`
- 未捕获异常 → 500 `internal`

> MCP 遇到 401/403 刷新共享 token 后重试一次；再次失败返回鉴权错误。请求超时与通道不可达均原样上报错误（不会暗中关闭会话，由调用方核实后重新 `preflight`）。`ok:false` 为命令失败。

## 错误码（封闭集合）

`bad_request` `no_focus` `not_editable` `set_text_rejected` `clipboard_failed` `key_failed`
`interrupted` `screenshot_unsupported` `screenshot_failed` `display_metrics_unavailable` `screen_geometry_changed` `no_token_set` `unauthorized` `internal`
`invalid_selector` `element_not_found` `ambiguous_element` `element_index_out_of_range` `target_occluded`

`element_not_found` / `ambiguous_element` 的 message 里会带上候选信息：
- 找不到时附 `Closest: text="..." ; ...`（编辑距离 + 字符二元组 Dice 系数 ≥ 0.45 的最近 3 条）；
- 歧义时列出前 8 个匹配元素的 `class/id/text/label/bounds`。

存在匹配候选但索引超出当前范围时使用 `element_index_out_of_range`；没有候选时仍为 `element_not_found`。helper 只报告事实与候选，MCP 保留错误码并按场景追加截图、另一条定位路线或修正参数的建议。

## 路由

### 读

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/ping` | 健康检查，**免鉴权**，返回 `{"ok":true,"service":"tea-helper","tokenSet":bool,"sdk_int":int}` |
| GET | `/tree[?system=1]` | 紧凑缩进无障碍层级文本（首行 `[WxH rotation=R]`，`R` 为顺时针角度 `0`/`90`/`180`/`270`；节点使用 `app-id="..."` 与 `label="..."`；始终剔除 `TYPE_ACCESSIBILITY_OVERLAY`；默认仅剔除未聚焦的系统窗口 `TYPE_SYSTEM && !isFocused && !isActive` 如常驻状态栏与导航栏，保留全部应用窗口、弹窗、权限框、输入法与获得焦点的系统面板；`?system=1` 时一并保留未聚焦的系统窗口；仅在多窗口并存时按 Z-order 降序输出 `[window type=... layer=N bounds=[...] focused]` 头；不含瞬态提示行；方向性 `clipped=<edges>` 与 `... off-screen <dir> (N)` 折叠；不对外输出 `scroll=` / `scrollable`；窗口节点为空时按 `roots.isEmpty()` 兜底回退活动根窗口） |
| GET | `/screenshot[?window=0 或 1][&quality=1..100]` | API 30+ 返回原始像素 JPEG（默认全屏，`window=1` 仅 API 34+ 单窗口截图）；API < 30 返回 HTTP 501 `screenshot_unsupported` |
| GET | `/apps` | helper 可见的全部已安装应用与显示名，包含系统应用；无筛选、无数量上限，按应用标识排序 |
| GET | `/state` | 返回 helper 设备时钟 `now_epoch_ms`、当前软键盘是否可见（`TYPE_INPUT_METHOD`），并按增量游标取走新事件（`toast` / `notification` / `window_changed` / `keyboard_shown` / `keyboard_hidden`，无障碍播报与通知统一归入 `notification`） |

### 写

| 方法 | 路径 | body |
|---|---|---|
| POST | `/landing` | （忽略请求体） |
| POST | `/click_element` | `{selector, timeout_ms?}` |
| POST | `/click_screen` | `{x, y, unit?, description, duration_ms?, expected_width?, expected_height?}` |
| POST | `/long_press_element` | `{selector, duration_ms?, timeout_ms?}` |
| POST | `/find_elements` | `{selector, include_system_ui?, limit?}`（0 命中返回 HTTP 200 空 `text/plain` `""`，不抛 `element_not_found`；非法选择器报 `invalid_selector`，有命中且 `index` 越界报 `element_index_out_of_range`） |
| POST | `/swipe` | `{x1, y1, x2, y2, duration?}`（物理像素两点滑动；方向滑屏与容器坐标计算全部在 MCP 侧统一完成） |
| POST | `/text` | `{text, append?, target?, timeout_ms?}`（严格单路径 `ACTION_SET_TEXT`；无焦点报 `no_focus`，不可编辑报 `not_editable`，被拒报 `set_text_rejected`，绝不暗切剪贴板或降级） |
| POST | `/clipboard` | `{text}`（仅负责将明文写入设备系统剪贴板，失败报 `clipboard_failed`；由 MCP 纯单原语 `setClipboard` 调用，可衔接 `pressKey("paste")` 发送 `KEYCODE_PASTE`） |
| POST | `/wait_transient` | `{text, match_mode?, timeout_ms?}`（事件驱动等待匹配的 `toast` / `notification`，`timeout_ms` 范围 `100..5000` 默认 `3000`；先检查最近动作边界后的 2s 窗口内已到达事件，未命中则挂起等待至命中或超时，超时不抛异常返回 `matched:false, timed_out:true`） |
| POST | `/key` | `{key}`：`home` / `back` / `recents` / `notifications`（仅全局系统导航动作，`enter` / `backspace` 不经 Helper 而由 MCP 直接发送系统按键事件） |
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

- API 30+ 走 `AccessibilityService.takeScreenshot`（API 34+ 按需走 `takeScreenshotOfWindow`，使用 `service.mainExecutor`），得到 hardware buffer 后转 ARGB_8888 再压 JPEG（已完全移除 `dHash` 计算与 `X-Tea-DHash` 响应头）。
- API < 30 的设备在会话启动读取 `/ping.sdk_int` 后，MCP `AndroidProvider.shot()` 直接走 `adb exec-out screencap -p` 并解析 PNG `IHDR` 像素尺寸；API >= 30 固定走 Helper `/screenshot`，运行期不跨路线降级。
- 原始像素尺寸写进 `X-Tea-Width` / `X-Tea-Height`（或 PNG `IHDR`），与截图像素空间一致；`/click_screen` 可选校验 `expected_width` / `expected_height`，不一致时返回 `screen_geometry_changed`。

## 手势与完成等待

全部通过 `AccessibilityService.dispatchGesture`（`GestureDescription`），不是 `adb shell input`。所有手势请求均挂起等待 `GestureResultCallback.onCompleted` / `onCancelled` 后再返回 HTTP 200（超时或取消返回 `interrupted`），保证脚本内连续调用不会互相打断：

- 点击 = 单点 `StrokeDescription`，时长默认 60 ms（`/click_screen` 可通过 `duration_ms` 覆盖，夹在 40–10000）；
- 长按 = 同一点位，时长 = `duration_ms`（200–10000，视觉/坐标长按统一复用 `/click_screen`）；
- 滑动 = 两点直线，时长夹在 50–5000 之间（MCP 统一计算像素 `x1,y1,x2,y2,duration` 下发）；
- 跨窗口遮挡预检（`ClickOcclusionGuard`）= 树路线点击（`/click_element`、`/long_press_element` 及带 `target` 的 `/text` 聚焦）在派发手势前直接检查目标元素常规中心点是否被软键盘、更高层级应用弹窗/浮层或获得焦点的系统窗口遮挡，同时忽略未聚焦的系统窗口（`TYPE_SYSTEM && !isFocused && !isActive`）；命中遮挡时拒绝派发并返回 `target_occluded`。

同一套机制下的 `double_tap` / `drag` / `pinch` 已实现，只是没有对应的 MCP 工具。

## iOS Simulator Helper 协议差异速览

> 权威实现与线协议模型见 `apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ProtocolModels.swift`、`apps/ios-helper/Runner/XCTestDriver.swift` 与 `mcp_server/src/device/ios-simulator.ts`；以下仅列相对 Android 协议的差异。

- **通道与动态端口**：由主机 `xcodebuild test-without-building` 启动 XCTest Runner 并在 `127.0.0.1` 绑定动态分配端口（通过 `TEST_RUNNER_TEA_HELPER_PORT` / `TEST_RUNNER_TEA_HELPER_TOKEN` 环境变量注入，不复用固定端口 `18888` 或广播刷新）；`/ping` 额外返回 `width_pt` / `height_pt` / `scale` 及可选 `rotation`（未知朝向时省略，不返回 `safe_area`）；除 `/ping` 外的全部路由经 FIFO `AsyncSerialGate` 串行化并包裹全路由 `XCTIssue` 作用域拦截。
- **复用的 12 条路由**：`GET /ping`、`GET /tree[?system=1]`、`GET /state`、`POST /find_elements`、`POST /click_element`、`POST /long_press_element`、`POST /click_screen`、`POST /swipe`、`POST /text`、`POST /key`、`POST /wait_transient`、`POST /landing`。
- **主机侧 `simctl` 接管项**：不暴露 Helper `/screenshot`、`/apps`、`/clipboard` 路由；截图、应用清单/启停/URL 跳转及剪贴板写入分别由 `IosSimulatorProvider` 经 `xcrun simctl io screenshot`、`listapps` / `launch` / `terminate` / `openurl` 与 `pbcopy` 完成。
- **前台应用、树与遮挡边界**：`/state` 返回真实系统探针查到的 `active_app: string | null`（查不到时诚实返回 `null`，绝不伪造 `com.apple.springboard`；`/tree` 查不到前台应用直接报错）；树头在朝向未知时省略 `rotation=` 输出 `[WxH]`，大树在末尾附 `... truncated (...)`；跨进程偏移采用 Maestro 三信号 KVC（`windowContextID` 切换 + `isRemote` + `visibleFrame`）；遮挡校验仅基于快照高 Z-layer 窗口做跨窗口拦截（不做 live `XCUIElement.isHittable` 二次反查）。
- **手势与键盘事件边界**：`POST /swipe` 零安全区估算与夹紧，按原样物理像素坐标换算 `pt`（含横屏反演）后以 `thenHoldForDuration: 0.0` 派发；`POST /key` 仅支持 `home`、`enter`、`backspace`（其他键直报 `unsupported_key`）；`POST /text` 与 `enter`/`backspace` 走 Maestro/WDA 一次性私有键盘事件合成，无 `target` 时不做焦点预检，带 `target` 时定位、跨窗口遮挡与 `isEnabled` 校验，未聚焦则点击并在短暂等待后重匹配确认目标仍在（不复用点击前旧匹配）再一次性派发。
