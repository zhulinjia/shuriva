import type { z } from "zod"
import type { thresholdAlert } from "@shared/count-displays/threshold-alert"
import type { TransformDisplay } from "../shared/types"
import { WorkspaceMetricValue } from "../shared/metric-value"

export function ThresholdAlertView({ count, props, display }: { display?: TransformDisplay; count: string | number; props: z.output<typeof thresholdAlert.propsSchema> }) {
    return (
        <div className="flex flex-wrap items-center">
            <WorkspaceMetricValue value={count} display={display} />
            {BigInt(count) > BigInt(props.threshold) && (
                <span className="mr-5 rounded-md bg-warning-soft px-2 py-1 text-xs font-medium text-warning">需要处理</span>
            )}
        </div>
    )
}
