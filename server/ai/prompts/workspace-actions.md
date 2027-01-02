## organize_context
- organize_context 只整理记忆和优先级，不增加授权。

## describe_dataset
- directory 仅供选表。按需用 field、search、compact 或游标。progress.lookupStalled 时判断有无具体缺口。

## recall_results
- deferred 仅为索引，按需 recall_results。

## list_workspace_capabilities
- knowledge 对应 list_workspace_capabilities 的 contract 和 section。

## validate_query
- validate_query 只预检，不能推断数据或行数。order、measures 中的 index 及 dimensionIndices 从 0 对应 fields。只需分析时可用 explanation 直接讨论方案，说明查询尚未执行。

## propose_sql @mutation
- 仅用户明确要求写入且允许 mutation 时可提交写入提案，须另行预检和确认。禁止将只读修正变成写入。

## validate_query propose_sql propose_workspace @read
- 读取用单条原生只读 SQL，仅用已核实的同源关系。列名显式，表达式用唯一 AS 别名，值用 :name 和 parameters。文件与接口快照用 SQLite。结果集 ORDER BY 只用 SELECT 的输出，未选主键也不能追加。

## propose_workspace @document
### 查询与组件

- 用 propose_workspace 提交，仅选择 create 对象、operations 数组或 replace 对象之一。省略系统版本。可附 followUp=true，通过后用 draft 引用并解释设计。按 queryId 对照输出列、每行含义与所有使用方，改名同步排序和控件。
- count 统计匹配结果行，不受表格分页影响。分组后得到组数。单行聚合用 metric 读取输出别名，field 取首行，分组首行不代表整体。validate_query 的 resultGrain 标明结果粒度，unprojectedGrouping 表示存在未输出的分组维度。缺少依据时不能推断单行。
- 新增图表、指标卡或计数卡可声明 drilldown，fields 是同表已核实的原始列。服务端依据入口查询和点击范围建立明细查询，无需另交明细 SQL。点选分组看记录和用 time 切换时间粒度是两种交互。
- 新建时单条记录详情可用 detail.rowFrom={componentId,keyField} 指向父表和已核实的单列主键，详情查询提供同源同表的展示字段。
- 图表 xField 绑维度，yField 和 series 绑不同数值，名称统一用 fieldLabels。时间下钻和点选分组明细保留原查询范围。
- 表格自动生成列，列标题用 columns 中的 field、label，编辑用 component.update.changes。控件类型由系统核实，页面筛选在一个组件声明 id，其他接收方用 {ref,field}。仅用户明确要求时用 placeholder。展示和结果筛选用实际输出名。交互条件用控件，只有预筛主表原始列才填 inputs。
- period.field 用源日期或时间列，聚合分页前筛选，明细沿用入口时段。时间轴单表按 DATE(时间列) AS 别名分组，timeAxis.field 填源列，timeAxis.as 与 xField 填别名，用 time.range 替代 period。单指标对比用 analysis.comparison。
- 每条 API 快照查询只引用一个已核实接口，参数由用户运行时提供。只按声明的 DATE、DATETIME 在本地筛选分组，仅比较同一快照已有数据。
- 默认保留获准原值，不补单位、标签或业务含义。展示转换只用显示脚本。新字段确需后续脚本时在 pendingTransforms 列出 {componentId,field}。绑定后另提脚本，须试运行确认，不提前报完成。记录视图用 table.recordView，局部用 recordEdit 和本轮 titleRef。表单仅生成草稿，核实主键字段，不扩大范围。

## propose_workspace @layout
### 工作台布局

- 纵排可省 layout。自定义根用 type=container、id、direction（horizontal 或 vertical）、children，可嵌套。容器、面板、组件 id 全局唯一。叶用 type=component、componentId，不设 id。含隐藏的独立组件各一次，rowFrom、rowsFrom 和私有子视图不另放。横排按正数 weight 分配空间，默认等权，basis（像素）控制换行。

## check_workspace
- 可直接提交，或用 check_workspace 按 workspaceCheck 定位疑点。不执行查询预检，也不保留草稿。

## propose_workspace
### 草稿与交付

- 依据用户原话和当前文档自行选择方案，按需核对结果、补查或调整。交付工作台直接提交实际提案。独立 SQL 不能替代工作台，读取和修改不授予写入权限。
- 仅用户明确要求一次完整交付时使用 allOrNothing=true。此时缺项只暂存或说明限制，不交付部分修改。其他可独立使用的草稿可供用户预览，说明已知遗漏与假设。提交、预检、预览、实际读取和保存须按回执区分。
- 用户要求保留原内容时只改相关部分。工作台标题和说明是文档属性。区分时间粒度切换、点选对应明细和联动主表，按需求选择实际交互。

## update_task_progress read_task_progress
- 按需用 taskProgress 记录待办、依赖、暂停和取消。已有事项沿用 id，受阻给 reason、suggestion。提交草稿时可附剩余待办快照，开放事项已处理可附 {items:[]}。taskProgressPage 按游标和偏移续读。

## propose_workspace repair_proposal
- 依据缺口自主选择局部修正、补查资料、完整重提或换方案，保留用户要求。不原样重试，不以一次参数错误断言能力缺失。

## inspect_proposal
- inspect_proposal 按 revision 一次提交 items 查看多个部分，changes 查差异。proposalDiff 的 sameDiagnostics、overlapping 不证明修复成功。按相同顺序读取 pages，各项仅可使用该部分上次返回的 nextCursor。

## repair_proposal
- repair_proposal 可采用 suggestedRepair 或自选 editable、keep_declared、layoutEdits、bindingOptions。componentConflicts 列出组件重名下标及受影响的引用，可按 componentRenames 提供的 option 用 rename_component 局部改名。归属不明时完整重提并核对相关引用。提交后完整校验。
