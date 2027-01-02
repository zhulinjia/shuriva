import { isDeepStrictEqual } from "node:util"
import { isApiEngine, type DatasourceEngine } from "../../shared/schemas/datasource.js"
import type { DatasourceTable } from "../../shared/schemas/datasource-metadata.js"
import { queryOperation, querySchema, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { SourceAccess } from "../../shared/schemas/source-access.js"
import { ServiceError } from "../errors.js"
import { compileDataset } from "./sql/select.js"
import { allowField, policyTable } from "./access-policy.js"
import { invalidParams } from "./filter-values.js"
import type { QueryRelation } from "./query-relations.js"
import { isDateTime } from "./field-capabilities.js"
export { isDateTime }

function unavailable(): never {
    throw new ServiceError("invalid_input", "查询引用的表或字段不可用，或重复选择了字段。", "workspace_field_unavailable")
}

export function applyTableOrder(query: WorkspaceQuery, orderBy: WorkspaceQuery["orderBy"]): WorkspaceQuery {
    return orderBy ? { ...query, orderBy } : query
}

// Only a direct, same-name projection can represent physical records for a write or a detail.
export function recordIdentity(dataset: ReturnType<typeof compileDataset>) {
    const key = dataset.identity
    if (!key || key.field !== key.output || dataset.dependencies.size !== 1) return
    for (const { name } of dataset.table.columns) {
        const origin = dataset.origins.get(name)
        if (!origin || origin.table !== key.table || origin.field !== name) return
    }
    return key.output
}

type NativeRead = Pick<WorkspaceQuery, "id" | "datasourceId" | "parameters" | "inputs" | "timeAxis"> &
    { sql: string; limit?: number }

// Both manual inspection and the assistant derive binding facts from the same SQL compiler.
// The caller supplies only its authorized schema. No client-supplied projection is trusted.
export function bindNativeRead(input: NativeRead, tables: readonly DatasourceTable[], engine: DatasourceEngine,
    relations: readonly QueryRelation[] = [], access?: SourceAccess) {
    const api = isApiEngine(engine)
    const dataset = compileDataset(input.sql, tables, api ? "sqlite" : engine, api ? [] : relations, "", access, input.parameters)
    const { table, annotations } = dataset
    const binding = api && tables.find(t => t.name === table.name)?.api
    if (api && (!binding || dataset.dependencies.size !== 1)) unavailable()
    const identity = !api && recordIdentity(dataset)
    const parsed = querySchema.safeParse({
        ...input, operation: queryOperation, table: table.name, fields: table.columns.map(c => c.name),
        ...(binding && { api: { revision: binding.revision } }),
        ...(identity && { identity }), ...(annotations && { annotations }),
    })
    if (!parsed.success) {
        throw new ServiceError("invalid_input", "SQL 输出列数量、名称或类型不符合工作台契约。请减少列数并使用唯一别名。", "sql_invalid")
    }
    return { query: parsed.data, columns: table.columns, order: dataset.order, simple: dataset.simple, grouped: dataset.grouped,
        unprojectedGrouping: dataset.unprojectedGrouping, directSource: dataset.directSource, filtered: dataset.filtered, limited: dataset.limited, rowLimit: dataset.rowLimit }
}

export function resolveQueryTable(
    query: WorkspaceQuery,
    tables: readonly DatasourceTable[],
    engine: DatasourceEngine,
    relations: readonly QueryRelation[] = [],
    qualifier = "",
    access?: SourceAccess,
    input?: Parameters<typeof compileDataset>[7],
) {
    if (isApiEngine(engine) !== !!query.api) unavailable()
    const { table: name, fields, api } = query
    const base = tables.find(t => t.name === name) ?? unavailable()
    if (api && (!base.api || base.api.revision !== api.revision || query.identity)) unavailable()
    if (api && query.timeAxis) {
        const { field } = query.timeAxis
        if (access) allowField(policyTable(access, name), field)
        if (!base.columns.some(c => c.name === field && isDateTime(c.type))) invalidParams("接口时间轴需要日期或日期时间字段。")
    }
    if (!query.sql) invalidParams("需要提供只读 SQL。")
    const dataset = api
        ? compileDataset(query.sql, [base], "sqlite", [], "", access, query.parameters, input)
        : compileDataset(query.sql, tables, engine, relations, qualifier, access, query.parameters, input)
    const { table } = dataset
    if (table.name !== name || table.columns.length !== fields.length ||
        table.columns.some((column, index) => fields[index] !== column.name)) {
        invalidParams("SQL 输出名称或顺序与组件绑定不一致，请重新绑定输出列。")
    }
    if (query.identity && recordIdentity(dataset) !== query.identity) invalidParams("查询输出与声明的主键不一致。请检查单表主键、关联和输出字段，重新绑定查询。")
    if (query.annotations && !isDeepStrictEqual(query.annotations, dataset.annotations)) {
        invalidParams("查询结果描述与 SQL 实际输出不符，请按查询结果重新生成绑定。")
    }
    if (query.orderBy && !fields.includes(query.orderBy.field)) unavailable()
    const inputs = new Set(query.inputs)
    const columns = [...table.columns.filter(c => !inputs.has(c.name))]
    for (const field of inputs) {
        const column = base.columns.find(c => c.name === field) ?? unavailable()
        if (access) allowField(policyTable(access, name), field)
        columns.push(column)
    }
    if (query.filters.some(f => !columns.some(c => c.name === f.field))) unavailable()
    return { table, inputTable: { ...table, columns }, outputTable: table, dataset }
}
