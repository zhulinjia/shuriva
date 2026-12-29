import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import type { ChartSeries } from "@shared/schemas/workspace-blocks/chart"
import type { Chart } from "./series"

const control = "grid min-w-0 gap-1"

export function SettingsFields({ chart, update }: { chart: Chart; update: (next: Chart) => void }) {
    const { chartType, fieldLabels = [], series = [] } = chart
    const stacked = chartType === "stackedArea" || chartType === "stackedBar"
    const mixed = ["line", "bar", "area", "combo"].includes(chartType)
    const items: ChartSeries[] = [{ field: chart.xField }, { field: chart.yField }, ...series]
    return <section className="space-y-3">
        <h3 className="text-body font-medium">字段与坐标轴</h3>
        {items.map((item, index) => {
            const { field, axis, mark } = item
            const x = index === 0
            const extra = index >= 2
            const label = fieldLabels.find((entry) => entry.field === field)?.label
            function edit(patch: Partial<ChartSeries>) {
                update({ ...chart, series: series.map((s) => s.field === field ? { ...s, ...patch } : s) })
            }
            function rename(value: string) {
                if (extra && (item.label || !label)) return edit({ label: value || undefined })
                const names = fieldLabels.filter((entry) => entry.field !== field)
                if (value) names.push({ field, label: value })
                update({ ...chart, fieldLabels: names.length ? names : undefined })
            }
            return <fieldset key={field} className="min-w-0">
                <legend className="mb-1.5 max-w-full truncate text-muted-foreground" title={field}>
                    {x ? "横轴" : extra ? "附加指标" : "主指标"} · {field}
                </legend>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    <label className={control}>显示名
                        <Input aria-label={field + " 显示名"} value={item.label ?? label ?? ""} placeholder={field}
                            maxLength={120} onChange={(e) => rename(e.target.value)} />
                    </label>
                    {extra && (!stacked || axis === "right") && <label className={control}>纵轴
                        <NativeSelect className="w-full" aria-label={field + " 纵轴"} value={axis ?? "left"}
                            onChange={(e) => edit({ axis: e.target.value as ChartSeries["axis"] })}>
                            <option value="left">左轴</option><option value="right" disabled={stacked}>右轴</option>
                        </NativeSelect>
                    </label>}
                    {extra && (mixed || mark) && <label className={control}>图形
                        <NativeSelect className="w-full" aria-label={field + " 图形"} value={mark ?? ""}
                            onChange={(e) => edit({ mark: e.target.value as ChartSeries["mark"] || undefined })}>
                            <option value="">默认</option>
                            <option disabled={!mixed} value="bar">柱形</option>
                            <option disabled={!mixed} value="line">折线</option>
                            <option disabled={!mixed} value="area">面积</option>
                        </NativeSelect>
                    </label>}
                </div>
            </fieldset>
        })}
    </section>
}
