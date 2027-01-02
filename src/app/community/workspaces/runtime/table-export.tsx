import { useLayoutEffect, useRef, useState } from "react"
import { Download } from "lucide-react"
import type { TableExportOptions, TableExportRequest } from "@shared/schemas/table-export"
import type { TableBlockProps } from "@/components/workspace-blocks/table"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { ApiError } from "@/services/api/http"
import { downloadTable, tableExportOptions, type ExportQuery } from "@/services/api/table-export"
import { saveDownload } from "./save-download"

type Page = Parameters<NonNullable<TableBlockProps["exportControl"]>>[0]
type Props = {
    workspaceId: string
    component: TableBlockProps["component"]
    query: ExportQuery
    page: Page
    ready: boolean
    prepareAll?: () => void
    onExpired?: () => void
    updatedAt?: number
}

type Review = {
    request: AbortController
    signature: string
    rows: Page["rows"]
    options?: TableExportOptions
    error?: string
}

function failure(error: unknown) {
    if (error instanceof ApiError) {
        if (error.status === 413) return "导出内容过大，请减少字段或缩小筛选范围。"
        if (/[\u4e00-\u9fff]/.test(error.message)) return error.message
        if (error.status === 403) return "当前无权导出这些数据。"
        if (error.status === 409 || error.status === 410) return "数据或权限已变化，请重新核对当前页。"
    }
    return "导出失败，请检查网络和查询条件后重新导出。"
}

function selectedRows(page: Page, fields: string[]) {
    return page.selected.map(index => {
        const row = page.rows[index]
        if (!row || fields.some(field => !Object.hasOwn(row, field))) throw new ApiError(409, "选中行数据不完整，请重新选择。")
        return { index, values: fields.map(field => row[field]!) }
    })
}

function ExportForm({ options, page, columns, submit, close, prepareAll }: {
    prepareAll?: () => void
    options: TableExportOptions
    page: Page
    columns: Props["component"]["columns"]
    submit: (input: Pick<TableExportRequest, "scope" | "format" | "fields">) => Promise<void>
    close: () => void
}) {
    const [selected, setSelected] = useState(() => page.visibleFields.filter(field => options.fields.includes(field)))
    const [scope, setScope] = useState<TableExportRequest["scope"]>(page.selected.length ? "selected" : "page")
    const [format, setFormat] = useState<TableExportRequest["format"]>("csv")
    const [pending, setPending] = useState(false)
    const [error, setError] = useState("")
    const downloading = useRef(false)
    const order = [...new Set([...page.visibleFields, ...options.fields])].filter(field => options.fields.includes(field))
    async function download() {
        if (!selected.length || downloading.current) return
        downloading.current = true
        setPending(true)
        setError("")
        try {
            await submit({ scope, format, fields: order.filter(field => selected.includes(field)) })
        } catch (reason) {
            setError(failure(reason))
        } finally {
            downloading.current = false
            setPending(false)
        }
    }
    return <form className="grid min-h-0 grid-rows-[minmax(0,1fr)_auto] gap-4" onSubmit={e => { e.preventDefault(); void download() }}>
        <fieldset disabled={pending} className="grid min-w-0 gap-3 overflow-y-auto overscroll-contain">
            <div className="flex flex-wrap gap-3">
                <label className="grid min-w-0 grow gap-1.5">导出范围
                    <NativeSelect className="w-full" value={scope} onChange={e => setScope(e.target.value as TableExportRequest["scope"])}>
                        <option value="page">当前页（{page.rows.length} 行）</option>
                        <option value="selected" disabled={!page.selected.length}>勾选行（{page.selected.length} 行）</option>
                        <option value="all" disabled={options.snapshotComplete === false}>全部筛选结果</option>
                    </NativeSelect>
                </label>
                <label className="grid grow gap-1.5">文件格式
                    <NativeSelect className="w-full" value={format} onChange={e => setFormat(e.target.value === "xlsx" ? "xlsx" : "csv")}>
                        <option value="csv">CSV</option>
                        <option value="xlsx">Excel (.xlsx)</option>
                    </NativeSelect>
                </label>
            </div>
            {options.snapshotComplete === false && <div className="text-xs text-muted-foreground">
                接口数据尚未完整加载，可导出当前页或勾选行。
                {prepareAll && <Button type="button" size="xs" variant="link" onClick={() => { close(); prepareAll() }}>
                    从接口加载全部数据后再导出
                </Button>}
            </div>}
            {scope === "all" && <p className="text-xs text-muted-foreground">保留当前筛选，跨页导出最多 {options.limit} 行。超过上限请缩小范围。</p>}
            {scope === "selected" && <p className="text-xs text-muted-foreground">下载前会核对勾选行的原始值，数据变化时将停止导出。</p>}
            <FieldSelection fields={order} columns={columns} selected={selected} update={setSelected} />
            {error && <p role="alert" className="text-sm wrap-anywhere text-destructive">{error}</p>}
        </fieldset>
        <DialogFooter className="flex-row justify-end">
            <Button type="button" variant="outline" onClick={close}>{pending ? "取消导出" : "取消"}</Button>
            <Button type="submit" disabled={pending || !selected.length}>{pending ? "正在导出…" : "确认下载"}</Button>
        </DialogFooter>
    </form>
}

function FieldSelection({ fields, columns, selected, update }: {
    fields: string[]
    columns: Props["component"]["columns"]
    selected: string[]
    update: (next: string[]) => void
}) {
    const labels = new Map(columns?.filter(column => column.label && column.label !== column.field)
        .map(column => [column.field, column.label]))
    return <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-1 border-b pb-2">
            <span className="mr-auto">导出字段（{selected.length}/{fields.length}）</span>
            <Button type="button" size="xs" variant="ghost" onClick={() => update(fields)}>全选</Button>
            <Button type="button" size="xs" variant="ghost" onClick={() => update([])}>清空</Button>
        </div>
        <div className="grid grid-cols-1 gap-2 p-1 pt-3 sm:grid-cols-2">
            {fields.map(field => <label key={field} className="flex min-w-0 items-center gap-2 wrap-anywhere">
                <input type="checkbox" checked={selected.includes(field)}
                    onChange={e => update(e.target.checked ? [...selected, field] : selected.filter(value => value !== field))} />
                {labels.has(field) ? <span>{labels.get(field)} <span className="text-muted-foreground">({field})</span></span> : field}
            </label>)}
        </div>
    </div>
}

export function TableExport({ page, workspaceId, query, component, updatedAt, ready, onExpired, prepareAll }: Props) {
    const [review, setReview] = useState<Review>()
    const signature = JSON.stringify([workspaceId, query, updatedAt, page.selected, page.visibleFields])
    const request = review?.request
    const stale = review && (!ready || review.rows !== page.rows || review.signature !== signature || request?.signal.aborted)
    useLayoutEffect(() => {
        if (stale) request?.abort()
        return () => request?.abort()
    }, [request, stale])
    function close() {
        request?.abort()
        setReview(undefined)
    }
    async function open() {
        if (!ready || review) return
        const request = new AbortController()
        const start = { request, signature, rows: page.rows }
        setReview(start)
        try {
            const options = await tableExportOptions(workspaceId, query, request.signal)
            if (!request.signal.aborted) setReview({ ...start, options })
        } catch (error) {
            if (!request.signal.aborted) {
                if (error instanceof ApiError && error.code === "api_snapshot_expired") onExpired?.()
                setReview({ ...start, error: failure(error) })
            }
        }
    }
    async function submit(input: Pick<TableExportRequest, "scope" | "format" | "fields">) {
        if (stale || !review?.options) return
        const signal = review.request.signal
        const file = await downloadTable(workspaceId, {
            ...query, ...input, token: review.options.token,
            selected: input.scope === "selected" ? selectedRows(page, input.fields) : undefined,
        }, signal).catch(error => {
            if (!signal.aborted && error instanceof ApiError && error.code === "api_snapshot_expired") onExpired?.()
            throw error
        })
        signal.throwIfAborted()
        saveDownload(file, component.title + "." + input.format)
        close()
    }
    return <Dialog open={!!review} onOpenChange={value => value ? void open() : close()}>
        <DialogTrigger render={<Button type="button" size="icon-sm" variant="ghost" aria-label="导出数据"
            title={page.fullPage ? "导出数据" : "切换为表格后可导出"} disabled={!ready} />}>
            <Download aria-hidden />
        </DialogTrigger>
        {review && <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] sm:max-w-md">
            <DialogHeader className="pr-8">
                <DialogTitle className="wrap-anywhere">导出数据 · {component.title}</DialogTitle>
                <DialogDescription>仅导出获准字段的原始值，不应用显示脚本或格式。默认勾选当前可见列。</DialogDescription>
            </DialogHeader>
            {stale ? <p role="alert">当前页已变化，请关闭窗口后重新导出。</p> :
                review.error ? <p role="alert" className="text-destructive">{review.error}</p> :
                review.options ? <ExportForm prepareAll={prepareAll} page={page} columns={component.columns} options={review.options} close={close} submit={submit} /> :
                    <p role="status">正在核对导出权限…</p>}
        </DialogContent>}
    </Dialog>
}
