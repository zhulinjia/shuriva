import { z } from "zod"
import { getWorkspaceFieldType } from "../../workspaces/runtime-validation.js"
import type { WorkspaceToolDataset, WorkspaceToolDefinition } from "./types.js"

const pageSize = 40
const inputSchema = z
    .object({
        sourceId: z.uuid().describe("目标数据集所属的已选来源 ID。"),
        tableName: z.string().min(1).max(255).describe("目标表或视图的准确名称。"),
        cursor: z.number().int().min(0).max(10_000).optional().describe("可选。使用工具上次返回的 nextCursor 读取后续字段。"),
    })
    .strict()

export function describeDataset(getDataset: (sourceId: string, tableName: string) => WorkspaceToolDataset | undefined) {
    return {
        name: "describe_dataset",
        description: "读取已授权数据集的字段、类型、主键、可见关系和业务说明。字段可分页。结果不含数据记录。",
        inputSchema,
        execute({ sourceId, tableName, cursor = 0 }) {
            const dataset = getDataset(sourceId, tableName)
            if (!dataset) return { ok: false, code: "scope_restricted", message: "该数据集在本次可用范围之外。" }
            const end = cursor + pageSize
            const columns = dataset.columns.slice(cursor, end).map((column) => ({
                name: column.name,
                type: column.type,
                valueType: getWorkspaceFieldType(column.type, dataset.engine),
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
                    relations: dataset.relations.slice(0, 8).map(({ description, ...relation }) => ({
                        ...relation,
                        description: description?.slice(0, 200),
                    })),
                    relationsTruncated: dataset.relations.length > 8,
                    warnings: dataset.warnings,
                },
            }
        },
    } satisfies WorkspaceToolDefinition<"describe_dataset", typeof inputSchema, unknown>
}
