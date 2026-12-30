# Agent Note: 用平台中立的执行模型公理指导多步脚本并守住单源边界

Status: implemented

> 后续决策：[2026-12-30-fail-fast-wait-and-android-targeted-text.md](2026-12-30-fail-fast-wait-and-android-targeted-text.md) 部分取代了本篇“双端对称通过 `tea.typeText` 传入 `SecretRef`”及“暂不改造 `waitFor` 超时语义”的阶段性决定（Android 改用 `node.typeText` 目标绑定输入，`waitFor`/`waitForPage` 改为默认超时抛 `wait_timeout` 与 10 秒限幅告警），其余执行模型与平台中立边界保持不变。

## Problem

一次匿名真实 App 端到端测试回放中，总耗时约 33 分钟里大部分时间消耗在模型往返与碎片化单步调用（超半数 `tea_run_code` 仅执行 0–1 个动作、全程未使用 `waitFor` 并写下百余次 `sleep`），且同时暴露了四类相互制约的契约问题：

1. [内置手册](../../../../mcp_server/src/guidance.ts) 末尾的 18 行单步示例只演示“点击一次并等待”，容易强化保守拆步，却未点明 `tea.*` 失败会抛出带 `code` 的 `Error` 以及未 `inspect` 的中间值留在脚本内存。
2. 在外部程序化包装宿主（如 PTC / code-mode）下，模型可能误滤图片块或切片截断超长手册；但如果为了特定客户端在 MCP 中写宿主专属提示或配置指南，会破坏 TEA 作为通用 MCP 服务器的平台中立性。
3. 执行期基线/相邻控件核对原本写在 [tea Skill](../../../../skills/tea/SKILL.md)，既让独立接入 `tea-mcp` 的调用方看不到，也与运行手册重复；同时多处文案要求 AI 主动防明文/自查脱敏，甚至诱使模型在收尾修改运行留痕。
4. 开屏倒计时按钮文本跳变触发了双端 `stale_element`，需要权衡是否放宽元素身份守卫。

## Decision

本决策取代 [让 TEA 的设备执行、QA 协作和应用档案可以独立使用](2026-12-25-decouple-mcp-from-skills.md) 中“将基线与相邻状态核对留在 `tea` Skill”及“在运行手册中笼统禁止外部 CLI”的部分，其余三层解耦架构保持不变：

- **用精炼执行模型与去业务化通用蓝图取代单步微操示例**：删除 [内置手册](../../../../mcp_server/src/guidance.ts) 末尾的单步业务示例及 [参数定义](../../../../mcp_server/src/params.ts) 中 `description` 的单步微操案例，将多步子目标执行、状态等待优先与最小化 `inspect` 前置到高权重入口（`SERVER_INSTRUCTIONS`、`tea_run_code` 工具与参数描述）。手册顶部压缩为克制精炼的 `Execution Model`（明确当前快照已有目标直接操作、仅在等变化时调 `waitFor`）、`Operating Constraints` 与一段**零业务词汇、零平台专属词、可读且可经 [转译器](../../../../mcp_server/src/repl/transpile.ts) 编译的两阶段多步 `Execution Pattern` 通用蓝图**（以不丢任何真实约束与蓝图清晰度为前提，不削足适履迎合旧字节上限；其中 Stage 1 示范静默 `await tea.screenshot()`，Stage 2 终态示范 `inspect({ ... }, finalShot)`，直观区分中间留证与当轮直接看图）；将 `tea.sleep` 的最后手段强负面门禁以单一真源集中落在 `Core API` 末尾的 `tea.sleep` 声明处，按平台动态呈现等待 API（Android 含 `tea.waitForPage`，iOS 不泄露 Android 专属接口），并将动作前留基线、动作后核对目标与相邻控件下沉至 MCP 作为唯一真源。
- **消除多步脚本高频运行时陷阱**：在 [等待封装](../../../../mcp_server/src/repl/worker-wait.ts) 中将 `waitFor` 回调返回 `false` 与 `null`/`undefined` 同等视作“未命中继续轮询”，兼容 JS/TS 惯用的短路复合条件 `cond && snap.find(...)`；仍严格拒收 `true` 与非当前快照节点（延续 [等待决策](../feature/2026-12-23-wait-for-ui-node.md) 拒绝布尔命中的边界），并在返回 `true` 时显式提示将否定条件前置（`!gone && target`），消除 `node && !gone` 写反时的排障摩擦；同时在 [树解析器](../../../../mcp_server/src/tree-parser.ts) 反序列化时令子节点自动继承父节点 `appId`（跨窗口与兄弟根节点不泄漏），无损还原双端序列化省去同包重复 `app-id` 的压缩，避免 `n.appId === app` 在子节点恒为 `undefined` 引发静默超时。
- **宿主侧 `SecretRef` 零明文直通**：为 `tea.typeText` 与 `tea.setClipboard` 在 Android / iOS 双端对称新增平台中立联合入参 `SecretRef`（`{ secretRef: "<workspace-relative .yaml|.yml|.json>#/<key/path>" }`，实现位于 [secret-ref.ts](../../../../mcp_server/src/kernel/secret-ref.ts)）。MCP 宿主进程在 `workspace_root` 严格沙箱边界内（`realpath` 校验、禁进 `runs/`、只取标量叶子、不开放 `process.env`）现读现输给双端 Helper，明文永不进入 JS 沙箱、`trace.jsonl` 与 `timeline:`（统一记录 `redacted: true` / `[REDACTED]`），双端 Helper 零改动；离线 [归档校验脚本](../../../../skills/tea-archive/scripts/check_archive.py) `--overview` 对 `credentials.yaml` 仅输出无明文键路径，[tea Skill](../../../../skills/tea/SKILL.md) 引导登录直接传指针，消除模型把密码明文写入工具调用记录的安全顾虑与中断。
- **守住通用 MCP 边界**：不向 MCP 描述、运行手册或 README 引入任何针对特定客户端/执行器的特化文案或额外配置要求；[工具定义](../../../../mcp_server/src/tools.ts) 仅以平台中立语言要求在首次设备操作前调用并完整读取 `tea_get_api_reference`。
- **明确 `runs/` 与外部 CLI 边界**：删除运行手册中笼统的外部 CLI 禁令，避免误伤离线脚本等合法工作流；允许按需只读本轮 `runs/<run_id>/`，统一禁止读取历史 `runs/` 与修改任何运行留痕。[tea Skill](../../../../skills/tea/SKILL.md) 仅在 `preflight` 前离线查档处声明不读 `runs/` 且页面/功能档案仅作历史参考、界面事实以最新实测为准；[报告规范](../../../../skills/tea/references/test-results.md) 明确真实经过时间与单次样本不外推。
- **明文防护交由确定性脚本**：删除 Skill、归档文档与双语 README 中要求 AI 主动防明文、避明文的文案与约束，保留工作区 `credentials.yaml` 存放说明与 [归档校验脚本](../../../../skills/tea-archive/scripts/check_archive.py) 的自动扫描告警。
- **保持双端 `S1a` 零正则身份守卫不动**：继续由 [Android 引用注册表](../../../../apps/android-helper/app/src/main/java/dev/tea/androidhelper/helper/ElementRefRegistry.kt) 与 [iOS 引用注册表](../../../../apps/ios-helper/Packages/TeaIosCore/Sources/TeaIosCore/ElementRefRegistry.swift) 执行严格对称相等校验（对自身全空的匿名容器复用瞬移另由[匿名空壳矩形守卫](2026-12-29-helper-zorder-bounds-and-ios-focus.md)做零开销几何补充）。

## Alternatives considered

**为特定 PTC / code-mode 客户端增加宿主转发提示或配置建议。** 曾在讨论中考虑在工具描述中针对外层代码包装器提示转发图片对象，或为特定客户端提供跳过 code-mode 的配置片段。放弃原因：TEA 定位为通用 MCP，不应把宿主差异转嫁给用户配置或污染通用协议描述。

**保留具象单步业务示例、为了硬凑旧字节上限删减约束/写代码高尔夫，或照搬通用 PTC 的 `Promise.all` 并发只读条款。** 放弃原因：具象单步示例会锚定单动作拆步惯性，而为了压进旧字节上限删掉参数边界（如 `integer`、`physical px`、`Successful actions`、`both positive integers or both omitted`）或把蓝图压成单字母代码高尔夫会直接损害模型准确性；因此坚持“零约束损失 + 可读两阶段蓝图”，仅做无损散文去重。同时 TEA 驱动的是单台有状态移动设备，受 [等待决策](../feature/2026-12-23-wait-for-ui-node.md) 的单等待互斥与 500ms 读树节流约束，必须用 `await` 串行接力状态，不能并发抓树。

**将 `tea.sleep` 硬门禁重复写在顶部执行模型与多个工具描述中，或直接改造 `tea.waitFor` API 签名。** 放弃原因：多处复述违背单一信息源原则，将硬门禁集中挂在 `Core API` 末尾的 `tea.sleep` 声明上方即可在调用前形成直接阻力；在先验证高权重入口前置与通用蓝图的实测效果前，暂不提前引入 `tea.waitFor` 签名变更或运行时提醒复杂度。

**通过大幅删减 TypeScript API 签名将手册强压到约 8KB。** 放弃原因：完整类型签名与参数范围是防止模型猜错参数的主要依据；删除单步示例与冗余措辞后自然落在约 10.8–12.0KB（在既有预算内），无需以牺牲可读性和签名完整性为代价继续硬砍。

**执行期一刀切禁止读取本轮 `runs/`。** 曾短暂采纳该方案，但在交叉审查中发现与 [tea-archive](../../../../skills/tea-archive/SKILL.md) 长探索中途落盘及收尾拷图产生流程摩擦，且只要中间结果默认留在脚本内存并禁止翻阅历史 `runs/` 与修改留痕，放行本轮只读更平衡。

**仅给 `tea.typeText(plaintext, { redact: true })` 加脱敏参数，或允许 `SecretRef` 读取 `process.env` 环境变量。** 放弃原因：仅在调用参数加 `redact: true` 时，明文仍必须先写入模型发出的工具调用参数与 `run_code_start.code`，无法消除安全警觉模型（如 GPT）拒写明文入参的问题；而开放 `process.env` 会引入提示注入外泄宿主机 API Key 等高危风险，将 `SecretRef` 严格限定在工作区内结构化配置文件并禁止回流到 JS 沙箱才是安全最小面。

**引入 `sensitive` 参数或在 Skill 中强化 AI 主动脱敏检查。** 放弃原因：AI 侧自查负担高且易在收尾诱发篡改 `trace.jsonl` 的反作用；明文输入现由宿主侧 `SecretRef` 从源头消解，归档与报告侧的明文兜底检测仍由 `check_archive.py` 确定性脚本承担。

**用正则擦除数字或倒计时后缀以放宽 `stale_element` 判定。** 逻辑推演表明：在列表视图复用下，同一 `resourceId` 槽位常承载价格、房号、计数、删除项数或纯数字单元格，抹除数字会导致静默错点其他条目，且操作系统无通用的“仅倒计时”无障碍属性（该反例为逻辑推演所得，未另作真机对照实验）。偶发倒计时刷新可由调用方直接按坐标点击或捕获 `stale_element` 后重选恢复，不值得削弱 `S1a` 护栏。

## Consequences

运行期规则与 QA 协作流程的职责边界更清晰，单源契约由 [契约门禁测试](../../../../mcp_server/test/contract-gates.test.ts)、[端到端工具测试](../../../../mcp_server/test/tools-and-e2e.test.ts) 与 [运行时内核测试](../../../../mcp_server/test/repl-kernel.test.ts) 共同守卫。

代价在于：在强制外层 PTC 包装的宿主上，若外层包装代码未按宿主自身规范转发图片对象，仍可能首次出现丢图并需自纠；同时放行本轮 `runs/` 只读后，减少冗余读盘依赖 `Execution Model` 的内存消化原则而非硬禁令。

**证据边界与重新评估条件。** 首次实测回放（仅改动工具返回内的 `Execution Model` 抽象条文、尚未前置到 `SERVER_INSTRUCTIONS` / `tea_run_code` 描述且未配通用执行蓝图时）显示快思考模型在原生工具模式下仍频繁拆步与 `sleep`，因此追加了高权重入口前置、`tea.sleep` 签名级强负面门禁与去业务化 `Execution Pattern`。当前完整收口版尚未完成同任务受控对照复测，不能直接宣称已实现固定倍数的提速。后续应在相同测试目标下对照登录/子目标所需 `tea_run_code` 次数、`waitFor`/`waitForPage` 与 `sleep` 比值、多余 `inspect(shot)`/`inspect(tree)` 次数及验收正确率；若实测仍高比例惯性写 `sleep`，再基于实测数据评估引入运行时 `<system-reminder>` 软纠偏或降低 `tea.waitFor` 调用摩擦。
