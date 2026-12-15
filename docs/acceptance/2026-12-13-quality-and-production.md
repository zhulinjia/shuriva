# 第七至第九阶段验收

基于 `main` 的 `cffd9e3` 及[前六阶段的工作区](2026-12-13-workspace-refactor.md)。本地环境为 Windows、Node.js 24.19.0、pnpm 12.14.0、Chrome。每一阶段先运行专项验证，再进入下一阶段。专项与全量测试有重合，数量不能累加。独立审查另见[全项目架构审查](../reviews/2026-12-13-architecture.md)。

## 第七阶段　代码质量和模块职责

- **通过**。Oxlint 的 43 条既有警告降到 0。将警告纳入失败条件，未关闭检查规则。架构检查覆盖当时的 389 个源码模块，新增测试会构造合法的类型引用、懒加载和非法的静态循环、Community 对 Demo 的依赖。
- 编辑器将对话、绑定、预览与工具栏分开，`EditorScreen` 从约 715 行缩到约 170 行。四个演示页面共用操作提示。共享 UI 的组件、样式与 Hook 按职责拆分，修正订阅、确认框焦点清理和渲染期 ref 访问。
- 通过 `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`node --check preview/_workspace.js`。架构、契约、模拟存储、浏览器会话 11/11 通过。Chrome 的 `community`、`mock-editor`、`workspace-sidebar` 3/3 通过。
- 源码盘点的可维护性余项见审查报告。静态循环检查针对可解析的本地静态运行时导入及再导出。类型依赖与动态导入仍受分层约束。

## 第八阶段　加载与并发

**通过**。前后端类型及构建、编译产物检查、共享读取与 SQLite 队列和来源访问 13/13、Chrome 的 `mock-editor`、`workspace-footer`、`workspace-sidebar` 3/3 通过。浏览器实际断言创建表单没有提前请求对话分包，生成草稿后载入一次，修改回复中的 Markdown 列表正常显示。

| 同一统计口径 | 第七阶段 | 第八阶段 |
| --- | ---: | ---: |
| 最大压缩代码单文件，传输压缩前字节 | 718,668 | 466,267 |
| 演示创建页静态依赖的 gzip 字节总和 | 592,711 | 280,701 |
| 演示工作台页同口径 | 579,996 | 267,623 |
| 主入口同口径 | 176,123 | 176,039 |

对每个入口沿产物中的静态 ES 模块引用去重，逐文件 gzip 后求和。各行包含共享依赖，不表示实际网络流量、首屏时间或所有延迟加载完成后的总量。对话框、富文本和趋势图按使用时机加载。初次拆分发现对话包与核心库互引，改为单独缓存传输依赖后重新核对产物，未检出静态环。构建门槛为单个压缩后的 JavaScript 文件不超过 500,000 字节。

[负载验收](../../scripts/check-workspace-load.mjs) 调用编译后的应用服务和真实 SQLite Worker。两个来源各 100,000 行。以下为第八阶段本机一次记录。

| 操作 | 结果 | 用时 |
| --- | --- | ---: |
| 同会话 36 个重叠计数 | 仅启动 2 个 Worker，分别读取 Schema 和执行计数 | 205 ms |
| 每轮 12 个不同筛选、排序及首中尾页读取，共四轮 | 每轮 13 次启动，单源峰值 4。逐行断言来源、状态和次序 | 565 / 504 / 467 / 466 ms |
| 4 个运行中，40 个排队取消，1 个超限拒绝 | 另一个来源可独立读取，两个来源合计峰值 5 | 156 ms |
| 恢复后重查两个来源 | 计数与分页正确 | 206 ms |

每批结束时活动 Worker 均为 0。四轮混合查询 GC 后 JS 堆为 20.35 至 20.69 MiB，进程 RSS 为 126.46 至 129.22 MiB。最后一批恢复后分别为 20.52 和 132.02 MiB。只断言结果和资源生命周期，不使用单机耗时作为跨机器门槛。长期内存趋势、生产并发容量和网络尾延迟仍需针对部署环境测量。

## 第九阶段　上线前演练

[恢复演练](../../scripts/check-recovery.mjs) 在独立临时目录生成含旧表、加密连接和 v1 工作台的无版本实例，停服复制。启动编译后的 Fastify，走回环 HTTP 读取 SPA、登录、查询、上传 CSV、保存并运行 v2 计数。关闭后移走原路径，将实例数据复制到新目录，重新验证 v1 明细与 v2 文件快照。

- 版本提升到 3，SQLite 完整性与外键检查通过。未登录返回 401，旧版本查询返回 409，丢失或错配主密钥均无法启动。
- 升级前副本还原后可只读核对旧版本、工作台 revision 和连接解密。演练保留独立的外部 SQLite 数据库绝对路径。另在工作区临时目录中导出并编译 `cffd9e3` 的原服务端，使用它登录、导入文件并保存工作台，停服备份后由新程序升级，再以原程序打开还原副本。三次经认证的查询计数均为 3，存储版本依次为 0、3、0。该项为本机附加演练，常规脚本只核对旧数据可读性。真实升级应在停服窗口同时保留原程序和完整实例目录，另行保护外部数据库。
- 离线工具箱 7 个样例准备成功，覆盖定向修改、筛选、统计、详情和多源。没有可用的真实模型配置，按用户决定保留待验收。未调用外部模型。

### 真实数据库

[集成脚本](../../scripts/check-live-databases.mjs) 调用[隔离启动脚本](../../scripts/temporary-databases.mjs)，使用随机临时目录、独立回环端口和随机凭据。管理员仅在新实例中准备虚构样例及授权。工作台通过编译后的应用服务使用限权账号。未连接机器已有服务。

| 核验项 | PostgreSQL 18.7 | MySQL Community 26.7.0 |
| --- | --- | --- |
| 已授权表、字段、主键位置 | 通过 | 通过 |
| 未授权表和写入 | 数据库拒绝，工作台不能读取该表 | 数据库拒绝，工作台不能读取该表 |
| 固定条件、含引号及通配符的文本、正逆序、分页、尾页、空结果 | 匹配 3 行 | 匹配 4 行 |
| 同一工作台撤销 PostgreSQL 的读取权限 | 读取被拒绝 | 仍返回正确计数 6 |

脚本退出码为 0，临时实例已停止并清理。只覆盖上述版本和用例，未测远端 TLS、跨机网络中断或其他引擎。

## 阶段验收汇总

| 命令 | 第九阶段实测结果 |
| --- | --- |
| `pnpm check:app` | 退出 0。Oxlint 警告与错误均为 0，390 个模块通过依赖检查。前端、服务端、测试工程类型检查通过。 |
| 其中 `pnpm test` | 135/135 通过。覆盖会话与跨来源请求、数据库读写限制、多源隔离、查询取消、AI 范围、迁移回滚和异常状态。含真实 SQLite、测试替身与契约用例。 |
| 其中 `pnpm build:app` 和 `pnpm check:build` | 生产构建、提示词复制与前端分包检查通过。编译后的服务端成功导入 CSV、保存工作台并读出计数 2。 |
| 其中 `pnpm test:browser` | Playwright Core 使用本地 Chrome 通过 14/14 组。服务端测试和浏览器回归均无跳过、取消和待办。 |
| `pnpm check:load` 与 `pnpm check:recovery` | 用全量构建后的产物复测通过。 |
| `pnpm check:databases` 加两个程序目录参数 | 加入相似文本及固定条件排除样本后复测通过，具体命令见[自动化验收](../../README.md#自动化验收)。 |
| `pnpm eval:workspace-prompt --toolbox --check-fixtures` | 离线准备 7/7。真实模型生成与编辑质量待验收。 |

[持续检查](../../.github/workflows/check.yml) 已配置全量、负载、恢复和离线样例检查。真实 PostgreSQL 和 MySQL 需本地二进制，单独运行。没有触发远端 CI、发布、线上迁移或正式环境压测。没有变更依赖及锁文件。

## 独立审查后的最终复验

在上述第九阶段基线上修复审查发现，原审查者增量复核。最终状态按各检查命令分别复跑。

- **静态与构建**。Oxlint 0 警告和 0 错误，390 个源码模块、前端与服务端及测试类型检查通过。重新执行 `pnpm build:app`、`pnpm check:build`，最大分包仍为 466,267 字节。
- **服务端与契约**。`node --import tsx --test --test-concurrency=4 tests/server/*.test.ts` 通过 **137/137**。比阶段验收多 2 项，覆盖 Vite 私有文件策略与 v1 模型对照请求。AI SDK 对测试替身 `anthropic-model` 给出兼容性提示，不能从中判断真实模型表现。
- **浏览器**。`pnpm test:browser` 通过 **14/14**。独立 QA 用同一条 `workspace-count` 用例证明旧版放弃修改后显示错误、新版共享条件和实际读取保持一致。服务端和浏览器均无跳过、取消或待办。
- **安全与运行时**。编译产物复测 `check:databases`、`check:load`、`check:recovery` 均通过。恢复演练增加离线改密、旧会话与原密码失效、新登录成功、API 禁止缓存和真实 SPA 入口响应检查。恢复用户实例仍须按[升级与回退](../../README.md#升级与回退)操作。
- **模型**。再次运行工具箱与 v1 的 `--check-fixtures`，分别准备 7 和 5 个样例。改名对照用例验证两份提示词的出站契约和敏感值恢复，使用本地模拟响应。真实模型待验收。

### 参与与复核

前端工程角色分工处理共享组件、助手组件和演示编辑器。后端工程角色准备负载测试。数据库工程角色准备并试跑隔离引擎。主控负责接口、集成、分阶段验收、回退演练和最终复测。第九阶段验收后由独立代码审查与安全工程角色审查实际工作区，独立 QA 复现和复测共享筛选问题。具体发现与处理见[审查报告](../reviews/2026-12-13-architecture.md)。

<details>
<summary>第七阶段起的文件清单（修改 55 个，新增 34 个，删除 0 个）</summary>

按第六阶段验收时的工作区分类。此前已新增的 CI 文件本轮列入修改。

| 目录 | 修改 | 新增 |
| --- | --- | --- |
| `./` | [README.md](../../README.md) · [package.json](../../package.json) · [vite.config.ts](../../vite.config.ts) | — |
| `.github/workflows/` | [check.yml](../../.github/workflows/check.yml) | — |
| `docs/` | [README.md](../../docs/README.md) | — |
| `docs/acceptance/` | — | [2026-12-13-quality-and-production.md](../../docs/acceptance/2026-12-13-quality-and-production.md) |
| `docs/reviews/` | — | [2026-12-13-architecture.md](../../docs/reviews/2026-12-13-architecture.md) |
| `preview/` | [_workspace.js](../../preview/_workspace.js) | — |
| `scripts/` | [check-architecture.mjs](../../scripts/check-architecture.mjs) | [check-client-build.mjs](../../scripts/check-client-build.mjs) · [check-live-databases.mjs](../../scripts/check-live-databases.mjs) · [check-recovery.mjs](../../scripts/check-recovery.mjs) · [check-workspace-load.mjs](../../scripts/check-workspace-load.mjs) · [temporary-databases.mjs](../../scripts/temporary-databases.mjs) |
| `server/http/` | [request-access.ts](../../server/http/request-access.ts) | — |
| `src/app/community/layout/` | [community-sidebar.tsx](../../src/app/community/layout/community-sidebar.tsx) | — |
| `src/app/community/workspaces/runtime/` | [workspace-components.tsx](../../src/app/community/workspaces/runtime/workspace-components.tsx) · [workspace-filter-controls.tsx](../../src/components/workspace-blocks/shared/filter-controls.tsx) · [workspace-runtime-components.tsx](../../src/app/community/workspaces/runtime/bound-table.tsx) | — |
| `src/app/demo/` | — | [action-notice.tsx](../../src/app/demo/action-notice.tsx) |
| `src/app/demo/editor/` | — | [editor-chat-panel.tsx](../../src/app/demo/editor/editor-chat-panel.tsx) · [editor-data-panel.tsx](../../src/app/demo/editor/editor-data-panel.tsx) · [editor-preview.tsx](../../src/app/demo/editor/editor-preview.tsx) · [editor-toolbar.tsx](../../src/app/demo/editor/editor-toolbar.tsx) · [use-editor-chat.ts](../../src/app/demo/editor/use-editor-chat.ts) |
| `src/app/layout/` | [app-sidebar.tsx](../../src/app/layout/app-sidebar.tsx) · [app-topbar.tsx](../../src/app/layout/app-topbar.tsx) | — |
| `src/app/pages/` | [datasources-page.tsx](../../src/app/pages/datasources-page.tsx) · [editor-page.tsx](../../src/app/pages/editor-page.tsx) · [not-found-page.tsx](../../src/app/pages/not-found-page.tsx) · [permissions-page.tsx](../../src/app/pages/permissions-page.tsx) · [settings-page.tsx](../../src/app/pages/settings-page.tsx) · [workspaces-page.tsx](../../src/app/pages/workspaces-page.tsx) | — |
| `src/components/assistant-ui/elements/` | [file.tsx](../../src/components/assistant-ui/elements/file.tsx) · [image.tsx](../../src/components/assistant-ui/elements/image.tsx) · [markdown-text.tsx](../../src/components/assistant-ui/elements/markdown-text.tsx) · [reasoning.aui.tsx](../../src/components/assistant-ui/elements/reasoning.aui.tsx) · [reasoning.tsx](../../src/components/assistant-ui/elements/reasoning.tsx) · [thread.aui.tsx](../../src/components/assistant-ui/elements/thread.aui.tsx) · [tool-fallback.aui.tsx](../../src/components/assistant-ui/elements/tool-fallback.aui.tsx) · [tool-group.aui.tsx](../../src/components/assistant-ui/elements/tool-group.aui.tsx) | [element-variants.ts](../../src/components/assistant-ui/elements/element-variants.ts) · [file-data.ts](../../src/components/assistant-ui/elements/file-data.ts) · [tool-collapsible-root.tsx](../../src/components/assistant-ui/elements/tool-collapsible-root.tsx) · [tool-fallback-helpers.ts](../../src/components/assistant-ui/elements/tool-fallback-helpers.ts) |
| `src/components/assistant-ui/utils/` | — | [use-collapsible-scroll-lock.ts](../../src/components/assistant-ui/utils/use-collapsible-scroll-lock.ts) |
| `src/components/create/` | [create-draft-screen.tsx](../../src/components/create/create-draft-screen.tsx) · [draft-chat.tsx](../../src/components/create/draft-chat.tsx) | [draft-chat-panel.tsx](../../src/components/create/draft-chat-panel.tsx) |
| `src/components/ui/` | [badge.tsx](../../src/components/ui/badge.tsx) · [button-group.tsx](../../src/components/ui/button-group.tsx) · [button.tsx](../../src/components/ui/button.tsx) · [calendar.tsx](../../src/components/ui/calendar.tsx) · [carousel.tsx](../../src/components/ui/carousel.tsx) · [combobox.tsx](../../src/components/ui/combobox.tsx) · [direction.tsx](../../src/components/ui/direction.tsx) · [marker.tsx](../../src/components/ui/marker.tsx) · [message-scroller.tsx](../../src/components/ui/message-scroller.tsx) · [navigation-menu.tsx](../../src/components/ui/navigation-menu.tsx) · [questionnaire.tsx](../../src/components/ui/questionnaire.tsx) · [sidebar.tsx](../../src/components/ui/sidebar.tsx) · [tabs.tsx](../../src/components/ui/tabs.tsx) · [toast.tsx](../../src/components/ui/toast.tsx) · [toggle-group.tsx](../../src/components/ui/toggle-group.tsx) · [toggle.tsx](../../src/components/ui/toggle.tsx) | [badge-variants.ts](../../src/components/ui/badge-variants.ts) · [button-group-variants.ts](../../src/components/ui/button-group-variants.ts) · [button-variants.ts](../../src/components/ui/button-variants.ts) · [marker-variants.ts](../../src/components/ui/marker-variants.ts) · [navigation-menu-variants.ts](../../src/components/ui/navigation-menu-variants.ts) · [tabs-variants.ts](../../src/components/ui/tabs-variants.ts) · [toast-manager.ts](../../src/components/ui/toast-manager.ts) · [toggle-variants.ts](../../src/components/ui/toggle-variants.ts) · [use-carousel.ts](../../src/components/ui/use-carousel.ts) · [use-combobox-anchor.ts](../../src/components/ui/use-combobox-anchor.ts) · [use-direction.ts](../../src/components/ui/use-direction.ts) · [use-message-scroller.ts](../../src/components/ui/use-message-scroller.ts) · [use-sidebar.ts](../../src/components/ui/use-sidebar.ts) |
| `src/components/workspace/` | [workspace-ai-sidebar.tsx](../../src/components/workspace/workspace-ai-sidebar.tsx) | — |
| `src/components/workspace/modules/activity/` | [activity-module.tsx](../../src/components/workspace/modules/activity/activity-module.tsx) | — |
| `tests/` | [mock-editor.browser.js](../../tests/mock-editor.browser.js) · [workspace-count.browser.js](../../tests/workspace-count.browser.js) · [workspace-prompt-eval-cases.ts](../../tests/workspace-prompt-eval-cases.ts) · [workspace-prompt-eval.ts](../../tests/workspace-prompt-eval.ts) · [workspace-sidebar.browser.js](../../tests/workspace-sidebar.browser.js) | — |
| `tests/server/` | [api-routes.test.ts](../../tests/server/api-routes.test.ts) · [prompt.test.ts](../../tests/server/prompt.test.ts) | [architecture.test.ts](../../tests/server/architecture.test.ts) · [dev-files.test.ts](../../tests/server/dev-files.test.ts) |

</details>
