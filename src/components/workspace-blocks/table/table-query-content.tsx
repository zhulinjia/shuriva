import type { ReactNode } from "react"
import { Skeleton } from "@/components/ui/skeleton"
import { WorkspaceQueryContent } from "../shared/query-content"
import type { BlockResult } from "../shared/types"
import { tablePages } from "./page-numbers"

export type TableResult = BlockResult & { retained: boolean }

function TableSkeleton({ limit }: { limit: number }) {
    return (
        <div role="status" className="max-h-[65dvh] overflow-hidden px-3">
            <span className="sr-only">正在读取数据…</span>
            {Array.from({ length: Math.min(limit, 10) + 1 }, (_, index) => (
                <div key={index} className="flex h-9 items-center gap-6 border-b last:border-0">
                    <Skeleton className="h-4 w-1/6" />
                    <Skeleton className="h-4 w-1/3" />
                    <Skeleton className="h-4 w-1/4" />
                </div>
            ))}
        </div>
    )
}

export function TableQueryContent({ result, offset, limit, keepViewport, children }: {
    result: TableResult
    offset: number
    limit: number
    keepViewport: boolean
    children: (rows: BlockResult["rows"]) => ReactNode
}) {
    return <>
        {(result.retained || keepViewport) && result.pending && (
            <div role="status" className="pointer-events-none relative z-20 h-0">
                <span className="absolute inset-x-0 top-0 h-0.5 bg-primary/60 motion-safe:animate-pulse" />
                <span className="sr-only">{keepViewport ? "正在读取数据…" : `正在读取第 ${tablePages(offset, limit).current} 页…`}</span>
            </div>
        )}
        <WorkspaceQueryContent result={result} retained={result.retained}
            loading={keepViewport ? children([]) : <TableSkeleton limit={limit} />}>
            {children}
        </WorkspaceQueryContent>
    </>
}
