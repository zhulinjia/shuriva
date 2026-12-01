import type { DatasourceColumn, DatasourceTable } from "../../src/shared/datasource-metadata.js"
import { WORKSPACE_QUERY_FILTER_LIMIT } from "../../src/shared/workspace-schema.js"
import type { WorkspaceControl, WorkspaceDocument, WorkspaceQuery } from "../../src/shared/workspace-schema.js"
import type { DatasourceEngine } from "../datasources/contracts.js"
import { validateFilterOperands, validateQueryIdentifiers } from "../datasources/query.js"
import { ServiceError } from "../errors.js"

export type WorkspaceBindingSource = {
    engine: DatasourceEngine
    tables: readonly DatasourceTable[]
    primaryKeyTables: readonly DatasourceTable[]
}

type DataComponent = Exclude<WorkspaceDocument["components"][number], { type: "placeholder" }>
type SourceLookup = (datasourceId: string) => WorkspaceBindingSource | undefined
type RowBinding = { keyField: string; tableQuery: WorkspaceQuery }
type ComponentBinding = {
    component: DataComponent
    query: WorkspaceQuery
    controls?: WorkspaceControl[]
    row?: RowBinding
}

const TEXT_TYPES = new Set([
    "char",
    "character",
    "character varying",
    "varchar",
    "nchar",
    "nvarchar",
    "native character",
    "text",
    "clob",
    "tinytext",
    "mediumtext",
    "longtext",
])
const INTEGER_TYPES = new Set(["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "int2", "int4", "int8", "unsigned big int"])
const NUMBER_TYPES = new Set(["numeric", "decimal", "dec", "real", "double", "double precision", "float", "float4", "float8"])

export function getWorkspaceFieldType(type: string, engine: DatasourceEngine): WorkspaceControl["valueType"] | undefined {
    const name = type.toLowerCase().trim().replace(/\s*\(\s*\d+(?:\s*,\s*\d+)?\s*\)$/, "")
    if (TEXT_TYPES.has(name)) return "text"
    if (INTEGER_TYPES.has(name)) return "integer"
    if (NUMBER_TYPES.has(name)) return "number"
    if (name === "date") return "date"
    if (name === "boolean" || (name === "bool" && engine !== "mysql")) return "boolean"
}

export function getWorkspacePrimaryKey(table: DatasourceTable): DatasourceColumn | undefined {
    if (table.kind === "view") return undefined
    const keys = table.columns.filter((column) => column.primaryKeyPosition)
    return keys.length === 1 && keys[0]?.primaryKeyPosition === 1 ? keys[0] : undefined
}

export function getFixedRowFilters(query: WorkspaceQuery, row: RowBinding): WorkspaceQuery["filters"] {
    if (row.tableQuery.id === query.id) return query.filters
    return [...row.tableQuery.filters, ...query.filters]
}

function boundQuery(document: WorkspaceDocument, queryId: string): WorkspaceQuery {
    const query = document.queries.find((item) => item.id === queryId)
    if (!query) throw new ServiceError("invalid_input", "组件绑定的查询不存在。", "workspace_invalid_query")
    return query
}

export function getWorkspaceComponentBinding(document: WorkspaceDocument, componentId: string): ComponentBinding {
    const interactive = document.version === 2 ? document.components.find((item) => item.id === componentId) : undefined
    const component = document.version === 2 ? interactive : document.components.find((item) => item.id === componentId)
    if (!component || component.type === "placeholder") throw new ServiceError("not_found", "没有可查询的工作台组件。")
    const query = boundQuery(document, component.queryId)
    if (interactive?.type === "table") return { component, query, controls: interactive.controls }
    if (interactive?.type !== "detail" || !interactive.rowFrom) return { component, query }

    const { componentId: tableId, keyField } = interactive.rowFrom
    const table = document.components.find((item) => item.id === tableId)
    if (table?.type !== "table") {
        throw new ServiceError("invalid_input", "行详情必须绑定到同一工作台中的表格。", "workspace_invalid_row_binding")
    }
    const tableQuery = boundQuery(document, table.queryId)
    if (tableQuery.datasourceId !== query.datasourceId || tableQuery.table !== query.table || !tableQuery.fields.includes(keyField)) {
        throw new ServiceError("invalid_input", "行详情和表格必须查询同一张表，并由表格返回行主键。", "workspace_invalid_row_binding")
    }
    return { component, query, row: { keyField, tableQuery } }
}

function validateBoundQuery(query: WorkspaceQuery, getSource: SourceLookup): { source: WorkspaceBindingSource; table: DatasourceTable } {
    const source = getSource(query.datasourceId)
    if (!source) throw new ServiceError("invalid_input", "工作台使用的数据源不在可用范围内。", "workspace_source_unavailable")
    try {
        query.filters.forEach(validateFilterOperands)
    } catch {
        throw new ServiceError("invalid_input", "包含筛选需要文本，空值仅支持等于和不等于。", "workspace_invalid_filter_operand")
    }
    try {
        return { source, table: validateQueryIdentifiers(query, source.tables) }
    } catch {
        throw new ServiceError("invalid_input", "工作台引用的表或字段不可用，或查询重复选择了字段。", "workspace_field_unavailable")
    }
}

function validateControls(
    controls: readonly WorkspaceControl[],
    table: DatasourceTable,
    engine: DatasourceEngine,
    fixedConditionCount: number,
): void {
    const runtimeConditionCount = controls.reduce((count, control) => count + (control.operator === "range" ? 2 : 1), 0)
    if (fixedConditionCount + runtimeConditionCount > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError(
            "invalid_input",
            `固定条件和筛选控件合计最多可用 ${WORKSPACE_QUERY_FILTER_LIMIT} 项条件。请减少固定条件或筛选控件。`,
            "workspace_invalid_control_binding",
        )
    }
    const columns = new Map(table.columns.map((column) => [column.name, column]))
    for (const control of controls) {
        const field = columns.get(control.field)
        const actualType = field && getWorkspaceFieldType(field.type, engine)
        const compatibleOperator =
            control.operator === "eq" ||
            (control.operator === "contains" && actualType === "text") ||
            (control.operator === "range" && (actualType === "integer" || actualType === "number" || actualType === "date"))
        if (!actualType || actualType !== control.valueType || !compatibleOperator) {
            throw new ServiceError(
                "invalid_input",
                "筛选控件必须绑定到可用字段，且筛选方式与数据库字段类型一致。",
                "workspace_invalid_control_binding",
            )
        }
    }
}

export function validateWorkspaceComponentBinding(
    binding: ComponentBinding,
    getSource: SourceLookup,
): "text" | "integer" | undefined {
    const { controls, query, row } = binding
    const { source, table } = validateBoundQuery(query, getSource)
    if (controls) validateControls(controls, table, source.engine, query.filters.length)
    if (!row) return undefined

    validateBoundQuery(row.tableQuery, getSource)
    const fullTable = source.primaryKeyTables.find((item) => item.name === table.name)
    const key = fullTable && getWorkspacePrimaryKey(fullTable)
    const keyType = key && getWorkspaceFieldType(key.type, source.engine)
    if (!key || key.name !== row.keyField || (keyType !== "integer" && keyType !== "text")) {
        throw new ServiceError("invalid_input", "行详情需要一个可验证的文本或整数单列主键。", "workspace_invalid_row_binding")
    }
    if (getFixedRowFilters(query, row).length + 1 > WORKSPACE_QUERY_FILTER_LIMIT) {
        throw new ServiceError("invalid_input", "表格与行详情的固定条件过多，无法添加主键条件。", "workspace_invalid_row_binding")
    }
    return keyType
}

/** For AI, supply only scoped tables and keep full primary key metadata server-side. */
export function validateWorkspaceBindings(document: WorkspaceDocument, getSource: SourceLookup): void {
    for (const query of document.queries) validateBoundQuery(query, getSource)
    if (document.version === 1) return

    for (const component of document.components) {
        if (component.type === "placeholder") continue
        validateWorkspaceComponentBinding(getWorkspaceComponentBinding(document, component.id), getSource)
    }
}
