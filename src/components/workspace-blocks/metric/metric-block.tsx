import { Indicator } from "./indicator"
import { QueryBlock } from "../shared/query-content"
import { WorkspaceMetricValue } from "../shared/metric-value"
import { transformColumn } from "../shared/transform-display"
import type { QueryBlockProps } from "../shared/types"

export function MetricBlock({ component, query, source, result }: QueryBlockProps<"metric">) {
    const transformed = transformColumn(component, component.field, result.transforms, 1)
    return (
        <QueryBlock id={component.id} title={component.title} fieldLabels={component.fieldLabels} source={source} query={query} result={result}>
            {(rows) => <><WorkspaceMetricValue value={rows[0]?.[component.field]} display={transformed} />
                {(!transformed || transformed.state === "ready") &&
                    <Indicator options={component.kpi} value={rows[0]?.[component.field]} />}
            </>}
        </QueryBlock>
    )
}
