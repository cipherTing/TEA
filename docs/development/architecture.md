# 执行框架

TEA MCP 服务对外精确暴露 **5 个顶层工具**（`preflight`、`landing`、`tea_get_api_reference`、`tea_run_code`、`tea_reset`），并在主进程内由 `TeaKernel` 统一承载全部设备控制、视觉桥接、统一运行时间线与本地 App Map 查询，隔离持久化运行在 `tea-repl-worker` 子进程（`node:vm`）中。

## 最高设计宪法摘要

1. **严禁隐式降级**：树/视觉/坐标/直接输入/剪贴板/系统按键严格单路径、互不静默跨通道降级；对外不再依赖或输出不可靠的 `scroll=`/`scrollable` 属性。`inputText` 严格走各平台唯一直接输入通道（Android 走无障碍 `ACTION_SET_TEXT`，被拒直接报 `set_text_rejected`；iOS 经 `EventSynthesizer` 走一次性私有键盘事件合成）；iOS 触控与滑动统一走 `XCPointerEventPath` + `XCSynthesizedEventRecord` + `XCTRunnerDaemonSession.synthesizeEvent:completion:` 单通道（缺失私有符号直抛结构化错误，绝不静默降级至 `XCUICoordinate`）；剪贴板写入由纯单原语 `setClipboard` 承载（Android 可衔接 `pressKey("paste")`，`ios-simulator` 经 `simctl pbcopy`，`ios-device` 经 `POST /clipboard` 直接写入 `UIPasteboard.general.string` 且零切前台副作用、不做回读猜测，iOS 双变体均通过系统编辑菜单粘贴）；`preflight` 找不到未签名 `.ipa`、未构建/未重签缓存或设备未安装 Helper 时直接报 `helper_setup_required`（绝不静默编译、重签或装包），交由显式终端脚本 `setup-helper.mjs` 处理；编辑键与全局导航键由 `pressKey` 按键语义各自走固定唯一通道。
2. **严禁隐藏副作用**：只读操作与本地辅助函数（`parseTree`）不改界面也不偷跑事件轮询；动作取消隐式自动重试，仅派发一次；清理残留会话或 REPL 状态必须通过 `<system-reminder>` 明示；沙箱注入的 `setTimeout` 在每次 `tea_run_code` 结束或异常时自动清理。
3. **派发不等于完成**：动作只承诺 `{ dispatched: true }`（并在 helper 等待系统手势完成），真实结果靠后续观察与运行级 `timeline:` 核验。
4. **不确定边界直陈**：不编造 `ui_unsettled` 猜测稳态；无焦点页面或读不到物理尺寸时如实返回 `null` 或报错 `display_metrics_unavailable`，绝不伪造默认值；`tea.fastFindByImage` 遇缺席或单目标拒答直陈 `present: false` / `refused: true`，网络/API 故障保留脱敏后的真实错因；多窗口并存时按 Z-order 降序输出客观 `[window type=... layer=N bounds=... focused]` 窗口头，不做基于窗口面积的浮窗猜测。

## 三层架构与模块分工

```text
MCP Client ──▶ tools.ts (5 顶层工具 + guidance.ts)
                  │
                  ├── preflight / landing ──▶ SessionManager + MapCache
                  └── tea_run_code / tea_reset ──▶ ReplManager ◀──IPC──▶ worker (env: {}, node:vm)
                                                       │
                                                       ▼
                                                   TeaKernel (kernel.ts)
                                                       │
                                      ┌────────────────┼────────────────┐
                                      ▼                ▼                ▼
                               observation/vision  timeline/clock   map/engine
                                      │                │
                                      └──────▶ DeviceProvider (device/types.ts)
                                                       │
                      ┌────────────────────────────────┼───────────────────────────────┐
                      ▼                                ▼                               ▼
      AndroidProvider (HTTP + ADB) ◀──▶ Helper APK   IosSimulatorProvider (simctl + HTTP)   IosDeviceProvider (devicectl + resigner + usbmuxd + HTTP)
                                                       └───────────────┬───────────────┘
                                                                       ▼
                                                          apps/ios-helper/ (XCTest)
```

| 模块 | 职责 |
|---|---|
| `main.ts` / `mcp.ts` | `main.ts` 通过官方 SDK v2 `serveStdio` 提供双时代（`2026-07-28` + `2025` 兼容）stdio 入口、按 `Error` 实例去重的 `serveStdio({ onerror })` + `server.server.onerror` stderr 错误上报与 `SIGINT`/`SIGTERM`/EOF 清理；`mcp.ts` 装配官方 `McpServer`（`SERVER_INFO`、`capabilities.tools.listChanged=false`、静态 `tools/list` 与 `server/discover` 的 `cacheHints`、`SERVER_INSTRUCTIONS <= 600 chars`）、仅绑定 `tea_run_code` 的 SEP-2577 兼容遗留 `roots/list` 取消安全一次性回退（`ctx.mcpReq.envelope` 短路 + `ctx.mcpReq.send`）与 `server.server.onclose -> tea.dispose()` 生命周期绑定 |
| `tools.ts` / `params.ts` | 5 顶层工具通过官方 `McpServer.registerTool` 经 `toPortableMcpSchema`（Standard Schema v1 包装）绑定 Zod v4：`tools/list` 仅对外输出便携核心 JSON Schema 子集（不含 `$schema` 与 `minLength`/`minimum`/`maximum`，约束写入字段 `description` 以兼容 DSH PTC 等严苛 Schema 编译器；0 参 `tea_reset` 省略 `inputSchema`，统一纯 `content[]` 返回标准，无 `outputSchema` / `structuredContent`），`tools/call` 仍由原 Zod v4 执行完整运行时强校验；含 3 值 `PlatformSchema`（`["android", "ios-simulator", "ios-device"]`）、共享 `validateOpenUrl`、`tea_get_api_reference({ platform? })` 三态路由、严格 camelCase + `assertAllowedKeys` 白名单校验与 `ctx.mcpReq.signal` 取消透传 |
| `abort.ts` | 统一合并请求/会话/超时 `AbortSignal` 及共享 `abortableSleep`，驱动排队与异步操作取消 |
| `guidance.ts` | `SERVER_INSTRUCTIONS` 与平台感知的 `buildApiReference(server, platform, { requestedPlatform? })`（维护 `"android" \| "ios-simulator" \| "ios-device"` 规范，其中 iOS 双变体经共享 `buildIosPlatformSection` 单一真源生成并独立陈述自身边界、不与 Android 对比；含 `hasJevService()` 视觉段与跨平台/跨变体不一致提醒） |
| `kernel.ts` | 宿主侧唯一执行内核 `TeaKernel`，封装全部 18 个异步 `tea.*` 方法（按 `provider.capabilities()` 动态校验 `supportedKeys` / `supportsAppEntry` / `supportsInputAppend` 并透传 `ActionResult.warning`、统一 `swipe`、`waitTransient`、`fastFindByImage`、`setClipboard`、`openUrl`、带 `count` 的 `pressKey`、`uiTree` 500ms 最小间隔节流与落盘、经 `foregroundField`/`currentForegroundField` 按平台返回 `page`/`currentPage` 或 `app`/`currentApp`、严格 camelCase 白名单校验与统一错误码）、单轮调用记录（`calls`/`inFlightCalls`）与 Run 级收尾（`finalizeRun` 拉取并去重 `scope.deviceEvents`，非触设备轮次零 I/O 排空被动事件，收集 `crashes`/`anrs`/`watchdogs`/`userInteractionCount`） |
| `tree-parser.ts` | 紧凑树解析单一真源（`TREE_PARSER_JS_SOURCE` 与类型化 `parseCompactTree`），供 Worker `parseTree(...)` 与 `TeaKernel` 复用，将 `"ios" \| "ios-simulator" \| "ios-device"` 统一归入 iOS 解析分支并保留 `.parent`/`.children`/`.depth` 层级、非可枚举 `parent`、`.windows`（`type`/`layer`/`bounds`/`focused`）、`.bounds`、可选 `.rotation`（未知时省略）、方向性 `.clippedEdges`、通用 `.appId`/`.label`/`.text`/`.id`/`.hint`、平台扩展字段（Android `.clickable`/`.longClickable`/`.checkable`/`.focusable`/`.inputType`；iOS `.value` 且不附加 Android 字段）与 `.find`/`.filter` |
| `repl/transpile.ts` | 用 TypeScript Compiler API 校验语法、擦除类型并重写顶层绑定以支持跨轮 `const` 重声明与断点状态保留 |
| `repl/worker-source.ts` | `env: {}` 隔离子进程源码，`node:vm` 禁用 `eval`/`Function`，提供全局异步 `tea.*`、同步全局 `parseTree(...)`（兼容 `"android" \| "ios" \| "ios-simulator" \| "ios-device"`）、受控 `setTimeout`/`clearTimeout`、带时间戳的 `inspect(...)`（对齐 CUA：字符串原样、其他值无上限 `util.inspect`，依托内部 `WeakMap` 与冻结 `ScreenshotHandle` 原型 `[util.inspect.custom]` 递归识别直接或嵌套截图句柄，通过结构化 `{ text, images }` IPC 回传，不向脚本暴露内部图像 ID、无魔数标记/正则）与等同文字 `inspect` 的 `console.*` |
| `repl/manager.ts` | 串行执行代码、硬超时 `SIGKILL`、流式收集 Worker 发回的 `inspect`/`console.*` 结构化输出（`{ text, images }`），在 `buildRunResponse()` 中按 `session.clockOffsetMs` 对齐宿主时间戳，将脚本调用记录（`calls`/`inFlightCalls`，含 `[warning: ...]`）、`inspect`/`console.*` 与 `scope.deviceEvents` 归并渲染为统一 `timeline:`（`status` / `error` + `timeline` + `<system-reminder>`），按 `images` 从 `Session.issuedShots` 异步读盘并在对应 `inspect` 行后内联插入去重图片块 |
| `server.ts` / `session.ts` | 组合服务、会话生命周期、`SessionManager` 通过 `DeviceProvider` 抽象（`createDefaultProvider` 路由 `"android"` / `"ios-simulator"` / `"ios-device"`，支持注入 `providerFactory`）与具体平台解耦；`start()` 必须 `await prev.close()` 等待旧会话 `dispose()` 完成后再调用新 `provider.prepare()`（并提供 `stopAsync()` 供 `landing` 零竞态销毁）；持久化 `readonly setupNotes: readonly string[]`、`issuedShots` 会话级截图白名单、操作串行化、`clockOffsetMs` 设备时钟校准、`currentPage`（`string \| null`）/`eventBaselinePage` 隔离与事件轮询（含 `CrashReport`/`AnrReport`/`WatchdogReport` 落盘） |
| `device/types.ts` / `device/helper-http.ts` / `device/setup.ts` / `device/android.ts` / `device/android-input-monitor.ts` / `device/ios/` | `device/types.ts` 定义 `TARGET_PLATFORMS = ["android", "ios-simulator", "ios-device"]`、`OsFamily = "android" \| "ios"`、`platformOsFamily()` / `isIosPlatform()` / `normalizeOsFamily()`、平台中立 `DeviceProvider`、`PlatformCapabilities`、`PrepareResult`（含可选 `setupNotes?: string[]`）、`helperSetupRequiredError` / 统一准备命令常量、精简 `Connection`（`refreshing` 下沉至 `AndroidConnection`）、`TransientWaitResult` 与诊断报告类型；`device/helper-http.ts` 集中 `computePerformBudgetMs`、`parseScreenshotResponse` 与错误/取消解析；`device/setup.ts` 收口三端 Helper 准备引擎（供 `skills/tea/scripts/setup-helper.mjs` 调用）；`device/android.ts` + `device/android-input-monitor.ts` 实现 `AndroidProvider`；`device/ios/` 拆分为 `index.ts`、`process.ts`、`jpeg.ts`、`helper-client.ts`（封装 16 条路由与设备时钟读取）、`ips.ts`（`IpsDiagnosticsScanner` 参数化 `expectedPlatformCode: 7 \| 2`）、`simulator-build.ts`、`simulator-provider.ts`（`IosSimulatorProvider`）与 `device/ios/device/` 真机专属层（`resigner.ts` 零编译由内向外重签、`usbmuxd.ts` 纯 Node.js `/var/run/usbmuxd` 转发、`devicectl.ts` 临时 `--json-output` 封装、`device-provider.ts` `IosDeviceProvider`） |
| `observation.ts` | 仅记录当前显示几何尺寸 `geometry: { width, height }`，供坐标点击、统一滑动与视觉定位守卫 |
| `text.ts` | 平台中立 `portablePattern` 正则转译、`truncateChars` 与紧凑树头部尺寸提取（`parseCompactTreeDimensions`） |
| `timeline.ts` | `TimelineBuffer` 保存原始设备事件，经双通道 `mergeAndDedupe()` 过滤当前页及本会话见过的页面 `window_changed` 回声并做 1.5s 同内容去重（不设条数上限），配合运行级统一时间线排序与格式化 |
| `execution.ts` | `HOLD_MS`、`pageHeader`、`foregroundField` 与 `currentForegroundField` 公共常量/格式化辅助 |
| `failure.ts` | 平台中立错误码目录（含 `helper_setup_required`、`set_text_rejected`、`clipboard_failed`、`key_failed`、`unsupported_key`、`device_locked`、`device_not_paired`、`developer_mode_disabled`、`signing_identity_missing`、`display_metrics_unavailable`）与恢复指引 |
| `vision.ts` / `jev/` | 纯视觉元素定位（`tea.fastFindByImage`）、`ScreenshotHandle` 校验、`locate` 点击目标提取与脱敏诊断错误映射 |
| `map/` | 两层 App Map（`Page -> Page` 主干 + `Page -> Feature` 单向叶子）、YAML/溯源（`updated_at`/`source_run`）/拓扑审计与 BFS 寻路（`map/cache.ts` 经 `normalizeOsFamily` 让 `ios-simulator` 与 `ios-device` 共享 `projects/<name>-ios/` 档案，返回内部 `MapHandlerResult`） |

## 观察纯洁性、多树读取与坐标几何守卫

- **观察绝不污染事件流**：`tea.uiTree()`、`tea.screenshot()` 仅通过 `session.observePage()` 更新实时 `currentPage` 和 `ObservationState.geometry`，既不轮询 logcat 也不篡改 `session.eventBaselinePage`。`findElements` 不再重复轮询 `provider.page()`，直接复用当前 `session.currentPage`。设备端 `dumpsys` 页面探测只执行单次按 API 级别过滤的 `dumpsys window displays/windows | grep -E ...`，无焦点时直接返回 `null`。
- **结构化层级树解析、落盘与节流**：每次 `tea.uiTree()` 自动落盘至 `runs/<id>/trees/NNNN-uitree.txt` 并返回 `{ page, tree, savedPath }`；会话级保持相邻两次 `uiTree()` 至少 500ms 间隔（动作不清零，不足时自动等待剩余时间且可取消、不报错，并在时间线标注 `delayed X.Xs by uiTree throttle`、通过 `<system-reminder>` 提醒最小间隔与等待时长、`trace.jsonl` 记录 `delayed_ms`）。全局同步 `parseTree(treeOrResult)` 在 Worker 本地解析紧凑树，保留 `.parent`/`.children`/`.depth` 树结构（不扁平化）、`.windows`（多窗口时按 Z-order 降序输出，含 `type`/`layer`/`bounds`/`focused`）、`.bounds`、`.clippedEdges`、标志位与 `.find`/`.filter`，便于脚本在内存筛选后仅 `inspect` 所需结果，不触发事件轮询或打乱时间线基线。
- **统一 Run 级时间线**：`KernelRunScope` 记录本轮全部设备/观察类 `tea.*` 调用（除 `getCapabilities`、`listApps`、`map.*` 外，含 `calls`/`inFlightCalls` 耗时、结果/路径摘要与可选 `warning`）与收尾后的 `scope.deviceEvents`；`TimelineBuffer` 仅保存原始设备事件（`page_changed`、`window_changed`、`toast`、`notification`、`keyboard_shown`/`keyboard_hidden`、`crash`、`anr`、`watchdog`、`process_died` 等），在 `mergeAndDedupe()` 阶段过滤当前页及本会话见过的页面自身 `window_changed` 回声并执行 1.5s 同内容去重。脚本期间的 `inspect` / `console.*` 输出经结构化 `{ text, images }` IPC 流式收集在 `ReplManager`；脚本结束先由 `TeaKernel.finalizeRun()` 使用 `eventBaselinePage` 拉取并去重写入 `scope.deviceEvents`，再由 `ReplManager.buildRunResponse()` 按 `session.clockOffsetMs` 对齐宿主 `Date.now()` 时间戳，将 `calls`、流式 `inspect`/`console.*` 与 `scope.deviceEvents` 全量归并渲染为唯一 `timeline:`（不设条数上限）。
- **坐标点击几何守卫**：`tea.click([x, y] | { x, y, ... } | locateResult)` 均透传期望分辨率 `expected_width` / `expected_height`；若点击瞬间发生旋转或分辨率变化，Helper 返回 `screen_geometry_changed` 并拒绝下发；定位缺席或被拒时在本端直接报 `vision_target_not_found`。

## 安全隔离与单标准图像管线

- `tea-repl-worker` 通过 `spawn(..., { env: {} })` 启动，宿主机所有环境变量（包括 `JEV_API_KEY`、`PATH` 等）对用户脚本完全不可见；脚本无 `fs`/`process`/`require` 访问权。
- `tea.screenshot()` 将实拍截图保存至 `runs/<id>/shots/` 并在 `Session.issuedShots` 登记合法句柄；Worker 侧通过内部 `WeakMap` 绑定图像 ID，仅向用户脚本返回冻结原型的轻量 `ScreenshotHandle`（`{ page, width, height, format, savedPath? }`，不向脚本暴露内部图像 ID 字段）。`inspect(...)` 对齐 CUA 机制，依托冻结 `ScreenshotHandle` 原型上的 `[util.inspect.custom]` 与 `WeakMap` 递归识别直接或嵌套在数组、对象、`Map`、`Set` 中的句柄，并通过结构化 `{ text, images }` IPC 回传（无魔数标记或正则解析）；`tea.fastFindByImage()` 与 `ReplManager.buildRunResponse()` 统一从 `Session.issuedShots` 白名单按需异步读盘（支持跨轮复用并拒绝伪造句柄，单图读盘失败如实记 `[image unavailable: ...]` 不抛异常）。
- **全仓单一 MCP 返回标准**：全部 5 个工具均不声明 `outputSchema` 且不返回 `structuredContent`（兼容 Codex `#10334`、Claude Code、OpenCode、Antigravity 与 DSH）。`tea_run_code` 返回值仅含 `status`（及报错时的 `error:`）、`timeline:` 与按需尾部 `<system-reminder>` 三部分；`inspect(...)` 与 `console.*` 按调用时刻并入 `timeline:`，遇到截图句柄时在行内标记 `[image N: runs/<id>/shots/NNNN-screenshot.jpg]`，并在 `content[]` 中于该行处切分、紧跟其后内联插入纯 `image` 块（单轮按 `imageId` 自动去重）。

## 会话生命周期、审计门禁与恢复

1. `preflight`：按 `platform`（`PlatformSchema` 支持 `"android" | "ios-simulator" | "ios-device"`）由 `SessionManager.start()` 先 `await` 旧会话 `dispose()` 完成再调用 `provider.prepare(device)` 锚定设备并执行**轻量就绪校验 + 拉起已装 Helper + 握手**（绝不在 `preflight` 内隐式编译、重签或装包；缺包/未构建/未重签/版本不一致时三端统一返回 `helper_setup_required` 并引导运行 `skills/tea/scripts/setup-helper.mjs`——底层唯一真源 `device/setup.ts`——完成带实时进度的构建/重签/安装后再重试。就绪后：Android 侧启用无障碍、建隧道、读取 `/ping.sdk_int` 与应用列表权限检查，非致命权限异常写入 `PrepareResult.warnings`；`ios-simulator` 侧校验唯一已启动模拟器、已缓存 `.xctestrun` 与已装 Runner 后拉起 `xcodebuild test-without-building`；`ios-device` 侧校验配对/开发者模式/锁屏状态、只读核对重签缓存与设备已装状态后按 `osMajorVersion` 确定性选择 `devicectl` 或零编译 `.xctestrun` 拉起 Runner、建立纯 Node.js `usbmuxd` 转发并读取设备真实 `now_epoch_ms`）、创建 `runs/<date>-<hex>/`（含 `trace.jsonl`、`shots/`、`trees/`、`logs/`）并写入 `session_start`（附带 `platform`、可选 `setup_notes` 与脱敏配置状态 `vision_config_status`），返回精简会话信息、路径、警告、原样透出的 `setupNotes` 与 `<system-reminder>`（不再拼接 API 手册）；若视觉定位配置未完整就绪，在 `<system-reminder>` 与 `warnings` 中明确提醒当前会话请勿调用 `tea.fastFindByImage()`。若替换了未关闭的残留会话，将旧会话记为 `session_end(replaced)`、保留其运行目录记录、重设 REPL 变量，并同时在 `warnings` 与 `<system-reminder>` 中明确告知。若仅跑过离线 `tea.map.*`、无残留会话，保留离线 REPL 状态。
2. `tea_get_api_reference`：支持三态调用——存在活跃会话时返回会话平台文档（传入不同 `platform` 含 `ios-simulator` ↔ `ios-device` 时附带不一致提醒并写入 `trace.jsonl`）；无会话时传 `platform`（`"android" | "ios-simulator" | "ios-device"`）返回对应平台文档；无会话且未传 `platform` 返回 `[invalid_argument]`。返回精简 `tea.*` 签名、参数范围、Worker 辅助、平台差异与错误恢复速查表。
3. `tea_run_code` 收尾：先由 `TeaKernel.finalizeRun()` 拉取并去重设备事件写入 `scope.deviceEvents`（若本轮未触设备但存在活跃会话，也零 I/O 排空被动缓存事件如 Android 人工输入），再由 `ReplManager.buildRunResponse()` 按 `session.clockOffsetMs` 对齐宿主 `Date.now()` 时间戳，汇总本轮调用记录（`calls`/`inFlightCalls`）、流式收集的 `inspect`/`console.*` 输出与 `scope.deviceEvents` 并渲染全量 `timeline:`，仅在命中新 `crash`/`anr`/`watchdog`、`user_interaction`、`uiTree` 节流或 Worker 被清（`replState === "cleared"`）时在尾部注入 `<system-reminder>`；`ReplManager` 与 `TeaKernel` 将 `run_code_start`、18 个 `tea.*` 方法（含 `uiTree` 节流时的 `delayed_ms`）、全部设备 `event`（含模型时间线过滤掉的页面自身窗口与回声事件）与 `run_code_end` 全链路落盘至 `trace.jsonl`。
4. `landing`：纯设备会话收尾工具（与 `check_notes.py` 文档格式校验完全解耦）：通知设备侧收尾、拉取尾部事件、记入精简 `session_end`、**保留 `runs/<id>/` 全量运行记录**、`await server.sessions.stopAsync()` 等待设备侧 `dispose()` 彻底关闭会话并销毁 REPL Worker，返回 `run_id`、`started_at`、`ended_at`、`duration_s`、`goal`、产物路径（含 `shots_dir`、`trees_dir`、`logs_dir`）与附带归档系统家族 `platform=${platformOsFamily(session.platform)}`（`android` / `ios`）的收尾提醒。同时 `KernelRunScope` 绑定原 `Session` 与 `AbortController`（合并 `Session.closeSignal`），超时/`tea_reset`/关账立即中止主进程等待与设备请求并阻断终态后写 `trace.jsonl`。
