# Agent Note: 元素查询统一在 UI 树中完成

Status: implemented

## Problem

[节点与设备端选择器的对照](../architecture/2026-12-23-ui-tree-node-selection.md)中，三条路径都能完成常规导航，但同一条正则在本地能命中，交给设备时却被拒绝。Agent 现场编写操作时，还要区分“继续操作已选节点”和“按原条件重新匹配”。把查询条件同时放在观察和动作里，容易让这两个意图混在一起。

## Decision

移除点击、区域手势和拖拽中的设备端 Selector，取代上一条记录中保留双入口的决定。Agent 在快照中选定节点，[沙箱](../../../../mcp_server/src/repl/worker-sandbox.ts)只传递原引用。[Android](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/AccessibilityActions.kt) 和 [iOS](../../../../apps/ios-helper/Runner/XCTestDriver.swift) 继续负责实时定位和执行。需要按新界面重选时，由调用者决定何时查询新树。固定区域、坐标、视觉定位和系统瞬态事件各自保留原有职责。

## Alternatives considered

**只改变推荐写法。** 可以保留设备端短等待，但仍需维护双端匹配、正则转译、锚点和多匹配默认行为。对于 Agent 按当前手册即时生成的代码，保留第二套动作语法的收益有限。

**引入统一正则引擎。** 可以缩小正则的差异，无法决定列表变化后应该操作哪一个控件。元素条件集中到本地后无需为此引入新引擎。

## Consequences

调用方可以直接传节点给区域手势和拖拽，设备不再按条件选择第一个目标。原先传入查询对象的动作会报参数错误。没有可用快照时需要多取一次树，设备端等待条件命中的能力随之移除。引用等待只针对已选控件。详见[手册](../../../../mcp_server/src/guidance.ts)和[双端动作测试](../../../../mcp_server/test/repl-kernel.test.ts)。

实测使用工作区 MCP 和原有 iOS 模拟器 Helper。传入两个标题节点拖拽后，同一列表项上移 420 像素。已离开页面的节点用于滑动时被拒绝，当前列表位置未变。新 Helper 的构建与单测独立验证。

**后续决策。** 双端定时控件试验复现了漏检。[按条件等待新节点](../feature/2026-12-23-wait-for-ui-node.md)补回了等待能力，取代由调用者手写轮询的做法。元素仍由本地查询选定，设备端动作继续使用引用。

**后续决策。** [屏幕点击只接收坐标点](2026-12-23-point-only-screen-clicks.md)进一步收窄公开的点击入口，保留节点的实时定位和现有屏幕手势。
