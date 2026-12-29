# TEA Agent Notes

一篇笔记回答一个将来还可能遇到的选择。代码能说明现在怎么做，测试能说明哪些行为要保留。如果读完两者，下一位维护者仍可能因为不知道当初放弃了什么而重踩旧坑，就值得记录。普通改名、局部修补和测试流水账可以省略。

## 放在哪里

路径为 `状态/类别/YYYY-MM-DD-英文短标题.md`。日期取主题首次提出日，补记时查原提案和 Git 历史。状态变化保留文件名。按需建目录，用相对 Markdown 链接互引，直接搜索目录，不另建索引。

类别按决策影响选择一个。运行时设计用 `architecture`，新增能力用 `feature`，修复缺陷用 `bug-fix`，删减能力或实现用 `simplification`，工程流程用 `process`，测试策略用 `testing`。

## 写什么

正文用中文。保留下面的标题和状态标记，方便检索。已实施的笔记采用以下结构。

```markdown
# Agent Note: 说明做出的选择

Status: implemented

## Problem
什么情况下需要做选择？哪些目标相互制约？

## Decision
实际采用了什么做法？适用到哪里？

## Alternatives considered
**备选方案名称。** 写明当时考虑过它的原因和放弃它的依据。

## Consequences
得到什么，承担什么代价？哪些新证据值得重新评估？
```

只写真正讨论或试过的备选方案，区分实测、源码判断和推测。缺少依据就去查，仍无法还原时明说缺口。用链接指向实现、测试和调研依据，接口定义留在手册。实测只保留能解释取舍的匿名现象。

## 如何维护

| 目录 | 状态与处理 |
|---|---|
| `proposed/` | `Status: proposed`。尚在讨论或只完成一部分。依次写 Problem、Proposal、Alternatives considered、Acceptance criteria、Risks，使用二级标题。 |
| `implemented/` | `Status: implemented`。用当前实现和验证结果改写提案，按上面的结构说明实际取舍。已交付的决策可以直接补记。 |
| `rejected/` | `Status: rejected — 一句话说明否决原因`。保留原提案及其备选方案，适用于已经明确否决、将来还容易重提的选择。 |
| `archived/` | 仅封存已实施、仍有历史价值但很少再指导工作的记录。保留 `Status: implemented`，紧接下一行加 `Archived: YYYY-MM-DD`，冻结正文。当前行为以活跃记录所指的实现为准。 |

尚未提交的本轮笔记可直接就地修改完善。对已提交的记录：同一决策的路径、名称或证据变了，更新原文；决定本身改变时，不改写旧决策原文，另写一篇并双向链接、说明哪些部分被取代。只要旧理由仍约束未来选择，就保持活跃。移动时同步状态和入站链接。归档取决于指导价值，年龄、篇幅和数量都不能替代判断。参见[为什么要把历史记录与活跃决策分开](implemented/process/2026-12-22-frozen-agent-note-archive.md)。

维护入口见 [tea-agent-notes](../skills/tea-agent-notes/SKILL.md)。本项目参考了 DeepSeek Harness 的 [Agent Notes 规范](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/notes/README.zh.md)和[归档流程](https://github.com/deepseek-ai/deepseek-harness/blob/master/.agents/skills/dsh-archive-agent-notes/SKILL.md)。
