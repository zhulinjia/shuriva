import { isApiEngine } from "../../../shared/schemas/datasource.js"
import { listDatasetsInputSchema } from "../schemas/workspace-tool-input.js"
import type { WorkspaceToolDefinition } from "./types.js"

const pageSize = 20
const maxSuggestions = 64
const maxSuggestionBytes = 12_000

export const listDatasets = {
    name: "list_datasets",
    description: "分页列出获准的表、视图和只读接口。tableName 为表名、视图名或接口标识。search 按表名、已授权字段名、业务说明和术语做字面匹配。未命中时可查阅候选目录或改用相关命名，不能仅凭名称认定业务含义。",
    inputSchema: listDatasetsInputSchema,
    execute({ sourceId, search, cursor = 0 }, { sources, getDataset }) {
        const scoped = sources.filter((source) => !sourceId || source.id === sourceId)
        if (sourceId && !scoped.length) {
            return { ok: false, code: "scope_restricted", message: "该来源在本次可用范围之外。" }
        }
        const keyword = search?.toLowerCase() ?? ""
        const matches = scoped.flatMap((source) => {
            const engine = source.actions?.[0]?.engine
            const protocol = engine && isApiEngine(engine) ? engine : undefined
            return source.tables
                .filter((table) => `${table.name} ${table.description ?? ""}`.toLowerCase().includes(keyword) ||
                    !!getDataset(source.id, table.name)?.columns.some(c =>
                        c.name.toLowerCase().includes(keyword) ||
                        (c.capabilities?.read !== false && !c.capabilities?.masked && c.description?.toLowerCase().includes(keyword)) ||
                        c.businessRules?.some(rule => [rule.label, ...rule.aliases ?? []].some(
                            name => name.toLowerCase().includes(keyword)))))
                .map((table) => ({
                    sourceId: source.id,
                    tableName: table.name,
                    kind: protocol ?? table.kind,
                    description: table.description?.slice(0, 200),
                }))
        })
        const next = cursor + pageSize
        const page: {
            datasets: typeof matches
            nextCursor: number | null
            availableTables?: { sourceId: string; tableName: string }[]
            catalogTruncated?: boolean
        } = { datasets: matches.slice(cursor, next), nextCursor: next < matches.length ? next : null }
        // The entity's own table may sit behind a similarly named event table on another page.
        // Hints are names only. They never become evidence rows or grant access to fields.
        const missed = keyword && !matches.length
        if (cursor || (!missed && page.nextCursor === null)) return { ok: true, data: page }
        const hints = matches.length ? matches.slice(next) : scoped.flatMap((source) =>
            source.tables.map(({ name }) => ({ sourceId: source.id, tableName: name })),
        )
        const availableTables = []
        let bytes = 1
        for (const { sourceId, tableName } of hints) {
            const hint = { sourceId, tableName }
            bytes += Buffer.byteLength(JSON.stringify(hint)) + 1
            if (availableTables.length >= maxSuggestions || bytes > maxSuggestionBytes) break
            availableTables.push(hint)
        }
        return { ok: true, data: { ...page, availableTables, catalogTruncated: availableTables.length < hints.length } }
    },
} satisfies WorkspaceToolDefinition<"list_datasets", typeof listDatasetsInputSchema, unknown>
