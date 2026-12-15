import type { WorkspaceTableColumn as Column } from "@shared/schemas/workspace"
import type { DisplayDecision } from "@shared/display-plan/evaluate"
import type { TableBlockProps } from "./table-block"

type Props = {
    columns: readonly Column[]
    result: TableBlockProps["result"]
    decisions: ReadonlyMap<string, DisplayDecision[]>
}

export function DisplayStatus({ columns, result, decisions }: Props) {
    if (result.versionDisplay !== undefined) return null
    const active = columns.filter((column) => column.displayPlan)
    if (!active.length) return null
    const ready = result.status === "ready" && !result.pending && !result.retained && !result.refreshing
    if (!ready || !result.rows.length) return (
        <span role="status" className="text-xs text-muted-foreground">
            {ready ? "显示规则 · 本页暂无数据" : result.retained || result.status === "error" || result.status === "paused"
                ? "显示规则 · 当前页未验证" : "显示规则 · 等待数据"}
        </span>
    )

    const stats = active.map(({ field, label }) => {
        const page = decisions.get(field)
        const name = label ?? field
        if (!page || page.length !== result.rows.length || page.some((item) => item.kind === "error")) {
            return { failed: true, text: name + "显示处理失败，请检查字段或简化规则" }
        }
        const hits = page.filter((item) => item.kind === "text").length
        return { failed: false, text: name + (hits ? `本页已替换 ${hits} 条` : "本页未匹配") }
    })
    const failed = stats.some((item) => item.failed)
    const message = stats.map(({ text }) => text).join(" · ")
    return (
        <p role={failed ? "alert" : "status"} className={failed ? "text-xs text-destructive wrap-anywhere" : "truncate text-xs text-muted-foreground"}
            title={message + "。仅影响本表显示和复制，详情、查询与导出仍使用授权原值。"}>
            {message}
        </p>
    )
}
