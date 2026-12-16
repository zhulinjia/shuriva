# 数据库查询与逐次写入授权验收

2026-12-16 · Community · [用户入口、协议与边界](../architecture/workspace-generation-architecture.md#数据库查询与逐次写入授权)

## 分阶段验收

| 阶段 | 独立检查和复验 |
| --- | --- |
| 1 语法与能力 | 在 [语法测试](../../tests/server/sql-syntax.test.ts) 检查读取、写入、语句边界、转义和数值精度。长小数可能在 AST 构造前丢失精度，已在词法阶段限制，精确大数使用引号。 |
| 2 只读数据集 | [SQLite 和 HTTP 测试](../../tests/server/sql-dataset.test.ts) 覆盖 CTE、窗口、关联、分页、排序、筛选、总数和历史预览。复核子查询、完整关联键、跨源、未授权列和原表行身份，修复关联验证和历史预览泄露风险。 |
| 3 写入 | [单次确认测试](../../tests/server/database-approval.test.ts) 使用临时 SQLite 回查最终记录。覆盖未授权、跨会话、过期、重复提交、上限、范围、快照、结构变化、工作台版本冲突、回滚和间接写入。另用独立 PostgreSQL 18.7、MySQL 26.7.0 实测 INSERT、UPDATE、DELETE、重放拒绝、过期快照及读取排名。 |
| 4 助手 | [助手测试](../../tests/server/assistant-sql.test.ts) 验证工具只能校验和提议，保护历史 SQL 与模板，复用旧查询不能给新查询提供底层字段证据。附常量的单条新增 SQL 可交付单独核对的提案。多查询、附加结构化筛选等复合修改不自动拆分。 |
| 5 浏览器 | [独立 Chrome 验收](../../tests/database-engine.browser.js) 覆盖预览与修改查询、权限授予与撤销、保存模板、取消、批量输入表名、断线后查回执。成功后返回不再重复取消。两个独立同名库核对完整来源 ID、实际变更及窄屏布局。 |
| 6 实例与多轮 | Chrome 中对九头虫仅开放 user 表的 id、createdAt，使用已配置的 DeepSeek，运行时数据和工作台均在隔离会话中处理。按日统计、并列排名、改标题、复用同一查询加折线图。首轮曾追问，完善指引后换说法复测，核对 50 条排序、排名和横纵轴。另测人数大于 2 时核对提案、预览和手动添加。未提交业务库写入，未修改正式工作台。 |

## 回归与复查

- 最终服务端全量回归通过 673 项，失败、跳过均为 0。静态检查、类型检查、前后端构建和产物检查通过，依赖检查覆盖 607 个源码模块。浏览器按影响定向回归，含修复后复验共通过 17 个不同场景，未运行全部浏览器场景。
- 受影响的浏览器场景中，版本冲突后未保存草稿的标题曾被挤到不可见。调整标题容器的最小宽度后，`assistant-edit` 复验通过。自动保存尚未返回时，已保存工作台不再并发读取即将过期的草稿版本。独立 Chrome 复核了冲突、草稿恢复、预览请求和写入授权。
- 真实模型复跑时有一次 `ai_no_progress`，当次没有逐步工具记录，无法确定具体调用。相同输入两次复验均可核对 SQL、预览并新增第二张表，未观察到 HTTP 错误或写入请求。为覆盖重复调用，已增加同一 SQL 重复校验的处理。独立复审用 8 个隔离场景验证了校验复用、读写切换、错误修正、权限变化和旧数据隔离。模型仍可能要求澄清，不承诺每次输出相同。

## 审查与限制

独立架构和安全审查覆盖共享契约、应用装配、查询与驱动、动作、AI 工具、模型上下文、模板、历史、缓存、自动刷新和浏览器脚本。发现 PostgreSQL 的 SELECT 与 DELETE 行策略可能命中不同对象，以及列默认值可调用自定义函数。现保持表锁，在预检和提交时检查行级安全开关及相关对象的直接函数和运算符依赖。临时 PostgreSQL 已复验策略和默认值变更后拒绝预检、旧确认失效且记录不变。独立审查另复现单条新增查询的筛选确认循环，修复后验证按原会话和版本交付 SQL 核对入口，无自动执行。

- 每次写入都需要用户核对。只支持受控单表操作，不支持多语句、DDL 或任意脚本。权限范围限制为操作、列、行数和可选的等值行条件。模板保存的是可编辑语句，无永久执行权。
- 业务库应由可信管理员维护。对数据库扩展、自定义类型和数据库端任意代码的副作用没有通用保证。PostgreSQL 启用行级安全的表不开放此写入路径。
- MySQL 目前限 InnoDB，要求能可靠核对目标表触发器以及更新和删除的外键元数据。无法确认时保持只读。不要为了启用写入而扩大生产账号权限。参阅 [MySQL 触发器元数据](https://dev.mysql.com/doc/refman/8.4/en/information-schema-triggers-table.html)和 [InnoDB 外键元数据](https://dev.mysql.com/doc/refman/8.4/en/information-schema-innodb-foreign-table.html)。
- 确认记录和外部数据库分属不同事务。提交结果不明时只查询执行状态，必要时核对原库。工作台版本回退不会撤销业务记录变更。

## 复验入口

按项目锁文件安装依赖并提供 Chrome。数据库参数要指向可执行文件目录，脚本创建并回收独立实例。不要传入现有数据库目录。真实模型验收需另行限定数据源和发送范围。

```powershell
pnpm lint
pnpm typecheck
pnpm test
pnpm build:app
pnpm check:build
pnpm test:browser database-engine assistant-edit assistant-records auto-refresh table-history
node scripts/check-database-engine.mjs postgresql "$env:SHURIVA_PG_BIN"
node scripts/check-database-engine.mjs mysql "$env:SHURIVA_MYSQL_BIN"
```
