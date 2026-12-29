import { unchanged } from "../workspaces/editing/unchanged.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { statisticFields } from "../../shared/schemas/workspace-blocks/statistic-labels.js"
import { containingSubview } from "../../shared/workspace-subviews.js"
import { MAX_LABEL_COMPONENTS, type EditPlan } from "../workspaces/editing/schemas/edit-plan.js"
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

// Each component owns its field references, even when other components use the same query.
// No filters, sample values, connection identifiers or executable changes go to the naming model.
export function prepareStatisticLabels(document: WorkspaceDocument, action: Action, original = document, offset = 0) {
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
        for (const field of statisticFields(item, query)) fields.set(field, "f" + (offset + ++refs))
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
    if (slots.size > MAX_LABEL_COMPONENTS || refs > MAX_LABEL_REFS) {
        return clarify(`本组有 ${slots.size} 个组件、${refs} 个字段。请用 groups 自主分组，每组最多 ${MAX_LABEL_COMPONENTS} 个组件和 ${MAX_LABEL_REFS} 个字段，完整覆盖目标。`)
    }
    const prompt = publicTimeCaptions(original, {
        purpose: "statistic_labels", language: action.language, groups, ...(instruction && { instruction }),
    })
    return { kind: "labels" as const, prompt, selected, slots }
}

export type LabelTask = Extract<ReturnType<typeof prepareStatisticLabels>, { kind: "labels" }>

// Validate the whole partition before asking for a single name. Slots remain
// distinct even across groups so a late response cannot bind an earlier field.
export function prepareLabelGroups(document: WorkspaceDocument, action: Action, original = document) {
    if (!action.groups) return prepareStatisticLabels(document, action, original)
    const selected = targets(document, action)
    const ids = action.groups.flat()
    const distinct = new Set(ids)
    if (!selected.length || selected.length !== ids.length || distinct.size !== ids.length || selected.some(c => !distinct.has(c.id))) {
        return clarify("groups 必须恰好覆盖所选的全部统计组件，不能重复、遗漏或增加其他组件。")
    }
    const tasks: LabelTask[] = []
    for (const [index, targetIds] of action.groups.entries()) {
        const task = prepareStatisticLabels(document, { ...action, scope: "selected", targetIds }, original, index * MAX_LABEL_REFS)
        if (task.kind === "question") return task
        if (task.kind === "labels") tasks.push(task)
    }
    return tasks.length ? { kind: "labelGroups" as const, tasks } : unchanged()
}

type CompiledLabels = ReturnType<typeof compileStatisticLabels>
const groupedLabels = new WeakSet<object>()
export function isLabelReplay(step: object) { return groupedLabels.has(step) }

// Only this exact server-built call can use the replay bound. Nothing sent
// back by a model, including a copy of the same arguments, inherits it.
export function combineLabels(parts: CompiledLabels[]) {
    const operations = parts.flatMap(part => part.kind === "call" ? part.args.candidate.operations : [])
    if (!operations.length) return unchanged()
    const step = { kind: "call" as const, tool: "propose_workspace", args: {
        mode: "operations", presentation: "live", candidate: { operations },
    } }
    groupedLabels.add(step)
    return step
}

export function checkedNames(refs: Iterable<string>, raw: unknown, complete: boolean) {
    const parsed = parseToolInput(nameFieldsSchema, raw)
    if (!parsed.success) throw rejectedInput(parsed.validation)
    return checkedSlotValues(refs, parsed.data.labels.map(({ ref, label }) => [ref, label]), "labels", "ref", complete)
}

export function compileStatisticLabels({ prompt, selected, slots }: LabelTask, raw: unknown) {
    const names = checkedNames(prompt.groups.flatMap(group => group.fields.map(({ ref }) => ref)), raw, prompt.language === "zh")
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
