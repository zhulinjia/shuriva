import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import { chartLinkTargets, workspaceV2DocumentSchema } from "@shared/schemas/workspace"
import { chartTypeIssue, chartTypeNames, type ChartAppearance, type ChartTime, type ChartType } from "@shared/schemas/workspace-blocks/chart"
import { ranges, units } from "./calendar"
import type { ChartProps } from "./chart-block"
import type { Chart } from "./series"
import { AnalysisSettings } from "./settings-analysis"
import { SettingsFields } from "./settings-fields"

const control = "grid min-w-0 gap-1"
const types = Object.keys(chartTypeNames) as ChartType[]
const options = { grid: "显示网格", legend: "显示图例", labels: "数据标签", smooth: "平滑曲线" }

function Appearance({ draft, update }: { draft: Chart; update: (next: Chart) => void }) {
    const { appearance = {}, chartType, series = [] } = draft
    const axes = !["pie", "donut", "scatter", "funnel", "heatmap"].includes(chartType)
    const curved = ["area", "line", "stackedArea", "combo"].includes(chartType) ||
        series.some(({ mark }) => mark === "line" || mark === "area")
    const multiple = !!draft.splitBy || !!series.length
    function change(patch: ChartAppearance) {
        update({ ...draft, appearance: { ...appearance, ...patch } })
    }
    return <div className="grid grid-cols-2 items-end gap-3 sm:grid-cols-3">
        <label className={control + " col-span-2"}>图表标题
            <Input value={draft.title} maxLength={120} onChange={(e) => update({ ...draft, title: e.target.value })} />
        </label>
        <label className={control}>图表类型
            <NativeSelect className="w-full" aria-label="图表类型" value={chartType}
                onChange={(e) => update({ ...draft, chartType: e.target.value as ChartType })}>
                {types.map((type) => {
                    // Keep fixable combinations available while editing axes, marks and units.
                    const incompatible = chartTypeIssue({ ...draft, chartType: type, valueFormat: undefined,
                        series: draft.series?.map(({ field }) => ({ field })) })
                    const scripted = type === "scatter" && draft.transforms?.some((script) => script.target === draft.xField)
                    return <option key={type} value={type} disabled={!!incompatible || scripted} title={incompatible}>
                        {chartTypeNames[type]}
                    </option>
                })}
            </NativeSelect>
        </label>
        <label className={control}>调色板
            <NativeSelect className="w-full" aria-label="调色板" value={appearance.palette ?? "default"}
                onChange={(e) => change({ palette: e.target.value as ChartAppearance["palette"] })}>
                <option value="default">默认</option><option value="ocean">海洋</option><option value="warm">暖色</option>
            </NativeSelect>
        </label>
        {axes && <>
            <label className={control}>图表高度
                <Input aria-label="图表高度" type="number" min={180} max={600} placeholder="自动（180–600）"
                    value={appearance.height ?? ""} onChange={(e) => change({ height: e.target.value ? e.target.valueAsNumber : undefined })} />
            </label>
            <label className={control}>单位
                <Input value={appearance.unit ?? ""} placeholder="可选" maxLength={16}
                    onChange={(e) => change({ unit: e.target.value || undefined })} />
            </label>
            <label className={control}>横轴标题
                <Input value={appearance.xTitle ?? ""} placeholder="可选" maxLength={40}
                    onChange={(e) => change({ xTitle: e.target.value || undefined })} />
            </label>
            <label className={control}>纵轴标题
                <Input value={appearance.yTitle ?? ""} placeholder="可选" maxLength={40}
                    onChange={(e) => change({ yTitle: e.target.value || undefined })} />
            </label>
            <div className="col-span-full flex flex-wrap gap-x-5 gap-y-2">
                {(Object.keys(options) as (keyof typeof options)[]).map((key) => {
                    if ((key === "legend" && !multiple) || (key === "smooth" && !curved)) return null
                    return <label key={key} className="flex min-h-7 cursor-pointer items-center gap-2">
                        <Checkbox aria-label={options[key]} checked={appearance[key] ?? (key === "grid" || key === "legend")}
                            onCheckedChange={(checked) => change({ [key]: checked })} />
                        {options[key]}
                    </label>
                })}
            </div>
        </>}
    </div>
}

function DefaultTime({ time = { range: "all" }, fixed, change }: {
    time?: ChartTime; fixed: boolean; change: (time: ChartTime) => void
}) {
    return <section className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <h3 className="col-span-full text-body font-medium">时间设置</h3>
        <label className={control}>默认时间范围
            <NativeSelect className="w-full" aria-label="默认时间范围" value={time.range}
                onChange={(e) => change({ range: e.target.value as ChartTime["range"], unit: time.unit, fill: time.fill })}>
                {Object.entries(ranges).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </NativeSelect>
        </label>
        <label className={control}>默认时间粒度
            <NativeSelect className="w-full" aria-label="默认时间粒度" value={time.unit ?? "day"} disabled={fixed}
                onChange={(e) => change({ ...time, unit: e.target.value as ChartTime["unit"] })}>
                {Object.entries(units).map(([id, label]) => <option key={id} value={id}>按{label}</option>)}
            </NativeSelect>
        </label>
        <label className={control}>缺失时段
            <NativeSelect className="w-full" aria-label="缺失时段" value={time.fill ?? "gap"}
                onChange={(e) => change({ ...time, fill: e.target.value as ChartTime["fill"] })}>
                <option value="gap">留空</option><option value="zero">补零</option>
            </NativeSelect>
        </label>
        {time.range === "custom" && <>
            <label className={control}>开始日期
                <Input type="date" value={time.from ?? ""} onChange={(e) => change({ ...time, from: e.target.value })} />
            </label>
            <label className={control}>结束日期
                <Input type="date" min={time.from} value={time.to ?? ""} onChange={(e) => change({ ...time, to: e.target.value })} />
            </label>
        </>}
        {fixed && <p className="col-span-full text-muted-foreground">此图表已绑定显示脚本，时间粒度固定为日。</p>}
    </section>
}

export default function ChartSettings({ component, query, commitChart, document, close }: ChartProps & { close: () => void }) {
    const [draft, setDraft] = useState(component)
    const targets = document ? chartLinkTargets(document, draft) : []
    const [error, setError] = useState("")
    function update(next: Chart) {
        setDraft(next)
        setError("")
    }
    function apply() {
        if (!commitChart) return
        if (!draft.title.trim()) return setError("请填写图表标题。")
        const issue = chartTypeIssue(draft)
        if (issue) return setError(issue)
        const { height } = draft.appearance ?? {}
        if (height !== undefined && (!Number.isInteger(height) || height < 180 || height > 600)) {
            return setError("图表高度须为 180 到 600 之间的整数。")
        }
        const time = draft.time
        if (time?.range === "custom" && (!time.from || !time.to || time.from > time.to)) {
            return setError("请填写完整日期，开始日期不能晚于结束日期。")
        }
        const nextChart = { ...draft, title: draft.title.trim() }
        const result = workspaceV2DocumentSchema.safeParse(document ? {
            ...document, components: document.components.map((c) => c.id === draft.id ? nextChart : c),
        } : { version: 2, title: "图表设置", queries: [query], components: [nextChart] })
        if (!result.success) {
            const first = result.error.issues[0]
            return setError(first?.code === "custom" ? first.message : "请检查日期和字段设置，名称与单位不能只包含空格。")
        }
        const next = result.data.components.find((c) => c.id === draft.id)
        if (next?.type !== "chart") return setError("图表配置无效，请检查设置。")
        commitChart(next)
        close()
    }
    return <Dialog open onOpenChange={(open) => { if (!open) close() }}>
        <DialogContent className="flex max-h-[90dvh] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl">
            <DialogHeader className="border-b p-4 pr-10">
                <DialogTitle>图表设置</DialogTitle>
                <DialogDescription className="text-label">调整图表外观和默认显示方式，保留现有查询和字段绑定。</DialogDescription>
            </DialogHeader>
            <form className="flex min-h-0 flex-col" noValidate onSubmit={(event) => { event.preventDefault(); apply() }}>
                <div className="min-h-0 divide-y overflow-auto overscroll-contain px-4 text-label [&>*]:py-4">
                    <Appearance draft={draft} update={update} />
                    {query.timeBucket?.as === draft.xField && <DefaultTime time={draft.time} fixed={!!draft.transforms?.length}
                        change={(time) => update({ ...draft, time })} />}
                    <SettingsFields chart={draft} query={query} update={update} />
                    <AnalysisSettings chart={draft} update={update} query={query} />
                    {!!targets.length && <details open={!!draft.links?.length}>
                        <summary className="cursor-pointer font-medium">点击图表联动</summary>
                        <p className="my-2 text-caption text-muted-foreground">按横轴值筛选以下组件，保留各自原有条件。最多选择 6 项。</p>
                        {targets.map((c) => {
                            const links = draft.links ?? []
                            const checked = links.includes(c.id)
                            return <label key={c.id} className="flex min-h-8 items-center gap-2 wrap-anywhere">
                                <Checkbox checked={checked} disabled={!checked && links.length >= 6} onCheckedChange={(value) => {
                                    const next = value ? [...links, c.id] : links.filter((id) => id !== c.id)
                                    update({ ...draft, links: next.length ? next : undefined })
                                }} />
                                {c.title}
                            </label>
                        })}
                    </details>}
                </div>
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-4 py-3">
                    {error && <p role="alert" className="mr-auto min-w-0 text-label text-destructive wrap-anywhere">{error}</p>}
                    <Button type="button" variant="outline" onClick={close}>取消</Button>
                    <Button type="submit" disabled={!commitChart}>应用设置</Button>
                </div>
            </form>
        </DialogContent>
    </Dialog>
}
