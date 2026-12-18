# 发布前历史兼容清理验收

本轮采用[首次正式发布前的协议原则](../../AGENTS.md#首次正式发布前的协议原则)。本轮验证使用临时目录、隔离实例和测试替身。未访问用户实例，未替用户转换、覆盖或删除工作台、脚本或密钥。没有用测试替身证明真实外部模型或真实业务数据库可用。

## 运行影响

- 工作台只接受当前格式 `version: 2`。目录只返回摘要，文档按 ID 单独获取。无法识别的配置保留原文和修订号，目录标记不可用。存在无法确认的数据源引用时，继续阻止可能破坏引用的操作。
- 模型配置只读写版本 4，以服务 UUID 和修订号标识，旧格式不能加载或直接覆盖。显示脚本只接受当前绑定，废弃的显式输入列表和旧协商版本不能获得执行权限。
- 旧的跨组件点击、隐含筛选和跳转配置不能再保存。跨组件共用输入由接收方显式声明页面筛选。图表选点只向归属子视图和直接行详情传递。SQL 编辑器通过临时的单表组件预览，读取上限 10 行。
- 保留当前文档的撤销、重做、恢复、读取授权与并发检查。正在使用的操作版本、加密信封、第三方协议和存储结构版本各自独立。
- 存储版本 9 在事务中使旧目录摘要失效并重新登记待核验的引用，缺少执行者实例列时只补建物理列。未决写入的执行者未知时维持执行中，禁止再次派发。没有补造回执或转换旧工作台。切换部署前备份实例目录和配套密钥。需要保留旧开发数据时先单独评估转换。

## 分阶段验证

| 阶段 | 独立验收结果与修复 |
| --- | --- |
| 模型、脚本、执行回执与规则 | 独立测试 54 项。修正把进程号当作完整执行者信息的测试前提。隔离浏览器脚本专项在高负载下首次耗时超限，单独复跑通过，未改阈值。 |
| 单一工作台协议 | 独立测试 41 项。统一文档校验、保存、历史预览与搜索协议。复核后修正了对结构读取次数的旧假设。 |
| 独立业务块 | 独立测试 131 项。恢复统计组件校验，修复数据库验收脚本中的旧筛选绑定。按编译产物离线检查四个数据库组件绑定。 |
| 查询、预览和列表 | 独立测试 34 项，目录路由补测通过。修复编辑器遗漏的裸查询调用并实测新增、修改 SQL 预览。保存、预览和实际读取不再因为条件和先前版本相同就跳过固定条件类型校验。 |
| 终审发现及复验 | 移除历史 SQLite 路径重绑入口，拒绝非绝对持久化路径。统一已安装的计数展示扩展属性校验，保留卸载扩展只读能力。补齐点选横轴类型校验、缓存失效和执行者表迁移。独立测试分别通过 13、14、16 项，包含重复入口，未累加为去重总数。 |

## 独立架构审查

三位未参与实现的审查者分别检查了共享协议和前端调用、服务端执行和授权、AI 编辑与构建依赖。复审确认上述问题已修复。内存 SQLite 验证覆盖 14 组目录与文档恢复、18 组图表字段与归属、8 组执行者状态，以及迁移故障回滚。清理了未使用的旧表格封装及其唯一依赖、旧单模型缓存键、退役的评测提示词和现行文档中的旧说明。历史验收记录保留当时的证据。

最后由另一位独立审查者跨层复核，发现带显示规则的工作台创建成功后，同一请求重试会返回草稿中的临时编号，导致后续修改冲突。现按创建回执对应的正式修订重新读取规则编号和绑定指纹。独立复测 `display-binding.test.ts` 7 项全部通过，覆盖重试后改名、旧回执冲突和目录中只有一份工作台。复审未发现其他阻断项。

## 工程和浏览器复验

- 通过 `pnpm lint`、`pnpm typecheck`、`pnpm build:app`、`pnpm check:build`、`pnpm check:recovery`、`pnpm test:browser:sandbox` 和 `git diff --check`。架构检查扫描 744 个源码模块，依赖边界和循环检查通过。文件大小、函数长度和分支数量提示保留为后续治理参考。
- 首次全量服务端回归覆盖 1,139 项。9 个失败来自三个文件。日期字段使用了无效测试文本，提示词比较夹具跳过编辑规划，脚本协商测试把摘要误当作文档。修正输入和预期后逐个文件复跑，继续断言私有条件不泄露、未协商的脚本文档不可读取，摘要不含文档或脚本。
- 修正后全量复跑 `tests/server/*.test.ts`，173 个测试文件共 1,143 项通过，无失败或跳过。全量执行期间补入了创建回执修复和新增用例，全量统计未包含该新增用例。修复后另跑显示绑定、修复边界、存储迁移、脚本协商与授权、写入及工作台历史相关的 7 个测试文件，58 项全部通过，无跳过。专项结果与独立复核均单独记录。
- 按阶段使用 `pnpm test:browser` 运行以下场景，共 48 次通过，去重后 33 个。浏览器使用隔离实例和本地模型替身，未执行外部数据库或真实模型验收。

1. `ai-models ai-services ai-settings assistant-continuation create-entry insert-review transform-ai transform-components workspace-interactions`
2. `ai-settings assistant-edit community-recovery file-datasource table-history table-pagination`
3. `chart-links chart-series owned-subviews transform-components workspace-card-edit workspace-count workspace-filterbar workspace-panels workspace-statistics`
4. `api-workspace community-entry community-navigation community-recovery datasource-metadata related-rows source-directory source-policy workspace-interactions`
5. `community-response database-engine datasource-metadata source-directory`
6. `source-directory datasource-metadata ai-services chart-links owned-subviews workspace-count table-history table-pagination table-transition`
7. `table-display community-response`
