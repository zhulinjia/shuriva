import type { z } from "zod"
import type { thresholdAlert } from "@/shared/count-displays/threshold-alert"
import { WorkspaceMetricValue } from "./workspace-query-content"

export function ThresholdAlertView({ count, props }: { count: string | number; props: z.output<typeof thresholdAlert.propsSchema> }) {
    return (
        <div className="flex flex-wrap items-center">
            <WorkspaceMetricValue value={count} />
            {BigInt(count) > BigInt(props.threshold) && (
                <span className="mr-5 rounded-md bg-warning-soft px-2 py-1 text-xs font-medium text-warning">需要处理</span>
            )}
        </div>
    )
}
