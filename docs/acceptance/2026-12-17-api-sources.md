# REST API 与 GraphQL 数据源验收

范围是 Community 后端、工作台 v2、AI 工具和浏览器。验收使用临时应用目录、本机 HTTP 服务、GraphQL 执行器、临时 SQLite 与可控模型回复。没有使用真实客户数据、生产凭证或外部模型。可控模型用于检查协议、工具边界和状态交接，不能证明任意自然语言的识别率。

| 阶段 | 独立验收重点 | 证据入口 |
| --- | --- | --- |
| 1　契约 | 逻辑操作与来源修订绑定，禁止 v1、SQL、数据库操作混用 | [协议](../../tests/server/api-contract.test.ts) · [隔离](../../tests/server/api-legacy-isolation.test.ts) |
| 2　连接 | 目标校验、受信内网、认证隔离、并发、超时及变更旧绑定失效 | [传输](../../tests/server/api-transport.test.ts) · [存储](../../tests/server/api-store.test.ts) |
| 3　REST | 静态导入、离线编辑、启用、重开，禁止将已保存操作临时改成查询试发 | [管理](../../tests/server/api-management.test.ts) · [浏览器](../../tests/api-sources.browser.js) |
| 4　GraphQL | SDL、内省、选择集、变量、部分错误、Mutation 禁试发，清空可选项后保存重开 | [内省](../../tests/server/api-schema-discovery.test.ts) · [协议](../../tests/server/api-graphql.test.ts) · [浏览器](../../tests/api-graphql.browser.js) |
| 5　读取 | 四类展示组件、排序、页码与游标、历史手动读取、异常隔离，拒绝保存混入的 SQL 操作 | [运行](../../tests/server/api-workspace.test.ts) · [读取](../../tests/server/api-reads.test.ts) · [浏览器](../../tests/api-workspace.browser.js) |
| 6　AI | 发现、生成、增量修改、服务端补齐绑定，自动保存交接时保留参数，结果按版本隔离 | [发现](../../tests/server/api-ai-discovery.test.ts) · [对话](../../tests/server/api-assistant.test.ts) · [浏览器](../../tests/api-assistant.browser.js) |
| 7　操作 | 纯操作和混合页面、确认前零写入、会话与版本、并发、受理、断线、重启和人工核对 | [授权](../../tests/server/api-approval.test.ts) · [恢复](../../tests/server/api-dispatch.test.ts) · [AI](../../tests/server/api-ai-actions.test.ts) · [浏览器](../../tests/api-actions.browser.js) |
| 8　跨来源 | 映射字段、导出权限、记录重读、变更撤权、重复确认，拒绝有歧义的详情 | [范围](../../tests/server/api-transfer.test.ts) · [路由](../../tests/server/api-transfer-route.test.ts) · [浏览器](../../tests/api-transfer.browser.js) |

## 独立架构审查和修复

八个阶段的独立验收结束后，分别从项目结构、安全与数据流、浏览器交互与组件运行三个方向只读复审。审查覆盖协议与路由、来源隔离、AI 工具、权限、工作台编辑与版本、前后端运行及构建边界。下列问题已修复，并由原审查人员增量核对实际调用路径。自动化回归由主线执行。

| 问题 | 修复和验证 |
| --- | --- |
| 查询修订失效后没有恢复入口，同一来源的操作也可能无法更新 | 管理接口操作支持一次核准多个读写绑定。缺字段时拦截，重新核准后其他来源保持原修订。浏览器检查保存内容和外部请求次数。 |
| 重新识别字段会清除脱敏、别名、AI 排除和记录标识 | REST 仅追加同一节点的新路径，保留已有策略，忽略首条空值对后续类型推断的影响。GraphQL 保留 Schema 类型。禁止用多组策略映射同一返回路径。 |
| 无法首次读取的排序也可保存 | 排序限定为可选文本标量并校验可用选项，路径参数强制必填。GraphQL 检查真实枚举，禁止删除选项后绕过约束。 |
| 未发出的操作会进入待核对状态 | 预检和发送共用本地校验。请求过长时拒绝预检，本地并发已满时记为失败，断线仍需人工核对。 |
| 独立操作表单的历史版本不能恢复，删除最后一个展示组件也会误判为空页面 | 历史预览登记加载与就绪状态，实际恢复不重放操作。移除末项测试同时覆盖独立表单与仍有导出依赖的表格。 |
| 旧补说明流程会产生无效模型请求 | 两类接口来源在加载结构及调用模型前被拒绝，测试核对模型工厂调用次数为零。 |
| 记录候选与参数限制不一致 | 排除文件来源及不可用于映射的空值，对投影结果增加 2 MiB 限制。 |

## 执行方式

在安装锁定依赖后运行 `pnpm typecheck`、`pnpm lint`、`pnpm test`。生产构建与检查运行 `pnpm build:app` 及 `pnpm check:build`。定向浏览器验收使用下列命令。

```powershell
pnpm test:browser api-sources api-graphql api-workspace api-assistant api-actions api-transfer
pnpm test:browser source-types source-directory database-engine workspace-increment assistant-columns
```

两组浏览器回归分别通过 6 项和 5 项，使用临时目录启动服务。验证了混合来源更换修订后原查询不受影响，恢复纯操作工作台不重发写入，重新识别字段保留脱敏和 AI 权限，文件来源和空值不会成为错误的传递候选。未运行所有无关的浏览器场景。

类型检查、静态检查、生产构建和产物检查通过。依赖检查覆盖 731 个源码模块，额外提示 17 个前端函数超过 120 行。工作台页面的 JS 分包最大，构建后为 498,631 字节，接近项目的 500,000 字节上限。后续扩展需关注此分包大小。

最终服务端全量回归使用 `node --import tsx --test --test-concurrency=4 --test-timeout=120000 --test-reporter=dot tests/server/*.test.ts`。共扫描 172 个测试文件，报告 1,123 个测试结果，失败 0，进程退出码 0。此前在修订测试依赖期间中断的运行与修复前的失败不计入此结果。

接口变更需先核实工作台绑定。跨来源选择使用已保存组件的基础查询和明确填写的参数，仅处理单条授权记录。数据库需有可用单列主键，接口需指定记录标识。组件的临时筛选、当前页或显示脚本不会自动传给其他来源。外部服务能否正确标注只读用途、识别幂等键和返回可靠业务状态，仍须按服务自身契约核实。
