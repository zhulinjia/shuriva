import { isDeepStrictEqual } from "node:util"
import { record, submittedEntries } from "./binding-feedback.js"
import { diagnosticFields } from "./schemas/diagnostic-fields.js"
import { atLocation } from "./proposal-view.js"
import { attemptKey } from "./turn-progress.js"
import { DRAFT_FEEDBACK_LIMIT, type Feedback } from "./validation-feedback.js"
import type { Call } from "./turn-state.js"

type Path = Feedback["path"]
type Change = { path: Path; change: "added" | "removed" | "changed" }
type Previous = { original: Call; revision: number; validation: Feedback[] }

// The memory only needs regions, including changes beyond the wire sample.
// Never carry a submitted key, value or full change list into the next revision.
function region({ path }: Change) {
    const name = path[1]
    return name === "layout" || name === "components" || name === "queries" || name === "operations" ? name : "other"
}

export type ProposalComparison = { fromRevision: number; areas: ReturnType<typeof region>[] }

// The private progress key and the public list of changed paths must agree on
// what a binding depends on. Never inspect a saved query or an arbitrary subtree.
function dependencies(call: Call, issue: Feedback) {
    const binding = issue.constraint?.binding
    if (!binding || call.tool !== "propose_workspace" || !record(call.args.candidate)) return
    const { kind } = binding
    const [root, group, index, property] = issue.path
    const editing = call.args.mode === "operations"
    if (root !== "candidate" || typeof index !== "number") return
    // An update of a saved component does not own its query or component.
    // Keep the existing control checks when no submitted dependency is known.
    if (editing && (group !== "operations" || property !== "component" && property !== "query")) return
    const { components, queries } = submittedEntries(call.args.candidate, editing)
    const component = binding.componentIndex ?? (group === "components" || property === "component" ? index : undefined)
    const query = binding.queryIndex ?? (group === "queries" || property === "query" ? index : undefined)
    const id = query !== undefined ? queries.get(query)?.id : component !== undefined ? components.get(component)?.queryId : undefined
    const entries: { path: Path; value: unknown }[] = []
    function add(path: Path, node: Record<string, unknown>, ...keys: string[]) {
        for (const key of keys) if (Object.hasOwn(node, key)) entries.push({ path: [...path, key], value: node[key] })
    }
    const idsOnly = kind === "unknown_query" || kind === "duplicate_query" || kind === "unused_query"
    for (const [i, q] of queries) {
        const path = editing ? ["candidate", "operations", i, "query"] : ["candidate", "queries", i]
        const selected = i === query || typeof id === "string" && q.id === id
        if (selected || kind === "unknown_query" || kind === "duplicate_query" || kind === "control_query" && query === undefined)
            add(path, q, "id")
        if (selected && !idsOnly) add(path, q, "datasourceId", "sql", "parameters", "inputs", "fields", "timeAxis")
    }
    const control = kind === "control_field" || kind === "control_query"
    const consumers = new Set(binding.consumers)
    for (const [i, c] of components) {
        const shared = consumers.has(i) || typeof id === "string" && c.queryId === id
        if (i !== component && kind !== "unused_query" && (!shared || control && component !== undefined)) continue
        const path = editing ? ["candidate", "operations", i, "component"] : ["candidate", "components", i]
        add(path, c, "type", "queryId")
        if (idsOnly) continue
        if (control) {
            const entry = issue.path.slice(0, -1)
            const node = atLocation(call.args, entry)
            if (record(node) && (entry.at(-2) === "controls" || entry.at(-2) === "pageFilters")) add(entry, node, "field", "operator")
            continue
        }
        add(path, c, "field", "xField", "yField", "splitBy", "chartType")
        for (const key of ["columns", "fieldLabels", "series", "controls", "pageFilters"]) {
            const fields = c[key]
            if (!Array.isArray(fields)) continue
            for (const [position, node] of fields.entries()) {
                if (record(node)) add([...path, key, position], node, "field", "operator")
            }
        }
        if (Array.isArray(c.sections)) for (const [section, value] of c.sections.entries()) {
            if (!record(value) || !Array.isArray(value.fields)) continue
            for (const [position, field] of value.fields.entries()) {
                if (record(field)) add([...path, "sections", section, "fields", position], field, "field")
            }
        }
    }
    return entries.length ? entries : undefined
}

export function bindingFailureKey(call: Call, issue: Feedback) {
    const entries = dependencies(call, issue)
    if (entries) return attemptKey([issue.constraint?.binding?.kind, entries])
}

// Compare submitted candidates only. Never inspect saved documents or emit
// values, even when a SQL parameter, private key or label resembles a field.
function changes(before: unknown, after: unknown, path: Path, out: Change[]) {
    if (Object.is(before, after)) return
    if (before === undefined || after === undefined) {
        out.push({ path, change: before === undefined ? "added" : "removed" })
        return
    }
    const array = Array.isArray(before)
    if (before && after && typeof before === "object" && typeof after === "object" &&
        array === Array.isArray(after) && path.length < 16) {
        let other = false
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
            const left = Object.hasOwn(before, key) ? Reflect.get(before, key) : undefined
            const right = Object.hasOwn(after, key) ? Reflect.get(after, key) : undefined
            const part = array ? Number(key) : key
            if (!array && (!diagnosticFields.names.has(key) || atLocation(left === undefined ? after : before, [key]) === undefined)) {
                if (!other && !isDeepStrictEqual(left, right)) other = true
                continue
            }
            changes(left, right, [...path, part], out)
        }
        if (other) out.push({ path, change: "changed" })
    } else if (!isDeepStrictEqual(before, after)) out.push({ path, change: "changed" })
}

function diagnostics(issues: Feedback[]) {
    return issues.map(({ stage, code, path, reason, constraint }) => ({ stage, code, path, reason, constraint }))
}

function relatedLocations(previous: Previous, next: Call, issues: Feedback[]) {
    const paths = new Set<string>()
    const parents = new Set<string>()
    function include(call: Call, issue: Feedback) {
        for (const { path } of dependencies(call, issue) ?? []) {
            // A removed series or newly added query appears at its parent.
            paths.add(JSON.stringify(path))
            for (let i = 3; i < path.length; i++) parents.add(JSON.stringify(path.slice(0, i)))
            if (path.at(-1) === "inputs" || path.at(-1) === "parameters") paths.add(JSON.stringify(path.slice(0, -1)))
        }
    }
    for (const issue of issues) {
        const kind = issue.constraint?.binding?.kind
        if (!kind) continue
        include(next, issue)
        const prior = previous.validation.find(item => item.constraint?.binding?.kind === kind && isDeepStrictEqual(item.path, issue.path))
        if (prior) include(previous.original, prior)
    }
    return ({ path, change }: Change) => {
        if (!paths.size) return false
        const key = JSON.stringify(path)
        return paths.has(key) || change !== "changed" && parents.has(key)
    }
}

export function compareProposals(previous: Previous | undefined, next: Call, issues: Feedback[]) {
    if (!previous || next.tool !== "propose_workspace" || previous.original.tool !== next.tool ||
        previous.original.args.mode !== next.args.mode || previous.original.args.independent !== next.args.independent ||
        !isDeepStrictEqual(previous.original.stage, next.stage)) return
    const entries: Change[] = []
    changes(previous.original.args.candidate, next.args.candidate, ["candidate"], entries)
    const current = diagnostics(issues)
    const sameDiagnostics = isDeepStrictEqual(diagnostics(previous.validation), current)
    // A current failure can concern an unchanged slot after edits elsewhere.
    // Equality of diagnoses alone does not mean that no correction was tried.
    const touches = (entry: Change) => current.some(issue => {
        const length = Math.min(entry.path.length, issue.path.length)
        return length > 1 && entry.path.slice(0, length).every((key, index) => key === issue.path[index])
    })
    const linked = relatedLocations(previous, next, issues)
    const direct: Change[] = [], related: Change[] = [], other: Change[] = []
    for (const entry of entries) {
        if (touches(entry)) direct.push(entry)
        else if (linked(entry)) related.push(entry)
        else other.push(entry)
    }
    const sample = [...direct, ...related, ...other]
    const comparison: ProposalComparison = { fromRevision: previous.revision, areas: [...new Set(entries.map(region))] }
    return { entries, comparison, summary: {
        fromRevision: previous.revision, sameDiagnostics, total: entries.length, overlapping: direct.length,
        ...(related.length && { related: related.length }),
        changes: sample.slice(0, DRAFT_FEEDBACK_LIMIT), ...(entries.length > DRAFT_FEEDBACK_LIMIT && { more: true }),
    } }
}
