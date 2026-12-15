# 只读操作与关联列表验收

2026-12-14 · Community · [统一操作引擎方案](../architecture/action-engine-plan.md)阶段 2、3。保留原查询引擎、HTTP 入口、数据源连接和工作台存储。未安装依赖，未增加写入、导出、退款处理器或生产路由。所有业务数据均为临时实例中的合成样例。

## 阶段 2 · 能力目录与候选

- 应用装配统一的只读操作目录。按来源和授权结构列出元数据和查询能力，结构截断时只给元数据。目录只列约束，不携带数据行、凭证或执行对象。只读查询可显式绑定 `data.query@1`，v1 沿用原协议。
- 先验收再进入第三阶段。Oxlint、架构边界、TypeScript、前后端生产构建及产物检查通过。服务端专项 75 项、全量 208 项通过，二者有重叠。Chrome 的 `assistant-turn`、`assistant-records`、`assistant-edit`、`assistant-continuation` 全部通过。PostgreSQL 18.7 和 MySQL 26.7.0 临时实例原查询对照、隔离与恢复检查通过。
- 安全审查发现 v1 对新增操作字段过于宽松。修复后验证 v1 拒绝显式绑定、v2 拒绝未知操作、错误版本、额外 SQL 属性、无证据字段及未开放来源。注册重复或未知能力时拒绝装配。

## 阶段 3 · 查询接入和联动

| 验收 | 直接观察 |
| --- | --- |
| A · 连续查询 | Chrome 从查结构到充值名单再追加累计门槛和趋势。累计恰好 1000 被排除，1500 保留，全部成功交易日汇总为 1100、1900。要求从聚合名单直接下钻时，脚本模型说明限制，名单和原条件保留，未发起新查询。 |
| B · 选择父行 | 真实 SQLite，两位同名会员分别返回 130、120、110 和 210，失败金额 999 被排除，第三人为空。无选择时无子请求。切换取消旧请求，迟到响应不覆盖新结果。父表排序、筛选、翻页、刷新后均需重选。保存后停用测试模型，重开和日常操作新增请求为零。 |
| B · 权限和迁移 | 使用设备与维修记录验证 HTTP、子表独占、父子固定条件、键和控件篡改、读取中撤权、并发隔离、跨源拒绝、故障隔离、修订冲突与引用回填。收窄 AI 可见范围不剥夺已保存管理员独立查询的读取权限。更改父绑定时重新检查子绑定。 |
| B · 映射变化 | 保留关系 ID，将付款人改成推荐人。旧子表停止读取。通过助手重新核实两端，界面核对旧字段 `member_id` 和新字段 `referrer_id`。取消保留原绑定，确认后新预览需重选，放弃修改后原修订保持不变。 |
| E · 混合需求 | 从浏览器提交查询、改备注、导出和退款。脚本模型列明未开放的三项能力。查询可保存，工作台只含读取定义。对比业务库文件、浏览器调用、下载事件与测试服务的 HTTP 观测，未发现业务库改写、导出请求、下载或外部业务调用。 |

### 技术边界

- 只开放已确认的同源关系和普通表。父键须为可无损传递的单列非空文本或安全整数。拒绝复合主键、BIGINT、浮点数、UUID、二进制展示标记、含替换字符的有损值、虚拟表、影子表及外部表。SQLite 非 ASCII 标识符按原名匹配。保守拒绝与二进制展示标记完全相同的真实文本键。
- `rowsFrom` 和 `rowFrom` 分别用于关联列表和同表详情。模型只提出前者的父组件与关系 ID。服务端补齐字段、键类型和映射指纹。表单、动态脚本及用户指定 SQL 不在协议内。文件源保留现有快照查询与查找，未开放本次反向联动。
- 执行时用参数化 `EXISTS` 将授权父行及其条件加入子查询。共享读隔离会话、修订、来源范围、关系、键及父子条件。模型可见范围和管理员读取分别核实，保存前在事务中同步复查会话。用户确认变更后，界面才会将新映射应用到预览。
- 服务端启动时设置 `SHURIVA_DISABLE_RELATED_ROWS=1` 可关闭关联列表。原定义仍能打开，父表和独立组件仍可读。恢复开关后重新核对关系。若字段已不可见或关系已被删除，需要先恢复正确的关系和授权，或另行建立合法绑定。前端、服务端和恢复工具需配套部署，旧版本不保证能打开带新字段的定义。

## 验证与独立复核

| 检查 | 最终结果 |
| --- | --- |
| 静态与构建 | `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build` 均通过。检查 430 个模块的依赖和运行时循环，构建产物成功导入并统计 CSV。 |
| 服务端 | `node --import tsx --test --test-concurrency=5 tests/server/*.test.ts` 独立审查修复后的全量 228 项通过，无失败或跳过。首次全量发现生成上下文保留了隐藏的主键元数据。修正后按授权投影和实际主键列数核验完整性，原回归用例和全量复跑均通过。 |
| Playwright | 项目 `pnpm test:browser` 分批覆盖 28 个不同场景。原有 26 项回归通过，新增关联列表和混合请求均通过。重点复跑 `assistant-edit`、`assistant-read-actions`、`assistant-records`、`related-rows` 共 4 项通过。混合请求首测漏计保存后对同一工作台的只读请求，修正断言后复跑。 |
| 数据库 | 临时 SQLite、PostgreSQL 18.7 和 MySQL 26.7.0 均验证真实 SQL。`scripts/check-live-databases.mjs` 对照两端筛选、主键、分页、排序、指纹和撤销父表 SELECT，验证只读权限与来源隔离。既有文件快照浏览器流程通过。 |
| 负载和恢复 | `pnpm check:load` 在两份各 10 万行的 SQLite 数据上通过既有负载基线。36 张同一计数卡合并到一次结构读取与一次查询，12 个分页请求四轮耗时 512 至 701 毫秒。40 个任务取消后，两源恢复通过。`pnpm check:recovery` 验证原有迁移、密钥、会话、快照和回滚流程。新联动另由临时 SQLite 专项核对恢复时的引用索引。 |
| 模型 | 工作流 8 例和工具箱 7 例均通过 `--check-fixtures` 夹具检查。涉及模型的端到端测试使用本地脚本模型。没有获准的真实模型评测配置，真实模型理解、工具选择与稳定性待验收。 |

数据库、后端、前端分别由 `team-database-engineer`、`team-backend-engineer`、`team-frontend-engineer` 分工实现。另行执行以下独立检查。

- `team-security-engineer` 复核了 v1 限制、SQLite 非 ASCII 外键、二进制键与展示文字碰撞、保存期间退出登录、旧映射重绑及同时替换组件和查询 ID 时的新证据校验。修复后静态复核通过。服务端及浏览器复测覆盖上述边界。
- `team-product-experience` 通过实际 Chrome 入口试用并复走草稿放弃、停用模型、同名选择、空结果、故障恢复和 375 像素窄屏。依据反馈补充“查看关联”按钮提示。一次新服务端配旧静态包的试用失败，前后端配套构建后通过。
- `team-code-review` 独立沿目录、提议、编辑合并、运行、数据源编译与 UI 跟踪实际调用方。用内存实例复现两项问题。第一项是模型可同时更换组件和查询 ID 并移除父约束。现拒绝把原先的关联子表替换成同源同表的新独立查询，正常删除、原有独立列表与凭新证据重绑仍可用。第二项是计数卡独有条件变化会错误触发子表重新授权。现仅父查询或父表绑定的变化向子表传播，原有关联仍在保存时复核实际关系。独立审查方复跑目录与候选测试 7 项并对两项复现做增量复核，未发现遗留阻断问题。主控另跑助手相关 71 项、运行时相关 19 项及浏览器重点回归，统计有重合。

本轮目录承担只读操作发现与启用判断。输入类型、结构范围、会话、修订号及 SQL 执行仍分别由共享协议、助手、工作台用例与数据源服务校验。后续如接入写入、导出或外部调用，须按各自风险设置独立执行权限与确认流程。

## 修改文件

基于规划开始前的工作树逐文件核对。上一阶段的方案与评审文件为本轮基线，保留其他既有修改。无删除。

| 变动 | 目录 | 文件 |
| --- | --- | --- |
| 修改 | `scripts/` | [check-architecture.mjs](../../scripts/check-architecture.mjs)、[check-live-databases.mjs](../../scripts/check-live-databases.mjs) |
| 新增 | `server/actions/` | [read-catalog.ts](../../server/actions/read-catalog.ts) |
| 修改 | `server/ai/` | [binding-evidence.ts](../../server/ai/binding-evidence.ts)、[candidates.ts](../../server/ai/candidates.ts)、[draft-validation.ts](../../server/ai/draft-validation.ts)、[generation-sources.ts](../../server/ai/generation-sources.ts)、[provider.ts](../../server/ai/provider.ts)、[service.ts](../../server/ai/service.ts) |
| 修改 | `server/ai/prompts/` | [workspace-prompt.md](../../server/ai/prompts/workspace-prompt.md) |
| 修改 | `server/ai/schemas/` | [workspace-tool-input.ts](../../server/ai/schemas/workspace-tool-input.ts) |
| 修改 | `server/ai/tools/` | [list-workspace-capabilities.ts](../../server/ai/tools/list-workspace-capabilities.ts)、[types.ts](../../server/ai/tools/types.ts) |
| 修改 | `server/` | [application.ts](../../server/application.ts) |
| 修改 | `server/datasources/adapters/` | [sqlite-worker.ts](../../server/datasources/adapters/sqlite-worker.ts) |
| 修改 | `server/datasources/` | [ai-metadata.ts](../../server/datasources/ai-metadata.ts)、[contracts.ts](../../server/datasources/contracts.ts)、[metadata.ts](../../server/datasources/metadata.ts)、[query-relations.ts](../../server/datasources/query-relations.ts)、[query.ts](../../server/datasources/query.ts)、[service.ts](../../server/datasources/service.ts) |
| 新增 | `server/datasources/` | [related-rows.ts](../../server/datasources/related-rows.ts) |
| 修改 | `server/routes/` | [index.ts](../../server/routes/index.ts) |
| 修改 | `server/routes/workspaces/` | [create.ts](../../server/routes/workspaces/create.ts)、[update.ts](../../server/routes/workspaces/update.ts) |
| 修改 | `server/workspaces/` | [bindings.ts](../../server/workspaces/bindings.ts)、[runtime-validation.ts](../../server/workspaces/runtime-validation.ts)、[runtime.ts](../../server/workspaces/runtime.ts)、[saved-queries.ts](../../server/workspaces/saved-queries.ts)、[service.ts](../../server/workspaces/service.ts)、[shared-reads.ts](../../server/workspaces/shared-reads.ts) |
| 修改 | `shared/schemas/` | [workspace.ts](../../shared/schemas/workspace.ts) |
| 修改 | `src/app/community/workspaces/` | [review-workspace-edit.ts](../../src/app/community/workspaces/review-workspace-edit.ts)、[use-workspace-assistant.ts](../../src/app/community/workspaces/use-workspace-assistant.ts)、[workspace-preview.tsx](../../src/app/community/workspaces/workspace-preview.tsx)、[workspace-query-description.ts](../../src/components/workspace-blocks/shared/query-description.ts) |
| 修改 | `src/app/community/workspaces/runtime/` | [use-workspace-component.ts](../../src/app/community/workspaces/runtime/use-workspace-component.ts)、[workspace-components.tsx](../../src/app/community/workspaces/runtime/workspace-components.tsx)、[workspace-filter-state.ts](../../src/app/community/workspaces/runtime/workspace-filter-state.ts)、[workspace-query-content.tsx](../../src/components/workspace-blocks/shared/query-content.tsx)、[workspace-runtime-components.tsx](../../src/app/community/workspaces/runtime/bound-table.tsx) |
| 新增 | `tests/` | [assistant-read-actions.browser.js](../../tests/assistant-read-actions.browser.js)、[related-rows.browser.js](../../tests/related-rows.browser.js) |
| 修改 | `tests/` | [assistant-records.browser.js](../../tests/assistant-records.browser.js)、[browser-fixture.ts](../../tests/browser-fixture.ts) |
| 修改 | `tests/fixtures/` | [analytics-assistant.ts](../../tests/fixtures/analytics-assistant.ts) |
| 新增 | `tests/fixtures/` | [related-assistant.ts](../../tests/fixtures/related-assistant.ts) |
| 新增 | `tests/server/` | [read-catalog.test.ts](../../tests/server/read-catalog.test.ts)、[related-assistant.test.ts](../../tests/server/related-assistant.test.ts)、[related-runtime.test.ts](../../tests/server/related-runtime.test.ts)、[related-sql.test.ts](../../tests/server/related-sql.test.ts) |
| 修改 | `docs/` | [文档目录](../README.md)、[操作引擎方案](../architecture/action-engine-plan.md)、[生成架构](../architecture/workspace-generation-architecture.md) |
| 新增 | `docs/acceptance/` | 本记录 |
