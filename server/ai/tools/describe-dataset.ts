import { datasetParameters, describeDatasetInputSchema } from "../schemas/workspace-tool-input.js"
import { controlField } from "../../datasources/field-capabilities.js"
import type { WorkspaceToolContext, WorkspaceToolDefinition } from "./types.js"
import { bindingIssue } from "./diagnostic.js"

export const datasetPageSize = 40

export const describeDataset = {
    name: "describe_dataset",
    description: "从 directory 直接选表，分页查看已授权字段、类型和业务说明。数据库还提供主键和关系，接口提供运行时输入、分页、排序及自动读取能力。无业务记录。不能把字段行号当作表引用。",
    inputSchema: describeDatasetInputSchema,
    forStep: ({ defaults }) => ({ outline: datasetParameters(describeDatasetInputSchema, defaults) }),
    execute({ sourceId, tableName, cursor = 0, relationCursor = 0 },
        { getDataset, recordPage, inspectionTarget }: Pick<WorkspaceToolContext, "getDataset" | "recordPage" | "inspectionTarget">) {
        const dataset = getDataset(sourceId, tableName)
        if (!dataset) return bindingIssue(["tableName"], "请使用当前来源已授权目录中的表名或接口标识。", "dataset", true)
        const { api } = dataset
        const end = cursor + datasetPageSize
        const columns = dataset.columns.slice(cursor, end).map((column) => {
            const field = controlField(column.type, dataset.engine)
            const inspection = !api && inspectionTarget?.(sourceId, tableName, column.name)
            return {
                name: column.name,
                type: column.type,
                valueType: field?.valueType,
                ...(!api && { controlOperators: field?.operators ?? [] }),
                ...inspection,
                nullable: column.nullable,
                description: column.description?.slice(0, 350),
            }
        })
        const relations = dataset.relations.slice(relationCursor, relationCursor + 8)
        recordPage?.(sourceId, tableName, columns.map(({ name }) => name), relations)
        return {
            ok: true,
            data: {
                sourceId,
                name: dataset.name,
                engine: dataset.engine,
                kind: api ? dataset.engine : dataset.kind,
                // Project capabilities explicitly. Binding revisions and raw input choices stay server-side.
                ...(api && { api: {
                    inputs: api.inputs.map(({ key, label, type, required, list }) => ({
                        key, label: label?.slice(0, 48), type, required: !!required, ...(list && { list }),
                    })),
                    pagination: api.pagination, total: api.total, automatic: api.automatic,
                    sort: api.sort.filter(key => columns.some(c => c.name === key)),
                } }),
                description: dataset.description?.slice(0, 350),
                columns,
                nextCursor: end < dataset.columns.length ? end : null,
                primaryKey: dataset.primaryKey,
                rowKeyField: dataset.rowKeyField,
                relations: relations.map(({ description, ...relation }) => ({
                    ...relation,
                    description: description?.slice(0, 200),
                })),
                relationsTruncated: relationCursor + 8 < dataset.relations.length,
                nextRelationCursor: relationCursor + 8 < dataset.relations.length ? relationCursor + 8 : null,
                warnings: dataset.warnings,
            },
        }
    },
} satisfies WorkspaceToolDefinition<"describe_dataset", typeof describeDatasetInputSchema, unknown>
