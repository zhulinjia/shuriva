import { isApiEngine } from "../../../shared/schemas/datasource.js"
import { compileReadInput } from "../proposal-queries.js"
import type { WorkspaceQuery } from "../../../shared/schemas/workspace-query.js"
import { allowField, policyTable } from "../../datasources/access-policy.js"
import { isReadStatement } from "../../datasources/sql/syntax.js"
import { planMutation } from "../../datasources/sql/mutation.js"
import { validateMutationTarget } from "../../datasources/sql/write-plan.js"
import { ServiceError } from "../../errors.js"
import { proposeSqlSchema, validateSqlSchema } from "../schemas/workspace-tool-input.js"
import { sqlContract } from "../schemas/step-parameters.js"
import type { WorkspaceToolDefinition, WorkspaceToolResult } from "./types.js"
import { bindingIssue } from "./diagnostic.js"
import type { WorkspaceBindingSources } from "../../workspaces/runtime-validation.js"

export type SqlDescription = { table: string; operation: "select" | "insert" | "update" | "delete"; fields?: string[] }

// Return only validated statement metadata. Execution remains separate.
export function describeStatement(known: WorkspaceBindingSources, id: string, sql: string, parameters?: WorkspaceQuery["parameters"]): WorkspaceToolResult<SqlDescription> {
    const source = known.get(id)
    const denied = bindingIssue(["sql"], "请先核实本轮可用表、字段及关联。", "scope_restricted", true)
    if (!source || isApiEngine(source.engine)) return bindingIssue(["sourceId"], "请选择支持原生 SQL 的已授权来源。", "source", true)
    try {
        if (isReadStatement(sql)) {
            const query = compileReadInput({ id: "sql", datasourceId: id, sql, parameters }, known, [])
            if ("diagnostic" in query) return { ok: false, code: "invalid_input", message: query.message,
                validation: [{ ...query.diagnostic, path: [...query.path] }] }
            return { ok: true, data: { operation: "select", table: query.table, fields: query.fields } }
        }
        if (parameters) return bindingIssue(["parameters"], "写入提案不支持查询参数。", "mutation_parameters")
        const mutation = planMutation(sql)
        const { table, operation, columns, conditions } = mutation
        const target = source.tables.find(item => item.name === table)
        if (!target || source.engine === "file" || target.kind !== "table" ||
            [...columns, ...conditions.map(c => c.field)].some(name => !target.columns.some(c => c.name === name))) return denied
        const rule = policyTable(source.access, table)
        for (const field of columns) allowField(rule, field)
        for (const condition of conditions) allowField(rule, condition.field)
        const complete = source.primaryKeyTables.find(item => item.name === table)
        if (!complete) return denied
        validateMutationTarget(complete, mutation)
        return { ok: true, data: { table, operation } }
    } catch (error) {
        if (error instanceof ServiceError && error.code === "forbidden") return denied
        const message = error instanceof ServiceError && error.reason === "sql_invalid" ? error.message : "请检查 SQL 结构。"
        return { ok: false, code: "invalid_input", message, validation: [{ path: ["sql"], code: "sql_invalid", reason: message }] }
    }
}

export const proposeSql = {
    name: "propose_sql",
    description: "提交原生 SELECT 或 WITH，显式列名和唯一别名。仅用户明确要求时可提议 INSERT、UPDATE、DELETE，写入须另行预检确认。",
    rawInput: true,
    inputSchema: proposeSqlSchema,
    forStep: step => sqlContract(step, true),
    execute(input, { describeSql }) {
        if (!describeSql) return { ok: false, code: "scope_restricted", message: "未选择数据源。" }
        const result = describeSql(input.sourceId, input.sql, input.parameters)
        if (result.ok && (input.destination === "mutation") !== (result.data.operation !== "select")) {
            const message = "destination 与语句不匹配。独立读取用 query，写入提案只允许 mutation。请按当前提供的选项选择。"
            return { ok: false, code: "invalid_input", message,
                validation: [{ path: ["destination"], code: "sql_destination", reason: message }] }
        }
        return result
    },
} satisfies WorkspaceToolDefinition<"propose_sql", typeof proposeSqlSchema, SqlDescription>

export const validateQuery = {
    name: "validate_query",
    inputSchema: validateSqlSchema,
    forStep: step => sqlContract(step, false),
    description: "可选预检 SQL 并获取输出列或诊断。直接提交也会预检。",
    rawInput: true,
    execute(input, { describeSql }) {
        if (!describeSql) return { ok: false, code: "scope_restricted", message: "未选择数据源。" }
        return describeSql(input.sourceId, input.sql, input.parameters)
    },
} satisfies WorkspaceToolDefinition<"validate_query", typeof validateSqlSchema, SqlDescription>

export function isSqlTool(name: string) {
    return name === proposeSql.name || name === validateQuery.name
}
