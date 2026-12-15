import type { StatisticLabels } from "@shared/schemas/workspace-blocks/statistic-labels"
import type { ReactNode } from "react"
import { Database, RefreshCw } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { describeFilters, describeGrouping } from "./query-description"
import type { BlockResult } from "./types"

export function WorkspaceComponentTitle({ title, source, query, fieldLabels, unit }: {
    title: string; source?: string; query?: WorkspaceQuery; fieldLabels?: StatisticLabels; unit?: string
}) {
    const details = [query?.filters.length && describeFilters(query.filters, fieldLabels), describeGrouping(query, fieldLabels, unit)].filter(Boolean).join(" · ")
    return (
        <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline gap-x-2">
                <h2 className="font-medium wrap-break-word group-data-[same-title=true]/preview:hidden">{title}</h2>
                {source && (
                    <p className="inline-flex min-w-0 items-center gap-1 text-xs text-muted-foreground" title="查询来源">
                        <Database aria-hidden="true" className="size-3 shrink-0" />
                        <span className="wrap-anywhere">{source}</span>
                    </p>
                )}
            </div>
            {details && <p className="mt-1 text-xs text-muted-foreground wrap-anywhere">{details}</p>}
        </div>
    )
}

export function WorkspaceRefreshButton({ result, onRefresh = result.refresh }: {
    result: BlockResult & { retained?: boolean }
    onRefresh?: () => void
}) {
    if (result.status !== "ready" && !result.retained) return null
    const last = result.updatedAt ? new Date(result.updatedAt).toLocaleTimeString() : undefined
    return (
        <Button type="button" size="icon-sm" variant="ghost" aria-label="重新查询" aria-busy={result.refreshing}
            title={last ? "重新查询 · 上次更新 " + last : "重新查询"} disabled={result.pending} onClick={onRefresh}>
            <RefreshCw aria-hidden="true" className={result.refreshing ? "animate-spin" : undefined} />
        </Button>
    )
}

export function WorkspaceReadError({ result, retained }: { result: BlockResult; retained?: boolean }) {
    if (!result.failure) return null
    const { message, retryable } = result.failure
    return (
        <div className="flex flex-wrap items-center gap-2 p-5 text-sm text-destructive" role="alert">
            <span>{message}</span>
            {retained && <span>更新失败，仍显示上次结果，仅供查看。</span>}
            {retryable && (
                <Button type="button" size="sm" variant="outline" disabled={result.refreshing} onClick={() => result.refresh()}>
                    重试
                </Button>
            )}
        </div>
    )
}

export function WorkspaceQueryContent({
    result,
    emptyMessage = "没有符合条件的数据。",
    retained = false,
    loading,
    children,
}: {
    result: BlockResult
    emptyMessage?: string
    retained?: boolean
    loading?: ReactNode
    children: (rows: WorkspaceQueryRow[]) => ReactNode
}) {
    if (result.status === "paused") {
        return <p className="p-5 text-sm text-muted-foreground" role="status">当前网络不可用，恢复连接后将重新读取。</p>
    }
    if (result.status === "loading" && !retained) {
        return loading ?? <p className="p-5 text-sm text-muted-foreground" role="status">正在读取数据…</p>
    }
    if (result.failure && !retained) return <WorkspaceReadError result={result} />
    return result.rows.length > 0 ? children(result.rows) : <p className="p-5 text-sm text-muted-foreground">{emptyMessage}</p>
}

export function QueryBlock({ title, source, query, result, children, fieldLabels }: {
    fieldLabels?: StatisticLabels
    title: string
    source?: string
    query: WorkspaceQuery
    result: BlockResult
    children: (rows: WorkspaceQueryRow[]) => ReactNode
}) {
    return (
        <section aria-label={title} className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b p-4 max-[880px]:px-3 max-[880px]:py-2">
                <WorkspaceComponentTitle title={title} source={source} query={query} fieldLabels={fieldLabels} />
                {result.transformControl}
                <WorkspaceRefreshButton result={result} />
            </div>
            <WorkspaceQueryContent result={result}>{children}</WorkspaceQueryContent>
        </section>
    )
}
