import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { WORKSPACE_QUERY_OFFSET_LIMIT } from "@shared/schemas/workspace"

export function WorkspacePagination({
    offset,
    limit,
    count,
    hasMore,
    pending,
    onPage, defaultLimit, onLimit,
}: {
    offset: number
    limit: number
    count: number
    hasMore: boolean
    pending: boolean
    onPage: (offset: number) => void
    defaultLimit?: number
    onLimit?: (size: number) => void
}) {
    if (offset === 0 && count === 0) return null
    const atLimit = hasMore && offset + limit > WORKSPACE_QUERY_OFFSET_LIMIT
    const page = Math.floor(offset / limit) + 1
    const range = count === 1 ? String(offset + 1) : `${offset + 1}–${offset + count}`
    const position = count ? `第 ${page} 页 · 第 ${range} 条` : `第 ${page} 页`
    return (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-xs text-muted-foreground max-[880px]:px-2">
            <span aria-live="polite" className="tabular-nums">{pending && !count ? `正在读取第 ${page} 页…` : position}</span>
            <div className="flex flex-wrap items-center gap-1.5">
                {onLimit && (
                    <NativeSelect size="sm" aria-label="每页条数" value={limit} disabled={pending}
                        onChange={(event) => onLimit(Number(event.target.value))}>
                        {[...new Set([defaultLimit ?? limit, limit, 10, 20, 50, 100, 200])].sort((a, b) => a - b).map((size) =>
                            <option key={size} value={size}>每页 {size} 条</option>)}
                    </NativeSelect>
                )}
                {offset > 0 && onLimit && <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => onPage(0)}>首页</Button>}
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
                    disabled={!hasMore || pending || atLimit}
                    onClick={() => onPage(offset + limit)}
                >
                    下一页
                </Button>
            </div>
            {atLimit && <span role="status" className="text-warning">还有更多记录，已达翻页上限，请缩小查询范围。</span>}
        </div>
    )
}
