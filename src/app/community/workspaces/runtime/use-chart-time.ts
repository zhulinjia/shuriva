import { useState } from "react"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { BlockConfig } from "@/components/workspace-blocks/shared/types"
import { chartRequest, defaultTime, type ChartViewTime } from "@/components/workspace-blocks/chart/calendar"

// The data source controls when to read. Both readers use the same chart settings and width budget.
export function useChartTime(component: BlockConfig<"chart"> | undefined, query: WorkspaceQuery) {
    const timed = !!component && query.timeAxis?.as === component.xField
    const defaults = JSON.stringify([component?.time, query.timeAxis])
    const initial = defaultTime(component?.time, query.timeAxis?.unit)
    const [original, setOriginal] = useState(defaults)
    const [time, changeTime] = useState<ChartViewTime>(initial)
    const [targetPoints, setTargetPoints] = useState<number>()
    if (original !== defaults) {
        setOriginal(defaults)
        changeTime(initial)
    }
    const automatic = timed && !!time.range && !time.unit
    const chart = timed ? chartRequest(time, targetPoints) : undefined
    return { timed, time, changeTime, automatic, chart, ready: !automatic || !!targetPoints, onBudget: timed ? setTargetPoints : undefined }
}
