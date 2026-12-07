# TEA 测试 Skill 的调研依据

核对日期：2026-11-16。本文为维护者保留来源，不是 Skill 的必读材料。未运行上游项目的 demo；以下为文档与源码调研。Skill 的实际调用接口以 TEA 为准。

| 来源 | 核对材料 | 借鉴与边界 |
|---|---|---|
| Maestro | [条件等待](https://docs.maestro.dev/reference/commands-available/extendedwaituntil.md)、[视觉断言](https://docs.maestro.dev/reference/commands-available/assertwithai.md) | 明确就绪条件与可观察的验收目标；不照搬 YAML 测试执行方式或 AI 断言的默认可选行为 |
| Appium | [原生与 WebView 上下文](https://github.com/appium/appium/blob/master/packages/appium/docs/en/guides/context.md) | 移动端不同界面的观察能力有差异；不向 TEA 调用者引入不存在的上下文切换工具 |
| Midscene | [补充必要应用知识](https://midscenejs.com/provide-application-knowledge-to-gui-agent.md) | 区分输入、确认与真正生效，按任务补知识；不预先加载整个 App 知识或编造导航路径 |
| ARTEMIS | [MCP 使用规则](https://github.com/google/artemis/blob/351ca8422f7b5b54e80a9c1ce03a222e02415b6b/mcp_server/rules.md) | 借鉴真实探索、结果核验和执行问题反馈；不照搬其 XML 优先策略、脚本交付要求或模型编排 |
| jev-ultrafast | [操作与目标选择](https://github.com/browser-use/jev-ultrafast/blob/cf3c406f0fc4becff8986ed4d4d37b7b9f102e45/jev_ultrafast/model.py)、[问题描述](https://github.com/browser-use/jev-ultrafast/blob/cf3c406f0fc4becff8986ed4d4d37b7b9f102e45/jev_ultrafast/questions.py) | 给定观察、候选与目标，独立选择后由调用方组合；不把整套服务端运行循环描述成 TEA 已有能力 |
| mobile-jev-ultrafast | [移动端决策请求](https://github.com/cnhuye/mobile-jev-ultrafast/blob/c275fd2519df810267560a11f638325997198ddd/src/mobile_jev_ultrafast/model.py) | 实际候选与局部操作判断；不能把该项目预测完成的做法当成 TEA 测试通过标准 |
| jev-browser | [调用者 Skill](https://github.com/Ying-Kai-Liao/jev-browser/blob/b407745d1c670e6738118c5e11726916f02bfa5a/skills/jev-browser/SKILL.md)、[执行逻辑](https://github.com/Ying-Kai-Liao/jev-browser/blob/b407745d1c670e6738118c5e11726916f02bfa5a/src/session.mjs) | 一个可观察结果、材料自包含、模糊或阻塞时交还调用者；不复制它的工具名与状态接口 |
| TypeSafe | [Noul](https://docs.typesafe.ai/primitives/noul.md)、[Choice](https://docs.typesafe.ai/primitives/choice.md)、[Score](https://docs.typesafe.ai/primitives/score.md)、[构建原则](https://docs.typesafe.ai/concepts/how-to-build-with-system-one.md) | 区分是非概率、互斥选择与有序评分，批量独立问题，调用方处理不确定性 |
| TypeSafe 图片示例 | [扫描记录](https://docs.typesafe.ai/cookbooks/reading_scanned_documents.md)、[画面帧判断](https://docs.typesafe.ai/cookbooks/feeder_watch.md)、[OCR 图像核对](https://docs.typesafe.ai/cookbooks/ocr_confidence_bounding_boxes.md) | 图片可用于存在判断、类别选择与明确的可见证据核对；标题出现“评分”不一定使用 Score，需按代码区分 |

## 本项目示例的来源边界

- 文字提示批量判断、实际候选选择、画面状态分类，借鉴上述局部问题与明确分支的用法，已按 TEA 的 MCP 参数重写。
- 键盘遮挡、麦克风图标与卡片文字可读程度，是面向 TEA 移动端场景设计的示例，不声称上游运行过同样的用例。
- Score 的可读程度例子依据官方有序档位契约设计；不声称浏览器自动化项目普遍用 Score 验收整条流程。
- Skill 对 tree 与视觉采用平等的场景选择，遵循 TEA 用户要求；不照搬其他项目的优先级。
- 调用者可以通过工具编排或简短脚本串接已确定的 TEA 操作，这是当前用户明确提出的方向。Skill 不提供绕过 MCP 的设备驱动脚本。

## 应用功能视图与持续记忆（2026-11-17）

本轮重新核对项目旧稿及以下上游文档、研究。这里记录设计来源，不增加调用者的必读文件，也不声称已经运行这些系统或验证其性能。知识维护由 Agent 直接编辑文件完成。

### TEA 已有设计的继承

[App Map 与功能测试工作区旧稿](../temp/2026-10-16-app-knowledge-and-test-workspace.md) 的第 2.1、5、6、11 节已经提出：索引是地图入口，页面链接表达导航，按目标读取相关知识，探索后直接更新所属页面／功能，使用稳定身份、别名和 Markdown 关联。

当前沿用以页面为主体的 App 地图：应用概览链接页面，页面说明功能与跳转，每轮测试和探索补充已有认识。截图单独保存并作为页面外观参考；UI 结构和功能位置按用户要求改用 Markdown 内嵌的简单 HTML 示意。测试要求与结果随运行保存，地图和探索方法保持平台中立。

### 互联网调研与实际取舍

| 来源 | 相关设计 | TEA 中的落点 |
|---|---|---|
| [REA 主 Skill](https://github.com/morluto/rea/blob/af062e7a2d290fec4307fb9444298a13c2fea630/.agents/skills/reverse-engineer-anything/SKILL.md) 与 [文档维护规范](https://github.com/morluto/rea/blob/af062e7a2d290fec4307fb9444298a13c2fea630/docs/development/documentation.md) | 先读摘要、复用已有认识、按需展开；同一主题保留权威归属 | 主 Skill 管日常流程，参考按场景读取；索引指向主要正文，关联内容引用它 |
| [Claude Code：Memory](https://code.claude.com/docs/en/memory) | 简短入口索引与按需读取的主题文件；随工作积累、修正内容 | 从应用概览查目标页面及相关笔记，避免每次全文加载；不采用其特定文件名、加载限额或产品自动行为 |
| [OpenClaw：Memory](https://docs.openclaw.ai/concepts/memory) 与 [Memory Wiki](https://docs.openclaw.ai/plugins/memory-wiki) | 运行记录与整理后的长期记忆分开；来源、主题页面及可导航 Wiki 的组织 | 运行短记整理进当前功能知识，明确缺口和冲突，维护入口与链接；不引入其后台整理、索引插件或存储实现 |
| [Cline：Memory Bank](https://docs.cline.bot/prompting/cline-memory-bank) | 项目背景、当前上下文和进展形成持续维护的资料体系 | 保存当前功能认识及未了解部分；按测试范围读取，不套用开发项目文件清单或每次全库读取 |
| [A-MEM: Agentic Memory for LLM Agents](https://arxiv.org/abs/2502.12110) | 围绕笔记建立上下文关联，新记忆也可能促使已有记忆更新 | 新发现先查已有主题，决定新增、合并、修正和关联；不只追加日志，不引入向量库或自动记忆算法，也不推定 TEA 获得论文中的效果 |
| [GraphWalker](https://graphwalker.github.io/) | 用状态和转换表达系统交互及模型测试 | 用条件、操作、状态变化和功能依赖描述行为；不要求可执行图模型、遍历引擎或声称穷尽应用 |
| [Obsidian：Internal links](https://help.obsidian.md/links) | 笔记通过链接、标题锚点及命名关系组织可导航知识 | 保持稳定身份与别名，维护页面、功能、笔记的关联；以可直接阅读的 Markdown 为载体，不依赖特定编辑器 |

### 当前知识维护原则

- 索引介绍已确认的应用能力并链接页面；页面与功能节点用 Wikilink 连接，操作文字说明关系含义。
- 每轮测试根据实际发现新增、补充或修正已有内容。只保存已确认的信息，没有新增时不制造内容。
- 当前认识持续整理，运行档案保留历史；引用旧资料不等于重新验证。
- 平台是适用条件之一，功能视图以业务对象、能力、状态和关系为主体。平台中立的知识规范不代表执行工具已支持所有平台。

### 职责调整后的文档位置（2026-11-17）

上述材料作为设计来源保留。当前 [tea](../../skills/tea/SKILL.md) 维护核心测试操作，并在测试入口查当前 App 的存档；[tea-knowledge](../../skills/tea-knowledge/SKILL.md) 说明项目资料、页面与功能节点、链接维护和结果交付；[tea-discover](../../skills/tea-discover/SKILL.md) 探索尚不清楚的页面、功能和跳转。三个交付 Skill 存于根目录 `skills/`，各自包含必要规则；仓库维护用 `wikilink` 保留在 `.agents/skills/`。这些职责和 HTML UI 示意写法来自 TEA 用户的要求，不是上游项目的新结论。
