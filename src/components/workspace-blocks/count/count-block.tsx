import { Indicator } from "../metric/indicator"
import { Pencil } from "lucide-react"
import { Button } from "@/components/ui/button"
import { BlockIssue } from "../shared/block-status"
import { WorkspaceMetricValue } from "../shared/metric-value"
import { WorkspaceComponentTitle, WorkspaceQueryActions, WorkspaceQueryContent } from "../shared/query-content"
import type { BlockConfig, BlockResult } from "../shared/types"
import { getCountDisplayView } from "./count-display-registry"

export function CountBlock({
    result,
    component,
    source,
    selected,
    editDisabled,
    onEdit,
}: {
    result: BlockResult
    component: BlockConfig<"count">
    source?: string
    selected: boolean
    editDisabled: boolean
    onEdit?: () => void
}) {
    const display = component.display && getCountDisplayView(component.display.type)
    const missingDisplay = Boolean(component.display && !display)
    return (
        <section aria-label={component.title} data-selected={selected} className="min-w-0 rounded-lg border bg-card data-[selected=true]:border-primary">
            <div className="@container/count flex flex-wrap items-center gap-2 border-b px-4 py-2.5 max-[880px]:px-3">
                <WorkspaceComponentTitle title={component.title} source={source} />
                {!missingDisplay && (
                    <WorkspaceQueryActions title={component.title} result={result} leading={
                        onEdit && (
                            <Button
                                type="button"
                                size="sm"
                                className="@max-[19rem]/count:w-7 @max-[19rem]/count:px-0"
                                title={selected ? "已选中" : "修改指标卡"}
                                variant={selected ? "secondary" : "ghost"}
                                aria-label={`修改指标卡：${component.title}`}
                                aria-controls="workspace-ai-panel"
                                aria-pressed={selected}
                                disabled={editDisabled}
                                onClick={onEdit}
                            >
                                <Pencil aria-hidden="true" />
                                <span className="@max-[19rem]/count:sr-only">{selected ? "已选中" : "修改"}</span>
                            </Button>
                        )
                    } />
                )}
            </div>
            {missingDisplay ? (
                <p className="p-5 text-sm text-muted-foreground" role="status">
                    <BlockIssue status="failed" />
                    请在当前实例中注册展示组件 {component.display?.type} 并重新构建。
                </p>
            ) : (
                <WorkspaceQueryContent result={result} emptyMessage="未收到计数结果。">
                    {(rows) => {
                        const count = rows[0]?.count
                        if (rows.length !== 1 || !isCount(count)) {
                            return (
                                <p role="alert" className="p-5 text-sm text-destructive">
                                    <BlockIssue status="failed" />
                                    服务端返回了无效的计数结果。
                                </p>
                            )
                        }
                        return <>{display ? display.render(count, component.display?.props) : <WorkspaceMetricValue value={count} />}
                            <Indicator options={component.kpi} value={count} /></>
                    }}
                </WorkspaceQueryContent>
            )}
        </section>
    )
}

function isCount(value: unknown): value is number | string {
    if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0
    return typeof value === "string" && /^\d+$/.test(value)
}
