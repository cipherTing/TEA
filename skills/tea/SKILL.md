---
name: tea
description: 使用 TEA 做应用自动化测试与探索并交付测试报告；新建、维护或离线整理 App 档案由独立 Skill `tea-archive` 承接。
---

# TEA 自动化测试

> 编写第一段 `tea_run_code` 前 **MUST 先调用一次 `tea_get_api_reference({ platform })`**（若设备会话已激活也可不传参数直接调用 `tea_get_api_reference({})`），获取对应平台的完整 `tea.*` 签名、参数范围、返回字段、运行时规则与错误恢复表。

## 任务路由
- **执行用例 / 复现问题**：过「一、开场测试方案确认门」→ 按「二、测试与探索核心思想」与「三、通用编排语义模式」推进 → 测完或确认阻塞时调用 `landing` 结束设备会话 → 按 [references/test-results.md](references/test-results.md) 写报告并校验文档格式。
- **探索应用 / 摸清模块**：同上，探索期间每攒满 **2～3 个新页面**按 [tea-archive](../tea-archive/SKILL.md) 增量建档并校验文档格式。
- **仅整理 App 档案 / 归类笔记**：直接用 [tea-archive](../tea-archive/SKILL.md)（无需设备）；仅整理报告直接读 [references/test-results.md](references/test-results.md)。

---

## 一、开场测试方案确认门（MUST 先确认，严禁偷跑）

任何需要操作设备的任务，在调用 `preflight` 前必须完成三步：

1. **查本地资料**：先通过 `tea_run_code` 执行 `inspect((await tea.map.overview({ workspaceRoot, includeAudit: true })).report)` 一次获取完整项目树、真实路径与 `unexplored` 前沿（离线可用、无需先 `preflight`），再按返回路径读取当前工作目录下 `projects/<项目名>-<platform>/`（`index.md`、目标 `pages/`/`features/` 含 `## 测试注意`、`notes/general.md`）与 `credentials.yaml` 键摘要——本地能查清的一律自查，不抛给用户，切勿用命令行盲翻目录树，也不得扫描上级或主目录。
2. **有歧义先问清**：目标指代、账号或禁区未明时先简洁问清；未定稿前**严禁提前调用 `preflight` 或任何设备工具**。
3. **输出定稿方案并等待确认**：确认无歧义后，按下方模板输出不含待确认项的方案，**MUST 得到用户明确回复确认后，才调用 `preflight` 开始测试**（将定稿目标凝练写入 `goal`，供全程与 `landing` 对账）。

```markdown
## 本轮测试方案

**测试目标**：1～2 句话说明本轮要验证或摸清什么（含应用名、账号或环境前提，不写明文凭据）。

**涉及页面与进入方式**：
- 已知页面与入口：写清页面名称（附一句特征说明，避免同名误解）和具体进入路径。
- 路径不清或缺乏资料的部分：不硬编页面与入口，如实说明当前暂无明确路径，写明切入方式及偏差较大时先停下来同步现场。

**测试内容与方式**：
- 列出本轮要测的具体模块 / 功能点 / 交互与验证方法。

**验收标准**：
- 用例验证类：写清各测项通过 / 失败的明确判定条件。
- 探索类：写清摸清哪些页面/子模块与核心交互、补齐哪些实测记录即算完成。

**范围与禁区**：
- 说明本轮不测的范围，以及会避开的敏感/不可逆操作（用户已明确放行的如实注明）。

请确认按以上方案开始，或直接告诉我需要调整的地方（确认前我不会连接设备或开始操作）。
```

---

## 二、测试与探索核心思想

1. **像写程序一样批处理，减少无意义回合往返**
   - 只要当前已知信息或脚本内实时观察能决定下一步，就把连贯动作、条件分支、等待与核对收拢在**单次 `tea_run_code`** 中完成；仅遇未知界面分支、异常报错或人工确认门时才交回主模型。界面树里有明确文案或 ID 时优先用选择器（`tea.click({ matchText / matchId, timeoutMs })`）利用端侧自动等待串联多步，避免退化成裸坐标加盲等 `setTimeout`。
   - **严禁绕过 TEA 驱动设备**：所有点击、滑动、输入、按键必须走 `tea.*`，禁止用命令行直接发手势/按键替代被测操作；隐式自动等待、`uiTree` 节流、`waitTransient` 与 `setTimeout` 边界严格按 `tea_get_api_reference` 执行。
2. **诚实观察、留好基线、精准归因**
   - **区分前置准备与被测动作**；涉及修改、取消或数值变化时，动手前先在脚本里留好**对比基线**；筛选/排序类用例选用能区分生效与否的混合样本。
   - **三层观察阶梯**：① 看结构与文案：在脚本内读 `uiTree()`——需要看清页面层级或无文本按钮时**直接 `inspect(snap.tree)`** 原样输出紧凑树（一步到位，无需再另花一轮读 `trees/` 文件）；只需提取特定状态/字段时用 `parseTree(snap)` 筛完再 `inspect`。`uiTree()` 与 `screenshot()` 的落盘路径已自动打印在 `timeline:`，不要再把 `.savedPath` 传进 `inspect` 重复回显。② 仅留证不看图：调用 `await tea.screenshot()` 即可（自动落盘、零像素上下文成本），无需再调 `inspect`。③ 看图与视觉定位：定位无语义控件、无标签图标、瞬态操作窗或纯视觉等待用脚本内 1 秒内 `fastFindByImage`（仅视觉服务已配置时可用；英文描述，未命中立刻把同一个 `shot` 传给 `inspect(shot, loc)` 不盲试）；需要看清整页全貌、核验视觉缺陷或挑选归档图时，**直接把 `ScreenshotHandle` 句柄对象传给 `inspect(shot)`**（或 `inspect("说明", shot)`）让图片内联返回，**不要传 `shot.savedPath` 字符串，也无需再调外部读图工具重读同一张图**。
   - **五类事实判定**：报错先分清「动作未下发」与「已下发但结果不符」，不靠盲重试掩盖不确定副作用，始终按实测事实判定：**通过 / 失败 / 阻塞 / 无法判定 / 未执行**。
3. **主动探索与增量归档**
   - 结合裁切/屏外注解与画面布局常识主动滑动探索长页、横向条与折叠区（树不输出滚动属性，勿据此假定不可滚），按具体可见内容变化判滚到底；遇局部模态浮层先摸清浮层本身再关闭继续底层。
   - 页面与功能档案的完整采集口径见 [tea-archive](../tea-archive/SKILL.md)（[references/app-map.md](../tea-archive/references/app-map.md) 的「页面档案通用标准」）；尚无项目档案时用 `check_notes.py --init` 建骨架，每攒满 **2～3 个新页面（或结束前）** 按 [tea-archive](../tea-archive/SKILL.md) 增量落盘。
4. **会话收尾、交付与格式校验**
   - **何时调用 `landing`**：本轮测试或探索完成、或确认阻塞且不再需要继续操作设备时，调用 `landing` 结束设备会话、清空 REPL 并获取 `ended_at` 与 `duration_s`（`runs/<run_id>/` 下的 `trace.jsonl`、`shots/`、`trees/`、`logs/` 会完整保留，供收尾对账与报告引用）。
   - **对账、脱敏与写报告**：写报告与更新档案前可对照 `runs/<run_id>/trace.jsonl` 与开场 `preflight.goal` 核对事实，确保档案、`result.md` 与 `landing.note` 绝不含 `credentials.yaml` 明文凭据；动笔写 `runs/<run_id>/result.md` 前必读 [references/test-results.md](references/test-results.md)。
   - **文档格式校验**：[check_notes.py](../tea-archive/scripts/check_notes.py) 用于校验 App 档案（`projects/<项目名>-<platform>`）与测试报告（`runs/<run_id>/result.md`）是否存在目录命名后缀、YAML、目录结构、链接失效或明文凭据等格式错误；新建或修订文档后运行 `python3 <tea-archive_dir>/scripts/check_notes.py projects/<项目名>-<platform> --run runs/<run_id>`（无项目目录时仅传 `--run runs/<run_id>`）确认 **0 Error**。

---

## 三、通用编排语义模式

以下常见编排模式**仅供参考**，实际编写时按当前场景自由组合或裁剪；精确签名、参数范围与运行时不变量以 `tea_get_api_reference` 为准：

```ts
// 模式 1：状态判定（基线采集 → 连续动作 → 前后对比断言）
const readState = (snap: { tree: string }) =>
  parseTree(snap).find((n) => n.id === "<状态节点ID>")?.text ?? null;

const before = readState(await tea.uiTree());
await tea.click({ matchText: "<入口>" });
await tea.click({ matchText: "<变更动作>" }); // 连续动作依赖选择器自动等待，无需额外 sleep

const afterSnap = await tea.uiTree();
const after = readState(afterSnap);
const passed = before !== after && after === "<预期状态>";
inspect({ passed, before, after, page: afterSnap.page });
if (!passed) {
  inspect("assert-mismatch", afterSnap.page, afterSnap.tree);
}
```

```ts
// 模式 2：条件分支（前置条件守卫 + 多结果分流，未知分支才交回主模型）
const cur = parseTree(await tea.uiTree());
if (cur.find((n) => n.text?.includes("<可选前置弹窗/拦截项>") && n.visible)) {
  await tea.click({ matchText: "<关闭或放行按钮>" });
}
await tea.click({ matchText: "<主路径动作>" });

const fb = await tea.waitTransient({ matchText: "<预期瞬态反馈正则>", matchMode: "regex" });
if (fb.matched) {
  inspect({ branch: "transient", kind: fb.kind, text: fb.text });
} else {
  const nextSnap = await tea.uiTree();
  const next = parseTree(nextSnap);
  if (next.find((n) => n.text?.includes("<已知页内分支特征>"))) {
    inspect({ branch: "in-page", page: nextSnap.page });
  } else {
    inspect("unknown-branch", nextSnap.page, nextSnap.tree);
  }
}
```

```ts
// 模式 3A：有界空间遍历（命中即停 + 可见内容指纹判边界，防无限滑动）
// 无需额外 sleep；连续 uiTree() 会自动保持 >= 1s 间隔
let prevSig = "";
let hit = null;
for (let step = 0; step < 8; step += 1) {
  const tree = parseTree(await tea.uiTree());
  hit = tree.find((n) => n.text?.includes("<目标特征>") && n.visible);
  if (hit) break;
  const sig = tree.filter((n) => n.visible && n.text).map((n) => n.text).join("|");
  if (sig === prevSig) break; // 可见内容不再变化，视为到达边界
  prevSig = sig;
  await tea.swipe({ direction: "up", distance: 55 }); // 局部容器滚动可加 within
}
inspect({ found: Boolean(hit), center: hit?.bounds?.center });

// 模式 3B：异步等待（优先用选择器内置 timeoutMs 或 waitTransient，禁止短间隔轮询 uiTree）
// 1. 后续还要操作目标控件时，直接用选择器内置等待：
//    await tea.click({ matchText: "<加载完成后出现的按钮>", timeoutMs: 2500 });
// 2. 等待系统通知或 Android Toast 时用事件驱动 waitTransient：
//    const fb = await tea.waitTransient({ matchText: "<完成提示>", timeoutMs: 5000 });
// 3. 仅当确需观察纯展示态就绪时，做极小次数有界复查（直接依赖 uiTree >= 1s 自动间隔，不加短步 setTimeout）：
let readySnap = null;
for (let i = 0; i < 4; i += 1) {
  const snap = await tea.uiTree();
  if (parseTree(snap).find((n) => n.text?.includes("<就绪特征>") && n.visible)) {
    readySnap = snap;
    break;
  }
}
inspect({ ready: Boolean(readySnap), page: readySnap?.page ?? null });
```

```ts
// 模式 4：截图与视觉定位（留证不看图只调 screenshot；看图必须传 shot 句柄对象才会内联）
await tea.screenshot(); // 仅留证：路径已自动记入 timeline，无需 inspect

const shot = await tea.screenshot();
// 需要主模型直接看图时：inspect("当前页面", shot); // 传 shot 对象才内联，勿传 shot.savedPath
const loc = await tea.fastFindByImage(shot, "<concise English visual description>"); // 仅视觉定位已配置时调用；未配置时直接 inspect(shot) 看图
if (loc.ok && loc.present) {
  await tea.click(loc);
  inspect({ clicked: true, page: (await tea.uiTree()).page });
} else {
  inspect("visual-miss-handoff", shot, loc); // 直接交原图句柄与返回结果，不换词盲重试
}
```
