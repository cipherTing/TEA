# 仓库结构

## 当前实际结构

```text
TEA/
├─ package.json                # npm workspaces 根配置（Node.js 22+ ESM, TypeScript strict, Vitest）
├─ mcp_server/src/
│  ├─ main.ts                  # `tea-mcp` bin stdio 启动入口（官方 SDK v2 `serveStdio` 双时代入口与退出清理）
│  ├─ mcp.ts                   # 官方 MCP SDK v2 `McpServer` 装配、5 工具注册、`SERVER_INSTRUCTIONS` 与连接关闭/遗留 roots 处理
│  ├─ abort.ts                 # AbortSignal 合并与取消辅助（含 AsyncLocalStorage 当前请求信号）
│  ├─ tools.ts / params.ts     # 5 个顶层 MCP 工具声明式 `registerTool`（Zod v4 Standard Schema、纯 content[] 返回）、严格 camelCase 白名单校验与平台中立 Schema
│  ├─ guidance.ts              # <=600 chars SERVER_INSTRUCTIONS 与平台感知的 tea_get_api_reference 生成器
│  ├─ kernel.ts                # 主进程单一真值执行内核 TeaKernel（18 个 tea.* 异步方法：动态 capabilities 校验、ActionResult.warning、统一 swipe、waitTransient、fastFindByImage、uiTree 500ms 节流与落盘等）
│  ├─ repl/
│  │  ├─ transpile.ts          # TS 语法校验/类型擦除 + 持久顶层绑定重写
│  │  ├─ worker-source.ts      # env: {} 隔离子进程（node:vm、禁 eval/Function、global tea/parseTree/setTimeout/inspect/console）
│  │  └─ manager.ts            # Worker 调度、超时 SIGKILL、Run 级 timeline 渲染（inspect 附图按需读盘内联插块）与 <system-reminder>
│  ├─ server.ts / session.ts   # 服务状态组合、SessionManager（DeviceProvider 工厂解耦）、issuedShots 句柄白名单、clockOffsetMs 校准、currentPage/eventBaselinePage 隔离与诊断日志落盘
│  ├─ device/                  # 平台中立 DeviceProvider 契约与平台适配实现（types.ts / helper-http.ts / android.ts / android-input-monitor.ts / ios-simulator.ts）
│  ├─ observation.ts           # 轻量最新观察尺寸 geometry（用于坐标/滑动/视觉几何守卫）
│  ├─ text.ts                  # portablePattern 正则转译、truncateChars 与树头尺寸解析
│  ├─ tree-parser.ts           # 紧凑树解析单一真源（按平台分叉、多窗口 [window ...]、可选 rotation、app-id/label/value 解析）
│  ├─ timeline.ts              # 双通道设备事件 mergeAndDedupe（过滤页面自身 window_changed 回声、无条数上限）与运行级时间线渲染
│  ├─ execution.ts             # HOLD_MS、pageHeader 与 foregroundHeader 公共辅助
│  ├─ failure.ts               # 平台中立错误码目录（含 unsupported_key）与精确恢复建议
│  ├─ run-dir.ts               # 当前工作目录 runs/<id>/（trace.jsonl、shots/、trees/、logs/ 含 crash/anr/watchdog）持久化留痕管理
│  ├─ vision.ts                # `tea.fastFindByImage` 参数校验、`ScreenshotHandle` 校验与 `locate` 点击参数提取
│  ├─ jev/                     # 视觉定位配置诊断（`JEV_*`）、脱敏错因映射、`JevService.locate` 与内置 `adapter/`（`@typesafe-ai/sdk` / `@openrouter/sdk` 兼容层）
│  ├─ map/                     # App Map 解析、增量缓存、Page/Feature 两层图谱、溯源校验与 BFS 路由
│  └─ config.ts / reply.ts
├─ apps/android-helper/        # 无头原生 Android Helper APK（纯 Framework SDK + Ktor CIO，零 AndroidX/Compose，多窗口 Z-order、方向性 clipped/off-screen 与单元测试）
├─ apps/ios-helper/            # 无头 iOS Simulator Helper（Packages/TeaIosCore 纯 Swift 包、Host/、Runner/ XCTest HTTP 驱动、TeaIosHelper.xcodeproj、scripts/build-simulator.sh）
├─ docs/development/
├─ docs/research/
├─ tests/                      # Skill 脚本 Python 单元测试（test_check_notes.py）
├─ skills/                     # 面向 TEA 使用者的交付 Skill
│  ├─ tea/                     # 测试执行、tea_run_code 编排、主动探测与结果交付（档案维护引用 tea-archive）
│  └─ tea-archive/             # 独立 App 档案建档、维护、整理与 check_notes.py 自检脚本
└─ .agents/skills/             # 仓库维护用 Skill
   └─ wikilink/                # 通用 Obsidian Wikilink 用法
```

## 分层

完整职责、安全边界、数据流和错误处理见 [执行框架](architecture.md)。工具与 `TeaKernel` 仅通过 `device/types.ts` 定义的 `DeviceProvider` 契约及 `SessionManager` 注入的适配实现（`AndroidProvider` `device/android.ts` 与 `IosSimulatorProvider` `device/ios-simulator.ts`，对外 MCP `PlatformSchema` 暴露 `["android", "ios"]`）操作设备；`tea-repl-worker` 子进程不持有宿主机 `env` 也不直触文件系统，所有特权/设备 IO 全部通过 IPC 回宿主机 `TeaKernel` 执行。

根目录通过 npm workspaces 管理单一发版包 `mcp_server/`（`tea-mcp`）。

`skills/tea/` 保存测试执行 Skill（`SKILL.md` 与 `references/test-results.md`）；`skills/tea-archive/` 保存独立的档案建档与整理 Skill（`SKILL.md`、`references/app-map.md`、`references/examples.md` 与 `scripts/check_notes.py`），`tea` 通过相对路径直接引用 `tea-archive`，零重复定义。

工作目录根下的 `projects/` 和 `runs/` 同级。`projects/<项目名>-<platform>/`（目录名必须以 `-android` 或 `-ios` 结尾）保存应用概览（`index.md`）、页面主干（`pages/`）、页面依附功能（`features/`）、截图副本（`screenshots/`）与应用级通用笔记（`notes/general.md`）。`runs/<run_id>/` 保存本轮 `trace.jsonl`、实拍截图 `shots/`、界面树快照 `trees/`、诊断日志 `logs/`（如 crash / ANR / watchdog）及交付报告 `result.md`。

## 尚未建立

- MCP ↔ Helper 协议的单一来源定义文件（当前 TypeScript 侧与 Android Kotlin / iOS Swift 侧各自维护类型，两边靠人工对齐，见 `helper-protocol.md`）。
