# 统一操作引擎阶段 5、6 验收与独立复审

**2026-12-14 · Community 隔离验证**　承接[六阶段方案](../architecture/action-engine-plan.md)、[只读能力验收](2026-12-14-action-engine.md)和[备注试点](2026-12-14-note-pilot.md)。使用合成数据、临时存储、测试模型与本机签名沙箱。常规启动仍只读，未配置生产写入、导出或外部服务。无新增依赖。

## 阶段 5 · 文件、API 和注册动作

先复跑文件导入和按页导出，再接入本机退款申请。所有操作只在已保存工作台中可执行。保存、编辑、查看预览、取消预检都不提交业务动作。导出与退款申请取消时客户端丢弃确认引用，服务端预检保留到期。备注的显式取消协议不变。

### 授权与调用

服务端装配 [WorkflowPilot](../../server/actions/workflow-policy.ts)。每个数据源的每种操作最多一条授权，明确表、权限版本、可用状态、行范围与导出字段或物理资源及主键。授权变更、撤销和重新启用都必须递增修订号。独立操作和同名数据源不共享授权。受限范围要求查询输出范围字段，固定的等值条件必须匹配授权值，每行再复核。AI 只看到当前可见的表名、字段名和操作约束，范围值与绑定指纹留在服务端。服务端检查当前选定来源的元数据告警和字段证据，保存时复核，不能从旧表格继承新操作所需的证据。

模型只能提出[操作引用](../../shared/schemas/action-binding.ts)。程序控制按钮名称、真实来源、目标、可见差异和确认信息。浏览器收到的 `enabledActionIds` 用于显示。每个端点都独立验证会话、工作台修订、动作引用和当前权限。以下相对路径以 `/api/workspaces/:id/actions/:actionId` 为前缀，`/api/` 开头的是完整路径。

| 方法及路径 | 内容与结果 |
| --- | --- |
| `POST /export/prepare` | 传修订号、运行时筛选排序分页参数和意图 UUID。服务端重新查询当前页，返回来源、表、授权列、行数、字节数和 5 分钟有效的确认引用。 |
| `POST /export/execute` | 使用原输入与确认引用。复核通过后签发 60 秒一次性下载凭证。 |
| `POST /api/action-downloads` | 凭证只放在请求体。重新查验会话、工作台、策略及查询结果后返回 CSV，禁止缓存。过期、已用、服务重启或快照变化均需重新预检。 |
| `POST /refund/prepare` | 传修订号、运行时参数、正整数主键和意图 UUID，定位原表格当前页的唯一记录。返回真实来源、目标、执行编号和 5 分钟确认引用。 |
| `POST /refund/execute` | 按原会话、原输入和确认引用重新验证目标快照，先在本地事务内领取执行权并落审计，再向固定沙箱派发。 |
| `GET /api/refund-executions/:executionId` | 保留已保存查询的筛选、原控件和当前授权，按目标主键核对，消除页码漂移影响。只返回执行编号及状态，结果未知时只查询原申请。 |

### 文件边界

- 已有 CSV、Excel 上传、工作表选择、替换和文件版本检查继续走原有导入服务。导出只生成 UTF-8 CSV。导出范围以预检时重新查询的页面为准，输出列取查询投影和独立授权列的交集。每页最多 200 行、1 MiB。每个进程最多同时保留 64 份预检和下载凭证。
- 导出内容不写临时文件。凭证摘要驻留内存，已使用意图的防重摘要留在本地 SQLite。以签发和交付许可记录审计，不据此断言用户已保存文件。对标题和文本中的公式前缀加单引号，所有字段双引号转义。已验证字节与 CSV 解析结果，未验收不同电子表格软件的打开、重存行为。
- 实测同值替换文件后，旧凭证失效。授权撤销、版本变化、其他会话、隐藏列、审计失败、摘要不匹配和超限都不能交付下载。

### 退款申请沙箱

- 只装配 `idempotent-refund-status-v1` 协议和指定独立核对员。授权方确保服务实现幂等和状态查询。注册检查协议声明，未开放通用 API 或自动探测任意服务。固定 IPv4 回环地址、指定非特权端口、服务编号、请求方法及路径。发送前核验实际连接与会话授权。服务端密钥签名，严格核对签名、请求随机值和目标摘要。无重定向，响应体上限 2 KiB，绝对超时 2 秒。
- 一个物理资源使用同一小写 UUID，外部目标由资源和主键确定。退款绑定为核对主键预留一个条件名额，固定筛选已占满 20 个条件时拒绝绑定。控件运行时耗尽名额则拒绝当次申请。沙箱只接受正整数主键，拒绝文件源。`accepted` 表示收到测试申请，绝不表示退款完成。已受理目标仍阻止新申请。
- 派发前未能记录审计则停止。能确认连接前失败时记 `not_sent`，本地可补记。尝试发送后丢失响应、回执无效或终态记账失败则保留 `unknown`，继续锁定目标和工作台。按同一执行号只查签名回执，查不到也不自动重发。签名拒绝记 `rejected`。停用后原用户不能读取状态，指定核对员只能通过服务端 `application.refunds.reconcile(executionId)` 查询原沙箱。没有供模型或浏览器填写核对结论的接口。
- 本地终态上下文保留 7 天，审计保留 90 天，后续访问按期清理。未决记录和相应审计不自动清理。已受理目标、已用意图的最小防重摘要继续保留。密封上下文可包含筛选值，日志和审计不记原始行、凭证及原始响应。浏览器在当前标签页会话存储中只保留按工作台版本隔离的待核对编号。

## 阶段 6 · 组合验收

- [只读混合请求](../../tests/assistant-read-actions.browser.js)验证仅有读权限时返回可保存列表，明确备注、导出和退款申请未开放。继续验证关联映射变化、重新绑定与放弃。
- [工作台组合](../../tests/workflow-combined.live.ts)用 `settlements_q7.entry_no` 和 `recipient_alias` 替换原始映射。Chrome 经登录、创建、数据源选择、脚本模型 A 查询目录和字段、预览、保存，切换模型 B 提出移除操作。先保留原稿，再应用到预览后放弃。原工作台不变，业务调用为零。关闭本机模型服务，单独停用申请，重开后仍可翻页并下载第二页已授权的两列。模型输入不含行值和服务端凭证。
- [真实 PostgreSQL 组合](../../tests/workflow-postgres.live.ts)在同一父表挂备注、下载和沙箱申请。显式关系映射驱动子表，父表备注成功后清空原选择，再选另一行，独立检查下载、申请、回执和版本。首次使用物理外键会在父表引入触发器，备注试点拒绝预检。保留原写入限制，夹具改为项目已支持的显式关系映射。
- [浏览器恢复](../../tests/workflow-browser.live.ts)覆盖取消、双击、翻页、刷新与受理后断线。两页 CSV 分别为 2 条和 1 条。状态请求的 403 与 409 由浏览器测试注入，随后按原编号向本机服务查询。实测一次提交、一次核对、一次受理。
- [服务端恢复](../../tests/server/workflow-refund.test.ts)覆盖会话错配、主键篡改、撤权、确认过期、并发、缺少审计、授权目标跨页、双重落账失败及离线备份。测试将受理后断线的记录置为残余派发状态，关闭应用与存储，复制完整实例到新目录再打开，核对绑定和未决锁。签名回执缺失时保持未知，恢复后核对为已受理。这里模拟中断状态，未强杀退款沙箱进程。

## 测试记录

| 检查 | 证据 |
| --- | --- |
| 文件与动作专项 | 接入沙箱前，文件测试 10 项通过，另跑文件导入的 Chrome 场景。阶段 5 的 API、AI 证据、导出、沙箱、退款专项 32 项通过。后续复审增补用例计入最终服务端套件，不能重复相加。 |
| 静态、类型和构建 | `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build` 通过。467 个模块通过依赖和静态循环检查。4 个前端函数超过 120 行的提示仍在，其中交互表格负责组合多个操作控件。编译产物成功导入并计数两条 CSV 记录。 |
| 服务端 | `pnpm test` 同一测试集合用 Node `--test-concurrency=4` 限制并发，最终 275 项全部通过，无跳过。使用 SQLite、临时 HTTP 服务、权限校验和故障注入，包含后续复审回归。 |
| 浏览器 | `pnpm test:browser` 覆盖 28 个常规 Chrome 场景。整套首轮通过 27 项，分组回归时同一关联场景再次超时。保存后父表仍在读取时变更关系可能使父查询先失效，测试已等待保存后的父查询返回且按钮可见，再变更映射，保留失效、重绑、放弃等断言。该场景修正后单独复跑通过，28 项均有通过记录。另有 4 个操作专用 Chrome 场景，其中 1 个也计入 PostgreSQL 专项。 |
| 数据库 | PostgreSQL 18.7、MySQL 26.7.0 临时实例通过 `scripts/check-live-databases.mjs`。验证禁止写入与受限表读取、查询、统计、关联、分页以及停用 PostgreSQL 时 MySQL 仍可用。`tests/note-*.live.ts` 和 `tests/workflow-postgres.live.ts` 共 13 项通过，包括 Chrome 和嵌套测试，使用真实临时 PostgreSQL。 |
| 恢复与负载 | `pnpm check:recovery` 和 `pnpm check:load` 在修复文件编号精度后均通过。覆盖 v0 升级至 v3、旧会话撤销、文件快照、密钥及回退。36 次相同计数共享 2 个 Worker 任务，4 个运行、40 个取消、1 个拒绝时另一来源仍可用。 |
| 模型 | `pnpm eval:workspace-prompt --check-fixtures` 和加 `--toolbox` 的版本分别检查 8 个、7 个夹具。组合交互用本机脚本模型。没有获准的真实模型配置，真实模型的意图理解、选用工具和生成质量待验收。 |

### 复验命令

在项目根目录运行。真实引擎与浏览器依赖本机的 PostgreSQL、MySQL 工具和 Chrome。`SHURIVA_PG_BIN` 指向临时集群使用的 PostgreSQL 工具目录。真实数据库脚本自行初始化独立集群，禁止传入已有业务数据库数据目录。

```powershell
pnpm lint
pnpm typecheck
pnpm build:app
pnpm check:build
node --import tsx --test --test-concurrency=4 tests/server/*.test.ts
pnpm test:browser
node --import tsx --test --test-concurrency=1 tests/workflow-browser.live.ts tests/workflow-combined.live.ts
node --import tsx --test --test-concurrency=1 tests/note-*.live.ts tests/workflow-postgres.live.ts
node scripts/check-live-databases.mjs "--pg-bin=$env:SHURIVA_PG_BIN" "--mysql-bin=$env:SHURIVA_MYSQL_BIN"
pnpm check:recovery
pnpm check:load
pnpm eval:workspace-prompt --check-fixtures
pnpm eval:workspace-prompt --toolbox --check-fixtures
```

## 独立验证和修复

- `team-backend-engineer` 分别负责文件交付与本机签名协议，`team-frontend-engineer` 负责组件交互，`team-ai-engineer` 负责能力发现、提案和证据。主流程集成授权、路由、持久化、跨能力验证和复审修复。
- `team-product-experience` 独立从 Chrome 登录、创建和重开。375 × 667 下确认窗无横向溢出。预检后撤权不会下载，断线翻页后可按原编号查询。切换脚本模型、放弃编辑、关闭模型和局部撤权后查询及导出通过。差异确认原先只列组件 ID，已改为表格标题并保留真实来源、表和字段。待核对横幅仅保留执行编号，避免跨页缓存记录值。
- `team-security-engineer` 发现元数据告警与目录不一致、旧查询可能替新动作提供范围证据、资源 UUID 大小写不统一、沙箱契约声明和双重记账故障。统一限制残缺目录、要求当轮范围字段证据、限定小写标识和版本化沙箱协议。内存 SQLite 故障复验只提交一次，恢复后查回已受理。
- `team-code-review` 独立复现了目标跨页后核对失败、两次落账失败后核对停滞、连接前失败却锁成未知。已按原约束及主键读取、保留进程内待核对标记，并区分确定未发送。增量复审又发现未发送时审计失败和筛选预算问题，补测并修复。备注成功后父表清除选择，用 PostgreSQL 和 Chrome 实测联动。
- `team-qa-engineer` 复现 Windows NTFS 文件编号超过安全整数上限时，两个独立文件会被当成同一文件。首轮全量测试曾出现临时 SQLite 建源 400、恢复快照查询 503 和浏览器关联查询超时。原临时现场未保留，不能认定全部同因。适配器现在用 `bigint` 比较设备及文件编号。独立复验新产物可读回碰撞样本的 3 行计数和 `orders` 结构，真实硬链接仍被拒绝，恢复脚本通过。
- 组合脚本初版直接匹配未带引号的文本，实际导出带 BOM 且逐格引用。已改用 CSV 解析器断言完整标题和全部行。新增受保护筛选的证据用例按真实工作台工具返回的占位值测试，不向脚本模型提供原操作数。

最终增量架构复审和安全复审均无阻断项。复审使用源码、编译产物、内存 SQLite 和受控传输。真实数据库与浏览器由主流程和独立体验角色分项验收。新增操作的差异提示已消除重复的“保存后确认后”。

## 部署与未验收边界

- 同一份实例存储只运行一个服务进程。停用操作应先阻止新派发，保留原核对服务及必要凭据、原资源映射和审计。不要删除未决账本。已停用的操作不影响现有列表独立读取。包含已失效操作的整台 AI 编辑可能被拒绝，需恢复可核验的能力并重新绑定。
- 已受理、被拒绝和未发送有不同语义。若本地两次记账均失败，未发送结论在进程内等待补记。此时进程也退出，重启只能保守地按未知处理。沙箱仅在内存保存测试回执，服务重置、回执缺失或无法核实均不会自动解锁。生产接入前必须有持久的幂等和状态核对服务，不能据隔离结果承诺端到端恰好一次。
- 前后端、协议和提示词同步发布。离线备份完整实例目录、密钥和文件快照。独立业务库和外部服务不在实例备份内。恢复后先禁用新派发，核对备份时间之后的请求及外部回执，再由授权方决定恢复。旧版本不能直接覆盖含新动作的工作台。
- 未进行生产接入、真实模型评测、真实退款或通知。未新增通用写接口、通用 URL 请求或 Cloud 连接策略。

## 本轮文件

基于阶段 5 开始前的工作区内容摘要比对，排除前四阶段及其他已有改动。无删除文件。

### 新增 34 个文件

- [server/actions/bindings.ts](../../server/actions/bindings.ts)
- [server/actions/page-export.ts](../../server/actions/page-export.ts)
- [server/actions/refund-ledger.ts](../../server/actions/refund-ledger.ts)
- [server/actions/refund-service.ts](../../server/actions/refund-service.ts)
- [server/actions/sandbox-api.ts](../../server/actions/sandbox-api.ts)
- [server/actions/workflow-policy.ts](../../server/actions/workflow-policy.ts)
- [server/actions/schemas/refund-ledger.ts](../../server/actions/schemas/refund-ledger.ts)
- [server/actions/schemas/sandbox-api.ts](../../server/actions/schemas/sandbox-api.ts)
- [server/routes/actions/download.ts](../../server/routes/actions/download.ts)
- [server/routes/actions/export-execute.ts](../../server/routes/actions/export-execute.ts)
- [server/routes/actions/export-prepare.ts](../../server/routes/actions/export-prepare.ts)
- [server/routes/actions/refund-execute.ts](../../server/routes/actions/refund-execute.ts)
- [server/routes/actions/refund-prepare.ts](../../server/routes/actions/refund-prepare.ts)
- [server/routes/actions/refund-status.ts](../../server/routes/actions/refund-status.ts)
- [server/workspaces/workflow-pages.ts](../../server/workspaces/workflow-pages.ts)
- [src/app/community/workspaces/runtime/export-page.tsx](../../src/app/community/workspaces/runtime/export-page.tsx)
- [src/app/community/workspaces/runtime/pending-execution.ts](../../src/app/community/workspaces/runtime/pending-execution.ts)
- [src/app/community/workspaces/runtime/refund-action-rows.tsx](../../src/app/community/workspaces/runtime/refund-action-rows.tsx)
- [src/app/community/workspaces/runtime/use-refund-action.ts](../../src/app/community/workspaces/runtime/use-refund-action.ts)
- [src/services/api/workflow.ts](../../src/services/api/workflow.ts)
- [shared/schemas/action-binding.ts](../../shared/schemas/action-binding.ts)
- [shared/schemas/workflow.ts](../../shared/schemas/workflow.ts)
- [tests/workflow-browser.live.ts](../../tests/workflow-browser.live.ts)
- [tests/workflow-combined.live.ts](../../tests/workflow-combined.live.ts)
- [tests/workflow-postgres.live.ts](../../tests/workflow-postgres.live.ts)
- [tests/fixtures/refund-sandbox.ts](../../tests/fixtures/refund-sandbox.ts)
- [tests/fixtures/workflow-pilot.ts](../../tests/fixtures/workflow-pilot.ts)
- [tests/fixtures/workflow.browser.js](../../tests/fixtures/workflow.browser.js)
- [tests/server/page-export.test.ts](../../tests/server/page-export.test.ts)
- [tests/server/sandbox-api.test.ts](../../tests/server/sandbox-api.test.ts)
- [tests/server/workflow-ai.test.ts](../../tests/server/workflow-ai.test.ts)
- [tests/server/workflow-export.test.ts](../../tests/server/workflow-export.test.ts)
- [tests/server/workflow-refund.test.ts](../../tests/server/workflow-refund.test.ts)
- [docs/acceptance/2026-12-14-workflows.md](../../docs/acceptance/2026-12-14-workflows.md)

### 修改 41 个文件

- [server/app.ts](../../server/app.ts)
- [server/application.ts](../../server/application.ts)
- [server/actions/note-policy.ts](../../server/actions/note-policy.ts)
- [server/actions/note-service.ts](../../server/actions/note-service.ts)
- [server/actions/read-catalog.ts](../../server/actions/read-catalog.ts)
- [server/ai/binding-evidence.ts](../../server/ai/binding-evidence.ts)
- [server/ai/candidates.ts](../../server/ai/candidates.ts)
- [server/ai/draft-validation.ts](../../server/ai/draft-validation.ts)
- [server/ai/evidence.ts](../../server/ai/evidence.ts)
- [server/ai/generation-sources.ts](../../server/ai/generation-sources.ts)
- [server/ai/service.ts](../../server/ai/service.ts)
- [server/ai/prompts/workspace-prompt.md](../../server/ai/prompts/workspace-prompt.md)
- [server/ai/tools/list-workspace-capabilities.ts](../../server/ai/tools/list-workspace-capabilities.ts)
- [server/ai/tools/types.ts](../../server/ai/tools/types.ts)
- [server/datasources/adapters/sqlite.ts](../../server/datasources/adapters/sqlite.ts)
- [server/routes/index.ts](../../server/routes/index.ts)
- [server/routes/actions/caller.ts](../../server/routes/actions/caller.ts)
- [server/routes/actions/cancel.ts](../../server/routes/actions/cancel.ts)
- [server/routes/actions/execute.ts](../../server/routes/actions/execute.ts)
- [server/routes/actions/prepare.ts](../../server/routes/actions/prepare.ts)
- [server/routes/actions/status.ts](../../server/routes/actions/status.ts)
- [server/workspaces/runtime.ts](../../server/workspaces/runtime.ts)
- [server/workspaces/saved-queries.ts](../../server/workspaces/saved-queries.ts)
- [server/workspaces/service.ts](../../server/workspaces/service.ts)
- [src/app/community/workspaces/review-workspace-edit.ts](../../src/app/community/workspaces/review-workspace-edit.ts)
- [src/app/community/workspaces/workspace-preview.tsx](../../src/app/community/workspaces/workspace-preview.tsx)
- [src/app/community/workspaces/runtime/note-action-rows.tsx](../../src/app/community/workspaces/runtime/note-action-rows.tsx)
- [src/app/community/workspaces/runtime/use-note-action.ts](../../src/app/community/workspaces/runtime/use-note-action.ts)
- [src/app/community/workspaces/runtime/workspace-runtime-components.tsx](../../src/app/community/workspaces/runtime/bound-table.tsx)
- [src/services/api/http.ts](../../src/services/api/http.ts)
- [shared/schemas/note-action.ts](../../shared/schemas/note-action.ts)
- [shared/schemas/workspace.ts](../../shared/schemas/workspace.ts)
- [scripts/check-architecture.mjs](../../scripts/check-architecture.mjs)
- [tests/assistant-read-actions.browser.js](../../tests/assistant-read-actions.browser.js)
- [tests/note-actions.live.ts](../../tests/note-actions.live.ts)
- [tests/server/api-routes.test.ts](../../tests/server/api-routes.test.ts)
- [tests/server/file-source-isolation.test.ts](../../tests/server/file-source-isolation.test.ts)
- [tests/server/note-catalog.test.ts](../../tests/server/note-catalog.test.ts)
- [docs/README.md](../../docs/README.md)
- [docs/architecture/action-engine-plan.md](../../docs/architecture/action-engine-plan.md)
- [docs/architecture/workspace-generation-architecture.md](../../docs/architecture/workspace-generation-architecture.md)
