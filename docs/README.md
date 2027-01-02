# Shuriva 文档目录

当前应用统一从 `/community` 进入。早期设计基线、验收记录和审查报告保留当时的页面与文件路径。运行和测试方式以[项目说明](../README.md)为准。

| 要查的内容 | 入口 |
| --- | --- |
| Community 日常操作与验收 | [八个阶段的使用范围和验收记录](acceptance/2026-12-17-community-workflows.md) |
| 工作台日志 | [AI 执行日志与工作台运行日志](design/APP-IA.md#运行日志) · [助手链路验收与真实多轮复测](acceptance/2026-12-18-assistant-traces.md) |
| Community 业务工作台 | [业务语义与六阶段验收](acceptance/2026-12-18-business.md) |
| Community 发布验收 | [分阶段门槛与 AI 结果评测](acceptance/2026-12-18-release.md) |
| Community 运维 | [部署与健康检查](operations/deployment.md) · [离线备份和恢复](operations/backup.md) |
| 工作台架构、查询协议与组件扩展 | [工作台生成架构](architecture/workspace-generation-architecture.md) · [原生 SQL 三库验收](acceptance/2026-12-26-native-sql.md) · [助手提案与执行核验](acceptance/2026-12-26-assistant-execution.md) |
| 发布前协议清理 | [分阶段测试、独立架构审查和存储影响](acceptance/2026-12-17-pre-release-contracts.md) |
| 大文件和复杂函数治理 | [职责拆分、分阶段验证与独立复审](acceptance/2026-12-17-complexity.md) |
| 架构治理与质量基线 | [同类能力扩展、18 项变更演练与回归对照](acceptance/2026-12-28-locality.md) · [八阶段变更、回归与独立审查](acceptance/2026-12-17-architecture-governance.md) · [AI 编辑与查询授权复验、51 个浏览器场景及终审](acceptance/2026-12-17-architecture-followup.md) |
| 业务块独立操作与明细 | [阶段验收、真实多轮对话和架构复审](acceptance/2026-12-16-owned-subviews.md) |
| 数据源结构、权限和分析 | [使用与实现](architecture/workspace-generation-architecture.md#数据源权限与结构) · [当前授权与验收](acceptance/2026-12-26-native-sql.md) |
| 数据库查询与写入授权 | [操作入口及安全边界](architecture/workspace-generation-architecture.md#数据库查询与逐次写入授权) · [分阶段验收与独立复审](acceptance/2026-12-16-database-engine.md) |
| REST API 与 GraphQL 数据源 | [配置、AI 生成与工作台读取](architecture/api-datasource-plan.md) · [逐次授权与恢复](architecture/api-datasource-plan.md#操作表单与授权) · [八阶段验收与复审](acceptance/2026-12-17-api-sources.md) |
| 数据处理历史方案 | [已退役的条件显示与高级公式](acceptance/2026-12-15-display-rules.md) · [技术选型与初始设计](architecture/data-processing-plan.md) · [表达式候选库对照实验](references/expression-engine-comparison.md) |
| 组件私有脚本 | [AI 展示脚本、授权探针与浏览器隔离](architecture/browser-script-transforms.md) · [本地性能对照](architecture/browser-script-transforms.md#4-验证) · [早期实施记录](acceptance/2026-12-15-browser-transforms.md) |
| 工作台助手重规划与交付 | [五阶段独立验收与性能对照](acceptance/2026-12-29-assistant-decisions.md) |
| 助手自主决策 | [五阶段重构与对照验收](acceptance/2026-12-29-assistant-autonomy.md) |
| 用户验收工作台 | [移除独立业务验收后的 DeepSeek Flash 页面实测与执行日志](acceptance/2027-01-01-agent-user-review.md) |
| 统一工作台提案 | [删除独立编辑规划后的七轮 DeepSeek Flash 实测与错误分析](acceptance/2027-01-01-agent-unified-edits.md) |
| Agent 架构与真实模型对照 | [工具职责、业务验收和故障触达对照](acceptance/agent-responsibilities-deepseek-flash.md) · [工具协议与纠错重构对照](acceptance/agent-protocol-deepseek-flash.md) · [DeepSeek Flash 四轮业务验收、故障恢复和 Token 明细](acceptance/2026-12-31-agent-architecture.md) |
| 工作台助手显示效果与自主纠错 | [五阶段验收、28 项对照和性能记录](acceptance/2026-12-29-display-evidence.md) |
| 工作台助手失败说明与任务恢复 | [五阶段本地对照、能力边界和压力验收](acceptance/2026-12-29-assistant-recovery.md) |
| 现有工作台追加统计与调整布局 | [工作台布局与画布反馈](architecture/workspace-generation-architecture.md#工作台布局与画布反馈) · [早期增量编辑和动态布局验收](acceptance/2026-12-15-workspace-evolution.md) |
| 业务表格 | [交互规则、数据边界与分阶段验收](acceptance/2026-12-14-table.md) |
| 统一操作引擎 | [Knex 与 Directus 选型、操作协议和六阶段计划](architecture/action-engine-plan.md) · [独立方案评审](reviews/2026-12-14-action-engine-plan.md) · [阶段 2、3 验收与复审](acceptance/2026-12-14-action-engine.md) · [阶段 4 单条备注试点](acceptance/2026-12-14-note-pilot.md) · [阶段 5、6 文件、沙箱与组合验收](acceptance/2026-12-14-workflows.md) |
| 工作台助手重构 | [系统规划与分阶段验收](architecture/workspace-assistant-refactor-plan.md) · [独立方案评审](reviews/2026-12-13-workspace-assistant-plan.md) · [阶段验收](acceptance/2026-12-13-assistant-turns.md) · [独立架构审查](reviews/2026-12-13-assistant-architecture.md) |
| 功能验收与操作步骤 | [第一阶段验收](acceptance/phase-1-acceptance.md) · [AI 配置与连接](acceptance/phase-2-ai-connection-acceptance.md) · [数据源结构](acceptance/phase-2-datasource-metadata-acceptance.md) |
| 产品信息架构与视觉设计 | [页面与入口](design/APP-IA.md) · [设计规范与实施状态](design/DESIGN-SYSTEM.md) · [v1.0 设计方向](design/DESIGN-SYSTEM-v1.0.md) |
| 外部技术参考 | [Retool 技术参考](references/retool-technical-reference.md) |
| 工程审查与修复记录 | [2026-12-12 架构审查](reviews/2026-12-12-architecture/README.md) |
| 前六阶段重构的验证与升级注意事项 | [2026-12-13 重构验收](acceptance/2026-12-13-workspace-refactor.md) |
| 第七至第九阶段 | [代码质量、性能与上线演练](acceptance/2026-12-13-quality-and-production.md) · [全项目独立架构审查](reviews/2026-12-13-architecture.md) |
| 独立架构审查后续 | [四项修复、验收与复审](acceptance/2026-12-13-architecture-followup.md) |

## 开发文件放在哪里

- 通用控件在 [基础 UI](../src/components/ui/)。[页面分栏](../src/components/layout/workspace-split-view.tsx)负责工作台与助手面板的布局。工作台业务组件按类型放在 [workspace-blocks](../src/components/workspace-blocks/)，由[视图注册表](../src/components/workspace-blocks/registry.ts)映射。组件配置和 AI 能力说明在[共享组件协议](../shared/schemas/workspace-blocks/)。查询调度、历史预览与组件私有明细归 [Community 运行时](../src/app/community/workspaces/runtime/)。
- 跨端 Zod 声明按业务契约放在 `shared/schemas/`。工作台存储读取和响应共用当前文档校验。HTTP 路径参数、模型工具协议和历史记录解码各由所属服务端模块的 `schemas/` 维护。调用方导入命名 Schema，在接收输入或读取数据时执行校验。计数展示扩展在自己的独立定义文件里声明属性，供注册表和文档校验复用。[共享协议](../shared/schemas/) · [HTTP 参数](../server/http/schemas/request.ts) · [AI 协议](../server/ai/schemas/) · [工作台存储及响应](../shared/schemas/workspace-response.ts) · [扩展示例](../shared/count-displays/threshold-alert.ts)
- 项目自行维护的第三方类型声明集中在 `types/`，按编译目标分目录。服务端依赖声明放在 `types/server/`，由服务端和相关测试的 TypeScript 配置加载。[现有声明](../types/server/saxen.d.ts)
- 生产 AI 提示词集中在 `server/ai/prompts/`，构建时随服务端发布。评测基线保存在 `tests/fixtures/`，用于与候选提示词对照。[运行时提示词](../server/ai/prompts/) · [评测基线](../tests/fixtures/workspace-prompt-baseline.md)
- 根目录提供项目入口和开发工具指令。技能说明随各自的技能包维护。[项目入口](../README.md) · [项目开发规范](../AGENTS.md) · [Claude Code 入口](../CLAUDE.md)
