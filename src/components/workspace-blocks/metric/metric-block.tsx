import { Indicator } from "./indicator"
import { QueryBlock } from "../shared/query-content"
import { WorkspaceMetricValue } from "../shared/metric-value"
import { transformColumn, transformText } from "../shared/transform-display"
import type { QueryBlockProps } from "../shared/types"

export function MetricBlock({ component, query, source, result }: QueryBlockProps<"metric">) {
    const transformed = transformColumn(component, component.field, result.transforms, 1)
    return (
        <QueryBlock id={component.id} title={component.title} fieldLabels={component.fieldLabels} source={source} query={query} result={result}>
            {(rows) => <>{transformed
                ? <WorkspaceMetricValue value={transformText(transformed, 0, component.valueFormat)} />
                : <WorkspaceMetricValue format={component.valueFormat} value={rows[0]?.[component.field]} />}
                <Indicator options={component.kpi} format={component.valueFormat}
                    value={transformed ? transformed.state === "ready" ? transformed.values[0] : undefined : rows[0]?.[component.field]} />
            </>}
        </QueryBlock>
    )
}
