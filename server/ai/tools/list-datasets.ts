import { z } from "zod"
import type { WorkspaceToolDefinition, WorkspaceToolSource } from "./types.js"

const pageSize = 20
const inputSchema = z
    .object({
        sourceId: z.uuid().optional().describe("可选。仅列出该已选来源的表和视图。"),
        search: z.string().trim().max(120).optional().describe("可选。按数据集名称或业务说明搜索。"),
        cursor: z.number().int().min(0).max(5_000).optional().describe("可选。使用工具上次返回的 nextCursor。"),
    })
    .strict()

export function listDatasets(sources: readonly WorkspaceToolSource[]) {
    return {
        name: "list_datasets",
        description: "列出当前生成允许使用的表和视图及其所属来源。结果分页，只包含名称、类型和简短业务说明。",
        inputSchema,
        execute({ sourceId, search, cursor = 0 }) {
            if (sourceId && !sources.some((source) => source.id === sourceId)) {
                return { ok: false, code: "scope_restricted", message: "该来源在本次可用范围之外。" }
            }
            const keyword = search?.toLowerCase() ?? ""
            const matches = sources.flatMap((source) => {
                if (sourceId && source.id !== sourceId) return []
                return source.tables
                    .filter((table) => `${table.name} ${table.description ?? ""}`.toLowerCase().includes(keyword))
                    .map((table) => ({
                        sourceId: source.id,
                        tableName: table.name,
                        kind: table.kind,
                        description: table.description?.slice(0, 200),
                    }))
            })
            const next = cursor + pageSize
            return { ok: true, data: { datasets: matches.slice(cursor, next), nextCursor: next < matches.length ? next : null } }
        },
    } satisfies WorkspaceToolDefinition<"list_datasets", typeof inputSchema, unknown>
}
