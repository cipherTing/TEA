# Agent Note: 在分发前校验完整调用

Status: implemented

## Problem

按位置取参再检查对象会丢失多传的位置。把手势范围写在第二个参数时，设备收到的可能是一次全屏滑动。先整理批量目标的键名，也会把两个目标悄悄合成一个。

## Decision

[注册表](../../../../mcp_server/src/protocol/method-specs.ts)为每个 RPC 声明完整参数元组。[分发入口](../../../../mcp_server/src/kernel/index.ts)先验证整次调用，再把推导出的类型交给业务层。先检查选项容器和批量目标的原始键，再解析字段。否则非普通对象可能变成空选项，保留键也可能在解析时丢失。键名冲突在归一化时报告。外层工具通过自己的[输入定义](../../../../mcp_server/src/params.ts)拒绝未知字段。

沙箱负责跨进程后无法还原的信息，包括包装前的位置参数数量、节点归属和选择回调。设备能力与实时目标仍在执行时核对。相关决策见[点击目标](../simplification/2026-12-23-point-only-screen-clicks.md)和[等待节点](../feature/2026-12-23-wait-for-ui-node.md)。

## Alternatives considered

**在每个动作内分开检查。** 局部检查无法找回分发时丢掉的参数，重复声明也容易形成相互冲突的默认值。

**让沙箱完整编译 TypeScript。** 这会增加脚本执行准备工作，仍然需要处理 JavaScript 和动态生成的参数。已有的 Zod 足以校验真正传入的值。

## Consequences

参数错误在动作派发前暴露。增加 RPC 时同步补齐[参数矩阵](../../../../mcp_server/test/contract-gates.test.ts)。[内置手册](../../../../mcp_server/src/guidance.ts)负责面向调用方的签名与执行约束。
