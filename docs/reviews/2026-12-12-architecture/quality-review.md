# 代码质量评审与修复

评审基线为 `ecb5792` 上的当前工作树，包含此前尚未提交的修改。A 负责提出发现，B 在修改前核实触发路径并在修改后复审，C 负责代码和回归用例。主审按本轮开始时的文件快照核对改动并运行集成验证。

## 覆盖范围

初审盘点了 217 个前端、107 个服务端、22 个共享模块和 4 个工程脚本，另检查了相关测试与类型声明。人工追踪覆盖登录与会话、工作台创建编辑与查询、数据源连接与文件、AI 调用、设计演示、组件安装和构建。基础 UI 库按实际调用路径抽查。

28 个 HTTP 端点由统一路由表注册。抽查的处理函数负责协议解析和调用用例，共享 Zod 声明与服务端私有声明按使用方分开。两个具体的职责问题值得区分：查询结束时只需要版本号，却通过存储接口再次读取整个工作台；演示草稿的存储与清理规则分散在编辑和设置页面。二者分别列在 A11 和 A09。[路由表](../../../server/routes/index.ts) · [架构检查](../../../scripts/check-architecture.mjs)

## A 的发现与 B 的核实

| 编号 | 实际触发与影响 | B 核实后的修复范围 |
| --- | --- | --- |
| A01 | 取消生成或退出结构读取时，外层请求已结束，底层结构读取仍可能占用数据库连接或 Worker。 | 把同一个取消信号从路由和生成服务传给数据源读取。 |
| A02 | 从新建或编辑页面确认离开，已经发出的模型请求继续运行。 | 两个页面共用请求生命周期，在卸载时取消请求。 |
| A03 | 设计演示中仅重命名工作台，同时挂载的无关查询也重新加载。 | 根据写操作影响的工作台、数据源或权限更新对应缓存。 |
| A04 | 演示编辑器等待模拟生成时，用户对配置的新改动被旧草稿覆盖；保存过程中也能产生即将丢失的修改。 | 将模拟回复应用于当前草稿，并保护保存期间的修改。 |
| A05 | 组件安装辅助脚本遇到不同目录的同名文件时，移动与导入重写可能选中不同文件，命令仍成功退出。 | 在修改文件前识别歧义，保留可唯一定位的文件和导入。 |
| A06 | 会话检查自身返回 401 时，界面回到登录页，业务缓存仍可能留到下次登录。 | 统一当前会话的失效清理，并检查上一代请求的迟到响应。 |
| A07 | 文本行主键在 4,001 至 65,536 字符之间时，列表允许打开详情，执行器却按普通筛选值的 4,000 字符上限拒绝。 | 把服务端验证的行主键与普通筛选值分开，按原有绑定和长度约束执行详情查询。 |
| A08 | 演示新草稿通过侧栏或浏览器后退离开时，页面关闭提醒无法拦截 SPA 内导航。 | 保护未保存的新草稿，核对取消离开、确认离开和成功保存。 |
| A09 | 演示编辑器中手动改回已保存值后，重新打开又恢复了上一次编辑内容。 | 编辑器恢复、丢弃和设置页重置沿用同一套暂存规则，撤销后清理旧条目。 |
| A10 | 在 Community 填写数据库连接时转去导入文件，导入成功自动打开文件结构，原连接表单随之卸载。 | 在会切换视图的入口保护连接草稿。 |
| A11 | 36 个指标分别查询时，同一工作台全文读取并解析了 72 次，其中 36 次只为检查版本。 | 查询开始时读取文档，结束时仅读取版本，继续检查并发修改或删除。 |

文件关系被主动移除后，依赖该关系的工作台会报告关系失效，已有用例覆盖。关联键类型不兼容时，SQLite 文件数据源会拒绝该关系。这两条初步疑点经核对后排除。[文件关联测试](../../../tests/server/file-relations.test.ts)

## 复审与实测

- **查询开销与并发。** A、B 分别用真实 SQLite 跟踪同一份 36 组件工作台。修复后共 36 次读全文、36 次只读版本号。查询执行期间更新或删除工作台，旧结果仍被拒绝。这一测量反映文档读取次数，未测量首屏耗时。[已保存组件查询](../../../server/workspaces/saved-queries.ts) · [存储接口](../../../server/workspaces/store.ts) · [回归用例](../../../tests/server/workspace-interactions.test.ts)
- **长主键与多源。** 修复前，SQLite 的详情接口接受 4,000 字符主键，4,001 和 65,536 字符均返回 400。修复后验证了上限内正确返回对应行、超长拒绝，以及普通筛选值仍受原长度限制。主审还用编译后的服务模块及只读账号连接 PostgreSQL 17.9 和 MySQL 8.4.13。两个引擎均通过结构读取取消、重新读取和已保存工作台详情验证，PostgreSQL 使用 65,536 字符文本主键。[查询编译](../../../server/datasources/query.ts) · [运行时绑定](../../../server/workspaces/runtime.ts)
- **取消和会话。** 在真实 Chrome 和 Fastify 服务上，先等本机 HTTP 模型替身收到请求，再分别从新建及编辑工作台页面确认离开。两次均由上游观测到连接关闭。会话用例覆盖当前会话重验返回 401、清理业务缓存、旧请求晚于新会话返回。这是 Community 单用户的缓存生命周期。[生成请求](../../../src/app/community/workspaces/use-workspace-generation.ts) · [会话回归](../../../tests/server/browser-session.test.ts)
- **安装脚本。** B 使用本地 HTTP 组件源，在隔离目录调用本项目安装的 shadcn CLI，成功安装顶层与嵌套的同名文件并保留各自导入。只剩一份无法归属的扁平文件时，脚本报错并保留原文件和导入。另核对了只读预演和已经正确归档的文件。运行环境是 macOS。[安装脚本](../../../scripts/install-registry.mjs) · [回归用例](../../../tests/server/registry-install.test.ts)
- **草稿与导航。** B 在 Chrome 中用浏览器写锁暂缓保存，确认离开编辑器后释放锁，重现了迟到的保存结果把用户带回旧工作台的问题。修复后，在 `/create` 和 `/editor` 两个入口，已确认的写入继续完成，用户停留在自己选择的页面。手动撤销全部修改后重新进入编辑器，也能读到保存版本。另用 CSV 文件导入验证了数据库连接表单已有输入得到保留。[草稿导航](../../../src/hooks/use-draft-navigation.ts) · [暂存规则](../../../src/services/mock/editor-draft-storage.ts) · [编辑器回归](../../../tests/mock-editor.browser.js) · [导入与生成回归](../../../tests/community-cancel.browser.js)

## 交付验收

B 已复审全部 11 项修复。设计演示中重命名工作台时，独立挂载的数据源列表重新请求次数从 1 次降到 0 次。

| 验证 | 最终结果 |
| --- | --- |
| Oxlint 与项目架构规则 | 通过，0 个错误。144 条既有警告与修改前按文件及规则核对一致。 |
| TypeScript 与生产构建 | 前端、服务端和测试类型检查通过，前后端均构建成功。Vite 提示 `draft-bindings-dialog` 分块压缩前为 718.09 kB，gzip 后为 212.07 kB。 |
| 自动化回归 | `pnpm test` 通过 106/106，`pnpm test:browser` 在真实 Chrome 通过 14/14。 |
| 验证边界 | 真实数据库覆盖 SQLite、PostgreSQL 和 MySQL。模型取消验证使用本机 HTTP 替身，安装工具在 macOS 验证。未测量页面渲染耗时。 |

<details>
<summary>本轮变更文件</summary>

| 目录 | 文件 |
| --- | --- |
| `docs/reviews/2026-12-12-architecture/` | [README.md](README.md)、`quality-review.md`（新增） |
| `scripts/` | [install-registry.mjs](../../../scripts/install-registry.mjs) |
| `server/ai/` | [generation-sources.ts](../../../server/ai/generation-sources.ts) |
| `server/datasources/` | [contracts.ts](../../../server/datasources/contracts.ts)、[query.ts](../../../server/datasources/query.ts)、[service.ts](../../../server/datasources/service.ts) |
| `server/routes/datasources/` | [schema.ts](../../../server/routes/datasources/schema.ts) |
| `server/routes/` | [index.ts](../../../server/routes/index.ts) |
| `server/workspaces/` | [filter-values.ts](../../../server/workspaces/filter-values.ts)、[runtime.ts](../../../server/workspaces/runtime.ts)、[saved-queries.ts](../../../server/workspaces/saved-queries.ts)、[service.ts](../../../server/workspaces/service.ts)、[store.ts](../../../server/workspaces/store.ts) |
| `shared/schemas/` | [workspace.ts](../../../shared/schemas/workspace.ts) |
| `src/app/community/auth/` | [session-query.ts](../../../src/app/community/auth/session-query.ts) |
| `src/app/community/datasources/` | [source-metadata.tsx](../../../src/app/community/datasources/source-metadata.tsx)、[source-page.tsx](../../../src/app/community/datasources/source-page.tsx) |
| `src/app/community/workspaces/` | [create-workspace.tsx](../../../src/app/community/workspaces/create-workspace.tsx)、[use-workspace-generation.ts](../../../src/app/community/workspaces/use-workspace-generation.ts)（新增）、[workspaces-page.tsx](../../../src/app/community/workspaces/workspaces-page.tsx) |
| `src/app/pages/` | [create-page.tsx](../../../src/app/pages/create-page.tsx)、[editor-page.tsx](../../../src/app/pages/editor-page.tsx)、[settings-page.tsx](../../../src/app/pages/settings-page.tsx) |
| `src/components/create/` | [create-draft-screen.tsx](../../../src/components/create/create-draft-screen.tsx) |
| `src/hooks/` | [use-draft-navigation.ts](../../../src/hooks/use-draft-navigation.ts)（新增）、[use-workspaces.ts](../../../src/hooks/use-workspaces.ts) |
| `src/services/api/` | [ai.ts](../../../src/services/api/ai.ts)、[datasources.ts](../../../src/services/api/datasources.ts)、[http.ts](../../../src/services/api/http.ts) |
| `src/services/mock/` | [editor-draft-storage.ts](../../../src/services/mock/editor-draft-storage.ts)（新增） |
| `tests/` | [community-cancel.browser.js](../../../tests/community-cancel.browser.js)（新增）、[mock-editor.browser.js](../../../tests/mock-editor.browser.js)（新增） |
| `tests/server/` | [browser-session.test.ts](../../../tests/server/browser-session.test.ts)、[registry-install.test.ts](../../../tests/server/registry-install.test.ts)（新增）、[workspace-generation.test.ts](../../../tests/server/workspace-generation.test.ts)、[workspace-interactions.test.ts](../../../tests/server/workspace-interactions.test.ts) |

</details>
