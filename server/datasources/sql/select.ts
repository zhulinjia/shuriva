import type { DatasourceEngine } from "../../../shared/schemas/datasource.js"
import type { SourceAccess } from "../../../shared/schemas/source-access.js"
import { allowField, physicalTable, policyTable } from "../access-policy.js"
import { snapshotScan, type QueryParameter, type TableInfo } from "../contracts.js"
import { queryDialect } from "../dialects/sql.js"
import type { QueryRelation } from "../query-relations.js"
import { expression, type Expression } from "./expression.js"
import { sqlJoins, sqlLimits, sqlUnions } from "./capabilities.js"
import { identifier, list, node, parseRead, reject, type Node } from "./syntax.js"
import { columnName, dateBucketField, describeOutput, limitClause, outputReference, sortOutputs, type Output } from "./projection.js"

type Field = Omit<Expression, "sql"> & { name: string; physical?: string }
type Dataset = { sql: string; fields: Field[]; base: string; referenced?: boolean }
type Reference = { table: string; field: string }
type Binding = { alias: string; fields: Field[] }
type Bind = (value: QueryParameter) => string
type Input = {
    table: string
    parentBind?: Bind
    predicate?: (bind: Bind) => string
    bucket?: { field: string; as: string; expression: string | ((bind: Bind) => string) }
}
type Context = {
    tables: readonly TableInfo[]
    relations: readonly QueryRelation[]
    engine: DatasourceEngine
    qualifier: string
    used: Map<string, Set<string>>
    mappings: Set<string>
    parameters: QueryParameter[]
    named: Record<string, QueryParameter>
    placeholders: Set<string>
    input?: Input
    scans: number
    cost: number
    calendarBytes: number
    calendarBindings: number
}

function nameKey(name: string, engine: DatasourceEngine) {
    return engine === "sqlite" || engine === "file"
        ? name.replace(/[A-Z]/g, letter => letter.toLowerCase())
        : name.toLowerCase()
}

function mappedJoin(conditions: unknown, resolve: (item: Node) => Expression, expr: (item: unknown) => Expression,
    alias: string, context: Context) {
    const pairs: { left: Reference; right: Reference }[] = []
    let priorAlias: string | undefined
    function visit(input: unknown): string {
        const value = node(input, "type left right operator parentheses")
        if (value.type !== "binary_expr" || pairs.length > 20) reject()
        if (value.operator === "AND") return visit(value.left) + " AND " + visit(value.right)
        const a = node(value.left)
        const b = node(value.right)
        if (a.type === "column_ref" && a.table && ["single_quote_string", "number", "bool", "null", "param"].includes(String(b.type))) {
            return expr(value).sql
        }
        if (value.operator !== "=" || !a.table || !b.table || (a.table === alias) === (b.table === alias)) {
            reject("JOIN 的 ON 子句需要明确两侧表别名和已确认的关联键。")
        }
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
    if (!pairs.length || !relation?.id) reject("JOIN 需要同一数据源内已确认的完整关联。")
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
    let direct = true
    const resolve = (item: Node): Expression => {
        const name = columnName(item, context.engine)
        if (!name) reject("需要明确引用字段。")
        const sources = bindings.filter(b => (!item.table || item.table === b.alias) && b.fields.some(f => f.name === name))
        if (sources.length !== 1) reject("引用了不可用或不唯一的字段，请核对字段和表别名。")
        const source = sources[0]!
        const field = source.fields.find(f => f.name === name)!
        if (field.origin) context.used.get(field.origin.table)!.add(field.origin.field)
        return { sql: quote(source.alias) + "." + quote(field.physical ?? name), type: field.type, origin: field.origin }
    }
    const functions = context.engine === "postgresql" ? new Map<string, Expression>() : undefined
    const expr = (item: unknown, output?: Output[], onScan?: Bind): Expression => expression(item, {
        engine: context.engine,
        functions: onScan || output ? undefined : functions,
        resolve(value) {
            if (output && !value.table) {
                const name = columnName(value, context.engine)
                const field = output.find(f => f.name === name)
                if (field) {
                    if (!bindings.some(b => b.fields.some(f => f.name === name))) {
                        // A logical alias such as c0 can collide with a private SQLite column in HAVING.
                        const sql = context.tables[0]?.[snapshotScan] ? "(" + field.sql + ")" : quote(field.name)
                        return { sql, type: field.type }
                    }
                    // A column absent from an AI projection can be present in the
                    // complete catalog. Never silently rebind an aggregate alias.
                    const physical = resolve(value)
                    if (physical.sql !== field.sql) reject("HAVING 中字段与输出别名重名，请明确使用聚合表达式或限定表名。")
                    return physical
                }
            }
            const source = resolve(value)
            if (!onScan) return source
            if (!source.origin || source.origin.table !== base || bindings.length !== 1 || !direct) reject()
            // Replayed predicates are evaluated inside the target scan, before its SQL aliases.
            const { field } = source.origin
            const column = bindings[0]!.fields.find(f => f.name === field)
            return { ...source, sql: quote(column?.physical ?? field) }
        },
        bind: onScan ?? bind,
        parameter(name) {
            if (!Object.hasOwn(context.named, name)) reject("SQL 占位符缺少参数，请在 parameters 提供所有命名参数。")
            context.placeholders.add(name)
            return context.named[name]!
        },
        subquery(value, operand) {
            if (onScan) reject()
            const result = nested(value)
            const left = operand.origin
            const right = result.fields[0]?.origin
            if (result.fields.length !== 1 || !left || !right) reject()
            if (left.table !== right.table || left.field !== right.field) matchRelation(context, [{ left, right }])
            return { sql: result.sql, type: result.fields[0]!.type }
        },
    })
    const from = list(refs, sqlLimits.sourcesPerSelect).map((input, index) => {
        const ref = node(input, "table as expr join on")
        const alias = identifier(ref.as ?? ref.table)
        if (bindings.some(b => nameKey(b.alias, context.engine) === nameKey(alias, context.engine))) reject("表别名重复。")
        let sql: string
        const derived = ref.expr ? nested(ref.expr) : ctes.get(identifier(ref.table))
        if (derived) {
            direct = false
            base ||= derived.base
            derived.referenced = true
            sql = "(" + derived.sql + ")"
            bindings.push({ alias, fields: derived.fields })
        } else {
            const table = context.tables.find(t => t.name === ref.table)
            if (!table) reject("表不在当前数据源的可用范围。")
            base ||= table.name
            if (!context.used.has(table.name)) context.used.set(table.name, new Set())
            const window = table[snapshotScan]
            sql = window ? '(SELECT * FROM "records" WHERE "__pos" >= ' + bind(window.start) + ' AND "__pos" < ' + bind(window.end) + ')'
                : physicalTable(context.engine, context.qualifier, table)
            if (context.input && context.input.table === table.name) {
                ++context.scans
                // Only server-validated component inputs can bind here. Collect the actual projection before emitting SQL.
                const condition = context.input.predicate?.(bind)
                if (condition) sql = "(SELECT " + (window ? "*" : "\0projection\0") + " FROM " + sql + " WHERE " + condition + ")"
            }
            bindings.push({ alias, fields: table.columns.map(({ name, type }, i) => ({
                name, type, origin: { table: table.name, field: name }, ...(window && { physical: "c" + i }),
            })) })
        }
        sql += " AS " + quote(alias)
        if (!index && !ref.join && !ref.on) return sql
        if (typeof ref.join !== "string" || !sqlJoins.includes(ref.join)) reject("请使用有明确关联条件的 " + sqlJoins.join(" 或 ") + "。")
        return ref.join + " " + sql + " ON " + mappedJoin(ref.on, resolve, expr, alias, context)
    }).join(" ")
    return { base, from, resolve, expr, bind, direct: direct && bindings.length === 1, bindings }
}

function distinctFlag(input: unknown) {
    const flag = input && typeof input === "object" ? node(input, "type").type : input
    if (flag && flag !== "DISTINCT") reject("仅支持 SELECT 或 SELECT DISTINCT。")
    return !!flag
}

function select(input: unknown, context: Context, inherited: Map<string, Dataset>, depth: number) {
    if (depth > sqlLimits.selectDepth || ++context.cost > sqlLimits.totalSelects) reject("查询复杂度过高。")
    const statement = node(input, "type with distinct columns into from where groupby having orderby limit _next set_op")
    if (statement.type !== "select") reject("查询只允许单条只读 SELECT。")
    if (statement.into && Object.values(node(statement.into)).some(v => v != null)) reject()
    const { engine } = context
    const { quote, page } = queryDialect(engine)
    const distinct = distinctFlag(statement.distinct)
    const ctes = new Map(inherited)
    const nested = (value: unknown): Dataset => {
        const inner = node(value)
        return select(inner.type === "select" ? inner : node(value, "ast tableList columnList parentheses").ast, context, ctes, depth + 1)
    }
    for (const item of statement.with ? list(statement.with, sqlLimits.ctesPerSelect) : []) {
        const definition = node(item, "name stmt")
        const name = identifier(node(definition.name).value)
        if (ctes.has(name) || context.tables.some(t => nameKey(t.name, engine) === nameKey(name, engine))) reject("临时结果名称不能与已有表名重复。")
        ctes.set(name, nested(definition.stmt))
    }
    const { base, from, resolve, expr, bind, direct, bindings } = bindSources(statement.from, context, ctes, nested)
    const fields: Output[] = []
    const bucket = depth === 0 ? context.input?.bucket : undefined
    const columns = list(statement.columns, sqlLimits.columnsPerSelect).map((input, index) => {
        const column = node(input, "type expr as")
        if (column.type && column.type !== "expr") reject()
        const raw = node(column.expr)
        const output = column.as ?? columnName(raw, engine)
        if (!output) reject(`SELECT 第 ${index + 1} 项缺少输出名称。请用 AS 为统计或计算表达式指定唯一的输出名称，例如 COUNT(*) AS total。`)
        const name = identifier(output)
        if (fields.some(f => nameKey(f.name, engine) === nameKey(name, engine)) ||
            (engine === "postgresql" && Buffer.byteLength(name) > 63)) reject(`SELECT 第 ${index + 1} 项的输出名称重复或过长。请为每个结果列指定唯一且长度有效的别名。`)
        const field = expr(raw)
        if (bucket?.as === name) {
            if (!direct || dateBucketField(raw, engine) !== bucket.field) reject("时间轴应绑定单表的 DATE(时间字段) 输出。")
            // A trusted, server-generated calendar can contain one bound label
            // and multiple interval endpoints per slot. The SQL input and its
            // own bound expressions keep their independent complexity limits.
            const before = context.parameters.length
            field.sql = typeof bucket.expression === "string" ? bucket.expression : bucket.expression(bind)
            context.calendarBindings = context.parameters.length - before
            context.calendarBytes = field.sql.length
        }
        fields.push({ ...field, name, raw })
        return field.sql + " AS " + quote(name)
    })
    const where = statement.where ? " WHERE " + expr(statement.where).sql : ""
    const simple = direct && !statement.with && !statement._next && !distinct && !statement.groupby && !statement.having &&
        fields.every(field => field.origin) && context.cost === 1
    // Keep the private position out of DISTINCT, aggregate expressions and the public output.
    const position = depth === 0 && simple && context.tables[0]?.[snapshotScan] ? "\u0001pos" : undefined
    if (position) columns.push(quote(bindings[0]!.alias) + '."__pos" AS ' + quote(position))
    let sql = "SELECT " + (distinct ? "DISTINCT " : "") + columns.join(", ") + " FROM " + from
    sql += where
    const grouped = new Set<string>()
    let unprojectedGrouping = false
    const groups = statement.groupby ? list(node(statement.groupby).columns, sqlLimits.groupBy) : []
    if (statement.groupby) {
        const group = node(statement.groupby, "columns modifiers")
        if (group.modifiers && list(group.modifiers).some(Boolean)) reject()
        sql += " GROUP BY " + groups.map(col => {
            const item = node(col)
            const ref = columnName(item, engine)
            let output = outputReference(item, fields, engine)
            if (ref && bindings.some(b => b.fields.some(f => f.name === ref))) {
                const source = resolve(item)
                if (output && output.sql !== source.sql) reject("GROUP BY 中字段与输出别名重名，请限定表名或使用列序号。")
                output = fields.find(f => f.sql === source.sql)
                if (!output) {
                    unprojectedGrouping = true
                    return source.sql
                }
            }
            if (!output) {
                unprojectedGrouping = true
                return expr(item).sql
            }
            grouped.add(output.name)
            return String(fields.indexOf(output) + 1)
        }).join(", ")
    }
    if (bucket && (!grouped.has(bucket.as) || groups.length !== grouped.size ||
        fields.some(f => grouped.has(f.name) && f.name !== bucket.as && !f.origin))) {
        reject("时间轴需要与单个 DATE 分组表达式和别名一致，其他分组需直接引用输出字段。")
    }
    if (statement.having) sql += " HAVING " + expr(statement.having, engine === "postgresql" ? undefined : fields).sql
    const order = sortOutputs(statement.orderby, fields, engine, resolve)
    if (order.length) sql += " ORDER BY " + order.map(o => {
        const output = fields.find(f => f.name === o.field)!
        const snapshot = engine === "file" || context.tables[0]?.api || context.tables[0]?.[snapshotScan]
        // Sort before a native LIMIT as well, using the resolved field to avoid a shadowing alias.
        const key = snapshot && output.origin && output.type === "DATETIME" ? "shuriva_instant(" + output.sql + ")" : quote(o.field)
        return key + " " + o.direction
    }).join(", ")
    const limit = limitClause(statement.limit)
    if (limit) sql += " " + page(limit.count, limit.offset)
    if (statement._next) {
        if (order.length || limit || typeof statement.set_op !== "string" || !sqlUnions.includes(statement.set_op)) reject()
        const next: Dataset = select(statement._next, context, ctes, depth + 1)
        if (node(statement._next).orderby || limitClause(node(statement._next).limit) || next.fields.length !== fields.length ||
            fields.some((f, i) => f.type.toLowerCase() !== next.fields[i]!.type.toLowerCase())) reject("UNION 列数和类型需要一致，请对合并结果排序。")
        sql += " " + statement.set_op.toUpperCase() + " " + next.sql
        fields.forEach(f => { delete f.origin })
    }
    if (sql.length > 65536 + (depth === 0 ? context.calendarBytes : 0)) reject()
    for (const [name, value] of ctes) if (!inherited.has(name) && !value.referenced) reject("存在未引用的临时结果。")
    const annotations = statement._next ? undefined : describeOutput(fields, grouped, distinct, engine)
    // A chart may replay a group on a separate scan only when a single physical
    // dimension and all row predicates survive unchanged. Rebuild the WHERE via
    // the expression visitor so aliases and bound values belong to the target.
    const key = depth === 0 && direct && context.cost === 1 && groups.length === 1 && !statement.having &&
        !statement._next && !limit && !distinct ? fields.find(field => grouped.has(field.name)) : undefined
    const physical = key?.origin?.field ?? (key && dateBucketField(key.raw, engine))
    const predicate = statement.where ? (bind: Bind) => expr(statement.where, undefined, bind).sql : undefined
    const grouping = key && physical ? {
        output: key.name, field: physical, calendar: !key.origin, predicate,
    } : undefined
    const inspection = depth === 0 && direct && context.cost === 1 && !distinct && !limit && !statement.groupby &&
        !statement.having && !statement._next && (simple || annotations?.measures?.length === fields.length) ? { predicate } : undefined
    // A GROUP BY expression need not appear among the projected columns.
    const directSource = direct && !statement.with && !statement._next && context.cost === 1
    // A positive top-level LIMIT without an offset cannot trim a single
    // aggregate row. Only flag limits that could affect the result.
    const limited = !!limit && (!limit.count || !!limit.offset || !!groups.length || !annotations?.measures?.length)
    return { sql, fields, order, base, simple, grouped: groups.length > 0, annotations, grouping, inspection, position, streamable: simple && !!inspection,
        unprojectedGrouping, directSource, filtered: !!(statement.where || statement.having), limited, rowLimit: limit }
}

export function compileDataset(text: string, tables: readonly TableInfo[], engine: DatasourceEngine,
    relations: readonly QueryRelation[] = [], qualifier = "", access?: SourceAccess,
    parametersByName: Record<string, QueryParameter> = {}, input?: Input) {
    const dialect = queryDialect(engine)
    const context: Context = { engine, tables, relations, qualifier, named: parametersByName, input, scans: 0,
        parameters: [], placeholders: new Set(), used: new Map(), mappings: new Set(), cost: 0, calendarBytes: 0, calendarBindings: 0 }
    const result = select(parseRead(text, engine), context, new Map(), 0)
    if (Object.keys(parametersByName).some(key => !context.placeholders.has(key))) reject("parameters 包含未引用的参数，请核对 SQL 占位符。")
    if (access) for (const [name, fields] of context.used) {
        const rule = policyTable(access, name)
        for (const field of fields) allowField(rule, field)
    }
    if (input && (context.scans !== 1 || result.base !== input.table)) {
        reject("组件输入必须绑定到唯一且明确的基表引用。")
    }
    const parameters: QueryParameter[] = []
    const positions = engine === "postgresql" ? new Map<string, string>() : undefined
    // Bind in output SQL order, even when a derived table occurs more than once.
    const sql = result.sql.split("\0").map((fragment, index) => {
        if (index % 2 === 0) return fragment
        if (fragment === "projection") {
            const fields = context.used.get(input!.table)!
            return fields.size ? Array.from(fields, dialect.quote).join(", ") : "1 AS " + dialect.quote("row_value")
        }
        const prior = positions?.get(fragment)
        if (prior) return prior
        if (parameters.length >= sqlLimits.bindings + context.calendarBindings || !/^\d+$/.test(fragment)) reject()
        const value = context.parameters[Number(fragment)]
        if (value === undefined || (typeof value === "number" && (!Number.isFinite(value) ||
            (Number.isInteger(value) && !Number.isSafeInteger(value))))) reject("SQL 参数超出类型范围，大整数请用精确文本传入。")
        parameters.push(typeof value === "boolean" && (engine === "sqlite" || engine === "file") ? Number(value) : value)
        const position = input?.parentBind ? input.parentBind(value) : dialect.parameter(parameters.length)
        positions?.set(fragment, position)
        return position
    }).join("")
    const name = result.base
    const base = tables.find(t => t.name === name)
    if (!base) reject()
    const keys = base.columns.filter(column => column.primaryKeyPosition)
    const key = keys.length === 1 && keys[0]?.primaryKeyPosition === 1 && keys[0]?.nullable !== true && base.kind !== "view" ? keys[0] : undefined
    const primary = result.simple && key && result.fields.find(f => f.origin?.field === key.name)
    const identity = primary && key ? { table: name, field: key.name, output: primary.name } : undefined
    const table: TableInfo = { name, columns: result.fields.map(({ name, type, origin }) => {
        const source = origin && tables.find(t => t.name === origin.table)?.columns.find(c => c.name === origin.field)
        const details = source && source.type === type ? source : undefined
        return { name, type: type || "text", nullable: result.simple ? details?.nullable ?? true : true,
            ...(identity?.output === name && { primaryKeyPosition: 1, nullable: false }),
            ...(details?.unsigned && { unsigned: true as const }),
            ...(details?.precision != null && { precision: details.precision }),
            ...(details?.scale != null && { scale: details.scale }),
            ...(details?.maxLength != null && { maxLength: details.maxLength }),
            ...(details?.enumValues && { enumValues: details.enumValues }),
        }
    }) }
    const origins = new Map(result.fields.map(f => [f.name, f.origin]))
    return { sql, parameters, table, identity, annotations: result.annotations, grouped: result.grouped,
        unprojectedGrouping: result.unprojectedGrouping, directSource: result.directSource, filtered: result.filtered, limited: result.limited, rowLimit: result.rowLimit,
        grouping: result.grouping, inspection: result.inspection, order: result.order,
        dependencies: context.used, relations: context.mappings, origins, simple: result.simple, position: result.position, streamable: result.streamable }
}
