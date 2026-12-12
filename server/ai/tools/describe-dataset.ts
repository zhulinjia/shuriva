import { describeDatasetInputSchema } from "../schemas/workspace-tool-input.js"
import { datasourceFieldType } from "../../datasources/field-capabilities.js"
import type { WorkspaceToolContext, WorkspaceToolDefinition } from "./types.js"

const pageSize = 40

export const describeDataset = {
    name: "describe_dataset",
    description: "读取已授权数据集的字段、类型、主键、可见关系和业务说明。字段可分页。结果不含数据记录。",
    inputSchema: describeDatasetInputSchema,
    execute({ sourceId, tableName, cursor = 0, relationCursor = 0 }, { getDataset }: Pick<WorkspaceToolContext, "getDataset">) {
        const dataset = getDataset(sourceId, tableName)
        if (!dataset) return { ok: false, code: "scope_restricted", message: "该数据集在本次可用范围之外。" }
        const end = cursor + pageSize
        const columns = dataset.columns.slice(cursor, end).map((column) => ({
            name: column.name,
            type: column.type,
            valueType: datasourceFieldType(column.type, dataset.engine),
            nullable: column.nullable,
            description: column.description?.slice(0, 350),
        }))
        return {
            ok: true,
            data: {
                sourceId,
                name: dataset.name,
                kind: dataset.kind,
                description: dataset.description?.slice(0, 350),
                columns,
                nextCursor: end < dataset.columns.length ? end : null,
                primaryKey: dataset.primaryKey,
                rowKeyField: dataset.rowKeyField,
                relations: dataset.relations.slice(relationCursor, relationCursor + 8).map(({ description, ...relation }) => ({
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
