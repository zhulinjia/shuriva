# Shuriva

当前处于分阶段开发和验收阶段。第一阶段包含登录、受控工作台描述、SQLite 只读查询和 AI 工作台生成的初步链路；PostgreSQL / MySQL 尚未完成真实数据库验收，Community 支持把 CSV 和 Excel 文件导入为只读数据源。数据库写入和云端能力尚未实现。原有设计演示仍可从 `/workspaces` 访问，与真实服务分离。

本机隔离验收方法、具体操作和已知限制见 [第一阶段验收说明](docs/acceptance/phase-1-acceptance.md)和 [AI 配置与连接测试](docs/acceptance/phase-2-ai-connection-acceptance.md)。当前推进数据源结构理解，操作方法与边界见 [数据源结构验收说明](docs/acceptance/phase-2-datasource-metadata-acceptance.md)。自动化测试使用真实 SQLite 和模拟 AI，不能代表真实模型已经验证；手工操作会使用所选择的模型配置。

项目文档按用途归档，入口见[文档目录](docs/README.md)。

## 本地试用

首次拿到代码时运行 `pnpm install --frozen-lockfile`。依赖安装完成后，在项目根目录运行：

```bash
pnpm demo
```

打开 <http://127.0.0.1:4318>，用账号 `admin`、密码 `shuriva` 登录。试用环境预置 SQLite 示例库和模拟 AI，数据保存在独立的临时目录。

## 正式自部署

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

应用数据和独立加密密钥默认保存在 `.shuriva`。可通过 `SHURIVA_DATA_DIR` 指定其他目录，应一同备份并限制访问。服务默认只监听本机，当前阶段不应直接暴露到公网。

开发时可分别用 `pnpm dev` 和 `pnpm server:dev` 启动前端和后端热更新。

## 使用 CSV 和 Excel 创建工作台

1. 在「数据源」中选择「导入本地文件」，选择一个或多个 UTF-8 CSV 或 `.xlsx`。文件会上传到自己的 Community 实例。每次最多 8 个文件，共 8 MiB。
2. 预览表头和样例，勾选需要的表并命名。CSV 的首行和 Excel 所选工作表的首行都应是唯一、非空的文本列名。每个选中的规则工作表导入为一张表。
3. 例如，在「订单」表的「表关系」中将「客户编号」对应到「客户」表的「编码」。点击「预览匹配」检查匹配情况，确认后点击「保存说明与范围」。目标编码须唯一且非空。带前导零的编号请在 Excel 中存为文本。
4. 创建工作台，选择该文件数据源，输入「列出各笔订单的金额和客户名称」。来自关联表的字段可以显示、筛选和排序。没有匹配客户的订单会保留，关联列显示「未匹配」。
5. 更新数据时打开该数据源，点击「添加或替换文件」，明确选择要替换的表。添加会创建新表。替换按批次提交，字段、类型或关系检查失败时仍可使用旧表。不同月份的记录首版需在导入前合成一张表。

每个文件数据源在应用数据目录的 `file-sources/` 下有独立的 SQLite 快照，可随应用数据一起备份。导入后的表可以从访问同一实例的其他设备使用，本机文件后续修改需重新导入。

## 代码目录与请求流程

Community 页面位于 `src/app/community/`，按数据源、工作台、AI 设置和应用布局分组。真实请求从 `src/services/api/` 的对应业务客户端发出，`src/services/mock/` 提供设计演示数据。

例如，工作台运行查询的调用链是 [前端工作台客户端](src/services/api/workspaces.ts) → [服务端路由表](server/routes/index.ts) → [查询请求处理函数](server/routes/workspaces/query.ts) → [已保存工作台查询](server/workspaces/saved-queries.ts)。版本检查、数据源选择和执行后复核在服务端完成。

- [共享协议](shared/schemas/) 是浏览器和服务端共同依赖的边界，包含工作台文档、会话、数据源、导入及生成请求的类型和校验规则。
- [应用装配入口](server/application.ts) 为每个实例创建认证、数据源、工作台、AI 设置和生成服务，并注入依赖。
- `server/app.ts` 装配 Fastify、全局错误处理和静态资源。[服务端路由表](server/routes/index.ts) 按业务列出所有 HTTP 方法、路径和处理函数，统一挂载 `/api`、请求访问校验和文件上传大小限制。
- `server/routes/<业务>/` 按认证、数据源、工作台、AI 生成和设置组织。每个文件导出一个请求处理函数，负责校验输入、调用服务并构造响应。`server/http/` 提供通用请求校验与错误响应。
- `server/auth/` 负责单用户登录和会话。管理员命令与登录服务共用账号存储。请求来源和 Cookie 校验位于 `server/http/request-access.ts`。
- `server/datasources/` 负责查询编译和数据源服务。`adapters/` 收纳数据库驱动和 SQLite 查询 Worker，`files/` 收纳文件解析 Worker、导入服务、快照写入及关系校验。
- `server/workspaces/` 负责工作台持久化、版本冲突及数据源引用检查。工作台保存时在 SQLite 写锁内复核数据源绑定。反向操作通过工作台存储提供的引用查询检查删除限制和已保存的文件字段别名。
- `server/ai/` 使用 AI SDK 对应的 DeepSeek、OpenAI、Anthropic 原生 Provider，并保留自定义 OpenAI 兼容 Provider。工作台生成通过 OpenAI 和 Claude 的结构化输出、DeepSeek 和自定义兼容接口的草稿提交工具接收。自定义模型需支持 Chat Completions 的指定工具调用。服务端继续独立校验工作台 Schema 和数据源字段，并限制响应大小与请求时间。
- 应用数据库和加密密钥的读取在 `server/storage.ts`、`server/secrets.ts` 中集中处理；数据库凭证和模型密钥不返回浏览器或写入普通请求日志。

每个应用实例拥有独立的 MySQL 和 PostgreSQL 连接池，按数据源 ID 复用。删除数据源会等待相应池释放。如果目录删除已经提交、驱动却未能正常关闭，`DELETE /api/datasources/:id` 返回 HTTP 503 和 `datasource_pool_close_failed`，重新获取目录即可确认删除结果。关闭应用会等待该实例的连接池释放。[连接池管理](server/datasources/adapters/source-access.ts)

`pnpm lint` 同时检查前后端依赖、共享协议、路由和数据源的模块边界。浏览器的共享缓存键在 `src/app/community/queries.ts` 定义，工作台草稿的保存、冲突刷新和放弃由 `use-workspace-draft.ts` 处理。

AI 修改工作台时，用户输入、所选数据源结构和工作台配置会发送给所配置的模型服务；已有查询的筛选值会先以临时标记替换，并仅在同一查询、数据源、表和字段下由服务端校验和恢复。数据源结构默认包含读取到的全部表和字段，可在数据源结构页面选择限制范围；服务端按此范围筛选表、字段、业务说明和关系，并拒绝引用范围外字段的当前或生成的查询。用户自行输入到需求或配置中的信息仍会发送。当前不发送数据库记录样本，也不能把这一步等同于完整的字段或行级权限。

数据源结构页面展示只读获取的表、字段、数据库注释和已声明关系，并可在 Shuriva 中加密保存业务说明与用户确认的关系，不修改原数据库。说明优先于数据库注释供 AI 理解。`GET /api/datasources/:id/schema` 返回结构、读取警告和当前配置，`PUT /api/datasources/:id/metadata` 按版本保存配置；多源配置相互隔离。外部数据库的关系供 AI 理解结构。文件数据源支持沿一条已确认的多对一关系查询关联字段。已失效的关系在查询时返回 HTTP 400 和 `file_relation_unavailable`。在当前页面保存文件关系或替换快照后，对应数据源的工作台结果缓存会重置。表或字段读取超出上限时会提示并阻止 AI 生成，避免把不完整的结构当作完整结构。

工作台系统提示词位于 `server/ai/prompts/workspace-prompt.md`，用中文维护业务规则、工具编排与生成流程。工具参数和模型输出协议在 `server/ai/schemas/` 中声明，生成的工作台草稿须通过共享文档校验。独立连接测试提示词位于 `server/ai/prompts/connection-test-prompt.md`。服务启动时加载这些文件，修改后需重启服务。编译运行时还需重新执行 `pnpm server:build` 复制更新后的提示词。

AI 设置采用提供商列表和配置详情，预置 DeepSeek、OpenAI、Claude，并保留自定义 OpenAI 兼容服务。每家连接保存一份地址和密钥，下挂多个模型，每个模型包含显示名称、实际 API ID 和启用状态，并选择一个已启用的默认模型。DeepSeek 只预置 `deepseek-flash`，OpenAI 预置两个模型，Claude 预置三个模型；也可手动添加账号或代理提供的其他模型 ID。

编辑或保存另一家不会切换默认提供商；首次保存时自动启用，之后通过「设为当前使用」明确切换。创建页面和 AI 修改面板可临时选择任意已配置且已启用的模型，该选择不改变全局默认项，也不写入工作台业务 Schema。

`GET /api/settings/ai/providers` 返回不含密钥的全部配置与 `activeProvider`；`PUT /api/settings/ai/providers` 保存 `{ provider, revision, baseUrl, apiKey?, models: [{ id, label, enabled }], defaultModel }`；`POST /api/settings/ai/active` 接受 `{ provider }` 切换默认提供商。服务端拒绝重复模型 ID、空列表，以及未启用或不存在的默认模型。

原有 `GET /api/settings/ai` 继续返回默认提供商与模型，`PUT /api/settings/ai` 兼容保存单个模型并设为该提供商默认，保留其他模型；`POST /api/settings/ai/test` 按表单中的 `model` 单独测试，不保存或读取业务数据。同一提供商和服务地址可省略密钥以复用该项已保存值，更换地址需要重新填写，禁止跨提供商借用密钥。

`POST /api/ai/generate` 可额外携带 `aiModel: { provider, modelId }`，服务端从保存的连接中解析密钥，并检查模型已配置且已启用；省略时使用全局默认项。浏览器不能通过该对象注入服务地址、密钥或 SDK 参数，失效选择明确报错，不会静默切换模型。

配置整体加密保存，内部版本为 3，写入使用 SQLite 事务合并，避免其他提供商的配置丢失。旧单配置和版本 2 的多提供商配置仍可读取，未包含 `provider` 时按 `custom` 处理；原模型和密钥保留，新增预置模型默认停用。首次保存或切换时升级结构，无需人工迁移。模型错误返回经过清理的中文说明和稳定的 `code`，不会返回服务商原始错误或密钥。

登录限速目前保存在单个服务进程的内存中，进程重启后会重置，也不会在多个进程之间共享；上线前需要根据实际部署方案补齐保护。本地验收使用的简单账号密码不适用于生产环境。

工作台目录可用 `GET /api/workspaces?view=summary` 读取摘要，详情按 ID 单独读取。恢复时含有不支持版本的工作台仍会在目录中单独标记。删除工作台须提交 JSON `{ revision }`，陈旧版本返回 409。已保存工作台在服务端按版本和组件运行；v1 表格也接受已投影字段上的运行时搜索。需要判断尾页的表格请求发送 `x-shuriva-page-info: 1`，读取响应的 `hasMore`。

创建工作台、数据库连接和文件数据源时，客户端为同一次操作生成 UUID，使用 `Idempotency-Key` 请求头在重试时复用。服务端将创建结果和操作回执放在同一个目录事务中。使用同一标识提交不同内容返回 409。AI 提供商配置使用各自的 revision 校验保存，旧资料从 0 开始。冲突时服务端返回 `ai_provider_revision_conflict`。兼容的单模型接口 `GET /api/settings/ai` 同样返回当前配置版本。通过任一写入接口修改已有提供商，都须携带读取时的 revision；首次创建可省略。

SQLite 外部连接保存登记时的绝对路径。升级后，历史相对路径连接须由管理员在该来源的结构页将其重新绑定到原库的绝对路径，接口为 `PUT /api/datasources/:id/sqlite-path`（JSON 含 `path`）。备份恢复时需保留同一实例的元数据库和主密钥，服务在允许写操作前验证两者配对。

浏览器回归使用随项目安装的 Playwright Core。先运行 `pnpm build:app`，再执行 `pnpm test:browser`；每组场景都会启动专用临时目录和本地服务。默认使用系统 Chrome，也可通过 `SHURIVA_BROWSER_EXECUTABLE` 指定浏览器可执行文件。只跑单组可以使用 `pnpm test:browser workspace-count`。

后端检查可运行 `pnpm typecheck`、`pnpm test` 和 `pnpm server:build`。常规测试使用真实临时 SQLite 和本地模拟模型服务。共享计数查询已在隔离的 PostgreSQL 18.7 和 MySQL 8.4.8 实例验收。各数据库适配器的完整能力和真实模型生成效果分别验收。

## AI 工作台验收

v2 工作台支持文本搜索、等值和范围筛选、排序分页及同表行详情。预览和已保存文档共用查询校验。官方 OpenAI 预置模型可按需调用数据发现、结构读取、能力查询和草稿预检。保存后的日常查询无需调用模型。

统计卡可以与同一查询的表格共用日期、状态等筛选，计数覆盖所有匹配记录。阈值告警卡在计数超过指定值时提示“需要处理”。自部署开发者可参考[计数展示接入说明](docs/architecture/workspace-generation-architecture.md#community-计数卡展示扩展的接入方法)注册自己的展示。

本地 Demo 中选择“验收测试库”，输入“生成订单统计，按状态和下单日期筛选，超过 10 笔告警”。默认 open 状态有 10 笔，清空共享筛选后有 12 笔。真实模型的独立验证可运行 `pnpm eval:workspace-prompt --toolbox --case count-and-table-filters --config-dir <验收配置目录>`，评测使用临时 SQLite 和虚构订单。

要体验单卡编辑，可在本地 Demo 的同一数据源输入“生成门店订单看板，默认门店江北，超过 10 笔告警”。在“订单量告警”上点“修改”，输入“只统计待付款订单，超过 20 笔才提醒”。预览中，江北的订单总数为 26，告警卡为 21。切到江南后，总数仍为 26，告警卡为 20，提示解除。点击“保存工作台”可保留卡片设置。本地示例由模拟模型和真实 SQLite 驱动。

```bash
pnpm eval:workspace-prompt --toolbox --check-fixtures
pnpm eval:workspace-prompt --toolbox --config-dir /path/to/shuriva-data
```

第一条命令检查临时数据和用例准备。第二条实际请求 OpenAI，并验证生成后的筛选、详情和多源查询。v1 提示词对照评测仍使用原命令。接口、范围和浏览器回归见 [工作台生成架构](docs/architecture/workspace-generation-architecture.md)。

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
