# TEA 现有工具多平台化审计与开源项目全套 iOS 自动化测试适配深度研究报告

> **重要声明（文档状态）**：本文档为前期现状审计与外部开源项目调研存档。**本文档中提到的所有架构结论、演进路径与设计方案均未经项目所有者同意**，仅作调研参考与后续评审讨论素材，不得视为已拍板的设计规范，也不得直接作为开发实施依据。
>
> **审计与研究基准日期**：2026-12-06  
> **仓库代码基线**：`87aac8c`（`main`）

---

## 第一部分：TEA 现有全部 MCP 工具及运行时能力多平台化全面审计（R1）

### 1.1 整体架构与平台中立度总览

TEA 对外采用「**5 个顶层 MCP 工具 + `tea_run_code` 内置 18 个异步 `tea.*` 方法与 3 类全局辅助能力**」的分层设计（`mcp_server/src/tools.ts:64-361`、`mcp_server/src/kernel.ts:157-176`、`docs/development/mcp.md:3-46`）。

经逐文件、逐符号核查，TEA **在顶层协议形态与接口分层上已具备多平台雏形，但尚未完成真正的多平台化**：
- **已实现/基本实现平台中立的层**：MCP JSON Schema（`tool-schema.ts`）、Session/REPL 隔离执行沙箱（`repl/manager.ts`、`repl/worker-source.ts`、`repl/transpile.ts`）、`portablePattern` 正则转译子集（`text.ts:27-111`）、纯视觉定位桥接（`vision.ts`、`jev/service.ts`）、App Map 引擎核心（`map/`，除 `appPrefix` 切分约定外）、`check_notes.py` 与 `test-results.md`（已声明 `android | ios`）。
- **明确阻断 iOS 接入的硬耦合层**：
  1. `PlatformSchema` 硬编码仅接受 `"android"`（`params.ts:5`）；
  2. `Session` / `SessionManager` 直接依赖具体类 `AndroidProvider`，未在 `device/types.ts` 中抽象 `DeviceProvider` 接口（`session.ts:3,34,63,309-311`）；
  3. `TeaKernel.getCapabilities()` 硬编码返回 `platform: "android"`（`kernel.ts:924`）；
  4. `SessionManager.start()` 无条件执行 Android 小米 MIUI 专属权限检查 `ensureAppListPermission`（`session.ts:352`、`device/android.ts:31,965-981`）；
  5. `tea.*` 若干核心契约仍隐含 Android `AccessibilityService` + `ADB` 模型（`matchContentDesc`、`inputText` 绑定 `ACTION_SET_TEXT`、`pressKey` 含 `back`/`recents`/`notifications`、`waitTransient` 绑定 `toast`、`uiTree`/`parseTree` 绑定 Android 属性与物理像素坐标）。

---

### 1.2 顶层 MCP 工具逐一审计（共 5 个，全量覆盖）

| # | MCP 工具名 | 源码与契约依据 | 平台中立性结论 | 具体平台耦合点 / 隐含 Android 假设（符号与行级依据） |
|---|---|---|---|---|
| 1 | `preflight` | `mcp_server/src/tools.ts:67-159`<br>`mcp_server/src/params.ts:5-6,165-180`<br>`mcp_server/src/session.ts:307-395`<br>`mcp_server/src/config.ts:11-68`<br>`docs/development/mcp.md:9` | **存在强平台耦合** | ① `PreflightParamsSchema.platform` 使用 `PlatformSchema = z.enum(["android"])`（`params.ts:5,166`），拒绝 `"ios"`。<br>② `SessionManager.providerFactory` 类型固定为 `() => AndroidProvider`，未按 `params.platform` 路由到多平台 Provider（`session.ts:34,63,309-311,339`）。<br>③ `SessionManager.start()` 强制调用 `provider.ensureAppListPermission(connection)`（`session.ts:352`），内含小米 MIUI `10022` 权限检测（`device/android.ts:31,965-981`）。<br>④ `AndroidProvider.prepare()` 硬绑定 `adb`、Helper APK 安装/版本比对、`settings put secure enabled_accessibility_services`、`adb forward tcp:18888` 与广播 `SET_TOKEN`（`device/android.ts:765-963`、`config.ts:11-68`）。<br>⑤ `Connection` 含 Android 专属字段 `sdkInt`（`device/types.ts:161`），`deviceEpochMs()` 依赖 `adb shell date +%s.%3N`（`device/android.ts:442-456`）。 |
| 2 | `landing` | `mcp_server/src/tools.ts:161-265`<br>`mcp_server/src/params.ts:25-26,182-192`<br>`mcp_server/src/session.ts:164-304,414-422`<br>`docs/development/mcp.md:10` | **局部存在平台耦合** | ① 工具入参（`reason`, `note`）与落盘路径（`runs/<id>/`）本身平台中立（`params.ts:182-192`、`run-dir.ts:57-265`）。<br>② 内部调用 `session.provider.perform(connection, "landing", ...)` 依赖 `AndroidProvider` 向 `127.0.0.1:18888/landing` 发 HTTP POST 清 token（`tools.ts:196-198`、`device/android.ts:81-82`）。<br>③ 结尾调用 `session.pollDeviceEvents()`，底层硬走 `adb logcat -b crash/events` 与 `dumpsys activity exit-info`（`tools.ts:200`、`session.ts:176-186`、`device/android.ts:458-662`）。 |
| 3 | `tea_get_api_reference` | `mcp_server/src/tools.ts:267-299`<br>`mcp_server/src/params.ts:194`<br>`mcp_server/src/guidance.ts:14-187`<br>`docs/development/mcp.md:11` | **契约文本存在平台耦合与 Android 假设** | ① 工具入口、入参（`{}`）及按 `hasJevService()` 动态裁剪逻辑中立（`tools.ts:267-299`、`guidance.ts:182-187`）。<br>② **契约文档存在隐含 Android 假设且未显式标注适用范围**（违反 `AGENTS.md`「MCP 工具契约」）：<br>  - `CORE_GUIDANCE` 声称 `inputText` “writes directly via accessibility (`value: ""` clears atomically) and fails explicitly (`set_text_rejected` / `not_editable`)”（`guidance.ts:17`），属于 Android `ACTION_SET_TEXT` 模型；<br>  - `parseTree` 描述直接列出 Android 属性 `.contentDesc`、`.inputType`、`.clickable`、`.longClickable`、`.checkable`、`.package`（`guidance.ts:25`）；<br>  - `tea.listApps`/`openApp`/`closeApp` 参数名为 `package`（`guidance.ts:47-53`）；<br>  - `tea.waitTransient` 限定返回 `kind: "toast" | "announcement"`（`guidance.ts:66`）；<br>  - `tea.pressKey` 列出 `"back"`、`"recents"`、`"notifications"`（`guidance.ts:98`），未标注仅限 Android；<br>  - `Selector` 仍暴露 `matchContentDesc` / `matchClass`（`guidance.ts:109`）。 |
| 4 | `tea_run_code` | `mcp_server/src/tools.ts:301-324`<br>`mcp_server/src/params.ts:196-216`<br>`mcp_server/src/repl/manager.ts:159-867`<br>`mcp_server/src/repl/worker-source.ts:8-363`<br>`mcp_server/src/kernel.ts:580-2509` | **执行框架中立，注入的运行时 API 存在多层平台耦合** | ① 外壳工具入参（`code`, `description`, `timeout_ms`）、TS 擦除编译（`repl/transpile.ts`）、`env: {}` 沙箱 Worker 与 IPC 图像内联管线**已完全平台中立**。<br>② 但其通过 `TeaKernel` 注入的 18 个 `tea.*` 方法、全局 `parseTree(...)`、`timeline` 事件归并及设备事件轮询存在明显 Android 耦合（见 §1.3 逐项审计）。<br>③ `buildRunResponse()` 中的 `<system-reminder>` 与 `KernelRunScope` 将异常归类为 `crashes` 与 **`anrs`**（`kernel.ts:92-93,142-154`、`repl/manager.ts:665`、`device/types.ts:120-156`），其中 `AnrReport` 为 Android ANR 模型。 |
| 5 | `tea_reset` | `mcp_server/src/tools.ts:326-360`<br>`mcp_server/src/params.ts:218`<br>`mcp_server/src/repl/manager.ts:238-253` | **已完全平台中立** | 仅负责中止当前运行脚本、SIGKILL 重启 `node:vm` REPL Worker、排空 `session.serialize` 队列并保留活跃会话，不涉及任何 OS 特定命令或属性（`tools.ts:337-359`、`repl/manager.ts:238-253`）。 |

> 附：`SERVER_INSTRUCTIONS`（`mcp_server/src/guidance.ts:7-12`）与 `tool-schema.ts`（`portableInputSchema`）及 `mcp.ts`（Server 注册与 `roots/list`）本身已做到严格平台中立。

---

### 1.3 `tea_run_code` 注入运行时 API 逐一审计（18 个 `tea.*` 方法 + 3 类全局能力）

#### A. 自省与离线地图（4 个方法）
| 方法 | 源码位置 | 平台中立性结论 | 具体耦合点与依据 |
|---|---|---|---|
| `tea.getCapabilities()` | `kernel.ts:921-940` | **存在硬编码平台耦合** | 第 `924` 行写死 `platform: "android" as const`，未从活跃 `Session.platform` 或已注册 Provider 列表动态读取（也未暴露当前连接/平台实际支持的能力清单，例如 iOS 不支持 `pressKey("back")` 或 `anr`）。 |
| `tea.map.overview(opts?)` | `kernel.ts:2348-2372`<br>`map/index.ts:20-74`<br>`map/cache.ts:144-149` | **基本中立（含轻微 pageId 约定假设）** | 仅 `map/cache.ts:144` 按 `currentPageId.split("/")[0]` 推断 `appId` 来自动匹配项目；若 iOS `currentPage` 采用 `<bundleId>/<Screen>` 格式或显式传 `project` 则可复用，否则自动匹配失效。 |
| `tea.map.inspect(opts)` | `kernel.ts:2374-2414`<br>`map/index.ts:76-114` | **基本中立** | 同上，依赖 `MapCache.loadProject()` 的 `currentPage` 前缀匹配约定；图结构、YAML 校验（`map/frontmatter.ts`）与检索全中立。 |
| `tea.map.route(opts)` | `kernel.ts:2416-2442`<br>`map/index.ts:116-150`<br>`map/graph.ts` | **基本中立** | 纯图 BFS 寻路，同上仅受 `MapCache.loadProject()` 影响；`app_id` 字段名本身已中立。 |

#### B. 应用生命周期与深链（4 个方法）
| 方法 | 源码位置 | 平台中立性结论 | 具体耦合点与依据 |
|---|---|---|---|
| `tea.listApps(opts?)` | `kernel.ts:942-975`<br>`device/android.ts:983-1003,1169-1186,2500-2528`<br>`reply.ts:20-36,100-117` | **存在接口命名与实现耦合** | ① 返回结构字段为 `{ name, package, entries? }`（`reply.ts:20-24`），`entries` 对应 Android 多 `LAUNCHER` Activity 入口组件（`device/android.ts:988-1001,2455-2473`），iOS 单 App 无多 Launcher Entry 概念。<br>② 实现层走 `adb shell pm list packages` + Helper `/apps`（`PackageManager`）。iOS 需改为 `pymobiledevice3 apps` / `devicectl` / `simctl listapps` 获取 `CFBundleIdentifier` 与 `CFBundleDisplayName`。 |
| `tea.openApp(pkg, opts?)` | `kernel.ts:977-1019`<br>`device/android.ts:668-675,1112-1159,2475-2498` | **存在参数语义与实现耦合** | ① 对象入参键名白名单写死 `["package", "entry"]`（`kernel.ts:989`），`entry` 按 Android `pkg/Activity` 拼接（`resolveExplicitEntryComponent`, `android.ts:2475-2498`）。iOS 无 Activity `entry`，启动仅用 Bundle ID（可选启动参数 `arguments`/`environment`）。<br>② 底层走 `am start -W -n` 与 `monkey -p`（`android.ts:1119-1153`）。 |
| `tea.closeApp(pkg)` | `kernel.ts:1021-1052`<br>`params.ts:229-231`<br>`device/android.ts:677-684,1161-1167` | **存在参数命名与实现耦合** | 对象入参写死 `package`（`CloseAppParamsSchema`, `params.ts:229-231`；`kernel.ts:1029`）；实现走 `adb shell am force-stop`（iOS 对应 `XCUIApplication.terminate()` / `devicectl device process terminate` / `simctl terminate`）。 |
| `tea.openUrl(url)` | `kernel.ts:1054-1085`<br>`params.ts:233-235`<br>`device/android.ts:686-713` | **接口中立，底层实现绑定 ADB** | 入参校验（非空带 scheme URI、禁止空白与控制字符）完全中立；底层硬走 `adb shell am start -W -a android.intent.action.VIEW -d ...`（iOS 需走 `simctl openurl`、WDA `/url` 或 `XCUIApplication("com.apple.mobilesafari")` / 系统 openUrl）。 |

#### C. 观察与瞬态等待（4 个方法）
| 方法 | 源码位置 | 平台中立性结论 | 具体耦合点与依据 |
|---|---|---|---|
| `tea.uiTree(opts?)` | `kernel.ts:1087-1144`<br>`device/android.ts:274-276,664-666`<br>`text.ts:121-132`<br>`tree-parser.ts:20-406`<br>`TreeDumper.kt:96-545` | **存在深层结构与语义耦合** | ① **树格式与属性 Android 化**：`TreeDumper.kt:466-494` 与 `tree-parser.ts:352-374` 硬定义 `package`、`content-desc` (`contentDesc`)、`id`、`hint`、`input-type` (`inputType` 整数)、`checkable`、`clickable`、`long-clickable`、`password`；iOS `XCUIElement` 不具备 `clickable`/`longClickable`/`inputType`/`contentDesc`，而是 `elementType` / `label` / `value` / `identifier` / `hittable` / `accessible`。<br>② **坐标单位假设**：`TreeDumper` 输出物理像素，`parseCompactTreeDimensions` 与 `ObservationState.recordGeometry(dims.width, dims.height)` 默认树尺寸与截图尺寸同属物理像素空间（`kernel.ts:1115-1118`）；iOS XCUITest `frame` 默认返回逻辑点（`pt`），与截图物理像素存在 `2x/3x` DPR 差异。<br>③ **`page` 标识耦合**：`page()` 在 Android 返回 `pkg/Activity`（`android.ts:1005-1021,2421-2451`）；iOS 无公共系统级当前 `ViewController` 类名查询接口，通常只能拿到前台 App 的 `bundleId`（通过 `SpringBoard` / WDA `/wda/activeAppInfo` / `devicectl`）。<br>④ **多窗口模型**：`includeSystemUi` 默认过滤基于 Android `TYPE_ACCESSIBILITY_OVERLAY` 与 `TYPE_SYSTEM && !isFocused && !isActive`（`mcp.md:64`）；iOS 需切换为 `com.apple.springboard` 与应用进程合并策略。 |
| `tea.findElements(selector)` | `kernel.ts:1146-1208`<br>`params.ts:28-150`<br>`AccessibilityActions.kt` | **选择器接口存在 Android 命名耦合；正则转译已中立** | ① `SELECTOR_KEYS` 中的 `matchContentDesc` 源自 Android `contentDescription`，`matchClass` 偏向 Android 类名（`params.ts:28-36`）；值得肯定的是 `wireCriteria()` 在协议层已映射为 `label` 与 `element_type`（`params.ts:143-144`），且 `portablePattern()`（`text.ts:27-111`）已完全平台中立。<br>② `anchorText` 解析在 Helper 侧依赖 `node.isScrollable` 作为容器上溯止点（`decisions.md:40`、`AccessibilityActions.kt:517`），iOS 需改按 `ScrollView`/`Table`/`CollectionView` 角色判定。 |
| `tea.screenshot()` | `kernel.ts:1210-1270`<br>`device/android.ts:278-403`<br>`observation.ts:12-20` | **接口与句柄中立，底层路线与尺寸假设耦合** | ① `ScreenshotHandle` 机制与 `run-dir.ts` 落盘完全中立。<br>② `AndroidProvider.shot()` 按 `Connection.sdkInt < 30` 路由到 `adb exec-out screencap -p`（`device/android.ts:279-281`），为 Android 专属逻辑。<br>③ `session.observation.recordGeometry(width, height)` 将截图像素宽高作为全会话坐标防篡改基准（`kernel.ts:1226`），隐含 `screenshot` 与 `click`/`swipe`/`uiTree` 处于同一坐标尺度。 |
| `tea.waitTransient(opts)` | `kernel.ts:2240-2346`<br>`device/android.ts:425-431,2559-2599`<br>`HelperAccessibilityService.kt:74-123` | **存在事件模型耦合** | 返回联合类型硬编码 `kind: "toast" | "announcement"`（`guidance.ts:66`、`device/types.ts:18`、`kernel.ts:2329`）。Android 依赖 `AccessibilityEvent.TYPE_NOTIFICATION_STATE_CHANGED`（非 Notification 即 Toast）、`TYPE_ANNOUNCEMENT` 与 `liveRegion`；iOS **没有系统级 Toast API**（应用内 Toast 属于常规 UI 节点），仅有系统 Notification Banner 与 VoiceOver Announcement。 |

#### D. 交互动作（5 个方法）
| 方法 | 源码位置 | 平台中立性结论 | 具体耦合点与依据 |
|---|---|---|---|
| `tea.click(target, coordOpts?)` | `kernel.ts:1272-1560`<br>`vision.ts:53-103`<br>`AccessibilityActions.kt:265-432` | **选择器与坐标尺度存在隐含假设** | ① 选择器分支复用 `SELECTOR_KEYS`（`matchContentDesc`/`matchClass`）与 `includeSystemUi`。<br>② 坐标/视觉分支默认将 `FastFindResult`（`vision.ts:150-151` 明确为 **device px**）与 `[x, y]` 透传为 `expected_width` / `expected_height` 校验（`kernel.ts:1500-1551`）；iOS XCUITest/WDA 底层点击使用**逻辑点（points）**，跨平台对接时必须在 Provider 层完成 `px -> pt` 换算并保持几何守卫一致。<br>③ Android 树点击前置 `ClickOcclusionGuard`（检查 IME 与 `window.layer`）；iOS `XCUIElement.isHittable` 语义相近但实现机制完全不同。 |
| `tea.inputText(opts)` | `kernel.ts:1562-1627`<br>`guidance.ts:17,79`<br>`failure.ts:52-59`<br>`HelperCommandExecutor.kt:211-269` | **存在深度行为契约耦合** | ① 契约强制“仅走无障碍直接写值（`ACTION_SET_TEXT`）、`value: ""` 原子清空、被拒报 `set_text_rejected` / `not_editable`、禁止退回按键或剪贴板”（`guidance.ts:17`、`mcp.md:76`）。<br>② **iOS 无对应无障碍直接设值 API**：XCUITest `XCUIElement.typeText` 本质是虚拟键盘按键流（非原子赋值、不支持不靠退格的直接清空、CJK/非 ASCII 在未切输入法时易丢字或失败）。若支持 iOS，需重新审视“纯无障碍写值 vs `typeText` 按键流”的原语边界。 |
| `tea.paste(textOrOpts)` | `kernel.ts:1629-1660`<br>`params.ts:220-222`<br>`device/android.ts:715-730`<br>`HelperAccessibilityService.kt:249-266` | **接口中立，底层可行性在 iOS 16+ 受严苛限制** | ① 接口 `tea.paste(text)` 本身中立。<br>② Android 走 Helper 写 `ClipboardManager` + `adb shell input keyevent 279`（`KEYCODE_PASTE`）。<br>③ iOS 真机：iOS 15+ 禁止后台读取/部分写入 `UIPasteboard`；iOS 16+ 读取剪贴板会触发系统阻断弹窗 **“Paste from other apps”**；且 iOS 无 `KEYCODE_PASTE` shell 命令（需靠遥控/XCTest 菜单或 `pymobiledevice3` RemoteXPC `PasteboardMonitor` + 菜单点击/快捷键）。 |
| `tea.swipe(opts)` | `kernel.ts:1681-2122`<br>`params.ts:12-13` | **API 高度平台中立（仅像素单位与默认轨线需注意）** | 方向滑（`direction`, `within`, `distance`, `durationMs`）与起止点拖拽（`from`, `to`, `unit`, `durationMs`）抽象极其干净中立；需注意两处隐含 Android 细节：① `unit: "px"` 与 `within` 像素矩形在 iOS 需按 DPR 对齐坐标；② 全屏垂直滑默认 `x = 60%`（避开 Android 侧滑返回与字母索引，`kernel.ts:2052`），iOS 上 `distance: 90` 从极底边缘起滑可能误触底部 Home Bar 触发切桌面/多任务，应在 iOS Provider 层保护安全区边距（safe area inset）。 |
| `tea.pressKey(key, opts?)` | `kernel.ts:2124-2171`<br>`params.ts:15-23,224-227`<br>`device/android.ts:732-756` | **存在明显平台耦合（违反平台中立契约）** | ① `PressKeySchema` 枚举为 `["home", "enter", "backspace", "back", "recents", "notifications"]`（`params.ts:15-22`）。其中 `back`、`recents`、`notifications` 属于 Android 专属系统键（iOS 无系统 Back 键、无 Recents 按键、无 Notifications 按键，仅可通过手势或 SpringBoard 交互模拟）。<br>② 文档（`guidance.ts:98`、`mcp.md:81`）未如 `AGENTS.md` 要求“显式标注仅在 Android 生效”。<br>③ `enter`/`backspace` 在 Android 绕过 Helper 走 `adb shell input keyevent 66/67`（`android.ts:734-750`），iOS 需走 XCTest `\n` / `\u{8}` 或 HID 按键。 |

#### E. 视觉定位与全局辅助（1 个 `tea.*` 方法 + 3 个全局）
| 能力 | 源码位置 | 平台中立性结论 | 具体耦合点与依据 |
|---|---|---|---|
| `tea.fastFindByImage(...)` | `kernel.ts:2203-2238`<br>`vision.ts:119-279`<br>`jev/service.ts` | **已完全平台中立** | 纯基于截图字节与像素尺寸调用 VLM 定位，返回设备像素坐标。仅需在对接 iOS 点击时明确像素坐标到点坐标的转换责任归属。 |
| `parseTree(input)` | `tree-parser.ts:62-406`<br>`worker-source.ts:250-255` | **受 Android 紧凑树 schema 耦合** | 硬编码解析 `package`、`content-desc` (`contentDesc`)、`id`、`hint`、`input-type`、`checkable`、`clickable`、`long-clickable`、`password` 与 `[WxH rotation=R]`（`tree-parser.ts:20-46,291-374`）；若接入 iOS 树，要么由 iOS 树序列化器把 iOS 属性映射到统一的平台中立节点字段，要么扩充 `ParsedUiNode`（如 `role`/`type`/`label`/`value`/`hittable`）。 |
| `inspect(...)` / `console.*` | `worker-source.ts:141-205` | **已完全平台中立** | 纯数据结构格式化与 `ScreenshotHandle` 图像采集。 |
| `setTimeout` / `clearTimeout` | `worker-source.ts:207-236` | **已完全平台中立** | 纯 JS 定时器沙箱封装。 |

#### F. 基础设施与诊断事件层耦合补充
- **设备事件与诊断模型**（`device/types.ts:62-156`、`timeline.ts:1-25,85-187`、`device/android.ts:458-662,1204-1915`）：
  - `pollCrashes` / `pollSystemEvents` 深度依赖 `adb logcat -b crash`（Java `AndroidRuntime` + native tombstone）与 `logcat -b events`（16 个 Android `wm_*`/`am_*` tag）及 `dumpsys activity exit-info`。
  - `EventKind` 包含 Android 专属的 `"anr"`、`"toast"`、`"heads_up_shown"`；`timeline.ts` 的 `shortenActivityName` / `canonicalizeActivity` / `windowMatchesKnownPage` 按 `<pkg>/<act>` 规则格式化与消重（如 `.MainActivity`）。
  - iOS 对应的崩溃是 `/var/mobile/Library/Logs/CrashReports/*.ips`（JSON 格式），日志是 `os_trace_relay`/`syslog_relay`，ANR 等价物为 SpringBoard Watchdog `0x8badf00d` 强杀或 `MXHangDiagnostic`。
- **错误目录**（`failure.ts:1-120`）：整体较为中立，仅 `not_editable` / `set_text_rejected` / `screenshot_unsupported` 带有 Android 无障碍实现色彩。

---

## 第二部分：高星活跃开源项目全套 iOS 自动化测试适配深度研究（R2）

### 2.1 对标项目全景清单（经联网核实 GitHub 仓库、Stars 与最近活跃度）

本次筛选严格排除冷门及停更项目，覆盖 **AI/Agent 与 MCP 移动自动化项目** 与 **底层 iOS 自动化框架/设备通信栈** 两大类共 9 个高星活跃项目（外加 2 个需警惕的常见停更/受限项目核实）：

#### A. AI/Agent 移动自动化及 MCP 项目（4 个一线活跃项目）
| 项目 | GitHub 仓库 | GitHub Stars（核实） | 最新版本 / 活跃时间 | 定位与 iOS 底层路线 |
|---|---|---|---|---|
| **mobile-next / mobile-mcp** (+ `mobilecli`) | `https://github.com/mobile-next/mobile-mcp`<br>`https://github.com/mobile-next/mobilecli` | **~11.1k** | `v1.0.20` (2026-11-24)<br>`mobilecli v1.0.24` (2026 年底) | 主流跨平台移动 MCP 服务器；从早期 WDA+simctl 演进为 **`mobilecli` + 自研轻量 Swift XCTest Runner (`devicekit-ios`)** + Web Inspector。 |
| **Midscene (`@midscene/ios`)** | `https://github.com/web-infra-dev/midscene` | **~15.9k+** | `v1.19.0` (2026-12) | 字节 Web Infra 开源多模态视觉 GUI Agent；**纯视觉驱动 iOS**，底层直连 **WDA ≥ 7.0.0**；**注：`v1.10+` 起已主动弃用并移除 MCP 包**，转向 Skills + CLI + `@midscene/connect`。 |
| **Maestro** (+ Maestro MCP) | `https://github.com/mobile-dev-inc/Maestro` | **~16.6k** | `cli-2.10.0` (2026-08-31) / `v2.13.0` (2026-11-27) | 高星声明式 E2E 测试框架 + 内置 `maestro mcp`（47+ 工具）；**自研 Swift XCTest Runner (`maestro-driver-iosUITests`, FlyingFox:22087)**，**但本地仅支持 iOS 模拟器，不支持真机**。 |
| **Mobilerun** (原 Droidrun) | `https://github.com/droidrun/mobilerun`<br>`https://github.com/droidrun/mobilerun-ios-releases`<br>`https://github.com/droidrun/WebDriverAgent` | **~10.2k+** | `v0.7.4` (2026-10) | LLM 无关移动 Agent 框架（含 MCP 集成）；真机采用 **`mobilerun-ios` 桥接 CLI（自动化 Xcode/ASC 签名）+ 定制优化版 WDA fork**，通过 `state_full` 统一双端状态契约。 |

> **典型高星项目排除核实**：
> - `zai-org/Open-AutoGLM`（~23.5k+ stars）：内置驱动为 Android `ADB` 与 HarmonyOS `HDC`，无内置原生 iOS 驱动，官方指南将 iOS 委托给外部 WDA / Midscene。
> - `bytedance/UI-TARS-desktop`（~27k+ stars）：内置 Operator 为 Desktop（NutJS）、Browser 与 Android（`operator-adb`），未内置 iOS/WDA Operator。
> - `appium/appium-mcp`（~520 stars）：Star 数偏低，不作为主力对标。

#### B. 底层 iOS 自动化框架、驱动与设备通信栈（5 个一线活跃项目 + 2 个受限/停更澄清）
| 项目 | GitHub 仓库 | GitHub Stars（核实） | 最新版本 / 活跃时间 | 核心定位与维护现状 |
|---|---|---|---|---|
| **Appium WebDriverAgent (WDA)** | `https://github.com/appium/WebDriverAgent` | **~2.0k+** | `17.2.1` (2026-12-02) | **活跃维护**。iOS 真机与模拟器最成熟的一站式 XCTest HTTP/W3C WebDriver 服务端（port `8100`）。 |
| **Appium XCUITest Driver** | `https://github.com/appium/appium-xcuitest-driver` | **~906** | `v13.8.5` (2026-11-30) | **活跃维护**。完整封装 WDA + `appium-ios-remotexpc`（iOS 17/18+ RemoteXPC）+ `appium-remote-debugger` 的全能宿主驱动。 |
| **pymobiledevice3** | `https://github.com/doronz88/pymobiledevice3` | **~3.2k+** | `v11.69.1` (2026-12-03) | **活跃维护（iOS 17/18+ 核心基础设施）**。纯 Python 跨平台实现苹果协议栈：usbmuxd、CoreDevice/RSD/RemoteXPC（iOS 17.4+ 免 root 用户态隧道）、Personalized DDI/Cryptex1、IndigoHID/universal-hid、AccessibilityAudit、WebInspector、`.ips` 崩溃/syslog、RemoteXPC Pasteboard。 |
| **go-ios** | `https://github.com/danielpaulus/go-ios` | **~2.4k+** | `v1.3.2` (2026-08) | **活跃维护**。纯 Go 跨平台 iOS 协议 CLI/库；支持 iOS 17+ 用户态隧道、WDA 启停（`ios ui run wda`）、`ios ax audit` 与 WebInspector CDP 桥。 |
| **AXe** | `https://github.com/cameroncooke/AXe` | **~2.4k** | `v2.0.0–v2.0.4` (2026-11) | **活跃维护**。Swift CLI + `IDBKit`；模拟器免 XCTest 直调 `AccessibilityPlatformTranslation` / `dtuhidd` 实现亚秒级 `describe-ui` 与 HID 注入；v2.0 新增物理设备支持与镜像流。 |
| ⚠️ **Meta / Facebook IDB** | `https://github.com/meta/idb`（原 `facebook/idb`） | ~5.4k+ | `v1.7.8` (2026-11，未归档) | **⚠️ 偏重模拟器，真机 UI 自动化严重受限/不可用**：真机 `idb ui tap`/`swipe` 因依赖 `FBSimulatorLifecycleCommands` 直接失败，`FBDeviceControl` 退化为逐次包裹 `xcrun devicectl`，`idb ui describe-all` 在 iOS 17/18 真机频发故障。**不可作为真机主力方案。** |
| ⛔ **Alibaba tidevice** | `https://github.com/alibaba/tidevice` | ~2.6k+ | `v0.12.11` (2025-11 仅依赖小修) | **⛔ 实质停更，不支持 iOS 17+**：README 明确声明 **“项目暂停维护 / Stop Maintained”**，因未适配 iOS 17+ CoreDevice/RemoteXPC 架构彻底失效，原作者推荐使用 `pymobiledevice3` / `go-ios` / `tidevice3`。 |

---

### 2.2 核心机制深度剖析

#### 1. 是否需要 Helper App？—— iOS 与 Android 根本隔离机制及部署/签名/通信全链路

**为什么 Android 可以用独立无头 Helper APK，而 iOS 真机几乎必须使用 XCTest Runner（或高权限协议栈）？**
- **Android 机制**（TEA 现行方案）：公开提供 `android.accessibilityservice.AccessibilityService`（`BIND_ACCESSIBILITY_SERVICE`），只需一次安装 + `adb shell settings put secure enabled_accessibility_services` 即可常驻后台跨进程读树（`service.windows`）和注入手势（`dispatchGesture`），辅以 `adb`（`uid=2000`）完成应用管理、剪贴板按键与 `logcat` 抓取。
- **iOS 沙盒与 Entitlement 铁壁**：iOS **不存在公开的跨进程无障碍服务 API**。普通第三方 App 严格运行在独立沙盒内，既不能读取其他 App 的视图树，也不能跨进程注入触摸/按键事件。只有苹果特权后台服务（`testmanagerd`、`axAuditDaemon`、`CoreDevice`）和持有私有 Entitlements 的系统组件才能访问跨进程无障碍接口（`com.apple.iphone.axserver` / `XCAXClient_iOS`）和事件合成接口（`_XCT_synthesizeEvent:completion:`）。

**行业实际演进出的三条 iOS 端侧路线**：
1. **基于 `XCTest` UI Testing Runner 的 Helper App（主流全能路线）**：
   - **代表项目**：`appium/WebDriverAgent`（`WebDriverAgentRunner/UITestingUITests.m` + `FBWebServer.m`）、`mobile-next/mobilecli`（`agents/ios/devicekit/` → `com.mobilenext.devicekit-iosUITests.xctrunner`）、`mobile-dev-inc/Maestro`（`maestro-ios-xctest-runner/.../XCTestHTTPServer.swift` → FlyingFox HTTP `:22087`）、`droidrun/mobilerun`（`droidrun/WebDriverAgent` fork）、`web-infra-dev/midscene`（直连 WDA `>=7.0`）。
   - **原理**：将测试代理编译为 `.xctrunner`（UI Testing Bundle），宿主机通过 `xcodebuild test-without-building` 或协议拉起测试进程；Runner 内部启动一个**永不退出的测试用例**（如 WDA 的 `-testRunner`），并在其中驻留 HTTP / JSON-RPC 服务器（WDA 默认 `8100`，Maestro `22087`）。Runner 借助 `[XCTRunnerDaemonSession sharedSession]` 与系统 `testmanagerd` 通信，实现跨 App 获取 `XCUIElementSnapshot`（包括 `SpringBoard`）并合成 `XCSynthesizedEventRecord` 手势。
2. **协议栈免 Runner 路线（`pymobiledevice3` / `go-ios`）**：
   - **原理**：利用苹果开发者镜像（DDI）及 iOS 17+ CoreDevice/RemoteXPC 暴露的 DTX / HID 服务，**无需编译签名 XCTest Runner 即可注入手势和读取部分信息**：
     - `pymobiledevice3` 的 `IndigoHIDService` 与 `universal-hid-service` 可直接向真机注入单指/多指触摸、虚拟键盘与硬件按键（`home`/`lock`/`volume`/`siri`）；
     - `AccessibilityAudit`（`pymobiledevice3/services/accessibilityaudit.py`，走 `com.apple.accessibility.axAuditDaemon.remoteserver`）与 `go-ios` (`ios ax audit`) 可免 Runner 遍历无障碍元素。
   - **致命短板**：`AccessibilityAudit.iter_elements()` 通过**逐个移动屏幕上的无障碍检查器焦点**来扫描控件，速度慢、会干扰界面焦点状态、锁屏超时，远不如 XCTest `XCUIElementSnapshot` 快速无侵入。因此 **`go-ios` 仍保留了 `ios ui run wda` 来拉起 WDA 承担全套 UI 自动化**。
3. **模拟器私有框架直连路线（`AXe`）**：
   - `cameroncooke/AXe` 在 iOS 模拟器上直接调用宿主机 macOS 的苹果私有框架（`CoreSimulator`、`SimulatorKit`、`AccessibilityPlatformTranslation`、`dtuhidd`）实现免 XCTest 的亚秒级抓树与 HID 注入；但真机仍受限于配对、`devicectl` 与系统权限。

**真机部署、签名与 iOS 17/18+ 通信链路（关键痛点）**：
- **前置环境门槛**：真机必须开启 **Developer Mode**（iOS 16+，*隐私与安全性 → 开发者模式*，需重启 + 电脑配对 Trust），开启 **Enable UI Automation**（开发者设置），且需 **macOS + Xcode** 挂载 Personalized DDI / 编译或重签 Runner。
- **签名与 7 天过期问题**：
  - 预编译产物包含宿主空壳 App、`*-Runner.app` 与 `.xctestrun`。真机安装必须匹配有效开发者证书与 Provisioning Profile（不能使用默认 `com.facebook.*`，需改为唯一 `updatedWDABundleId` 或配置 wildcard profile —— 如 `mobilecli 1.0.18` 专门修复了 wildcard profile 支持）。
  - 使用**免费个人 Apple ID** 签名时，证书与 Profile **每 7 天过期**，且首次安装需用户在手机端手动进入 *设置 → 通用 → VPN与设备管理* 点击信任。付费 Apple Developer 账号（$99/年）或自动化 Xcode/ASC 签名流水线（如 `mobilerun-ios`）可缓解为 1 年期。
- **iOS 17+ 通信协议剧变（`usbmuxd` → `CoreDevice / RSD / RemoteXPC`）**：
  - **iOS ≤ 16**：`usbmuxd` + `lockdownd` 直接建立端口转发（`iproxy 8100 8100`）与挂载静态 `DeveloperDiskImage.dmg`。
  - **iOS 17+**：苹果将开发者调试通道迁移至 **RSD（RemoteServiceDiscovery）** 发现 + 加密 IPv6 TLS/QUIC 隧道 + **RemoteXPC**（`CoreDeviceProxy`），并废弃静态 DMG，改用 **Personalized DDI**（iOS 17–26.x）乃至 **Cryptex1 DDI**（`cryptexd`, iOS 26.4+/27+）。
  - **现代解决方案**：`pymobiledevice3`（`PreferredRsdTunnel` / `UserspaceRsdTunnel` 在 iOS 17.4+ 实现**免 root 进程内用户态隧道**；17.0–17.3 需 `NativeRemotedTunnel` 或 `sudo remote tunneld`）、`appium-ios-remotexpc`（Appium `xcuitest-driver v13.8+` 内置）、`go-ios`（`ios tunnel start --userspace`）。

---

#### 2. Android 与 iOS 无障碍能力及 UI 树结构具体差异

基于苹果官方 `XCUIElementAttributes`/`XCUIElement` 文档、`WebDriverAgent`（`FBElement.h`, `XCUIElement+FBWebDriverAttributes.h`, `XCUIElement+FBIsVisible.h`）、`Maestro`（`ViewHierarchyHandler.swift`）及 `mobilecli` 实测源码：

| 对比维度 | Android（`AccessibilityNodeInfo` / TEA Helper） | iOS（`XCUIElementSnapshot` / `AXUIElement`） | 对 TEA 契约与树模型的影响 |
|---|---|---|---|
| **节点类型 (`tag`)** | 具体控件类名，如 `android.widget.Button`、`androidx.recyclerview.widget.RecyclerView` | 语义角色枚举 `elementType`（`XCUIElementTypeButton`、`StaticText`、`TextField`、`Cell`、`Other` 等），**不暴露 `UILabel`/`VStack` 等源码类名** | TEA `matchClass` 必须兼容/映射语义角色；React Native `Pressable` 在 iOS 常退化为 `XCUIElementTypeOther`（`mobilecli#289` 需 `--format raw` 才可见）。 |
| **唯一标识 (`id`)** | `viewIdResourceName`（XML `android:id` 自动生成，如 `com.app:id/btn_ok`） | `accessibilityIdentifier`（`identifier`），**不会自动从代码生成**，仅在 App 显式设置时存在 | iOS 树中 `id` 稀疏得多，定位更依赖 `label`/`text`、`elementType`、`anchorText` 及视觉兜底。 |
| **文本与语义 (`text` / `contentDesc`)** | `text`（可见文本）、`contentDescription`（无障碍描述）、`hintText` | `label`（语音/按钮文本）、`title`、`value`（输入框当前文本 / 开关 `"1"`/`"0"` / 滑块百分比）、`placeholderValue`（占位提示） | iOS 没有 `content-desc` 概念；且输入框实际文字在 `value` 而非 `label`，静态文本在 `label`，TEA 的 `matchText` vs `matchContentDesc` 在 iOS 会产生严重语义歧义。 |
| **可点击 / 可滚动标记** | 显式提供 `clickable`、`longClickable`、`scrollable`、`checkable`、`focusable` | **无 `clickable`、`longClickable`、`scrollable` 布尔属性**；仅提供 `isEnabled`、`isSelected`、`hasFocus`、`isHittable`、`isAccessibilityElement` | TEA 的 `parseTree` 标志与 `AnchorContainerResolver`（依赖 `isScrollable` 停止上溯）无法直接照搬到 iOS，iOS 需靠 `elementType`（如 `Button`/`Link`/`ScrollView`/`Table`/`CollectionView`）+ `hittable` 判定。 |
| **容器吞并子节点** | `importantForAccessibility="noHideDescendants"` 可屏蔽子树，但常规布局不吞并子文本 | UIKit `container.isAccessibilityElement = true` 或 SwiftUI `.accessibilityElement(children: .ignore)` 会**对 XCTest 完全隐藏全部子控件** | 常见列表卡片若整体设为可访问元素，子按钮在树里完全消失，必须依赖视觉定位或坐标偏移。 |
| **坐标体系与单位** | 全程**物理像素 (`px`)**；`boundsInScreen` 与 `takeScreenshot` 尺寸 1:1 一致 | **混合双坐标系**：`XCUIElement.frame` / WDA / Maestro 点击用**逻辑点 (`pt`)**；截图为**物理像素 (`px = pt * scale`)**（`scale = 2` 或 `3`） | TEA `ObservationState.geometry` 和 `tea.click(fastFindByImage(...))` 的像素直通模型若不做 DPR 换算，在 Retina iOS 设备上会点偏 2~3 倍！ |
| **跨进程与窗口概念** | `service.windows` 直接返回多窗口 `layer`、`type`（app/ime/system）与全屏坐标 | 默认只抓取单个 `XCUIApplication`；系统权限框/通知属 `com.apple.springboard` 独立进程；**系统 Share Sheet/Picker 远程子树返回窗口局部坐标而非屏幕坐标** | 必须像 Maestro `ViewHierarchyHandler.swift` 的 `crossProcessWindowOffset` 那样修正远程子树坐标偏移，并显式合并 `SpringBoard` 窗口。 |
| **当前页面标识 (`page`)** | `dumpsys window` 可拿到精确 `pkg/Activity` | **系统级不可获取第三方 App 的 `UIViewController` 名称**，仅能获取前台 App `Bundle ID` | TEA 的 `currentPage` / `page_changed` 事件与 `App Map` 自动页面识别在 iOS 无法像 Android 那样依赖类名，只能是 `bundleId` 或基于特征锚点推断。 |

---

#### 3. UI 树捕获、解析与剪枝机制对比

| 项目 | 抓树机制 | 性能/卡死风险与应对 | 剪枝、过滤与输出设计 |
|---|---|---|---|
| **Appium WDA / XCUITest** | `XCUIElement+FBUtilities.m` 调用 `XCAXClient_iOS` 的 `fb_snapshotWithAttributes` 生成带 `uid` 的 XML (`FBXPath.m`) | **XCTest 原生快照无超时限制**，动画循环或大 SwiftUI/`UICollectionView` 树会导致 `testmanagerd` 永久卡死。<br>**缓解**：`snapshotMaxDepth`（默认 50，硬上限 62）、`snapshotMaxChildren`、`accessibilityDeadline`、`pageSourceExcludedAttributes`（跳过昂贵的 `visible`/`accessible` 计算）。 | 保留完整 XML 层级供 XPath/Predicate 查询；通过 `FBElementCache` 缓存节点 `uid`，但跨页面易过期。 |
| **Maestro (`maestro-driver-iosUITests` + `IOSDriver.kt`)** | `ViewHierarchyHandler.swift` 调用 `xcuiElement.snapshot().dictionaryRepresentation` 并合并 `com.apple.springboard` | SwiftUI `fullScreenCover` + Sheet 叠加时，`snapshot().dictionaryRepresentation` 会被 XCTest **静默剪枝成单分支**导致丢失外层元素。 | `excludeKeyboardElements` 按 `keyboard.frame` 过滤键盘遮挡节点；`crossProcessWindowOffset` 修复远程窗体坐标；**Maestro MCP (`inspect_screen`) 压成紧凑 JSON** 去掉空布局壳。 |
| **mobile-mcp / mobilecli (`devicekit-ios`)** | `devicekit-ios` XCUITest Runner 直接 dump 节点 | 遇 React Native `XCUIElementTypeOther` 即使有 `testID` 也会被默认策略滤掉（`mobilecli#289`）。 | 默认 `format="text"` 分配临时短引用 `@e1, @e2...` 并剪枝屏外/纯容器节点；提供 `format="json"` 与**不过滤的 `format="raw"`**；可排除软键盘元素。 |
| **Midscene (`@midscene/ios`)** | **跳过抓树**（`getElementsNodeTree()` 直接返回空树 `packages/ios/src/device.ts`） | 彻底免疫 XCTest 快照超时与 RN/SwiftUI/WebView 树缺失问题，但依赖 VLM 推理延迟与精度。 | 配合 MJPEG 流（port `9100`）或 WDA 截图 + `devicePixelRatio` 归一化像素坐标。 |
| **Mobilerun (`mobilerun-ios`)** | 定制 fork `droidrun/WebDriverAgent` + Python `UIStateProvider` (`state_full`) | 优化版 WDA 降低树序列化延迟并防止循环引用与屏外节点膨胀。 | 压缩可见元素树并支持融合截图做 Set-of-Marks / `--vision` 兜底，通过 `coordinate_contract_active` 校验屏幕尺寸与缩放。 |
| **pymobiledevice3 / AXe** | `pymobiledevice3`: DTX `AccessibilityAudit`；`AXe`: `AccessibilityPlatformTranslation`（模拟器极速，支持 `--agent`） | `pymobiledevice3` `iter_elements()` 会移动屏幕焦点且慢；`AXe` 模拟器亚秒级，真机仍受限于协议/配对状态。 | `AXe --agent` 输出精简引用树。 |

---

#### 4. 全套关键能力实现对齐分析

1. **文本输入与剪贴板（Input & Clipboard）**：
   - **输入**：XCUITest（WDA `typeText:` / `_XCT_sendString`、Maestro `InputTextRouteHandler.swift`）本质是通过虚拟键盘键入，**非原子赋值**。长文本与中文/非 ASCII 字符若未匹配输入法键盘极易丢字或极慢（WDA `maxTypingFrequency`、Appium `setValue` 仅部分控件可用）。`Maestro` 会硬等键盘弹出（`waitUntilKeyboardIsPresented`），遇自定义数字键盘会超时；`Midscene` 提供 `legacy`/`sequential`/`bulk`（`/wda/keys`）三策略并在 `IOSDevice` 中维护 `focusRestorePoint`。`AXe`/`pymobiledevice3` 支持虚拟 HID 键盘输入，但真机非美式布局需指定 `--layout`。
   - **剪贴板（iOS 15/16+ 强限制）**：iOS 15+ 禁止后台读剪贴板，Appium `mobile: setPasteboard/getPasteboard` **仅限模拟器**（真机需将 WDA 切到前台才能操作 `UIPasteboard`）。iOS 16+ 触发 **“允许从其他 App 粘贴”** 系统拦截弹窗。`pymobiledevice3`（`remote/core_device/pasteboard_service.py`）通过 RemoteXPC `PasteboardMonitor` 实现了 iOS 17+ 真机双向剪贴板通道。
2. **手势（Gestures）**：
   - XCTest 路线统一使用 `XCPointerEventPath` + `XCSynthesizedEventRecord`（`_XCT_synthesizeEvent:completion:`），支持点击、长按、双击、滑动、拖拽及多指 W3C Actions，无需开启屏幕镜像流。
   - 无 Runner 路线：`pymobiledevice3` `IndigoHIDService`（1–2 指，免镜像流）与 `universal-hid-service`（最多 5 指，自动维护媒体流）直接注入 HID 触摸。
3. **键盘与物理按键（Keyboard & Hardware Keys）**：
   - **键盘状态与收起**：通过 `app.keyboards.firstMatch.exists` 检测可见性（与 TEA Android 检测 `TYPE_INPUT_METHOD` 窗口一致）。但 **iOS 没有系统级 `hideSoftKeyboard()` 或 `Back` 键**：收起键盘只能点击键盘上的 `Return`/`Done`/`完成`/`隐藏` 按钮、点击空白区或向下拖动交互式滚动视图（参见 Midscene `IOSDevice.hideKeyboard(keyNames)` + `autoDismissKeyboard` 机制，以及 Maestro 基于手势的 `hideKeyboard`）。
   - **物理按键**：`XCUIDevice.shared.press(.home/.volumeUp/.volumeDown)` 公开 API 不包含锁屏/电源键；WDA 通过私有调用提供 `lock`/`unlock`/`isLocked`；`pymobiledevice3 core-device hid button` 支持 `home`/`lock`/`volume-up`/`volume-down`/`mute`/`siri`。
4. **WebView（`WKWebView` 与混合页面）**：
   - **无障碍路线**：`WKWebView` 会自动把可见 DOM 渲染成 `XCUIElementTypeWebView` 下的 `StaticText`/`Link`/`TextField`（Appium、Maestro、TEA 树路线均可直接识别），但缺少屏外节点、属性（`href`/CSS）与 JS 执行能力。
   - **Web Inspector / CDP 路线（iOS 16.4+ 重大限制）**：`mobilecli webview`、`appium-remote-debugger`、`pymobiledevice3 webinspector`、`go-ios cdp` 均走 Apple WebKit Remote Inspector。但 **自 iOS 16.4 起，所有 `WKWebView` 默认 `isInspectable = false`（即使 Debug 包也默认关闭）**，若被测 App 未显式设置 `webView.isInspectable = true`，外部工具**完全无法发现任何 WebView 上下文**，只能依赖 `WKWebView` 无障碍树或纯视觉定位（`Midscene`/`Mobilerun --vision`/TEA `fastFindByImage`）。
5. **系统弹窗与权限框（System Alerts / SpringBoard）**：
   - 权限授权框（通知/定位/相册/相机）、iOS 16+ 粘贴横幅、信任提示均由独立系统进程 **`com.apple.springboard`** 渲染，不在被测 App 的 `XCUIApplication` 子树中。
   - **处理方案**：
     - WDA `FBAlert.m`（`/alert/accept`、`/alert/dismiss`、`respectSystemAlerts`）或切换 `defaultActiveApplication = "com.apple.springboard"`；
     - Maestro `SystemPermissionHelper.swift` 自动探测 SpringBoard 弹窗按钮，或模拟器启动前用 `simctl privacy` / `applesimutils` 预授权；
     - 原生 `XCTest` 的 `addUIInterruptionMonitor` 仅在下一次交互时被动触发，对启动异步弹窗不可靠，实战均改为显式查询 `XCUIApplication(bundleIdentifier: "com.apple.springboard")`。
6. **应用生命周期与系统诊断（Lifecycle & Diagnostics）**：
   - **启停与深链**：`XCUIApplication(bundleId).launch()/activate()/terminate()`、WDA `/url`、`xcrun simctl openurl` / `install` / `launch`、`xcrun devicectl device process launch|terminate`、`pymobiledevice3 apps` / `dvt launch|kill`。
   - **崩溃报告（对齐 Android `logcat -b crash` / tombstone）**：iOS 将崩溃记录为 **`.ips` JSON 文件**（iOS 15+）存放在 `/var/mobile/Library/Logs/CrashReports`，可通过 `com.apple.crashreportcopymobile` AFC 服务拉取解析（如 `pymobiledevice3 crash ls|pull|watch`、`mobilecli list_crashes/get_crash`）。
   - **系统日志（对齐 Android `logcat`）**：通过 `com.apple.os_trace_relay`（`pymobiledevice3` `OsTraceService`）或 `com.apple.syslog_relay` 采集 `os_log`。
   - **ANR 等价物**：SpringBoard/UIKit 主线程阻塞超限强杀会在 `.ips` 中记录 `Termination Reason: Namespace SPRINGBOARD, Code 0x8badf00d`（Watchdog 超时）；非致命卡顿由 MetricKit `MXHangDiagnostic` / microstackshot 记录。

---

## 第三部分：对 TEA 迈向支持 iOS 的初步架构分析与备选设计方案（未经同意）

> **重要声明（未经同意）**：本节中列出的架构结论、技术路线建议与“五项平台中立化重构”等**所有设计方案均未经项目所有者同意**。这些内容仅是调研阶段根据 R1/R2 事实整理的备选思路，后续实际采用何种架构与契约设计须经项目所有者评审确认。

基于上述 R1 审计与 R2 对标研究，初步整理出以下架构分析与备选演进思路（仅供评审参考，未经同意）：

1. **TEA 现有“宿主侧核心 + 设备侧轻量 Helper”架构在思路上与现代 iOS 方案高度同构，但 iOS 端必须引入平台专属传输与运行层**：
   - 无法绕过苹果沙盒限制：若要在真机和模拟器同时稳定获得完整的控件树、`hittable`、弹窗处理与合成手势，**iOS 端需要一个基于 `XCTest` UI Testing Bundle 的 Helper**（可直接复用成熟维护中的 **`WebDriverAgent`**，或参考 `mobilecli devicekit-ios` / `Maestro` 编写轻量自研 Swift XCTest HTTP Runner）；
   - 同时在宿主机侧需要结合 **`xcrun simctl`**（模拟器）与 **`pymobiledevice3` / `go-ios` / `xcrun devicectl` / `appium-ios-remotexpc`**（真机 CoreDevice/RSD/RemoteXPC 隧道、App 安装、`.ips` 崩溃抓取、`os_log` 采集与远程剪贴板），彻底替代当前的 `adb` 通道。

2. **TEA MCP 契约与 `tea.*` 原语的五项待评审平台中立化重构方向（未经同意的备选方案）**：
   - **抽象 Provider 与平台路由**：在 `device/types.ts` 定义平台中立 `DeviceProvider` 接口；扩展 `PlatformSchema` 为 `z.enum(["android", "ios"])`；消除 `SessionManager` 对 `AndroidProvider` 与 MIUI 权限检查的硬依赖，修复 `tea.getCapabilities()` 硬编码 `"android"`。
   - **统一坐标系契约（最关键防踩坑点）**：必须明确 `uiTree`/`parseTree`/`click`/`swipe`/`fastFindByImage` 全部统一使用**物理像素 (`px`)**还是**逻辑点 (`pt`)**。鉴于 TEA `fastFindByImage` 和 `ObservationState.geometry` 已绑定截图像素，一种备选方案是 **iOS Provider/Helper 内部将 XCUITest 返回的 `frame`（points）乘以 `scale` 对外统一为像素坐标（或严格区分 `scale` 并在派发前自动 `px -> pt` 换算）**，否则视觉定位点击必定偏移。
   - **重塑 Selector 与树节点属性**：将 `matchContentDesc` / `contentDesc` 收敛或兼容为平台中立语义（如协议层已有的 `label`），在 `ParsedUiNode` 中正确映射 iOS 的 `elementType`、`label`、`value`、`identifier`、`hittable`（取代 `clickable`/`longClickable`）与可滚动容器识别（`ScrollView`/`Table`/`CollectionView`）。
   - **重新定义 `inputText`、`paste` 与 `pressKey` 边界**：
     - `inputText` 须在契约文档中区分或重新定义：Android 走无障碍 `ACTION_SET_TEXT`，而 iOS 无对应原子 API（需通过 XCTest `typeText` + 全选清除或明确声明行为差异）；
     - `paste` 在 iOS 16+ 须处理“允许粘贴”系统弹窗与真机前台限制；
     - `pressKey` 须将 `"back"` / `"recents"` / `"notifications"` 显式标注为**仅 Android 生效**（符合 `AGENTS.md` 契约要求），并按需补充 iOS 支持键或手势替代策略。
   - **对齐 `page`、弹窗、瞬态提示与诊断事件模型**：
     - `currentPage` 在 iOS 接受 `bundleId`（不再假设存在 `pkg/Activity`）；
     - iOS 树采集与点击必须显式合并 **`com.apple.springboard`** 窗口以处理权限框与系统弹窗，并修正跨进程 Picker 的局部坐标偏移；
     - `waitTransient` 与 `TimelineEvent` 须兼容 iOS 无系统 Toast、无 Android ANR 的事实（将 `.ips` 崩溃与 `0x8badf00d` Watchdog 映射进 `logs/` 与 `<system-reminder>`）。

---

### 附录：关键一手信源索引
- **TEA 仓库源码与文档**：`mcp_server/src/{tools.ts,params.ts,tool-schema.ts,guidance.ts,server.ts,session.ts,kernel.ts,observation.ts,tree-parser.ts,text.ts,failure.ts,reply.ts,timeline.ts,config.ts,run-dir.ts,vision.ts}`、`mcp_server/src/device/{types.ts,android.ts}`、`mcp_server/src/repl/{manager.ts,worker-source.ts,transpile.ts}`、`mcp_server/src/map/{index.ts,params.ts,cache.ts,graph.ts}`、`apps/android-helper/.../{TreeDumper.kt,HelperCommandExecutor.kt,AccessibilityActions.kt,HelperAccessibilityService.kt,protocol/Commands.kt}`、`docs/development/{mcp.md,helper-protocol.md,architecture.md,decisions.md,storage.md}`、`skills/tea/{SKILL.md,references/test-results.md}`。
- **外部开源项目一级信源**：
  - `mobile-next/mobile-mcp` (`https://github.com/mobile-next/mobile-mcp`) & `mobilecli` (`https://github.com/mobile-next/mobilecli`)
  - `web-infra-dev/midscene` (`https://github.com/web-infra-dev/midscene`, `packages/ios/src/device.ts`, `packages/ios/src/ios-webdriver-client.ts`)
  - `mobile-dev-inc/Maestro` (`https://github.com/mobile-dev-inc/Maestro`, `maestro-ios-xctest-runner`, `IOSDriver.kt`, `ViewHierarchyHandler.swift`)
  - `droidrun/mobilerun` (`https://github.com/droidrun/mobilerun`, `mobilerun-ios-releases`, `droidrun/WebDriverAgent`)
  - `appium/WebDriverAgent` (`https://github.com/appium/WebDriverAgent`) & `appium/appium-xcuitest-driver` (`https://github.com/appium/appium-xcuitest-driver`)
  - `doronz88/pymobiledevice3` (`https://github.com/doronz88/pymobiledevice3`)
  - `danielpaulus/go-ios` (`https://github.com/danielpaulus/go-ios`)
  - `cameroncooke/AXe` (`https://github.com/cameroncooke/AXe`)
  - `meta/idb` (`https://github.com/meta/idb`) & `alibaba/tidevice` (`https://github.com/alibaba/tidevice`)
