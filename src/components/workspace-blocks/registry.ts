import type { ComponentType } from "react"
import { ChartBlock } from "./chart/chart-block"
import { CountBlock } from "./count/count-block"
import { DetailBlock } from "./detail/detail-block"
import { MetricBlock } from "./metric/metric-block"
import { PlaceholderBlock } from "./placeholder/placeholder-block"
import { TableBlock } from "./table"
import type { BlockType, QueryBlockProps } from "./shared/types"

type SpecialViews = {
    chart: typeof ChartBlock
    table: typeof TableBlock
    count: typeof CountBlock
    placeholder: typeof PlaceholderBlock
}
export type QueryViewType = Exclude<BlockType, keyof SpecialViews>
type QueryViews = { [T in QueryViewType]: ComponentType<QueryBlockProps<T>> }

// Each document type must have a view accepting its own validated configuration.
export const blockRegistry: SpecialViews & QueryViews = {
    table: TableBlock,
    count: CountBlock,
    chart: ChartBlock,
    metric: MetricBlock,
    detail: DetailBlock,
    placeholder: PlaceholderBlock,
}

// Narrow the same registry to views that share the standard query props.
export const queryViews: QueryViews = blockRegistry
