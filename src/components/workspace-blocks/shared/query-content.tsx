import type { StatisticLabels } from "@shared/schemas/workspace-blocks/statistic-labels"
import type { ReactNode } from "react"
import { Database } from "lucide-react"
import { QueryInspector } from "./query-inspector"
import { WorkspaceRefresh } from "./auto-refresh"
import { EditTargetButton } from "./edit-target"
import { Button } from "@/components/ui/button"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { describeFilters, describeGrouping } from "./query-description"
import type { BlockResult } from "./types"

export function WorkspaceSource({ source }: { source?: string }) {
    if (!source) return null
    return (
        <span className="inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground" title={source}>
            <Database aria-hidden="true" className="size-3 shrink-0" />
            <span className="truncate">{source}</span>
        </span>
    )
}

export function WorkspaceQueryActions({ id, title, result, paused, leading, children, count }: {
    id: string; count?: boolean
    title: string; result: BlockResult; paused?: boolean; leading?: ReactNode; children?: ReactNode
}) {
    return (
        <div className="ml-auto flex max-w-full flex-wrap items-center justify-end empty:hidden">
            <EditTargetButton id={id} title={title} count={count} />
            {leading}
            <QueryInspector title={title} result={result} />
            <WorkspaceRefresh result={result} paused={paused} />
            {children}
        </div>
    )
}

export function WorkspaceComponentTitle({ title, source }: { title: string; source?: string }) {
    return (
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
            <h2 className="min-w-0 font-medium wrap-anywhere group-data-[same-title=true]/preview:hidden">{title}</h2>
            <WorkspaceSource source={source} />
        </div>
    )
}

export function WorkspaceQueryDescription({ query, fieldLabels, unit }: {
    query: WorkspaceQuery; fieldLabels?: StatisticLabels; unit?: string
}) {
    const details = [query.filters.length && describeFilters(query.filters, fieldLabels), describeGrouping(query, fieldLabels, unit)].filter(Boolean).join(" · ")
    return details ? <p className="min-w-0 basis-full text-xs text-muted-foreground wrap-anywhere">{details}</p> : null
}

export function WorkspaceReadError({ result, retained }: { result: BlockResult; retained?: boolean }) {
    if (!result.failure) return null
    const { message, guidance, retryable } = result.failure
    return (
        <div className="flex flex-wrap items-center gap-2 p-5 text-sm text-destructive" role="alert">
            <div className="min-w-0 wrap-anywhere">
                <p>{message}</p>
                {guidance && <p className="mt-1 text-muted-foreground">{guidance}</p>}
            </div>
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
    emptyMessage = result.emptyMessage ?? "没有符合条件的数据。",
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
    if (result.failure && !retained) return <>
        {result.retainOnFailure && !!result.rows.length && children(result.rows)}
        <WorkspaceReadError result={result} retained={result.retainOnFailure && !!result.rows.length} />
    </>
    return result.rows.length > 0 ? children(result.rows) : <p className="p-5 text-sm text-muted-foreground">{emptyMessage}</p>
}

export function QueryBlock({ id, title, source, query, result, children, fieldLabels, actions }: {
    id: string
    actions?: ReactNode
    fieldLabels?: StatisticLabels
    title: string
    source?: string
    query: WorkspaceQuery
    result: BlockResult
    children: (rows: WorkspaceQueryRow[]) => ReactNode
}) {
    return (
        <section aria-label={title} className="min-w-0 rounded-lg border bg-card">
            <div className="flex flex-wrap items-center gap-x-2 border-b px-4 py-2 max-[880px]:px-3">
                <WorkspaceComponentTitle title={title} source={source} />
                <WorkspaceQueryActions id={id} title={title} result={result} leading={actions ?? result.transformControl} />
                <WorkspaceQueryDescription query={query} fieldLabels={fieldLabels} />
            </div>
            {result.queryControls}
            <WorkspaceQueryContent result={result}>{children}</WorkspaceQueryContent>
        </section>
    )
}
