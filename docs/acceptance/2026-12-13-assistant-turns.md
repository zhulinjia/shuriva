# 工作台助手重构验收

[设计与分阶段验收标准](../architecture/workspace-assistant-refactor-plan.md) · [方案独立评审](../reviews/2026-12-13-workspace-assistant-plan.md)

本次基于 `cffd9e3` 和已有未提交工作。用户已确认重构方案，允许切换交互协议，保留现有存储。下文将项目自动化测试、临时真实数据库、模拟提供商、真实模型分别记录。运行环境为 Windows、Node 24.19.0 和 pnpm 12.14.0。

**验收结论**　阶段 0 至 4 和阶段 5 的本地检查均通过。独立架构审查发现的七组问题已修正并复审通过。四类服务的真实模型表现仍待验收，当前结论不包含生产发布。

## 阶段 0　固定旧行为

**通过。** 旧服务 `server/ai/service.ts` 和提示词 `server/ai/prompts/workspace-prompt.md` 的 SHA-256 前 16 位分别为 `0FC852470704841F`、`BDED1F9F65F914B2`。检查了 HTTP、模型适配、创建页和编辑器、路由与调用测试、浏览器夹具及评测脚本。依赖与锁文件保持原样。

- 对构建产物传入随机表列、相同用户指令和四种模拟输出。有效 v2 绑定返回文档，纯文字、只有表结构、错误字段引用均返回 `ai_invalid_workspace`。这说明旧契约会把多种情况合并为同一错误，未推断原截图中模型实际返回的内容。
- `pnpm lint`、`pnpm typecheck`、`pnpm test`、`pnpm build:app`、`pnpm check:build`、`pnpm test:browser community` 通过。沙箱阻止创建 Node 子进程后，使用获准的隔离测试命令重跑。浏览器主流程覆盖创建、保存和重新打开，构建产物实际导入两条 CSV 并计数。
- 回退时使用同一版本的前后端及提示词，不混用协议。旧接口删除后，打开的旧页面需要刷新。该步骤不执行生产部署或存储迁移。

## 阶段 1　统一任务入口与工具执行

**通过。** 模型适配由 `team-ai-engineer` 完成，前端和浏览器场景由 `team-frontend-engineer` 负责，`team-backend-engineer` 负责来源与证据，主流程统一契约、编排、受控工具、校验与集成。移除旧端点、强制提交工具和编辑语义路由，同时迁移测试、评测及调用方。无模型时保留输入并引导配置。

- `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build` 通过。100 项相关服务端测试通过，范围为 assistant、workspace、ai、api-routes、prompt、contracts、security、datasource-metadata、file-relations。新旧端点、四个协议的模拟服务、假引用、作用域收窄、撤销、重复提交、保护值等均有断言。
- 首次构建检查发现首页脚本 525,875 字节。拆分错误契约与来源上限后重测，入口约 423 KB，最大脚本 466,274 字节，保持 500,000 字节限制。一次计数编辑负例按具体失败原因 `ai_unconfirmed_filter_value` 订正断言，确认异常请求仍被拒绝。
- Playwright 的 `assistant-turn`、`community`、`create-entry`、`workspace-count`、`workspace-card-edit`、`workspace-interactions` 六个场景通过。`team-product-experience` 独立体验 390 × 844 与 1366 × 730，临时 SQLite 搭配模拟模型。登录、问结构、503 恢复、主动打开实时预览、保存、修改、放弃及刷新通过。应用布局预览阶段未读取业务记录。
- `team-security-engineer` 独立静态审查未发现阶段阻断。建议在下一阶段隐藏空范围和离线来源名称，并在阶段 3 加强修改时每个新增字段的取证要求。真实模型仍待验收。

## 阶段 2　根据证据继续任务

- 统一通过 `/api/assistant/evidence-page` 读取受限页。续答复验会话、选择和结构指纹，空范围和离线来源的自定义名称不出现在模型警告中。临时 SQLite 验证 22 张表按 20 + 2 分页，直接续页不调用模型，自然语言续页仍由模型决策。DDL 后返回 409。另测 41 列与 17 条关系的独立游标和同名表隔离。
- 临时注册一种键类型对照工具，验证不增加业务路由即可发现、调用和引用，撤销后无法调用。同一句话在同名表冲突与单一来源下返回不同结果。以上用模拟决策验证执行链，模型自主选择能力仍需实测。
- 独立安全增量审查发现追问可能丢失已确认范围，以及误标对象名称可能诱导用户选错同名表。前端区分已确认对象和未提交选项，服务端从实际目录派生对象标签并验证顺序和范围，修复后复审通过。另修复模型加载期间未初始化视图导致的首屏异常。
- **通过。** `pnpm lint`、`pnpm typecheck`、前后端构建与产物检查、26 个定向服务端测试、`assistant-turn` 和 `assistant-continuation` 两个浏览器场景通过。

## 阶段 3　预览、修改、保存与运行

- 新增绑定必须有相应字段或关系的结构页作为依据。修复了原付款夹具盲用状态字段的问题，加入真实的结构读取步骤。现有文档只保留原绑定事实。单表选择和计数卡目标使用受限投影，服务端合并未修改部分。`team-security-engineer` 独立静态复审未发现阻断。
- `node --import tsx --test tests/server/assistant*.test.ts tests/server/workspace-*.test.ts tests/server/file-relations.test.ts tests/server/ai-boundaries.test.ts` 的 59 个测试通过。`pnpm lint`、`pnpm typecheck`、前后端构建、`pnpm check:build` 和 `pnpm check:recovery` 通过，覆盖旧存储升级、旧工作台读取、密钥异常、会话撤销与回退。
- `pnpm check:databases` 用独立临时实例验证 PostgreSQL 18.7 和 MySQL 26.7.0。首次发现现有临时 PostgreSQL 工具缺少 initdb，改用独立临时目录中的完整二进制包。两库均验证授权范围、主键、只读、特殊字符参数、空结果、排序分页和计数。撤销 PostgreSQL 访问后 MySQL 在同一工作台仍可用。测试实例已停止。
- Playwright 复测 `community`、`community-recovery`、`workspace-count`、`workspace-card-edit`、`workspace-interactions`、`assistant-edit`、`create-entry`。修复首次添加后再取消另一来源会丢失勾选的问题，修正测试定位歧义。包含跨两库的证据和预览、主动查数、审阅、拒绝、应用、另建和冲突重读。
- `team-product-experience` 在两种视口独立走查。内置示例只回填，模型配置返回及 503 后重试保留选择。另建预览前没有业务查询，另存后原工作台版本和原草稿均不变。使用隔离 SQLite 与模拟模型。
- **通过。** 本阶段累计 12 项浏览器场景，另含 `community-navigation`、`ai-services`、`assistant-continuation`、`assistant-turn`、`community-response`。最后复跑 `assistant-continuation`、`assistant-turn`、`community-response`、`assistant-edit`，确认过期选择阻止继续提交，翻页和拒绝保留选定对象，应用后释放。静态检查、类型检查和构建产物复检通过。

## 阶段 4　自动修正与故障恢复

- 只有可独立验证的文档呈现错误能触发一次修正。用临时副本排除与未知字段、越界和受保护值问题同时出现的情况。副本不能成为预览。模型只收到可核对的资料和规范化错误码及路径。修正必须沿用模式，重新完整校验，随后只能引用已通过的预览结束。外发和工具额度不重置。
- 服务端重复调用实测在第二次相同动作执行前终止。独立安全审查发现双标签选择同一对象时随机签发的引用密文不同。改为按会话验证后的对象、页与选项内容计算摘要，保留来源及结构或版本信息。测试覆盖三种独立签发的等价引用、并发拦截和完成后再次发送，`team-security-engineer` 复审通过。
- **通过。** `node --import tsx --test tests/server/assistant*.test.ts tests/server/workspace-toolbox.test.ts tests/server/workspace-edits.test.ts tests/server/ai-boundaries.test.ts tests/server/ai-providers.test.ts tests/server/prompt.test.ts` 共 67 项通过，含会话退出、同服务配置变更、保存版本冲突、结构漂移、重复调用、字节与步数上限、取消、无原始材料回放等。`pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build` 通过。补充受控的结果类型、协议、错误阶段和编号日志后再跑服务端构建、局部 Oxlint 及 HTTP 与路由测试通过。
- `pnpm test:browser assistant-repair assistant-turn assistant-continuation community-recovery` 四项通过。模拟模型在首次候选缺少标题时总计 4 次请求后预览。再次失败时总计 3 次请求，重复工具时 2 次。输入保留，可以主动重试，未触发自动查询、保存或应用。

## 阶段 5　全链路验证与独立审查

- [独立架构审查](../reviews/2026-12-13-assistant-architecture.md)初审要求修改，修正后逐项复核通过。前端、服务端、AI 工程、产品体验、安全及代码审查分别由 `team-frontend-engineer`、`team-backend-engineer`、`team-ai-engineer`、`team-product-experience`、`team-security-engineer`、`team-code-review` 参与。角色包在当前工作区已移除，按原仓库版本只读查阅，未恢复或改动角色文件。
- 首轮 `pnpm check:app` 通过 178 项服务端测试和全部 25 个浏览器场景。复审期间新增了保护值、同名来源、告警、权限、离线和模型重选等回归。复核发现过一次新增测试对可选 warning 未做类型收窄，已修正。各轮数据单独记录，不能相加。
- 第二轮 `pnpm check:app` 通过当时全部 182 个服务端用例和 25 个 Playwright 场景。之后针对同名来源及跨轮筛选字面值增加测试，最终总数以随后全量重跑为准。
- 最后补充目录选表后发起新任务的待答处理，执行 `pnpm build` 和 `pnpm check:build` 通过，最大压缩优化后 JS 文件 466,274 字节。新增的日期追问用例首次漏写合法的有序选项与签名引用。独立复核协议后将两者纳入完整断言，未放宽范围检查。定向 Oxlint 及 `pnpm test:browser assistant-continuation assistant-edit assistant-repair assistant-turn` 复测四项全部通过。
- 独立复审后 `pnpm lint`、`pnpm typecheck`、`pnpm server:build` 和 `pnpm check:build` 均通过。最终服务端全量使用 `node --import tsx --test --test-concurrency=3 tests/server/*.test.ts`，38 个文件、184 项全部通过，失败、取消和跳过均为 0。降低并发是为了和浏览器回归共用本机资源。模型协议测试曾有一条 SDK 对虚构 Claude 型号的 4096 token 兼容提示，未影响断言。
- `team-product-experience` 使用隔离 Chrome 再次验证窄屏下跨模型保留目标、补充日期和主动清除。失效对象与过期页返回预期的 409。模拟服务修订 2 更新到 3 后，原文字留存，鼠标和快捷键都无法提交过期选择。显式重选不会自动重发，主动发送携带新修订并返回预览。
- `pnpm check:recovery` 和 `pnpm check:load` 通过。覆盖编译产物、旧版本读取、密钥和会话失效、快照和回退数据。两个各 10 万行的临时来源上核对 36 张共享计数卡、12 页并发筛选、取消、拒绝与恢复。`pnpm check:databases` 再次通过两种真实数据库的只读访问、拒绝与独立恢复测试，清理本轮临时 PostgreSQL 二进制包。
- 宽表测量使用编译后服务、虚构的 320 列和自定义兼容协议本地替身，在 fetch 处逐次测量。普通列读完 8 页并结束，9 次请求共 306,078 字节。每列注释 350 字节时发送 8 次共 675,878 字节，下一步在 128 KiB 上下文检查处停止，未发第 9 次。两组统计都和实际序列化请求字节一致。
- `pnpm eval:workspace-prompt --check-fixtures` 和 `pnpm eval:workspace-prompt --toolbox --check-fixtures` 各准备 7 个样本，含陌生结构、组合任务、筛选、联动、留出场景等。最终评测脚本报告核心编排代码摘要 `0f1a63490e972a1b`、候选提示词摘要 `84f15ba67fc84135`（SHA-256 前 16 位）。未调用外部模型。无已授权的真实模型验收配置，按用户要求保留待验收。

| 对象 | 本轮证据 | 状态 |
| --- | --- | --- |
| SQLite / 本地文件 | 真实临时实例、导入、关联、预览、保存、查询、恢复 | 所测场景通过 |
| PostgreSQL 18.7 / MySQL 26.7.0 | 独立临时实例、只读、参数、计数与跨来源隔离 | 所测场景通过 |
| DeepSeek | 指定工具封装及受控失败的本地模拟 | 真实模型待验收 |
| OpenAI | 原生工具和结束动作的本地模拟 | 真实模型待验收 |
| Claude | 结构化单步输出的本地模拟 | 真实模型待验收 |
| 自定义兼容服务 | 模拟服务、同名模型、服务切换和修订 | 真实模型待验收 |

### 主要文件和切换范围

| 位置 | 改动 |
| --- | --- |
| `shared/` | 新增 `schemas/assistant-turn.ts`、`schemas/assistant-error.ts`、`assistant-limits.ts`、`datasource-labels.ts`。删除原 `schemas/generation.ts`，模型选择增加服务修订 |
| `server/ai/` | 新增 `turn-loop.ts`、`turn-results.ts`、`evidence.ts`、`evidence-references.ts`、`binding-evidence.ts`、`candidates.ts`、`workspace-edit.ts` 和 `tools/workspace.ts`。重构 `service.ts`、`generation-sources.ts`、提供商、工具与参数契约、提示词、校验和错误。删除原提交、草稿预检和计数编辑工具文件 |
| `server/application.ts`、`server/routes/`、`server/http/` | 装配、路由和统一错误映射。以 `ai/turn.ts`、`ai/evidence-page.ts` 替换原 `ai/generate.ts`。`server/workspaces/` 与 `server/datasources/query.ts` 复用版本和绑定校验 |
| `src/app/community/`、`src/services/api/` | 创建、AI 编辑、来源和模型选择以及请求客户端。增加 `use-assistant-turn.ts`、`use-assistant-context.ts`、`assistant-results.tsx`、`workspace-preview.tsx` 等，移除 `use-workspace-generation.ts` |
| `tests/` | 服务端 `assistant-*.test.ts`、浏览器 `assistant-*.browser.js`、已有场景、测试替身、评测与编译目标同步更新 |
| `README.md`、`docs/` | 入口、[现行架构](../architecture/workspace-generation-architecture.md)、方案状态、验收和复审记录 |

旧生成路径在执行代码中已清除。路由负例保留旧 URL，验证完成鉴权后仍无成功入口。部署时需要同步切换客户端、服务端和提示词，升级前保存或复制未提交的输入并刷新旧页面。回退使用匹配版本的前后端和提示词。本次不修改历史迁移、生产存储或业务数据，未部署。

## 2026-12-14　连续提问与直接查记录

以下是被后续统一查询方案替代的中间版本，当前实现见本文末节。

用户先问“查下数据表结构”，再问“有哪些充值的人”。原工具目录可读元数据和提交草稿，缺少直接交付查询行的能力。补充 `query_records` 后，每轮仍由模型选择工具。无需先创建工作台或点击选表。查询只支持单张表或视图，成功时展示来源、条件、去重列和实际行。只有用户标识时按标识列出。没有可验证的筛选值时停止查库，提示用户补充具体字段的值。

### 分阶段证据

| 阶段 | 证据与结果 |
| --- | --- |
| 1　只读执行 | [数据库测试](../../tests/server/assistant-distinct.test.ts)覆盖相同姓名的不同用户、一人多次充值、失败流水、过滤后去重及稳定分页。独立临时 SQLite、PostgreSQL 18.7 和 MySQL 26.7.0 验证了过滤与去重分页。后两者还验证只读账号、禁止写入、不可见表和跨来源撤权隔离。已清理临时实例和本轮临时程序。 |
| 2　工具与接口 | [助手测试](../../tests/server/assistant-records.test.ts)覆盖从结构到实际行、双向分页、未授权字段、未观察列、跨来源、超长整数、筛选值依据、结构变化、会话中途撤销、伪造和过期引用。响应不混合草稿或证据。行值不会附到后续模型请求。 |
| 3　页面 | [Chrome 回归](../../tests/assistant-records.browser.js)用脚本模型和真实临时 SQLite 完成连续两问，五笔流水中一笔失败、一人重复充值，得到 101、103、104 三个用户。核实返回、下一页、空态、取消、撤权、无自动保存、编辑历史无行值。移除状态说明后，助手追问 `state` 的实际取值。回复“成功状态是 PAID”后按原目标列出结果。 |
| 4　集成与复审 | Oxlint、依赖边界、TypeScript、前后端生产构建与 `pnpm check:build` 通过。增加筛选值追问后先验证 52 项相关测试，再跑服务端全量 40 个文件、194 项全部通过。Playwright 运行 10 个相关场景，全部通过，新增追问后再次单独通过 `assistant-records`。 |

浏览器回归命令为 `pnpm test:browser assistant-records assistant-turn assistant-continuation assistant-edit assistant-repair community-cancel create-entry datasource-metadata workspace-interactions workspace-count`。翻页上限测试使用模拟的临界偏移和页面标志，未构造百万条数据。结构检查提示 `create-workspace.tsx` 主函数跨度超过 120 行，当前为建议项。

### 独立复审

- `team-database-engineer` 和 `team-frontend-engineer` 分别实现数据库去重和查询交互，主流程负责服务端工具、契约、权限及集成验收。
- `team-security-engineer` 发现返回首页可能回显已撤权的旧数据。双向翻页改为重新校验会话、字段范围和版本，再取当前页。复审通过。
- `team-product-experience` 发现 375 × 667 时结果落在屏幕下方。修正后从入口复走，375 × 667 和 1280 × 720 均可直接看到首行和翻页按钮，未增加翻页模型请求或工作台写入。
- `team-code-review` 独立审查发现筛选类型校验缺口、最后合法页可能丢失、文档未区分工作台预览和查记录。修复后复审通过。复用 `validateQueryBinding` 校验字段和数据库能力，超出偏移上限保留当前页、返回入口和缩小查询范围的提示。

### 变更范围与限制

- 共享契约位于 `shared/schemas/{assistant-turn,assistant-error,workspace}.ts`。新增 `server/ai/records.ts`、`server/ai/tools/query-records.ts`、`server/routes/ai/records-page.ts`，调整助手注册、参数、提示词、执行循环、引用、HTTP 路由和错误处理。复用 `server/datasources/` 执行边界和 `server/workspaces/runtime-validation.ts`。
- 前端新增 `src/app/community/workspaces/assistant-records.tsx`，调整创建、编辑、回复和续答状态、数据源范围说明及 `src/services/api/ai.ts`。测试同时更新 `tests/browser-fixture.ts`、路由清单、`scripts/check-live-databases.mjs` 及提示词评测样本。无存储迁移或项目依赖变更。
- `pnpm eval:workspace-prompt --check-fixtures` 和工具集样本准备通过，包含 `distinct-people` 在内的 8 个工作流样本和 7 个工具集样本。未使用真实服务密钥，实际模型择工具和具体业务口径仍待验收。未访问用户数据库或部署环境。

## 2026-12-14 统一查询与动态组件

本节取代上面的单表记录版本。以当前工作区已有改动为基础，未安装新项目依赖，未修改部署实例或迁移用户数据。[实现与约束](../architecture/workspace-generation-architecture.md#2-从需求到结果)以服务端校验的 `WorkspaceQuery` 为查询层入口。模型根据需求和授权结构提出查询与组件，工作台在服务器编译、执行只读 SQL 后展示结果。结构问题仍可直接展示元数据，咨询仍可用说明回复。没有按表名或业务关键词分流。

### 分阶段验收

| 阶段 | 验收内容和证据 |
| --- | --- |
| 1 · 契约 | `unified-contract` 和 `contracts` 首轮 8 项通过。实时草稿携带定义，不携带行、SQL 或渲染脚本。图表必须声明查询和横纵轴。 |
| 2 · 查询与运行 | 去重、分组、聚合前后条件、计数、分页、同源关联和运行时校验。数据库专项 7 项、运行时及既有回归 27 项通过。隔离 SQLite、PostgreSQL 18.7、MySQL 26.7.0 验证受控查询。外部引擎检查只读账户、受限表、取消授权与多源隔离，并确认匹配标识 0/1。 |
| 3 · 助手与执行边界 | 统一契约、路由和实时问数联测首轮 17 项通过。没有条件依据时停下澄清，已撤销会话不交付在途查询结果。安全复验 39 项和 6 条内存断言通过。 |
| 4 · 组件与连续操作 | Chrome 自动化与独立操作均使用脚本模型和临时 SQLite。实际经过查结构、问名单、翻页、筛选、加图、保存、列表重开与刷新。额外自动化覆盖柱状图、撤权、澄清、放弃和独立请求。 |
| 5 · 独立架构复审 | 修正普通设计稿缺少条件依据、原始查询和不同版本范围不一致、按隐藏关联字段默认排序后改排失败、旧版表格搜索无法处理聚合列。复审验证五轮追问及预览与保存后的 SQL 和参数一致。 |

测试明细含成功、失败、同一用户多笔及刚好等于阈值的记录。累计金额为 1500、500、1000，严格大于 1000 只返回 `member-only-101`。另建的每日图明确统计全体成功交易，两天分别为 1100 和 1900，保留原表。若用户指定仅统计达标人群，当前不支持跨聚合结果再查询，须说明限制。图表展示本次有序查询返回的点，未自动补全缺失日期。未保存草稿的连续操作不改写已保存版本。日常翻页、重新打开和刷新不增加模型调用。

### 分工与复验

- `team-database-engineer` 实现方言与关联，`team-backend-engineer` 处理预览、查询和保存时的绑定校验，`team-frontend-engineer` 统一渲染和状态。主流程统筹协议、工具、提示词、HTTP 会话、集成和测试。
- `team-security-engineer` 发现聚合条件的维度映射、未确认默认值和纯分组条件三个缺口。修复后独立复验。另修正 PostgreSQL 未匹配标识、数据库关系说明及关系或可见范围变化后的缓存刷新。
- `team-product-experience` 使用隔离实例从首页登录，在 1366 × 768、390 × 844、375 × 667 完成真实页面操作。并行回归时曾等待超时，延长观察时间后复走通过。短屏打开 AI 面板时需滚动画布或收起面板才能看到完整折线，无横向溢出。
- `team-code-review` 只读追踪共享契约、工具、绑定、执行、保存和渲染调用方。审查发现见阶段 5。对照合成结构与脚本模型复验通过，未发现阻断本轮 v2 主流程的问题。

### 最终验证记录

- `pnpm lint` 通过。Oxlint 无警告，428 个源码模块通过架构检查。脚本仍提示创建页、助手状态和工作台页的 3 个函数超过 120 行，属于可维护性提示。`pnpm typecheck`、`pnpm build`、`pnpm server:build`、`pnpm check:build` 通过。最大压缩前的已最小化 JS 分块为 466,274 字节，编译后的服务器能导入和统计 CSV。
- `node --import tsx --test --test-concurrency=4 tests/server/*.test.ts` 全量 206/206 通过。最后的分组版本限制、默认值依据及关联错误修正后，受影响的 33、18、19 项分组回归分别通过，测试有重叠，不累加。
- `pnpm test:browser` 首轮 25/26。删除文件关系后正确拒绝读取，但页面提示误用数据库主键说明。分开处理文件与数据库错误后，重建并复跑 `file-datasource`、`assistant-records`、`workspace-count`、`workspace-card-edit`，4/4 通过。未再完整重跑其余场景。
- `pnpm check:databases` 在两台临时数据库上通过，服务已停止，测试目录已清理。`pnpm check:recovery` 并行验收期间首次出现一次 HTTP 503，未确认根因。随后两次复测通过。`pnpm check:load` 通过，覆盖 36 个共享计数、4 轮各 12 个筛选分页请求、队列取消、拒绝和独立来源恢复。
- 复审还核对了关联失效的错误提示及默认值的文字依据。否定指令和不完整的值会触发追问。字面检查不能保证理解所有自然语言口径。助手查数只允许只读操作，保存已有工作台仍采用请求进入时的身份校验。没有修改用户的登录设置或实例。
- `pnpm eval:workspace-prompt --check-fixtures` 和工具集检查分别验证 8 个工作流及 7 个工具集样本的准备。未配置获准的评测实例或环境变量，真实模型自主选工具、理解新表及回答质量仍待验收。

### 修改清单

- `shared/schemas/` 下的 `assistant-error.ts`、`assistant-turn.ts`、`workspace.ts`。
- `server/ai/` 下的 `binding-evidence.ts`、`candidates.ts`、`count-filter-evidence.ts`、`draft-validation.ts`、`evidence-references.ts`、`failure.ts`、`generation-sources.ts`、`service.ts`、`turn-loop.ts`、`workspace-filter-values.ts`、`workspace-tools.ts`、`prompts/workspace-prompt.md`、`schemas/workspace-tool-input.ts`、`tools/{list-workspace-capabilities,types,workspace}.ts`。
- `server/datasources/` 新增 `query-binding.ts`、`query-relations.ts`，抽取 `filter-values.ts`。更新 `ai-metadata.ts`、`contracts.ts`、`query.ts`、`service.ts`、`dialects/sql.ts`、`files/import-service.ts`。更新 `server/workspaces/{bindings,filter-values,references,runtime-validation,runtime,service}.ts`、`server/http/{assistant-request,request-access}.ts`、`server/routes/index.ts` 和 `server/routes/workspaces/{legacy-query,preview,query}.ts`。
- `src/app/community/workspaces/` 新增 `runtime/workspace-chart.tsx` 和 `workspace-query-description.ts`，调整 `ai-sidebar.tsx`、`assistant-results.tsx`、`count-draft-changes.ts`、`create-workspace.tsx`、`review-workspace-edit.ts`、`use-assistant-context.ts`、`use-workspace-assistant.ts`、`workspace-preview.tsx`、`workspaces-page.tsx`、`runtime/{workspace-components,workspace-query-content,workspace-runtime-components}.tsx`。同步 `src/app/community/queries.ts`、`src/app/community/datasources/source-relations.tsx`、`src/services/api/ai.ts`。
- 移除中间版本的 `server/ai/records.ts`、`server/ai/tools/query-records.ts`、`server/routes/ai/records-page.ts`、`src/app/community/workspaces/assistant-records.tsx`。发布时前后端须一起更新。
- 新增 `tests/server/unified-{contract,sql,runtime}.test.ts`、`tests/fixtures/analytics-assistant.ts`。更新 `tests/server/{api-routes,assistant-distinct,assistant-records,datasource-metadata,file-relations,query-dialects}.test.ts`、`tests/{assistant-records,workspace-count}.browser.js`、`tests/browser-fixture.ts`、`tests/workspace-prompt-eval-cases.ts`、`scripts/check-live-databases.mjs`、`README.md`、`docs/architecture/{workspace-generation-architecture,workspace-assistant-refactor-plan}.md` 及本文。
