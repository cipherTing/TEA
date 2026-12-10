# TEA 开发文档

> 本目录只收录**已确认的开发内容**，且以**代码实际行为**为准。建议、讨论过程、未定事项不写进来；
> 待定项集中在 `decisions.md` 末尾。讨论过程稿在 `docs/temp/`，已由根目录 `.gitignore` 排除。

## 项目一句话

TEA（Test Engineer Anything）：面向 App 的自动化测试与操作框架，首期 Android 优先。
给 Agent 用的设备驱动层 —— 观察、动手、再看、留证据，而不是给人写的脚本框架。

## 组成部分

| 部分 | 位置 | 职责 |
|---|---|---|
| TEA MCP | `mcp_server/` | 对 Agent 暴露 **5 个顶层工具**（`preflight`、`landing`、`tea_get_api_reference`、`tea_run_code`、`tea_reset`），统一纯 `content[]` 返回协议（无 `outputSchema` / `structuredContent`），内置隔离持久 TS/JS 代码运行器与 `TeaKernel` 内核（会话、观察、动作、应用生命周期、视觉定位与本地 App Map 查询） |
| 测试 APK | `apps/android-helper/` | 无头纯原生设备侧执行层（无 Activity/AndroidX/Compose/前台通知）：无障碍能力、手势、截图与紧凑树 dump（始终剔除无障碍覆盖层，默认保留全部应用窗口、弹窗、权限框、输入法与聚焦的系统面板、仅剔除未聚焦的系统窗口如常驻状态栏/导航栏，多窗口 Z-order 排序与 `[window ...]` 头、方向性 `clipped=<edges>` 与 `... off-screen <dir>` 折叠，不对外输出 `scroll=`/`scrollable`） |
| iOS Helper | `apps/ios-helper/` | 100% 自研 iOS 原生 XCTest 执行层（`Packages/TeaIosCore` 含 `WindowPartitioner`/`OcclusionChecker`/`TransientEventBuffer`/`PointerGesturePlanner`/`SnapshotPolicy`、`Host/`、模块化 `Runner/` 含 `XCTestDriver`/`EventSynthesizer`/`SnapshotEngine`/`AppAndAlertObserver`/`DeviceMediaAndSystem`、`TeaIosHelper.xcodeproj`、`scripts/build-simulator.sh` 与未签名真机打包脚本 `scripts/build-device-unsigned.sh`）：环回/USB 转发 HTTP 协议（16 条路由）、`XCAXClient_iOS` IPC 有界快照与 `accessibilityDeadline` 探测、`XCPointerEventPath` 单通道触控与文本合成、设备内 JPEG 截屏、纯派发剪贴板、URL 打开、应用终止、iOS 18+ 独立系统权限弹窗归并、锁屏检测与 `.ips` Crash/Watchdog 诊断（运行时 `PlatformSchema` 开放 `"ios-simulator"` 与 `"ios-device"`，归档层统一收口为 `-ios`） |
| Jev 集成与兼容层 | `mcp_server/src/jev/`、`vision.ts` | 内置 `adapter/` 统一适配官方 `@typesafe-ai/sdk`（`typesafe`）与 `@openrouter/sdk`（`openrouter`），负责图片缩放校验、预览头注入与 `tea.fastFindByImage` 亚秒级纯视觉元素定位（单目标快捷或 1..8 并发命名目标，复用 `ScreenshotHandle` 并直连 `tea.click`） |
| 任务目录 | `mcp_server/src/run-dir.ts` | 创建本轮任务目录，保存全链路 `trace.jsonl`、`shots/` 实拍截图、`trees/` 界面树快照与 `logs/` 崩溃/ANR/Watchdog 日志（`landing` 与会话替换均永久留存） |
| TEA Skill | `skills/tea/` | 整合开场测试方案确认门、5 工具 + `tea_run_code` 测试执行、三层观察与遇阻询问流程及结果交付（档案维护直接引用 `tea-archive`，`tea.*` 签名与编排模式由 `tea_get_api_reference` 提供单一真源） |
| TEA 档案 Skill | `skills/tea-archive/` | 独立负责 Page/Feature 两层 App 档案建档、单页 `## 测试注意` 与 `notes/general.md` 作用域分流、整理与 `check_notes.py` 自检 |

仅有一个 TypeScript / Node.js 22+ `tea-mcp` 服务（通过 `npx -y tea-mcp` / `node mcp_server/dist/main.js` 启动），Jev 视觉兼容层已内聚至 `mcp_server/src/jev/adapter/`。语义树与视觉两条路线共存，严格遵守诚实工程哲学（P0 最高优先级）；独立 `jev_mcp/` 与旧版 Rust 实现均已移除。

## 当前状态

- MCP 顶层工具：**5 个**（内含 `tea_run_code` 全局 `tea.*` 18 个异步方法，见 `mcp.md`）
- helper 协议：Android 为 HTTP over `adb forward`（18 条路由），iOS 模拟器与真机共享 HTTP 协议（分别经本地环回与纯 Node.js `/var/run/usbmuxd` 转发，16 条路由），见 `helper-protocol.md`
- 工作目录与运行配置，见 `storage.md`
- helper 侧已实现但未暴露到 MCP 的动作：`double_tap` / `drag` / `pinch`
- 调用者文档：`skills/tea/` 负责测试执行、探索与结果交付，`skills/tea-archive/` 独立负责 App 档案建档、维护与整理。地图与探索方法平台中立，执行端的已支持范围仍见 MCP 工具说明。
- 未实现：`app_state`（`openUrl` 已实现；退后台/切回通过 JS `pressKey("home") + setTimeout + openApp` 组合实现）

## 文件

| 文件 | 内容 |
|---|---|
| `architecture.md` | 执行框架的职责、数据流和失败处理 |
| `mcp.md` | MCP 工具清单：入参、默认值、返回值、行为约定 |
| `helper-protocol.md` | MCP ↔ Android APK / iOS Helper 的 HTTP 协议：鉴权、路由、错误码、截图、手势 |
| `storage.md` | 工作目录、任务文件与环境变量 |
| `repo-layout.md` | 仓库结构与分层 |
| `decisions.md` | 已确认决策、明确不做项、待做、待定 |

## 代码要求

- MCP 层与具体实现严格隔离；工具只经过平台适配层抽象。
- 使用官方 MCP TypeScript SDK v2（`@modelcontextprotocol/server` 高层 `McpServer.registerTool` + `serveStdio`，客户端测试使用 `@modelcontextprotocol/client`），不引第三方二次封装。
- 工具参数与语义平台中立；仅平台专属概念才出现平台词汇，且必须标注适用范围。

## 研究参考

长期保留的研究参考放在 `docs/research/`，与本目录的已实现开发说明分开：

- [App Map 图谱与执行设计调研](../research/app-map-graph-and-execution-design.md)：记录两层 App 地图拓扑与执行编排的调研设计背景。
- [iOS 自动化测试生态与底层技术客观调研存档](../research/ios-automation-ecosystem-survey.md)：高星活跃 iOS 自动化项目技术差异、4 条底层机制、模拟器与真机分发模式及双端无障碍差异客观记录（不含选型倾向）。
- [iOS 模拟器底层机制、分发模式与轻度界面树深度调研报告](../research/ios-deep-dive-mechanisms-distribution-tree.md)：基于 Context7 与源码核查的 Maestro、Appium/WDA、`mobile-mcp`/`devicekit-ios`、Midscene、AXe 机制实证（不含选型倾向）。
- [iOS 真机自动化架构深度剖析与评估](../research/ios-real-device-architecture-comparison.md)：深度拆解 Mobile-MCP（`mobilecli` + `devicekit-ios`）、Appium（`xcodebuild` / `devicectl` / `appium-ios-remotexpc`）及其他主流活跃真机方案的底层机制、优劣差异与 TEA 融合视角评估。
- [TEA iOS 适配对齐清单](../research/ios-alignment-tracker.md)：记录 iOS 模拟器与真机已落地共识、平台分叉边界及后期发版待议项。
- [Jev-ultrafast 的历史维护与状态回填](../research/jev-ultrafast-history.md)：记录上游源码做法与 TEA 后续候选设计，不代表短流程执行器已经实现。
- [TEA 测试 Skill 的调研依据](../research/tea-skill-sources.md)：保留工作流与 fast 使用案例的来源及改写边界。

## 调用者 Skill

面向 TEA 使用者的交付 Skill 保存在 `skills/`，分为 [TEA 自动化测试 Skill](../../skills/tea/SKILL.md)（开场确认门、测试执行、[测试结果交付](../../skills/tea/references/test-results.md) 与三端 Helper 准备脚本 [setup-helper.mjs](../../skills/tea/scripts/setup-helper.mjs)）与独立的 [TEA App 档案建档与整理 Skill（`tea-archive`）](../../skills/tea-archive/SKILL.md)（附带 [App 地图节点、连接与维护](../../skills/tea-archive/references/app-map.md)、[页面与功能档案完整示例](../../skills/tea-archive/references/examples.md) 和 [笔记自检脚本](../../skills/tea-archive/scripts/check_notes.py)）。仓库维护用的通用 `wikilink`、`pre-commit-audit` 与 `release-checklist` Skill 保留在 `.agents/skills/`，不作为交付依赖。

测试前先查当前 App 的存档，利用已有页面与路径减少重复寻找和准备。首次建档后集中确认尚缺的账号资料与初始探索范围，有明确测试目标时先补通向该目标的页面。每次测试和探索继续更新地图，测试要求与结果随运行保存。调研来源见 [调研记录](../research/tea-skill-sources.md)。
