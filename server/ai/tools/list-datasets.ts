import { listDatasetsInputSchema } from "../schemas/workspace-tool-input.js"
import { directoryRead } from "./directory-read.js"

const pageSize = 20
const maxSuggestions = 64
const maxSuggestionBytes = 12_000

export const listDatasets = directoryRead({
    name: "list_datasets",
    access: "directory",
    mode: "parallel",
    description: "分页列出获准的表、视图和只读接口。tableName 为表名、视图名或接口标识。search 按表名、已授权字段名和业务说明做字面匹配。未命中时可查阅候选目录或改用相关命名，不能仅凭名称认定业务含义。",
    inputSchema: listDatasetsInputSchema,
    empty: data => "datasets" in data && Array.isArray(data.datasets) && !data.datasets.length,
    project(matches, cursor, suggestions) {
        const next = cursor + pageSize
        const page: {
            datasets: typeof matches
            nextCursor: number | null
            availableTables?: { sourceId: string; tableName: string }[]
            catalogTruncated?: boolean
        } = { datasets: matches.slice(cursor, next), nextCursor: next < matches.length ? next : null }
        // The entity's own table may sit behind a similarly named event table on another page.
        // Hints are names only. They never become evidence rows or grant access to fields.
        if (cursor || (!suggestions && page.nextCursor === null)) return page
        const hints = suggestions ?? matches.slice(next)
        const availableTables = []
        let bytes = 1
        for (const { sourceId, tableName } of hints) {
            const hint = { sourceId, tableName }
            bytes += Buffer.byteLength(JSON.stringify(hint)) + 1
            if (availableTables.length >= maxSuggestions || bytes > maxSuggestionBytes) break
            availableTables.push(hint)
        }
        return { ...page, availableTables, catalogTruncated: availableTables.length < hints.length }
    },
})
