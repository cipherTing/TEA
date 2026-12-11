# 仓库结构

## 当前实际结构

```text
TEA/
├─ package.json                # npm workspaces 根配置（Node.js 22+ ESM, TypeScript strict, Vitest）
├─ mcp_server/src/
│  ├─ main.ts                  # `tea-mcp` bin stdio 启动入口（官方 SDK v2 `serveStdio` 双时代入口与退出清理）
│  ├─ mcp.ts                   # 官方 MCP SDK v2 `McpServer` 装配、5 工具注册、`SERVER_INSTRUCTIONS` 与连接关闭/遗留 roots 处理
│  ├─ abort.ts                 # AbortSignal 合并、AsyncLocalStorage 当前请求信号与共享 abortableSleep
│  ├─ tools.ts / params.ts     # 5 个顶层 MCP 工具声明式 `registerTool`（Zod v4 Standard Schema、纯 content[] 返回）、3 值 PlatformSchema（android/ios-simulator/ios-device）、共享 validateOpenUrl 与严格 camelCase 白名单校验
│  ├─ guidance.ts              # <=600 chars SERVER_INSTRUCTIONS 与平台感知的 tea_get_api_reference 生成器（ios-simulator / ios-device 共享单一真源分段）
│  ├─ kernel.ts                # 主进程单一真值执行内核 TeaKernel（19 个 tea.* 异步方法：18 个通用含纯已聚焦 typeText + iOS 专属零参数 isAccessibilityReady；click(selector) 默认 0ms 上限 500ms 等待、openApp/pressKey 对象形态拒绝多余第二参数、动态 capabilities 校验、透传 Helper SimpleResponse.warning 至 ActionResult.warning、统一 swipe、waitTransient、fastFindByImage、uiTree 原子单次抓树 + 500ms 节流与落盘、iOS pendingLaunchAppId 透传与 app_not_ready 拦截等）
│  ├─ repl/
│  │  ├─ transpile.ts          # TS 语法校验/类型擦除 + 持久顶层绑定重写
│  │  ├─ worker-source.ts      # env: {} 隔离子进程（node:vm、禁 eval/Function、global tea/parseTree/setTimeout/inspect/console）
│  │  └─ manager.ts            # Worker 调度、超时 SIGKILL、Run 级 timeline 渲染（含动作 warning、连续 isAccessibilityReady ready=false 轮询折叠、inspect 附图按需读盘内联插块）与 <system-reminder>
│  ├─ server.ts / session.ts   # 服务状态组合、SessionManager（DeviceProvider 工厂解耦、start() 串行 await prev.close() 与 stopAsync()）、issuedShots 句柄白名单、iOS pendingLaunchAppId 跟踪、clockOffsetMs 校准、currentPage/eventBaselinePage 隔离与诊断日志落盘
│  ├─ device/                  # 平台中立 DeviceProvider 契约与平台适配实现
│  │  ├─ types.ts              # TARGET_PLATFORMS (3 值)、OsFamily (android/ios)、platformOsFamily/isIosPlatform/normalizeOsFamily、TreeCaptureResult/normalizeTreeResult、Connection（可选 token，仅 AndroidConnection 必选）
│  │  ├─ helper-http.ts        # 共享 Helper HTTP 错误解析、computePerformBudgetMs（默认等待 0ms，Android 基线 6000ms / iOS 基线 10_000ms）与 parseScreenshotResponse
│  │  ├─ setup.ts              # 三端统一 Helper 准备引擎（Android APK 安装/升级、iOS Simulator 构建与预装、iOS Device `--force` 重编/重签与装机，供 setup-helper.mjs 调用）
│  │  ├─ android.ts / android-input-monitor.ts  # AndroidProvider（HTTP + X-Tea-Token + ADB + 后台只读人工输入采集 + dispose() 清理 adb forward）
│  │  └─ ios/                  # 高内聚 iOS Provider 模块群
│  │     ├─ index.ts           # 统一导出 IosSimulatorProvider、IosDeviceProvider 与共享类型
│  │     ├─ process.ts         # 子进程/端口/JSON 解析与异步 terminateRunner（SIGTERM -> 2s -> SIGKILL 等待彻底退出）
│  │     ├─ jpeg.ts            # JPEG SOF 像素尺寸解析
│  │     ├─ helper-client.ts   # 共享 iOS Helper HTTP 客户端（17 条路由，无 Token 环回协议，校验 /ping service==="tea-helper"，选择器/手势 10_000ms HTTP 预算基线，含 GET /accessibility_ready 与 target_app 透传、`GET /tree` `X-Tea-Active-App` 原子头解析与设备真实时钟读取）
│  │     ├─ ips.ts             # 参数化 .ips Crash/Watchdog 扫描器（Simulator platform=7 / Device platform=2）
│  │     ├─ simulator-build.ts # iOS Simulator 源码哈希缓存构建管理（与 build-simulator.sh 字节对齐，含 .h/.m、TeaHelper.xcodeproj/project.pbxproj、TeaHelperUITests.xcscheme 与 ensure-wda.sh）
│  │     ├─ simulator-provider.ts # IosSimulatorProvider（platform = "ios-simulator"，启动前 simctl terminate 清理旧 Runner，dispose() 幂等守卫 + await terminateRunner）
│  │     └─ device/            # iOS 真机专属层（零编译重签 + 纯 Node.js usbmuxd + devicectl）
│  │        ├─ resigner.ts     # .mobileprovision 解析、有效证书筛选、具体 Bundle ID 推导（默认 dev.tea.helper.uitests.xctrunner）与保留内嵌 WebDriverAgentLib.framework 的由内向外 codesign 重签缓存
│  │        ├─ usbmuxd.ts      # 纯 Node.js /var/run/usbmuxd plist v1 本地端口转发（USB 优先、htons、粘包无损透传）
│  │        ├─ devicectl.ts    # xcrun devicectl 封装（临时 --json-output、锁屏检查、装包/启停、残留 Runner 进程清理、系统崩溃日志拉取）
│  │        └─ device-provider.ts # IosDeviceProvider（platform = "ios-device"，无 Token 环回协议、启动前残留 Runner 清理、dispose() 异步等待退出与 iOS 27+ 零编译双重 keepNever xctestrun 派发）
│  ├─ observation.ts           # 轻量最新观察尺寸 geometry（用于坐标/滑动/视觉几何守卫）
│  ├─ text.ts                  # portablePattern 正则转译、truncateChars 与树头尺寸解析
│  ├─ tree-parser.ts           # 紧凑树解析单一真源（将 ios/ios-simulator/ios-device 归入 iOS 分支、多窗口 [window ...]、可选 rotation、app-id/label/value 解析）
│  ├─ timeline.ts              # 双通道设备事件 mergeAndDedupe（过滤页面自身 window_changed 回声、无条数上限）与运行级时间线渲染
│  ├─ execution.ts             # HOLD_MS、pageHeader、foregroundField 与 currentForegroundField 公共辅助
│  ├─ failure.ts               # 平台中立错误码目录（含 helper_setup_required、app_not_ready、timeout、bad_request、interrupted、set_text_failed、unsupported_key、device_locked 等）与 next: 恢复指引单一真源
│  ├─ run-dir.ts               # 当前工作目录 runs/<id>/（trace.jsonl、shots/、trees/、logs/ 含 crash/anr/watchdog）持久化留痕管理
│  ├─ vision.ts                # `tea.fastFindByImage` 参数校验、`ScreenshotHandle` 校验与 `locate` 点击参数提取
│  ├─ jev/                     # 视觉定位配置诊断（`JEV_*`）、脱敏错因映射、`JevService.locate` 与内置 `adapter/`（`@typesafe-ai/sdk` / `@openrouter/sdk` 兼容层）
│  ├─ map/                     # App Map 解析、增量缓存（cache.ts 经 normalizeOsFamily 让 ios-simulator/ios-device 共享 -ios 档案）、Page/Feature 两层图谱、溯源校验与 BFS 路由
│  └─ config.ts / reply.ts
├─ apps/android-helper/        # 无头原生 Android Helper APK（纯 Framework SDK + Ktor CIO，零 AndroidX/Compose，service.findFocus(FOCUS_INPUT) 多窗口焦点纯已聚焦 /text、IME Z 层级遮挡修正、click 默认 0ms 上限 500ms、BAD_REQUEST->400、同边界幽灵节点去重与多匹配告警、多窗口 Z-order、方向性 clipped/off-screen 与单元测试）
├─ apps/ios-helper/            # iOS Helper（TeaHelper，支持模拟器与真机，通过 scripts/ensure-wda.sh 按需拉取缓存并内嵌 WebDriverAgentLib.framework 作为底层核心引擎，TEA 仅保留无 Token 环回 HTTP/串行壳、TeaIosCore 格式化/匹配/事件层与 app_not_ready 守卫，不启动 FBWebServer）
│  ├─ Packages/TeaIosCore/     # 纯 Swift 核心包（ProtocolModels、CompactTreeFormatter、OrientationGeometry、SafeAreaGeometry、WindowPartitioner、OcclusionChecker、TransientEventBuffer、PointerGesturePlanner、SnapshotPolicy、SelectorMatcher、HttpRequestParser、XCTIssueCollector 及单元测试）
│  ├─ Host/                    # 最小宿主 App 目标（TeaHelperHost，dev.tea.helper.host，显示名 TEA Helper）
│  ├─ Runner/                  # 轻量 XCTest 无 Token 环回 HTTP 协议壳与 WDA 门面（LoopbackHttpServer、TeaHelperUITests.swift、XCTestDriver、SnapshotEngine、AppAndAlertObserver、DeviceMediaAndSystem、WDABridge.h/.m 与 TeaHelperUITests-Bridging-Header.h）
│  ├─ TeaHelper.xcodeproj/     # Xcode 工程配置（Target TeaHelperHost / TeaHelperUITests，Scheme TeaHelperUITests.xcscheme 设双重 keepNever，通过 gitignored 符号链接 build/WebDriverAgent 链接并内嵌 WebDriverAgentLib.framework）
│  └─ scripts/                 # ensure-wda.sh（固定版本 WDA 拉取缓存）、build-simulator.sh（模拟器）与 build-device-unsigned.sh（未签名 arm64 TeaHelper-unsigned-arm64.ipa 打包）
├─ docs/development/
├─ docs/research/
├─ tests/                      # Skill 脚本 Python 单元测试（test_check_notes.py）
├─ skills/                     # 面向 TEA 使用者的交付 Skill
│  ├─ tea/                     # 测试执行、tea_run_code 编排、主动探测与结果交付（档案维护引用 tea-archive）
│  └─ tea-archive/             # 独立 App 档案建档、维护、整理与 check_notes.py 自检脚本
└─ .agents/skills/             # 仓库维护用 Skill
   ├─ pre-commit-audit/        # 提交前深度审查与敏感信息防泄漏流程
   ├─ release-checklist/       # 发版前检查清单与发后验收流程
   └─ wikilink/                # 通用 Obsidian Wikilink 用法
```

## 分层

完整职责、安全边界、数据流和错误处理见 [执行框架](architecture.md)。工具与 `TeaKernel` 仅通过 `device/types.ts` 定义的 `DeviceProvider` 契约及 `SessionManager` 注入的适配实现（`AndroidProvider` `device/android.ts`、`IosSimulatorProvider` `device/ios/simulator-provider.ts` 与 `IosDeviceProvider` `device/ios/device/device-provider.ts`，对外 MCP `PlatformSchema` 暴露 `["android", "ios-simulator", "ios-device"]`）操作设备；`tea-repl-worker` 子进程不持有宿主机 `env` 也不直触文件系统，所有特权/设备 IO 全部通过 IPC 回宿主机 `TeaKernel` 执行。

根目录通过 npm workspaces 管理单一发版包 `mcp_server/`（`tea-mcp`）。

`skills/tea/` 保存测试执行 Skill（`SKILL.md`、`references/test-results.md` 与三端 Helper 准备脚本 `scripts/setup-helper.mjs`）；`skills/tea-archive/` 保存独立的档案建档与整理 Skill（`SKILL.md`、`references/app-map.md`、`references/examples.md` 与 `scripts/check_notes.py`），`tea` 通过相对路径直接引用 `tea-archive`，零重复定义。

工作目录根下的 `projects/` 和 `runs/` 同级。`projects/<项目名>-<platform>/`（目录名按系统家族必须以 `-android` 或 `-ios` 结尾，`ios-simulator` 与 `ios-device` 共享 `-ios` 档案）保存应用概览（`index.md`）、页面主干（`pages/`）、页面依附功能（`features/`）、截图副本（`screenshots/`）与应用级通用笔记（`notes/general.md`）。`runs/<run_id>/` 保存本轮 `trace.jsonl`、实拍截图 `shots/`、界面树快照 `trees/`、诊断日志 `logs/`（如 crash / ANR / watchdog）及交付报告 `result.md`（其 YAML `platform` 同样按系统家族填写 `android` 或 `ios`）。

## 尚未建立

- MCP ↔ Helper 协议的单一来源定义文件（当前 TypeScript 侧与 Android Kotlin / iOS Swift 侧各自维护类型，两边靠人工对齐，见 `helper-protocol.md`）。
