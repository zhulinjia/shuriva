import type { WorkspaceControl, WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { controlField } from "../datasources/field-capabilities.js"
import { comparisonValue } from "../datasources/filter-values.js"
import { ServiceError } from "../errors.js"
import { controlInputSchema, newLocalControlSchema } from "./schemas/control-intent.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

type Item = Record<string, unknown>
type List = "controls" | "pageFilters"
type Target = { input: Item; id: unknown; query: Item; prior?: WorkspaceControl[] }
type Context = { sources: WorkspaceBindingSources; ids: Set<unknown> }
function item(value: unknown): value is Item {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

function items(value: unknown): Item[] {
    return Array.isArray(value) ? value.filter(item) : []
}

// Only enumerate the known proposal locations. In particular, do not interpret
// a field named 'controls' inside a filter, script, action or arbitrary JSON.
function bindings(proposal: Proposal, current?: WorkspaceDocument) {
    const { mode, candidate } = proposal
    const editing = mode === "operations"
    const ops = editing ? items(candidate.operations) : []
    const queries: Item[] = editing ? [...(current?.queries ?? []),
        ...ops.filter(op => op.type === "query.add").map(op => op.query).filter(item)] : items(candidate.queries)
    const components: Item[] = editing ? [...(current?.components ?? []),
        ...ops.filter(op => op.type === "component.add").map(op => op.component).filter(item)] : items(candidate.components)
    const targets: Target[] = []
    function add(component: Item, input: Item) {
        if (!Array.isArray(input.controls) && !Array.isArray(input.pageFilters)) return
        const found = queries.filter(q => q.id === component.queryId)
        if (found.length !== 1 || found[0]!.sql || found[0]!.api) return
        targets.push({ input, id: component.id, query: found[0]! })
    }
    if (!editing) for (const component of components) add(component, component)
    for (const op of ops) {
        if (op.type === "component.add" && item(op.component)) add(op.component, op.component)
        if (op.type !== "component.update" || !item(op.changes)) continue
        const owners = components.filter(c => c.id === op.componentId)
        if (owners.length === 1) add(owners[0]!, op.changes)
    }
    return targets
}

function resolveField(sources: WorkspaceBindingSources, query: Item, field: string) {
    if (typeof query.datasourceId !== "string") return
    const source = sources.get(query.datasourceId)
    if (!source) return
    const lookup = item(query.lookup) ? query.lookup : undefined
    const alias = lookup && items(lookup.fields).find(mapping => mapping.as === field)
    const table = alias ? source.relations?.find(r => r.fromTable === query.table && r.id === lookup!.relationId)?.toTable : query.table
    const column = source.tables.find(t => t.name === table)?.columns.find(c => c.name === (alias ? alias.field : field))
    if (!column || column.capabilities?.filter === false || column.capabilities?.masked || column.capabilities?.read === false) return
    const meanings = column.businessRules?.filter(rule => !rule.metric)
    const label = meanings?.length === 1 ? meanings[0]?.label : undefined
    return { descriptor: controlField(column.type, source.engine), label, column, engine: source.engine }
}

function allocate(ids: Set<unknown>) {
    let n = 0
    while (ids.has("filter" + n)) n++
    const id = "filter" + n
    ids.add(id)
    return id
}

function compile(target: Target, key: List, context: Context): WorkspaceDraftIssue | undefined {
    const raw = target.input[key]
    if (!Array.isArray(raw) || raw.length > 8) return
    const result: unknown[] = []
    const { query, prior = [] } = target
    const claimed = new Set(items(raw).map(c => c.id))
    for (const [index, entry] of raw.entries()) {
        const isNewField = item(entry) && !prior.some(control => control.field === entry.field)
        const schema = key === "controls" && isNewField ? newLocalControlSchema : controlInputSchema
        const request = schema.safeParse(entry).data
        const resolved = request && resolveField(context.sources, query, request.field)
        if (!request || !resolved) {
            // Preserve invalid or unverified input for ordinary validation.
            result.push(entry)
            continue
        }
        const { descriptor } = resolved
        const { field, intent, defaultValue } = request
        const previous = prior.filter(c => c.field === field && (request.id ? c.id === request.id : !claimed.has(c.id)))
        const unchanged = !intent && previous.length === 1 ? previous[0] : undefined
        const operator = request.operator ?? unchanged?.operator ?? (intent === "search" && descriptor?.operators.includes("contains") ? "contains" : "eq")
        if (!descriptor || !descriptor.operators.includes(operator)) {
            return { code: "invalid_binding", path: ["components", key, index, "operator"],
                controlConstraint: descriptor ? "operator" : "unsupported",
                message: descriptor ? "筛选方式不受字段支持。" : "此字段不支持交互筛选。" }
        }
        const matches = previous.filter(c => c.operator === operator)
        const existing = matches.length === 1 ? matches[0] : undefined
        const id = request.id ?? existing?.id ?? allocate(context.ids)
        claimed.add(id)
        const label = request.label ?? existing?.label ?? resolved.label ?? field.trim().slice(0, 120)
        // Only carry over the redacted token. restoreFilters still verifies
        // the complete original binding, including all page recipients.
        const initial = defaultValue === null ? undefined : defaultValue ?? existing?.defaultValue
        if (initial !== undefined && initial !== existing?.defaultValue) {
            try {
                if (descriptor.valueType !== "text" || operator !== "eq") {
                    return { code: "invalid_binding", path: ["components", key, index, "defaultValue"],
                        controlConstraint: "default", message: "这个筛选框不支持预填初始值。" }
                }
                comparisonValue(initial, resolved.column, descriptor, resolved.engine, operator)
            } catch (error) {
                if (!(error instanceof ServiceError)) throw error
                const reason = descriptor.kind === "uuid" ? "需要完整的 UUID" : "需要使用该字段允许的状态值"
                return { code: "invalid_binding", path: ["components", key, index, "defaultValue"],
                    controlConstraint: descriptor.kind === "uuid" ? "uuid" : "enum", message: "这个筛选框的初始值无效，" + reason + "。" }
            }
        }
        result.push({ id, field, label, operator, valueType: descriptor.valueType, ...(initial !== undefined && { defaultValue: initial }) })
    }
    target.input[key] = result
}

export function bindControls(input: Proposal, current: WorkspaceDocument | undefined, evidence: () => WorkspaceBindingSources) {
    if (input.mode === "count") return { proposal: input }
    const proposal = structuredClone(input)
    const baseline = input.mode === "create" ? undefined : current
    const targets = bindings(proposal, baseline)
    if (!targets.length) return { proposal: input }
    const ids = new Set<unknown>()
    for (const c of baseline?.components ?? []) {
        if (c.type === "table") for (const control of c.controls ?? []) ids.add(control.id)
        if (c.type !== "placeholder") for (const control of c.pageFilters ?? []) ids.add(control.id)
    }
    for (const { input } of targets) {
        for (const control of [...items(input.controls), ...items(input.pageFilters)]) ids.add(control.id)
    }
    const context: Context = { sources: evidence(), ids }
    for (const target of targets) {
        const existing = baseline?.components.find(c => c.id === target.id)
        const original = existing && existing.type !== "placeholder" && baseline?.queries.find(q => q.id === existing.queryId)
        const same = original && original.id === target.query.id && original.datasourceId === target.query.datasourceId && original.table === target.query.table
        for (const key of ["pageFilters", "controls"] as const) {
            const prior = same && existing ?
                key === "pageFilters" ? existing.pageFilters : existing.type === "table" ? existing.controls : undefined : undefined
            const issue = compile({ ...target, prior }, key, context)
            if (issue) return { issue }
        }
    }
    return { proposal }
}
