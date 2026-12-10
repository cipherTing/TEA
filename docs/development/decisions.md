# 已确认决策

## 最高设计宪法：诚实工程哲学（P0 最高优先级）

TEA 全栈（MCP 契约、执行内核、REPL 运行时、设备 Helper、App Map 审计与 Skill 提示词）在一切设计权衡中服从以下四条不可违背的宪法铁律：

1. **严禁隐式降级（全面对齐 DSH 原语设计）**：语义树路线、视觉路线、坐标点击、直接输入（`inputText`：Android 走无障碍 `ACTION_SET_TEXT`、iOS 经 `EventSynthesizer` 走一次性私有键盘事件合成）、剪贴板写入（`setClipboard`）与系统按键（`pressKey`）严格保持各自唯一通道，**绝不跨通道自动兜底或事后“坦白式降级”**。`inputText` 失败/被拒只报错 `set_text_rejected`、`not_editable` 或 `set_text_failed`，由调用方在代码中显式决定是否切换 `setClipboard` + 粘贴步骤；iOS `EventSynthesizer` 统一走 `XCPointerEventPath` + `XCSynthesizedEventRecord` + `XCTRunnerDaemonSession.synthesizeEvent:completion:`，私有符号缺失直抛结构化错误，绝不静默降级至 `XCUICoordinate`；`preflight` 找不到未签名 `.ipa`、未构建/未重签缓存或设备未安装 Helper 时直接报 `helper_setup_required`，绝不静默触发 `xcodebuild` 编译、重签或装包；读取不到物理显示尺寸直接报错 `display_metrics_unavailable`，绝不悄悄回退错标尺；Android `sdkInt >= 30` 与 `< 30` 的截图路径在会话初始化期按系统能力定死，运行期不跨路径偷换；单次过滤页面查询未见焦点时返回显式 `null`，不补跑重型命令或编造占位符。
2. **严禁隐藏副作用**：只读观察（`uiTree`、`findElements`、`screenshot`、`fastFindByImage`、`map.*`）与本地树解析（`parseTree`）绝不修改 UI 或业务状态；动作派发取消一切隐式自动重试（已移除 `retry_if_unchanged`），`tea.click`（含选择器、坐标及视觉定位结果）严格仅派发一次，由调用方读取时间线与新画面后显式决定下一步；`ios-device` 的 `POST /clipboard` 仅直接执行 `UIPasteboard.general.string = text`，绝不暗中切前台或做后台回读猜测；`preflight` 替换未关闭的残留会话、发现视觉定位配置未完整就绪、执行真机准备过程（通过 `PrepareResult.setupNotes` 透明透出），或 `tea_run_code` 超时清空 REPL 变量时，必须显式回报，严禁静默吞掉；沙箱 `setTimeout` 残留定时器在每次 `tea_run_code` 结束或异常时自动清理。
3. **派发不等于完成（`Dispatched != Verified Effect`）**：一切动作（含 `ios-device` `setClipboard` 纯派发）返回只承诺「输入已下发到系统」，不宣称「业务动作或 OS 后台接收已生效」；真实状态必须通过归并后的统一时间线（`-X.Xs` / `+0.0s >>> <动作> ok X.Xs` / `+X.Xs`）及后续观察确认。
4. **不确定边界必须语义化直陈**：不在上下文或时间线中伪造“动作后已稳定”假象；`TreeDumper` 对外移除不可靠的 `scroll=` / `scrollable`，改以方向性 `clipped=<edges>` 与 `... off-screen <dir>` 及多窗口时按 Z-order 输出客观 `[window type=... layer=N bounds=... focused]` 窗口头（不做基于面积猜测的浮窗标记，真实遮挡由点击前 `ClickOcclusionGuard` 守卫）；`tea.fastFindByImage` 遇缺席直陈 `present: false`、单目标拒答直陈 `refused: true`，网络/API 故障透传脱敏错因，无焦点页返回 `null`。

---

## 平台与技术

- 平台顺序：**Android** 与 **iOS（模拟器 `ios-simulator` 与真机 `ios-device`）** 均已落地，桌面后续考虑。
- MCP 使用**官方 TypeScript SDK v2**（`@modelcontextprotocol/server` 高层 `McpServer.registerTool` + `@modelcontextprotocol/server/stdio` `serveStdio` 双时代协议入口，测试使用 `@modelcontextprotocol/client`，不引第三方二次封装）；服务端 **TypeScript（Node.js 22+ ESM）+ Zod v4 Standard Schema**，通过 `tea-mcp` bin 提供 stdio 传输，同时支持 `2026-07-28` 现代协议与 `2024-11-05`/`2025-*` 传统客户端。
- 设备端（原生无头 Android Helper `apps/android-helper/` 与 100% 自研 iOS Helper `apps/ios-helper/`）与服务端（TypeScript / Node.js）各自承担端侧与编排层职责，通过平台适配层解耦。
- **MCP 工具面收敛为 5 个顶层工具 + 隔离持久代码运行器**：
  - 顶层暴露 `preflight`、`landing`、`tea_get_api_reference`、`tea_run_code`、`tea_reset`，完全不依赖特定宿主（如 DeepSeek Harness PTC）才能做循环、条件判断或连续编排。
  - 原有观察、动作、应用生命周期、深链、视觉与本地 App Map 查询全部下沉为主进程 `TeaKernel` 方法，在隔离长驻的 `node:vm` Worker 中以全局**全异步 `tea.*`** API + 同步全局辅助函数 `parseTree(...)` + 受控 `setTimeout`/`clearTimeout` + `inspect(...values)` / `console.*` 形态运行；`inspect` 对齐 DSH CUA（字符串原样输出、其他值经无上限 `util.inspect` 格式化，通过内部 `WeakMap` + 冻结 `ScreenshotHandle` 原型 `[util.inspect.custom]` 递归识别嵌套截图句柄并经结构化 `{ text, images }` IPC 回传，不向脚本暴露内部图像 ID、无魔数标记/正则），`console.*` 与文字 `inspect` 进入同一输出流并按调用时刻并入 `timeline:`。
  - `SERVER_INSTRUCTIONS` 严格控制 `<= 600` 字符；`preflight` 与 `tea_get_api_reference` 彻底解耦：`preflight` 接受 3 值 `platform`（`PlatformSchema` 暴露 `["android", "ios-simulator", "ios-device"]`），经 `provider.prepare()` 返回精简会话信息、路径、警告、原样透出的 `PrepareResult.setupNotes`（同步写入 `trace.jsonl` `session_start`）与 `<system-reminder>`；`tea_get_api_reference({ platform? })` 支持三态只读速查（活跃会话以会话平台为准，跨平台含 `ios-simulator` ↔ `ios-device` 触发不匹配提醒；离线传 `platform` 返回对应平台文档；离线缺省 `platform` 报 `[invalid_argument]`）；iOS 双变体在 `guidance.ts` 中由共享 `buildIosPlatformSection` 单一真源生成并独立陈述自身边界（不与 Android 对比）。
  - **全仓统一单一 MCP 返回标准**：移除全部 5 个工具的 `outputSchema` 与 `structuredContent`（以及 `portableOutputSchema` / `structuredReply`），统一纯 `CallToolResult { content, isError? }`，消除跨客户端双标准冲突（Codex `#10334` / Claude Code / OpenCode / Antigravity / DSH）并省去 `tools/list` 冗余输出 schema token 税。
- 代码中 **MCP 层与具体实现严格隔离**：`SessionManager`、`Session` 与 `TeaKernel` 只通过 `device/types.ts` 的 `DeviceProvider` 抽象与动态 `PlatformCapabilities` 交互（默认路由 `AndroidProvider`、`IosSimulatorProvider`、`IosDeviceProvider`，支持注入 `providerFactory`，`tea.getCapabilities()` 动态读取当前 provider 能力，`ActionResult` 支持可选 `warning`），平台差异与准备逻辑全部在适配层内部消化。
- **ADB 不出现在工具面**：不暴露任何 adb / shell 工具。adb 只用于搭建通道、应用生命周期、启动就绪同步（`am start -W -n` / `am start -W -a android.intent.action.VIEW`）、按 API 级别单次过滤 `dumpsys` 页面探测、日志事件、后台被动人工输入采集（`getevent -l`）、API < 30 截图（`exec-out screencap -p`）、剪贴板粘贴按键（`input keyevent 279`）以及编辑按键（`KEYCODE_ENTER` / `KEYCODE_DEL`）。
- 就绪诊断与锚定合并在 `preflight` 里，不单独做锚定工具。

### 平台中立边界

- 工具的参数名与语义以平台中立为基准；只有确实仅在某平台成立的概念才出现平台专属词汇，并在描述中**显式标注**适用范围。
- `matchMode: "regex"` 在工具层定义公共子集：字面量、简单字符类、分组、或、量词、锚点，忽略大小写且点号匹配换行。`\d` / `\w` / `\s` 采用 ASCII 定义，由 MCP 转译（`portablePattern`）；拒绝环视、反向引用、内联标记、嵌套字符类和字符类交集。平台专属语法不透传。
- **严格单拼写 camelCase + 未知选项白名单校验**：全部 `tea.*` JS 运行时接口仅接受文档声明的 camelCase 选项名（不保留下划线或同义词别名），并通过全局 `assertAllowedKeys` 拒绝未知/拼错字段，统一返回 `[invalid_argument]` 并列出允许字段。

## Android 测试 APK

- 专属辅助 APK：**无头纯原生 Android（无 Activity、无前台服务通知、零 AndroidX / Compose 依赖）**，工程在 `apps/android-helper/`，支持 **`minSdk = 26`（Android 8.0+）**、`compileSdk = 36`、`targetSdk = 36`。
- 设备侧用 **`AccessibilityService`** 能力（树 dump、手势 dispatch、API 30+ 截图、剪贴板设置 `/clipboard`），不是 UiAutomator2 进程外驱动；`HelperAccessibilityService` 通过 `Handler(Looper.getMainLooper())` 投递主线程任务（API 30+ 截图直接使用 `service.mainExecutor`）。
- **统一物理显示尺寸标尺（`physicalDisplaySize`）**：`TreeDumper.kt` 提供唯一共享 `physicalDisplaySize(service)`（API 30+ 读 `WindowManager.maximumWindowMetrics.bounds`，API 26–29 调 `Display.getRealSize`；若读取异常或 `<= 0` 直接抛出 `DISPLAY_METRICS_UNAVAILABLE`，绝不回 fallback 到排除系统栏的 `resources.displayMetrics`），供 `TreeDumper.dump` / `dumpMatches`、`HelperCommandExecutor`（`pinch`）与 `AccessibilityActions` 统一复用，消除双标尺漂移。
- **按初始化能力定死的截图路由**：Helper `/ping` 返回 `sdk_int`；`/screenshot` 在 API < 30 返回 HTTP `501`（`screenshot_unsupported`）。MCP `AndroidProvider.shot()` 依据会话期确认的 `sdkInt` 直接定死路线（`sdkInt < 30` 固定走 `adb exec-out screencap -p` 并解析 PNG `IHDR` 尺寸，`>= 30` 固定走 Helper `/screenshot`，运行期不跨路线偷换）。
- **方向性超屏/裁切注解、窗口过滤语义与多窗口 Z-order 排序**：`TreeDumper` 使用平台中立属性 `app-id="..."` 与 `label="..."`，对外停止输出 `scroll=` / `scrollable`（`node.isScrollable` 仅保留在 helper 内部用于 `HierarchyViewport` 视口裁切与 `AnchorContainerResolver` 行边界），改输出方向性 `clipped=<edges>`（如 `clipped=bottom,right`）与方向性折叠摘要 `... off-screen below (N): "..."`。窗口选择始终剔除 `TYPE_ACCESSIBILITY_OVERLAY`；默认（`includeSystemUi=false`）仅剔除未聚焦的系统窗口（`TYPE_SYSTEM && !isFocused && !isActive`，如常驻状态栏、导航栏等），从而保留全部应用窗口、弹窗、权限框、输入法与获得焦点的系统面板；`includeSystemUi=true` 时一并保留未聚焦的系统窗口。选择器动作共用同一套窗口选择逻辑；仅在存在多个窗口时按 `window.layer` 降序输出客观 `[window type=... layer=N bounds=[...] focused]` 头（删除基于面积猜测的局部浮窗标记与模态提醒，真实遮挡由点击前跨窗口遮挡预检拦截）；抓树节点为空时按 `roots.isEmpty()` 兜底回退活动根窗口；Toast 与通知（含无障碍播报）不再混入 `uiTree` 快照，全部统一作为 `toast` / `notification` 事件归入时间线。
- `preflight` 检查 ADB、设备端 Helper 安装与版本匹配状态，确认就绪后启用无障碍、建隧道并以 `/ping` 探活（并读取 `sdk_int`），不读取整棵树。
- **三端统一的 Helper 准备与 `preflight` 职责拆分（方案 A）**：`preflight` 在 `android`、`ios-simulator`、`ios-device` 上保持轻量，只负责「校验设备与 Helper 就绪 + 拉起已装 Helper + 握手」，**绝不在 `preflight` 内隐式执行编译、重签或首次安装/覆盖升级**；当 Helper 缺失、未构建、未重签或版本不一致时，统一返回平台中立错误码 `helper_setup_required` 与可执行命令，引导在终端运行 `node <tea_skill_dir>/scripts/setup-helper.mjs --platform <platform> [--device <id>]`（底层唯一真源 `mcp_server/src/device/setup.ts`，实时输出构建/重签/安装进度与清晰排错信息；支持 `--force` 强制重装/重构，Android 遇签名冲突或降级且带 `--force` 时自动先卸载再装），完成后再重试 `preflight`。

## iOS Helper（模拟器与真机）

- **执行层 3 值枚举与归档层 2 值家族严格正交**：执行层定义 `TARGET_PLATFORMS = ["android", "ios-simulator", "ios-device"]`，归档层固定 `OsFamily = "android" | "ios"`（经 `platformOsFamily()` / `isIosPlatform()` / `normalizeOsFamily()` 转换）；`parseTree`、`map/cache.ts`、`landing` 收尾提醒与 `check_notes.py` 确保 `ios-simulator` 与 `ios-device` 共享同一套 `projects/<name>-ios/` 档案与 `result.md` `platform: ios`（误填 `ios-simulator`/`ios-device` 时由 `check_notes.py` 拒绝并给出 `ios`/`-ios` 纠偏提示）。
- **100% 自研设备端 + 宿主机纯 Node.js 零外部依赖**：完全基于 `apps/ios-helper/`（不打包 WDA 二进制、不引入 Appium Server、不依赖外部 `iproxy` / `go-ios` / `pymobiledevice3`，零 `sudo`）；宿主机直接复用 macOS 原生 `security`、`codesign`、`plutil`、`xcrun devicectl` 与原生 Unix Socket `/var/run/usbmuxd`（plist v1、USB 优先、`htons` 端口字节序翻转、粘包尾字节无损透传）。
- **真机零编译分发与安全原地重签**：`build-device-unsigned.sh` 产出剥离 `XC*.framework`、`Testing.framework`、`_Testing_Foundation.framework`、`libXCTestSwiftSupport.dylib` 及 `_CodeSignature` 的未签名 `arm64` `.ipa`；宿主机 `resigner.ts` 按 `.mobileprovision` 自动推导具体 Bundle ID 与具体 `application-identifier` 权限（绝不向 `codesign` 传字面量通配符 `TEAM.*`），严格过滤吊销/过期证书，由内向外签名并对主 `.app` 附带 `--generate-entitlement-der`；首次重签与 `devicectl` 装机由统一准备脚本 `setup-helper.mjs` 完成，`preflight` 仅只读校验重签缓存与设备端已装状态并按真机 `osMajorVersion` 确定性拉起（`< 27` 走 `devicectl device process launch --no-activate`，`>= 27` 或显式 `TEA_IOS_DEVICE_LAUNCH_MODE=xctestrun` 走临时 `.xctestrun` + `xcodebuild test-without-building`）；全部准备过程通过 `PrepareResult.setupNotes` 原样返回 `preflight` 并写入 `trace.jsonl` `session_start`。
- **设备侧真实尺寸、统一截屏与轻量热路径**：`SnapshotPolicy.resolveDisplayMetrics` 不信任 `XCTRunner.app` 兼容模式下的 `UIWindowScene`/`UIScreen.bounds`（`320×480 pt`），改以 `springboard.frame` 为主源并结合 `UIScreen.main.nativeBounds` 对齐真实物理像素（兼容 Display Zoom），缺省降级到 `nativeBounds / nativeScale` 并缓存竖屏基准；`ios-simulator` 与 `ios-device` 统一走设备内 Helper `GET /screenshot`（公开 `XCUIScreen.main.screenshot()`，彻底移除 `simctl io` 外部截屏及其宿主 `cwd` 依赖）；`SnapshotEngine` 在启动期配置 `XCTTimeoutControls` / `XCAXClient_iOS.setAXTimeout` 并一次性 swizzle `defaultParameters` 施加 IPC 层深度与子节点上限（默认 `maxDepth = 50` 硬上限 `62`、`maxChildren = 2000`），抓树前做 `accessibilityDeadline` 轻量响应探测；`EventSynthesizer` 统一经 `XCPointerEventPath` 合成点击、长按、滑动与文本（`initForTouchAtPoint:offset:` 后严禁重复 `pressDownAtOffset:`、滑动终点零防飞滚停顿、缺失私有符号直抛结构化错误）；`DeviceMediaAndSystem` 提供单通道公开 `XCUIScreen.main.screenshot()` 正向 JPEG 截屏、DSH 纯派发 `POST /clipboard`、`POST /open_url` 与幂等 `POST /terminate_app`；`AppAndAlertObserver` 独立合并 iOS 18+ `com.apple.ContactsUI.LimitedAccessPromptView` 系统权限弹窗（`layer = 100, focused = true`），热路径（`swipe`/`clickScreen`/`pressKey`/`openUrl`）与 `GET /state` 不再扫描 `springboard.descendants` 全树（锁屏热检查采用 O(1) `isProtectedDataAvailable`，完整 CoverSheet 锁屏检测在 `captureSnapshotContext` 中复用已抓 `sbSnapshot`，通知横幅仅在 `waitTransient` 中通过有界 `springboard.snapshot()` + `WindowPartitioner` 探测）。

## 会话与工作目录

- **会话生命周期与 REPL 状态联动**：
  - `preflight` 与 `landing` **仅作为顶层 MCP 工具**，不在 `tea.*` 内重复暴露。
  - `tea.getCapabilities()` 与 `tea.map.*` 支持在无活动会话时离线调用，便于开局查地图而不清空已读上下文。
  - 若 `preflight` 时**无**未关闭旧会话，保留已存在的离线 REPL 变量；若替换了**未 `landing` 的残留旧会话**，`SessionManager.start()` 会先 `await` 旧会话 `dispose()` 完成（防止真机单 Runner 与 `usbmuxd` 端口竞态），向旧会话写入 `session_end(replaced)`、保留其 `runs/<id>/` 记录并重置 REPL，同时通过 `warnings`、`replaced_run_dir` 与 `<system-reminder>` 明示；`landing` 同样 `await server.sessions.stopAsync()` 等待设备侧销毁完成。
  - `runs/<run_id>/` 全链路留痕与不清理策略（选 A，无 `tmp/`，不造读取封装）：`preflight` 创建 `runs/<run_id>/`（含 `trace.jsonl`、`shots/`、`trees/`、`logs/`）；`trace.jsonl` 客观记录活跃会话内全部顶层工具、`tea_run_code`、18 个 `tea.*` 调用（含 `uiTree` 节流时的 `delayed_ms`）与全部设备 `event`；显式 `tea.screenshot()` 自动保存至 `shots/`（`tea.fastFindByImage` 复用 `ScreenshotHandle` 零隐式截屏），每次 `tea.uiTree()` 自动保存至 `trees/`；`KernelRunScope` 绑定原 `Session`、`AbortController`（叠加 `Session.closeSignal`）与外部 MCP 请求取消信号（叠加连接关闭终止），取消/超时/`tea_reset`/关账立即打断排队等待与网络/ADB/视觉定位请求且终态拒写 `trace.jsonl` 防串台；`landing` 专注设备会话收尾（与 `check_notes.py` 文档校验完全解耦，不做总账统计）：写入精简 `session_end`、关闭会话并重置 REPL、**永不删除 `trace.jsonl`、`shots/`、`trees/` 或 `logs/`**，并返回 `run_id`、`started_at`、`ended_at`、`duration_s`、`goal`、运行目录路径（含 `shots_dir`、`trees_dir`、`logs_dir`）与收尾提醒。`check_notes.py` 作为独立命令行脚本由 Agent 按需校验 `projects/` 与 `result.md` 格式错误。不新增 `tea.runSummary()` 等读取包装，由收尾 Agent 按需自读 `trace.jsonl` 与 `trees/` 对账。
  - `tea_reset` 随时中止/重启 REPL Worker 并等待会话队列排空，同时保留当前活动设备会话并在 `trace.jsonl` 记入 `tool` 事件。
- **设备时钟校准（`clockOffsetMs`）、`uiTree` 500ms 护栏与全量 Run 时间线**：
  - `Session` 在启动时初始化并在每次 `uiSignals` 返回设备时间戳时校准 `clockOffsetMs = deviceEpochMs - Date.now()`（`ios-device` 优先采用 `/ping.now_epoch_ms` / `/state.now_epoch_ms` 的设备真实时钟，避免主机-设备时钟偏移导致 `.ips` 崩溃水位线漏报或误报）；`KernelRunScope` 调用记录与 Worker 流式 `inspect`/`console.*` 输出均记录宿主 `Date.now()` 时间戳，并在 `ReplManager.buildRunResponse()` 归并渲染时间线时统一按 `session.clockOffsetMs` 对齐至设备时钟。
  - 彻底分离观察页状态 `currentPage`（`string | null`，由 `observePage` 在 `uiTree`/`screenshot` 后更新）与事件基线 `eventBaselinePage`（仅由 `pollDeviceEvents`/`refreshPage` 更新）：每次 `uiTree()` 自动落盘至 `runs/<id>/trees/`，并在会话级维持相邻调用至少 500ms 间隔（动作不清零，不足时自动等待剩余时间且可取消、不报错，在时间线标注 `delayed X.Xs by uiTree throttle`、通过 `<system-reminder>` 提醒最小间隔与等待时长并在 `trace.jsonl` 记录 `delayed_ms`），配合全局 `parseTree(...)` 在内存筛选后只 `inspect` 所需结果，不拉取事件也不破坏 `page_changed` 基线。同时，`findElements` 不再冗余调用 `provider.page()`，直接复用 `session.currentPage`。设备端 `dumpsys` 页面探测只执行单次设备侧 `grep` 过滤（API >= 29 用 `displays`，API < 29 用 `windows`），无焦点时直接返回 `null`。
  - 除 `getCapabilities`、`listApps`、`map.*` 外的全部 `tea.*` 调用在 `KernelRunScope`（`calls`/`inFlightCalls`）中记录宿主开始时刻、耗时与结果/路径摘要，`inspect` / `console.*` 由 `ReplManager` 经结构化 `{ text, images }` IPC 流式收集，`TimelineBuffer` 仅保存原始设备事件；脚本结束先由 `TeaKernel.finalizeRun()` 统一拉取一次设备事件，经 `mergeAndDedupe()` 过滤当前页及本会话见过的页面自身 `window_changed` 回声并做 1.5s 同内容回声去重后写入 `scope.deviceEvents`（被过滤事件仍完整写进 `trace.jsonl`），再由 `ReplManager.buildRunResponse()` 按 `session.clockOffsetMs` 对齐宿主时间戳，将 `calls`、流式 `inspect`/`console.*` 与 `scope.deviceEvents` 归并渲染为全量 `timeline:`（不设条数上限）。
  - Crash 与 ANR 日志按行数与轮询上限有界落盘至本轮 `logs/`（`CRASH_STACK_MAX_LINES = 80`、`PRE_CRASH_LOG_LINES = 200`、单行 `500` 字符、单次轮询最多 3 条）并只回传路径，同时触发 `<system-reminder>` 与 `trace.jsonl` `event` 记录。
- 输出机制按 TEA 业务取舍并对齐 DSH CUA 的 `inspect` 语义：返回值精简为 `status`（及报错时的 `error:`）、`timeline:` 与尾部按需 `<system-reminder>`（仅 Crash / ANR / Watchdog / Android 人工物理操作 `user_interaction` / `uiTree` 节流 / REPL 状态清空）三部分；`inspect(...values)` 与 `console.*` 按调用时间并入 `timeline:`，字符串原样输出、其他值经无上限 `util.inspect` 格式化，不对树文本做特殊拦截（需要看完整树可直接 `inspect(snap.tree)`，需局部提取时可用 `parseTree` 筛选，同时自动落盘至 `trees/` 文件）；Worker 侧通过内部 `WeakMap` 与冻结 `ScreenshotHandle` 原型上的 `[util.inspect.custom]` 递归识别直接或嵌套在数组、对象、`Map`、`Set` 中的句柄（不向脚本暴露内部图像 ID 字段）并经结构化 `{ text, images }` IPC 传回（无魔数标记/正则），由 `ReplManager.buildRunResponse()` 从 `Session.issuedShots` 异步读盘（支持跨轮复用），在行内显示 `[image N: runs/<id>/shots/NNNN-screenshot.jpg]` 并紧跟该行内联插入纯 `image` 块（单轮按 `imageId` 去重）；`ObservationState` 仅维护最新观察尺寸 `geometry`，不再计算或传输 `dHash`。

## 定位与动作

- **树路线目标定位走选择器**（`matchText` / `matchLabel` / `matchType` / `matchId` + 可选同条目相对锚点 `anchorText` + `matchMode`（**默认 `"contains"`**）+ `matchIndex`），同时开放坐标点击 `tea.click([x, y] | { x, y, ... } | FastFindResult)` 并自动携带最近观察尺寸做 `screen_geometry_changed` 守卫。
- **点击前跨窗口遮挡预检（`ClickOcclusionGuard`）**：树路线点击（含通过选择器聚焦输入框）在手势下发前直接检查目标控件常规中心点是否被软键盘、更高层级应用弹窗/浮层或获得焦点的系统窗口遮挡，同时忽略未聚焦的系统窗口（`TYPE_SYSTEM && !isFocused && !isActive`）；被遮挡时拒绝下发手势并返回 `target_occluded`。
- **统一单一滑动原语 `tea.swipe(...)`**（移除 `scrollUntilVisible` 与 `swipeTo`）：支持方向滑（`direction` 为手指移动方向，支持 `within` 容器选择器或矩形、`distance` `10..90` 百分比、默认 `x=60%` 避开边缘手势/索引条与自适应防惯性时长 `350/550/800/900ms`）与显式起止点拖拽（`from` / `to`，`unit: "px" | "percent"`）；循环翻找直接在 `tea_run_code` 内由 JS 编排，消除动态页面树相等判边界误判。
- 不维护跨调用的界面节点引用/句柄：每次动作都在实时界面重新定位；全局 `parseTree(...)` 仅作为单次观察结果的纯本地结构化解析辅助。
- **单次派发、真实完成与单通道输入**：
  - 所有动作严格单路径、仅派发一次、不设隐式重试或跨通道降级；Android Helper 通过 `GestureResultCallback` 挂起等待手势真正完成，动作返回 `{ dispatched: true }` 而不臆测稳态。
  - **文本、剪贴板与按键三原语**：`tea.inputText`（按 `provider.capabilities().supportsInputAppend` 校验 `append`；Android 仅走无障碍 `ACTION_SET_TEXT`，`value: ""` 原子清空，被拒报 `set_text_rejected`；iOS 经 `EventSynthesizer` 走一次性私有键盘事件合成，仅承诺派发）、`tea.setClipboard`（全平台通用纯单原语，仅写系统剪贴板、零 UI 副作用：Android 走 `/clipboard`，`ios-simulator` 走 `simctl pbcopy`，`ios-device` 走 Helper `POST /clipboard` 纯派发写入 `UIPasteboard.general.string` 且不暗切前台不做回读猜测）、`tea.pressKey`（按 `provider.capabilities().supportedKeys` 动态校验，不支持按键报 `unsupported_key`；Android 支持 `back`/`home`/`recents`/`notifications` 走全局动作，`enter`/`backspace`/`paste` 直走 `KEYCODE_ENTER`/`KEYCODE_DEL`/`KEYCODE_PASTE` 并支持 `count: 1..200`；iOS 支持 `home`/`enter`/`backspace`，粘贴由调用方在 `setClipboard` 后点击/长按输入框点系统编辑菜单 `"Paste"`/`"粘贴"` 完成）。
- **已接入核心原语**：`tea.openUrl`（URI/深链跳转）、`tea.setClipboard`、支持 `count` 的 `tea.pressKey`（Android 含 `"paste"`）、统一 `tea.swipe`、沙箱 `setTimeout`/`clearTimeout`（用于切后台停留等显式定时场景；异步等待优先使用选择器内置 `timeoutMs` 或 `waitTransient`，禁止短间隔轮询 `uiTree`）、以及按平台分叉的同步全局 `parseTree`。

## 框架方向

- **Jev 收敛为纯视觉精准定位内核能力**（`mcp_server/src/jev/` 含内置 `adapter/` + `vision.ts`）：在环境变量完备时通过极简单一入口 `tea.fastFindByImage(...)` 暴露（支持单目标快捷与同屏 1～8 命名目标并发，输出统一像素坐标并直连 `tea.click()`，消费 `ScreenshotHandle` 句柄，拒绝通用问答滥用）；环境未完整配置时由 `preflight` `<system-reminder>`、`tea_get_api_reference` 与 `tea.getCapabilities()` 如实标注不可用，调用时报错 `vision_not_configured`。

## 明确不做

- `click_sequence`（连点序列）
- `wait_for_vision` / `scrollUntilVisible` / `swipeTo` 等服务端复合宏（均交由 `tea_run_code` 内 JS 循环与统一 `tea.swipe` / `tea.fastFindByImage` 编排）
- 目标标注截图
- MCP `assert`
- 平台专属 shell 工具
- 隐式 `retry_if_unchanged` 自动二次补点、输入/按键跨通道隐式降级、以及服务端复合宏（如 `backgroundApp` 或多条件 `waitForText` DSL）
- 在端侧树中加设 `details` 展开开关，或对外输出不可靠的 `scroll=` / `scrollable` 标志
- 卸载应用、清除应用数据

## App 地图与探索

- **两层拓扑架构（Page 主干路由网 + Feature 单向挂载叶子）**：
  - `pages/**` 为导航主干节点（`Page -> Page`，支持同级文件 + 同名子目录任意深度嵌套，`route: page(省略) | layout | branch | modal | external`）。
  - `features/*.md` 单层平铺、仅为依附页面的局部复杂功能块/面板/浮层说明节点（**禁止**用 `features/` 串联两个页面）：确定性门禁严禁 `features/*.md` 正文中出现指向 `pages/**` 的非嵌入 Wikilink（**Error**）；未被任何 `pages/**` 正文链接的 `features/*.md` 记入 `orphan_features` 告警（**Warning**）。
  - `features/*.md` 支持可选 YAML 字段 `kind: panel | section | overlay`、`trigger`、`dismiss`（非 `features/` 文档声明这些字段记入 Error；`back_action` / `route` 仍严禁写入 `features/`）。
  - **必填档案溯源与新鲜度（不向后兼容）**：所有 `pages/**/*.md` 与 `features/*.md`（含 `status: stub`）强制必填 YAML `updated_at`（合法公历日期 `YYYY-MM-DD`）与 `source_run`（`runs/YYYY-MM-DD-<10位小写十六进制>`），缺失或格式非法在 `check_notes.py` 校验中直接报 Error；`tea.map.inspect` 展示两字段，`tea.map.overview` 节点及 `features:` 行尾附 `[YYYY-MM-DD]` 且同时列出 `notes:` 列表；`notes/general.md` 条目尾标 `（YYYY-MM-DD · runs/<run_id>）`，禁止相对日期。
  - 页面持久契约 vs 运行记录严格分离：稳定入口、UI 结构与跳转记在 `pages/` 与 `features/`；临时浮窗、偶发列表项和当次观测记在 `runs/<run_id>/`。
  - **明文凭据防线**：采用「提示词约束 + `check_notes.py` 基于 `credentials.yaml` 纯值字面查找 Warn 自检」，**严禁使用任何正则启发式适配**（已全面清理 MCP Server 与脚本中旧正则凭据扫描）。脚本遍历 `credentials.yaml` 全部有效标量值并逐行字面查找（不做键路径解析或路径剥离），命中即以 Warning 输出 `文件:行号：可能存在明文凭据泄露`，不回显明文值也不输出键路径、不使退出码变为 1（支持 `--credentials` 与独立 `--run`）。
  - 自检脚本（`check_notes.py`）与地图引擎（`map/graph.ts`）只校验 100% 确定性的目录、YAML 格式与图拓扑约束，**严禁在脚本里写自然语言叙事词正则**（文案风格完全交由 Prompt 约束）。

## 待做（方向已定、未实现）

- `app_state`：生命周期套件的剩余部分（`openUrl` 已实现；定时前后台切换已交由 `pressKey("home")` + `setTimeout` + `openApp` 组合实现）。状态：待做。
- helper 侧已实现但未暴露到工具面的能力：`double_tap`、`drag`、`pinch`。状态：待决定是否暴露。

## 待定

- 动态背景与同页目标移动仍可能影响视觉定位后的点击；当前只做屏幕几何尺寸保护（`expected_width` / `expected_height`），不要求整页或页面身份不变。
- iOS 模拟器（`IosSimulatorProvider`）与真机（`IosDeviceProvider`，零编译重签 + 纯 Node.js `usbmuxd` + `devicectl`）、模块化 `apps/ios-helper/` 与 3 值 `PlatformSchema`（`["android", "ios-simulator", "ios-device"]`）已完成实现与单元/构建验证，真实模拟器与真机上的交互式回归验收按 `AGENTS.md` 规则持续推进。
