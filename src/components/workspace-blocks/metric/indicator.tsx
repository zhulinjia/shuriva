import { useContext } from "react"
import type { Kpi } from "@shared/schemas/workspace-blocks/statistics"
import type { ValueFormat } from "@shared/schemas/workspace-blocks/value-format"
import { Button } from "@/components/ui/button"
import { InspectContext } from "../container/panel-context"
import { compareNumbers, formattedValue, decimal } from "../shared/scalar"

export function Indicator({ options, value, format }: { options?: Kpi; value: unknown; format?: ValueFormat }) {
    const inspect = useContext(InspectContext)
    if (!options && !inspect) return null
    const { target, baseline, warning } = options ?? {}
    const n = decimal(value) ? Number(value) : NaN
    const valid = Number.isFinite(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER
    const rate = target && valid ? n / target * 100 : NaN
    const change = baseline !== undefined && valid && baseline !== 0 ? (n - baseline) / Math.abs(baseline) * 100 : NaN
    const alarm = warning && compareNumbers(value, warning.value) === (warning.operator === "gt" ? 1 : -1)
    return <div className="grid gap-2 px-5 pb-4 text-xs text-muted-foreground">
        {target !== undefined && <>
            <div>目标 {formattedValue(target, format)} · {Number.isFinite(rate) ? rate.toFixed(1) + "%" : "暂无进度"}</div>
            {Number.isFinite(rate) && <progress aria-label="目标进度" className="h-1.5 w-full accent-primary" max={100} value={Math.min(100, Math.max(0, rate))} />}
        </>}
        {baseline !== undefined && <div>较基准 {formattedValue(baseline, format)} · {Number.isFinite(change)
            ? (change > 0 ? "+" : "") + change.toFixed(1) + "%" : baseline === 0 ? "基准为零，无法计算变化率" : "暂无对比"}</div>}
        {alarm && <strong role="status" className="text-destructive">超出预警范围</strong>}
        {inspect && <Button size="sm" variant="outline" className="justify-self-start" onClick={inspect}>查看明细</Button>}
    </div>
}
