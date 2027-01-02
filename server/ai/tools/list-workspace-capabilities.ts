import { recordViewModes } from "../../../shared/schemas/workspace-blocks/record-view.js"
import { isApiEngine, type DatasourceEngine } from "../../../shared/schemas/datasource.js"
import { databaseOperation } from "../../../shared/schemas/database.js"
import { workspaceControlTypes } from "../../../shared/workspace-controls.js"
import { chartTimeUnits, sqlParameterSchema, workspaceFilterOperators } from "../../../shared/schemas/workspace-query.js"
import { sqlFunctions, sqlJoins, sqlLimits, sqlUnions } from "../../datasources/sql/capabilities.js"
import { queryDialect } from "../../datasources/dialects/sql.js"
import { contracts, contractSchema, listCapabilitiesInputSchema, sectionReason } from "../schemas/capability-contracts.js"
import { componentGuidance } from "../component-knowledge.js"
import { parameterHelp } from "./compact-parameters.js"
import { publicParameters } from "./declarations.js"
import { chartInteractionHelp, editCatalog, workspaceBlockCapabilities } from "../../../shared/schemas/workspace-blocks/capabilities.js"
import type { WorkspaceToolContext, WorkspaceToolDefinition } from "./types.js"
import { bindingIssue } from "./diagnostic.js"
import { displayCapabilities } from "./display-capabilities.js"

const capabilities = {
    query: {
        timeAxisUnits: chartTimeUnits,
        modes: ["native_sql"],
        operators: workspaceFilterOperators,
        matching: "单个标识符或完整值用 eq。contains 会额外命中前后还有字符的记录，仅适合明确的子串检索。",
        features: ["parameters", "pagination", "period", "controls"],
    },
    component: workspaceBlockCapabilities,
}

export function canDescribeSql(context: WorkspaceToolContext) {
    return !context.componentOnly && context.target !== "count" && !!context.describeSql
}

const mutations = {
    operations: databaseOperation.options.map(op => op.toUpperCase()),
    approval: "仅提案，不带查询参数。须另行授权、预检并经用户逐次确认，助手不能执行。",
}
const read = ["SELECT", "WITH", "CASE", "CAST", "OVER", ...sqlUnions.map(op => op.toUpperCase())]

function sqlDetails(engine: DatasourceEngine, constraints: { joins: boolean; maxRows: number; maxFilters: number }) {
    const sqlEngine = isApiEngine(engine) ? "sqlite" : engine
    const dialect = queryDialect(sqlEngine)
    return {
        engine, dialect: sqlEngine === "file" ? "sqlite" : sqlEngine, read,
        ...(isApiEngine(engine) && { workspaceOnly: true, singleOperation: true }),
        joins: constraints.joins ? [...sqlJoins] : [], mappedJoinsOnly: true, singleSource: true,
        functions: structuredClone(sqlFunctions(sqlEngine)),
        output: "显式列名，表达式用唯一 AS 别名。函数对应推断类型，窗口函数必须指定 OVER 排序。语法、类型和版本仍须经实际预检。",
        parameters: { input: ":name", namePattern: sqlParameterSchema.keyType.toJSONSchema().pattern,
            usage: "只读 SQL 在 parameters 传入全部且仅用到的命名值，服务端自动转换绑定符。",
            driverExample: dialect.parameter(1), identifierExample: dialect.quote("column") },
        limits: { ...sqlLimits, maxRows: constraints.maxRows, maxFilters: constraints.maxFilters },
    }
}

export const listWorkspaceCapabilities = {
    name: "list_workspace_capabilities",
    description: "按 category 查看能力。display 查脚本提案与图表预警，sql 配合 sourceId 查方言和限制。按 contract 查参数，如 component.table 或 operation.component.update。可加 section 查局部约束和示例，示例是虚构的。",
    inputSchema: listCapabilitiesInputSchema,
    provides(data) {
        if (data && typeof data === "object" && "contract" in data && typeof data.contract === "string" && contracts.has(data.contract)) {
            const section = "section" in data && typeof data.section === "string" ? ":" + data.section : ""
            return `contract:${data.contract}${section}`
        }
    },
    execute({ category, sourceId, contract, section }, context) {
        const { sources, recordAction, standaloneOnly } = context
        const selected = sourceId ? sources.filter(({ id }) => id === sourceId) : sources
        if (sourceId && !selected.length) return bindingIssue(["sourceId"], "请从本次授权目录选择来源。", "source", true)
        const schema = contract && contractSchema(contract, section)
        if (!schema && section !== undefined) return bindingIssue(["section"], sectionReason(contract, section)!)
        const guidance = schema && contract && componentGuidance(contract, section)
        const detail = schema && { contract, ...(section && { section }), ...parameterHelp(publicParameters(schema, "compact")),
            ...(guidance && { guidance }) }
        if (detail && !category) return { ok: true, data: detail }
        if (category === "display") return { ok: true, data: { ...detail, capabilities: { display: displayCapabilities() } } }
        const actions = selected.flatMap((source) => source.actions ?? [])
            .filter(action => !standaloneOnly || action.id === "data.query" || action.id === "schema.describe")
        if (!category || category === "action") {
            for (const action of actions) recordAction?.(action)
        }
        const queries = actions.filter(({ id }) => id === "data.query")
        const databases = queries.filter(q => !isApiEngine(q.engine))
        const workspaceSql = !!context.propose && !standaloneOnly && context.target !== "count"
        const insertSources = standaloneOnly ? [] : databases.filter(q => q.engine !== "file").map(q => q.sourceId)
        if (category === "sql") {
            if (selected.length > 1) return bindingIssue(["sourceId"], "请指定一个已授权的 SQL 来源。", "source")
            const query = queries.find(q => q.sourceId === selected[0]?.id && q.engine === selected[0]?.engine)
            if (!query || !("joins" in query.constraints) || !(isApiEngine(query.engine) ? workspaceSql && !context.componentOnly : canDescribeSql(context)))
                return bindingIssue(["sourceId"], "当前范围无法提供该来源的 SQL 能力，请核实授权及可用操作。", "source", true)
            const sql = {
                sourceId: query.sourceId, ...sqlDetails(query.engine, query.constraints),
                ...(insertSources.includes(query.sourceId) && { proposalsOnly: mutations }),
            }
            return { ok: true, data: { ...detail, capabilities: { sql } } }
        }
        const interaction = {
            controls: workspaceControlTypes,
            ...(workspaceSql && queries.length && { chart: chartInteractionHelp }),
            ...(insertSources.length && { rowDetail: "仅数据库可用已投影的单列整数或文本主键打开同源同表的行详情。" }),
            ...(queries.length && !standaloneOnly && { recordView: {
                sourceIds: queries.map(q => q.sourceId),
                modes: recordViewModes,
                layout: "默认表格可省略 recordView。cards 或 list 的 titleField 必填，subtitleField、statusField 可选，emphasis 取 1–4 个重点字段。全部引用可见输出名，不能重复。保留列设置，逐条编辑需要展示原始表单字段。",
                sections: "省略时继承其余可见列和分组。指定时只展示标题区、重点及各组 fields，[] 隐去其余列。最多 20 组，每组 title、columns（1、2 或 3）、fields（1–100 个字段）。",
                edit: "局部调整仅用 plan.recordEdit 或单独 component.update 的 changes.recordEdit（place、remove、section、removeSection、borrow）。完整设置用 changes.recordView，null 恢复表格。原分组标题用原 titleRef 代替 title，不猜测名称。",
            } }),
            ...(insertSources.length && { recordEntry: {
                sourceIds: insertSources,
                binding: "普通表 SQL 输出包含真实单列主键和原始字段。table.form 指定 keyField、fields 和 operations（insert、update、delete）。新增与编辑共用字段，修改时核对并保留其他操作。仅提议入口，不含写入授权。",
                updateEntry: "operations 包含 update 时必填，否则省略。row 逐条编辑，toolbar 工具栏可批量，both 两者都有。仅要求行编辑用 row，已有工具栏编辑且要求另加行入口用 both。不增开未要求的批量操作。表格、列表、卡片支持逐条编辑，其他视图须切回表格。请显示原始表单字段。",
                standalone: "form 直接展示表单，button 点击后打开表单。独占普通查询，operations=['insert']，只做新增，不读列表，不能附加联动、筛选、列展示或脚本。每次写入仍需授权和预检确认。",
            } }),
        }
        const api = queries.filter(q => workspaceSql && isApiEngine(q.engine)).map(q => ({
            sourceId: q.sourceId, dialect: "sqlite", modes: capabilities.query.modes, operators: workspaceFilterOperators,
            features: capabilities.query.features, timeAxisUnits: chartTimeUnits, workspaceOnly: true, singleOperation: true,
            parameters: "SQL 引用一个已核实的接口表名。HTTP 输入由用户运行时填写，SQL 参数按 :name 绑定。",
            components: "详情和指标显示首行，取首条时请明确排序。用已声明的 DATE 或 DATETIME 源字段设置独立组件 period 或时间轴 timeAxis。时间轴图表用 time.range，整组分析需要完整结果。单指标时间图可用 analysis.comparison 在同一快照内对比上期或上年同期。单维分组图表、指标卡和计数卡可用 subview 查看同一接口快照的只读明细表，沿用入口时段。不支持主键联动和数据库表单。",
        }))
        const relational = databases.length ? { ...capabilities.query, ...(canDescribeSql(context) && {
                sql: {
                    read: databases.some(q => "joins" in q.constraints && q.constraints.joins) ? [...read, ...sqlJoins] : read,
                    singleSource: true, mappedJoinsOnly: true, explicitColumns: true, maxLength: sqlLimits.maxLength,
                    proposalsOnly: insertSources.map(id => ({ sourceId: id, ...mutations })),
                },
            }) } : undefined
        const available = {
            action: actions,
            query: api.length ? { api, ...(relational && { relational: { ...relational, sourceIds: databases.map(q => q.sourceId) } }) } : relational,
            component: capabilities.component,
            edit: editCatalog,
            interaction: actions.some(({ id }) => id === "data.relatedRows") ? {
                ...interaction,
                rowsFrom: "子表用 {componentId,relationId} 绑定同源普通父表。父表输出完整单列主键，子表查询独占。选中父行后才取数。",
            } : interaction,
        }
        return {
            ok: true,
            data: {
                ...detail,
                capabilities: category ? { [category]: available[category] } : available,
                ...(!standaloneOnly && (!category || category === "action") && {
                    writePolicy: "每次业务写入都要先启用目标的操作权限，核对目标、参数和影响范围，预检后由用户单独授权。AI 仅能提议。操作结果未知时先核对，不能盲目重试。询问流程可直接据此说明，无需读取记录或生成操作。",
                }),
            },
        }
    },
} satisfies WorkspaceToolDefinition<"list_workspace_capabilities", typeof listCapabilitiesInputSchema, unknown>
