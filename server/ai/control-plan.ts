import type { compileViewPlan } from "../workspaces/editing/view-plan.js"
import { protectedFilterToken } from "./workspace-filter-values.js"
import { rowDetailKey } from "../workspaces/row-detail.js"
import { querySchema } from "../../shared/schemas/workspace-query.js"
import type { WorkspaceControl, WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { resolveBindingTable, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { controlField } from "../datasources/field-capabilities.js"
import { comparisonValue } from "../datasources/filter-values.js"
import { ServiceError } from "../errors.js"
import { pageFilterReference, proposalControlSchema } from "./schemas/control-intent.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { DRAFT_FEEDBACK_LIMIT, draftIssue } from "./validation-feedback.js"

type Item = Record<string, unknown>
type List = "controls" | "pageFilters"
type Path = (string | number)[]
type Target = { input: Item; id: unknown; query?: Item; queryPath: Path; path: Path; row?: { from: Item; parent?: Item } }
type Inputs = NonNullable<ReturnType<typeof resolveInputs>>
type Context = { inputs: Inputs; protectedDefaults: ReadonlySet<string>; ids: Set<unknown>; prior: WorkspaceControl[]; claimed: Set<unknown> }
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
    const queries: { query: Item; path?: Path }[] = editing
        ? ops.flatMap((op, index) => (op.type === "query.replace" || op.type === "query.add") && item(op.query)
            ? [{ query: op.query, path: ["operations", index, "query"] }] : [])
        : items(candidate.queries).map((query, index) => ({ query, path: ["queries", index] }))
    if (editing) for (const query of current?.queries ?? []) {
        if (!ops.some(op => op.type === "query.replace" && item(op.query) && op.query.id === query.id)) queries.push({ query })
    }
    const components: Item[] = editing ? [...(current?.components ?? []),
        ...ops.filter(op => op.type === "component.add").map(op => op.component).filter(item)] : items(candidate.components)
    const targets: Target[] = []
    function resolve(id: unknown) {
        const matches = queries.filter(q => q.query.id === id)
        if (matches.length === 1) return matches[0]
    }
    function add(component: Item, input: Item, path: Target["path"]) {
        const from = component.type === "detail" && item(input.rowFrom) && !("keyField" in input.rowFrom) ? input.rowFrom : undefined
        if (!from && ![input.controls, input.pageFilters].some(list => Array.isArray(list) && list.length && list.length <= 8)) return
        const selected = resolve(component.queryId)
        const queryPath = selected?.path ?? (input === component ? [...path, "queryId"] : path)
        const parents = from && components.filter(c => c.id === from.componentId)
        const parent = parents?.length === 1 ? parents[0] : undefined
        const row = from && { from, parent: parent?.type === "table" && !parent.rowsFrom ? resolve(parent.queryId)?.query : undefined }
        targets.push({ input, id: component.id, query: selected?.query, queryPath, path, row })
    }
    if (!editing) for (const [index, component] of components.entries()) add(component, component, ["components", index])
    for (const [index, op] of ops.entries()) {
        if (op.type === "component.add" && item(op.component)) add(op.component, op.component, ["operations", index, "component"])
        if (op.type !== "component.update" || !item(op.changes)) continue
        const owners = components.filter(c => c.id === op.componentId)
        if (owners.length === 1) add(owners[0]!, op.changes, ["operations", index, "changes"])
    }
    return targets
}

function resolveInputs(sources: WorkspaceBindingSources, query: Item) {
    if (typeof query.datasourceId !== "string") return
    const source = sources.get(query.datasourceId)
    if (!source) return
    const parsed = querySchema.safeParse(query)
    if (!parsed.success) return
    try {
        const { inputTable } = resolveBindingTable(parsed.data, source)
        return { columns: inputTable.columns, engine: source.engine }
    } catch (error) {
        if (!(error instanceof ServiceError) || error.code !== "invalid_input") throw error
    }
}

// Only verified input names and capabilities are safe to include. The source also
// carries enum values, descriptions and other metadata used exclusively for validation.
function controlIssue(code: "control_field" | "control_type" | "control_operator", inputs: Inputs,
    field: string, operator: string | undefined, path: Path, reason: string): WorkspaceDraftIssue {
    const availableFields = []
    let bytes = 0
    let filterableCount = 0
    const column = inputs.columns.find(c => c.name === field)
    const ordered = column ? [column, ...inputs.columns.filter(c => c !== column)] : inputs.columns
    for (const item of ordered) {
        const descriptor = controlField(item.type, inputs.engine)
        if (!descriptor) continue
        filterableCount++
        if (availableFields.length >= 32 || bytes >= 4096) continue
        const entry = { field: item.name, type: descriptor.valueType, operators: descriptor.operators }
        bytes += Buffer.byteLength(JSON.stringify(entry)) + 1
        if (bytes <= 4096) availableFields.push(entry)
    }
    return { code: "invalid_binding", path, message: reason,
        diagnostic: { code, stage: "binding", reason,
            constraint: { availableFields, filterableCount, ...(filterableCount > availableFields.length && { fieldsTruncated: true }),
                control: { ...(column && { field }), ...(operator && { operator }) } } } }
}

function allocate(ids: Set<unknown>) {
    let n = 0
    while (ids.has("filter" + n)) n++
    const id = "filter" + n
    ids.add(id)
    return id
}

function bindControl(entry: unknown, path: Path, { inputs, prior, ids, claimed, protectedDefaults }: Context): WorkspaceControl | WorkspaceDraftIssue {
    const request = proposalControlSchema.safeParse(entry).data
    if (!request) return draftIssue("invalid_document", path, "请核对控件的字段、操作符和默认值。")
    const { field, defaultValue } = request
    const column = inputs.columns.find(c => c.name === field)
    if (!column) return controlIssue("control_field", inputs, field, request.operator, [...path, "field"],
        "请绑定此查询的输出名（含别名）或已声明的 inputs 原始列。核对 availableFields，不要猜测字段名。")
    const descriptor = controlField(column.type, inputs.engine)
    if (!descriptor) return controlIssue("control_type", inputs, field, request.operator, [...path, "field"],
        "该列类型不支持交互筛选。请核对查询输出类型，不能自行换成其他业务字段。")
    const previous = prior.filter(c => c.field === field && (request.id ? c.id === request.id : !claimed.has(c.id)))
    const operator = request.operator ?? (previous.length === 1 ? previous[0]?.operator : undefined)
    if (!operator || !descriptor.operators.includes(operator)) {
        return controlIssue("control_operator", inputs, field, operator, [...path, "operator"], operator
            ? "筛选方式与字段类型冲突，请按对话要求从该字段支持的操作符中选择。"
            : "缺少筛选方式。请按对话要求从该字段支持的操作符中选择，只有明确沿用原控件时才能省略。")
    }
    const matches = previous.filter(c => c.operator === operator)
    const existing = matches.length === 1 ? matches[0] : undefined
    const id = request.id ?? existing?.id ?? allocate(ids)
    claimed.add(id)
    const label = request.label ?? existing?.label ?? field.trim().slice(0, 120)
    // Only carry over the redacted token. restoreFilters still verifies
    // the complete original binding, including all page recipients.
    const initial = defaultValue === null ? undefined : defaultValue ?? existing?.defaultValue
    if (initial !== undefined && initial !== existing?.defaultValue && !protectedDefaults.has(initial)) {
        try {
            if (descriptor.valueType !== "text" || operator !== "eq") {
                return draftIssue("invalid_binding", [...path, "defaultValue"], "仅文本等值筛选支持预填初始值。")
            }
            comparisonValue(initial, column, descriptor, inputs.engine, operator)
        } catch (error) {
            if (!(error instanceof ServiceError)) throw error
            const uuid = descriptor.kind === "uuid"
            const reason = uuid ? "筛选框的初始值需要完整的 UUID。" : "筛选框的初始值不在这个字段允许的枚举值中。"
            return { code: "invalid_binding", path: [...path, "defaultValue"], message: reason,
                diagnostic: { code: uuid ? "control_uuid" : "control_enum", stage: "binding", reason } }
        }
    }
    return { id, field, label, operator, valueType: descriptor.valueType, ...(initial !== undefined && { defaultValue: initial }) }
}

type Definition = { control: WorkspaceControl; path: Path }
type SharedFilters = { definitions: Map<string, Definition>; receivers: (() => void)[] }

// Both positions are from the submitted proposal. Do not expose any labels,
// default values, stored controls or identifiers during comparison.
function conflict(source: Definition, current: WorkspaceControl, path: Path, reason: string): WorkspaceDraftIssue {
    const properties = (["label", "operator", "valueType", "defaultValue"] as const)
        .filter(key => source.control[key] !== current[key])
    return { code: "invalid_binding", path, message: reason, diagnostic: {
        stage: "binding", code: "invalid_binding", reason,
        constraint: { pageFilter: { kind: "conflict", properties, relatedPath: ["candidate", ...source.path] } },
    } }
}

function compile(target: Target, key: List, context: Omit<Context, "claimed">, issues: WorkspaceDraftIssue[], shared: SharedFilters) {
    const raw = target.input[key]
    if (!Array.isArray(raw) || raw.length > 8) return
    const claimed = new Set(items(raw).map(c => c.id ?? c.ref))
    for (const [index, entry] of raw.entries()) {
        if (issues.length >= DRAFT_FEEDBACK_LIMIT) return
        const path = [...target.path, key, index]
        const reference = key === "pageFilters" && item(entry) && "ref" in entry && pageFilterReference.safeParse(entry).data
        if (reference) {
            shared.receivers.push(() => {
                const source = shared.definitions.get(reference.ref)
                if (!source) {
                    issues.push(draftIssue("invalid_binding", [...path, "ref"], "当前提案缺少此页面筛选的定义。请在一个接收组件上声明 id、字段及运算符。"))
                    return
                }
                const { id, label, operator, valueType, defaultValue } = source.control
                const bound = bindControl({ id, label, operator, field: reference.field, defaultValue: defaultValue ?? null }, path, { ...context, claimed })
                if ("code" in bound) issues.push(bound)
                else if (bound.valueType !== valueType)
                    issues.push(conflict(source, bound, [...path, "field"], "共享筛选的接收字段类型与定义不一致。请核对字段或使用独立筛选。"))
                else raw[index] = bound
            })
            continue
        }
        const control = bindControl(entry, path, { ...context, claimed })
        if ("code" in control) issues.push(control)
        else {
            raw[index] = control
            if (key !== "pageFilters" || !item(entry) || !entry.id) continue
            const first = shared.definitions.get(control.id)
            if (first) {
                issues.push(conflict(first, control, [...path, "id"], "页面筛选只定义一次。其他接收组件用 {ref, field} 指明该 id 和对应字段。"))
            } else shared.definitions.set(control.id, { control, path })
        }
    }
}

export function bindControls(input: Proposal, current: WorkspaceDocument | undefined, evidence: () => WorkspaceBindingSources) {
    if (input.mode === "count") return { proposal: input }
    const proposal = structuredClone(input)
    const baseline = input.mode === "create" ? undefined : current
    const targets = bindings(proposal, baseline)
    if (!targets.length) return { proposal: input }
    const ids = new Set<unknown>()
    const protectedDefaults = new Set<string>()
    for (const c of baseline?.components ?? []) {
        if (c.type === "table") for (const control of c.controls ?? []) ids.add(control.id)
        if (c.type !== "placeholder") for (const control of c.pageFilters ?? []) {
            ids.add(control.id)
            const token = control.defaultValue && protectedFilterToken(control.defaultValue)
            if (token) protectedDefaults.add(token)
        }
    }
    for (const { input } of targets) {
        for (const control of [...items(input.controls), ...items(input.pageFilters)]) ids.add(control.id)
    }
    const sources = evidence()
    const resolved = new Map<Item, Inputs | undefined>()
    const issues: WorkspaceDraftIssue[] = []
    const shared: SharedFilters = { definitions: new Map(), receivers: [] }
    for (const target of targets) {
        if (issues.length >= DRAFT_FEEDBACK_LIMIT) break
        // A bad query invalidates all its consumers. Report it once, without
        // blaming each downstream control or guessing a field to correct.
        const { query, queryPath } = target
        if (target.row) {
            const parent = querySchema.safeParse(target.row.parent).data
            const detail = querySchema.safeParse(query).data
            const key = parent && detail && rowDetailKey(sources, parent, detail)
            if (key) target.row.from.keyField = key
            else issues.push(draftIssue("invalid_binding", [...target.path, "rowFrom", "componentId"],
                !parent ? "行详情需要唯一的普通父表和可核实的查询。" :
                    "父表和详情查询须来自同源同表并输出同一个已授权单列主键，不能用别名或聚合列替代。"))
            if (!target.input.pageFilters) continue
        }
        const cached = query && resolved.has(query)
        if (query && !cached) resolved.set(query, resolveInputs(sources, query))
        const inputs = query && resolved.get(query)
        if (!query || !inputs) {
            if (!cached) {
                const reason = "无法核实筛选框所属查询。请先核对 queryId、数据源与查询定义，再绑定筛选字段。"
                issues.push({ code: "invalid_binding", path: queryPath, message: reason,
                    diagnostic: { code: "control_query", stage: "binding", reason } })
            }
            continue
        }
        const existing = baseline?.components.find(c => c.id === target.id)
        const previous = existing && existing.type !== "placeholder" && baseline?.queries.find(q => q.id === existing.queryId)
        const same = previous && previous.id === query.id && previous.datasourceId === query.datasourceId &&
            previous.table === query.table &&
            previous.api?.revision === (item(query.api) ? query.api.revision : undefined)
        for (const key of ["pageFilters", "controls"] as const) {
            const prior = same && existing ?
                key === "pageFilters" ? existing.pageFilters : existing.type === "table" ? existing.controls : undefined : undefined
            compile(target, key, { inputs, ids, protectedDefaults, prior: prior ?? [] }, issues, shared)
        }
    }
    for (const receive of shared.receivers) {
        if (issues.length >= DRAFT_FEEDBACK_LIMIT) break
        receive()
    }
    if (issues.length) return { issues }
    return { proposal }
}

// Project stored controls into the same writable shape used by the proposal.
// The server re-derives the input type from the authorized binding.
export function controlIntent({ valueType: _derived, ...control }: WorkspaceControl) {
    return control
}

export function pageFilterIntents(filters: WorkspaceControl[], ids: Set<string>) {
    return filters.map(entry => {
        if (ids.has(entry.id)) return { ref: entry.id, field: entry.field }
        ids.add(entry.id)
        return controlIntent(entry)
    })
}

// Locally compiled copies are validated as stored operations first. Only
// project those trusted operations when entering the public proposal contract.
export function chartCopyInputs(call: Extract<ReturnType<typeof compileViewPlan>, { kind: "call" }>) {
    const ids = new Set<string>()
    const operations = call.args.candidate.operations.map(op => {
        if (op.type !== "component.add" || op.component.type !== "chart" || !op.component.pageFilters) return op
        const pageFilters = pageFilterIntents(op.component.pageFilters, ids)
        return { ...op, component: { ...op.component, pageFilters } }
    })
    return { ...call, args: { ...call.args, candidate: { operations } } }
}
