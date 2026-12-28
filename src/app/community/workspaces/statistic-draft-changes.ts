import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { scaleLabel, tableFormatLabels } from "@shared/schemas/workspace-blocks/table-format"
import type { ValueFormat } from "@shared/schemas/workspace-blocks/value-format"

type Statistic = Extract<WorkspaceDocument["components"][number], { type: "chart" | "metric" }>

function describeFormat(value?: ValueFormat) {
    if (!value) return "默认"
    const { format, precision, currency, scale, timeZone } = value
    return [
        tableFormatLabels[format], currency, scale && scaleLabel(scale, "summary"),
        precision !== undefined && `${precision} 位小数`, timeZone === "local" ? "本机时区" : timeZone,
    ].filter(Boolean).join(" · ")
}

export function statisticDraftChanges(before: Statistic, after: Statistic) {
    const changes: string[] = []
    function compare(label: string, from?: ValueFormat, to?: ValueFormat) {
        const previous = describeFormat(from)
        const current = describeFormat(to)
        if (previous !== current) changes.push(`「${before.title}」的${label}从「${previous}」改为「${current}」`)
    }
    if (before.type === "chart" && after.type === "chart") compare("横轴格式", before.xFormat, after.xFormat)
    compare(before.type === "chart" ? "纵轴格式" : "指标格式", before.valueFormat, after.valueFormat)
    return changes
}
