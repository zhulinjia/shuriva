import { QueryBlock } from "../shared/query-content"
import { WorkspaceMetricValue } from "../shared/metric-value"
import type { QueryBlockProps } from "../shared/types"

export function MetricBlock({ component, query, source, result }: QueryBlockProps<"metric">) {
    return (
        <QueryBlock title={component.title} source={source} query={query} result={result}>
            {(rows) => <WorkspaceMetricValue value={rows[0]?.[component.field]} />}
        </QueryBlock>
    )
}
