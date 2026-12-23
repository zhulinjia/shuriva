import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { canInspect, containingSubview, ownedBlocks, ownedTable, subviewOf } from "../../shared/workspace-subviews.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { WORKSPACE_QUERY_FIELD_LIMIT } from "../../shared/schemas/table-query.js"
import { querySchema } from "../../shared/schemas/workspace-query.js"
import type { GenerationScope } from "./generation-sources.js"
import { editPlanSchema, type EditPlan } from "./schemas/edit-plan.js"
import { publicColumns } from "./table-presentation.js"
import { checkedNames } from "./statistic-labels.js"
import { patchTableColumns } from "../workspaces/editing/structure.js"
import { PLAN_BYTES } from "./model-budget.js"

type Action = Extract<EditPlan["actions"][number], { kind: "subview" }>
type Names = Map<string, string>
export type NameColumns = (prompt: object, compile: (raw: unknown) => Names | undefined) => Promise<Names | undefined>

// A full replacement describes only the public surface. Reinsert the server's redacted
// children before restoring filter tokens and checking all bindings. Never merge by a guessed ID.
export function restoreOwnedViews(current: WorkspaceDocument, candidate: unknown) {
    const hidden = current.components.filter(c => containingSubview(current, c))
    if (!hidden.length) return candidate
    const next = workspaceDocumentSchema.safeParse(candidate).data
    if (!next) return
    const privateIds = new Set(hidden.map(c => c.id))
    const queryIds = new Set(hidden.flatMap(c => c.type === "placeholder" ? [] : [c.queryId]))
    if (next.components.some(c => privateIds.has(c.id) || containingSubview(next, c)) ||
        next.queries.some(q => queryIds.has(q.id))) return
    current.components.forEach((item, index) => {
        if (privateIds.has(item.id)) next.components.splice(index, 0, item)
    })
    current.queries.forEach((query, index) => {
        if (queryIds.has(query.id)) next.queries.splice(index, 0, query)
    })
    return next
}

export function describeSubview(document: WorkspaceDocument, ownerId: string) {
    const children = ownedBlocks(document, ownerId)
    const current = subviewOf(children[0])
    if (!current) return null
    const table = ownedTable(document, ownerId)
    if (!table) return { ...current, ambiguous: true }
    const columns = publicColumns(table.columns)
    return { ...current, ...(columns?.length && { columns }), fields: document.queries.find(q => q.id === table.queryId)?.fields }
}

type ViewHint = { ownerId: string; fields?: string[]; columns?: ReturnType<typeof publicColumns> }

// Compact the disposable projection only. Never send a partial list of fields as if it were complete.
export function fitSubviewContext(plan: { components: { subview?: ViewHint | null }[] }, focus?: string, planBytes = PLAN_BYTES) {
    const views = plan.components.flatMap(item => item.subview ? [item.subview] : [])
    if (!views.length) return
    const bytes = (value: object) => Buffer.byteLength(JSON.stringify(value))
    let size = bytes(plan)
    if (size <= planBytes) return
    const others = views.filter(v => v.ownerId !== focus)
    const selected = views.filter(v => v.ownerId === focus)
    for (const group of [others, selected]) {
        for (const part of ["settings", "columns", "fields"]) {
            for (const view of group) {
                const before = bytes(view)
                if (part === "settings") {
                    view.columns = view.columns?.flatMap(({ field, label }) =>
                        typeof field === "string" && typeof label === "string" ? [{ field, label }] : [])
                } else if (part === "columns") delete view.columns
                else delete view.fields
                size += bytes(view) - before
                if (size <= planBytes) return
            }
        }
    }
}

const clarify = (text: string) => ({ kind: "question" as const, text, options: [] })

type ColumnAction = Extract<EditPlan["actions"][number], { kind: "tableColumns" }>
type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>

function mergeSettings(target: Record<string, unknown>, patch: object) {
    for (const [key, value] of Object.entries(patch)) {
        if (Object.hasOwn(target, key) && !isDeepStrictEqual(target[key], value)) return false
        target[key] = value
    }
    return true
}

// One edit may be split into several tool actions. Combine compatible writes to exactly
// one path before resolving any labels, changing any bindings or constructing a draft.
export function scopedAction(actions: EditPlan["actions"]): Action | ColumnAction | undefined {
    const first = actions[0]
    if (!first || first.kind !== "tableColumns" && first.kind !== "subview") return
    if (actions.length === 1) return first
    const nested = first.kind === "subview" || first.part === "subview"
    const settings: Record<string, unknown> = {}
    const columns = new Map<string, Record<string, unknown>>()
    let entrance = false
    for (const action of actions) {
        if (action.kind !== "tableColumns" && action.kind !== "subview" || action.targetId !== first.targetId) return
        if ((action.kind === "subview" || action.part === "subview") !== nested) return
        if (action.kind === "subview") {
            if (action.remove) return
            entrance = true
        }
        const { kind: _kind, targetId: _target, columns: patches, ...options } = action
        if (!mergeSettings(settings, options)) return
        for (const patch of patches ?? []) {
            const column = columns.get(patch.field) ?? {}
            if (!mergeSettings(column, patch)) return
            columns.set(patch.field, column)
        }
    }
    if (entrance) delete settings.part
    const combined = editPlanSchema.safeParse({ actions: [{
        kind: entrance ? "subview" : "tableColumns", targetId: first.targetId, ...settings,
        ...(columns.size && { columns: [...columns.values()] }),
    }] }).data?.actions[0]
    return combined?.kind === "subview" || combined?.kind === "tableColumns" ? combined : undefined
}

// Validate all keys before requesting labels. Only output keys and ephemeral references leave the process.
async function columnPatches(table: Table, fields: string[], action: ColumnAction | Action, names: NameColumns) {
    const patches = new Map(action.columns?.map(column => [column.field, column]))
    if (action.columns?.some(c => !fields.includes(c.field))) return
    if (action.language === "zh") {
        // Only an explicit label in this plan can fill a slot. Do not infer
        // the language of output keys or send previous private captions.
        const pending = fields.filter(field => !patches.get(field)?.label)
            .map((field, index) => ({ field, ref: "f" + (index + 1) }))
        if (pending.length) {
            const prompt = { purpose: table.subview ? "subview_labels" : "table_labels", language: "zh", groups: [{ fields: pending }] }
            const resolved = await names(prompt, raw => checkedNames(pending.map(c => c.ref), "zh", raw))
            if (!resolved) return
            for (const { field, ref } of pending) patches.set(field, { ...patches.get(field), field, label: resolved.get(ref)! })
        }
    }
    return [...patches.values()]
}

export async function planTableColumns(original: WorkspaceDocument, action: ColumnAction, names: NameColumns) {
    const owner = original.components.find(c => c.id === action.targetId)
    if (!owner || containingSubview(original, owner)) return
    const table = action.part === "subview"
        ? canInspect(owner, original) && ownedTable(original, owner.id) : owner
    if (!table || table.type !== "table") return
    const fields = original.queries.find(q => q.id === table.queryId)?.fields
    if (!fields) return
    const columns = await columnPatches(table, fields, action, names)
    if (!columns) return
    const draft = structuredClone(original)
    const target = draft.components.find(c => c.id === table.id)
    if (!target || columns.length && !patchTableColumns(draft, target, columns)) return
    if (!action.part) return { componentId: table.id, columns, unchanged: isDeepStrictEqual(target, table) }
    const document = workspaceDocumentSchema.safeParse(draft).data
    return document && { document }
}

function subviewFields(action: Action, dataset: NonNullable<ReturnType<GenerationScope["getDataset"]>>, previous?: WorkspaceDocument["queries"][number]) {
    const allowed = dataset.columns.filter(c => c.capabilities?.read !== false)
    const fields = action.fields === "all" ? allowed.map(c => c.name) :
        action.fields ?? previous?.fields ?? allowed.filter(c => c.defaultVisible !== false).map(c => c.name)
    if (fields.length > WORKSPACE_QUERY_FIELD_LIMIT) return clarify("可读字段较多，请选择明细需要展示的字段。")
    if (!fields.length || fields.some(name => !allowed.some(c => c.name === name)) || new Set(fields).size !== fields.length) {
        return clarify("请确认明细要显示的可读字段，或选择全部已授权字段。")
    }
    return fields
}

function removeSubview(original: WorkspaceDocument, action: Action, prior?: { id: string; queryId: string }) {
    if (!prior) return { kind: "text" as const, refs: [], text: "这个组件还没有单独的明细入口。" }
    if (action.fields || action.title || action.mode || action.columns || action.language) return clarify("请确认是移除入口还是修改明细。")
    const parsed = workspaceDocumentSchema.safeParse({
        ...original, queries: original.queries.filter(q => q.id !== prior.queryId),
        components: original.components.filter(c => c.id !== prior.id && !(c.type === "detail" && c.rowFrom?.componentId === prior.id)),
    })
    return parsed.success ? parsed.data : clarify("明细仍有其他绑定，已保留原配置。")
}

// Only the owner is addressable. IDs, query, records and predicates never come from the model.
export async function planSubview(original: WorkspaceDocument, action: Action, scope: GenerationScope, nameColumns: NameColumns) {
    const owner = original.components.find(c => c.id === action.targetId)
    if (!owner || !canInspect(owner, original) || owner.type === "placeholder") {
        return clarify("请指定要打开明细的图表或指标卡。原有列表保持不变。")
    }
    const base = original.queries.find(q => q.id === owner.queryId)
    const dataset = base && scope.getDataset(base.datasourceId, base.table)
    if (!base || !dataset) return clarify("请确认该组件的明细数据源和读取权限。")
    const group = ownedBlocks(original, owner.id)
    const prior = group[0]
    if (group.length > 1 || prior && (prior.type !== "table" || !("subview" in prior) || !prior.subview)) {
        return clarify("该入口已有多个或其他类型的明细，请先指定要调整的内容。")
    }
    const previous = prior && original.queries.find(q => q.id === prior.queryId)
    if (action.remove) return removeSubview(original, action, prior)
    const fields = subviewFields(action, dataset, previous)
    if (!Array.isArray(fields)) return fields
    const query = previous ? { ...previous, fields } : querySchema.parse({
        id: "detail_" + randomUUID().replaceAll("-", ""), datasourceId: base.datasourceId, table: base.table, fields,
    })
    const title = action.title ?? prior?.subview?.title ?? owner.title.slice(0, 115) + "明细"
    const subview = { ownerId: owner.id, event: owner.type === "chart" ? "point" : "inspect",
        mode: action.mode ?? prior?.subview?.mode ?? "drawer", title } as const
    const childTitle = prior && prior.title !== prior.subview?.title ? prior.title : title
    const child = { ...prior, id: prior?.id ?? "rows_" + randomUUID().replaceAll("-", ""),
        type: "table" as const, queryId: query.id, title: childTitle, subview }
    // A narrower projection must keep the remaining columns' formatting without dangling references.
    if (child.columns && action.fields) {
        child.columns = child.columns.filter(column => fields.includes(column.field))
        if (!child.columns.length) delete child.columns
    }
    if (action.columns?.some(column => !fields.includes(column.field))) {
        return clarify("部分列不在当前明细字段中。请确认要显示的字段，原列表已保留。")
    }
    const queries = previous ? original.queries.map(q => q.id === query.id ? query : q) : [...original.queries, query]
    const invalid = clarify("明细列设置与当前字段不匹配，请检查显示格式并至少保留一列。")
    const columns = await columnPatches(child, fields, action, nameColumns)
    if (!columns) return clarify("未能完整生成明细表的中文表头，未保存本轮修改。可重试。")
    if (columns.length && !patchTableColumns({ ...original, queries }, child, columns)) return invalid
    const parsed = workspaceDocumentSchema.safeParse({
        ...original,
        queries,
        components: prior ? original.components.map(c => c.id === child.id ? child : c) : [...original.components, child],
    })
    if (!parsed.success) return action.columns ? invalid : clarify("无法为这个组件单独确定明细范围。请检查分组和查询配置，原有组件已保留。")
    if (isDeepStrictEqual(original, parsed.data)) {
        return { kind: "text" as const, refs: [], subviewOwnerId: owner.id,
            text: `「${owner.title}」的明细已按此配置，无需重复保存。接下来可以继续调整这张明细表。` }
    }
    return parsed.data
}

// Generic proposals cannot bypass the scoped compiler.
export function respectsOwnership(previous: WorkspaceDocument | undefined, after: WorkspaceDocument) {
    for (const item of after.components) {
        const prior = previous?.components.find(c => c.id === item.id)
        if (containingSubview(after, item) || prior && previous && containingSubview(previous, prior)) {
            if (item.type === "placeholder" || !isDeepStrictEqual(item, prior)) return false
            if (!isDeepStrictEqual(after.queries.find(q => q.id === item.queryId),
                previous?.queries.find(q => q.id === item.queryId))) return false
        }
        if (item.type === "table" && item.rowsFrom &&
            (!isDeepStrictEqual(item.panel, prior?.type === "table" ? prior.panel : undefined) ||
                !isDeepStrictEqual(item.layout, prior?.type === "table" ? prior.layout : undefined))) return false
        if (item.type === "table" && prior?.type === "table" && item.rowsFrom?.componentId !== prior.rowsFrom?.componentId) return false
    }
    return !previous?.components.some(c => {
        const view = containingSubview(previous, c)
        if (!view || after.components.some(item => item.id === c.id)) return false
        // Removing an owner also retires its private queries. They lack the entry point's
        // runtime predicate and must never be reassigned to an independent component.
        return after.components.some(item => item.id === view.ownerId) ||
            c.type !== "placeholder" && after.queries.some(q => q.id === c.queryId)
    })
}
