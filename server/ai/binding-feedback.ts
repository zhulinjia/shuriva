import type { z } from "zod"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { querySchema } from "../../shared/schemas/workspace-query.js"
import { controlField, datasourceFieldType } from "../datasources/field-capabilities.js"
import { resolveBindingTable, type WorkspaceBindingSources } from "../workspaces/runtime-validation.js"
import { sqlReadInputSchema, type Proposal } from "./schemas/workspace-tool-input.js"
import type { proposalBindingKindSchema } from "./schemas/proposal-correction.js"
import { rootBindings } from "./binding-evidence.js"
import { queryGrain, type QueryGrain } from "./query-grain.js"
import { DRAFT_FEEDBACK_LIMIT } from "./validation-feedback.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"

type Kind = z.infer<typeof proposalBindingKindSchema>
type Output = { field: string; type?: string; aggregate?: string; dimension?: true }
export type BindingQuery = Omit<QueryGrain, "resultGrain"> & {
    index: number
    shape: QueryGrain["resultGrain"]
    consumers: number[]
    outputs: Output[]
    more?: true
}
export type BindingFeedback = {
    kind: Kind
    componentIndex?: number
    queryIndex?: number
    consumers?: number[]
    query?: BindingQuery
    alternatives?: BindingQuery[]
    moreAlternatives?: true
    ambiguousSource?: true
}

type Item = Record<string, unknown>
export function record(value: unknown): value is Item {
    return !!value && typeof value === "object" && !Array.isArray(value)
}

// Positions always belong to the submitted batch. Never index an expanded
// editor document, private remainder or server-generated operation prefix.
export function submittedEntries(candidate: Item, editing: boolean) {
    const components = new Map<number, Item>()
    const queries = new Map<number, Item>()
    if (editing) {
        if (Array.isArray(candidate.operations)) for (const [i, op] of candidate.operations.entries()) {
            if (op?.type === "component.add" && record(op.component)) components.set(i, op.component)
            if ((op?.type === "query.add" || op?.type === "query.replace") && record(op.query)) queries.set(i, op.query)
        }
    } else {
        if (Array.isArray(candidate.components)) for (const [i, c] of candidate.components.entries()) if (record(c)) components.set(i, c)
        if (Array.isArray(candidate.queries)) for (const [i, q] of candidate.queries.entries()) if (record(q)) queries.set(i, q)
    }
    return { components, queries }
}

// Only project names from checked SQL in this submission. In particular an
// ID-only reuse does not make a stored statement, column or parameter public.
function outputFacts(query: WorkspaceQuery, sources: WorkspaceBindingSources) {
    const source = sources.get(query.datasourceId)
    if (!source) return
    const { inputTable, outputTable, dataset } = resolveBindingTable(query, source)
    const { engine } = source
    const columns = outputTable.columns
    const types = new Map(columns.map(c => [c.name, datasourceFieldType(c.type, source.engine)]))
    const { measures, dimensions } = dataset.annotations ?? {}
    const outputs: Output[] = []
    let bytes = 0
    for (const field of query.fields) {
        const aggregate = measures?.find(m => m.as === field)?.fn
        const item = { field, type: types.get(field), ...(aggregate && { aggregate }),
            ...(dimensions?.includes(field) && { dimension: true as const }) }
        // Same visible metadata window as control-plan. A partial projection
        // cannot establish uniqueness for a suggested edit.
        bytes += Buffer.byteLength(JSON.stringify(item)) + 1
        if (outputs.length >= 32 || bytes > 4096) break
        outputs.push(item)
    }
    const { resultGrain: shape, ...flags } = queryGrain(dataset)
    function supportsControls(component: Item) {
        for (const list of [component.controls, component.pageFilters]) {
            if (!Array.isArray(list)) continue
            for (const control of list) {
                const column = inputTable.columns.find(c => c.name === control?.field)
                const descriptor = column && controlField(column.type, engine)
                if (!descriptor || control.operator && !descriptor.operators.includes(control.operator)) return false
            }
        }
        return true
    }
    return { supportsControls, projection: { shape, ...flags, outputs, ...(outputs.length < query.fields.length && { more: true as const }) } }
}

function problem(issue: WorkspaceDraftIssue) {
    const d = issue.diagnostic
    if (d?.constraint?.binding) return d.constraint.binding.kind
    if (d?.code === "control_query") return "control_query"
    if (d?.code === "control_field" || d?.code === "control_type" || d?.code === "control_operator") return "control_field"
    if (d?.code === "workspace_invalid_chart_binding") return "chart_fields"
    if (d?.code === "workspace_invalid_query") return "unknown_query"
}

// A runtime chart error can also be caused by a split dimension or a
// drill-down. Narrow it only when an actual numeric role is incompatible.
function chartRole(component: Item, query: BindingQuery) {
    const nonNumeric = (field: unknown) => query.outputs.some(o =>
        o.field === field && o.type !== "integer" && o.type !== "number")
    if (nonNumeric(component.yField)) return ["yField"]
    if (Array.isArray(component.series)) {
        const i = component.series.findIndex(s => nonNumeric(s?.field))
        if (i !== -1) return ["series", i, "field"]
    }
    if (component.chartType === "scatter" && nonNumeric(component.xField)) return ["xField"]
}

export function bindingIssues(input: Proposal, bound: Proposal, issues: WorkspaceDraftIssue[], sources: WorkspaceBindingSources,
    previous?: WorkspaceDocument) {
    if (input.mode === "count" || !issues.some(problem)) return issues
    const editing = input.mode === "operations"
    const visible = input.mode === "replace" && previous ? rootBindings(previous) : undefined
    const { components, queries } = submittedEntries(input.candidate, editing)
    const compiled = submittedEntries(bound.candidate, editing).queries
    const verified = new Map<number, WorkspaceQuery>()
    const byId = new Map<string, number>()
    for (const [index, item] of queries) {
        if (typeof item.id !== "string") continue
        byId.set(item.id, byId.has(item.id) ? -1 : index)
        const sql = sqlReadInputSchema.safeParse(item).data
        const query = querySchema.safeParse(compiled.get(index)).data
        if (sql && query && query.id === sql.id && query.datasourceId === sql.datasourceId && query.sql === sql.sql.trim())
            verified.set(index, query)
    }
    const cache = new Map<number, BindingQuery>()
    const compatible = new Map<number, (component: Item) => boolean>()
    function describe(index: number) {
        const query = verified.get(index)
        if (!query || byId.get(query.id) !== index) return
        if (cache.has(index)) return cache.get(index)
        const consumers = [...components].filter(([, c]) => c.queryId === query.id).map(([i]) => i)
        try {
            const facts = outputFacts(query, sources)
            if (facts) {
                cache.set(index, { index, consumers, ...facts.projection })
                compatible.set(index, facts.supportsControls)
            }
        } catch {
            // Metadata enrichment cannot turn a failed projection into evidence.
        }
        return cache.get(index)
    }
    return issues.map((issue, position) => {
        if (position >= DRAFT_FEEDBACK_LIMIT) return issue
        const kind = problem(issue)
        const diagnostic = issue.diagnostic
        if (!kind || !diagnostic) return issue
        const [root, index, prop] = issue.path
        if (typeof index !== "number") return issue
        const c = root === "components" || root === "operations" && prop === "component" ? components.get(index) : undefined
        const pos = c && typeof c.queryId === "string" ? byId.get(c.queryId) :
            root === "queries" || root === "operations" && prop === "query" ? index : undefined
        const query = pos === undefined ? undefined : describe(pos)
        const binding: BindingFeedback = { kind, ...(c && { componentIndex: index }),
            ...(query && { query, queryIndex: query.index, consumers: query.consumers }) }
        if (c && (kind === "unknown_query" || kind === "control_query" && issue.path.at(-1) === "queryId" ||
            kind === "count_aggregate") && pos !== -1) {
            const current = pos === undefined ? undefined : verified.get(pos)
            const prior = visible?.components.find(item => item.id === c.id)
            const anchors = visible?.queries.filter(q => prior && prior.type !== "placeholder" && q.id === prior.queryId ||
                !current && q.id === c.queryId) ?? []
            const matches = (other: WorkspaceQuery) => anchors.every(q =>
                q.datasourceId === other.datasourceId && q.table === other.table)
            const uniqueSource = verified.size === queries.size && new Set([...verified.values()].map(q => q.datasourceId)).size === 1
            if (!current && (!uniqueSource || input.mode === "replace" && !previous) ||
                anchors.length && ![...verified.values()].some(matches))
                binding.ambiguousSource = true
            else {
                const alternatives: BindingQuery[] = []
                let bytes = 0
                for (const [i, other] of verified) {
                    if (i === pos || editing && i >= index || !matches(other) ||
                        current && (current.datasourceId !== other.datasourceId || current.table !== other.table)) continue
                    const option = describe(i)
                    if (!option || !compatible.get(i)?.(c)) continue
                    bytes += Buffer.byteLength(JSON.stringify(option)) + 1
                    if (alternatives.length && bytes > 4096) {
                        binding.moreAlternatives = true
                        break
                    }
                    alternatives.push(option)
                }
                if (alternatives.length) binding.alternatives = alternatives
            }
        }
        const role = diagnostic.code === "workspace_invalid_chart_binding" && c?.type === "chart" && query &&
            issue.path.length === (editing ? 3 : 2) && chartRole(c, query)
        return { ...issue, ...(role && { path: [...issue.path, ...role] }),
            diagnostic: { ...diagnostic, constraint: { ...diagnostic.constraint, binding } } }
    })
}

// Keep the rejection and its locations available even if the tool has too
// little space left for optional dependencies. Never truncate a field name.
export function fitBindingFeedback(issues: readonly WorkspaceDraftIssue[], bytes?: number) {
    if (bytes === undefined || !issues.some(i => i.diagnostic?.constraint?.binding) ||
        Buffer.byteLength(JSON.stringify(issues)) <= bytes) return issues
    function project(detail: boolean) {
        return issues.map(issue => {
            const diagnostic = issue.diagnostic
            const b = diagnostic?.constraint?.binding
            if (!diagnostic || !b) return issue
            const { alternatives, query, ...info } = b
            const binding: BindingFeedback = { ...info, ...(alternatives && { moreAlternatives: true }),
                ...(query && { query: detail ? query : { ...query, outputs: [], more: true } }) }
            return { ...issue, diagnostic: { ...diagnostic, constraint: { ...diagnostic.constraint, binding } } }
        })
    }
    const primary = project(true)
    return Buffer.byteLength(JSON.stringify(primary)) <= bytes ? primary : project(false)
}
