import { isDeepStrictEqual as equal } from "node:util"
import { WORKSPACE_QUERY_FILTER_LIMIT, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { statisticFields } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import type { EditPlan } from "../workspaces/editing/schemas/edit-plan.js"
import { MAX_LABEL_REFS, nameFieldsSchema } from "./schemas/statistic-labels.js"
import { checkedSlotValues } from "./private-generation.js"
import { rejectedInput, parseToolInput } from "./validation-feedback.js"
import { publicTimeCaptions } from "./time-projection.js"
import { taskRequirement } from "./display-scope.js"

type Statistic = Extract<WorkspaceDocument["components"][number], { type: "chart" | "metric" }>
type Action = Extract<EditPlan["actions"][number], { kind: "labelFields" }>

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

// Each component owns its field references, even when other components use the same query.
// No filters, sample values, connection identifiers or executable changes go to the naming model.
export function prepareStatisticLabels(document: WorkspaceDocument, action: Action, original = document) {
    const selected = targets(document, action)
    if (!selected.length) return clarify("请指定要修改字段显示名的图表或指标卡。")
    const instruction = taskRequirement(original, action.requirement)
    if (!instruction && (action.requirement || action.language === "custom")) {
        return clarify("请仅指定要命名的组件、字段和名称，省略筛选值和其他私有内容。")
    }
    const slots = new Map<string, Map<string, string>>()
    let refs = 0
    const groups = selected.flatMap((item) => {
        const query = document.queries.find(query => query.id === item.queryId)
        if (!query) return []
        const fields = new Map<string, string>()
        for (const field of statisticFields(item, query)) fields.set(field, "f" + (++refs))
        if (!fields.size) return []
        slots.set(item.id, fields)
        return [{
            displays: [{
                title: item.title,
                ...(item.type === "chart" ? { chartType: item.chartType, xField: item.xField, yField: item.yField,
                    series: item.series?.map(({ field }) => field), splitBy: item.splitBy } : { field: item.field }),
                ...(action.language === "custom" && { currentNames: Array.from(statisticNames(item), ([field, label]) => ({ field, label })) }),
            }],
            fields: Array.from(fields, ([field, ref]) => ({ field, ref })),
            annotations: query.annotations, timeAxis: query.timeAxis,
        }]
    })
    if (!refs) return unchanged()
    if (slots.size > WORKSPACE_QUERY_FILTER_LIMIT || refs > MAX_LABEL_REFS) {
        return clarify("需要命名的统计字段较多，请指定先修改哪些图表或指标卡。")
    }
    const prompt = publicTimeCaptions(original, {
        purpose: "statistic_labels", language: action.language, groups, ...(instruction && { instruction }),
    })
    return { kind: "labels" as const, prompt, selected, slots }
}

export type LabelTask = Extract<ReturnType<typeof prepareStatisticLabels>, { kind: "labels" }>

export function checkedNames(refs: Iterable<string>, language: "zh" | "custom", raw: unknown) {
    const parsed = parseToolInput(nameFieldsSchema, raw)
    if (!parsed.success) throw rejectedInput(parsed.validation)
    return checkedSlotValues(refs, parsed.data.labels.map(({ ref, label }) => [ref, label]), "labels", "ref", language === "zh")
}

export function compileStatisticLabels({ prompt, selected, slots }: LabelTask, raw: unknown) {
    const names = checkedNames(prompt.groups.flatMap(group => group.fields.map(({ ref }) => ref)), prompt.language, raw)
    const operations = selected.flatMap((item) => {
        const fieldLabels = []
        const previous = statisticNames(item)
        for (const [field, ref] of slots.get(item.id) ?? []) {
            const next = names.get(ref)
            if (next && next !== previous.get(field)) fieldLabels.push({ field, label: next })
        }
        if (!fieldLabels.length) return []
        return [{ type: "component.update" as const, componentId: item.id, changes: { fieldLabels } }]
    })
    if (!operations.length) return unchanged()
    const args = { mode: "operations", presentation: "live", candidate: { operations } }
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
        if (!query || [...statisticFields(item, query)].some((field) => !names.has(field))) return false
    }
    return true
}
