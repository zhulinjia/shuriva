import { getWorkspacePrimaryKey } from "../../../../shared/datasource-metadata.js"
import type { RecordForm } from "../../../../shared/schemas/database.js"
import type { DatasourceSchema } from "../../../../shared/schemas/datasource-metadata.js"
import { isPlainRowsQuery, type WorkspaceDocument, type WorkspaceQuery } from "../../../../shared/schemas/workspace.js"
import { fieldContext } from "../datasources/field-permission-model.js"

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>
export type InsertField = RecordForm["fields"][number]

export function insertChoices(schema: DatasourceSchema, query: WorkspaceQuery, table: Table) {
    const target = schema.tables.find(t => t.name === query.table)
    const unavailable = "此来源或表不支持申请新增，请检查数据源设置。"
    if (schema.warnings.length) return "来源结构不完整，请重新读取。"
    if (schema.fileRevision || target?.kind !== "table" || target.api || target.partitioned ||
        table.queryId !== query.id || table.form?.standalone || !isPlainRowsQuery(query)) return unavailable
    const context = fieldContext(target, schema.preferences, false)
    if (!context.available || context.rule?.insert === false) return unavailable
    const key = getWorkspacePrimaryKey(target)
    if (!key || key.nullable !== false || !query.fields.includes(key.name)) {
        return "表格需要包含数据库的非空单列主键。请先核对查询字段。"
    }
    const access = context.inspect(key)
    if (!access.readable || access.field?.mask) return "需要读取未脱敏的主键，请先核对数据源权限。"
    const choices = target.columns.flatMap(column => {
        const field = column.name
        const { readable, field: rule } = context.inspect(column)
        if (!query.fields.includes(field) || column.generated || !readable || rule?.mask || rule?.write === false) return []
        const display = table.columns?.find(c => c.field === field)
        // Record forms submit raw source values. A converted column heading is not an input unit.
        const converted = display?.scale && display.scale !== "unit"
        const unit = display?.scale === "cents" ? "原值，分" : "原值"
        const label = converted ? field.slice(0, 110) + "（" + unit + "）" : display?.label
        const hint = column.hasDefault ? "有默认值" :
            column !== key && column.nullable === false && column.hasDefault === false ? "非空且无默认值，建议设为必填" : ""
        return [{ field, label, type: column.type, hint }]
    })
    return choices.length ? { keyField: key.name, choices } : "当前查询没有可填写字段。"
}

export function moveInsertField(fields: InsertField[], index: number, offset: -1 | 1) {
    const next = index + offset
    const current = fields[index]
    const adjacent = fields[next]
    return current && adjacent ? fields.with(index, adjacent).with(next, current) : fields
}
