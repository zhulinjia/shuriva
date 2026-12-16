import { hashKey } from "@tanstack/react-query"
import type { WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import type { TableBlockProps } from "@/components/workspace-blocks/table"

// A transient same-page read may keep an input mounted, but only a confirmed result can authorize a click.
export function actionPage(params: WorkspaceRuntimeParams, result: TableBlockProps["result"]) {
    if (result.failure || !result.retained && result.status !== "ready") return
    return { id: hashKey([params]), rows: result.rows, ready: !result.pending && !result.retained }
}

export type ActionPage = ReturnType<typeof actionPage>

export function includesRows(page: ActionPage, id: string, rows: WorkspaceQueryRow[], key: string) {
    if (!page || page.id !== id) return false
    if (!rows.length) return true
    const current = new Map(page.rows.map(row => [row[key], row]))
    return rows.every(row => {
        const next = current.get(row[key])
        return next && (next === row || hashKey([next]) === hashKey([row]))
    })
}
