import { lazy, Suspense } from "react"
import { BlockIssue } from "../shared/block-status"
import { QueryBlock } from "../shared/query-content"
import type { QueryBlockProps } from "../shared/types"

const ChartView = lazy(() => import("./chart-view"))

export function ChartBlock({ component, query, source, result }: QueryBlockProps<"chart">) {
    return (
        <QueryBlock title={component.title} source={source} query={query} result={result}>
            {(rows) => (
                <Suspense fallback={(
                    <p role="status" className="p-5 text-label text-muted-foreground">
                        <BlockIssue status="loading" />
                        正在加载图表…
                    </p>
                )}>
                    <ChartView component={component} rows={rows} query={query} />
                </Suspense>
            )}
        </QueryBlock>
    )
}
