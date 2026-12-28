# 数据源权限、结构与业务规则验收

适用于 Community 单管理员实例。以下是当时的验收记录。业务规则已移除，当前操作方法和限制见[工作台架构](../architecture/workspace-generation-architecture.md#数据源权限与结构)。测试不修改实际连接配置、已保存工作台或业务库。

## 分阶段验证

| 阶段 | 独立验证入口 | 结果 |
| --- | --- | --- |
| 1 权限 | `source-policy-qa.test.ts` | 7 项通过。验证行范围、隐藏、聚合、脚本、SQL、历史和写入授权。增量安全复查修正隐式排序、视图及私有行条件。 |
| 2 结构 | `source-catalog-qa.test.ts` | 3 项通过。验证生成列、索引、基准隔离、过期确认和不完整扫描。 |
| 3 分析 | `source-insights-qa.test.ts` | 5 项通过。修正数字敏感值、单次出现的候选值、生成列与改名后失效的权限。 |
| 4 关联 | `source-relations-qa.test.ts` | 3 项通过。关联建议不能直接使用，验证双侧范围、抽样限制和确认后的查询。修正 PostgreSQL 关联两侧的 Schema 限定。 |
| 5 业务规则 | `source-semantics-qa.test.ts` | 3 项通过。确认、失效、版本冲突、保留和清除、最近十版。 |
| 6 AI 与组件 | `source-ai-qa.test.ts` | 5 项通过。核对授权元数据、业务字典、默认列、SQL、写提案和旧版表格。复核修正脚本、关联、控件和行键的生成期权限检查。 |
| 7 管理界面 | `pnpm test:browser source-policy` | Chrome 与临时 SQLite 通过。1280 × 720 和 390 × 740，无页面横向溢出。确认结构、权限持久化、手动显示列、双标签页撤权、分析清空、建议编辑及历史恢复。原有数据源结构、文件导入、类型选择回归也通过。 |
| 8 真实对话 | `table-view-plan-qa.test.ts` 与下文实测 | 独立回归 3 项通过，覆盖表格新增图表、拒绝替换原件、无效轴、错误位置、重复查询和嵌套子表。 |

服务端独立测试位于 `tests/server/`。用 `node --import tsx --test tests/server/source-*-qa.test.ts tests/server/table-view-plan-qa.test.ts` 复跑。构建产物后使用 `node scripts/check-database-engine.mjs postgresql <bin>` 和 `node scripts/check-database-engine.mjs mysql <bin>` 创建临时数据库。PostgreSQL 18.7 与 MySQL 26.7.0 验证通过，覆盖目录索引变化、分析与双侧行范围、只读 SQL、授权变更、预检、重复执行和 INSERT、UPDATE、DELETE。所有写入仅在临时库中进行，授权与执行相互独立。

## 集成回归

- `node --import tsx --test --test-concurrency=4 tests/server/*.test.ts` 通过 706 项，失败和跳过均为零。全量回归初次暴露了连接时结构读取与旧测试同步点不一致、旧版表格额外读取结构的问题。调整并发测试的等待位置，复用已有来源权限并复测并发更新和删除。
- `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build` 通过。依赖边界检查覆盖 626 个模块，16 个前端函数有长度提示。
- 常规浏览器回归按影响选择 14 个场景，分批全部通过。复跑入口为 `pnpm test:browser datasource-metadata file-datasource source-types source-policy database-engine assistant-edit assistant-records table-history table-transition table-search transform-components table-pagination table-display community-recovery`。
- 恢复场景原先断言自动保存时应请求草稿预览，实测为零。按现有的自动保存流程拆分验证。成功时不发并行草稿预览，各组件以新修订号读取一次。保存失败时表格和详情均用上次提交的版本预览草稿，独立来源不重读。放弃后恢复已保存的结果。

- 组合操作专项初次失败，测试模型未处理编辑计划，补全后发现移除操作无法表达。添加单项 `removeAction`，独立验证错误目标、错 ID、混合操作与夹带属性均不能改动工作台。服务端按影响复跑 AI、编辑计划、权限与操作等 244 项，全部通过。与前次全量有重叠。
- `node --import tsx --test --test-concurrency=1 tests/workflow-browser.live.ts tests/workflow-combined.live.ts` 在 Chrome、临时 SQLite 和本地测试服务中通过 6 项。核对取消、明确确认移除退款入口、保留导出、关闭本地测试模型后继续使用以及下载文件的内容。这里的测试模型只用于可重复的授权路径，真实模型结果单列如下。

## 九头虫真实验收

使用只读打开的实例配置，在内存副本启动服务与 Chrome，副本只对配置的 DeepSeek 开放测试指令及用户表的 id、createdAt 结构和测试术语。不开启记录分析，模型不接收记录或查询结果。工作台保存在内存，未更改原实例。

1. 按每日注册人数生成包含日期、人数和并列排名的表格。实际执行包含 CTE 和 DENSE_RANK 的查询，检查 50 行中的日期顺序、正数和并列名次。
2. 将表格改名为「每日注册排名」，核对原 SQL 不变。
3. 保留表格，在上方增加折线图，共用原查询。第一次遇到表格不支持 addView 的澄清。补充独立表格的能力与结果匹配检查后，重新从创建开始，三轮均成功。校验折线图位置、坐标、原表、查询和自动保存。最终一轮完整流程有 4 次读取、0 次业务写入尝试、0 个页面错误。

另在隔离副本执行真实的只读权限检查。未启用分析时接口拒绝请求。全遮盖的用户标识只返回 `***`，默认隐藏偏好随结果返回。撤权后再次读取保存页与历史页，两次均返回 HTTP 403，均无结果行。该检查没有调用模型。没有在九头虫运行写入或采样分析。

复审修复后又用另一组表达重走三轮，第三轮改为在原表上方新增柱状图。三轮均收到工作台草稿并在浏览器应用，原查询不变，两个增量修改已自动保存。再次验证日期顺序、50 行排名及图表坐标，业务写入尝试和页面错误均为零。

补充操作移除计划后，第三次在九头虫用真实模型从头执行上述三轮柱状图场景。浏览器收到三次成功响应，四次查询读取，50 行排名与坐标复核通过，两次变更自动保存。无业务写入尝试或页面错误。真实库上未启用任何业务操作试点。

## 全项目独立复审

架构复审与安全复审分别检查了迁移与凭据边界、驱动和 SQL 编译、动作目录和执行、AI 上下文、脚本授权、工作台版本和浏览器缓存。以下发现已按原复现路径关闭。

- 配置权限后，PostgreSQL 继承父表只扫描自己的行。分区父表拒绝访问，需选择独立授权的分区。临时 PostgreSQL 18.7 实测普通查询、SQL、画像和关联两侧均不带出继承子表记录。
- 一个来源的权限与结构失配时，普通多来源探索仍可使用其他健康来源。独立复现实测原两个来源中的健康来源仍在授权目录中。
- 旧备注与退款试点的可用目录和实际绑定按当前权限收窄。导出按申请字段、原授权及当前权限取交集，范围键允许筛选时无需允许导出。明确选择无权字段时拒绝。见 `source-action-qa.test.ts` 中的临时 SQLite 真实 CSV 下载及范围键回归。
- 表格沿用服务端的可筛选和可排序字段，直接投影、关联、聚合及 CTE 别名和旧版表格均复核。Chrome 双标签回归验证禁筛选列仍可展示，搜索只提交剩余授权字段，排序及清空搜索正常。

- 补充复审发现，已保存工作台的入口可用状态只核对旧授权。改为同时核对当前数据源权限。独立 HTTP 回归确认部分禁导时仍可导出获准列，全部禁导时操作不可用，收回限制后恢复。工作台文档和修订号均未改变。备注和退款旧绑定按表隔离。

入口状态修正后，使用 `source-action-qa`、`workflow-ai`、`workflow-export`、`workflow-refund`、`note-catalog`、`workspace-history`、`workspace-interactions` 定向复跑 47 项，全部通过。最终独立架构复审和增量安全复审未发现新的阻断项。

这些测试覆盖上述路径。候选关系依据结构推测，样本统计不代表全表，敏感识别不能替代人工核对权限。操作移除测试使用当前仍有效的绑定，授权已经失效时可能在编辑规划前就被拒绝。
