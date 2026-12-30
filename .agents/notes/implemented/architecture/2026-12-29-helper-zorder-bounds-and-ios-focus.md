# Agent Note: 双端匿名空壳矩形守卫、iOS 跨窗 Z-order 懒查与输入焦点非阻断告警

Status: implemented

> 相关决策：Android 侧改为强制目标绑定的 `node.typeText` 并同步校验节点与窗口焦点，与本篇 iOS 非阻断焦点告警形成有意平台差异，详见 [2026-12-30-fail-fast-wait-and-android-targeted-text.md](2026-12-30-fail-fast-wait-and-android-targeted-text.md)。

## Problem

在 iOS 26 模拟器端到端回放与定向探针验证中，集中暴露了三类无法靠提示词彻底兜底的 Helper 层结构缺陷：

1. **iOS 同进程跨窗误拦**：长按输入框呼出系统编辑菜单（如位于上层 `UITextEffectsWindow` `layer=2` 的“粘贴”菜单项）时，`_XCT_requestElementAtPoint:` 可能穿透命中底层主窗口（同 PID、`layer=1`）。原有 [OcclusionChecker](../../../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/OcclusionChecker.swift) 仅比较 `hit.windowContextID != targetWindowContextID`，未区分窗口前后层序，将下层窗口误报为“上层窗口遮挡”（`target_occluded`），直接阻断官方推荐的剪贴板粘贴链路。
2. **匿名容器复用瞬移绕过 S1a**：网格/列表中的外层空壳容器（非可编辑，且自身 `id`/`label`/`text` 全空）在 `UICollectionView` / `RecyclerView` 回收复用后，句柄仍有效且自身属性前后皆空，现有严格文本相等守卫（S1a）无法察觉其已跳到另一张卡片位置，导致静默误点错页面。
3. **iOS 失焦 `typeText` 静默丢字**：[XCTestDriver](../../../../apps/ios-helper/Runner/XCTestDriver.swift) 直接派发底层键盘事件而不检查键盘或焦点状态；当点击被吞或退格/表单重建引发失焦时仍返回 `ok`，调用方无从察觉输入未生效。

## Decision

本决策细化 [iOS 同窗口遮挡为何不按控件重叠拦截](2026-12-08-ios-same-window-occlusion.md) 中“同进程跨窗”部分的判定条件（同窗口与跨进程策略不变），并作为 [执行模型与平台中立决策](2026-12-29-mcp-execution-model-and-neutrality.md) 中 S1a 零正则身份守卫的零开销几何补充：

- **iOS 同进程跨窗 Z-order 无状态懒查**：[OcclusionChecker](../../../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/OcclusionChecker.swift) 保持同窗与跨进程路径零额外开销；仅在极罕见的“同 PID 且 `hit.windowContextID != targetWindowContextID`”分支，通过 [TEAWDABridge.windowLayers(forPid:)](../../../../apps/ios-helper/Runner/WDABridge.m) 现场抓取 `maxDepth=2` 浅层快照读取该进程从后到前的实时窗口层序（与 [WindowPartitioner](../../../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/WindowPartitioner.swift) 的 `layer = 1 + rawIdx` 一致）。仅当双方层序均已知且 `hitLayer < targetLayer`（命中穿透至更低层窗口）时放行；确认 `hitLayer > targetLayer` 时报 `by an upper window`，层序缺失或无法确认时一律 fail-closed 并诚实报告 `by another window`。
- **双端对称的匿名空壳矩形不相交守卫**：在 [iOS 引用注册表](../../../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ElementRefRegistry.swift) 与 [Android 引用注册表](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/ElementRefRegistry.kt) 中，保存每个有效引用在快照时的屏幕裁剪像素矩形（与点击/解析时的实时裁剪像素矩形处于同一旋转后物理像素坐标系）。仅对**非可编辑且自身 `id`/`label`/`text` 全空**的匿名空壳，若实时可见矩形与快照矩形完全不相交（严格半开区间 `!snap.intersects(live)`，相邻贴边网格亦视作不相交），立即驱逐引用并抛出 `stale_element`；带任意身份属性的控件、可编辑输入框、以及暂时离屏的空矩形均不受影响，且复用既有探针返回值实现 0 额外 IPC。
- **iOS `setText` 双层实时焦点探测与非阻断告警**：[TEAWDABridge.hasKeyboardOrActiveFocus](../../../../apps/ios-helper/Runner/WDABridge.m) 先查 `app.keyboards.firstMatch.exists`（常见软键盘场景直接短路放行），无软键盘时再查 WDA 原生 `app.fb_activeElement`（兼容外接硬件键盘与 `WKWebView` 网页 `<input>`）；两者皆无时仍照常派发输入，但随响应返回客观 `warning`，并在 [内置手册](../../../../mcp_server/src/guidance.ts) iOS 平台段补充简短的焦点与告警说明。

## Alternatives considered

**为 iOS 跨窗 Z-order 缓存最近一次 `GET /tree` 的 `windowContextID -> layer` 映射，或使用 `maxDepth=1` 浅层快照。** 放弃原因：一方面，若快照后应用动态调整窗口层序（如下层浮窗升至顶层），读旧缓存会导致真正上层遮挡被误判放行（对比 Android 侧每次点击实时读取 `service.windows`）；另一方面，2026-12-29 iOS 26 模拟器实机探针证伪了 `maxDepth=1`（只返回根 `Application` 且 `children` 为空），而 `maxDepth=2` 实测仅 `3.4–3.8 ms` 且返回与 `GET /tree` 完全一致的 `Window` 列表。源码核查亦确认 WDA v17.3.0 不具备跨窗 `windowContextID` 遮挡判定。

**为匿名容器计算浅层子文本指纹以防复用，或 Helper 侧不作任何处理。** 放弃子文本指纹原因：① 任何含倒计时、点赞数、在线人数或消息时间的正常信息流/直播卡片都会在子文本微变时被大面积误杀；② iOS 单元素探针需改发子树快照 IPC，破坏 O(1) ~4 ms 探针架构；③ 对纯图片/无文字卡片无效；④ 具名子节点本就已受 S1a 保护。放弃“完全不处理”原因：双端匿名空壳矩形不相交校验零额外 IPC、零动态文本误杀，即可挡住列表/网格容器复用跳位这类高频静默误点。

**iOS `setText` 采用 `FBKeyboard.waitUntilVisible(timeout: 0)`、`maxDepth=3` 浅层快照查 `Keyboard`、缓存 `lastObservedKeyboardVisible`，或直接硬报错 `no_focus`。** 2026-12-29 iOS 26 模拟器（原生页 + Safari `WKWebView` `<input>`，每组 N=3）实测直接淘汰前三者：`FBKeyboard.waitUntilVisible(timeout: 0)` 失焦耗时 `767.7 ms`、获焦 `124–181 ms`；`maxDepth=3` 在软键盘可见时仍漏检（返回 `false`）；`lastObservedKeyboardVisible` 仅在 `GET /tree` 更新，连续 `click() -> typeText()` 会读到陈旧 `false`。相比之下，`app.keyboards.firstMatch.exists` 实测 `10.7–25.8 ms`、`app.fb_activeElement` 失焦 `10.3–26.3 ms` 且在原生与 `WKWebView` 获焦页 100% 检出（`37–56 ms`）。采用非阻断 `warning` 而非硬拒绝 `no_focus`，是为了避免自绘非标准输入控件不暴露系统焦点时被彻底锁死。

## Consequences

- iOS 系统编辑菜单粘贴与同进程上层浮窗操作不再被下层主窗误拦，同时跨进程系统弹窗（SpringBoard / InputUI）与未确认层序窗口仍严格 fail-closed；双端单测分别覆盖于 [OcclusionCheckerTests](../../../../apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/OcclusionCheckerTests.swift)、[ElementRefRegistryTests](../../../../apps/ios-helper/Packages/TeaIosCore/Tests/TeaIosCoreTests/ElementRefRegistryTests.swift) 与 [ElementRefRegistryTest](../../../../apps/android-helper/app/src/test/java/dev/tea/androidhelper/helper/ElementRefRegistryTest.kt)。
- 匿名空壳容器在原地不动或轻微位移（哪怕保留 1px 重叠）时照常可点，完全跳位至其他槽位时立即报 `stale_element`；代价是若调用方对匿名空壳大幅滚动离原区域后未重抓树就拿旧句柄点击，会触发重选（更安全），且同槽位完全重叠的原地换芯仍无法仅凭几何位置区分。
- iOS `typeText` 正常软键盘输入仅增加约 `18–26 ms` 探测开销，失焦场景可立即通过 `ActionResult.warning` 与时间线暴露风险；代价是若极少数自绘控件既无系统软键盘也不报告 `hasKeyboardFocus`，输入仍会照常送达但会附带一条可忽略告警。

**重新评估条件。** 若后续在真机 iOS 或特定跨端框架（如 Flutter/Unity）中观察到 `app.keyboards.firstMatch.exists` 与 `app.fb_activeElement` 延迟显著放大或大面积误报，应基于同类实机 N≥3 基准数据重估探针路径；若发现上层窗口处于动画禁用交互期穿透导致高频无效点击，再结合具体实测评估是否需要额外状态校验。
