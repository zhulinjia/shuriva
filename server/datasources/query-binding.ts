import { isClockUnit } from "../../shared/time-grain.js"
import type { DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { DatasourceColumn, DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { queryModel, type StructuredQuery, type workspaceAggregateFunctions } from "../../shared/schemas/workspace-query.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { ServiceError } from "../errors.js"
import { compileDataset } from "./sql/select.js"
import { datasourceFieldType, isDateTime } from "./field-capabilities.js"
export { isDateTime } from "./field-capabilities.js"
import { invalidParams } from "./filter-values.js"
import { supportsLookup, type QueryRelation } from "./query-relations.js"

function unavailable(): never {
    throw new ServiceError("invalid_input", "查询引用的表或字段不可用，或重复选择了字段。", "workspace_field_unavailable")
}

function unavailableLookup(engine: DatasourceEngine): never {
    if (engine === "file") {
        throw new ServiceError("invalid_input", "查询引用的文件表关系已失效，请检查数据源关系和工作台绑定。", "file_relation_unavailable")
    }
    throw new ServiceError("invalid_input", "关联不可用，请检查同源关系、目标主键和字段。", "workspace_relation_unavailable")
}

function fieldDetails({ type, unsigned, precision, scale, maxLength, enumValues }: DatasourceColumn) {
    return { type, ...(unsigned && { unsigned }), ...(precision != null && { precision }),
        ...(scale != null && { scale }), ...(maxLength && { maxLength }), ...(enumValues && { enumValues }) }
}

export function aggregateOutput(fn: typeof workspaceAggregateFunctions[number], column: DatasourceColumn, engine: DatasourceEngine) {
    if (fn === "count" || fn === "countDistinct") return { type: "integer", nullable: false }
    const type = datasourceFieldType(column.type, engine)
    const numeric = type === "integer" || type === "number"
    if (fn === "sum" || fn === "avg") {
        if (!numeric) invalidParams("求和与平均值需要数值字段。")
        return { type: "numeric", nullable: true }
    }
    if (numeric || type === "text" || isDateTime(column.type)) return { ...fieldDetails(column), nullable: true }
    invalidParams("最小值与最大值需要可比较的数值、文本或日期字段。")
}

function referencedInputs(query: WorkspaceQuery) {
    return new Set([
        ...query.fields, ...query.filters.map(({ field }) => field),
        ...(query.aggregates ?? []).flatMap(({ fn, field }) => fn === "countRows" ? [] : [field]), query.timeBucket?.field, query.orderBy?.field,
    ])
}

/** After validating the full binding, a user sort can remove the only reference to a lookup alias. */
export function applyTableOrder(query: WorkspaceQuery, orderBy: WorkspaceQuery["orderBy"]): WorkspaceQuery {
    if (!orderBy) return query
    const sorted = { ...query, orderBy }
    if (!query.lookup) return sorted
    const used = referencedInputs(sorted)
    const fields = query.lookup.fields.filter(({ as }) => used.has(as))
    return { ...sorted, lookup: fields.length ? { ...query.lookup, fields } : undefined }
}

/** Resolve the exact schema at each stage. WHERE sees input columns only, and
 * projected results never expose source fields that SQL has grouped away. */
export function resolveQueryTable(
    query: WorkspaceQuery,
    tables: readonly DatasourceTable[],
    engine: DatasourceEngine,
    relations: readonly QueryRelation[] = [],
    reservedNames?: ReadonlySet<string>,
    qualifier = "",
    access?: import("../../shared/schemas/source-access.js").SourceAccess,
) {
    const model = queryModel(query)
    if (model.kind === "invalid") invalidParams(model.message)
    if (isApiEngine(engine) !== (model.kind === "api")) unavailable()
    if (model.kind === "api") {
        const { table: name, fields, api } = model.query
        const table = tables.find(item => item.name === name)
        if (!table?.api || table.api.revision !== api.revision || new Set(fields).size !== fields.length) unavailable()
        const columns = new Map(table.columns.map(column => [column.name, column]))
        const outputTable = { name, columns: fields.map(field => columns.get(field) ?? unavailable()) }
        return { table, inputTable: table, outputTable, grouped: false, relation: undefined, dataset: undefined }
    }
    if (model.kind === "sql") {
        const { sql, table: name, fields, filters, orderBy } = model.query
        const dataset = compileDataset(sql, tables, engine, relations, qualifier, access)
        const { table } = dataset
        if (table.name !== name || table.columns.length !== fields.length ||
            table.columns.some((column, index) => fields[index] !== column.name) ||
            filters.some(({ field }) => !fields.includes(field)) ||
            (orderBy && !fields.includes(orderBy.field))) unavailable()
        return { table, inputTable: table, outputTable: table, grouped: false, relation: undefined, dataset }
    }
    return structuredProjection(model.query, tables, engine, relations, reservedNames)
}

function structuredProjection(query: StructuredQuery, tables: readonly DatasourceTable[], engine: DatasourceEngine,
    relations: readonly QueryRelation[], reservedNames?: ReadonlySet<string>) {
    const base = tables.find((item) => item.name === query.table)
    if (!base || new Set(query.fields).size !== query.fields.length) unavailable()
    const names = new Set(base.columns.map((column) => column.name.toLowerCase()))
    const reserve = (alias: string) => {
        const name = alias.toLowerCase()
        if (!name.trim() || name.includes("\0") || ["__proto__", "prototype", "constructor"].includes(name) ||
            names.has(name) || reservedNames?.has(name) || (engine === "postgresql" && Buffer.byteLength(alias) > 63)) {
            invalidParams("字段别名无效、重复或与已有字段冲突。")
        }
        names.add(name)
    }

    const inputs = new Map(base.columns.map((column) => [column.name, column]))
    let relation: QueryRelation | undefined
    const { lookup, timeBucket, groupBy = [], aggregates = [], having = [] } = query
    const grouped = Boolean(groupBy.length || aggregates.length)
    if (grouped && query.distinct) invalidParams("去重不能与分组或聚合一起使用。")
    if (lookup) {
        const candidates = relations.filter(({ id }) => id === lookup.relationId)
        relation = candidates[0]
        const target = tables.find(({ name }) => name === relation?.toTable)
        if (candidates.length !== 1 || !relation || relation.fromTable !== query.table || !target ||
            !supportsLookup(base, target, relation, engine)) unavailableLookup(engine)
        const used = referencedInputs(query)
        for (const { field, as } of lookup.fields) {
            const column = target.columns.find((item) => item.name === field)
            if (!column || !used.has(as)) unavailableLookup(engine)
            reserve(as)
            inputs.set(as, { name: as, ...fieldDetails(column), description: column.description, nullable: true })
        }
    }
    if (query.filters.some(({ field }) => !inputs.has(field))) unavailable()
    const inputTable = { ...base, columns: [...inputs.values()] }
    const columns = new Map(inputs)
    if (timeBucket) {
        const column = inputs.get(timeBucket.field)
        if (!column) unavailable()
        if (!groupBy.includes(timeBucket.as) || !isDateTime(column.type)) invalidParams("时间汇总需要日期或时间字段并按分组别名分组。")
        reserve(timeBucket.as)
        columns.set(timeBucket.as, { name: timeBucket.as, type: isClockUnit(timeBucket.unit) ? "datetime" : "date", nullable: column.nullable })
    }
    if (new Set(groupBy).size !== groupBy.length || groupBy.some((name) => !columns.has(name))) unavailable()

    const measures = new Set<string>()
    for (const { fn, field, as } of aggregates) {
        reserve(as)
        measures.add(as)
        if (fn === "countRows") {
            if (field !== "*") invalidParams("按行计数时 field 只能为 *。")
            columns.set(as, { name: as, type: "integer", nullable: false })
            continue
        }
        const column = inputs.get(field)
        if (!column) unavailable()
        columns.set(as, { name: as, ...aggregateOutput(fn, column, engine) })
    }
    if (having.some(({ field }) => !measures.has(field))) invalidParams("聚合筛选需要引用聚合字段别名。")
    if (grouped && (groupBy.length + measures.size !== query.fields.length ||
        query.fields.some((name) => !groupBy.includes(name) && !measures.has(name)))) {
        invalidParams("分组查询必须且只能输出全部分组维度与聚合字段。")
    }
    if (query.orderBy) {
        if ((grouped || query.distinct) && !query.fields.includes(query.orderBy.field)) invalidParams("去重或分组只能按结果字段排序。")
        if (!columns.has(query.orderBy.field)) unavailable()
    }
    const output = query.fields.map((name) => columns.get(name) ?? unavailable())
    const table = { ...base, columns: [...columns.values()] }
    const outputTable = { name: base.name, columns: output }
    return { table, inputTable, outputTable, relation, grouped, dataset: undefined }
}
