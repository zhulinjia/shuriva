# Shuriva 文档目录

| 要查的内容 | 入口 |
| --- | --- |
| 工作台架构、查询协议与组件扩展 | [工作台生成架构](architecture/workspace-generation-architecture.md) |
| 功能验收与操作步骤 | [第一阶段验收](acceptance/phase-1-acceptance.md) · [AI 配置与连接](acceptance/phase-2-ai-connection-acceptance.md) · [数据源结构](acceptance/phase-2-datasource-metadata-acceptance.md) |
| 产品信息架构与视觉设计 | [页面与入口](design/APP-IA.md) · [设计规范与实施状态](design/DESIGN-SYSTEM.md) · [v1.0 设计方向](design/DESIGN-SYSTEM-v1.0.md) |
| 外部技术参考 | [Retool 技术参考](references/retool-technical-reference.md) |
| 工程审查与修复记录 | [2026-12-12 架构审查](reviews/2026-12-12-architecture/README.md) |

## 开发文件放在哪里

- 跨端 Zod 声明按业务契约放在 `shared/schemas/`。HTTP 路径参数、模型工具协议和历史存储解码各由所属服务端模块的 `schemas/` 维护。调用方导入命名 Schema，在接收输入或读取数据时执行校验。计数展示扩展在自己的独立定义文件里声明属性，供注册表和文档校验复用。[共享协议](../shared/schemas/) · [HTTP 参数](../server/http/schemas/request.ts) · [AI 协议](../server/ai/schemas/) · [历史工作台](../server/workspaces/schemas/stored-document.ts) · [扩展示例](../shared/count-displays/threshold-alert.ts)
- 项目自行维护的第三方类型声明集中在 `types/`，按编译目标分目录。服务端依赖声明放在 `types/server/`，由服务端和相关测试的 TypeScript 配置加载。[现有声明](../types/server/saxen.d.ts)
- 生产 AI 提示词集中在 `server/ai/prompts/`，构建时随服务端发布。评测基线保存在 `tests/fixtures/`，用于与候选提示词对照。[运行时提示词](../server/ai/prompts/) · [评测基线](../tests/fixtures/workspace-prompt-baseline.md)
- 根目录提供项目入口和开发工具指令。技能说明随各自的技能包维护。[项目入口](../README.md) · [项目开发规范](../AGENTS.md) · [Claude Code 入口](../CLAUDE.md)
