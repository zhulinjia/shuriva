import { Bar, CartesianGrid, ComposedChart, Line, XAxis, YAxis } from "recharts"
import { ChartContainer, ChartTooltip } from "@/components/ui/chart"
import type { WorkspaceDocument, WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"
import { displayValue } from "../shared/display-value"
import { describeChart } from "../shared/query-description"
import { BlockIssue } from "../shared/block-status"
import { WorkspaceTable } from "../table/table-view"

type ChartComponent = Extract<WorkspaceDocument["components"][number], { type: "chart" }>
const axisNumber = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumSignificantDigits: 4 })

// Some drivers return decimals as strings. Keep the original for the tooltip and table.
function numericValue(value: unknown) {
    if (value === null) return null
    if (typeof value === "number" && Number.isFinite(value)) return value
    if (typeof value === "string" && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
        const parsed = Number(value)
        if (Number.isFinite(parsed)) return parsed
    }
    return undefined
}

function shortLabel(label: string) {
    return label.length > 12 ? `${label.slice(0, 11)}…` : label
}

export default function WorkspaceChart({ component, rows, query }: {
    component: ChartComponent
    rows: WorkspaceQueryRow[]
    query: WorkspaceQuery
}) {
    const { title, chartType, xField, yField } = component
    const series = rows.map((row) => ({
        label: displayValue(row[xField]),
        value: numericValue(row[yField]),
        original: displayValue(row[yField]),
    }))
    const invalid = series.some((point) => point.value === undefined)
    const empty = series.every((point) => point.value === null)

    return (
        <figure className="min-w-0 space-y-3 p-4 max-[880px]:p-3">
            <figcaption className="text-caption text-muted-foreground wrap-anywhere">{describeChart(component)}</figcaption>
            {invalid ? (
                <p role="alert" className="text-label text-destructive wrap-anywhere">
                    <BlockIssue status="failed" />
                    「{yField}」包含无法绘制的值，请改用数值字段。
                </p>
            ) : empty ? (
                <p role="status" className="text-label text-muted-foreground">纵轴数据均为空，暂无可绘制的数值。</p>
            ) : (
                <ChartContainer
                    config={{}}
                    className="aspect-auto h-60 w-full min-w-0 focus-within:ring-2 focus-within:ring-ring max-[880px]:h-48"
                >
                    <ComposedChart data={series} accessibilityLayer title={title} margin={{ top: 8, right: 12, left: 0, bottom: 0 }}>
                        <CartesianGrid vertical={false} />
                        <XAxis
                            dataKey="label"
                            interval="preserveStartEnd"
                            tickFormatter={shortLabel}
                            minTickGap={16}
                            tickMargin={8}
                            axisLine={false}
                            tickLine={false}
                        />
                        <YAxis tickFormatter={axisNumber.format} width={64} axisLine={false} tickLine={false} />
                        <ChartTooltip
                            isAnimationActive={false}
                            content={({ active, activeIndex }) => {
                                const point = active && series[Number(activeIndex)]
                                if (!point) return null
                                return (
                                    <div className="max-w-48 rounded-md border bg-popover px-3 py-2 text-caption shadow-raised wrap-anywhere">
                                        <p className="text-muted-foreground">{point.label}</p>
                                        <p className="font-medium tabular-nums">{yField} · {point.original}</p>
                                    </div>
                                )
                            }}
                        />
                        {chartType === "line" ? (
                            <Line dataKey="value" stroke="var(--chart-1)" strokeWidth={2} dot={{ r: 3 }} isAnimationActive={false} />
                        ) : (
                            <Bar dataKey="value" fill="var(--chart-1)" maxBarSize={56} radius={[3, 3, 0, 0]} isAnimationActive={false} />
                        )}
                    </ComposedChart>
                </ChartContainer>
            )}
            <details className="text-label">
                <summary className="cursor-pointer text-muted-foreground">查看图表数据（{rows.length} 条）</summary>
                <div className="mt-2 max-h-60 overflow-auto rounded-md border">
                    <WorkspaceTable fields={[xField, yField]} rows={rows} orderBy={query.orderBy} />
                </div>
            </details>
            {rows.length === query.limit && (
                <p role="status" className="text-caption text-muted-foreground">已达到图表的查询上限，可能还有更多数据。</p>
            )}
        </figure>
    )
}
