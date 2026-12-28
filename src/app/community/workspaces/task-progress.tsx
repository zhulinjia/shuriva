import { Check, CircleHelp, Lightbulb, ListChecks } from "lucide-react"
import { isActiveTask, type TaskProgress } from "@shared/schemas/task-progress"
import { Button } from "@/components/ui/button"

type Item = TaskProgress["items"][number]

const labels = {
    pending: "待处理", in_progress: "待继续", completed: "已完成", needs_input: "待补充",
    blocked: "暂未实现", alternative: "可替代", skipped: "已跳过", paused: "已暂停", cancelled: "已取消",
}

// Only refer to positions in the current conversation. Never copy model text into a user instruction.
function TaskActions({ position, item, fill }: { position: number; item: Item; fill: (text: string) => void }) {
    const target = "上次需求清单中的第 " + position + " 项"
    if (item.status === "paused") return <Button type="button" size="xs" variant="outline" className="w-fit"
        onClick={() => fill("请恢复并继续" + target + "，保留其他调整。")}>恢复此项</Button>
    return <div className="flex flex-wrap gap-1.5">
        {item.status === "alternative" && item.suggestion &&
            <Button type="button" size="xs" variant="outline" onClick={() => fill("请采用" + target + "的替代方案。")}>采用替代方案</Button>}
        <Button type="button" size="xs" variant="outline" onClick={() => fill("关于" + target + "，")}>补充信息</Button>
        <Button type="button" size="xs" variant="ghost" onClick={() => fill("请跳过" + target + "，保留其他需求。")}>跳过</Button>
    </div>
}

export function TaskSummary({ progress, onFill, reviewing, onResume }: {
    progress?: TaskProgress; onFill?: (text: string) => void; reviewing?: boolean
    onResume?: (id: string) => void
}) {
    if (!progress) return null
    const fill = progress.privateContext ? undefined : onFill
    const { items, interrupted } = progress
    const closed = items.filter(item => !isActiveTask(item) && item.status !== "paused")
    const skipped = closed.filter(item => item.status === "skipped").length
    const cancelled = closed.filter(item => item.status === "cancelled").length
    const remaining = items.filter(isActiveTask).length
    return <section aria-label="需求进度" className="grid min-w-0 gap-2 text-label leading-relaxed whitespace-normal wrap-anywhere">
        <div className="flex flex-wrap items-center gap-x-1.5 font-medium">
            <ListChecks aria-hidden className="size-4 text-primary" />
            <span>{reviewing ? "方案包含" : "已完成"} {closed.length - skipped - cancelled} 项</span>
            {!!remaining && <span className="text-warning">· 待处理 {remaining} 项</span>}
            {!!skipped && <span className="text-muted-foreground">· 已跳过 {skipped} 项</span>}
            {!!cancelled && <span className="text-muted-foreground">· 已取消 {cancelled} 项</span>}
        </div>
        {interrupted && <p className="text-warning">本轮提前结束，请核对当前结果后继续。</p>}
        {!!closed.length && <details className="text-muted-foreground">
            <summary className="cursor-pointer text-caption">{reviewing ? "查看方案范围" : skipped || cancelled ? "查看已处理的需求" : "查看已完成的需求"}</summary>
            <ul className="mt-1 space-y-1">
                {closed.map(item => <li key={item.id} className="flex items-start gap-1.5">
                    {item.status === "completed" ? <Check aria-hidden className="mt-1 size-3.5 shrink-0 text-success" /> :
                        <span className="shrink-0">{labels[item.status]}</span>}
                    {item.requirement}
                </li>)}
            </ul>
        </details>}
        {items.map((item, index) => {
            if (!isActiveTask(item) && item.status !== "paused") return null
            const Icon = item.status === "alternative" ? Lightbulb : CircleHelp
            return <div key={item.id} className="grid min-w-0 gap-1.5 border-t pt-2">
                <div className="flex items-start gap-1.5 font-medium">
                    <Icon aria-hidden className="mt-1 size-3.5 shrink-0 text-warning" />
                    <span>{index + 1}. {item.requirement} <span className="text-caption text-warning">{labels[item.status]}</span></span>
                </div>
                {item.reason && <p className="text-muted-foreground">{item.reason}</p>}
                {item.suggestion && <p>{item.suggestion}</p>}
                {fill && <TaskActions item={item} position={index + 1} fill={fill} />}
                {onResume && item.status === "paused" && <Button type="button" size="xs" className="w-fit" variant="outline"
                    onClick={() => onResume(item.id)}>恢复此项</Button>}
            </div>
        })}
        {fill && !!remaining && <Button type="button" variant="outline" size="sm" className="w-fit"
            onClick={() => fill("请继续完善上次需求清单中的待处理事项，保留我的调整。已暂停、已取消或已跳过的事项保持原状。")}>继续完善</Button>}
    </section>
}
