import { isApiEngine } from "../../../shared/schemas/datasource.js"
import { compileDataset } from "../../datasources/sql/select.js"
import { allowField, policyTable } from "../../datasources/access-policy.js"
import { parseStatement } from "../../datasources/sql/syntax.js"
import { planMutation } from "../../datasources/sql/mutation.js"
import { ServiceError } from "../../errors.js"
import { proposeSqlSchema, validateSqlSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition, WorkspaceToolResult } from "./types.js"
import type { WorkspaceBindingSources } from "../../workspaces/runtime-validation.js"

export type SqlDescription = { table: string; operation: "select" | "insert" | "update" | "delete"; fields?: string[] }

// No data driver, write grant, confirmation, preview records or SQL from existing workspaces enters a tool result.
export function describeStatement(known: WorkspaceBindingSources, id: string, sql: string): WorkspaceToolResult<SqlDescription> {
    const source = known.get(id)
    const denied = { ok: false, code: "scope_restricted", message: "请先核实本轮可用表、字段及关联。" } as const
    if (!source || isApiEngine(source.engine)) return denied
    try {
        if (parseStatement(sql).type === "select") {
            const { table } = compileDataset(sql, source.tables, source.engine, source.relations, "", source.access)
            return { ok: true, data: { operation: "select", table: table.name, fields: table.columns.map(c => c.name) } }
        }
        const { table, operation, columns, conditions } = planMutation(sql)
        const target = source.tables.find(item => item.name === table)
        if (!target || source.engine === "file" || target.kind !== "table" ||
            [...columns, ...conditions.map(c => c.field)].some(name => !target.columns.some(c => c.name === name))) return denied
        const rule = policyTable(source.access, table)
        if (rule?.[operation] === false) return denied
        for (const field of columns) {
            const permission = allowField(rule, field, "display")
            if (permission?.mask || permission?.write === false) return denied
        }
        for (const condition of conditions) allowField(rule, condition.field, "filter")
        return { ok: true, data: { table, operation } }
    } catch (error) {
        return { ok: false, code: "invalid_input", message: error instanceof ServiceError ? error.message : "请检查 SQL 结构。" }
    }
}

export const proposeSql = {
    name: "propose_sql",
    description: "提交一条受控 SQL 提案。复杂独立查询用 SELECT ，显式列名和唯一输出别名。仅使用本轮已核实的同源表、字段和允许的关联。用户明确要求新增、更新或删除数据库记录时用 INSERT、UPDATE、DELETE。只生成待核对的提案，不能执行写入。",
    inputSchema: proposeSqlSchema,
    execute(input, { describeSql }) {
        if (!describeSql) return { ok: false, code: "scope_restricted", message: "未选择数据源。" }
        return describeSql(input.sourceId, input.sql)
    },
} satisfies WorkspaceToolDefinition<"propose_sql", typeof proposeSqlSchema, SqlDescription>

export const validateQuery = {
    ...proposeSql,
    name: "validate_query",
    inputSchema: validateSqlSchema,
    description: "仅检查需要手写的单条复杂 SQL 及其输出列。普通查询、分组和统计优先使用结构化查询，无需先拼 SQL。不会查询记录、修改工作台、预检或执行写入。通过后再提交提案。",
}
