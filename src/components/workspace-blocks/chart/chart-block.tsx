import type { ComparisonResult } from "./comparison"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "@shared/schemas/workspace"
import type { Chart } from "./series"
import { lazy, Suspense } from "react"
import { BlockIssue } from "@/components/workspace-blocks/shared/block-status"
import type { ChartTime } from "@shared/schemas/workspace-blocks/chart"
import type { QueryBlockProps } from "../shared/types"
import type { CalendarWindow } from "./calendar"

export type ChartProps = QueryBlockProps<"chart"> & {
    commitChart?: (chart: Chart) => void
    readOnly?: boolean
    pendingScript?: boolean
    comparison?: ComparisonResult & { unavailable: boolean; retry?: () => void }
    document?: WorkspaceDocument
    onPoint?: (params: NonNullable<WorkspaceRuntimeParams["link"]>, label: string) => void
    time?: ChartTime
    window?: CalendarWindow
    today: string
    changeTime?: (time: ChartTime) => void
}

const ChartPanel = lazy(() => import("./chart-panel"))

export function ChartBlock(props: ChartProps) {
    return (
        <Suspense fallback={<><BlockIssue status="loading" /><p role="status" className="p-4 text-sm">正在加载图表…</p></>}>
            <ChartPanel {...props} />
        </Suspense>
    )
}
