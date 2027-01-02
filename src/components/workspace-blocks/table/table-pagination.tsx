import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight } from "lucide-react"
import { useId, useState, type KeyboardEvent } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { Pagination, PaginationContent, PaginationEllipsis, PaginationItem } from "@/components/ui/pagination"
import { pageNumbers, parsePageNumber, tablePages } from "./page-numbers"

type PaginationProps = {
    offset: number
    limit: number
    count: number
    hasMore: boolean
    pending: boolean
    failed?: boolean
    total?: number
    loaded?: number
    continuous?: number
    totalFailed?: boolean
    onRetryTotal?: () => void
    onPage: (offset: number) => void
    defaultLimit?: number
    onLimit?: (size: number) => void
}

function usePageInput(last: number, goTo: (page: number) => void) {
    const [invalid, setInvalid] = useState(false)
    const errorId = useId()
    function onPageInput(event: KeyboardEvent<HTMLInputElement>) {
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return
        event.preventDefault()
        const input = event.currentTarget
        const page = parsePageNumber(input.value, last)
        setInvalid(page === undefined)
        if (page !== undefined) {
            input.value = String(page)
            goTo(page)
        }
        input.select()
    }
    return { invalid, errorId, clearInvalid: () => setInvalid(false), onPageInput }
}

function PageControls({ offset, limit, hasMore, pending, failed, onPage, current, pages, maxPage }:
    PaginationProps & ReturnType<typeof tablePages>) {
    const last = Math.min(pages ?? maxPage, maxPage)
    const { invalid, errorId, clearInvalid, onPageInput } = usePageInput(last, goTo)
    const atLimit = current >= maxPage
    const canAdvance = !failed && (pages === undefined ? hasMore : current < pages)
    const capped = pages !== undefined ? pages > maxPage : hasMore && atLimit

    function goTo(page: number) {
        const next = (page - 1) * limit
        if (!pending && page >= 1 && page <= last && next !== offset) onPage(next)
    }

    return (
        <>
            <PaginationContent className="ml-auto">
                <PaginationItem className="hidden @sm:block">
                    <Button type="button" size="icon-sm" variant="ghost" title="首页" aria-label="首页"
                        disabled={!offset || pending} onClick={() => goTo(1)}><ChevronFirst /></Button>
                </PaginationItem>
                <PaginationItem>
                    <Button type="button" size="icon-sm" variant="ghost" title="上一页" aria-label="上一页"
                        disabled={!offset || pending} onClick={() => goTo(Math.max(1, current - 1))}><ChevronLeft /></Button>
                </PaginationItem>
                {pages !== undefined && pageNumbers(current, pages).map((page) => (
                    <PaginationItem key={page} className="hidden @3xl:block">
                        {typeof page === "number" ? (
                            <Button
                                type="button" size="sm" variant={page === current ? "default" : "ghost"}
                                className="min-w-7 px-1.5 text-xs aria-[current=page]:opacity-100"
                                aria-label={`第 ${page} 页`} aria-current={page === current ? "page" : undefined}
                                disabled={pending || (page - 1) * limit === offset || page > last}
                                onClick={() => goTo(page)}
                            >{page}</Button>
                        ) : <PaginationEllipsis className="size-6" />}
                    </PaginationItem>
                ))}
                {pages ? (
                    <PaginationItem className="flex items-center gap-1.5 @3xl:order-last @3xl:ml-2">
                        <span className="hidden @3xl:inline">跳至</span>
                        <Input
                            key={offset + ":" + limit}
                            className="h-7 w-11 px-1 text-center text-xs text-foreground md:text-xs"
                            style={{ width: Math.max(5, String(last).length + 2) + "ch" }}
                            aria-label="跳转页码" title={`输入 1 至 ${last}，按回车跳转`}
                            inputMode="numeric" enterKeyHint="go" autoComplete="off" defaultValue={current}
                            aria-invalid={invalid} aria-describedby={invalid ? errorId : undefined}
                            disabled={pending} onFocus={(event) => event.currentTarget.select()}
                            onChange={clearInvalid}
                            onBlur={(event) => {
                                event.currentTarget.value = String(current)
                                clearInvalid()
                            }}
                            onKeyDown={onPageInput}
                        />
                        <span className="hidden @3xl:inline">页</span>
                        <span className="whitespace-nowrap @3xl:hidden">/ {pages}</span>
                    </PaginationItem>
                ) : <PaginationItem className="px-1">第 {current} 页</PaginationItem>}
                <PaginationItem>
                    <Button type="button" size="icon-sm" variant="ghost" title="下一页" aria-label="下一页"
                        disabled={!canAdvance || pending || atLimit} onClick={() => goTo(current + 1)}><ChevronRight /></Button>
                </PaginationItem>
                {pages !== undefined && (
                    <PaginationItem className="hidden @sm:block">
                        <Button type="button" size="icon-sm" variant="ghost" title="末页" aria-label="末页"
                            disabled={pending || offset === (pages - 1) * limit || capped} onClick={() => goTo(pages)}><ChevronLast /></Button>
                    </PaginationItem>
                )}
            </PaginationContent>
            {invalid && <span role="alert" id={errorId} className="basis-full text-right text-destructive">请输入 1 至 {last} 的整数页码。</span>}
            {capped && <span role="status" className="basis-full text-right text-warning">最多可翻至第 {maxPage} 页，请缩小查询范围。</span>}
        </>
    )
}

export function WorkspacePagination(props: PaginationProps) {
    const { offset, limit, count, total, totalFailed, onRetryTotal, hasMore, pending, failed, defaultLimit, onLimit } = props
    const position = tablePages(offset, limit, total)
    const { current, pages } = position
    const range = count === 1 ? String(offset + 1) : `${offset + 1}–${offset + count}`
    const multiple = offset > 0 || (!failed && (hasMore || (pages ?? 0) > 1))
    if (failed && !multiple && !onLimit) return null

    return (
        <Pagination aria-label="表格分页"
            className="@container flex-wrap items-center justify-start gap-1.5 border-t px-2 py-2 text-xs text-muted-foreground tabular-nums">
            <div className="flex flex-wrap items-center gap-2">
                <span aria-live="polite" className="inline-flex flex-wrap items-center gap-1.5">
                    {pending && !count && total === undefined ? `正在读取第 ${current} 页…` : failed ? "本页读取失败" : total !== undefined ? (
                        <>
                            <span>共 {total.toLocaleString("zh-CN")} 条</span>
                            {multiple && <span className="hidden @3xl:inline">· {pages} 页</span>}
                        </>
                    ) : totalFailed ? (
                        <>
                            总数暂不可用
                            {onRetryTotal && <Button type="button" size="xs" variant="link" className="px-0"
                                disabled={pending} onClick={onRetryTotal}>重新统计</Button>}
                        </>
                    ) : props.loaded !== undefined ? (
                        <span>已读取 {props.loaded.toLocaleString("zh-CN")} 条源记录
                            {props.continuous !== undefined && props.continuous < props.loaded && `（从首行连续 ${props.continuous} 条）`}</span>
                    ) : "正在统计…"}
                    {!failed && count > 0 && <span className="sr-only">第 {current} 页 · 第 {range} 条</span>}
                </span>
                {onLimit && (
                    <NativeSelect size="sm" aria-label="每页条数" value={limit} disabled={pending}
                        className="[&>select]:pr-6 [&>select]:pl-2 [&>select]:text-xs [&>svg]:right-1.5 [&>svg]:size-3.5"
                        onChange={(event) => onLimit(Number(event.target.value))}>
                        {[...new Set([defaultLimit ?? limit, limit, 10, 20, 50, 100, 200])].sort((a, b) => a - b).map((size) =>
                            <option key={size} value={size}>每页 {size} 条</option>)}
                    </NativeSelect>
                )}
            </div>
            {multiple && <PageControls {...props} {...position} />}
        </Pagination>
    )
}
