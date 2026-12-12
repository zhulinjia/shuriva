import { displayValue } from "../display-value"
import type { ReactNode } from "react"
import type { UseQueryResult } from "@tanstack/react-query"
import { ArrowDown, ArrowUp } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { ApiError } from "@/services/api/http"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { getLookupMatchField } from "@shared/file-lookup"
import type { WorkspaceQuery } from "@shared/schemas/workspace"

type WorkspaceQueryResult = UseQueryResult<{ rows: WorkspaceQueryRow[] }>

export function WorkspaceComponentTitle({ title, source }: { title: string; source?: string }) {
    return (
        <div className="min-w-0">
            <h2 className="font-medium wrap-break-word">{title}</h2>
            {source && <p className="mt-1 text-xs text-muted-foreground wrap-break-word">{source}</p>}
        </div>
    )
}

export function WorkspaceRefreshButton({ result }: { result: WorkspaceQueryResult }) {
    if (!result.isSuccess) return null
    return (
        <Button type="button" size="sm" variant="ghost" disabled={result.isFetching} onClick={() => void result.refetch()}>
            {result.isFetching ? "正在重查…" : "重新查询"}
        </Button>
    )
}

export function WorkspaceQueryContent({
    result,
    emptyMessage = "没有符合条件的数据。",
    children,
}: {
    result: WorkspaceQueryResult
    emptyMessage?: string
    children: (rows: WorkspaceQueryRow[]) => ReactNode
}) {
    if (result.fetchStatus === "paused") {
        return <p className="p-5 text-sm text-muted-foreground" role="status">当前网络不可用，恢复连接后将重新读取。</p>
    }
    if (result.isPending) {
        return <p className="p-5 text-sm text-muted-foreground" role="status">正在读取数据…</p>
    }
    if (result.isError) {
        const { message, retryable } = getQueryFailure(result.error)
        return (
            <div className="flex flex-wrap items-center gap-2 p-5 text-sm text-destructive" role="alert">
                <span>{message}</span>
                {retryable && (
                    <Button type="button" size="sm" variant="outline" disabled={result.isFetching} onClick={() => void result.refetch()}>
                        重试
                    </Button>
                )}
            </div>
        )
    }
    return result.data.rows.length > 0 ? children(result.data.rows) : <p className="p-5 text-sm text-muted-foreground">{emptyMessage}</p>
}

function getQueryFailure(error: unknown) {
    const failed = { message: "此模块的数据读取失败，请检查数据源连接后重试。", retryable: true }
    if (!(error instanceof ApiError)) return failed
    if (error.code === "file_relation_unavailable") return { message: error.message, retryable: false }
    if (error.code === "file_source_changed") return { message: error.message, retryable: true }
    if (error.code === "invalid_query_result") return { message: error.message, retryable: true }
    switch (error.status) {
        case 0:
            return { message: error.message, retryable: true }
        case 400:
            return { message: "当前查询配置或筛选值不可用，请检查条件后再试。", retryable: false }
        case 401:
            return { message: "登录已过期，请重新登录。", retryable: false }
        case 403:
            return { message: "没有权限读取此模块的数据。", retryable: false }
        case 404:
            return { message: "此模块绑定的数据源或工作台已不存在。", retryable: false }
        case 409:
            return { message: "工作台版本已更新，请返回列表重新打开。", retryable: false }
        default:
            return failed
    }
}

export function WorkspaceTable({
    fields,
    rows,
    orderBy,
    onSort,
    rowKeyField,
    rowAction,
    lookup,
}: {
    fields: readonly string[]
    lookup?: WorkspaceQuery["lookup"]
    rows: readonly WorkspaceQueryRow[]
    orderBy: WorkspaceQuery["orderBy"]
    onSort: (order: NonNullable<WorkspaceQuery["orderBy"]>) => void
    rowKeyField?: string
    rowAction?: (row: WorkspaceQueryRow) => ReactNode
}) {
    const lookupFields = indexLookupFields(fields, lookup)
    return (
        <Table className="text-left">
            <TableHeader className="bg-muted/30">
                <TableRow>
                    {fields.map((field) => {
                        const direction = orderBy?.field === field ? orderBy.direction : undefined
                        const DirectionIcon = direction === "asc" ? ArrowUp : ArrowDown
                        const ariaSort = direction === "asc" ? "ascending" : direction === "desc" ? "descending" : undefined
                        return (
                            <TableHead key={field} scope="col" className="h-10 px-4" aria-sort={ariaSort}>
                                <button
                                    type="button"
                                    className="inline-flex items-center gap-1 hover:underline"
                                    onClick={() => onSort({ field, direction: direction === "asc" ? "desc" : "asc" })}
                                >
                                    {field}
                                    {direction && <DirectionIcon aria-hidden className="size-3.5" />}
                                </button>
                            </TableHead>
                        )
                    })}
                    {rowAction && <TableHead scope="col" className="px-4">操作</TableHead>}
                </TableRow>
            </TableHeader>
            <TableBody>
                {rows.map((row, index) => {
                    const id = rowKeyField && row[rowKeyField]
                    const key = typeof id === "string" || typeof id === "number" ? `record:${id}` : `index:${index}`
                    return (
                        <TableRow key={key}>
                            {fields.map((field) => (
                                <TableCell key={field} className="max-w-80 px-4 py-2 whitespace-normal wrap-break-word">
                                    {displayField(row, field, lookupFields)}
                                </TableCell>
                            ))}
                            {rowAction && <TableCell className="px-4 py-2">{rowAction(row)}</TableCell>}
                        </TableRow>
                    )
                })}
            </TableBody>
        </Table>
    )
}

export function WorkspacePagination({
    offset,
    limit,
    count,
    hasMore,
    pending,
    onPage,
}: {
    offset: number
    limit: number
    count: number
    hasMore: boolean
    pending: boolean
    onPage: (offset: number) => void
}) {
    if (offset === 0 && count === 0) return null
    return (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t p-3 text-xs text-muted-foreground">
            <span>当前显示 {count} 条</span>
            <div className="flex gap-2">
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={offset === 0 || pending}
                    onClick={() => onPage(Math.max(0, offset - limit))}
                >
                    上一页
                </Button>
                <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={!hasMore || pending || offset + limit > 1_000_000}
                    onClick={() => onPage(offset + limit)}
                >
                    下一页
                </Button>
            </div>
        </div>
    )
}

export function WorkspaceDetailValues({ fields, row, lookup }: { fields: readonly string[]; row: WorkspaceQueryRow; lookup?: WorkspaceQuery["lookup"] }) {
    const lookupFields = indexLookupFields(fields, lookup)
    return (
        <dl className="grid gap-3 p-5 sm:grid-cols-2">
            {fields.map((field) => (
                <div key={field}>
                    <dt className="text-xs text-muted-foreground">{field}</dt>
                    <dd className="mt-1 text-sm wrap-break-word">{displayField(row, field, lookupFields)}</dd>
                </div>
            ))}
        </dl>
    )
}

function indexLookupFields(fields: readonly string[], lookup: WorkspaceQuery["lookup"]) {
    if (!lookup) return
    return {
        matchField: getLookupMatchField(fields),
        aliases: new Set(lookup.fields.map((item) => item.as)),
    }
}

function displayField(row: WorkspaceQueryRow, field: string, lookup: ReturnType<typeof indexLookupFields>) {
    if (lookup && row[lookup.matchField] === 0 && lookup.aliases.has(field)) return "未匹配"
    return displayValue(row[field])
}
