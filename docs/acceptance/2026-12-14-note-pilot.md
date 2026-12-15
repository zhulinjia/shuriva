# 第四阶段验收记录 · 单条客服备注

**2026-12-14，Community 隔离试点。** 本轮验证[统一操作引擎方案](../architecture/action-engine-plan.md)中的样本 C。写入只发生在本轮自动创建、销毁的临时 PostgreSQL 中，使用合成记录。正常启动的实例没有写入授权。未接入任何业务库、真实退款或通知服务。

## 用户操作与信任边界

1. 通过工作台助手查当前来源的操作目录和原表字段。只有同时具备启用授权和字段证据时，新绑定才能引用 `support.note.update@1`。模型只提交动作 ID、版本和表格触发器。新增或改变目标必须重新取得证据。确认信息、实际备注、行记录、凭证和绑定摘要不进入模型上下文。
2. 保存时重新读取授权结构和版本，服务器只接受具有单列整数主键、备注列、版本列及记录范围的独立原表。拒绝关联子表、视图、去重、聚合和查找。固定条件仅支持非空等值，排除写后会变化的备注与版本列。来源绑定沿用查询的引用索引。工作台响应中的 `enabledActionIds` 供界面决定哪些按钮可用，服务端每次另验。
3. 在保存版本中收起 AI，选择行、填写备注并核对。预览、模型修正、保存、刷新均没有写入效果。`prepare` 只读业务库，返回真实操作名、来源名称及 ID、表、键、字段、旧值、新值、影响数、执行 ID 和短期确认。编辑和取消调用 `cancel`。服务端限制为 1 至 500 个 UTF-16 代码单元，拒绝全空白、无效字符和原值，超限保留原输入。
4. 只有用户明确确认才会调用 `execute`。确认与当前会话、实例、工作台修订、动作及策略版本、资源和记录、结构快照、输入摘要、幂等键、到期时间绑定。SQLite 先原子领取、记录审计并释放事务。独立写连接在 PostgreSQL 事务中锁行、复核读取权限与行策略、比较版本和旧值，修改一条记录并写入唯一回执。变更与回执共同提交或回滚。
5. 确认、取消或查询结果均按最新权限复核。客户端只在会话存储中记执行编号以便恢复，不保存备注和确认令牌。响应丢失时调用 `GET /api/action-executions/:executionId`，只查状态，不自动重发。成功仅刷新对应来源的结果。若无法确认结果，按物理资源 ID、表和主键继续互斥，跨来源别名与工作台仍有效。恢复编号按工作台、修订号和操作分别存放。旧版本中的编号保留至会话结束或核对完成，不阻止进入新版。

## 运行和恢复前提

- 常规入口不注入试点配置。仅由受信服务端装配 `createApp(storage, { notes: { pilot } })`，详见[隔离实例](../../tests/fixtures/note-pilot.ts)和[临时库角色与表](../../tests/fixtures/note-postgres.ts)。没有浏览器开关或通用 SQL 执行端点。连接限定 `127.0.0.1`、预置资源标识与对应的临时库，业务表和回执表由测试夹具预置，驱动不自动建表。
- 同一存储只运行一个服务实例。`reader`、`note_writer` 和 `note_verifier` 分离，每次操作使用独立的限时连接并关闭。启用前必须指定本地独立核对员。每次变更策略、撤权或重新授权，可信配置方均须递增 `grant.revision`，同一实际资源的不同连接必须使用同一个物理标识。停用后原表格仍可读，涉及停用操作的整台 AI 编辑会被拒绝。重新授权后，主键和必需字段仍可核实时，可请求重新绑定。每次新提案均须重新读取目录与字段、核对差异并保存，不自动迁移原授权。
- 停用时先禁止新派发，可撤销写凭证。保存原来源、资源、表、独立核对凭证和本地密钥。重启把残留派发记为未知，禁止删除或改绑相关工作台。由受信的本地核对员通过 `application.notes.reconcile(executionId)` 读取数据库回执并记录核对结果。该入口不向 HTTP 或 AI 开放，不接受人工填写结论。匹配执行 ID、摘要、目标版本及成功结果后才能恢复成功。缺失或不匹配继续保留未知，不能根据备注相同推断成功。
- 本次试点采用 5 分钟确认有效期、7 天本地终态回执和 90 天审计保留期，按账本访问清理。未决操作及其审计持续保留，回执清理后仍保留防重摘要。审计不记录明文行、表单、密钥或完整 SQL。外部回执由隔离库持有，随测试库销毁。不能承诺 SQLite 与外部数据库之间的全局恰好一次。

## 验收证据

| 检查 | 结论 |
| --- | --- |
| Oxlint、依赖与类型 | `pnpm lint` 与 `pnpm typecheck` 通过。架构脚本检查了 445 个源码模块的依赖和运行时循环，另有 4 项前端函数跨度提示，已复核调用范围。 |
| 构建 | `pnpm build:app`、`pnpm check:build` 通过，编译后的服务完成 CSV 导入和计数。 |
| 服务端 | `node --import tsx --test --test-concurrency=5 tests/server/*.test.ts` 最终单独运行全量 238 项通过，0 失败、0 跳过。包含缺失证据、交付前撤权、幂等、过期、审计不可写、结果落库失败、连接释放与重启恢复。 |
| Chrome | `pnpm test:browser` 原有 28 项通过。隔离专项另验桌面与 375 像素宽度、误导性的表格标题、空白与超限输入、受限行、取消、双击确认、丢失响应及两次状态请求、刷新和重开、停用后保留表格。 |
| 真实 PostgreSQL 18.7 | 下方三份专项文件共 12 项通过，含 1 项 Chrome 和 1 个带子测试的父用例，不能与浏览器和服务端统计重复相加。预检取消后版本为 7。两个会话和重复提交后仅一条业务回执、版本为 8。实际验证行级策略变更、读写权隔离、锁等待超时、版本竞争、同名异源、审计失败和提交确认丢失。 |
| 强制中断 | 测试子进程在外部提交完成后、本地记录结果前以 73 退出。重启后状态由派发中转未知。更换工作台、来源别名和幂等键仍被拦截。停用动作并禁止读写账户登录后，独立核对账户读到错误摘要仍保持未知，恢复真实回执后转为成功，业务版本仍为 8。两次核对均留审计。 |
| 原有只读路径 | `scripts/check-live-databases.mjs` 在临时 PostgreSQL 18.7 与 MySQL 26.7.0 上通过查询、关系、排序分页和跨源权限隔离。`pnpm check:load` 和 `pnpm check:recovery` 通过，覆盖临时 SQLite、多源取消后恢复和原有版本恢复。 |
| 模型 | 工作流 8 例和工具箱 7 例的 `--check-fixtures` 检查通过。试点使用脚本模型调用真实工具、保存并读取实际数据库。没有获准的真实模型评测配置，真实模型理解和选用工具待验收。 |

复跑专项时先构建前端，设置 `SHURIVA_PG_BIN` 指向本机 PostgreSQL 程序目录，使用已安装的 Chrome。在仓库根目录执行以下命令。

```sh
node --import tsx --test --test-concurrency=1 tests/note-*.live.ts
```

最终增量复验期间，服务端、浏览器和 PostgreSQL 专项同时运行时，两个 SQLite 工作台用例出现创建数据源返回 400，`assistant-read-actions` 等待关联按钮超时。分开复跑 `workspace-interactions.test.ts` 4 项和该浏览器用例均通过，另 4 项浏览器增量回归通过。随后单独执行服务端全量 238 项，全部通过。未调整超时或断言，未确定并发运行时失败的唯一原因。

初次 HTTP 联调的关联子表反例缺少 `keyType`，对照样本也不合法。补齐后先断言未绑定动作的关联文档合法，再验证挂载动作被拒绝。该用例及全部专项复跑通过。预检增加来源 ID 后，旧静态包严格拒绝了新响应，配套构建后验证通过。部署必须同步更新前后端。

## 独立验证和复审

- `team-database-engineer`、`team-backend-engineer`、`team-frontend-engineer` 分别负责数据库驱动、SQLite 账本、浏览器交互。主控负责共享契约、权限、装配、助手、路由和集成验收。
- `team-security-engineer` 发现撤权后仍可能通过取消读取状态、模型沿用旧授权、缺少独立核对员也能派发、同名来源不易区分及读取策略变化窗口。统一交付授权、增加策略和行权限版本检查、强制独立核对配置并比对来源 ID 后，只读复审未发现试点阻断项。
- `team-product-experience` 从登录入口实测，发现超过 500 个字符会静默丢失末尾。已移除截断，506 个字符完整保留，未产生预检请求。配套构建后独立复走了移动端、键盘操作、返回修改、取消、断线恢复、停用重开。补测发现核对和返回修改后焦点曾暂落页面主体，已显式聚焦确认标题和输入框并增加断言。
- `team-code-review` 只读检查实际调用方，用内存 SQLite 和 React 复现跨修订恢复问题。另一个编辑会话保存新版后，旧的预检确认会遇到修订冲突。原先旧执行编号持续禁用新版的整张表。Chrome 用例在旧静态包复现，按修订隔离编号后，实测执行返回 409，状态查询返回 403，刷新能编辑新版本且没有重发。另修复授权版本变化后不能重新绑定的限制。独立复跑授权目录 3 项并检查前端差异提示，新指纹单独变化也需要审查。独立架构和安全增量复审未发现阻断试点的问题。

## 范围评估

本次只允许更新单条备注和推进版本。新增记录需要单独规定必填值、默认值、新主键与重复创建的判定。删除需要独立授权、依赖关系检查和恢复方案。批量修改需要总影响上限和部分失败处理。三者均未进入本轮执行范围。生产授权配置、其他数据库写入、外部业务服务和阶段 5、6 未启用。

## 本轮文件清单

按本轮开始前的工作区文件摘要比对，共新增 26 个、修改 30 个。没有删除项目文件，没有修改项目依赖或锁文件。

### 新增 26 个文件

- [server/actions/note-ledger.ts](../../server/actions/note-ledger.ts)
- [server/actions/note-policy.ts](../../server/actions/note-policy.ts)
- [server/actions/note-service.ts](../../server/actions/note-service.ts)
- [server/actions/schemas/ledger.ts](../../server/actions/schemas/ledger.ts)
- [server/datasources/note-contracts.ts](../../server/datasources/note-contracts.ts)
- [server/datasources/note-postgres.ts](../../server/datasources/note-postgres.ts)
- [server/routes/actions/caller.ts](../../server/routes/actions/caller.ts)
- [server/routes/actions/cancel.ts](../../server/routes/actions/cancel.ts)
- [server/routes/actions/execute.ts](../../server/routes/actions/execute.ts)
- [server/routes/actions/prepare.ts](../../server/routes/actions/prepare.ts)
- [server/routes/actions/status.ts](../../server/routes/actions/status.ts)
- [src/app/community/workspaces/runtime/note-action-rows.tsx](../../src/app/community/workspaces/runtime/note-action-rows.tsx)
- [src/app/community/workspaces/runtime/use-note-action.ts](../../src/app/community/workspaces/runtime/use-note-action.ts)
- [src/services/api/note-action.ts](../../src/services/api/note-action.ts)
- [shared/schemas/note-action.ts](../../shared/schemas/note-action.ts)
- [tests/note-actions.live.ts](../../tests/note-actions.live.ts)
- [tests/note-browser.live.ts](../../tests/note-browser.live.ts)
- [tests/note-postgres.live.ts](../../tests/note-postgres.live.ts)
- [tests/fixtures/note-action.browser.js](../../tests/fixtures/note-action.browser.js)
- [tests/fixtures/note-crash.ts](../../tests/fixtures/note-crash.ts)
- [tests/fixtures/note-pilot.ts](../../tests/fixtures/note-pilot.ts)
- [tests/fixtures/note-postgres.ts](../../tests/fixtures/note-postgres.ts)
- [tests/server/note-catalog.test.ts](../../tests/server/note-catalog.test.ts)
- [tests/server/note-ledger.test.ts](../../tests/server/note-ledger.test.ts)
- [tests/server/note-postgres.test.ts](../../tests/server/note-postgres.test.ts)
- [docs/acceptance/2026-12-14-note-pilot.md](../../docs/acceptance/2026-12-14-note-pilot.md)

### 修改 30 个文件

- [server/app.ts](../../server/app.ts)
- [server/application.ts](../../server/application.ts)
- [server/actions/read-catalog.ts](../../server/actions/read-catalog.ts)
- [server/ai/binding-evidence.ts](../../server/ai/binding-evidence.ts)
- [server/ai/candidates.ts](../../server/ai/candidates.ts)
- [server/ai/generation-sources.ts](../../server/ai/generation-sources.ts)
- [server/ai/service.ts](../../server/ai/service.ts)
- [server/ai/prompts/workspace-prompt.md](../../server/ai/prompts/workspace-prompt.md)
- [server/ai/tools/list-workspace-capabilities.ts](../../server/ai/tools/list-workspace-capabilities.ts)
- [server/ai/tools/types.ts](../../server/ai/tools/types.ts)
- [server/datasources/module.ts](../../server/datasources/module.ts)
- [server/routes/index.ts](../../server/routes/index.ts)
- [server/routes/workspaces/create.ts](../../server/routes/workspaces/create.ts)
- [server/routes/workspaces/update.ts](../../server/routes/workspaces/update.ts)
- [server/workspaces/runtime.ts](../../server/workspaces/runtime.ts)
- [server/workspaces/service.ts](../../server/workspaces/service.ts)
- [src/app/community/workspaces/review-workspace-edit.ts](../../src/app/community/workspaces/review-workspace-edit.ts)
- [src/app/community/workspaces/use-workspace-assistant.ts](../../src/app/community/workspaces/use-workspace-assistant.ts)
- [src/app/community/workspaces/workspace-preview.tsx](../../src/app/community/workspaces/workspace-preview.tsx)
- [src/app/community/workspaces/workspaces-page.tsx](../../src/app/community/workspaces/workspaces-page.tsx)
- [src/app/community/workspaces/runtime/workspace-components.tsx](../../src/app/community/workspaces/runtime/workspace-components.tsx)
- [src/app/community/workspaces/runtime/workspace-runtime-components.tsx](../../src/app/community/workspaces/runtime/bound-table.tsx)
- [shared/schemas/workspace-response.ts](../../shared/schemas/workspace-response.ts)
- [shared/schemas/workspace.ts](../../shared/schemas/workspace.ts)
- [scripts/check-architecture.mjs](../../scripts/check-architecture.mjs)
- [tests/tsconfig.json](../../tests/tsconfig.json)
- [tests/server/api-routes.test.ts](../../tests/server/api-routes.test.ts)
- [docs/README.md](../../docs/README.md)
- [docs/architecture/action-engine-plan.md](../../docs/architecture/action-engine-plan.md)
- [docs/architecture/workspace-generation-architecture.md](../../docs/architecture/workspace-generation-architecture.md)
