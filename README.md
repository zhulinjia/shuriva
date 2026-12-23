# Shuriva

连接后，在「数据源 → 查看结构」选择表，打开「权限与分析」设置访问范围，或在「业务规则」中登记术语、单位和字典。字段分析默认关闭。参见[数据源权限与业务规则](docs/architecture/workspace-generation-architecture.md#数据源权限与业务规则)。

要更新数据库密码、测试连接或切换到同结构的新库，请在数据源列表打开[连接设置](docs/acceptance/2026-12-17-community-workflows.md#1-连接维护)。

在「我的工作台」中可以[整理工作台和恢复误删项](docs/acceptance/2026-12-17-community-workflows.md#2-工作台管理)。打开工作台后通过「调整布局」[管理组件或指定 AI 修改对象](docs/acceptance/2026-12-17-community-workflows.md#3-组件管理和定向编辑)，已保存的数据库表格支持[导出 CSV 和 Excel](docs/acceptance/2026-12-17-community-workflows.md#4-表格导出)。

Shuriva Community 支持登录、连接多个数据源、通过自然语言探索结构、查询业务记录、创建与修改工作台、预览和保存。SQLite、PostgreSQL 和 MySQL 的只读场景已经过隔离测试，CSV 和 Excel 可导入为只读数据源。查询可以使用结构化配置或受控 SQL。数据库默认只读，新增、更新和删除需要配置表权限、预检和逐次确认。查看[操作方法和适用范围](docs/architecture/workspace-generation-architecture.md#数据库查询与逐次写入授权)及[工作台助手验收](docs/acceptance/2026-12-13-assistant-turns.md)。

本机隔离验收方法、具体操作和已知限制见 [第一阶段验收说明](docs/acceptance/phase-1-acceptance.md)和 [AI 配置与连接测试](docs/acceptance/phase-2-ai-connection-acceptance.md)。数据源结构的操作方法与边界见 [数据源结构验收说明](docs/acceptance/phase-2-datasource-metadata-acceptance.md)。自动化测试使用真实 SQLite 和模拟 AI，不能代表真实模型已经验证；手工操作会使用所选择的模型配置。

项目文档按用途归档，入口见[文档目录](docs/README.md)。

## 正式自部署

容器方式见 [Docker Compose 与健康检查](docs/operations/deployment.md)。维护实例可使用[离线备份、校验和恢复](docs/operations/backup.md)。日常操作包括[业务表单、共享指标和字段修复](docs/acceptance/2026-12-17-community-workflows.md#5-业务操作)。

首次安装依赖、构建应用并创建管理员：

```bash
pnpm install --frozen-lockfile
pnpm build:app
pnpm admin
```

日常启动使用：

```bash
pnpm server:start
```

打开 <http://127.0.0.1:3000>。更新代码后重新运行 `pnpm build:app`，再重启服务。忘记管理员密码时使用 `pnpm admin reset-password`。

管理员密码至少需要 2 个字符，按 Unicode 码点计数。创建、重置和登录共用这条规则。密码没有单独的字符数上限，完整登录请求仍须符合服务端 1 MiB 的请求体限制。修改长度规则不会更改已有密码。

应用数据和独立加密密钥默认保存在 `.shuriva`。可通过 `SHURIVA_DATA_DIR` 指定其他目录，应一同备份并限制访问。服务默认只监听本机，当前阶段不应直接暴露到公网。

开发时可分别用 `pnpm dev` 和 `pnpm server:dev` 启动前端和后端热更新。开发服务器只用于本机开发。建议在初始化之前将 `SHURIVA_DATA_DIR` 和备份位置设在项目目录之外，管理命令与服务端使用同一数据目录。Vite 拒绝读取默认实例、常见数据库文件与备份目录。不要将实例数据、凭据或备份放进公开静态资源目录 `public/`。

## 使用 REST API 和 GraphQL

在「数据源 → 添加数据源」选择 REST API 或 GraphQL。可以手动定义 REST 接口、粘贴 cURL、导入 OpenAPI，或用 GraphQL SDL 和经确认的结构读取生成草稿。请单独填写认证信息，检查字段、用途和服务地址，再启用所需接口。只读接口可以用于表格、详情、指标和图表。允许 AI 发现的接口才进入生成范围。

修改类接口使用独立的操作表单。每次发送前检查真实目标和参数，确认后才会调用。提交后结果未知时请先在外部系统核对，避免重复提交。连接限制、权限和已支持的结构见[接口数据源指南](docs/architecture/api-datasource-plan.md)。

## 开始使用工作台

首次打开「我的工作台」时，页面列出已连接的数据源和可用模型。按提示补齐配置后，可在创建页选择数据源并描述任务。首次保存前可以先预览结果。对话中提出的业务术语可在「审阅规则」中核对，只有点击「确认新增」才会写入数据源设置。

已保存的工作台默认保留编辑入口。点击顶部「使用」收起助手和编辑工具，保留当前查询、筛选、翻页、刷新和已配置的业务操作。点击「编辑」返回原来的编辑界面。模式只影响当前页面的交互，不改变账号权限。涉及数据写入的操作仍需逐次授权。

## 使用 CSV 和 Excel 创建工作台

1. 在「数据源」页或创建工作台时打开「添加数据源」，在「类型」中选择「文件（CSV / Excel）」。可同时选择 UTF-8 CSV 和 `.xlsx` 文件，系统会自动识别格式，每批最多 8 个文件，共 8 MiB。选取文件后会上传到自己的 Community 实例进行预览。
2. 预览表头和样例，勾选需要的表并命名。CSV 的首行和 Excel 所选工作表的首行都应是唯一、非空的文本列名。每个选中的规则工作表导入为一张表。
3. 例如，在「订单」表的「表关系」中将「客户编号」对应到「客户」表的「编码」。点击「预览匹配」检查匹配情况，确认后点击「保存说明与范围」。目标编码须唯一且非空。带前导零的编号请在 Excel 中存为文本。
4. 创建工作台，选择该文件数据源，输入「列出各笔订单的金额和客户名称」。来自关联表的字段可以显示、筛选和排序。没有匹配客户的订单会保留，关联列显示「未匹配」。
5. 更新数据时打开该数据源，点击「添加或替换文件」，明确选择要替换的表。添加会创建新表。替换按批次提交，字段、类型或关系检查失败时仍可使用旧表。不同月份的记录首版需在导入前合成一张表。

每个文件数据源在应用数据目录的 `file-sources/` 下有独立的 SQLite 快照，可随应用数据一起备份。导入后的表可以从访问同一实例的其他设备使用，本机文件后续修改需重新导入。

每个应用实例最多同时运行 2 个文件快照制作、关系校验或关系预览任务，三类任务共享名额。繁忙时新任务返回 HTTP 429，请稍后重试。文件解析和普通查询有各自的并发控制。关系预览期间若快照、数据源说明发生变更，或该来源已被删除，预览结果会被丢弃并返回 HTTP 409 和 `file_source_changed`。请重新读取数据源后再预览。

## 组件显示脚本

Community 默认开启“显示脚本”和 AI 脚本提案。可在表格、图表、指标和详情的标题栏打开“显示脚本”。未配置脚本的组件无需加载引擎。

开发和生产服务启动时从当前工作目录的 `.env` 读取脚本开关、接口内网来源清单 `SHURIVA_API_ALLOWED_ORIGINS`、生产访问检查和模型策略。系统环境变量优先，两个脚本开关默认值均为 `1`，内网来源清单默认为空。内网来源按协议、主机和端口逐项填写，用逗号分隔。可参考 [.env.example](.env.example)，修改后重启后端并刷新页面。

部署在 HTTPS 反向代理后时，先初始化管理员，再设置 `SHURIVA_PRODUCTION=1`、`SHURIVA_ORIGIN=https://work.example.com`（换成实际来源，不带路径或尾斜线）、`SHURIVA_SECURE_COOKIE=true`。生产模式校验配置和变更请求的 Origin。代理须保留该请求头。服务本身仍使用 HTTP，后端端口只开放给代理。未启用生产模式时可保持本地开发方式。

可选 `SHURIVA_AI_ALLOWED_ORIGINS` 仅接受逗号分隔的 HTTPS 来源。显式留空将阻止外发，省略则沿用所配服务。设置 `SHURIVA_AI_DAILY_REQUESTS` 或 `SHURIVA_AI_DAILY_TOKENS` 可限制实例内所有设备的在线模型调用，包括测试连接、助手规划和补全说明。按 UTC 自然日计数。发出前按请求体 UTF-8 字节数和最大输出令牌预留，服务报告用量后结算，缺失报告按预留计。意外退出时未释放的预留保留到当日结束。保守预留可能提前拒绝请求。模型服务商账单以其实际计费为准。独立命令行评测使用单独的授权和用量。

创建、编辑和查询共用[助手每轮限制](docs/operations/deployment.md#助手每轮限制)。默认按进展决定每轮工具调用和模型请求次数。需要固定上限时，可分别设置 `SHURIVA_AI_TOOL_CALLS` 和 `SHURIVA_AI_MODEL_REQUESTS`。单轮超时、自动纠错次数、连续无进展次数、上下文和工具数据大小也可在 [.env.example](.env.example) 中查看对应变量。修改 `.env` 后重启服务生效。

侧栏账号旁「实例与会话」展示有效会话数、当日汇总用量、待核对的数据库和接口操作数量，可退出其他会话。最近 30 天关键请求按类型、HTTP 状态和时间记录，约保留一万条，每一百次记录收缩一次。活动日志不含凭据、SQL、正文或业务数据。断线或进程中断时可能没有 HTTP 完成记录。请依据操作回执核对实际结果，状态未明时不要重复执行。

- `SHURIVA_BROWSER_TRANSFORMS=0` 关闭脚本运行和 AI 提案，已有配置仍可暂停或移除。
- `SHURIVA_BROWSER_TRANSFORMS_AI=0` 仅关闭 AI 提案，保留手写脚本能力。

1. 选择目标字段和读取范围。逐值函数接收当前值，逐行函数只接收声明过的字段，当前结果函数只处理当前一批数据。
2. 核对读取字段，点击“试运行”。浏览器按相同条件刷新当前数据，在隔离环境中展示处理效果。AI 生成的提案也要经过这一步。
3. 确认后点击“启用并应用”。更改范围、输入字段或输出类型时，先核对新旧配置，再点击“确认替换并启用”。脚本跟随当前组件和工作台版本保存。暂停保留配置，移除会恢复原有显示，可能重新显示原值。可在版本历史中预览或恢复。

脚本只影响显示和产品内复制，不代替数据权限。排序、筛选和导出仍按原值处理。请使用 HTTPS 或 localhost。外部静态站点应按[部署要求](docs/architecture/browser-script-transforms.md)配置 Worker 响应头和 Wasm 类型。服务端不运行脚本，浏览器无法启动隔离环境时会停止处理。

## 代码目录与请求流程

Community 页面位于 `src/app/community/`，按数据源、工作台、AI 设置和应用布局分组。真实请求从 `src/services/api/` 的对应业务客户端发出。

例如，工作台运行查询的调用链是 [前端工作台客户端](src/services/api/workspaces.ts) → [服务端路由表](server/routes/index.ts) → [查询请求处理函数](server/routes/workspaces/query.ts) → [已保存工作台查询](server/workspaces/saved-queries.ts)。版本检查、数据源选择和执行后复核在服务端完成。

- [共享协议](shared/schemas/) 是浏览器和服务端共同依赖的边界，包含工作台文档、会话、数据源、导入及生成请求的类型和校验规则。
- [应用装配入口](server/application.ts) 为每个实例创建认证、数据源、工作台、AI 设置和生成服务，并注入依赖。
- `server/app.ts` 装配 Fastify、全局错误处理和静态资源。[服务端路由表](server/routes/index.ts) 按业务列出所有 HTTP 方法、路径和处理函数，统一挂载 `/api`、请求访问校验和文件上传大小限制。
- `server/routes/<业务>/` 按认证、数据源、工作台、AI 生成和设置组织。每个文件导出一个请求处理函数，负责校验输入、调用服务并构造响应。`server/http/` 提供通用请求校验与错误响应。
- `server/auth/` 负责单用户登录和会话。管理员命令与登录服务共用账号存储。请求来源和 Cookie 校验位于 `server/http/request-access.ts`。
- `server/datasources/` 负责查询编译和数据源服务。SQLite 读取、写入和文件快照由独立 Node 子进程执行，文件解析使用 Worker 线程。部署环境须允许同一用户启动子进程。IPC 传输任务，命令行不含路径参数、查询或业务值。
- `server/workspaces/` 负责工作台持久化、版本冲突及数据源引用检查。工作台保存时在 SQLite 写锁内复核数据源绑定。反向操作通过工作台存储提供的引用查询检查删除限制和已保存的文件字段别名。
- `server/ai/` 使用 AI SDK 对应的 DeepSeek、OpenAI、Anthropic 原生 Provider，并保留自定义 OpenAI 兼容 Provider。OpenAI 和 DeepSeek 通过原生工具或 `finish_turn` 提交下一步，Claude 使用单步结构化对象，自定义兼容服务通过 `assistant_step` 选择工具或结束。自定义模型需支持 Chat Completions 的指定工具调用。服务端继续独立校验工作台 Schema 和数据源字段，并限制响应大小与请求时间。
- 应用数据库和加密密钥的读取在 `server/storage.ts`、`server/secrets.ts` 中集中处理；数据库凭证和模型密钥不返回浏览器或写入普通请求日志。

每个应用实例拥有独立的 MySQL 和 PostgreSQL 连接池，按数据源 ID 复用。删除数据源会等待相应池释放。如果目录删除已经提交、驱动却未能正常关闭，`DELETE /api/datasources/:id` 返回 HTTP 503 和 `datasource_pool_close_failed`，重新获取目录即可确认删除结果。关闭应用会等待该实例的连接池释放。[连接池管理](server/datasources/adapters/source-access.ts)

`pnpm lint` 同时检查前后端依赖、共享协议、路由和数据源的模块边界，禁止应用代码引用测试文件，并列出起止行跨度超过 120 行的函数供审查。使用 `pnpm check:architecture` 可展开三个源码目录中超过 300 个非空行的文件、跨度超过 80 行或至少包含 20 个分支节点的函数。统计 if、三元表达式、switch、case 和 catch，嵌套函数单独计算。规模提示供审查职责和共同变化原因，不按行数强制拆分。浏览器的共享缓存键在 `src/app/community/queries.ts` 定义。工作台草稿的保存、冲突刷新和放弃由 `use-workspace-draft.ts` 处理，AI 消息、编辑目标与预览确认归入 `use-workspace-assistant.ts`。

助手会把用户的要求、所选来源的摘要和必要的授权信息发给选定的模型服务。模型可按需读取表、字段、关系、业务说明、工作台能力及当前草稿。已有固定筛选值会替换为绑定到原查询、数据源、表和字段的标记。用户自己填写在需求或说明中的内容仍会发送。可在数据源结构页限制默认开放的表和字段。当你要求查数据时，助手会根据授权结构生成查询和组件。服务端核对字段、关系和条件后，生成参数化 SQL 并只读执行。查询结果直接显示在工作台草稿里，可以继续追问、筛选、增加图表，确认后再保存。模型收不到查询结果，也不能代为保存。该范围限制不覆盖完整的字段和行级权限。

在数据源列表或创建工作台时添加数据库、导入文件，默认勾选「AI 自动补全表和字段说明」。取消勾选即可只添加来源。已添加的来源可在列表点击「AI 补全」。只想处理某张表时，在该表的「字段结构」点击「AI 补全本表」，即可补全表说明及全部符合条件的字段说明，搜索框不会限制处理范围。补全会调用默认模型并消耗额度，仅发送 AI 范围内可读且未脱敏的表名、字段名与标准化类型，不发送业务记录、已有说明、数据库注释、规则或连接凭证。AI 生成的中文说明是按结构推断的，可在详情中核对和编辑。

`POST /api/datasources/:id/descriptions` 每次最多补全 40 项并保存到 Shuriva。整个来源首批提交空对象。单表补全每批携带 `table`，包含表名 `name`、启动时的配置版本 `revision` 及文件来源的 `fileRevision`。后续请求携带上次返回的 `cursor`，不能跨表或切换到整个来源。服务端核对会话、权限、模型版本和结构。已有说明和数据库注释会保留，过长的注释仅跳过对应项，无法核对数据库注释时暂停。停止或失败后保留已保存的批次，再次点击只处理剩余空白项。删除数据源须确认，存在工作台或操作引用时会被拦截。删除只移除本地连接、配置和导入副本，原始文件和外部数据库保持不变。

数据源结构页面展示只读获取的表、字段、数据库注释和已声明关系，并可在 Shuriva 中加密保存业务说明与用户确认的关系，不修改原数据库。说明优先于数据库注释供 AI 理解。`GET /api/datasources/:id/schema` 返回结构、读取警告和当前配置，`PUT /api/datasources/:id/metadata` 按版本保存配置。文件来源还须通过 `expectedFileRevision` 提交开始编辑时的 `fileRevision`，缺少或过期会返回 409。多源配置相互隔离。每条查询最多沿同一数据源内的一条多对一关系取数。数据库外键或用户确认的映射须类型相容且覆盖目标表完整主键。文件源使用导入时校验过唯一性的已确认关系。关系失效时查询返回 HTTP 400，文件源为 `file_relation_unavailable`，数据库为 `workspace_relation_unavailable`。在当前页面更新关系、AI 可见范围或替换快照后，对应数据源的工作台结果缓存会重置。表或字段读取超出上限时会提示并阻止 AI 生成，避免把不完整的结构当作完整结构。

每次 AI 创建或修改请求最多选择 10 个数据源。达到上限时可取消一个来源再换选。已有工作台绑定的来源超过 10 个时，仍可照常读取和定向修改指标卡，暂不支持用 AI 整体修改。调整 AI 的来源选择不会自动改写现有查询绑定。

工作台系统提示词位于 `server/ai/prompts/workspace-prompt.md`，用中文维护业务规则、工具编排与生成流程。工具参数和模型输出协议在 `server/ai/schemas/` 中声明，生成的工作台草稿须通过共享文档校验。独立连接测试提示词位于 `server/ai/prompts/connection-test-prompt.md`。服务启动时加载这些文件，修改后需重启服务。编译运行时还需重新执行 `pnpm server:build` 复制更新后的提示词。

「设置」中的「模型服务」列出已保存的连接。点击「添加服务」可选 DeepSeek、OpenAI、Claude 或自定义 OpenAI 兼容服务。同一类型可重复添加，比如给两个账号使用不同的服务名称和密钥。服务名称在实例内唯一。每个服务独立管理地址、密钥、模型列表和默认模型，模型 ID 只需在本服务内唯一。服务类型保存后固定，更换类型请添加新服务。

首次保存会自动启用该服务。之后可编辑服务并点击「设为当前使用」。创建页和 AI 修改面板会按服务名称区分同名模型，单次选择不改变全局默认，也不写入工作台业务 Schema。在创建页的「生成模型」下拉框中选择「管理模型服务…」也可以添加或编辑服务。

- `GET /api/settings/ai/providers` 返回已配置服务的公开目录及 `activeServiceId`。目录不含密钥，用 `serviceId` 标识每项，`provider` 只表示协议类型。
- `PUT /api/settings/ai/providers` 保存 `{ serviceId, serviceName, provider, revision, baseUrl, apiKey?, models: [{ id, label, enabled }], defaultModel }`。新服务使用独立 UUID，默认模型必须已启用。`POST /api/settings/ai/active` 接受 `{ provider, serviceId }`。
- `POST /api/settings/ai/test` 用 `{ provider, serviceId, baseUrl, apiKey?, model }` 测试连接，不读取业务数据，也不保存表单。只有同一服务且地址未改变时才能留空复用其密钥。首次配置或更换地址需填写密钥。
- `POST /api/assistant/turns` 接收用户原话、来源、入口、模型选择 `aiModel: { provider, serviceId, serviceRevision, modelId }` 和可选的继续任务或编辑上下文。模型按当前证据选择工具，回复可组合说明、结构、澄清和已校验的候选。结构翻页使用 `POST /api/assistant/evidence-page`。实时查数返回带 `presentation: "live"` 的候选，组件使用 `POST /api/workspaces/preview` 读取草稿数据，保存后使用 `POST /api/workspaces/:id/query`。排序、翻页与筛选无需再次请求模型。独立的助手记录接口已移除，升级时请同时更新前后端并刷新已打开的页面。

模型配置按版本 4 加密保存。仅支持以 UUID 标识服务的当前格式。模型错误返回经过清理的中文说明和稳定的 `code`，不会返回服务商原始错误或密钥。

登录限速目前保存在单个服务进程的内存中，进程重启后会重置，也不会在多个进程之间共享；上线前需要根据实际部署方案补齐保护。本地验收使用的简单账号密码不适用于生产环境。

工作台目录 `GET /api/workspaces` 只返回摘要，详情按 ID 单独读取。草稿预览须提供当前文档和组件 ID。恢复时含有不支持版本的工作台仍会在目录中单独标记。删除工作台须提交 JSON `{ revision }`，陈旧版本返回 409。已保存工作台按修订号和组件 ID 运行。搜索条件通过 `params.table.search` 传入。需要判断尾页的表格请求发送 `x-shuriva-page-info: 1`，读取响应的 `hasMore`。

创建工作台、数据库连接和文件数据源时，客户端为同一次操作生成 UUID，使用 `Idempotency-Key` 请求头在重试时复用。服务端在同一个事务内创建资源并写入精简回执。相同请求可在 7 天内重放首次结果。工作台文档从指纹匹配的请求还原。相同标识不同内容、原资源已删除和回执过期分别返回 HTTP 409 及 `idempotency_conflict`、`creation_removed`、`receipt_expired`。遇到过期错误先核对列表，再决定是否发起新操作。

每个模型服务独立校验 `revision`。创建时传 0，修改时传读取的修订号。冲突时服务端返回 `ai_provider_revision_conflict`。

查询要求当前修订号和有效的组件绑定。查询期间发生更新或删除时，丢弃结果并返回 409 和 `workspace_revision_conflict`，客户端应重新读取工作台。请求开始前已经删除的工作台仍返回 404。

### 升级与回退

升级前停服，用**原版本**创建并校验完整离线备份，保留元数据库、主密钥和导入的文件快照。使用新版本 `pnpm ops:inspect <实例目录绝对路径>` 在临时副本检查存储版本，不执行迁移。返回 `upgrade-required` 时先用副本演练升级。遇到 `newer` 或 `unavailable` 请停止操作并核对版本、停服状态和文件完整性。

首次以可写方式打开时，[迁移入口](server/storage-migrations.ts) 在事务内校验密钥并更新至 SQLite `user_version = 11`。版本 9 核验目录摘要和引用索引，版本 10 保存工作台分组、收藏和回收状态，版本 11 增加模型日用量和审计时间索引。仅支持当前工作台文档格式（版本 2）。更高存储版本会阻止启动，迁移失败会回滚当前事务。回退时停服，用原程序将升级前的备份恢复到新目录，禁止降级打开已升级的数据。

启动后用 `pnpm ops:health` 检查当前端口的前端和服务状态，登录后可在实例活动中核对应用版本。定时任务可在停服窗口调用 `pnpm ops:backup:auto` 和 `pnpm ops:backup:check`，参数及试恢复步骤见[备份指南](docs/operations/backup.md)。当前备份清单为 v2。候选版本的测试结果与待验收项见[发布验收记录](docs/acceptance/2026-12-18-release.md)。

**恢复备份时先保持实例离线。** `pnpm ops:restore` 自动清除恢复目录的旧会话，手工还原整目录会保留备份时的会话。两种方式都会恢复当时的管理员密码哈希。确认 `SHURIVA_DATA_DIR` 指向还原目录，使用与备份匹配的程序执行 `pnpm admin reset-password` 设置新密码。确认原会话和旧密码已失效、新密码可登录，再开放访问。另需核对数据源和模型配置是否仍有效。

旧回执从升级时起计算重放期限。删除资源时同步清空其回执响应。到期立即禁止重放，下次启动或成功记录新回执时清空过期响应。操作类型、标识、指纹和状态保留以拒绝迟到的重复创建。索引回填时无法解析的工作台原文会保留，修复前会阻止数据源删除和文件表替换。

SQLite 外部连接保存登记时的绝对路径。读取时拒绝非绝对路径，不会随运行目录变化切换数据库。备份恢复时需保留同一实例的元数据库和主密钥，服务在允许写操作前验证两者配对。

### 自动化验收

`pnpm check` 运行 Oxlint（警告也会导致失败）、架构依赖与静态循环检查、类型检查和服务端测试。`pnpm check:app` 继续执行前后端生产构建、编译产物的导入与查询验证、全部浏览器回归。单独运行 `pnpm check:build` 或 `pnpm test:browser` 前，先运行 `pnpm build:app`。浏览器测试使用 Playwright Core，每组场景都会启动专用临时目录和本地服务。默认使用系统 Chrome，也可通过 `SHURIVA_BROWSER_EXECUTABLE` 指定浏览器可执行文件。单组示例为 `pnpm test:browser workspace-count`。

后端检查可运行 `pnpm typecheck`、`pnpm test` 和 `pnpm server:build`。常规测试使用真实临时 SQLite 和本地模拟模型服务。共享计数查询已在隔离的 PostgreSQL 18.7 和 MySQL 8.4.8 实例验收。各数据库适配器的完整能力和真实模型生成效果分别验收。

先运行 `pnpm build:app`，再按需运行以下检查。检查脚本在临时目录构造测试数据，不能用于备份实际实例。

| 命令 | 覆盖范围 |
| --- | --- |
| `pnpm check:build` | 生产 JavaScript 单文件不得超过 500,000 字节。编译后的服务端实际导入、保存和查询。 |
| `pnpm check:load` | 两个各十万行的 SQLite 来源，检查并发复用、分页、队列取消与恢复。记录分批耗时、子进程数量、回收后的堆和主进程内存。 |
| `pnpm check:capacity` | 两个各百万行的临时来源，500 张表、1 万字段、500 个工作台，模拟单源结构变化与 8 轮并发刷新。 |
| `pnpm check:soak` | 使用相同容量场景，每轮结束后等待 30 秒，连续 72 小时。间断、结果错误、子进程残留、延迟或内存超标均失败。发布前在专用环境运行。 |
| `pnpm check:candidate` | 串行运行静态容器检查、代码与类型检查、构建与自检、恢复、负载、容量、工具和 360 项离线基准。验证前后输入和构建产物指纹，任何一项失败都中止。单元、浏览器、真实模型和发布前实测仍独立验收。见[业务工作台验收](docs/acceptance/2026-12-18-business.md)。 |
| `pnpm check:recovery` | 使用本地随机端口启动编译版服务，验证旧数据升级、整目录恢复、错误密钥拒绝和回退副本可读性。外部 SQLite 数据库需另行备份。 |
| `pnpm check:databases --pg-bin="<PostgreSQL bin 目录>" --mysql-bin="<MySQL bin 目录>"` | 使用本机数据库二进制启动独立临时实例。参数是程序目录，无需提供已有实例的连接信息。 |

本地复测与限制见[第七至第九阶段验收](docs/acceptance/2026-12-13-quality-and-production.md)。

## AI 工作台验收

v2 工作台支持文本搜索、等值和范围筛选、排序分页及同表行详情。预览和已保存文档共用查询校验。四类模型服务使用同一套受控工具，具体模型表现须分别验证。候选先显示布局及绑定，由用户打开实时预览后才查询数据。保存后的日常查询无需调用模型。

统计卡可以与同一查询的表格共用日期、状态等筛选，计数覆盖所有匹配记录。阈值告警卡在计数超过指定值时提示“需要处理”。自部署开发者可参考[计数展示接入说明](docs/architecture/workspace-generation-architecture.md#community-计数卡展示扩展的接入方法)注册自己的展示。

构建应用后，运行 `pnpm test:browser workspace-count workspace-card-edit` 验证统计、共享筛选和单卡编辑。浏览器测试使用独立临时目录、真实 SQLite 和本地模型替身，结束后清理测试实例。

真实模型的独立验证可运行 `pnpm eval:workspace-prompt --toolbox --case count-and-table-filters --config-dir <验收配置目录>`，评测使用临时 SQLite 和虚构订单。

```bash
pnpm eval:workspace-prompt --toolbox --check-fixtures
pnpm eval:workspace-prompt --toolbox --config-dir /path/to/shuriva-data
```

第一条命令检查临时数据和用例准备。第二条会使用该验收目录中的当前服务并可能消耗模型额度。可用 `--service-id` 和 `--model` 选择服务及模型，`--runs 3` 重复评测。省略 `--toolbox` 可评测基本任务。接口、范围和浏览器回归见 [工作台生成架构](docs/architecture/workspace-generation-architecture.md)。

## 原始前端模板说明

This template provides a minimal setup to get React working in Vite with HMR and some Oxlint rules.

Currently, two official plugins are available:

- [@vitejs/plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react) uses [Oxc](https://oxc.rs)
- [@vitejs/plugin-react-swc](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react-swc) uses [SWC](https://swc.rs/)

---

## Registry 组件安装（Windows 路径修复）

### 背景

`@shadcn/registry@0.2.1` 的 `resolveNestedFilePath()` 只按 `/` 拆分目标目录。

在 Windows 上，目标目录类似 `C:\Projects\shuriva\src\components`，按 `/` split 后无法匹配目录段，函数会退化为只取文件 basename，导致嵌套 registry 文件被拍平：

```text
components/assistant-ui/elements/thread.aui.tsx
-> src/components/thread.aui.tsx        （错误）
```

正确结果应为：

```text
src/components/assistant-ui/elements/thread.aui.tsx
```

本项目通过 pnpm patch 修复了该问题：

- 补丁文件：`patches/@shadcn__registry@0.2.1.patch`
- 配置位置：`pnpm-workspace.yaml` 的 `patchedDependencies`
- 锁文件：`pnpm-lock.yaml` 中记录了 patch hash

执行 `pnpm install` 会自动应用补丁。补丁只对**本地安装的 `shadcn` CLI** 生效。

### 安装 assistant-ui 组件

assistant-ui 自己的 CLI 会通过 dlx 下载 `shadcn@latest`，不会使用本项目的补丁，因此优先使用项目脚本：

```bash
# 安装组件及其依赖
node scripts/install-registry.mjs thread

# 直接指定 registry URL
node scripts/install-registry.mjs https://r.assistant-ui.com/base/thread.json

# 只查看文件将落到哪里，不安装、不修改文件
node scripts/install-registry.mjs thread --dry-run
```

脚本会：

1. 调用本地 `shadcn add`，保留 Base UI 转换、依赖安装和 registry 解析；
2. 按 registry 中声明的 `files[].path` 把文件归位；
3. 修正 shadcn 改写过的、指向拍平位置的 import。

也可以直接使用本地（已打补丁的）CLI：

```bash
pnpm exec shadcn add https://r.assistant-ui.com/base/thread.json
```

常用参数：

| 参数              | 作用                                |
| ----------------- | ----------------------------------- |
| `--dry-run`       | 只打印安装计划，不执行              |
| `--skip-cli`      | 不运行 shadcn，只归位已经写出的文件 |
| `--overwrite`     | 传递 `--overwrite` 给 shadcn CLI    |
| `--keep-existing` | 目标文件已存在时保留原文件          |
| `--root <dir>`    | 指定项目根目录                      |

### 升级 `@shadcn/registry` 后

补丁绑定 `@shadcn/registry@0.2.1`。如果依赖升级，需要重新生成补丁：

```bash
pnpm patch @shadcn/registry@<version>
```

然后编辑输出目录中的 `dist/chunk-*.js`。实现是压缩过的，搜索 `o.slice(l+1).join("/")` 即可找到 `resolveNestedFilePath` 对应函数，确保在拆分目标目录之前把反斜杠归一化：

```js
n = r.replace(/\\/g, "/").replace(/^\/|\/$/g, "");
```

最后提交补丁：

```bash
pnpm patch-commit <patch-dir>
```

升级后至少验证一次：

```bash
node scripts/install-registry.mjs thread --dry-run
```

### 不要删除

- `patches/@shadcn__registry@0.2.1.patch`
- `scripts/install-registry.mjs`
- `pnpm-workspace.yaml` 中的 `patchedDependencies`

否则 Windows 上安装嵌套的 assistant-ui registry 组件时，文件会再次被写入错误目录。

## React Compiler

The React Compiler is enabled on this template. See [this documentation](https://react.dev/learn/react-compiler) for more information.

Note: This will impact Vite dev & build performances.
You can also try [the experimental native React Compiler support in plugin-react](https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react/README.md#rust-react-compiler) by using `compiler: true` in the plugin options instead of using the Babel plugin.

## Expanding the Oxlint configuration

If you are developing a production application, we recommend enabling type-aware lint rules by installing `oxlint-tsgolint` and editing `.oxlintrc.json`:

```json
{
  "$schema": "./node_modules/oxlint/configuration_schema.json",
  "plugins": ["react", "typescript", "oxc"],
  "options": {
    "typeAware": true
  },
  "rules": {
    "react/rules-of-hooks": "error",
    "react/only-export-components": ["warn", { "allowConstantExport": true }]
  }
}
```

See the [Oxlint rules documentation](https://oxc.rs/docs/guide/usage/linter/rules) for the full list of rules and categories.
