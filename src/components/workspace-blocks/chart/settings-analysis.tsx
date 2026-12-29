import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { defaultAnomalyMultiplier, type ChartAnalysis } from "@shared/schemas/workspace-blocks/chart"
import { defaultWarningOperator, warningDirections } from "@shared/schemas/workspace-blocks/warning"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import { isAdditiveAggregate } from "@shared/schemas/workspace-query"
import type { Chart } from "./series"

const toggles = { summary: "最大、最小和平均值", anomaly: "标出异常值", share: "占比", cumulative: "累计" }
const numbers = { top: "前 N 项", movingAverage: "移动平均期数", target: "目标线", warning: "预警值" }

export function AnalysisSettings({ chart, query, update }: { chart: Chart; query: WorkspaceQuery; update: (next: Chart) => void }) {
    const options = chart.analysis ?? {}
    function change(patch: ChartAnalysis) {
        const next = { ...options, ...patch }
        if (next.warning === undefined) delete next.warningOperator
        if (!next.anomaly) delete next.anomalyMultiplier
        update({ ...chart, analysis: Object.values(next).some((value) => value !== undefined) ? next : undefined })
    }
    const timed = query.timeAxis?.as === chart.xField && chart.chartType !== "horizontalBar"
    const op = query.annotations?.measures?.find((a) => a.as === chart.yField)?.fn
    const additive = isAdditiveAggregate(op)
    const supported = !chart.series && !chart.splitBy &&
        ["line", "bar", "area", "horizontalBar"].includes(chart.chartType)
    if (!chart.analysis && !supported) return null
    return <details open={!!chart.analysis}>
        <summary className="cursor-pointer font-medium">数据分析</summary>
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {timed && <label className="grid gap-1">时间对比
                <NativeSelect aria-label="时间对比" value={options.comparison ?? ""} onChange={(e) => change({
                    comparison: (e.target.value || undefined) as ChartAnalysis["comparison"],
                })}>
                    <option value="">关闭</option><option value="previous">上一周期</option><option value="year">上年同期</option>
                </NativeSelect>
            </label>}
            {(Object.keys(numbers) as (keyof typeof numbers)[]).map((key) => {
                if (!timed && key === "movingAverage") return null
                const period = key === "movingAverage"
                const limit = key === "top"
                return <label className="grid gap-1" key={key}>{numbers[key]}
                    <Input type="number" placeholder={period ? "2–90" : limit ? "1–100" : "按原始单位"}
                        step={period || limit ? 1 : "any"} value={options[key] ?? ""}
                        onChange={(e) => change({ [key]: e.target.value ? e.target.valueAsNumber : undefined })} />
                </label>
            })}
            {options.warning !== undefined && <label className="grid gap-1">预警方向
                <NativeSelect aria-label="预警方向" value={options.warningOperator ?? defaultWarningOperator}
                    onChange={e => change({ warningOperator: e.target.value as ChartAnalysis["warningOperator"] })}>
                    {Object.entries(warningDirections).map(([key, { label }]) =>
                        <option key={key} value={key}>{label}预警值</option>)}
                </NativeSelect>
            </label>}
            {options.anomaly && <label className="grid gap-1">四分位距倍数
                <Input type="number" step="any" placeholder={String(defaultAnomalyMultiplier)}
                    value={options.anomalyMultiplier ?? ""}
                    onChange={e => change({ anomalyMultiplier: e.target.value ? e.target.valueAsNumber : undefined })} />
            </label>}
            <div className="col-span-full flex flex-wrap gap-x-5 gap-y-2">
                {(Object.keys(toggles) as (keyof typeof toggles)[]).map((key) => {
                    if (key === "cumulative" && (!timed || !additive) || key === "share" && !additive) return null
                    return <label key={key} className="flex min-h-7 items-center gap-2">
                        <Checkbox checked={!!options[key]} onCheckedChange={(v) => change({ [key]: v || undefined })} />
                        {toggles[key]}
                    </label>
                })}
            </div>
            {chart.analysis && <Button type="button" size="sm" variant="outline" onClick={() => update({ ...chart, analysis: undefined })}>清除分析</Button>}
        </div>
        <p className="mt-2 text-caption text-muted-foreground">对比需指定日期范围。累计与占比仅用于可相加的计数或求和。异常值依据四分位距识别。</p>
    </details>
}
