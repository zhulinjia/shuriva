# 独立架构审查后续验收

2026-12-13 · Community · `main` / `cffd9e3` 加本地未提交工作区。以[上次审查](../reviews/2026-12-13-architecture.md)后的工作区为基线，逐阶段执行并验收。范围包括该审查的三项运行风险和结构盘点中的前端长函数。外部环境的发布验证单列，不能用本机测试代替。

## 各阶段结果

各阶段均分别执行了 `pnpm lint`（Oxlint、架构检查）、`pnpm typecheck`、`pnpm build:app`（含 Vite 与服务端）、`pnpm check:build`。产物检查包含编译后的服务端导入 CSV、查询返回 2 条记录。阶段测试有交集，不把各阶段数字累加为总用例数。

| 阶段 | 要验证的行为 | 自动化证据 |
| --- | --- | --- |
| 1 文件快照 | 制作、关系校验和预览共用名额。成功、失败、超时和关闭都等待线程退出，实例互相独立。 | 3 项[并发测试](../../tests/server/snapshot-concurrency.test.ts)和 20 项文件导入、关系、文件隔离、连接及 SQLite 队列测试通过。Chrome `file-datasource` 通过。 |
| 2 旧版 GET | 正常返回原有数据格式。工作台读到一半被修改或删除，响应不能带旧行。 | [冲突回归](../../tests/server/shared-reads.test.ts)在旧代码拿到 200，改后拿到 409。共享读取、契约、工作台及安全测试 30/30，Chrome `community` 通过。 |
| 3 AI 来源范围 | 创建和修改共用同一个上限。满额仍能取消选择、搜索和换选，直接提交超限请求仍被服务端拒绝。 | 旧构建允许勾选第 11 项。修复后契约、AI 边界和生成测试 15/15，Chrome `generation-limit`、`community-response`、`workspace-card-edit` 通过。 |
| 4 前端职责 | 将交互状态、领域操作与页面展示分开，保留创建、修改、保存、放弃、筛选和隔离行为。 | 前端函数跨度复检 32 → 0。全量服务端测试及 Chrome 结果见下文，另有独立桌面体验验收。 |

### 1　限制每个实例的文件任务

在编译后的 [FileSnapshots](../../server/datasources/files/snapshot.ts) 上，以同一份临时 SQLite 快照中的两张各 1 万行的表交替发起 6 次关系预览、校验。统计 Worker 启动和退出事件，每 5 毫秒采样进程 RSS。旧版峰值 6 个线程，请求全部结束时还有 1 个未退出。新版峰值 2 个，2 个完成、4 个返回 `rate_limited`，请求结束时还在运行的线程为 0。单次样本的 RSS 峰值从约 202 MiB 变为 116 MiB。两次接受的任务数不同，不能据此推算长期节省比例。

在最终构建上按上述输入再连续运行 80 轮，每轮同时发出 6 项。约 39.5 秒内完成 160 项、拒绝 320 项。每轮都断言两项成功、四项按预期限流、匹配行数为 1 万、结束时活动线程归零。总共启动 160 个 Worker，峰值 2 个。

三个操作在预留暂存文件前共用两个名额。超过上限立即返回 HTTP 429，避免把已解析文件放入等待队列。任务以线程退出为释放条件。应用关闭时停止接单并等待现有任务，解析 Worker 和普通查询使用原有独立限制。超时测试用模拟计时器触发 30 秒阈值，等待真实 Worker 退出并检查暂存文件清理。

### 2　固定旧版 GET 的查询版本

[旧版查询](../../server/workspaces/saved-queries.ts)读取 v1 文档时记录修订号，异步读取成功后，再读取当前修订号。已改变或已删除时返回 `409 workspace_revision_conflict`，客户端应重开工作台。请求开始前就不存在仍按 404 处理。测试登录隔离实例，在 SQLite Worker 启动点触发写入，检查响应码、错误标记、无 `rows` 且不包含历史记录。版本化 POST 保持原契约。

### 3　统一 AI 来源上限

[共享协议](../../shared/schemas/generation.ts)集中声明上限 10。[浏览器用例](../../tests/generation-limit.browser.js)为同一个临时 SQLite 样本登记了 11 个独立来源 ID。直接向生成接口提交 11 项返回 400，模型请求计数为零。界面勾满 10 项时禁用未选项，取消第一项后可搜索加入第 11 项，核验最终请求包含第 2 至 11 项。

追加测试保存绑定 11 个来源的 v2 工作台，整台 AI 修改不可用。选中一张指标卡后可手动缩小范围，确认请求包含目标卡 ID 和选定的 10 项，原始文档中 11 项绑定仍在。测试拦截合法的浏览器生成请求来检查载荷，服务端另有定向修改范围测试。没有调用外部模型。

### 4　拆分前端长函数

- Community 将模型配置、连接测试、导入步骤、元数据、关系和工作台编辑的状态与视图拆开。演示区将目录、权限策略、草稿存储、模块绑定、导出和分页归入各自职责。工具审批、日历、图表和媒体组件也纳入扫描。
- 在 `src/` 下使用 Babel 的 `types.isFunction`，包括嵌套回调，统计结束行减开始行。前端函数总数从 2,101 变为 2,226，跨度超过 120 行的从 32 个减到 0 个。原最大入口 PermissionsPage 由 651 降至 115。最终 263 个前端模块、117 个服务端模块和 23 个共享模块共 3,035 个函数，全项目最大跨度 117 行。复用 [架构脚本](../../scripts/check-architecture.mjs)输出明细，供人工判断。长函数提示不单独导致构建失败。[临界值测试](../../tests/server/architecture.test.ts)覆盖 120 和 121 行的匿名回调。
- 拆分时复现了演示连接通过测试后取消 `payments` 无法保存的问题。旧构建在保存后始终找不到新来源。现在调整表范围保留连接测试结果，修改连接参数要求重新测试。[新增回归](../../tests/demo-management.browser.js)检查只保留 `orders`、不保存密码，并切换团队演示、保存模拟权限策略及刷新核对。调试中将定位器从隐藏输入改到可见复选框，并区分保存提示与屏幕阅读器状态。
- 独立体验角色在 Chrome 158、1376 × 820、隔离的 Mock 演示中，从目录创建“周末订单回访”，用三个来源保存。将近 30 天改为近 7 天，保存后从 v1 的 48 笔变为 v2 的 34 笔。隐藏趋势后放弃，重新打开、刷新、搜索、查看详情正常。临时绑定离线订单源时，客户和趋势仍可用，放弃后订单恢复。新增演示源只保留订单表，刷新后仍在，改主机需要重新测试。

## 整体验收边界

- `pnpm lint` 检查 403 个源码模块，依赖边界与静态运行时循环检查通过。TypeScript、Vite 生产构建、服务端编译、`pnpm check:build` 通过。最大压缩 JS 分块 466,267 字节。
- 服务端使用 `node --import tsx --test --test-concurrency=4 tests/server/*.test.ts` 限制本机测试进程数。阶段验收两次全量执行均为 142/142 通过。补上并发预览回归后全量 143/143 通过，包含 120/121 行临界值断言。覆盖身份校验、来源检查、凭证保护、跨会话隔离、文件失败恢复、真实临时 SQLite、多源及 AI 上下文边界。远程驱动的模拟测试不等于真实远程数据库验证。
- `pnpm test:browser` 使用 Playwright Core 和本机无头 Chrome，16/16 通过。扩充了 11 来源已保存工作台场景的 `generation-limit` 单独复跑通过。复审修复后再次执行整套 16/16 通过。最后追加了权限保存期间切走再切回的断言，旧构建能提前预览，修正预览按钮和回调后重新执行构建及产物检查，单独复跑 `demo-management` 1/1 通过。Community 使用回环服务和临时数据，模型为隔离测试替身。演示路由使用 Mock。
- `pnpm check:load` 在两个各十万行的临时 SQLite 来源上通过 36 张共享计数卡、四轮 12 个分页请求、40 个排队取消、过载拒绝、另一源可用及恢复。此处的查询队列与快照制作名额相互独立。短时样本不能证明持续负载稳定性。
- `pnpm check:recovery` 验证 v0 至 v3、旧会话和旧密码失效、v1/v2 读取、快照、密钥与回退。两次 `pnpm eval:workspace-prompt --check-fixtures`（第二次加 `--toolbox`）分别校验 5 个和 7 个离线样例。
- 按用户决定，真实模型因无可用配置标记为**待验收**。远程数据库 TLS、长期负载、托管 CI 和目标部署环境未在本次验证。未改部署配置、未连接用户数据库、未推送。备用 UI 不保证所有交互均已通过浏览器实测。

## 分工与复审

按项目分工，后端工程角色编写快照并发回归，前端工程角色分别处理 Community、演示目录和通用组件。主控完成服务端、共享契约、数据源选择器、演示创建与编辑、订单工作区、集成和验收。独立产品体验角色按上文路径实操。争议点以代码和运行结果复核。

### 独立复审与修复

完成分阶段验收后，独立代码审查和安全工程两个角色从新上下文只读检查工作区，按实际入口追踪调用链。首轮意见要求补改。以下为复审提出、主控验证并修复的项目。

| 原问题 | 修复和复验 |
| --- | --- |
| 关系预览结束时可能返回已被替换或已注销来源的旧统计及重复键样例。 | [数据源服务](../../server/datasources/service.ts)复核登记状态、快照版本和元数据修订号。在临时 SQLite Worker 退出、HTTP 回包前改动数据及版本，另一次移除登记。旧实现返回 200，新实现返回 `409 file_source_changed`，无统计或样例。下一次预览拿到新数据。 |
| 已选择但后来被别的设备删除的 AI 来源不再可见，仍占据上限名额。 | 每次重开[选择器](../../src/app/community/datasources/source-picker.tsx)时重新读取目录，读取失败保留原选项，可重试。按完整目录识别失效项，允许显式移除。测试在选择 10 项后通过真实本地 API 删除一项，重开、移除失效项并补选，核验请求已不含旧 ID。 |
| 调整演示表范围后，只有 `payments` 的来源也可能被当作有效订单库。移除当前来源时，草稿还会自动换库。 | [模板匹配与来源变更](../../src/lib/workspace-draft.ts)使用模块与表的兼容规则。创建、编辑、工作台三个入口保留兼容的已有绑定，移除来源后需要手动选择。演示回归覆盖只有支付表、混选可用订单表、取消绑定和保存时要求补选。 |
| 解绑后刷新，JSON 省略缺失字段，编辑器缺少手动绑定入口。 | [绑定面板](../../src/app/demo/editor/editor-data-panel.tsx)按模板必需模块生成控件，保留隐藏但已绑定的趋势项。[编辑器测试](../../tests/mock-editor.browser.js)移除订单来源，刷新、重选来源后，首先显示待选择，再手动绑定成功。 |
| 演示权限保存期间，旧回调可能覆盖后续修改或其他角色的策略草稿。 | [策略草稿](../../src/app/demo/permissions/use-policy-draft.ts)只在当前草稿仍是已提交对象时应用返回值。写入期间阻止预览。独立 QA 使用浏览器写锁复现旧版，验证切换角色、另一角色再编辑、同角色继续编辑、撤回后保存、存储异常恢复 5/5。另在自动化中覆盖提交期间切走再切回。只涉及 Mock。 |

**复审结论**　原两名独立审查者已完成增量复核，确认上述问题已处理，未发现本轮交付阻断项。独立代码审查与安全审查均为静态核查，集成测试由主控执行。最终检查涵盖 63 个变动文件的冲突标记、改动文档中的本地文件链接和 Git 差异空白检查。

## 文件清单

相对本次开始时的工作区，修改 46 个文件，新增 17 个，删除 0 个。清单按内容哈希对比，包含本记录和最初就存在于工作区、此次继续修改的未跟踪文件，不把一至九阶段的其他未提交变更计入。

<details>
<summary>按目录查看文件</summary>

| 目录 | 修改 | 新增 |
| --- | --- | --- |
| `./` | [README.md](../../README.md) | — |
| `docs/` | [README.md](../../docs/README.md) | — |
| `docs/acceptance/` | — | [2026-12-13-architecture-followup.md](../../docs/acceptance/2026-12-13-architecture-followup.md) |
| `docs/reviews/` | [2026-12-13-architecture.md](../../docs/reviews/2026-12-13-architecture.md) | — |
| `scripts/` | [check-architecture.mjs](../../scripts/check-architecture.mjs) | — |
| `server/datasources/` | [service.ts](../../server/datasources/service.ts) | — |
| `server/datasources/files/` | [snapshot.ts](../../server/datasources/files/snapshot.ts) | — |
| `server/workspaces/` | [saved-queries.ts](../../server/workspaces/saved-queries.ts) | — |
| `shared/schemas/` | [generation.ts](../../shared/schemas/generation.ts) | — |
| `src/app/community/ai/settings/` | [ai-provider-settings.tsx](../../src/app/community/ai/settings/ai-provider-settings.tsx) · [use-ai-provider-settings.ts](../../src/app/community/ai/settings/use-ai-provider-settings.ts) | — |
| `src/app/community/datasources/` | [database-connection-form.tsx](../../src/app/community/datasources/database-connection-form.tsx) · [file-import-dialog.tsx](../../src/app/community/datasources/file-import-dialog.tsx) · [source-metadata.tsx](../../src/app/community/datasources/source-metadata.tsx) · [source-picker.tsx](../../src/app/community/datasources/source-picker.tsx) · [source-relations.tsx](../../src/app/community/datasources/source-relations.tsx) · [use-file-import.ts](../../src/app/community/datasources/use-file-import.ts) | — |
| `src/app/community/workspaces/` | [create-workspace.tsx](../../src/app/community/workspaces/create-workspace.tsx) · [use-workspace-assistant.ts](../../src/app/community/workspaces/use-workspace-assistant.ts) · [workspaces-page.tsx](../../src/app/community/workspaces/workspaces-page.tsx) | — |
| `src/app/demo/create/` | — | [use-creation-draft.ts](../../src/app/demo/create/use-creation-draft.ts) · [use-creation-sources.ts](../../src/app/demo/create/use-creation-sources.ts) |
| `src/app/demo/datasources/` | — | [datasource-directory.tsx](../../src/app/demo/datasources/datasource-directory.tsx) |
| `src/app/demo/editor/` | [editor-data-panel.tsx](../../src/app/demo/editor/editor-data-panel.tsx) | [use-editor-draft.ts](../../src/app/demo/editor/use-editor-draft.ts) |
| `src/app/demo/permissions/` | — | [field-rules.tsx](../../src/app/demo/permissions/field-rules.tsx) · [policy-editor.tsx](../../src/app/demo/permissions/policy-editor.tsx) · [source-rules.tsx](../../src/app/demo/permissions/source-rules.tsx) · [use-policy-draft.ts](../../src/app/demo/permissions/use-policy-draft.ts) |
| `src/app/demo/settings/` | — | [datasource-failure-demo.tsx](../../src/app/demo/settings/datasource-failure-demo.tsx) |
| `src/app/demo/workspaces/` | — | [workspace-directory.tsx](../../src/app/demo/workspaces/workspace-directory.tsx) |
| `src/app/layout/` | [app-sidebar.tsx](../../src/app/layout/app-sidebar.tsx) | — |
| `src/app/pages/` | [create-page.tsx](../../src/app/pages/create-page.tsx) · [datasources-page.tsx](../../src/app/pages/datasources-page.tsx) · [editor-page.tsx](../../src/app/pages/editor-page.tsx) · [permissions-page.tsx](../../src/app/pages/permissions-page.tsx) · [settings-page.tsx](../../src/app/pages/settings-page.tsx) · [workspace-page.tsx](../../src/app/pages/workspace-page.tsx) · [workspaces-page.tsx](../../src/app/pages/workspaces-page.tsx) | — |
| `src/components/assistant-ui/elements/` | [media-player.tsx](../../src/components/assistant-ui/elements/media-player.tsx) · [tool-fallback.aui.tsx](../../src/components/assistant-ui/elements/tool-fallback.aui.tsx) | [tool-fallback-approval.tsx](../../src/components/assistant-ui/elements/tool-fallback-approval.tsx) · [use-tool-approval.ts](../../src/components/assistant-ui/elements/use-tool-approval.ts) |
| `src/components/create/` | [create-entry.tsx](../../src/components/create/create-entry.tsx) · [draft-bindings-dialog.tsx](../../src/components/create/draft-bindings-dialog.tsx) · [generation-progress.tsx](../../src/components/create/generation-progress.tsx) | — |
| `src/components/datasources/` | [datasource-detail-dialog.tsx](../../src/components/datasources/datasource-detail-dialog.tsx) · [datasource-form-dialog.tsx](../../src/components/datasources/datasource-form-dialog.tsx) · [source-picker-dialog.tsx](../../src/components/datasources/source-picker-dialog.tsx) | [use-datasource-form.ts](../../src/components/datasources/use-datasource-form.ts) |
| `src/components/ui/` | [calendar.tsx](../../src/components/ui/calendar.tsx) · [chart.tsx](../../src/components/ui/chart.tsx) | — |
| `src/components/workspace/` | [usage-trend.tsx](../../src/components/workspace/usage-trend.tsx) | — |
| `src/components/workspace/modules/orders/` | [order-detail-drawer.tsx](../../src/components/workspace/modules/orders/order-detail-drawer.tsx) · [orders-section.tsx](../../src/components/workspace/modules/orders/orders-section.tsx) | — |
| `src/lib/` | [workspace-draft.ts](../../src/lib/workspace-draft.ts) | — |
| `tests/` | [mock-editor.browser.js](../../tests/mock-editor.browser.js) | [demo-management.browser.js](../../tests/demo-management.browser.js) · [generation-limit.browser.js](../../tests/generation-limit.browser.js) |
| `tests/server/` | [architecture.test.ts](../../tests/server/architecture.test.ts) · [contracts.test.ts](../../tests/server/contracts.test.ts) · [shared-reads.test.ts](../../tests/server/shared-reads.test.ts) | [snapshot-concurrency.test.ts](../../tests/server/snapshot-concurrency.test.ts) |

</details>
