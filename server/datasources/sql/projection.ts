import { isDeepStrictEqual } from "node:util"
import { sqlLimits } from "./capabilities.js"
import type { WorkspaceQuery } from "../../../shared/schemas/workspace.js"
import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import { identifier, list, literal, node, reject, type Node } from "./syntax.js"
import { direction, type Expression } from "./expression.js"

type Annotations = NonNullable<WorkspaceQuery["annotations"]>
type Measure = NonNullable<Annotations["measures"]>[number]
export type Output = Expression & { name: string; raw: Node }
type Order = { field: string; direction: "asc" | "desc" }

export function columnName(item: Node, engine: DatasourceEngine) {
    if (item.type === "double_quote_string" && (engine === "sqlite" || engine === "file")) {
        return identifier(node(item, "type value parentheses").value)
    }
    if (item.type !== "column_ref") return
    node(item, "type table column parentheses")
    if (item.column === "*") reject("请在 SELECT 中逐项列出所需字段，行数统计使用 COUNT(*)。")
    if (typeof item.column === "string") return identifier(item.column)
    if (engine !== "postgresql") reject()
    const member = node(node(item.column, "expr").expr, "type value")
    if (member.type !== "default" && member.type !== "double_quote_string") reject()
    return identifier(member.value)
}

function measure(output: Output, engine: DatasourceEngine): Measure | undefined {
    const { raw, name: as } = output
    if (raw.type !== "aggr_func" || raw.over || raw.filter) return
    const args = node(raw.args)
    const item = node(args.expr)
    const name = identifier(raw.name).toLowerCase()
    if (name === "count" && item.type === "star" && !args.distinct) return { as, fn: "countRows", field: "*" }
    const field = columnName(item, engine)
    if (!field || (args.distinct && name !== "count")) return
    if (name === "count") return { as, fn: args.distinct ? "countDistinct" : "count", field }
    if (name === "min" || name === "max" || name === "sum" || name === "avg") return { as, fn: name, field }
}

export function describeOutput(fields: Output[], grouped: Set<string>, unique: boolean, engine: DatasourceEngine) {
    const annotations: Annotations = {}
    const measures = fields.flatMap(field => measure(field, engine) ?? [])
    if (measures.length) annotations.measures = measures
    if (grouped.size) annotations.dimensions = [...grouped]
    if (unique) annotations.unique = true
    return Object.keys(annotations).length ? annotations : undefined
}

// A sort can be replayed for pagination only if it names an actual result column.
// Group-by aliases are resolved by the caller after checking physical column precedence.
export function outputReference(item: Node, fields: Output[], engine: DatasourceEngine, sortIndex?: number) {
    if (item.type === "number") {
        const position = literal(item)
        // A decimal constant (including 1.0) is not an ordinal in SQL.
        if (typeof item.value !== "number" || typeof position !== "number" || !Number.isInteger(position) ||
            position < 1 || position > fields.length) {
            if (sortIndex !== undefined) reject(orderMismatch(sortIndex, fields.length))
            reject("排序或分组的列序号超出 SELECT 输出范围。")
        }
        return fields[position - 1]!
    }
    const name = columnName(item, engine)
    if (name && !item.table) {
        const output = fields.find(field => field.name === name)
        if (output) return output
    }
    return fields.find(field => isDeepStrictEqual(field.raw, item))
}

function orderMismatch(index: number, columns: number) {
    return "ORDER BY 第 " + (index + 1) + " 项未匹配 SELECT 的 " + columns + " 列。" +
        (index ? "前 " + index + " 项已匹配。" : "") +
        "请按 SELECT 中的输出字段、表达式别名或列序号排序，确保分页顺序一致。保留业务要求的顺序，可去掉多余排序项。"
}

export function sortOutputs(input: unknown, fields: Output[], engine: DatasourceEngine, resolve: (item: Node) => Expression) {
    const order: Order[] = []
    for (const part of input ? list(input, sqlLimits.orderBy) : []) {
        const sort = node(part, "expr type")
        const item = node(sort.expr)
        let output = outputReference(item, fields, engine, order.length)
        if (!output && item.type === "column_ref") {
            const source = resolve(item)
            output = fields.find(field => field.sql === source.sql)
        }
        if (!output) reject(orderMismatch(order.length, fields.length))
        order.push({ field: output.name, direction: direction(sort.type) === "DESC" ? "desc" : "asc" })
    }
    return order
}

export function limitClause(value: unknown): { count: number; offset?: number } | undefined {
    if (!value) return
    const limit = node(value, "value seperator")
    const entries = list(limit.value, 2, 0)
    if (!entries.length && !limit.seperator) return
    const pair = entries.length === 2
    if (pair && limit.seperator !== "offset" && limit.seperator !== ",") reject()
    if (!pair && limit.seperator) reject("OFFSET 需要同时指定 LIMIT。")
    const count = literal(entries[limit.seperator === "," ? 1 : 0])
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > sqlLimits.limit)
        reject("LIMIT 需为 0 至 " + sqlLimits.limit + "。")
    if (!pair) return { count }
    const offset = literal(entries[limit.seperator === "," ? 0 : 1])
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > sqlLimits.offset) reject("OFFSET 超过可接受范围。")
    return { count, offset }
}

export function dateBucketField(raw: Node, engine: DatasourceEngine) {
    if (raw.type !== "function" || raw.over || !raw.args) return
    const name = identifier(node(list(node(raw.name).name, 1)[0]).value)
    if (name.toUpperCase() !== "DATE") return
    const args = list(node(raw.args).value, sqlLimits.functionArgs, 0)
    if (args.length === 1) return columnName(node(args[0]), engine)
}
