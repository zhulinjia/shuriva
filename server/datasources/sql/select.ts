import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import type { SourceAccess } from "../../../shared/schemas/source-access.js"
import { allowField, physicalTable, policyTable, rowPredicate } from "../access-policy.js"
import type { QueryParameter, TableInfo } from "../contracts.js"
import { queryDialect } from "../dialects/sql.js"
import type { QueryRelation } from "../query-relations.js"
import { direction, expression, type Expression } from "./expression.js"
import { identifier, list, literal, node, parseStatement, reject, type Node } from "./syntax.js"

type Field = Omit<Expression, "sql"> & { name: string }
type Dataset = { sql: string; fields: Field[]; base: string; referenced?: boolean }
type Reference = { table: string; field: string }
type Order = { field: string; direction: "asc" | "desc" }
type Binding = { alias: string; fields: Field[] }
type Context = {
    tables: readonly TableInfo[]
    relations: readonly QueryRelation[]
    engine: DatasourceEngine
    qualifier: string
    used: Map<string, Set<string>>
    mappings: Set<string>
    parameters: QueryParameter[]
    access?: SourceAccess
    cost: number
}

function mappedJoin(conditions: unknown, resolve: (item: Node) => Expression, alias: string, context: Context) {
    const pairs: { left: Reference; right: Reference }[] = []
    let priorAlias: string | undefined
    function visit(input: unknown): string {
        const value = node(input, "type left right operator parentheses")
        if (value.type !== "binary_expr" || pairs.length > 20) reject()
        if (value.operator === "AND") return visit(value.left) + " AND " + visit(value.right)
        const a = node(value.left)
        const b = node(value.right)
        if (value.operator !== "=" || !a.table || !b.table || (a.table === alias) === (b.table === alias)) reject()
        const prior = identifier(a.table === alias ? b.table : a.table)
        if (priorAlias && priorAlias !== prior) reject()
        priorAlias = prior
        const left = resolve(a)
        const right = resolve(b)
        if (!left.origin || !right.origin) reject()
        pairs.push(a.table === alias ? { left: left.origin, right: right.origin } : { left: right.origin, right: left.origin })
        return left.sql + " = " + right.sql
    }
    const sql = visit(conditions)
    matchRelation(context, pairs)
    return sql
}

function matchRelation(context: Context, pairs: { left: Reference; right: Reference }[]) {
    const relation = context.relations.find(r => r.id && r.mappings.length === pairs.length && [true, false].some(reverse =>
        r.mappings.every(({ from, to }) => pairs.some(pair => {
            const left = reverse ? pair.right : pair.left
            const right = reverse ? pair.left : pair.right
            return left.table === r.fromTable && left.field === from && right.table === r.toTable && right.field === to
        }))))
    if (!relation?.id) reject("JOIN 需要同一数据源内已确认的完整关联。")
    context.mappings.add(relation.id)
}

// Each SELECT owns its aliases. Nested statements share the parameter list, cost and authorization evidence.
function bindSources(refs: unknown, context: Context, ctes: Map<string, Dataset>, nested: (value: unknown) => Dataset) {
    const { quote } = queryDialect(context.engine)
    const bind = (value: QueryParameter) => {
        context.parameters.push(value)
        return "\0" + (context.parameters.length - 1) + "\0"
    }
    const bindings: Binding[] = []
    let base = ""
    const resolve = (item: Node): Expression => {
        node(item, "type table column parentheses")
        if (item.type !== "column_ref") reject()
        const name = identifier(item.column)
        const sources = bindings.filter(b => (!item.table || item.table === b.alias) && b.fields.some(f => f.name === name))
        if (sources.length !== 1) reject("引用了不可用或不唯一的字段，请核对字段和表别名。")
        const source = sources[0]!
        const field = source.fields.find(f => f.name === name)!
        if (field.origin) context.used.get(field.origin.table)!.add(field.origin.field)
        return { sql: quote(source.alias) + "." + quote(name), type: field.type, origin: field.origin }
    }
    const expr = (item: unknown) => expression(item, {
        resolve,
        bind,
        subquery(value, operand) {
            const result = nested(value)
            const left = operand.origin
            const right = result.fields[0]?.origin
            if (result.fields.length !== 1 || !left || !right) reject()
            if (left.table !== right.table || left.field !== right.field) matchRelation(context, [{ left, right }])
            return { sql: result.sql, type: result.fields[0]!.type }
        },
    })
    const from = list(refs, 5).map((input, index) => {
        const ref = node(input, "table as expr join on")
        const alias = identifier(ref.as ?? ref.table)
        if (bindings.some(b => b.alias.toLowerCase() === alias.toLowerCase())) reject("表别名重复。")
        let sql: string
        const derived = ref.expr ? nested(ref.expr) : ctes.get(identifier(ref.table))
        if (derived) {
            base ||= derived.base
            derived.referenced = true
            sql = "(" + derived.sql + ")"
            bindings.push({ alias, fields: derived.fields })
        } else {
            const table = context.tables.find(t => t.name === ref.table)
            if (!table) reject("表不在当前数据源的可用范围。")
            base ||= table.name
            if (!context.used.has(table.name)) context.used.set(table.name, new Set())
            sql = physicalTable(context.engine, context.qualifier, table, context.access)
            const condition = rowPredicate(context.access, table, context.engine, bind)
            if (condition) sql = "(SELECT * FROM " + sql + " WHERE " + condition + ")"
            bindings.push({ alias, fields: table.columns.map(({ name, type }) => ({ name, type, origin: { table: table.name, field: name } })) })
        }
        sql += " AS " + quote(alias)
        if (!index && !ref.join && !ref.on) return sql
        if (ref.join !== "LEFT JOIN" && ref.join !== "INNER JOIN") reject("请使用有明确关联条件的 INNER JOIN 或 LEFT JOIN。")
        return ref.join + " " + sql + " ON " + mappedJoin(ref.on, resolve, alias, context)
    }).join(" ")
    return { base, from, resolve, expr }
}

function select(input: unknown, context: Context, inherited: Map<string, Dataset>, depth: number): Dataset & { order: Order[] } {
    if (depth > 5 || ++context.cost > 16) reject("查询复杂度过高。")
    const statement = node(input, "type with distinct columns into from where groupby having orderby limit _next set_op")
    if (statement.type !== "select" || (statement.distinct && statement.distinct !== "DISTINCT")) reject("查询只允许单条只读 SELECT。")
    if (statement.into && Object.values(node(statement.into)).some(v => v != null)) reject()
    const { quote } = queryDialect(context.engine)
    const ctes = new Map(inherited)
    const nested = (value: unknown) => select(node(value, "ast tableList columnList parentheses").ast, context, ctes, depth + 1)
    for (const item of statement.with ? list(statement.with, 5) : []) {
        const definition = node(item, "name stmt")
        const name = identifier(node(definition.name).value)
        if (ctes.has(name) || context.tables.some(t => t.name.toLowerCase() === name.toLowerCase())) reject("临时结果名称不能与已有表名重复。")
        ctes.set(name, nested(definition.stmt))
    }
    const { base, from, resolve, expr } = bindSources(statement.from, context, ctes, nested)
    const fields: Field[] = []
    const columns = list(statement.columns).map(input => {
        const column = node(input, "expr as")
        const raw = node(column.expr)
        const name = identifier(column.as ?? raw.column)
        if (fields.some(f => f.name.toLowerCase() === name.toLowerCase()) ||
            (context.engine === "postgresql" && Buffer.byteLength(name) > 63)) reject("结果列需要互不重复且长度有效的别名。")
        const { sql, type, origin } = expr(raw)
        fields.push({ name, type: type || "text", origin })
        return sql + " AS " + quote(name)
    })
    let sql = "SELECT " + (statement.distinct ? "DISTINCT " : "") + columns.join(", ") + " FROM " + from
    if (statement.where) sql += " WHERE " + expr(statement.where).sql
    if (statement.groupby) {
        const group = node(statement.groupby, "columns modifiers")
        if (group.modifiers && list(group.modifiers).some(Boolean)) reject()
        sql += " GROUP BY " + list(group.columns, 16).map(col => expr(col).sql).join(", ")
    }
    if (statement.having) sql += " HAVING " + expr(statement.having).sql
    const order: Order[] = (statement.orderby ? list(statement.orderby, 8) : []).map(part => {
        const sort = node(part, "expr type")
        const column = node(sort.expr, "type table column")
        if (column.type !== "column_ref") reject("请按输出字段或别名排序。")
        const field = identifier(column.column)
        const output = fields.find(f => f.name === field)
        if (!output || (column.table && output.origin !== resolve(column).origin)) reject("请按输出字段或别名排序。")
        return { field, direction: direction(sort.type) === "DESC" ? "desc" : "asc" }
    })
    if (order.length && (depth || statement.limit)) sql += " ORDER BY " + order.map(o => quote(o.field) + " " + o.direction).join(", ")
    if (statement.limit) {
        const limit = node(statement.limit, "value seperator")
        const count = literal(list(limit.value, 1)[0])
        if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 10000) reject("LIMIT 需为 1 至 10000，分页由工作台处理。")
        sql += " LIMIT " + count
    }
    if (statement._next) {
        if (order.length || statement.limit || (statement.set_op !== "union" && statement.set_op !== "union all")) reject()
        const next = select(statement._next, context, ctes, depth + 1)
        if (next.order.length || node(statement._next).limit || next.fields.length !== fields.length ||
            fields.some((f, i) => f.type.toLowerCase() !== next.fields[i]!.type.toLowerCase())) reject("UNION 列数和类型需要一致，请对合并结果排序。")
        sql += " " + statement.set_op.toUpperCase() + " " + next.sql
        fields.forEach(f => { delete f.origin })
    }
    if (sql.length > 65536) reject()
    for (const [name, value] of ctes) if (!inherited.has(name) && !value.referenced) reject("存在未引用的临时结果。")
    return { sql, fields, order, base }
}

export function compileDataset(text: string, tables: readonly TableInfo[], engine: DatasourceEngine,
    relations: readonly QueryRelation[] = [], qualifier = "", access?: SourceAccess) {
    const dialect = queryDialect(engine)
    const context: Context = { engine, tables, relations, qualifier, access, parameters: [], used: new Map(), mappings: new Set(), cost: 0 }
    const result = select(parseStatement(text), context, new Map(), 0)
    if (access) for (const [name, fields] of context.used) {
        const rule = policyTable(access, name)
        for (const field of fields) allowField(rule, field, "sql")
    }
    const parameters: QueryParameter[] = []
    // Inline derived tables in SQL order, including CTEs used more than once.
    const sql = result.sql.split("\0").map((fragment, index) => {
        if (index % 2 === 0) return fragment
        if (parameters.length >= 500) reject()
        const value = context.parameters[Number(fragment)]!
        parameters.push(typeof value === "boolean" && (engine === "sqlite" || engine === "file") ? Number(value) : value)
        return dialect.parameter(parameters.length)
    }).join("")
    const name = result.base
    if (!name) reject()
    const table: TableInfo = { name, columns: result.fields.map(({ name, type, origin }) => {
        const source = origin && tables.find(t => t.name === origin.table)?.columns.find(c => c.name === origin.field)
        return { name, type, nullable: true, ...(source?.type === type && source.unsigned && { unsigned: true as const }) }
    }) }
    const origins = new Map(result.fields.map(f => [f.name, f.origin]))
    return { sql, parameters, table, order: result.order, dependencies: context.used, relations: context.mappings, origins }
}
