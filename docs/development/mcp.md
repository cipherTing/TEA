# MCP 工具清单与代码运行器契约（与实现同步）

TEA MCP Server 在 `tools/list` 中暴露 **5 个顶层工具**，全仓统一采用纯 MCP `CallToolResult { content, isError? }` 返回标准（**移除全部 5 个工具的 `outputSchema` 与 `structuredContent`**，彻底规避 Codex `#10334` / Claude Code 等客户端在双标准共存时丢弃图像块的问题）。`SERVER_INSTRUCTIONS` 严格控制在 `<= 600` 字符内。

## 顶层 MCP 工具（5 个）

| 工具 | 职责 | 会话要求 |
|---|---|---|
| `preflight` | 按目标 `platform`（`PlatformSchema` 支持 `"android" \| "ios-simulator" \| "ios-device"`）先 `await` 旧会话 `dispose()` 再经 `provider.prepare()` 锚定设备并执行轻量 Helper 就绪校验与拉起（缺包/未构建/未重签/版本不一致时直接返回 `helper_setup_required` 引导运行 `setup-helper.mjs`，绝不隐式编译/装包），创建测试会话与 `runs/<id>/`（`trace.jsonl`、`shots/`、`trees/`、`logs/`）并写入 `session_start`（含可选 `setup_notes`），返回精简会话信息（含 `run_id`、`started_at`、`platform`）、路径、警告、原样透出的 `PrepareResult.setupNotes` 与 `<system-reminder>`（不再拼接大段 API 手册）；若替换了未 `landing` 的残留会话则记入旧会话 `session_end(replaced)`、保留其目录记录并重置 REPL、注入 `<system-reminder>` | 无（创建会话） |
| `landing` | 结束活跃设备测试会话：通知设备侧收尾、拉取尾部事件、写入精简 `session_end`、保留 `runs/<id>/` 全量记录（不删除 `trace.jsonl`、`shots/`、`trees/`、`logs/`）、`await` 等待设备侧 `dispose()` 关闭会话并清空 REPL，返回 `run_id`、`started_at`、`ended_at`、`duration_s`、`goal`、产物路径（含 `shots_dir`、`trees_dir`、`logs_dir`）与附带归档系统家族 `platform=android\|ios`（供 `result.md` 填写）并指向 TEA Skill 收尾流程的 `<system-reminder>`（不耦合调用 `check_notes.py`） | 必须已有会话 |
| `tea_get_api_reference` | 纯只读平台速查接口（接受可选 `platform`：`"android" \| "ios-simulator" \| "ios-device"`）：存在活跃会话时以活跃会话平台为准（若请求 `platform` 不一致含 `ios-simulator` ↔ `ios-device` 则忽略并在开头附加 Platform Mismatch Notice，同时写入 `trace.jsonl`）；离线传 `platform` 返回对应平台文档；离线且未传 `platform` 返回 `[invalid_argument]`。返回紧凑 `tea.*` TS 签名、参数范围、Worker 全局辅助、平台差异、通用编排模式与错误恢复表 | 无（离线需传 `platform`） |
| `tea_run_code` | 在隔离持久 REPL 中运行 TS/JS 编排代码（全异步 `tea.*`、同步全局 `parseTree`、受控 `setTimeout`、`inspect` 与 `console.*`），返回 `status`（报错时附 `error:`）、按时间交错的 Run 级 `timeline:`（`inspect` 附图内联紧跟对应行）与条件 `<system-reminder>` | 本地档案查询无需会话；设备能力需会话 |
| `tea_reset` | 中止运行中脚本并重启 REPL Worker（排空等待中的设备队列），清空脚本内存变量但不关闭当前设备会话 | 无 |

---

## `tea_run_code` 运行时契约

- **入参**：
  - `code`（非空 string）：合法 TypeScript/JavaScript 语句；支持顶层 `await`、顶层 `const`/`let`/`var`/`function`/`class` 持久保存与跨轮同名重声明。提供全局异步 `tea.*`、同步全局 `parseTree(tree)`、`setTimeout`/`clearTimeout`、`inspect(...values)` 与 `console.*`。拒绝 `import`、`export`、`enum`、`namespace`、顶层 `return`、`eval` 与 `new Function`（`setTimeout` 也拒绝字符串参数）。
  - `description`（非空 string）：动作概括。
  - `timeout_ms`（可选 integer，默认 `120000`，范围 `100..600000`）：超时触发 Worker `SIGKILL` 并标记 REPL 状态清空。
- **沙箱定时器边界**：每次运行结束（无论成功或抛错）都会自动清理 `currentRun.timers` 中残留的 `setTimeout` 句柄，避免跨轮泄漏。
- **返回值（统一纯 `content[]`）**：
  - 返回结构仅包含三部分：
    1. `status: ok|error (<s>s)`（必有；报错时紧跟 `error: [code] op=... | target=... | detail: ... | next: ...`）
    2. `timeline:`（全量归并时间线，不截断、不设条数上限；时间单位为秒、保留一位小数，统一以本轮脚本开始时刻 `runStartHostMs`（对齐至设备时钟）为 `0.0s`，脚本内调用单调递增并与顶层 `status: ok (Xs)` 一致，本轮开始前发生而在本轮取到的被动设备事件如 `user_interaction`/通知/崩溃显示负数）
    3. `<system-reminder>...</system-reminder>`（仅在触发条件成立时附于末尾）
  - **`inspect` 与 `console.*` 输出规则（对齐 DSH CUA）**：两者均按调用时刻直接并入 `timeline:`；字符串原样输出，其他值经 Node `util.inspect`（不限深度、数组长度与字符串长度）格式化，多行内容缩进挂在该行下方；`console.*` 与文字 `inspect` 等价进入同一输出流（无 `[warn]`/`[error]` 前缀）；不对树文本做特殊拦截（需要看完整树可直接 `inspect(snap.tree)`，需局部提取时可用 `parseTree` 筛选，同时自动落盘并在 `timeline:` 给出 `trees/` 路径）。
  - **图像内联管线**：
    1. Worker 侧以内部 `WeakMap` 绑定图像 ID，向用户脚本返回冻结原型的 `ScreenshotHandle`（不向脚本暴露内部图像 ID 字段）；`inspect(...)` 对齐 CUA，依托冻结原型上的 `[util.inspect.custom]` 递归识别直接或嵌套在数组、对象、`Map`、`Set` 中的句柄，经结构化 `{ text, images }` IPC 传回宿主机（无魔数标记或正则解析）；
    2. `ReplManager.buildRunResponse()` 按 `images` 统一从会话级 `Session.issuedShots` 按需异步读盘（支持跨轮复用，失效或删盘句柄如实报 `[image unavailable: ...]` 不抛异常），在 `timeline:` 对应行标记 `[image N: runs/<id>/shots/NNNN-screenshot.jpg]`，并在 `content[]` 中于该行处切分文本、紧跟其后内联插入纯 `{ type: "image", data, mimeType }` 块；
    3. 单轮按 `imageId` 自动去重。
- **`<system-reminder>` 注入条件（安静时完全不输出）**：
  1. 本轮运行捕获到新 `crash`、`anr` 或 `watchdog`（附带落盘日志路径）
  2. 本轮运行（含上次返回至本轮结束期间）在 Android 设备上捕获到人工物理操作（`user_interaction`，提醒界面或应用状态可能已变化）
  3. 本轮存在被 500ms 节流延后的 `uiTree()` 调用（标明最小间隔 `500ms` 与等待时长）
  4. `repl_state === "cleared"`（超时/崩溃重置提醒）

---

## 运行时全局接口（在 `tea_run_code` 内调用；`tea.*` 全异步，共 18 个方法）

### 顶层全局辅助（非 `tea.*`）

- `inspect(...values)` / `console.*`：在调用时刻向 `timeline:` 输出选定文本、格式化数据（字符串原样，其他值无上限 `util.inspect`）与截图句柄（含嵌套在数组、对象、`Map`、`Set` 中的句柄，内联附带图片块）；`console.*` 输出与文字 `inspect` 等价。
- `parseTree(input: string | { tree: string })` → `ParsedUiTree`（**同步本地解析**；由 `tree-parser.ts` `TREE_PARSER_JS_SOURCE` 单一真源提供，按当前会话平台分叉解析并将 `"ios" | "ios-simulator" | "ios-device"` 统一归入 iOS 分支，保留 `.parent`/`.children`/`.depth` 层级，`.parent` 非可枚举防止循环 JSON；暴露 `.width`/`.height`/可选 `.rotation`（未知朝向时省略）、`.windows`（`{ type, layer, bounds, focused }`）、`.roots`、节点 `.bounds`（`.left`/`.top`/`.right`/`.bottom`/`.width`/`.height`/`.center`）、`.visible`、`.clipped` / `.clippedEdges`、通用状态标志（`.disabled`/`.checked`/`.focused`/`.selected`/`.password`）、通用元数据（`.tag`/`.appId`/`.label`/`.text`/`.id`/`.hint`）、平台扩展字段（Android：`.clickable`/`.longClickable`/`.checkable`/`.focusable`/`.inputType`；iOS：`.value`，不附加 Android 字段）与 `.find(pred)` / `.filter(pred)`）。
- `setTimeout(fn, ms?, ...args)` / `clearTimeout(id)`：受控定时器（用于切后台停留等显式定时场景；异步界面等待优先用选择器内置 `timeoutMs` 或 `waitTransient`，禁止短间隔轮询 `uiTree`）。

### 1. 自省（离线可用）

- `tea.getCapabilities()` → `{ platform, activeSession, currentPage | currentApp, runDir, visionConfigured, supportedKeys, supportsAppEntry, supportsInputAppend, methods }`（动态读取当前会话 `provider.capabilities()`；`platform` 为 `"android" | "ios-simulator" | "ios-device"` 或离线 `null`；Android 返回 `currentPage`，iOS 返回 `currentApp`；离线时 `platform: null`、`activeSession: false`、`currentPage: null`、`supportedKeys: []`、`supportsAppEntry: false`、`supportsInputAppend: false`）

### 2. 应用生命周期与深链

- `tea.listApps(opts?: { includeSystemApps?: boolean; query?: string })` → `{ total, matched, query?, apps }`（`apps` 每项包含 `{ appId, name, entries? }`；`ios-device` 经 `devicectl` 列出应用并自动过滤动态重签的 `runnerBundleId` 与 `dev.tea.ioshelper.*`）
- `tea.openApp(appIdOrOpts: string | { appId: string; entry?: string }, opts?: { entry?: string })` → `ActionResult`（若当前平台 `supportsAppEntry === false` 且传入 `entry` 直接报 `[invalid_argument]`；Android 通过 `am start -W -n` 等待首个窗口，`ios-simulator` 经 `simctl launch`，`ios-device` 经 `devicectl device process launch` 后返回 `{ dispatched: true, detail? }`）
- `tea.openUrl(url: string | { url: string })` → `ActionResult`（经共享 `validateOpenUrl` 校验 URI scheme 并拒绝空白/控制字符；Android 经 POSIX 单引号转义后通过 `am start -W -a android.intent.action.VIEW -d ...` 调起，`ios-simulator` 经 `simctl openurl`，`ios-device` 经 Helper `POST /open_url` 调用 `XCUIDevice.shared.system.open(url)`）
- `tea.closeApp(appIdOrOpts: string | { appId: string })` → `ActionResult`（Android 经 `am force-stop`，`ios-simulator` 经 `simctl terminate`，`ios-device` 经 Helper `POST /terminate_app` 幂等终止）

### 3. 观察与瞬态等待（观察均纯只读，绝不轮询事件或修改事件基线）

- `tea.uiTree(opts?: { includeSystemUi?: boolean })` → `{ page | app: string | null, tree: string, savedPath: string }`（Android 返回 `page`，iOS 返回 `app`）
  - 每次调用自动落盘至 `runs/<id>/trees/NNNN-uitree.txt`，并在 `timeline:` 记一行（路径、行数及延后时长）。
  - **500ms 成本护栏**：会话级记录上一次 `uiTree()` 的返回时刻（动作调用不清零计时器），相邻调用间隔不足 `500ms` 时，运行时在抓树前自动等待剩余时间（支持取消、不报错），并在 `timeline:` 标注 `delayed X.Xs by uiTree throttle`、在 `<system-reminder>` 中提示最小间隔与等待时长、在 `trace.jsonl` 记录 `delayed_ms`；禁止在循环中短间隔轮询 `uiTree()`，动作后读一次确认结果，等待异步加载优先使用带 `timeoutMs` 的选择器动作或 `waitTransient(...)`。
  - `includeSystemUi` 始终剔除无障碍覆盖层（`TYPE_ACCESSIBILITY_OVERLAY`）；默认 `false` 仅剔除未聚焦的系统窗口（`TYPE_SYSTEM && !isFocused && !isActive`，如常驻状态栏、导航栏等），保留全部应用窗口、弹窗、权限框、输入法与获得焦点的系统面板；`true` 时一并保留未聚焦的系统窗口。
  - 紧凑树首行为 `[WxH rotation=R]`（`R` 为顺时针角度 `0` / `90` / `180` / `270`；朝向未知时省略为 `[WxH]`），使用平台中立属性 `app-id="..."` 与 `label="..."`，不混入瞬态提示行（Toast 与通知全部作为设备事件进入时间线）；仅存在多个窗口时按 Z-order 降序输出 `[window type=... layer=N bounds=[x1,y1][x2,y2] focused]` 头；部分超屏节点输出方向性 `clipped=<edges>`，完全超屏兄弟按方向折叠为 `... off-screen <dir> (N): "..."`；超限裁剪树在末尾输出 `... truncated (...)`；**不再对外输出 `scroll=` / `scrollable`**。同步更新最新观察页/应用与 `ObservationState.geometry`。
  - Android `page()` 仅执行单次按 API 级别在设备端 `grep` 过滤的 `dumpsys window displays/windows`，无焦点时返回显式 `null`。
- `tea.findElements(selector: Selector & { includeSystemUi?: boolean; limit?: number })` → `{ page | app: string | null, matches, count }`（与 `uiTree` 共用窗口选择语义；0 命中时正常返回 `{ page | app, matches: "", count: 0 }` 而非抛 `element_not_found`，仅选择器非法报 `invalid_selector` 或有命中但 `matchIndex` 越界报 `element_index_out_of_range`；不冗余轮询 `provider.page()`，直接复用当前前景状态；`timeline:` 记匹配数摘要）
- `tea.screenshot()` → `ScreenshotHandle`（每次调用自动存盘至 `runs/<id>/shots/NNNN-screenshot.jpg`、在 `timeline:` 记路径与尺寸并登记于 `Session.issuedShots`，仅在传给 `inspect(...)` 时附带像素；同步记录 `ObservationState.geometry`；Android `sdkInt < 30` 固定走 `adb exec-out screencap -p`，`>= 30` 固定走 Helper `/screenshot`，运行期不跨路径偷换；`ios-simulator` 与 `ios-device` 统一经 Helper `GET /screenshot` 在设备内经公开 `XCUIScreen.main.screenshot()` 归一化正向像素并编码 JPEG）
- `tea.waitTransient({ matchText, matchMode?, timeoutMs? })` → `{ matched: true, timedOut: false, kind: "toast" | "notification", text, elapsedMs } | { matched: false, timedOut: true, elapsedMs }`（事件驱动等待系统瞬态反馈，零 `uiTree` 轮询；`timeline:` 记命中状态与文字；`matchMode` 默认 `"contains"`，`"regex"` 经 `portablePattern` 校验转译；`timeoutMs` 范围 `100..5000` 默认 `3000`；正常超时绝不抛错以便脚本分支；自绘在常规控件树里的提示仍用 `uiTree()` / `findElements()`）

### 4. 动作（单路径派发、无隐式降级或重试；返回 `ActionResult = { dispatched: true, detail?, warning? }`；派发完成不等于动画落定，调用后建议至少等待 `200ms` 再调用 `uiTree()`）

通用选择器 `Selector`（**严格单拼写 camelCase**，所有 `tea.*` 均执行未知选项白名单校验，传入拼错字段或旧下划线别名立即报 `[invalid_argument]` 并列出允许字段）：`matchText`、`matchLabel`、`matchType`（Android 同时匹配完整类名与末段短类名，与 `uiTree` 短标签一致）、`matchId`、`anchorText`（必须搭配其他 `match*`）、`matchIndex`、`matchMode`（**默认 `"contains"`**，支持 `"contains" | "exact" | "regex"`，其中 `"regex"` 经 `portablePattern` 校验转译）。

- `tea.click(selector | [x, y] | { x, y, unit?, description?, longPress?, durationMs?, expectedWidth?, expectedHeight? } | FastFindResult, coordOpts?)` → `{ dispatched: true, detail?, warning? }`（坐标与视觉定位结果默认自动附带最近观察尺寸做 `screen_geometry_changed` 防护）
- `tea.inputText({ value, includeSystemUi?, append?, timeoutMs?, ...selector })` → `{ dispatched: true, detail?, warning? }`（按 `provider.capabilities().supportsInputAppend` 校验 `append`：不支持时传 `append` 直接报 `[invalid_argument]`；Android 仅走无障碍 `ACTION_SET_TEXT`，无论是否传选择器均按 `timeoutMs` 等待可编辑焦点就绪，传 `value: ""` 即原子清空，若控件不支持无障碍设值则返回 `set_text_rejected` 或 `not_editable`，绝不偷偷修改剪贴板或退回按键流；iOS 走一次性私有键盘事件合成，带选择器时定位、未聚焦则点击并在短暂等待后重匹配确认目标仍在再派发，不带选择器时直接派发键盘事件，均不保证输入必然生效、需后续观察核验）
- `tea.setClipboard(text: string | { text: string })` → `{ dispatched: true, detail?, warning? }`（**全平台通用纯剪贴板写入原语**：仅把明文写入设备系统剪贴板，零 UI 副作用；Android 经 Helper `/clipboard` 写入并可衔接 `tea.pressKey("paste")` 完成粘贴，`ios-simulator` 经 `simctl pbcopy` 写入，`ios-device` 经 Helper `POST /clipboard` 直接写入 `UIPasteboard.general.string`——遵循 DSH 纯派发原则、不暗切前台也不做后台回读猜测；iOS 双变体均由调用方点击或长按输入框在系统编辑菜单点 `"Paste"`/`"粘贴"` 完成粘贴）
- `tea.swipe(opts)` → `{ dispatched: true, detail?, warning? }`（**全系统唯一滑动原语**，移除 `swipeTo` 与 `scrollUntilVisible`）：
  - **形态 1（方向滑）**：`{ direction: "up" | "down" | "left" | "right" /* 手指移动方向 */, within?: Selector | { left, top, right, bottom, unit?: "px" | "percent" }, distance?: number /* 10..90，默认 50 */, durationMs?: number /* 50..5000，缺省按像素行程自适应 350/550/800/900ms */, includeSystemUi?: boolean }`（垂直方向默认取容器宽 `60%` 避开边缘返回与字母索引条；水平取 `y = 50%`；全部转像素 `x1,y1,x2,y2,duration` 下发至 Helper `/swipe`）；
  - **形态 2（显式起止点拖拽）**：`{ from: [x1, y1], to: [x2, y2], unit?: "px" | "percent" /* 默认 "px" */, durationMs?: number /* 50..5000，缺省按像素行程自适应 */ }`。
- `tea.pressKey(key: PressKey | { key: PressKey, count? }, opts?: { count?: number })` → `{ dispatched: true, detail?, warning? }`（按 `provider.capabilities().supportedKeys` 动态校验，不支持的按键立即报 `unsupported_key`；Android 支持 `home` / `enter` / `backspace` / `paste` / `back` / `recents` / `notifications`，其中 `back` / `home` / `recents` / `notifications` 走 Helper 全局动作，`enter` / `backspace` / `paste` 直接走系统按键 `KEYCODE_ENTER` / `KEYCODE_DEL` / `KEYCODE_PASTE` 并支持 `count: 1..200`；iOS 支持 `home` / `enter` / `backspace`）

### 5. 亚秒级视觉元素定位（受 `JEV_*` 环境变量门控）

- `tea.fastFindByImage(shot, target, opts?)` / `tea.fastFindByImage({ shot, target | targets, minPresenceProbability? })` → `FastFindResult | Record<string, FastFindResult>`：
  - 亚秒级纯视觉元素定位（单目标快捷写法或同屏 1～8 命名目标并发），复用 `tea.screenshot()` 的 `ScreenshotHandle`（从 `Session.issuedShots` 白名单安全读盘，跨轮可用并拒绝伪造句柄）。
  - 返回设备像素坐标（`box` / `center` / `expectedWidth` / `expectedHeight`），`present: false` 时省略坐标；单目标遇上游拒答仅隔离该目标返回 `{ ok: false, kind: "locate", refused: true, error }`；可直接传入 `tea.click(found, opts?)` 发起带尺寸守卫的单次点击。
  - 若 `JEV_*` 未配置或配置不完整，`preflight` 会在 `<system-reminder>` 中注入禁调提醒（`"未发现可用的视觉定位服务完整配置，当前会话请勿调用 tea.fastFindByImage()"`，不泄漏内部环境变量名），调用 `tea.fastFindByImage()` 统一报错 `vision_not_configured`。

### 6. App Map 本地知识图谱（`tea.map.*`，离线可用）

> 归档层按 OS 家族统一采用 `-android` / `-ios` 目录后缀（`map/cache.ts` 通过 `normalizeOsFamily` 将活跃的 `ios-simulator` 与 `ios-device` 会话统一匹配到 `projects/<name>-ios/`，且不与 `-android` 混淆）。

- `tea.map.overview({ workspaceRoot?, project?, root?, maxDepth?, includeAudit? })`
  - 当工作区 `projects/` 下存在多个项目、未传 `project` 且当前页无法唯一匹配单个项目时，返回 `{ initialized: true, multiple: true, projects, report }` 列出所有项目及其 `app_id`（不抛错）；单项目或指定 `project` 时返回完整图谱概览：`features:` 段落显示 `[panel]` / `[section]` / `[overlay]` 标签，并在存在笔记时输出 `notes:` 清单（含路径与标题）；`includeAudit: true` 额外输出 `orphan_features` 与 `dead_end_pages` 告警列表（均计入 `audit_warnings`），并在 `audit_errors` 拦截非嵌入 `Feature -> Page` 链接与非法 `kind`/`trigger`/`dismiss`。
- `tea.map.inspect({ workspaceRoot?, project?, node?, query?, route?, kind?, depth?, direction?, edgeTypes?, limit? })`
  - `kind: "panel" | "section" | "overlay"` 筛选（与 `node` 及 `route` 互斥）；节点详情输出 `kind`、`trigger`、`dismiss`；`node` 支持带/不带 `pages/`/`features/`/`notes/` 前缀、相对子路径及纯文件名解析。
- `tea.map.route({ workspaceRoot?, project?, from, to, maxHops?, alternatives?, exclude? })`（`from`/`to`/`exclude` 均宽容支持带或不带 `pages/` 前缀、相对子路径、文件名或别名）

- `tea_get_api_reference`、`tea_reset` 与活跃会话内所有 `tea_run_code` 调用（`run_code_start` / 18 个 `tea.*` 调用 / `run_code_end`）、轮询事件 `event` 及 `session_end` 全链路实时写入 `runs/<id>/trace.jsonl`；运行取消（MCP 取消信号/超时/`tea_reset`/关账）通过 `AbortController` 叠加 `Session.closeSignal` 立即打断主进程排队与网络/ADB/视觉定位请求，并阻断终态后写 `trace.jsonl`。

---

## Run 级统一紧凑时间线格式

在 `tea_run_code` 结束时，先由 `TeaKernel.finalizeRun()` 拉取并去重设备事件写入 `scope.deviceEvents`，再由 `ReplManager.buildRunResponse()` 将本轮调用记录（`calls`/`inFlightCalls`）与流式 `inspect`/`console.*` 输出的宿主 `Date.now()` 时间戳按 `session.clockOffsetMs` 对齐至设备时钟后全量归并，统一以本轮脚本开始时刻 `runStartHostMs`（对齐至设备时钟）为 `0.0s`，**全部返回、不设条数上限**：

- **调用行**：除 `getCapabilities`、`listApps`、`map.overview` / `map.inspect` / `map.route` 外，每个 `tea.*` 调用各记一行：
  - 动作：`>>> <label>  ok <d.d>s`（含 `warning` 时附 `[warning: ...]`）或 `>>> <label>  error <code> <d.d>s`
  - `uiTree`：`runs/<id>/trees/NNNN-uitree.txt (N lines)`，触发 500ms 自动间隔时附 `, delayed X.Xs by uiTree throttle`（时间戳为发起调用时刻）
  - `screenshot`：`runs/<id>/shots/NNNN-screenshot.jpg (WxH)`
  - `findElements` / `waitTransient` / `fastFindByImage`：单行匹配数 / 命中文字 / 坐标摘要
- **`inspect` / `console.*` 行**：在调用时间点展开，多行内容缩进挂在下方；截图（含嵌套在数组、对象、`Map`、`Set` 中）显示 `[image N: runs/<id>/shots/NNNN-screenshot.jpg]` 并在该行后内联返回对应 MCP 图片块。
- **设备事件行**：包含 `user_interaction`（Android 被动采集的人工物理触摸/按键）、`page_changed`（Android Activity 切换）、`app_changed`（iOS 前台应用切换）、非页面 `window_changed`（类名属于当前页或本会话见过的页面时从时间线过滤，保留弹窗与浮层）、`toast`、`notification`（不按 App 过滤，1.5s 同内容回声去重）、`keyboard_shown`/`keyboard_hidden`、`crash`、`anr`、`watchdog`、`process_died` 等；被过滤的页面回声事件仍完整写入 `trace.jsonl`。

```text
status: ok (3.8s)

timeline:
   -0.4s  window_changed        com.example.app.LoadingDialog
   +0.0s  >>> click(text="确认")  ok 0.2s
   +0.3s  toast                 "保存成功"
   +0.4s  page_changed          .EditActivity -> .MainActivity
   +0.6s  uiTree                runs/2026-12-04-a3f27c91bd/trees/0001-uitree.txt (64 lines)
   +1.1s  screenshot            runs/2026-12-04-a3f27c91bd/shots/0001-screenshot.jpg (1080x2400)
   +1.2s  inspect               result [image 1: runs/2026-12-04-a3f27c91bd/shots/0001-screenshot.jpg]
```

---

## 错误码与恢复目录

| 错误码 | 说明与恢复指引 |
|---|---|
| `session_missing` | 未启动会话；先调用顶层 `preflight` |
| `helper_setup_required` | 设备端 Helper 缺失、未构建、未重签或版本不匹配；按报错中的命令在终端运行 `node <tea_skill_dir>/scripts/setup-helper.mjs --platform <platform> [--device <id>]` 查看实时进度完成准备后再重试 `preflight` |
| `element_not_found` | 当前树未命中；检查 `tea.uiTree()`（应用窗口、弹窗、权限框、输入法与聚焦的系统面板默认已包含，仅需检查未聚焦的系统栏/覆盖层如常驻状态栏或导航栏时传 `includeSystemUi: true`）、尝试 `tea.swipe({ direction: "up" })` 或改用 `tea.fastFindByImage(...)` / 坐标点击 |
| `ambiguous_element` | 多个控件命中同一选择器；用 `anchorText`、`matchId`、`matchLabel`、`matchType` 或 `matchMode: "exact"` 缩窄条件，检查 `uiTree()`/`findElements()` 后指定 `matchIndex`，或通过视觉/坐标消歧 |
| `no_focus` | 无聚焦输入框；传选择器或先点击输入域 |
| `set_text_rejected` / `not_editable` | 控件拒绝或不支持直接文本输入；聚焦后用 `tea.setClipboard(text)` 写入剪贴板再粘贴（Android 衔接 `tea.pressKey("paste")`，iOS 通过系统编辑菜单点粘贴） |
| `clipboard_failed` | 剪贴板写入失败；核实会话状态并重试 `tea.setClipboard(text)` 或改用 `tea.inputText` |
| `key_failed` | 按键派发被拒绝；观察界面状态后重试 |
| `unsupported_key` | 请求的按键不被当前平台支持；通过 `tea.getCapabilities()` 查看 `supportedKeys` 并改用支持按键或界面控件 |
| `device_locked` | 目标设备处于锁屏状态（`preflight` 经 `devicectl device info lockState` 前置拦截，或运行期设备侧检测到锁屏）；请先解锁设备后重试或重新 `preflight` |
| `device_not_paired` | 目标设备未与本机信任配对；请解锁设备并点击「信任此电脑」后重试 `preflight` |
| `developer_mode_disabled` | 目标设备未开启开发者模式；请在系统设置中启用开发者模式、重启解锁后重试 `preflight` |
| `signing_identity_missing` | 本机钥匙串中未找到有效的代码签名证书；请先登录 Xcode 或安装有效开发证书、运行准备脚本后再重试 `preflight` |
| `display_metrics_unavailable` | 读取物理屏幕尺寸失败；确认解锁亮屏并重试或重新 `preflight` |
| `target_occluded` | 目标被输入法或上层窗口遮挡；用 `uiTree()` 或 `inspect(shot)` 查看并关闭遮挡 |
| `screen_geometry_changed` | 屏幕尺寸或旋转与上次观察不一致；重读 `uiTree()` 或重新 `screenshot()` 后重试 |
| `vision_target_not_found` | 视觉定位未置信命中或被拒答；把同一 `shot` 传给 `inspect(shot)` 交主模型核实或换选择器 |
| `vision_not_configured` | `JEV_*` 未完整配置，不可调用 `tea.fastFindByImage()` |
| `invalid_selector` | 选择器或正则不合规（`portablePattern`） |
| `device_unreachable` | 传输断开；确认连接后重新 `preflight` |
