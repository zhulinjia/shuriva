import { isDeepStrictEqual } from "node:util"
import { fieldPolicy, tablePolicy } from "../../shared/schemas/source-access.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { queryOperation, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { bindNativeRead } from "../datasources/query-binding.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { apiReadInputSchema, sqlReadInputSchema, type Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

type Path = (string | number)[]
type Issue = WorkspaceDraftIssue & { diagnostic: NonNullable<WorkspaceDraftIssue["diagnostic"]> }

export function readIssue(path: Path, code: string, reason: string, stage: "contract" | "analysis" | "prepare" = "contract"): Issue {
    return { code: "invalid_binding", path, message: reason, diagnostic: { code, stage, reason } }
}

// The driver and parser adapters own the translation to safe, static public messages.
// Never return raw exceptions, private schema names, SQL or parameter values.
export function sqlIssue(error: unknown, path: Path, stage: "analysis" | "prepare") {
    if (error instanceof ServiceError) {
        if (stage === "prepare" && error.code !== "invalid_input") throw error
        if (error.code === "forbidden" && stage === "analysis") {
            return readIssue(path, "scope_restricted", "查询引用了超出授权范围的对象。请从本轮核实的表、字段和关联中重新选择。", stage)
        }
        if (error.code === "invalid_input" && (error.reason === "sql_invalid" ||
            error.reason === "workspace_invalid_params" || error.reason === "workspace_field_unavailable")) {
            return readIssue(path, error.reason, error.message, stage)
        }
    }
    return readIssue(path, "unavailable_dependency", "无法验证 SQL 的表、字段或关联。请根据本轮授权目录核对依赖，必要时重新规划。", stage)
}

export function compileReadInput(value: unknown, known: WorkspaceBindingSources, path: Path): WorkspaceQuery | Issue {
    const parsed = sqlReadInputSchema.safeParse(value)
    if (!parsed.success) {
        const key = parsed.error.issues[0]?.path[0]
        return readIssue([...path, typeof key === "string" && Object.hasOwn(sqlReadInputSchema.shape, key) ? key : "sql"],
            "sql_contract", "数据库查询须填写 id、datasourceId、sql。值参数用 :name 和 parameters，勿提交 table、fields 或其他旧查询属性。")
    }
    const input = parsed.data
    const source = known.get(input.datasourceId)
    if (!source || isApiEngine(source.engine)) return readIssue([...path, "datasourceId"], "source", "请选用已核实的数据库或文件来源。")
    try {
        return bindNativeRead(input, source.tables, source.engine, source.relations, source.access).query
    } catch (error) {
        return sqlIssue(error, [...path, "sql"], "analysis")
    }
}

// Output names come from the checked SELECT. An explicit input instead names
// an authorized, observed column of its base table (including pre-aggregation
// filters). Never infer a physical dependency from a matching output alias.
function inputIssues(query: WorkspaceQuery, known: WorkspaceBindingSources, path: Path, prior?: WorkspaceQuery): Issue[] {
    if (!query.inputs?.length) return []
    // Retaining an existing binding does not require re-reading the metadata page.
    // The full document is still checked against the current permissions.
    if (prior?.sql === query.sql && prior?.datasourceId === query.datasourceId && prior.table === query.table &&
        isDeepStrictEqual(prior.inputs, query.inputs)) return []
    const source = known.get(query.datasourceId)!
    const table = source.tables.find(t => t.name === query.table)
    const policy = tablePolicy(source.access, query.table)
    const columns = new Set(table?.columns.map(column => column.name))
    return query.inputs.flatMap((field, index): Issue[] => {
        const authorized = fieldPolicy(policy, field)
        if (columns.has(field) && (!source.access || authorized)) return []
        // An authorized base column may be on a metadata page not yet observed.
        // A name collision alone cannot justify changing a pre-aggregation filter.
        const output = !authorized && !columns.has(field) && query.fields.includes(field)
        const reason = output
            ? "该名称是已核实的 SQL 输出名，不能作为当前主表的原始输入列。要筛选该输出，请从 inputs 移除此项，保留 SQL 别名，控件 field 直接使用 outputField。"
            : "inputs 只能声明已核实的主表原始列。请核对主表结构，筛选查询结果时直接绑定 SQL 输出名。"
        return [{ code: "invalid_binding", path: [...path, "inputs", index], message: reason,
            diagnostic: { code: output ? "query_input_alias" : "query_input_unavailable", stage: "binding", reason,
                ...(output && { constraint: { outputField: field } }) } }]
    })
}

// This is the only conversion from a model input to a stored query. Components
// cannot supply projection facts, grant themselves an API revision or cite an
// unobserved physical field through a saved query's output alias.
export function bindReadInputs(proposal: Proposal, known: WorkspaceBindingSources, current?: WorkspaceDocument) {
    const { candidate, mode } = proposal
    const issues: WorkspaceDraftIssue[] = []
    function bind(value: unknown, path: Path) {
        if (mode === "replace" && value && typeof value === "object" && "id" in value && Object.keys(value).length === 1) {
            const prior = current?.queries.find(q => q.id === value.id)
            if (prior) return prior
            issues.push(readIssue([...path, "id"], "unknown_query", "只能按 id 复用当前可见的查询。"))
            return
        }
        const api = apiReadInputSchema.safeParse(value).data
        if (api) {
            const source = known.get(api.datasourceId)
            const table = source?.tables.find(t => t.name === api.table)
            if (!source || !isApiEngine(source.engine)) {
                issues.push(readIssue([...path, "datasourceId"], "source", "接口查询须指定可用的 API 来源。数据库或文件来源请提交原生 SQL。"))
                return
            }
            if (!table?.api) {
                issues.push(readIssue([...path, "table"], "dataset", "请用 describe_dataset 核实该接口来源的表名、字段及可用参数。"))
                return
            }
            return { ...api, operation: queryOperation, api: { revision: table.api.revision } }
        }
        const query = compileReadInput(value, known, path)
        if ("diagnostic" in query) issues.push(query)
        else {
            const prior = mode === "create" ? undefined : current?.queries.find(item => item.id === query.id)
            issues.push(...inputIssues(query, known, path, prior))
            return query
        }
    }
    if (mode === "operations" && Array.isArray(candidate.operations)) {
        const operations = candidate.operations.map((item: unknown, i) =>
            item && typeof item === "object" && "type" in item && (item.type === "query.add" || item.type === "query.replace") && "query" in item
                ? { ...item, query: bind(item.query, ["operations", i, "query"]) } : item)
        return { proposal: { ...proposal, candidate: { ...candidate, operations } }, issues }
    }
    if ((mode === "create" || mode === "replace") && Array.isArray(candidate.queries)) {
        const queries = candidate.queries.map((value: unknown, i) => bind(value, ["queries", i]))
        return { proposal: { ...proposal, candidate: { ...candidate, queries } }, issues }
    }
    return { proposal, issues }
}
