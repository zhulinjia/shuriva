import { isDeepStrictEqual } from "node:util"
import { record, submittedEntries, type BindingQuery } from "./binding-feedback.js"
import { atLocation } from "./proposal-view.js"
import { supportsProposalEdit } from "./schemas/proposal-correction.js"
import { rejectedInput, type Feedback } from "./validation-feedback.js"
import type { Call } from "./turn-state.js"

// Derived from edits the model selected on a single rejected proposal.
export type BindingChange = {
    componentId: string
    kind: "metric" | "field" | "query"
    before: string
    after: string
    role?: "x" | "y" | "series" | "splitBy"
    ambiguousRole?: true
}

type Path = Feedback["path"]
type Component = Record<string, unknown>
type Option = {
    path: Path
    change: "metric" | "field" | "query" | "drop_unused"
    queryIndex: number
    field?: string
    removeQueryIndex?: number
}

function compatible(c: Component, q: BindingQuery) {
    const output = (key: unknown) => q.outputs.some(o => o.field === key)
    if (c.type === "count") return q.shape === "rows"
    if (c.type === "metric") return output(c.field)
    if (c.type === "chart") {
        const numeric = (key: unknown) => q.outputs.some(o => o.field === key && (o.type === "integer" || o.type === "number"))
        return (c.chartType === "scatter" ? numeric(c.xField) : output(c.xField)) && numeric(c.yField) &&
            (!c.splitBy || q.outputs.some(o => o.field === c.splitBy && o.dimension)) &&
            (!Array.isArray(c.series) || c.series.every(s => numeric(s?.field)))
    }
    return c.type === "table" && (!Array.isArray(c.columns) || c.columns.every(col => output(col?.field)))
}

function fieldChoices(c: Component, tail: Path, q: BindingQuery) {
    const last = tail.at(-1)
    const taken = new Set<unknown>()
    let numeric = false
    if (c.type === "chart") {
        const series = Array.isArray(c.series) ? c.series.map(s => s?.field) : []
        if (tail.length === 1 && (last === "xField" || last === "yField")) {
            taken.add(last === "xField" ? c.yField : c.xField)
            numeric = last === "yField" || c.chartType === "scatter"
        } else if (tail.length === 3 && tail[0] === "series" && typeof tail[1] === "number" && last === "field") {
            taken.add(c.xField).add(c.yField)
            numeric = true
        } else return []
        for (const field of series) taken.add(field)
        taken.add(c.splitBy)
    } else if (c.type === "table" && tail.length === 3 && tail[0] === "columns" && typeof tail[1] === "number" &&
        last === "field" && Array.isArray(c.columns)) {
        for (const col of c.columns) taken.add(col?.field)
    } else if (c.type === "detail" && tail.length === 5 && tail[0] === "sections" && typeof tail[1] === "number" &&
        tail[2] === "fields" && typeof tail[3] === "number" && last === "field" && Array.isArray(c.sections)) {
        for (const section of c.sections) {
            if (Array.isArray(section?.fields)) for (const entry of section.fields) taken.add(entry?.field)
        }
    } else if (c.type !== "metric" || tail.length !== 1 || last !== "field") return []
    taken.add(atLocation(c, tail))
    return q.outputs.filter(o => !taken.has(o.field) && (!numeric || o.type === "number" || o.type === "integer"))
}

function componentOptions(c: Component, base: Path, issue: Feedback, create: boolean): Option[] {
    const b = issue.constraint!.binding!
    const q = b.query
    const tail = issue.path.slice(base.length)
    const path = issue.path
    if (!isDeepStrictEqual(path.slice(0, base.length), base) || typeof c.queryId !== "string" ||
        c.subview || c.rowFrom || c.rowsFrom || c.form || c.transforms || c.recordEdit) return []
    const options: Option[] = []
    if (tail.length === 1 && tail[0] === "queryId") {
        // COUNT(*) is the only measure with the row-count semantics of this
        // card. A sum, a nullable column count or a clipped scope may differ.
        if (b.kind === "count_aggregate" && c.type === "count" && q?.shape === "aggregate" &&
            !q.indirectSource && !q.filtered && !q.limited && !q.distinct &&
            !Object.hasOwn(c, "filters") && !Object.hasOwn(c, "display")) {
            for (const output of q.outputs) if (output.aggregate === "countRows") {
                options.push({ path: [...base, "type"], change: "metric", queryIndex: q.index, field: output.field })
            }
        }
        if (b.kind === "unknown_query" || b.kind === "control_query" || b.kind === "count_aggregate") {
            for (const other of b.alternatives ?? []) {
                if (!compatible(c, other)) continue
                const orphan = q && q.consumers.length === 1
                if (orphan && !create) continue
                options.push({ path, change: "query", queryIndex: other.index,
                    ...(orphan && { removeQueryIndex: q.index }) })
            }
        }
    } else if (q && (b.kind === "output_field" || b.kind === "chart_fields")) {
        if (!tail.length || typeof atLocation(c, tail) !== "string") return []
        for (const output of fieldChoices(c, tail, q)) {
            options.push({ path, change: "field", field: output.field, queryIndex: q.index })
        }
    }
    return options
}

// Only this revision's verified, submitted queries can be chosen. In
// particular a saved query, a raw ID, and a guessed output are not candidates.
export function bindingOptions(call: Call, issues: Feedback[]) {
    const { candidate, mode } = call.args
    if (call.tool !== "propose_workspace" || !record(candidate) || call.stage?.index ||
        (mode !== "create" && mode !== "replace" && mode !== "operations")) return []
    if (!issues.some(i => i.constraint?.binding)) return []
    const editing = mode === "operations"
    const { queries, components } = submittedEntries(candidate, editing)
    const ids = new Set<string>()
    for (const q of queries.values()) {
        if (typeof q.id !== "string" || ids.has(q.id)) return []
        ids.add(q.id)
    }
    const unresolved = [...components.values()].some(c => c.type !== "placeholder" &&
        (typeof c.queryId !== "string" || !ids.has(c.queryId)))
    const options: Option[] = []
    for (const issue of issues) {
        const b = issue.constraint?.binding
        if (!b || !supportsProposalEdit(issue.path) || b.ambiguousSource) continue
        const i = b.componentIndex
        if (b.kind === "unused_query" && mode === "create" && !call.stage && !unresolved && b.query && !b.query.consumers.length &&
            isDeepStrictEqual(issue.path, ["candidate", "queries", b.query.index])) {
            options.push({ path: issue.path, change: "drop_unused", queryIndex: b.query.index })
        }
        if (i === undefined) continue
        const c = components.get(i)
        if (!c || typeof c.id !== "string" || [...components.values()].filter(item => item.id === c.id).length !== 1) continue
        if (b.query && queries.get(b.query.index)?.id !== c.queryId) continue
        if (!b.query && ids.has(String(c.queryId))) continue
        const base: Path = editing ? ["candidate", "operations", i, "component"] : ["candidate", "components", i]
        for (const option of componentOptions(c, base, issue, mode === "create" && !call.stage)) {
            const query = queries.get(option.queryIndex)
            if (!query || typeof query.sql !== "string" || typeof query.datasourceId !== "string") continue
            if (editing && option.queryIndex >= i) continue
            if (option.change === "query" && (query.id === c.queryId || b.query &&
                queries.get(b.query.index)?.datasourceId !== query.datasourceId)) continue
            if (!options.some(existing => isDeepStrictEqual(existing, option))) options.push(option)
        }
    }
    return options
}

function invalid(): never {
    throw rejectedInput([{ path: ["edits"], code: "edit_path", reason: "仅可选择本次 bindingOptions 的有效序号。一个位置限选一项，不能移除仍被引用的查询。" }])
}

export function applyBindingOptions(copy: Call, options: Option[], selected: number[], changes: BindingChange[]) {
    const { candidate, mode } = copy.args
    if (!record(candidate)) invalid()
    const editing = mode === "operations"
    const { queries, components } = submittedEntries(candidate, editing)
    const used = new Set<string>()
    const remove = new Set<number>()
    for (const index of selected) {
        const option = options[index]
        if (!option) invalid()
        // Changing a count into a metric and rebinding the count to rows
        // are mutually exclusive even though their concrete paths differ.
        const slot = JSON.stringify(option.change === "metric" ? [...option.path.slice(0, -1), "queryId"] : option.path)
        if (used.has(slot)) invalid()
        used.add(slot)
        const { path, queryIndex, change, field, removeQueryIndex } = option
        const query = queries.get(queryIndex)
        if (!query || typeof query.id !== "string") invalid()
        if (change === "drop_unused") {
            remove.add(queryIndex)
            continue
        }
        const c = components.get(Number(path[2]))
        if (!c || typeof c.id !== "string") invalid()
        if (change === "query" && typeof c.queryId === "string") {
            changes.push({ componentId: c.id, kind: "query", before: c.queryId, after: query.id })
            c.queryId = query.id
            if (removeQueryIndex !== undefined) remove.add(removeQueryIndex)
        } else if (change === "metric" && c.type === "count" && field) {
            changes.push({ componentId: c.id, kind: "metric", before: "count", after: field })
            c.type = "metric"
            c.field = field
        } else if (change === "field" && field) {
            const key = path.at(-1)
            const owner = atLocation(copy.args, path.slice(0, -1))
            if (typeof key !== "string" || !record(owner) || typeof owner[key] !== "string") invalid()
            const role = key === "xField" ? "x" : key === "yField" ? "y" : path.includes("series") ? "series" : undefined
            const before = owner[key]
            owner[key] = field
            const ambiguousRole = role && (c.xField === before || c.yField === before || c.splitBy === before ||
                Array.isArray(c.series) && c.series.some(series => series?.field === before))
            changes.push({ componentId: c.id, kind: "field", before, after: field, ...(role && { role }),
                ...(ambiguousRole && { ambiguousRole: true }) })
        } else invalid()
    }
    for (const index of [...remove].sort((a, b) => b - a)) {
        const query = queries.get(index)
        if (mode !== "create" || !Array.isArray(candidate.queries) || !query ||
            [...components.values()].some(c => c.queryId === query.id)) invalid()
        candidate.queries.splice(index, 1)
    }
}
