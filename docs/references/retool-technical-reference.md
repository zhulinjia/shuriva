# Retool 技术参考与业务组件清单

资料核对日期为 **2026 年 12 月 11 日**。本文面向需要为 Shuriva 设计工作台和组件扩展接口的产品与工程人员。技术说明依据 Retool 公开文档，组件数按官方目录条目统计，订单案例是本文的设计示例。

**Retool 有两套值得分别研究的 Web 技术。** 要看 AI 怎样生成工作台，读新版 **Apps / App Builder**，它生成可编辑的 React 前端和 TypeScript 后端函数。要看指标、表格、筛选器怎样定义属性和事件，读 **Classic apps**，它有可逐项查阅的预置组件目录。**Retool Mobile** 另有面向 iOS 和 Android 的组件目录。[两代 Web 架构对照](https://docs.retool.com/build/apps/concepts/classic-app-comparison) · [移动端运行方式](https://docs.retool.com/mobile/concepts/retool-mobile-app)

| 你想了解什么 | 直接阅读 |
| --- | --- |
| 用自己的账号实际体验 AI 生成 | [体验入口与官方实验](#体验入口与官方实验) |
| 看 AI 产出什么、数据在哪里执行、发布前检查什么 | [构建与运行架构](#构建与运行架构) |
| 看新版有哪些可验证的组件与业务示例 | [新版可以生成哪些业务界面](#新版可以生成哪些业务界面) |
| 找 KPI、订单明细、客户详情、告警、审批等业务需求对应的组件 | [按业务场景找组件](#按业务场景找组件) |
| 查某个英文组件是否在预置目录里 | [经典 Web 组件全表](#经典-web-组件全表) · [移动端组件全表](#移动端组件全表) |
| 看开发者怎样扩展组件，以及 Shuriva 可以借鉴什么 | [扩展与二次开发](#扩展与二次开发) · [订单筛选与阈值告警实例](#订单筛选与阈值告警实例) |

## 体验入口与官方实验

| 入口 | 可以实际观察什么 |
| --- | --- |
| [Retool 登录或注册](https://login.retool.com) · [新版快速开始](https://docs.retool.com/build/apps/quickstart) | 在已启用 App Builder 的组织中，从首页选择 **Create → App**，输入业务需求，观察预览，再选中一个元素要求局部修改。也可以直接使用官方 starter prompt。 |
| [营收工作台实验](https://docs.retool.com/education/labs/fundamentals/retool-app-builder) | 官方提供 CSV 和操作步骤。可以看同一批营收数据怎样生成月度折线图、产品占比饼图和可编辑表格，再观察修改一条记录后图表如何变化。 |
| [订单管理模板](https://retool.com/templates/order-management-system) | 页面上的 **Generate this app in Retool** 可用订单管理需求开始生成。适合比较产品目录、订单历史、库存追踪怎样组合成一套应用。 |

## 构建与运行架构

| 技术问题 | 新版 Apps | 经典 Web 应用 |
| --- | --- | --- |
| 应用以什么形式保存和维护 | React 19 与 TypeScript 源码。Chat 描述改动，Code 查看和编辑，预览中可选中元素缩小修改范围。 | ToolScript 描述预置组件树。开发者在画布布局，在 Inspector 配属性，并编写查询和转换逻辑。 |
| 组件与布局从哪里来 | shadcn/ui 提供通用界面，TanStack Table 处理表格，Recharts 绘图，Lucide 提供图标，Tailwind CSS 管主题，React Router 管多页导航。页面支持响应式布局。 | 预置控件放在 12 列网格上。页面可以加入 Drawer、Modal 等框架，也能插入可复用模块。 |
| 一个控件怎样影响另一个 | 用 React 的 props、state 和 hooks 传值。例如状态筛选变化后，列表和统计卡都用新的筛选参数请求数据。 | 组件、查询、变量公开状态。`{{ ordersQuery.data }}` 这类表达式建立响应式依赖。点击、选中行、查询成功等事件可配置后续动作。 |
| 数据逻辑在哪里 | 带类型参数的 TypeScript Function 在 Retool 后端运行，可以访问 Resource、组合多个查询、转换结果，并向前端返回结构化数据。 | 页面组织 Resource Query、JavaScript Query 和 Transformer。浏览器可编排查询和处理已返回的数据，访问外部数据库或 API 的请求由 Retool 通过 Resource 转发。 |
| 开发者怎样扩展 | 修改应用内的 React 组件、安装符合要求的 npm 包，或接入组织私有包。 | 组合已有组件与查询做成 Module，或者用 React 编写 Custom Component Library 并发布到组件面板。 |

以上分别对应 Retool 公开的编程模型、前端依赖和数据请求链路。[两代应用对照](https://docs.retool.com/build/apps/concepts/classic-app-comparison) · [生成代码与基础库](https://docs.retool.com/build/apps/concepts/code-quality) · [Resource 请求生命周期](https://docs.retool.com/data-sources/concepts/intro) · [经典事件处理](https://docs.retool.com/classic-apps/guides/interaction-navigation/event-handlers)

### 从一句需求到已发布的工作台

1. **选数据。** 管理员将数据库、API 或存储连接配置为 Resource。一个应用能使用多个 Resource。创建者可以在 Chat 里用 `@` 指定连接，或者让 Agent 检查自己有 Edit 权限的资源 Schema。每个资源环境保存各自的连接配置，例如测试库和生产库。[资源与环境](https://docs.retool.com/build/apps/concepts/data)
2. **生成前后端。** Agent 写 React 页面和后端函数，预览实时更新。Chat 可针对整页或选中元素，Code 可人工修改文件。若只需调整字号、间距或控件外观，可以直接使用 Design 面板。[App Builder 界面](https://docs.retool.com/build/apps/concepts/app-builder) · [可视化修改](https://docs.retool.com/build/apps/guides/create/visual-edits)
3. **检查数据行为。** 在 Data 中查看应用使用的资源和函数。Function Playground 可输入样例参数、查看代码或控制流、运行函数并检查输出。例如给订单查询传入一个没有匹配项的状态，验证返回的空列表和计数。[函数调试](https://docs.retool.com/build/apps/guides/create/data)
4. **验证和发布。** 构建器持续做 TypeScript 检查，保存和发布时会检查危险的查询构造、非法导入及参数错误。发布流程检查冲突以及当前设置要求的函数审批。可以标记发行版本，也可以将历史版本恢复到编辑线程，复核后重新发布。[代码校验](https://docs.retool.com/build/apps/concepts/code-quality) · [发布与恢复](https://docs.retool.com/build/apps/guides/publishing)
5. **日常运行。** 业务用户打开已发布版本，React 处理交互，函数访问选定环境的资源。一般查询、筛选、翻页无需调用大模型。应用显式使用 AI Resource Query 时，该操作才会向模型发送相应数据。[AI 数据流](https://docs.retool.com/build/apps/concepts/security)

### 数据、权限与部署边界

| 边界 | 具体行为及工程含义 |
| --- | --- |
| 凭证与参数 | Resource 保存连接和认证配置。新版函数通过有类型的客户端调用 Resource，原始凭证对应用代码不可见。经典 SQL 查询默认使用预处理语句绑定值。动态表名和列名通常需要预先设计查询。 [新版数据访问](https://docs.retool.com/build/apps/concepts/code-quality) · [经典 SQL 参数绑定](https://docs.retool.com/queries/concepts/prepared-statements) |
| 构建权限与使用权限 | 组织可通过权限组授予应用和资源 Use、Edit、Own。Agent 构建时须有对应资源的 Edit 权限。用户运行函数时须有目标环境的资源 Use 权限。订单的行范围和字段可见性仍需检查实际查询与上游数据源的授权设计。 [对象权限](https://docs.retool.com/permissions/concepts/object-permissions) · [资源环境与执行权限](https://docs.retool.com/build/apps/concepts/data) |
| AI 可以看到什么 | 官方列出的构建期上下文包括资源 Schema、函数输出、源码与依赖元数据。只读函数可自动运行。可能修改数据的函数默认有人工确认。Cloud 的自动批准受组织设置约束。审批发生在构建期，发布后仍按调用者的资源权限执行。 [App 安全与数据处理](https://docs.retool.com/build/apps/concepts/security) |
| 页面告警和后台任务 | 网页上的 Alert 呈现当前状态。需要无人打开工作台也能运行的通知、同步或 ETL，可配置 Workflow，通过定时任务、Webhook 或应用函数触发。 [Workflows 执行模型](https://docs.retool.com/workflows/concepts/intro) · [函数能力](https://docs.retool.com/build/apps/concepts/data) |
| 云端与自托管 | 可在 Retool Cloud 或自有基础设施运行。自托管版的 API 服务承担应用、权限和资源连接等工作。启用新版构建器还需配置相应的执行服务、Agent 沙箱、Git 服务、对象存储和入口。发布应用的 ZIP 用于 Retool 实例间迁移，运行依赖平台服务。 [自托管架构](https://docs.retool.com/self-hosted/self-managed/concepts/architecture) · [导出与运行依赖](https://retool.com/resources/retool-new-app-builder-what-changes) |
| 源码与迁移 | 除浏览器外，团队可用 CLI 在本地编写、检查、推送和发布，或通过 MCP 让外部助手访问 Retool 工具。经典应用转换会创建新应用，文档列有 Agent Chat、文件输入等转换限制，迁移时需复测实际用例。 [构建入口能力矩阵](https://docs.retool.com/build/apps/reference/feature-support) · [经典应用转换指南](https://docs.retool.com/build/apps/guides/create/convert-classic-apps) |

## 新版可以生成哪些业务界面

新版的公开资料给出了基础库、可运行的教学实验和可提交给 Agent 的业务需求示例。评估组件覆盖率时，这三种证据回答的问题不同。[新版架构](https://docs.retool.com/build/apps/concepts/classic-app-comparison)

| 证据 | 公开资料具体覆盖什么 | 怎么用来评估 |
| --- | --- | --- |
| 平台明确提供的基础能力 | 通用 UI、表格、图表、图标、主题、多页导航分别有标准依赖。 | 可以检查生成源码使用了哪个库，以及组件怎样接收数据、暴露交互、遵循主题。[前端库与代码约束](https://docs.retool.com/build/apps/concepts/code-quality) |
| 有步骤可复做的业务组件组合 | 营收实验把月度趋势折线图、按产品汇总的饼图、可编辑数据表连到同一套数据。 | 按教程改一行营收数字并核对图表，能检验查询、写入和可视化是否贯通。[营收工作台实验](https://docs.retool.com/education/labs/fundamentals/retool-app-builder) |
| 官方给出的生成需求示例 | 异常订单复核表、模型结果标注台、客服检索与退款确认、部署记录与行操作、客户健康面板、折扣审批工作台。 | 这些是快速开始里的示例提示词。实际生成哪些字段、组件和后端函数，取决于提示、接入的资源和权限。[官方示例需求](https://docs.retool.com/build/apps/quickstart) |

例如，业务方问“有没有审批组件”，在经典目录里可以准确指出 Form、Wizard 和 Button。在新版里，可以要求生成待审批列表、拒绝原因表单和二次审批逻辑，并逐条验证审批人身份、状态变化和写入结果。两者的验收单位分别是组件契约和生成后的业务流程。[经典表单目录](https://docs.retool.com/classic-apps/reference/components/containers-forms/) · [新版审批示例](https://docs.retool.com/build/apps/quickstart)

## 按业务场景找组件

下表先回答“能搭什么”。英文名对应经典组件，括号中的框架、查询或工作流说明还要接哪一层。新版可以按相同业务需求生成 React 页面。官方营收实验中实际展示了折线图、饼图、表格编辑与数据更新。[经典组件目录](https://docs.retool.com/classic-apps/reference/components) · [新版营收实验](https://docs.retool.com/education/labs/fundamentals/retool-app-builder)

| 业务任务 | 经典 Web 的组合方式 | 业务逻辑落点 |
| --- | --- | --- |
| 待处理数、营收、环比等 KPI | Statistic，需要走势图时配 Sparkline | 查询返回主值和对照值，Statistic 展示数值与可选的趋势标记。金额、计数、环比各自需要明确计算口径。[Statistic 属性与事件](https://docs.retool.com/classic-apps/reference/components/statistic) |
| 订单查询和异常排查 | Table、Filter、Select、Date Range | Filter 可绑定到指定 Table，支持规则及 AND/OR 分组。启用服务端分页时，要在资源查询里实现筛选和总数统计。[筛选行为](https://docs.retool.com/classic-apps/guides/data/table/filters) · [服务端分页](https://docs.retool.com/classic-apps/guides/data/table/pagination) |
| 客户、订单、订阅详情 | Table 选中行 → Drawer 或 Modal → Key Value、Tags、Event List | 选中行提供记录标识，详情可绑定当前记录或单独查询。Drawer 和 Modal 归在 Frame 目录。[表格行交互](https://docs.retool.com/classic-apps/guides/data/table/rows) · [Frame 目录](https://docs.retool.com/classic-apps/reference/frames) |
| 趋势、结构、转化漏斗 | Line Chart、Pie Chart、Stacked Bar Chart、Funnel Chart 等 | 查询按时间、类别或转化阶段聚合，图表将结果映射为坐标、系列和标签。[图表目录](https://docs.retool.com/classic-apps/reference/components/charts/) |
| 资料维护、审批表单 | Form、JSON Schema Form、Wizard、Button。需要行内编辑时可用 Table | 表单负责收集与校验输入，提交事件触发写查询。多阶段审批的流转、身份校验和审批历史需要业务数据与执行逻辑。[表单与容器](https://docs.retool.com/classic-apps/reference/components/containers-forms/) · [事件处理](https://docs.retool.com/classic-apps/guides/interaction-navigation/event-handlers) |
| 库存阈值、逾期提示 | Statistic、Alert、Status。可封装成 Module | 由业务配置定义阈值与比较条件，查询提供当前值。后台定时提醒再接 Workflow。[展示组件](https://docs.retool.com/classic-apps/reference/components/presentation/) · [模块复用](https://docs.retool.com/classic-apps/guides/layout-structure/modules) |
| 排期、工单进展与材料审阅 | Calendar、Timeline、Event List、Comment Thread、PDF、Bounding Box | Calendar 展示日程，Timeline 适合有起止时间的甘特图，Event List 适合按事件查看记录。文档、图片标注和讨论可绑定同一业务记录。[展示目录](https://docs.retool.com/classic-apps/reference/components/presentation/) · [专用输入目录](https://docs.retool.com/classic-apps/reference/components/special-inputs/) |
| 外勤盘点、签收 | Mobile 的 Scanner、Image Input、Signature、NFC Reader、List Collection | 扫码定位记录、拍照或签名采集凭证。原生移动端的离线读取和写入队列需要单独配置，重连时需处理多人改动冲突。[移动组件](https://docs.retool.com/mobile/reference/components) · [离线模式](https://docs.retool.com/mobile/guides/offline-functionality/offline-mode) |

## 经典 Web 组件全表

官方索引在 14 个常规分类中列出 **127 项**，另外有 **8 个 Legacy 条目**。下表保留官方英文名，方便在编辑器和参考手册中搜索。统计单位是目录条目，包含基础输入、业务展示与第三方集成。同名历史版本单列。每行末尾的链接可查该组的属性、方法和事件。[经典 Web 总目录](https://docs.retool.com/classic-apps/reference/components)

| 分类与数量 | 官方组件名 | 常见用途与参考 |
| --- | --- | --- |
| 数据 · 5 | Table、Filter、Key Value、JSON Explorer、Reorderable List | 明细表、条件编辑器、记录详情、结构化响应查看、人工调整顺序。[Data](https://docs.retool.com/classic-apps/reference/components/data/) |
| 图表 · 15 | Line Chart、Sparkline、Bar Chart、Stacked Bar Chart、Mixed Chart、Pie Chart、Funnel Chart、Waterfall Chart、Scatter Chart、Bubble Chart、Heat Map、Sankey Chart、Sunburst Chart、Treemap、Plotly JSON Chart | 趋势、占比、漏斗、贡献变化、相关性、流向与层级分布。需要自定义图形规范时可查 Plotly JSON Chart。[Charts](https://docs.retool.com/classic-apps/reference/components/charts/) |
| 展示 · 22 | Statistic、Alert、Status、Tags、Progress Bar、Progress Circle、Calendar、Timeline、Event List、Avatar、Avatar Group、Image、Circular Image、Image Grid、Icon、Icon Text、Text、PDF、Video、QR Code、Divider、Spacer | 指标与告警、进度、日程、事件记录、身份、附件和内容排版。[Presentation](https://docs.retool.com/classic-apps/reference/components/presentation/) |
| 重复展示 · 3 | List View、Container List View、Grid View | 将同一组控件按记录重复渲染，用于客户卡片、商品网格、待办列表。[Repeatables](https://docs.retool.com/classic-apps/reference/components/repeatables/) |
| 容器与表单 · 9 | Container、Collapsible Container、Stack、Tabbed Container、Stepped Container、Link Card、Form、JSON Schema Form、Wizard | 折叠、页签、多步录入、动态字段和分支向导。[Containers and forms](https://docs.retool.com/classic-apps/reference/components/containers-forms/) |
| 选择输入 · 12 | Select、Multiselect、Listbox、Multiselect Listbox、Radio Group、Segmented Control、Checkbox、Checkbox Group、Checkbox Tree、Cascader、Switch、Switch Group | 状态筛选、多选标签、层级分类及布尔开关。[Select inputs](https://docs.retool.com/classic-apps/reference/components/select-inputs/) |
| 日期时间 · 8 | Date、Date Time、Date Range、Time、Calendar Input、Day、Month、Year | 查询时间窗口、预约、月份与年份录入。Calendar Input 选日期，展示类 Calendar 显示事件。[Date and time inputs](https://docs.retool.com/classic-apps/reference/components/date-time-inputs/) |
| 数值输入 · 8 | Number Input、Editable Number、Currency、Percent、Range Slider、Slider、Rating、Phone Number Input | 金额、百分比、范围、评分和电话号码输入。[Number inputs](https://docs.retool.com/classic-apps/reference/components/number-inputs/) |
| 文本输入 · 9 | Text Input、Text Area、Editable Text、Editable Text Area、Email、Password、URL、Rich Text Editor、JSON Editor | 单行、多行、点击编辑、富文本及结构化数据编辑。[Text inputs](https://docs.retool.com/classic-apps/reference/components/text-inputs/) |
| 专用输入 · 13 | File Input、File Button、File Dropzone、Scanner、Signature、Microphone、Timer、Color Input、Annotated Text、Bounding Box、Comment Thread、LLM Chat、Agent Chat | 文件、扫码、签名、音频、标注、评论和对话。目录将 Agent Chat 标为 Beta。[Special inputs](https://docs.retool.com/classic-apps/reference/components/special-inputs/) |
| 按钮与链接 · 10 | Button、Outline Button、Close Button、Button Group、Dropdown Button、Split Button、Toggle Button、Link、Toggle Link、Link List | 提交、关闭、主次操作、菜单和跳转。[Buttons](https://docs.retool.com/classic-apps/reference/components/buttons/) |
| 导航 · 6 | Navigation、Breadcrumbs、Tabs、Steps、Pagination、Page Input | 主导航、面包屑、标签页、步骤及翻页。[Navigation 分类](https://docs.retool.com/classic-apps/reference/components#navigation) |
| 第三方集成 · 5 | AuthLogin、Looker、Mapbox Map、Stripe Card Form、Tableau | 资源身份认证、BI 嵌入、地图与收款信息录入。[Integrations](https://docs.retool.com/classic-apps/reference/components/integrations/) |
| 自定义嵌入 · 2 | HTML、IFrame | 在页面中放置自定义标记或嵌入网页。开发者发布 React 组件库另有专门机制。[Custom](https://docs.retool.com/classic-apps/reference/components/custom/) |
| Legacy · 另计 8 | Alert、Button Group、Cascader、Chart、Legacy Checkbox Tree、Custom Component、Key Value、List View | 维护旧应用时按历史条目查 API。其中多个条目与常规目录同名。[Legacy](https://docs.retool.com/classic-apps/reference/components#legacy) |

**另查 Frame、Module 和模板。** Frame 参考目录列出 Drawer、Modal、Sidebar、Split Pane，可分别承载侧滑详情、弹窗、侧边栏和可调整宽度的双栏。Module 可复用组件和查询的组合，而“订单管理系统”是整套应用模板。这三层均在上表的组件统计范围之外。[Frame 目录](https://docs.retool.com/classic-apps/reference/frames) · [Module 指南](https://docs.retool.com/classic-apps/guides/layout-structure/modules) · [订单模板](https://retool.com/templates/order-management-system)

## 移动端组件全表

Retool Mobile 的官方目录有 **6 类、46 项**。对仓储和外勤应用，最值得单独看的是设备采集和集合列表。新版 Web 生成响应式页面。若需要 NFC、工业扫码设备或离线写入队列，应按 Mobile 的设备和运行环境查支持情况。[Mobile 总目录](https://docs.retool.com/mobile/reference/components) · [移动运行环境](https://docs.retool.com/mobile/concepts/retool-mobile-app)

| 分类与数量 | 官方组件名 | 典型用途 |
| --- | --- | --- |
| 按钮 · 2 | Button、Fab | 普通操作、浮动主操作。[Buttons](https://docs.retool.com/mobile/reference/components/buttons/) |
| 表单 · 19 | Form、Text Input、Text Area、Number Input、Search Bar、Date Picker、Date Time Picker、File Input、Signature、Select、Multiselect、Segmented Control、Radio Group、Checkbox、Checkbox Group、Switch、Switch Group、Slider、Status | 现场录入、检索、签收与状态显示。[Forms](https://docs.retool.com/mobile/reference/components/forms/) |
| 布局 · 6 | Card、Container、Collapsible Container、Tabbed Menu、Divider、Spacer | 移动卡片、可折叠区域和分组导航。[Layout](https://docs.retool.com/mobile/reference/components/layout/) |
| 媒体与设备 · 13 | Chart、Map、Image、Image Input、Icon、Microphone、PDF Viewer、HTML、WebView、Scanner、NFC Reader、ProGlove、Zebra DataWedge | 图表、地图、拍照、录音、文档、网页、条码与专用硬件采集。[Media](https://docs.retool.com/mobile/reference/components/media/) |
| 展示模式 · 4 | Card Collection、List Collection、Custom Collection、Key Value | 卡片或列表展示多条记录，键值视图展示单条详情。[Patterns](https://docs.retool.com/mobile/reference/components/patterns/) |
| 文本 · 2 | Heading、Text | 标题和正文。移动端展示简单表格时，官方另有用 Text 渲染 Markdown 表格的指南。[Text](https://docs.retool.com/mobile/reference/components/text/) · [移动表格示例](https://docs.retool.com/mobile/guides/custom/table) |

## 扩展与二次开发

| 复用对象 | 开发者做什么 | 使用者得到什么 |
| --- | --- | --- |
| 经典 Module | 将筛选控件、统计卡、表格和相关查询放在一个模块里，对父应用公开数据或查询输入及输出。 | 在多个经典应用复用同一块业务界面，按实例绑定客户、门店等参数。[Module 接口](https://docs.retool.com/classic-apps/guides/layout-structure/modules) |
| 经典 Custom Component Library | 本地编写 React，通过 Retool TypeScript API 声明可在 Inspector 中配置的状态属性和事件。用开发模式预览，部署产生不可变版本，再为应用选定版本。官方要求具备管理员权限。此组件库适用于经典 Web。 | 业务搭建者可以从组件面板拖入自定义控件，绑定值、配置属性、连接事件。例如开发者提供“阈值告警卡”，搭建者填阈值并决定点击后打开哪张表。[开发与发布](https://docs.retool.com/classic-apps/guides/custom/custom-component-libraries/) · [TypeScript API](https://docs.retool.com/classic-apps/guides/custom/custom-component-libraries/typescript-api) |
| 新版 React 组件或 npm 包 | 在应用源码中定义组件并用 props 传值，或将团队组件发布到 npm。公共包受许可证及版本发布时间限制。Enterprise 可配置私有 npm registry。 | 同一组件可以接受不同的显示文案、阈值及回调，团队可通过包版本维护实现。[第三方包与私有仓库](https://docs.retool.com/build/apps/guides/create/packages) |
| 新版共享函数 Packages | 经 Retool 开通该功能的 Enterprise 组织，可以把函数提升到有权限和版本的 Package，发布后供多个应用导入。 | 多个界面可复用同一个业务计算口径，已有应用保留已安装版本。这一机制面向后端函数。[共享函数指南与开通条件](https://docs.retool.com/build/apps/guides/reusable-packages) |

## 订单筛选与阈值告警实例

**需求示例**　运营人员选择门店和订单状态后，同时看到匹配总数和订单明细。每页显示 20 条，总数超过 10 时提示“需要处理”。经典 Web 可用 Statistic、Table、Select、Alert 实现。新版可用 React 状态、后端函数和表格组件实现。下面的参数名是示意，业务口径在两种实现中一致。[Statistic](https://docs.retool.com/classic-apps/reference/components/statistic) · [表格分页](https://docs.retool.com/classic-apps/guides/data/table/pagination) · [新版函数](https://docs.retool.com/build/apps/concepts/data)

| 交互 | 如何连接 | 期望结果 |
| --- | --- | --- |
| 改变门店或状态 | 定义共享条件 `storeId`、`status`。计数和列表在相同的授权范围内使用相同条件。列表额外接收页大小、排序和页码。条件变化后回到第一页。 | 有 26 条匹配记录时，卡片显示 26，第一页显示 20 条。 |
| 翻到第二页 | 翻页只改变明细的分页参数。统计查询直接计算匹配总数。 | 第二页显示 6 条，卡片仍为 26。 |
| 跨过告警阈值 | 展示层接收查询返回的 `count` 与配置的 `threshold`，按本例约定执行严格大于比较。 | 计数 11 显示“需要处理”，10 恢复普通状态，0 显示零值。查询失败时提示错误，避免把未知结果显示成 0。 |
| 查看详情或持续通知 | 行选择传递订单 ID，打开 Drawer 并查询该记录。若需在下班后主动通知值班人，另设定时 Workflow 并定义通知去重规则。 | 操作人员能从当天的异常数量追到具体订单，后台通知也有独立触发条件。 |

**对 Shuriva 的直接意义。** 经典 Retool 给出了成熟的组件接口范例，新版给出了生成、预览、检查和发布的工作流范例。Shuriva 已有的 `count`、`filtersFrom` 和 `threshold-alert` 正好能验证这两层如何协作。对组件贡献者，扩展契约应说清楚能收到什么查询结果、哪些属性可配置、哪些事件可发出。对工作台使用者，最直观的验收是改一次筛选，指标和明细同时更新，翻页后总数保持一致。[Shuriva 工作台生成架构及扩展示例](../architecture/workspace-generation-architecture.md)
