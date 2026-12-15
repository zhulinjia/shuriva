# Community 工作台六阶段重构验收

基于 `main` 的 `cffd9e3`。本次保持 React SPA、单实例服务端和既有 v1、v2 文档格式。验证在 Windows、Node.js 24.19.0、pnpm 12.14.0、本地 Chrome 和隔离的临时实例上进行。没有迁移用户实例。各阶段的专项用例有重叠，不能相加作为总测试数。

## 最终验收

最终执行 `pnpm check:app` 退出码为 0。另行执行 `pnpm eval:workspace-prompt --toolbox --check-fixtures` 退出码为 0。

| 检查 | 实测 |
| --- | --- |
| Oxlint 和架构依赖 | 0 个错误。43 条既有警告均位于未改动的文件。 |
| TypeScript | 前端、服务端及测试工程均通过。 |
| 服务端测试 | 134 / 134 通过，失败、取消、跳过、待办均为 0。 |
| 生产构建 | Vite、服务端编译和提示词复制通过。编译产物独立完成文件导入、保存和查询。 |
| Playwright | Chrome 14 / 14 组通过，失败、取消、跳过、待办均为 0。 |
| 安全和兼容性 | 临时 SQLite 与文件快照实际读写、服务端访问与多源隔离回归、独立安全和代码复审均已完成。 |
| AI 工具箱 | 7 个离线样例准备成功。真实模型生成效果未测。 |

## 分阶段结果

| 阶段 | 交付与判定条件 | 本地证据 |
| --- | --- | --- |
| 1　可复现基线 | 用锁文件补齐依赖，测试工程识别共享路径，修复 Windows 文件占用、跨盘路径、目录链接和子进程退出断言。保留硬链接与受管文件隔离断言。 | 初次运行 106 项中 5 项失败，修复后相关两文件 8 项通过。类型检查、生产构建与计数、交互两组 Chrome 场景通过。独立 QA 记录 4 个可重现问题，作为后续阶段回归。 |
| 2　查询与保存 | 原始预览、组件预览和新建保存复用固定条件校验。更新基于服务端版本比较绑定，并在事务中复核来源和快照。 | 非法整型条件原先两种预览返回 200、保存返回 400，现在均为 400 和 `workspace_invalid_filter_operand`。独立来源 B 离线时可保存 A 的改名和合法筛选，改 B 或重新绑定到 B 被拒绝且原版本不变。交互场景通过。 |
| 3　AI 定向编辑 | 支持工作台改名、组件改名、追加固定筛选。模型返回整份文档时也要符合本次目标。复杂修改先展示数据影响，用户应用后才发预览请求。 | 定向与工具相关测试通过。覆盖“筛选保持不变”、混合组件、同名歧义、模型额外改字段或分页、隐藏条件占位值恢复。Chrome 验证取消后保留输入，复用旧查询增加详情也须确认。 |
| 4　执行与资源 | SQL 方言与绑定规则分开。已认证的重叠读取按会话和版本隔离，受管文件保留逐次快照检查。SQLite 与文件源分别排队。 | 27 项专项通过。补测真实 Worker 成功、失败、取消与模拟超时，确认线程退出后才释放。浏览器验证替换文件后刷新结构，拒绝重复关联键且保留旧结果。 |
| 5　编辑器和运行时 | AI 会话、保存状态和组件查询各自管理。演示独立懒加载。两个文档版本共用组件读取入口。只有版本冲突才提供读取新版的操作。 | 25 项专项和 4 组 Chrome 场景通过，另有 3 组独立体验验收通过。第二页只改控件标签时，原行节点仍连接、未提交输入仍在、额外读取为 0。另测 8 种保存错误和真实并发更新。 |
| 6　持久化和持续检查 | 迁移原子提交，按来源查询引用索引。创建请求在同一事务内记录精简回执。为仓库增加本地与 CI 的统一检查入口。 | 迁移、安全和文件导入等 27 项通过。引用索引相关 12 项通过，覆盖旧数据回填、执行计划、并发锁、索引失败回滚和异常文档。编译后实际导入 CSV、生成工作台并读出计数 2。 |

## 可重复的专项验证

- [预览与多源回归](../../tests/server/workspace-refactor.test.ts) 覆盖旧版整型搜索、未投影的默认排序字段和已保存条件的兼容规则。预览基线只接收 ID 和版本。无基线、替换来源、追加相同旧条件、修改旧值或伪造基线不能获得历史兼容处理。并发更新触发版本冲突。
- [定向修改](../../tests/server/workspace-edits.test.ts) 和 [编辑恢复](../../tests/community-recovery.browser.js) 分别覆盖服务端允许的修改与浏览器确认时序。标题目标不唯一时提示指定组件。AI 指令识别仅覆盖明确的指令，复杂请求仍会经过整份文档校验。
- [共享读取](../../tests/server/shared-reads.test.ts) 使用同一应用、会话、工作台修订号和查询的 36 张计数卡同时发起读取，在本地 SQLite 中逐张核对计数为 2。完整工作台读取、结构读取、SQL 执行由基线各 36 次降到各 1 次。这里测量服务端重叠调用次数，HTTP 请求数、版本复核次数和页面耗时不在该指标内。不同会话、不同参数或上一轮完成后的请求单独执行。
- [队列](../../tests/server/sqlite-queue.test.ts) 与 [方言](../../tests/server/query-dialects.test.ts) 覆盖等待上限、取消、跨源独立、关闭、占位符及 SQL 编译。每个 SQLite 或受管文件源允许 4 个任务执行、40 个任务等待，等待最多 15 秒。7 秒执行计时器触发终止请求，原生调用退出可能更晚。
- [迁移与重放](../../tests/server/storage-migrations.test.ts)、[工作台引用](../../tests/server/workspace-references.test.ts) 和 [表单重试](../../tests/community-response.browser.js) 覆盖重复启动、错误回滚、过期、删除和响应丢失。确认资源已删除后，下一次显式提交才换新标识。网络错误和过期回执沿用原标识，过期时先核对列表。

## 交付前复查

独立 QA、AI、后端、数据库、前端、产品体验、安全和代码审查角色分别参与了专项验证。独立复查发现并修正了新增明细的确认遗漏、Worker 提前释放、原表单重复使用已删除资源的操作标识、混合组件改名误判、v1 默认排序覆盖和旧筛选的预览差异。修复后已复审相关调用路径。

在安装锁定依赖后，从项目根目录运行以下命令。

```sh
pnpm check:app
pnpm eval:workspace-prompt --toolbox --check-fixtures
```

`check:app` 顺序执行 Oxlint、模块边界检查、TypeScript、服务端测试、生产构建、编译产物验证和浏览器回归。工具箱命令只准备 7 个合成场景，不向真实模型发送请求。持续集成配置见 [Community checks](../../.github/workflows/check.yml)。

## 部署与限制

- 首次升级需要停服并成套备份实例数据目录，回退时同步恢复原程序、元数据库、密钥与快照。详见 [升级与回退](../../README.md#升级与回退)。存储版本提升到 3，工作台文档版本不变。
- 回执可重放期设为 7 天。旧记录从升级时计算。资源删除立即清除相关响应，到期后停止重放并在下次启动或记录新回执时清空响应。精简的防重复标记长期保留，数量随已登记创建操作增长。
- 本轮实际执行的数据库为临时 SQLite 和文件快照。PostgreSQL、MySQL 仅验证编译、参数及模拟驱动行为。外部模型质量、真实远程数据库、线上实例迁移、云端多租户权限和远程 CI 均未在此次本地验收中验证。
- 本轮未重排已有的共享 UI 和设计预览代码。Vite 提示 `draft-bindings-dialog` 懒加载块压缩前 718.09 kB，超过 500 kB 的提示线。

<details>
<summary>本轮文件清单（修改 60 个，新增 26 个，删除 0 个）</summary>

| 目录 | 修改 | 新增 |
| --- | --- | --- |
| `./` | [.oxlintrc.json](../../.oxlintrc.json) · [README.md](../../README.md) · [package.json](../../package.json) · [tsconfig.app.json](../../tsconfig.app.json) | — |
| `.github/workflows/` | — | [check.yml](../../.github/workflows/check.yml) |
| `docs/` | [README.md](../../docs/README.md) | — |
| `docs/acceptance/` | — | [2026-12-13-workspace-refactor.md](../../docs/acceptance/2026-12-13-workspace-refactor.md) |
| `docs/architecture/` | [workspace-generation-architecture.md](../../docs/architecture/workspace-generation-architecture.md) | — |
| `scripts/` | [check-architecture.mjs](../../scripts/check-architecture.mjs) | [check-server-build.mjs](../../scripts/check-server-build.mjs) |
| `server/` | [create-operation.ts](../../server/create-operation.ts) · [storage.ts](../../server/storage.ts) | [receipt-storage.ts](../../server/receipt-storage.ts) · [storage-migrations.ts](../../server/storage-migrations.ts) |
| `server/ai/` | [draft-validation.ts](../../server/ai/draft-validation.ts) · [provider.ts](../../server/ai/provider.ts) · [service.ts](../../server/ai/service.ts) · [workspace-model.ts](../../server/ai/workspace-model.ts) | [workspace-edit.ts](../../server/ai/workspace-edit.ts) |
| `server/ai/prompts/` | [workspace-prompt.md](../../server/ai/prompts/workspace-prompt.md) | — |
| `server/ai/schemas/` | [model-output.ts](../../server/ai/schemas/model-output.ts) · [workspace-tool-input.ts](../../server/ai/schemas/workspace-tool-input.ts) | — |
| `server/ai/tools/` | [list-workspace-capabilities.ts](../../server/ai/tools/list-workspace-capabilities.ts) · [submit-workspace-draft.ts](../../server/ai/tools/submit-workspace-draft.ts) | — |
| `server/datasources/` | [query.ts](../../server/datasources/query.ts) · [service.ts](../../server/datasources/service.ts) | — |
| `server/datasources/adapters/` | [source-access.ts](../../server/datasources/adapters/source-access.ts) · [sqlite-worker.ts](../../server/datasources/adapters/sqlite-worker.ts) · [sqlite.ts](../../server/datasources/adapters/sqlite.ts) | [sqlite-queue.ts](../../server/datasources/adapters/sqlite-queue.ts) |
| `server/datasources/dialects/` | — | [sql.ts](../../server/datasources/dialects/sql.ts) |
| `server/http/` | [request-access.ts](../../server/http/request-access.ts) | — |
| `server/routes/workspaces/` | [query.ts](../../server/routes/workspaces/query.ts) | — |
| `server/workspaces/` | [query-result.ts](../../server/workspaces/query-result.ts) · [runtime-validation.ts](../../server/workspaces/runtime-validation.ts) · [runtime.ts](../../server/workspaces/runtime.ts) · [saved-queries.ts](../../server/workspaces/saved-queries.ts) · [service.ts](../../server/workspaces/service.ts) · [store.ts](../../server/workspaces/store.ts) | [bindings.ts](../../server/workspaces/bindings.ts) · [references.ts](../../server/workspaces/references.ts) · [shared-reads.ts](../../server/workspaces/shared-reads.ts) |
| `server/workspaces/editing/` | — | [operations.ts](../../server/workspaces/editing/operations.ts) |
| `server/workspaces/editing/schemas/` | — | [operations.ts](../../server/workspaces/editing/schemas/operations.ts) |
| `shared/` | — | [control-binding.ts](../../shared/control-binding.ts) |
| `shared/schemas/` | [workspace-requests.ts](../../shared/schemas/workspace-requests.ts) · [workspace.ts](../../shared/schemas/workspace.ts) | — |
| `src/app/` | [router.tsx](../../src/app/router.tsx) | — |
| `src/app/community/` | [queries.ts](../../src/app/community/queries.ts) · [use-create-operation.ts](../../src/app/community/use-create-operation.ts) | — |
| `src/app/community/datasources/` | [database-connection-form.tsx](../../src/app/community/datasources/database-connection-form.tsx) · [source-metadata.tsx](../../src/app/community/datasources/source-metadata.tsx) · [use-file-import.ts](../../src/app/community/datasources/use-file-import.ts) | — |
| `src/app/community/workspaces/` | [ai-sidebar.tsx](../../src/app/community/workspaces/ai-sidebar.tsx) · [count-draft-changes.ts](../../src/app/community/workspaces/count-draft-changes.ts) · [use-workspace-draft.ts](../../src/app/community/workspaces/use-workspace-draft.ts) · [workspace-draft-changes.tsx](../../src/app/community/workspaces/workspace-draft-changes.tsx) · [workspaces-page.tsx](../../src/app/community/workspaces/workspaces-page.tsx) | [edit-review.tsx](../../src/app/community/workspaces/edit-review.tsx) · [review-workspace-edit.ts](../../src/app/community/workspaces/review-workspace-edit.ts) · [use-workspace-assistant.ts](../../src/app/community/workspaces/use-workspace-assistant.ts) |
| `src/app/community/workspaces/runtime/` | [workspace-components.tsx](../../src/app/community/workspaces/runtime/workspace-components.tsx) · [workspace-filter-state.ts](../../src/app/community/workspaces/runtime/workspace-filter-state.ts) · [workspace-legacy-component.tsx](../../src/app/community/workspaces/runtime/workspace-legacy-component.tsx) · [workspace-query-content.tsx](../../src/components/workspace-blocks/shared/query-content.tsx) · [workspace-runtime-components.tsx](../../src/app/community/workspaces/runtime/bound-table.tsx) | [use-workspace-component.ts](../../src/app/community/workspaces/runtime/use-workspace-component.ts) |
| `src/app/demo/` | — | [routes.tsx](../../src/app/demo/routes.tsx) |
| `src/services/api/` | [workspaces.ts](../../src/services/api/workspaces.ts) | — |
| `tests/` | [browser-fixture.ts](../../tests/browser-fixture.ts) · [community-recovery.browser.js](../../tests/community-recovery.browser.js) · [community-response.browser.js](../../tests/community-response.browser.js) · [community.browser.js](../../tests/community.browser.js) · [tsconfig.json](../../tests/tsconfig.json) | — |
| `tests/server/` | [datasource-runtime.test.ts](../../tests/server/datasource-runtime.test.ts) · [file-source-isolation.test.ts](../../tests/server/file-source-isolation.test.ts) · [fixture.ts](../../tests/server/fixture.ts) · [repair-boundaries.test.ts](../../tests/server/repair-boundaries.test.ts) · [workspace-interactions.test.ts](../../tests/server/workspace-interactions.test.ts) | [query-dialects.test.ts](../../tests/server/query-dialects.test.ts) · [shared-reads.test.ts](../../tests/server/shared-reads.test.ts) · [sqlite-queue.test.ts](../../tests/server/sqlite-queue.test.ts) · [storage-migrations.test.ts](../../tests/server/storage-migrations.test.ts) · [workspace-edits.test.ts](../../tests/server/workspace-edits.test.ts) · [workspace-refactor.test.ts](../../tests/server/workspace-refactor.test.ts) · [workspace-references.test.ts](../../tests/server/workspace-references.test.ts) |

</details>
