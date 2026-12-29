# Agent Note: iOS 同窗口遮挡为何不按控件重叠拦截

Status: implemented

## Problem

有些应用用透明按钮扩大图标和文字的触摸区域。点文字时，按钮收到触摸正是预期行为。半屏菜单盖住底层按钮时，触摸也会交给上层，但这次可能执行另一个操作。两种情况在无障碍树里都可能看到多个控件覆盖同一点。

## Decision

iOS Helper 在元素点击和长按的最终落点检查命中的进程与窗口。能确认触摸被其他进程或窗口截获时，返回 `target_occluded`。同一窗口内，Helper 不要求命中的控件与调用方选择的节点完全一致。具体判定见 [OcclusionChecker.evaluateHitTest](../../../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/OcclusionChecker.swift)。

同进程跨窗命中时的实时 Z-order 区分（下层窗穿透放行、上层窗与未知层序 fail-closed）见[后续决策](2026-12-29-helper-zorder-bounds-and-ios-focus.md)。

## Alternatives considered

**要求命中同一个节点，或按矩形重叠拦截。** 两种办法都可能挡住透明按钮和父子控件之间的正常交互。矩形只说明位置，无法说明谁应该处理触摸。

**每次点击前再查一次 `isHittable`。** 这需要重新查找元素。即使系统能为它找到可点位置，也不能证明调用方指定的偏移点可用。[最初的设计计划](../../../../docs/superpowers/plans/2026-12-08-ios-simulator-maestro-alignment.md)记录了移除这次反查的决定。

**按模态标记过滤背景。** 后续复查了 [WDA 的 excludeNonModalElements](https://github.com/appium/appium-ios/pull/306)。它能限制模态视图外的查询，但依赖应用正确标注模态边界。TEA 的[同窗弹层实验](../../../../docs/research/ios-alignment-tracker.md)发现背景也可能带这个标记，过滤会让调用方失去可选节点。

## Consequences

[遮挡测试](../../../../apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/OcclusionCheckerTests.swift)覆盖了两个对照场景。透明热区可以正常派发，跨窗口遮挡仍会被拦截。

同窗遮挡仍有误点风险。2026-12-22 的 iOS 模拟器实测中，底层按钮的落点位于上层“取消”区域内。点击底层引用后，菜单收起，预期页面没有打开。派发成功无法证明目标收到触摸。

**重新评估条件。** 如果有办法在保留完整候选的同时识别实际接收触摸的控件，用同窗菜单、透明热区、父子控件和显式偏移做对照。核对应用实际响应、误拦和漏拦，再比较每次点击增加的设备请求与耗时。
