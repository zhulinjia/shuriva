# 两轮审查的合并修复与验收

本记录对应 2026-12-12 工作树和同目录两轮审查。下表按同一故障的根因合并编号。测试使用隔离的 Community 实例、合成业务数据和本地模型替身。

## 修复对应关系

| 原审查编号 | 规则归属与实际变化 | 回归观察 |
| --- | --- | --- |
| P01、P10、C03、C10、B01 | 工作台执行服务按保存版本解析查询，浏览器只提交该组件的交互参数。分页多取一行判断末页。每张表按自己的查询和实际依赖保留状态，验证和执行共用本次读取的结构。 | 两个物理来源中，B 在第二页，修改 A 后 B 保持原单元格，表体文字与子节点改写 0 次，新增请求为 0；共享控件仍更新绑定的计数。只读一次 SQLite 结构后执行查询。v1 表格、指标、详情同时显示，正好一整页时禁用下一页。 |
| C11、C12、C14、P06、E01、E02、E06 | 目录保存摘要，历史文档按批回填，单个坏文档单列。目录每页挂载 40 行，侧栏按实际排序标注最近修改。冷登录延迟加载业务页，打开已保存工作台时默认收起 AI。 | 502 份记录含 1 份损坏文档，首屏 40 行，可搜索并打开第 501 份正常文档。Chrome 冷登录 JavaScript 解码量由 930,166 降至 535,849 字节。 |
| C01、D12、D02、A03 | 创建回执和资源使用同一事务。工作台删除核验 revision。AI 设置由提供商维度的版本保护，兼容单模型和多模型端点共用一次原子比较和更新。 | 数据库连接、文件源、工作台收到 201 后丢弃响应，页面重试各只留下一个 ID。旧版删除和交叉端点陈旧写入返回 409，正确基线可继续保存。 |
| C02、C04–C09、C13、P05、P07、B10、B11、E05 | 客户端会话边界接管过期响应，页面路由可恢复位置。编辑者报告未保存状态；离线/提交中操作有明确状态。文件导入流程管理选表、文件名和提交，元数据变更由查询缓存层按来源判断失效。公共侧栏取消无读取方的 Cookie 写入。HTTP 和端点解码分别检查传输与业务形状。 | 请求成功但返回 HTML 或空对象时能显示错误并重试。覆盖未发送指令、连接草稿、设置/说明编辑、浏览器返回和刷新、提交中锁定、更换文件、关系变更及非 localhost HTTP 下的模型/关系编辑。 |
| D01、B04 | SQLite 在登记时固定真实绝对路径。存储模块定义元库、密钥和快照目录，驱动在实际打开文件前检查受保护位置。旧相对路径提供显式重绑。 | 从另一工作目录打开同一来源仍读原文件，历史相对路径在确认原文件前返回可恢复错误。隔离测试覆盖路径别名和硬链接。 |
| P02、D04、D10、D11、D14、D15、D22、B02 | 文件用例协调替换与工作台别名的兼容性，Worker 准备和验证快照。发布与目录变更共用目录写锁，暂存使用操作系统可释放的独立租约，删除有持久清理记录。解析器分别处理空列、精度、单元格错误和分类异常。 | 实际终止两个临时上传进程，重启能清理遗留 stage 和已发布但未登记的快照，同时保留另一实例的活跃上传。CSV/XLSX 关联、替换冲突、空白复合键、非零数值下溢、公式错误及无缓存公式均有回归。 |
| P04、D03、D05–D09、D13、D16–D19、D21、D23、D24、B03、B06 | 数据源模块拥有原生类型、键、可见结构投影、结果编码和驱动预算。工作台服务拥有绑定与固定条件校验。远程连接池按来源隔离；取消、时限与释放覆盖获取连接、执行和收尾。已保存的历史条件按原绑定兼容。 | 回归覆盖 v1/v2 校验、排序并列、空键、长行键、日期和二进制、查询大小、错误类别及取消后复用。同一筛选条件对表格和计数按同一类型规则处理。 |
| P03、P08、P09、A02、A04–A07、A10–A12、B07 | AI 生成器保护已有条件并校验变更意图，局部修改只收集目标绑定。生成预检和终验复用文档规则，工具可分页读关系。供应商连接测试传递取消信号，无工具模式在模型调用前限制上下文字节。 | 标题包含字段名时仍保留筛选，显式删除名为“名称”的字段条件可执行。中文完整值和多字段空值有正反例。局部编辑在独立来源离线时仍可工作，长模型 ID 迁移保留。 |
| A01、A08、A09、A13、A15、B09 | 实例存储在写入前核对既有密钥；管理员用例校验账户并以原哈希条件更新；CLI 负责终端交互。静态资源相对应用模块定位。生成请求记录模型、耗时以及成功版本或失败代码。 | 密钥错配拒绝打开，恢复正确密钥可读旧数据；两个管理员恢复操作只允许符合基线的一次生效。终端输入关闭退出码为 1。在另一工作目录运行编译产物，Community 页面返回 200；模拟缺失前端产物时拒绝启动。 |
| A14、D20、B05、B08 | 共享协议定义业务文档和可读响应契约。历史持久化解码归工作台存储，模型输出适配归 AI，模型启用/默认选择归设置策略；配置存储负责迁移、加密和事务。 | 历史文档可读，生成请求使用严格校验；已卸载展示扩展有降级路径。已有提供商的兼容 API 和当前 API 均需携带编辑基线。 |
| E03、E04、E07、B12 | 仓库提供统一浏览器入口。演示写操作基于最新已提交快照，并在写入成功后公布结果；同一业务指令由共享演示助手解释。信息架构文档标出真实入口和演示路径。 | 同一指令“不要显示手机号”在两个演示入口得到相同结果。两个浏览器标签并发复制均得到持久副本。配额不足时保留原记录，重新读取能看见其他标签已保存的标题。 |

## 代码入口

- 路由地址、HTTP 方法和访问边界由一张表注册。各端点有独立处理文件，通过注入调用业务服务。[路由表](../../../server/routes/index.ts) · [应用装配](../../../server/application.ts)
- 数据与持久化的主要改动包括创建回执、恢复验证、文件租约、数据源适配器与工作台读写。[创建回执](../../../server/create-operation.ts) · [实例存储](../../../server/storage.ts) · [文件导入](../../../server/datasources/files/import-service.ts) · [租约和恢复](../../../server/datasources/files/snapshot-staging.ts) · [驱动入口](../../../server/datasources/adapters/source-access.ts) · [工作台目录](../../../server/workspaces/catalog.ts) · [已保存查询](../../../server/workspaces/saved-queries.ts)
- AI 的条件保护、字段依据、生成校验和提供商版本策略有独立实现。[筛选保护](../../../server/ai/workspace-filter-values.ts) · [计数条件依据](../../../server/ai/count-filter-evidence.ts) · [草稿校验](../../../server/ai/draft-validation.ts) · [设置策略](../../../server/ai/settings-policy.ts)
- 客户端按来源、查询、组件和会话管理状态。文件导入的流程与展示已分开。[运行时状态](../../../src/app/community/workspaces/runtime/workspace-filter-state.ts) · [查询缓存](../../../src/app/community/queries.ts) · [请求与解码](../../../src/services/api/http.ts) · [文件导入流程](../../../src/app/community/datasources/use-file-import.ts) · [演示存储](../../../src/services/mock/service.ts)
- 主要新增回归覆盖公开入口、数据执行、AI 条件、浏览器恢复和异常响应。[测试运行入口](../../../tests/run-browser.mjs) · [恢复和并发](../../../tests/server/repair-boundaries.test.ts) · [驱动与文件生命周期](../../../tests/server/datasource-runtime.test.ts) · [AI 边界](../../../tests/server/ai-boundaries.test.ts) · [演示写入](../../../tests/server/mock-storage.test.ts) · [工作台恢复](../../../tests/community-recovery.browser.js) · [异常成功响应](../../../tests/community-response.browser.js)

## 验收与部署影响

| 检查 | 实际结果 |
| --- | --- |
| 静态检查与类型 | `pnpm lint` 包含 Oxlint 与架构检查，退出 0。仓库有 144 条警告。`pnpm typecheck` 通过前端、服务端和测试类型检查。 |
| 构建与自动化 | `pnpm build:app` 构建静态前端和服务端并复制提示词。`pnpm test` 90 项通过。`pnpm test:browser` 12/12 组通过，独立 QA 用时 80 秒。另有 6 个专项场景通过。AI 工具提示词的 7 组本地夹具通过校验。 |
| 真实数据库 | 独立启动 PostgreSQL 18.7 和 MySQL 8.4.13，以只读账号经 Community API 登记、读结构、保存工作台、查表和计数。在 Asia/Shanghai 的日期保持 2026-12-12，并列排序分两页返回 ID 1、2 和 3，计数为 3。两个驱动均在单值超过 256 KiB 时拒绝结果，取消慢读取后下一次普通读取成功。测试实例和临时凭证均已清理。 |
| 独立角色 | 前端、数据执行和 AI 分别实现；另由独立代码/数据边界复核及 QA/产品体验角色复走实际入口。增量复审覆盖确认过的异常路径，包含活跃文件上传、已保存 v1 三组件、两类设置接口交叉冲突和失败写入后的重读。 |

升级影响包括旧相对 SQLite 路径需要确认、删除工作台与修改已有 AI 配置需要提交 revision。历史全空且已声明为 TEXT 的列继续按文本接收数据。新导入的全空列在首次非空时确定类型。同一文件源的多文件关联由用户确认字段映射，跨来源查询分别执行。

目录一次请求读取全部摘要，首屏挂载数有上限。外部无主键表按可显示的值稳定排序，同值行没有可用的物理身份；数据并发修改时，OFFSET 分页没有跨请求快照保证。本轮测量覆盖冷登录字节数、目录行数与查询次数。线上延迟分位数、React 提交耗时、外部商业模型效果及 Cloud 组织权限不在这批实测数据中。

一次中间全量回归等待错误密钥提示超时。独立 QA 随后连续运行 5 次设置流程、交替提交正确与错误密钥共 24 次，最终再跑 12 组 Chrome 场景均通过。单次超时的原因未能复现。生产构建仍提示部分 chunk 超过 500 kB。

<details>
<summary>本轮修复的文件清单</summary>

**新增**

- `docs/reviews/2026-12-12-architecture`　`remediation.md`
- `server`　`create-operation.ts`、`storage-paths.ts`
- `server/ai`　`settings-policy.ts`
- `server/auth`　`admin-account.ts`
- `server/datasources`　`field-capabilities.ts`、`result-rows.ts`
- `server/datasources/adapters`　`connection.ts`
- `server/datasources/files`　`saxen.d.ts`、`snapshot-staging.ts`、`snapshot-worker.ts`、`workbook-errors.ts`
- `server/http`　`create-request.ts`、`request-signal.ts`
- `server/routes/datasources`　`rebind-sqlite.ts`
- `server/workspaces`　`catalog.ts`、`query-result.ts`、`stored-document.ts`
- `shared`　`workspace-response.ts`、`workspace-summary.ts`
- `src/app/community`　`community-shell.tsx`、`use-create-operation.ts`
- `src/app/community/datasources`　`database-connection-form.tsx`、`rebind-sqlite-path.tsx`、`use-file-import.ts`
- `src/lib`　`client-id.ts`
- `tests`　`community-recovery.browser.js`、`community-response.browser.js`、`run-browser.mjs`
- `tests/server`　`ai-boundaries.test.ts`、`datasource-runtime.test.ts`、`mock-storage.test.ts`、`repair-boundaries.test.ts`
- `tests/server/fixtures`　`snapshot-interruption.ts`

**修改**

- `.`　`README.md`、`package.json`、`pnpm-lock.yaml`
- `docs`　`workspace-generation-architecture.md`
- `docs/design`　`APP-IA.md`
- `docs/reviews/2026-12-12-architecture`　`README.md`
- `server`　`admin.ts`、`app.ts`、`application.ts`、`storage.ts`
- `server/ai`　`config-store.ts`、`contracts.ts`、`count-filter-evidence.ts`、`draft-validation.ts`、`failure.ts`、`generation-sources.ts`、`provider.ts`、`service.ts`、`settings-service.ts`、`workspace-filter-values.ts`、`workspace-model.ts`
- `server/ai/tools`　`describe-dataset.ts`、`list-workspace-capabilities.ts`、`submit-workspace-draft.ts`
- `server/auth`　`store.ts`
- `server/datasources`　`ai-metadata.ts`、`catalog.ts`、`contracts.ts`、`module.ts`、`query.ts`、`service.ts`
- `server/datasources/adapters`　`index.ts`、`mysql.ts`、`postgresql.ts`、`sqlite-worker.ts`、`sqlite.ts`
- `server/datasources/files`　`import-service.ts`、`parser.ts`、`relations.ts`、`snapshot-writer.ts`、`snapshot.ts`
- `server/routes`　`index.ts`
- `server/routes/ai`　`generate.ts`
- `server/routes/datasources`　`create-file-source.ts`、`create.ts`
- `server/routes/settings`　`test-ai-connection.ts`
- `server/routes/workspaces`　`create.ts`、`delete.ts`、`legacy-query.ts`、`list.ts`、`preview.ts`、`query.ts`
- `server/workspaces`　`filter-values.ts`、`runtime-validation.ts`、`runtime.ts`、`saved-queries.ts`、`service.ts`、`store.ts`
- `shared`　`ai-settings.ts`、`datasource-metadata.ts`、`datasource.ts`、`file-import.ts`、`workspace-schema.ts`
- `src`　`App.tsx`
- `src/app/community`　`community-app.tsx`、`queries.ts`
- `src/app/community/ai`　`use-ai-model-selection.ts`
- `src/app/community/ai/settings`　`ai-provider-draft.ts`、`ai-provider-settings.tsx`、`ai-settings-page.tsx`、`use-ai-provider-settings.ts`
- `src/app/community/datasources`　`file-import-dialog.tsx`、`source-metadata.tsx`、`source-page.tsx`、`source-relations.tsx`
- `src/app/community/layout`　`community-sidebar.tsx`、`community-topbar.tsx`
- `src/app/community/workspaces`　`ai-sidebar.tsx`、`create-workspace.tsx`、`use-workspace-draft.ts`、`workspace-catalog.tsx`、`workspaces-page.tsx`
- `src/app/community/workspaces/runtime`　`workspace-components.tsx`、`workspace-filter-state.ts`、`workspace-legacy-component.tsx`、`workspace-query-content.tsx`、`workspace-runtime-components.tsx`
- `src/app/pages`　`editor-page.tsx`
- `src/components/ui`　`sidebar.tsx`
- `src/services/api`　`ai-settings.ts`、`ai.ts`、`auth.ts`、`datasources.ts`、`file-datasources.ts`、`http.ts`、`workspaces.ts`
- `src/services/mock`　`assistant.ts`、`fixtures.ts`、`service.ts`
- `tests`　`ai-models.browser.js`、`ai-settings.browser.js`、`browser-fixture.ts`、`community.browser.js`、`datasource-metadata.browser.js`、`file-datasource.browser.js`、`tsconfig.json`、`workspace-card-edit.browser.js`、`workspace-count.browser.js`、`workspace-footer.browser.js`、`workspace-interactions.browser.js`、`workspace-sidebar.browser.js`
- `tests/server`　`ai-providers.test.ts`、`ai-settings.test.ts`、`api-routes.test.ts`、`contracts.test.ts`、`file-import.test.ts`、`file-relations.test.ts`、`file-source-isolation.test.ts`、`security.test.ts`、`workspace-count.test.ts`

与审查快照对照，本轮删除的已审源码文件为 0。

</details>

## 资源所有权复查

本轮沿着资源创建、复用、回调调用和释放路径复查了服务端、浏览器及共享代码。实现按资源的实际存活时间选择实例作用域，函数继续承担纯转换和单步回调。相关约定见[开发规范](../../../AGENTS.md#921-源码按职责归档)。

| 作用域 | 主要改动与入口 |
| --- | --- |
| 应用实例 | 连接池实现从 `adapters/index.ts` 迁至 [source-access.ts](../../../server/datasources/adapters/source-access.ts)。数据源契约、装配、查询和删除处理同步调整。登录服务按实例维护尝试次数，两个远程数据库驱动使用查询结果缓冲类。[数据源模块](../../../server/datasources/module.ts) · [查询与删除](../../../server/datasources/service.ts) · [登录服务](../../../server/auth/session.ts) · [结果缓冲](../../../server/datasources/result-rows.ts) |
| 应用存储 | 存储对象关闭自己的 SQLite 连接，密钥对象负责加密、解密及创建回执的指纹计算。服务启动、管理员命令、创建回执和相应测试入口均通过持有者调用。[存储](../../../server/storage.ts) · [密钥](../../../server/secrets.ts) · [创建回执](../../../server/create-operation.ts) |
| 文件导入和模型生成 | 每个导入服务的解析器维护两个 Worker 名额，每份暂存快照持有自己的 SQLite 租约，每次工作台生成单独累计工具调用次数与返回字节数。[文件解析](../../../server/datasources/files/file-import-parser.ts) · [暂存租约](../../../server/datasources/files/snapshot-staging.ts) · [AI 工具](../../../server/ai/workspace-tools.ts) |
| 浏览器、表单与数据源结构 | 浏览器会话管理代次和失效订阅，登录、退出或会话失效时取消旧的会话查询。演示数据存储维护自己的缓存，各创建表单保留各自的重试标识，字段索引随表结构更新。[会话生命周期](../../../src/services/api/session-lifecycle.ts) · [会话查询](../../../src/app/community/auth/session-query.ts) · [演示存储](../../../src/services/mock/store.ts) · [创建操作](../../../src/app/community/use-create-operation.ts) · [字段索引](../../../src/app/community/datasources/schema-field-index.ts) |

回归用例覆盖了结构读取途中删除数据源、重复释放、驱动关闭失败、暂存清理遇到 SQLite 写锁、文件解析失败后重新取得名额，以及登录和退出后旧请求返回。安全审查另外核对了历史密文读取、写入事务和 AI 工具预算的隔离。[连接池测试](../../../tests/server/source-access.test.ts) · [快照恢复测试](../../../tests/server/datasource-runtime.test.ts) · [文件解析测试](../../../tests/server/file-import.test.ts) · [会话测试](../../../tests/server/browser-session.test.ts)

独立 QA 使用 PostgreSQL 17.9 和 MySQL Community 8.4.5 验证了驱动管理器。每个引擎使用两个隔离数据库和只读账号，通过数据库端的会话编号核实复用、释放后重连和两个应用实例的隔离。所有实例关闭后，数据库端观测到的剩余池会话均为 0。临时环境已清理。

最终工作树通过 TypeScript 检查、前后端生产构建、100 项自动化测试和 12 组 Chrome 回归。Oxlint 有 144 条既有警告，架构检查通过。

## 返回函数与方法对象复查

对 `src/`、`server/`、`shared/` 和 `scripts/` 的运行时 JS、TS 和 JSX、TSX 文件做了两次同口径语法树扫描。检查显式 `return`、箭头函数的隐式返回、局部别名、`.bind()` 和带函数字段的对象字面量。再通过 TypeScript 返回值类型和调用方核对跨文件转发。下表按返回位置计数，一个对象有多个方法也只计一处。测试、声明文件及构建产物不参与计数。

| 项目 | 修改前 | 修改后 |
| --- | ---: | ---: |
| 扫描文件 | 347 | 350 |
| 直接返回函数或局部函数别名 | 34 | 20 |
| 返回带方法的对象字面量 | 33 | 9 |

| 原调用方式 | 本轮修改 |
| --- | --- |
| 创建回执先返回工厂函数，再返回一组读写方法 | 应用持有一份预编译语句，每次 `begin(kind, key, input)` 创建独立回执。写入仍须与创建资源处于同一事务。[创建回执](../../../server/create-operation.ts) · [HTTP 调用方](../../../server/http/create-request.ts) · [事务回归](../../../tests/server/repair-boundaries.test.ts) |
| 认证、工作台、数据源及快照的工厂通过局部变量向返回方法提供依赖 | 存储、服务和暂存对象分别持有自己使用的依赖。MySQL 直接使用驱动连接池，流式查询结束后回滚并归还租用的连接。[装配入口](../../../server/application.ts) · [文件导入](../../../server/datasources/files/import-service.ts) · [MySQL 适配器](../../../server/datasources/adapters/mysql.ts) |
| AI 工作台生成器返回执行函数，计数卡修改通过返回对象中的函数保留编辑上下文 | 生成入口改为 `WorkspaceGenerator.generate`。准备计数卡编辑返回数据，执行阶段显式接收准备结果。AI 工具共用静态定义，每次生成各自持有授权范围和调用预算。[生成服务](../../../server/ai/service.ts) · [计数卡编辑](../../../server/ai/workspace-count-edit.ts) · [工具上下文](../../../server/ai/workspace-tools.ts) |
| 浏览器接口先创建响应解码器，表格及详情先创建字段显示函数 | 13 个 API 响应契约以数据传入统一校验入口，字段渲染直接接收行和关联索引。10 个 mutation 的成功回调直接使用当前请求的 QueryClient。[HTTP 客户端](../../../src/services/api/http.ts) · [查询结果渲染](../../../src/app/community/workspaces/runtime/workspace-query-content.tsx) · [缓存更新](../../../src/hooks/use-workspaces.ts) |
| 多个表单各自实现未保存状态通知和退出提示，轮播和聊天分别遗漏监听清理 | 6 处未保存状态通知和 4 处离开提醒复用对应 Hook。轮播卸载同步移除两个事件监听，模拟聊天在定时器正常结束时移除取消监听。[状态通知](../../../src/app/community/use-report-dirty.ts) · [离开提醒](../../../src/hooks/use-warn-before-unload.ts) · [轮播](../../../src/components/ui/carousel.tsx) · [演示聊天](../../../src/components/create/mock-draft-chat-adapter.ts) |

### 保留位置与调用方

- 20 处直接返回函数中，18 处是 React Effect 清理，1 处是 React ref 卸载回调，1 处是会话取消订阅。调用方需要在依赖变化、卸载或退订时操作同一项资源。另有一处 Effect 直接转交已有的会话退订函数，七处返回已导入的图标组件引用。[Effect 清理](../../../src/hooks/use-warn-before-unload.ts) · [ref 清理](../../../src/components/assistant-ui/elements/reasoning.aui.tsx) · [会话订阅](../../../src/services/api/session-lifecycle.ts) · [退订转发](../../../src/app/community/community-app.tsx) · [图标选择](../../../src/components/assistant-ui/elements/file.tsx)
- 9 处对象中有 5 个 React Hook 返回当前状态及事件处理方法，分别服务于复制、文件导入、工作台草稿、AI 设置和媒体时长。[复制](../../../src/hooks/use-copy-to-clipboard.ts) · [文件导入](../../../src/app/community/datasources/use-file-import.ts) · [工作台草稿](../../../src/app/community/workspaces/use-workspace-draft.ts) · [AI 设置](../../../src/app/community/ai/settings/use-ai-provider-settings.ts) · [媒体时长](../../../src/components/assistant-ui/elements/media-player.tsx)
- 另外 4 处分别用于 Zustand 状态与动作初始化、计数卡视图与其属性校验器的配对、只读 SQLite 句柄的解密和关闭、AI SDK 需要的 `execute` 接口。[演示状态](../../../src/stores/demo-store.ts) · [计数卡视图](../../../src/app/community/workspaces/displays/count-display-view.tsx) · [只读存储](../../../server/storage.ts) · [AI 工具](../../../server/ai/workspace-tools.ts)

### 最终验证

TypeScript、架构检查和前后端生产构建通过。Oxlint 为 0 错误、144 条警告。`pnpm test` 的 102 项自动化测试和 Playwright 驱动的 12 组 Chrome 回归全部通过。AI 工具的 7 个本地评估样例通过配置检查，未调用线上模型。

独立审查 Agent 核对了实例方法的接收者、创建事务、AI 授权范围和取消路径，并复跑了上述 102 项中的 51 项。独立数据库 QA 使用真实 PostgreSQL 17.9 和 MySQL 8.4.13，从 HTTP 入口验证只读查询、多源绑定、匿名访问拒绝和删除引用保护。删除单源后，该源的物理连接从 1 降至 0，另一源仍可查询。重新建立两个连接池后，关闭应用使两端剩余会话均降至 0。

<details>
<summary>本轮涉及的实现、调用方与测试文件</summary>

新增了 `use-report-dirty.ts`、`use-warn-before-unload.ts` 和 `mock-draft-chat-adapter.ts`。开发约定已补入根目录的 `AGENTS.md` 第 9.2.1 节。

| 目录 | 文件 |
| --- | --- |
| `server/` | `admin.ts`、`application.ts`、`create-operation.ts` |
| `server/ai/` | `config-store.ts`、`draft-validation.ts`、`generation-sources.ts`、`provider.ts`、`service.ts`、`settings-service.ts`、`workspace-count-edit.ts`、`workspace-tools.ts` |
| `server/ai/tools/` | `count-edit.ts`、`describe-dataset.ts`、`list-datasets.ts`、`types.ts`、`validate-workspace-draft.ts` |
| `server/auth/` | `admin-account.ts`、`store.ts` |
| `server/datasources/` | `catalog.ts`、`contracts.ts`、`metadata-store.ts`、`module.ts`、`service.ts` |
| `server/datasources/adapters/` | `mysql.ts`、`source-access.ts` |
| `server/datasources/files/` | `import-service.ts`、`snapshot-staging.ts`、`snapshot.ts` |
| `server/http/` | `create-request.ts` |
| `server/routes/` | `index.ts` |
| `server/routes/ai/` | `generate.ts` |
| `server/workspaces/` | `catalog.ts`、`query-result.ts`、`runtime-validation.ts`、`runtime.ts`、`saved-queries.ts`、`service.ts`、`store.ts` |
| `src/app/community/` | `community-shell.tsx`、`use-report-dirty.ts` |
| `src/app/community/ai/settings/` | `use-ai-provider-settings.ts` |
| `src/app/community/datasources/` | `database-connection-form.tsx`、`source-page.tsx` |
| `src/app/community/workspaces/` | `ai-sidebar.tsx`、`create-workspace.tsx`、`workspaces-page.tsx` |
| `src/app/community/workspaces/runtime/` | `workspace-query-content.tsx` |
| `src/app/pages/` | `editor-page.tsx`、`workspace-page.tsx` |
| `src/components/create/` | `create-draft-screen.tsx`、`draft-chat.tsx`、`mock-draft-chat-adapter.ts` |
| `src/components/ui/` | `carousel.tsx` |
| `src/hooks/` | `use-warn-before-unload.ts`、`use-workspaces.ts` |
| `src/lib/` | `highlighter.tsx` |
| `src/services/api/` | `ai-settings.ts`、`ai.ts`、`auth.ts`、`datasources.ts`、`file-datasources.ts`、`http.ts`、`workspaces.ts` |
| `tests/` | `browser-fixture.ts`、`workspace-prompt-eval.ts` |
| `tests/server/` | `ai-boundaries.test.ts`、`datasource-runtime.test.ts`、`file-import.test.ts`、`file-relations.test.ts`、`repair-boundaries.test.ts`、`security.test.ts`、`source-access.test.ts`、`workspace-generation.test.ts`、`workspace-toolbox.test.ts` |
| `tests/server/fixtures/` | `snapshot-interruption.ts` |

</details>
