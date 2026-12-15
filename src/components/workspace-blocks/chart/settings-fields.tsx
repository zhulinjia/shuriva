import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { ChartSeries } from "@shared/schemas/workspace-blocks/chart"
import { compatibleScale, tableCurrencies, tableFormatLabels, tableScales, tableTimeZones } from "@shared/schemas/workspace-blocks/table-format"
import { supportsValueFormat, type ValueFormat } from "@shared/schemas/workspace-blocks/value-format"
import type { Chart } from "./series"

const formats = ["plain", "number", "currency", "percent", "date", "datetime"] as const
const scales = { unit: "原单位", cents: "分转元", wan: "万", percent: "百分数（50 = 50%）" }
const control = "grid min-w-0 gap-1"

function FormatFields({ field, value, numeric, query, change }: {
    field: string; value?: ValueFormat; numeric: boolean; query: WorkspaceQuery; change: (value?: ValueFormat) => void
}) {
    const format = value?.format ?? "plain"
    const allowed = (format: ValueFormat["format"], scale?: ValueFormat["scale"]) =>
        compatibleScale({ format, scale }) && supportsValueFormat(query, field, { format, scale }, numeric)
    const options = tableScales.filter((scale) => allowed(format, scale))
    return <>
        <label className={control}>显示格式
            <NativeSelect className="w-full" aria-label={field + " 显示格式"} value={format}
                onChange={(e) => change(e.target.value === "plain" ? undefined : { format: e.target.value as ValueFormat["format"] })}>
                {formats.filter((id) => allowed(id)).map((id) => <option key={id} value={id}>{tableFormatLabels[id]}</option>)}
            </NativeSelect>
        </label>
        {format === "date" || format === "datetime" ? <label className={control}>时区
            <NativeSelect className="w-full" aria-label={field + " 时区"} value={value?.timeZone ?? "UTC"}
                onChange={(e) => change({ ...value, format, timeZone: e.target.value as ValueFormat["timeZone"] })}>
                {tableTimeZones.map((zone) => <option key={zone} value={zone}>{zone === "local" ? "本机时区" : zone}</option>)}
            </NativeSelect>
        </label> : format !== "plain" && <>
            {format === "currency" && <label className={control}>币种
                <NativeSelect className="w-full" aria-label={field + " 币种"} value={value?.currency ?? "CNY"}
                    onChange={(e) => change({ ...value, format, currency: e.target.value as ValueFormat["currency"] })}>
                    {tableCurrencies.map((id) => <option key={id}>{id}</option>)}
                </NativeSelect>
            </label>}
            {options.length > 1 && <label className={control}>数值换算
                <NativeSelect className="w-full" aria-label={field + " 数值换算"} value={value?.scale ?? "unit"}
                    onChange={(e) => change({ ...value, format, scale: e.target.value as ValueFormat["scale"] })}>
                    {options.map((id) => <option key={id} value={id}>
                        {format === "percent" && id === "unit" ? "比例（0.5 = 50%）" : scales[id]}
                    </option>)}
                </NativeSelect>
            </label>}
            <label className={control}>小数位
                <NativeSelect className="w-full" aria-label={field + " 小数位"} value={value?.precision ?? ""}
                    onChange={(e) => change({ ...value, format, precision: e.target.value === "" ? undefined : Number(e.target.value) })}>
                    <option value="">自动</option>
                    {Array.from({ length: 13 }, (_, i) => <option key={i} value={i}>{i} 位小数</option>)}
                </NativeSelect>
            </label>
        </>}
    </>
}

export function SettingsFields({ chart, query, update }: { chart: Chart; query: WorkspaceQuery; update: (next: Chart) => void }) {
    const { chartType, fieldLabels = [], series = [] } = chart
    const stacked = chartType === "stackedArea" || chartType === "stackedBar"
    const mixed = ["line", "bar", "area", "combo"].includes(chartType)
    const items: ChartSeries[] = [{ field: chart.xField, format: chart.xFormat }, { field: chart.yField, format: chart.valueFormat }, ...series]
    return <section className="space-y-3">
        <h3 className="text-body font-medium">字段与格式</h3>
        {items.map((item, index) => {
            const { field, format, axis, mark } = item
            const x = index === 0
            const extra = index >= 2
            const label = fieldLabels.find((entry) => entry.field === field)?.label
            const scriptedX = x && chart.transforms?.some((script) => script.target === field)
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
                    {!scriptedX && <FormatFields field={field} value={format} numeric={!x || chartType === "scatter"} query={query}
                        change={(format) => extra ? edit({ format }) : update(x ? { ...chart, xFormat: format } : { ...chart, valueFormat: format })} />}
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
