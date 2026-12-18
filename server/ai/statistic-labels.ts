import { isDeepStrictEqual as equal } from "node:util"
import { WORKSPACE_QUERY_FILTER_LIMIT, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { statisticFields } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import type { EditPlan } from "./schemas/edit-plan.js"
import { MAX_LABEL_REFS, nameFieldsSchema } from "./schemas/statistic-labels.js"
import { withinToolInputLimit } from "./workspace-tools.js"

type Statistic = Extract<WorkspaceDocument["components"][number], { type: "chart" | "metric" }>
type Action = Extract<EditPlan["actions"][number], { kind: "labelFields" }>
const chinese = /\p{Script=Han}/u

function statisticNames(item: Statistic) {
    const names = new Map(item.fieldLabels?.map(({ field, label }) => [field, label]))
    if (item.type === "chart") for (const series of item.series ?? []) {
        if (series.label) names.set(series.field, series.label)
    }
    return names
}

function targets(document: WorkspaceDocument, { scope, targetIds }: Action) {
    if (scope === "selected" && !targetIds?.length) return []
    const selected = document.components.filter((item): item is Statistic =>
        (item.type === "metric" || item.type === "chart") && !containingSubview(document, item) &&
        (scope !== "charts" || item.type === "chart") && (scope !== "metrics" || item.type === "metric") &&
        (scope !== "selected" || targetIds?.includes(item.id) === true))
    // Never narrow "all" to a partial list, or widen a list to an entire workspace.
    if (targetIds && (selected.length !== targetIds.length || selected.some((item) => !targetIds.includes(item.id)))) return []
    return selected
}

function clarify(text: string) {
    return { kind: "question" as const, text, options: [] }
}

function unchanged() {
    return { kind: "text" as const, text: "所选统计字段已使用这些显示名，未重复保存。", refs: [] }
}

// Field references are local to one request and one query. No filters, sample values,
// database connection identifiers or executable changes are supplied to the naming model.
export function prepareStatisticLabels(document: WorkspaceDocument, action: Action, instruction: string) {
    const selected = targets(document, action)
    if (!selected.length) return clarify("请指定要修改字段显示名的图表或指标卡。")
    const slots = new Map<string, Map<string, string>>()
    let refs = 0
    const groups = document.queries.flatMap((query) => {
        const items = selected.filter((item) => item.queryId === query.id)
        if (!items.length) return []
        const fields = new Map<string, string>()
        const displays = items.map((item) => {
            const names = statisticNames(item)
            const pending = new Map<string, string>()
            for (const field of statisticFields(item, query)) {
                const label = names.get(field)
                if (action.language === "zh" && chinese.test(label ?? field)) continue
                const ref = fields.get(field) ?? "f" + (++refs)
                fields.set(field, ref)
                pending.set(field, ref)
            }
            if (pending.size) slots.set(item.id, pending)
            return {
                title: item.title,
                ...(item.type === "chart" ? { chartType: item.chartType, xField: item.xField, yField: item.yField,
                    series: item.series?.map(({ field }) => field), splitBy: item.splitBy } : { field: item.field }),
                ...(action.language === "custom" && { currentNames: Array.from(names, ([field, label]) => ({ field, label })) }),
            }
        })
        if (!fields.size) return []
        return [{
            displays, fields: Array.from(fields, ([field, ref]) => ({ field, ref })),
            aggregates: query.aggregates?.map(({ fn, field, as }) => ({ fn, field, as })),
            timeBucket: query.timeBucket,
        }]
    })
    if (!refs) return unchanged()
    const prompt = {
        purpose: "statistic_labels", language: action.language, groups,
        ...(action.language === "custom" && { instruction }),
    }
    if (slots.size > WORKSPACE_QUERY_FILTER_LIMIT || refs > MAX_LABEL_REFS || !withinToolInputLimit(prompt)) {
        return clarify("需要命名的统计字段较多，请指定先修改哪些图表或指标卡。")
    }
    return { kind: "labels" as const, prompt, selected, slots }
}

export type LabelTask = Extract<ReturnType<typeof prepareStatisticLabels>, { kind: "labels" }>

export function checkedNames(refs: Iterable<string>, language: "zh" | "custom", raw: unknown) {
    const parsed = nameFieldsSchema.safeParse(raw)
    if (!parsed.success) return
    const pending = new Set(refs)
    const names = new Map<string, string>()
    for (const { ref, label } of parsed.data.labels) {
        if (!pending.delete(ref) || (language === "zh" && !chinese.test(label))) return
        names.set(ref, label)
    }
    if (language === "zh" && pending.size) return
    return names
}

export function compileStatisticLabels({ prompt, selected, slots }: LabelTask, raw: unknown) {
    const names = checkedNames(prompt.groups.flatMap(group => group.fields.map(({ ref }) => ref)), prompt.language, raw)
    if (!names) return
    const operations = selected.flatMap((item) => {
        const fieldLabels = []
        const previous = statisticNames(item)
        for (const [field, ref] of slots.get(item.id) ?? []) {
            const next = names.get(ref)
            if (next && next !== (previous.get(field) ?? field)) fieldLabels.push({ field, label: next })
        }
        if (!fieldLabels.length) return []
        return [{ type: "component.update" as const, componentId: item.id, changes: { fieldLabels } }]
    })
    if (!operations.length) return unchanged()
    const args = { mode: "operations", presentation: "live", candidate: { operations } }
    if (!withinToolInputLimit(args)) return clarify("字段显示名过多，请分批指定要调整的图表或指标卡。")
    return { kind: "call" as const, tool: "propose_workspace", args }
}

/** Compare the entire restored document. Only display labels on the selected statistics may differ. */
export function matchesStatisticLabels(before: WorkspaceDocument, result: WorkspaceDocument, action: Action) {
    const ids = new Set(targets(before, action).map((item) => item.id))
    if (!ids.size || equal(before, result)) return false
    const strip = (document: WorkspaceDocument) => ({
        ...document,
        components: document.components.map((item) => {
            if (!ids.has(item.id) || (item.type !== "metric" && item.type !== "chart")) return item
            const { fieldLabels: _labels, ...rest } = item
            if (rest.type === "chart" && rest.series) {
                rest.series = rest.series.map(({ label: _name, ...series }) => series)
            }
            return rest
        }),
    })
    if (!equal(strip(before), strip(result))) return false
    if (action.language === "custom") return true
    for (const item of targets(result, action)) {
        const query = result.queries.find((query) => query.id === item.queryId)
        const names = statisticNames(item)
        if (!query || [...statisticFields(item, query)].some((field) => !chinese.test(names.get(field) ?? field))) return false
    }
    return true
}
