# AI 编辑与查询授权架构复验

接续[上轮八阶段治理](2026-12-17-architecture-governance.md)，以 `276b4cd` 和当时未提交的工作树为基线。代码入口见[工作台生成架构](../architecture/workspace-generation-architecture.md#变更时从哪里入手)。未改持久化格式、数据库迁移、写入审批规则或外部依赖。

## 阶段门槛和结果

每阶段由主线运行 `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build` 和表中浏览器回归。独立测试与只读代码、数据权限审查分别进行。修复后复测再推进。不同阶段复用部分用例，表内服务端数字按各阶段去重，不跨阶段相加。

| 阶段 | 独立专项测试 | 浏览器专项 | 审查与修复 |
| --- | --- | --- | --- |
| 编辑计划匹配 | 265 项 | assistant-edit、assistant-subview | 变更目标、布局、共享查询、更新效果、新增组件分别匹配。缺少专用验证器的动作不能混在通用方案中通过。测试覆盖两组表格与计数按不同顺序判定，实际追加字段仍按单次操作协议提交。 |
| 候选校验 | 103 项 | assistant-columns、api-assistant | 编辑视野、提案绑定与恢复、证据、校验和最终接受拆分。修复补页函数同名遮蔽与运行时导入。重试修改标题时不能带入控件或切换查询。 |
| 工作台运行时授权 | 90 项 | query-details、workspace-filterbar | 分开校验请求、读取元数据、授权与组装查询。校验成功后才捕获组件投影，独立预览返回前也复查来源修订。SQLite 用例在读取后更新元数据并验证旧结果被拒绝。 |
| 数据库查询上下文 | 93 项 | database-engine、query-details | 工作台和 SQL 共用关联字段授权。独立测试另做 64 项内存对照。修复编译后段失败却提前触发详情回调，新增普通查询、计数、分页总数的失败与成功对照，回归查询详情。 |

上述阶段最终静态检查、编译产物检查、独立测试和复审均通过。SQLite 使用本地隔离库，REST 与 GraphQL 使用本地测试端点。MySQL、PostgreSQL 核对方言编译和参数绑定。模型交互通过受控响应验证程序行为，未连接真实业务库或调用外部模型。

## 结构变化

按 [source-review](../../scripts/source-review.mjs) 同一口径统计函数跨度与分支，括号内为分支数。入口缩短后仍需一起审查下游策略，尤其是权限校验和状态提交的顺序。

| 函数 | 治理前 | 治理后 |
| --- | --- | --- |
| matchesPlan | 174（63） | 10（3） |
| validate → validateCandidate | 124（54） | 40（18） |
| prepareComponentQuery | 156（49） | 16（2） |
| validateWorkspaceComponentBinding | 125（34） | 25（6） |
| resolveQueryContext | 75（30） | 23（4） |

架构检查覆盖 753 个模块，未报分层违规或静态运行时循环依赖。相比上轮，大于 300 非空行的文件从 20 减至 19，函数跨度大于 80 行从 89 减至 84，大于 120 行从 23 减至 19，至少 20 处分支从 31 减至 27。这些是维护提示，仍有较大的函数和文件。例如回合循环和 SQL 编译器仍负责多条分支，后续增改继续核对职责边界。

## 浏览器补验

依据上次记录的 22 个场景，从 73 个常规文件中按名称取差集，分两组执行。首轮通过 47 个。以下四个场景修正后复测通过，按名称去重后覆盖所缺的 51 个场景。各场景由仓库的 [Playwright 运行器](../../tests/run-browser.mjs) 启动隔离服务和 Chrome。

- [创建入口](../../tests/create-entry.browser.js)对类型列表的预期补齐 REST API、GraphQL，仍精确检查下拉项、布局与表单行为。
- [表格状态](../../tests/table-transition.browser.js)在刷新请求被拦截期间等待表格呈现忙状态，再检查刷新按钮禁用、行内容与布局稳定性。
- [订单计数](../../tests/workspace-count.browser.js)和[指标卡编辑](../../tests/workspace-card-edit.browser.js)首轮使用了禁止新生成的 `filtersFrom`，助手按组件归属规则拒绝。新建改为逐组件显式声明 `pageFilters`，本地订单号条件仍只影响列表。另从已保存格式打开工作台核验旧共享筛选的默认值、清空和应用。
- 指标卡再次修改暴露出实际的页面状态问题。将接收筛选的字段与卡片私有条件分开，修改卡片不再重置门店。补充独立测试 59 项、内存断言 13 项，五个相关浏览器场景复跑通过。

可在构建完成后复跑这 51 个场景。

```sh
pnpm test:browser ai-services assistant-continuation assistant-read-actions assistant-records assistant-repair assistant-turn auto-refresh chart-links chart-series chart-settings chart-types chart-workflow community-entry community-response community-tab-session community create-entry datasource-metadata field-permissions file-datasource generation-limit grant-status insert-review owned-subviews related-rows source-description-actions source-directory source-policy source-types table-copy table-display table-format table-formula table-layout table-pagination table-permissions table-scale table-search table-selection table-transition table-ux table-views transform-ai workspace-analysis workspace-board workspace-card-edit workspace-count workspace-interactions workspace-panels workspace-records workspace-statistics
```

## 全项目独立终审

三组审查分别核对 AI 规划、工具及保存，服务端运行时与授权，以及前端、共享协议、测试和构建。发现的问题在本轮修正，原审查人员增量复验。独立 QA 另跑 42 项增量测试。

- 普通新增不能把独立详情隐藏到已有表格下。独立详情、明确的行详情以及新表格随附详情各有正例。操作和整篇替换两条错误路径均会要求澄清。
- 等待接口操作结果时会话失效，已领取的投递继续完成并保留回执，旧会话只收到 401。隔离服务记录一次发送，重复确认被拒。
- 工具评测的新建工作台检查页面筛选。通过本地 SQLite 独立调用评测函数验证结果，旧文档的定向编辑仍检查原绑定。
- 页面筛选按接收方和字段逐项保留。改标签时保留原值和分页，变更接收绑定只重置受影响的筛选、表格和子表。卡片反馈补充仍在使用的筛选，草稿摘要列出页面筛选变化。

复审确认上述问题已修复，未列出剩余阻断项。分页改动后独立复跑四个文件 29 项，另核验五种父子表和独立表分页组合。

## 回归口径

- 全量服务端执行覆盖 173 个测试文件，1,143 项通过，失败、取消和跳过均为 0。全量执行与终审并行。独立详情、退出登录两项新回归在对应文件已运行后加入，另随专项独立通过。未将后续单跑数计入全量命令结果。
- 终审修复后重跑类型、静态检查、生产构建及产物验证。助手编辑、明细和接口审批回归通过。新增回到首页的断言在分页修复前的构建上失败，最新构建复跑订单统计、指标卡、页面筛选和翻页全部通过。旧工作台共享筛选、卡片筛选修改、放弃后的分页恢复及未提交输入均有浏览器断言。
- 上轮 22 项与本轮补跑的 51 项合计覆盖 73 个常规浏览器场景。终审增量按影响复跑，未在同一个构建上重跑所有 73 项。未执行真实模型或外部数据库专项。

```sh
node --import tsx --test --test-concurrency=4 --test-timeout=120000 --test-reporter=spec tests/server/*.test.ts
pnpm test:browser workspace-count workspace-card-edit workspace-filterbar table-transition
```
