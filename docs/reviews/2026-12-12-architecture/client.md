# Community 前端和 API 客户端

C01–C13 有浏览器专项观察，C14 来自代码核对。C01 和 D12 是同一类重试问题。C03 另由独立 QA 使用两个物理文件复验。

## 需要修复的行为

| 优先级及证据 | 触发、实际后果 | 位置与修复验收 |
| --- | --- | --- |
| <a id="c01"></a>C01 · 高 · Chrome + 真实 HTTP/SQLite，丢弃响应 | 新建连接、导入新文件源、保存新工作台，服务端成功返回 201 后将回复断开。按正常页面按钮重试，三类资源各留下两个持久 ID。文件源还会再建一份快照。按钮在请求中禁用无法识别已经提交的上一次尝试。 | [工作台提交](../../../src/app/community/workspaces/use-workspace-draft.ts#L34)、[工作台创建](../../../server/workspaces/store.ts#L49)、[连接创建](../../../server/datasources/service.ts#L27)、[文件创建](../../../server/datasources/files/import-service.ts#L62)。同一次创建意图携带稳定的操作 ID，并由服务端原子记录和重放首次结果。分别验证故障重试只留下一个 ID，并验证用户有意添加两个相同来源会得到两个 ID。 |
| <a id="c02"></a>C02 · 高 · Chrome + 真实服务 | 登录后清除会话 Cookie，重查已保存工作台得到 401。页面仍保留登录壳层，可以返回缓存目录。点击「退出登录」收到另一个 401，被呈现为连接失败，始终没有登录框；刷新页面才恢复。服务端正确拒绝新读取。 | [会话错误处理](../../../src/services/api/auth.ts#L5)、[通用错误](../../../src/services/api/http.ts#L27)、[退出清理](../../../src/app/community/community-app.tsx#L65)、[模块 401](../../../src/app/community/workspaces/runtime/workspace-query-content.tsx#L73)。受保护请求出现 401 后清理会话级缓存并进入可重新认证状态，退出收到 401 也能结束本地会话。验收时分别模拟主动注销、另一标签注销、会话过期及网络断开。 |
| <a id="c03"></a>C03 · 高 · Chrome + 两个独立 SQLite 数据源，AI 响应使用固定有效文档 | A、B 两个表分别绑定两个数据源，B 翻至第二页显示 Beta。仅修改 A 的每页数量，B 重置到 Alpha 并重新请求。草稿到草稿再次只改 A，仍向 A、B 各发一个预览请求且 B 回第一页。这直接解释了未修改内容也被替换的现象。 | [整个运行时 React key](../../../src/app/community/workspaces/workspaces-page.tsx#L276)、[全量查询参与 key](../../../src/app/community/workspaces/runtime/workspace-filter-state.ts#L21)、[整文档预览作用域](../../../src/app/community/workspaces/runtime/workspace-components.tsx#L44)。按组件查询、关联详情、共享控件等真实依赖重置状态与失效缓存。验收要让 B 保留筛选、排序、页码，且无新的 B 请求，同时 A 展示新结果；改变共享绑定时受影响组件仍须重查。 |
| <a id="c04"></a>C04 · 中高 · Chrome 非 localhost HTTP 域名 | 普通 HTTP 自部署主机名下，点击「添加模型」以及配置完关系后「确认添加关系」均抛出 `crypto.randomUUID is not a function`，模型行数不变，关系不能保存。通过 Chrome DNS 映射到临时本机服务复现，两处是真实点击，HTTPS 和 localhost 不受此条件影响。 | [模型行标识](../../../src/app/community/ai/settings/use-ai-provider-settings.ts#L104)、[关系标识](../../../src/app/community/datasources/source-relations.tsx#L51)。为可编辑行使用稳定局部键，为持久关系使用兼容目标部署环境的 UUID 产生方式。用同样的非本机 HTTP 来源验证新增模型、添加/保存关系。 |
| <a id="c05"></a>C05 · 中 · Chrome + 真实 SQLite | 新建连接请求等待返回期间，表单还能修改。输入下一条连接名后，前一请求返回会把新输入清空。请求提交时选择的连接确实已经创建。 | [成功回调清字段](../../../src/app/community/datasources/source-page.tsx#L47)、[表单](../../../src/app/community/datasources/source-page.tsx#L123)、[驻留的禁用范围](../../../src/app/community/datasources/source-page.tsx#L215)。提交期间锁定本次表单，或只清仍匹配提交快照的字段。覆盖慢成功、慢失败及用户编辑不同字段。 |
| <a id="c06"></a>C06 · 中 · Chrome 离线切换 + SQLite | 离线时按「测试并添加」进入「正在连接…」，可离开页面，恢复网络后连接在后台创建，页面没有说明写操作在排队。另一次登录后首次离线进入 AI 设置，始终显示「正在读取配置…」，恢复网络后才完成。 | [连接 mutation](../../../src/app/community/datasources/source-page.tsx#L47)、[状态文案](../../../src/app/community/datasources/source-page.tsx#L215)、[AI 设置加载分支](../../../src/app/community/ai/settings/ai-settings-page.tsx#L32)、[已处理 paused 的运行时](../../../src/app/community/workspaces/runtime/workspace-query-content.tsx#L40)。离线写入应当有清晰的状态和重试/离开语义，区分正在发送、等待网络与已失败；只读页能说明断网。测试离线提交、切页、恢复和真正发送的次数。 |
| <a id="c07"></a>C07 · 中 · Chrome + 真实 SQLite | 三个输入未受现有离开保护覆盖：已保存工作台的未发送 AI 指令，切换页面返回后为空；正在填写的数据库连接名，同样被清空；数据源说明已有「未保存」提示，刷新却不触发 beforeunload，重新打开说明为空。三次操作确认框均为 0。上轮设置页问题不计入。 | [指令局部状态](../../../src/app/community/workspaces/ai-sidebar.tsx#L96)、[工作台 dirty 的计算](../../../src/app/community/workspaces/use-workspace-draft.ts#L16)、[数据源 dirty/连接字段](../../../src/app/community/datasources/source-page.tsx#L20)、[壳层守卫](../../../src/app/community/community-app.tsx#L45)。按实际用户输入上报离开确认并复用浏览器刷新守卫。确认取消后输入还在；确认离开能放弃；原样改回免提示；勿将数据库密码存入浏览器持久存储。 |
| <a id="c08"></a>C08 · 中 · Chrome | 已保存工作台打开时地址仍是 /community，刷新显示「我的工作台」目录。页面内切换数据源、设置也只更改内存状态，浏览器历史无法表达这些位置。 | [前端路由](../../../src/app/router.tsx#L6)、[section、selection 的初始值](../../../src/app/community/community-app.tsx#L39)。把可恢复的位置和资源 ID 作为路由；从 ID 读取相应资源。验收直达、刷新、前进/后退及已删除资源，同时保留草稿守卫。 |
| <a id="c09"></a>C09 · 中 · Chrome + 真实 CSV | 依次预览 orders.csv 和 customers.csv，中间未手动改名，界面保留首个文件派生的默认名称 orders。最终创建的数据源确实名为 orders，实际只有第二次选择对应的 customers 表。 | [文件预览命名](../../../src/app/community/datasources/file-import-dialog.tsx#L88)、[手动编辑名称](../../../src/app/community/datasources/file-import-dialog.tsx#L192)。区分自动建议的名称和用户手写名称。换文件时自动名称跟随输入，手写名称保留；覆盖多文件和重选。 |
| <a id="c10"></a>C10 · 中低 · Chrome + 真实 SQLite | 正好 3 条、页长正好 3，第一页允许「下一页」，点击得到空页，再点上一页才回到正确结果。 | [分页按钮](../../../src/app/community/workspaces/runtime/workspace-query-content.tsx#L179)、[行数来源](../../../src/app/community/workspaces/runtime/workspace-runtime-components.tsx#L120)。由服务端返回可靠的 hasMore 或游标，保留结果限制。覆盖 0、少一条、精确一页和多一条。 |
| <a id="c11"></a>C11 · 中低 · Chrome + 独立目录规模合成样本 | 目录一次挂载所有行，每行包含控件与操作。构造 50/500 份有效摘要等价展示数据，main 区域分别出现 1,686/16,536 个 DOM 元素。每个规模运行三次，从收到目录 HTTP 响应头到完成渲染并经过两次 rAF 分别约 34–41/119–125 ms。此处评估展示层规模，试验没有测量服务端解析时间或 React 组件实际 CPU。 | [目录即时过滤与全量映射](../../../src/app/community/workspaces/workspace-catalog.tsx#L20)、[逐行操作](../../../src/app/community/workspaces/workspace-catalog.tsx#L82)。目录保留总数、搜索和筛选，同时分页或限制挂载到可见范围。用同一数据集校验可访问性与 DOM 上限；另行记录真实用户规模。 |
| <a id="c12"></a>C12 · 低 · Chrome + 请求记录 | 旧版已保存工作台默认展开 AI，v2 默认收起；v2 在面板关闭的冷入口仍请求提供商列表。使用模式应默认关闭，查看业务数据无需首先加载编辑器配置。 | [初始模式](../../../src/app/community/workspaces/workspaces-page.tsx#L95)、[按版本决定折叠](../../../src/app/community/workspaces/workspaces-page.tsx#L106)、[隐藏但保持挂载](../../../src/components/workspace/workspace-split-view.tsx#L92)。两种已保存版本都从使用模式进入；首次展开再读取提供商，折叠重开保留已输入的指令。 |
| <a id="c13"></a>C13 · 低 · Chrome + 列表 503 注入 | 数据源目录明确提示「读取失败，请重试。」，实际页面没有重试按钮；网络恢复后用户只能切页或刷新。工作台目录和数据源详情提供重试，同一入口体系的恢复能力不一致。 | [数据源列表错误分支](../../../src/app/community/datasources/source-page.tsx#L95)、[结构读取重试](../../../src/app/community/datasources/source-metadata.tsx#L120)。目录提供本地 refetch 并保留连接表单输入；503 恢复 200 后原页可继续。 |
| <a id="c14"></a>C14 · 低 · 已核对读写代码 | 侧栏标签是「最近使用」，取工作台列表前四条；列表按 updated_at 排序，打开工作台没有记录访问。经常使用但较早保存的工作台不会据此出现在最近使用中。 | [侧栏前四条](../../../src/app/community/layout/community-sidebar.tsx#L42)、[工作台列表排序](../../../server/workspaces/store.ts#L31)。若产品要的是最近修改则更名；若保留「最近使用」则验收打开旧工作台会更新访问顺序，且不影响文档修改时间。 |

独立 QA 对 C03 的复验使用两份可区分的物理 SQLite 文件。B 表翻到第二页（B-Beta），仅修改 A 的 limit 后变为 B-Alpha。连续两轮均观测到 B 发出 offset=0 的预览。第二轮发生于同一草稿内。

## 职责与性能旁证

- 设置保存的 PUT 已返回最新的完整提供商列表，客户端先写入缓存，紧接着失效同一条查询并在页面进行 GET。本地正常保存观察到 PUT、GET 各一次。若产品确需跨设备即时同步，应定义同步时机；在当前语义下可取消由本次响应已满足的额外重读。单独作为开销证据，未观测到数据错误。[写入与失效](../../../src/app/community/ai/settings/use-ai-provider-settings.ts#L62) ·
- 连接页同时保存多个来源的说明草稿、组装三种引擎的连接参数、处理列表、导入及选中页切换。第 5、6、7 项描述了具体状态错误。单独让连接表单拥有提交快照/在途状态，由来源列表和壳层分别负责目录、导航即可。拆分应以这些验收为准。[连接页](../../../src/app/community/datasources/source-page.tsx#L14)
- 工作台保留会话/文档、服务端查询和显示组件的分工有实际作用。回归重点是表与共享控件各自的状态边界。修复整树 key 需要核对同组件换数据源、改查询、改控件类型和绑定计数卡的失效规则，单纯套 memo 无法阻止重新挂载。[工作台作用域](../../../src/app/community/workspaces/runtime/workspace-components.tsx#L44)

## 覆盖、成立的控制与限制

| 范围 | 本轮核查 |
| --- | --- |
| 会话、布局、历史 | 登录、认证失效、点击退出、导航、浏览器刷新、两种文档的 AI 面板。401 服务端拒绝在 Chrome 核实；无权限绕过结论。 |
| 工作台目录和编辑 | 冷入口请求、规模、已保存与草稿、未发指令、跨数据源查询/页码、错误显示及新工作台重复创建。同一草稿连续两次局部更新已操作。慢查询、详情焦点和所有浏览器型号未做全矩阵测试。 |
| 数据源、结构与文件 | SQLite 新建和刷新、在途编辑、离线后恢复、失败重试、说明草稿、文件重选和 CSV 入库、数据库关系添加。观察到结构详情会区别初次失败和旧数据显示、文件弹窗会锁住预览中控件；多工作表 Excel、外键冲突数值、PostgreSQL/MySQL 由其他专项或既有测试覆盖，本角色本轮未实测。 |
| AI 设置和客户端 | 提供商列表读取、保存、离线、模型添加及模型配置在折叠面板的取数时机。实际模型、付费服务、跨组织权限均未调用。客户端工作台行请求带 AbortSignal，且响应行容器有基础形状检查。 |
| 证据与边界 | 浏览器使用独立临时 SQLite、已构建前端和本地 Chrome。双数据源使用两个独立连接 ID 指向同一合成表文件。丢回复、模型文档以及部分失败响应采用测试夹具，其余注明真实数据路径处核对了真实响应或持久 ID。旧审查中的 v1 预览端点和通用 HTTP 解码缺陷未重复计数。未改源码，未重新跑全量 lint、类型、构建或全套浏览器测试。 |
