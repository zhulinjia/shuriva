import { metricChoicesSchema, type MetricChoice } from "./schemas/field-correction.js"
import { workspaceProposalSchema, type WorkspaceQuery } from "../../shared/schemas/workspace.js"
import { supportsValueFormat } from "../../shared/schemas/workspace-blocks/value-format.js"
import { workspaceOperationsSchema } from "../workspaces/editing/schemas/operations.js"
import type { BindingEvidence } from "./binding-evidence.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { proposalSchema } from "./schemas/workspace-tool-input.js"

// Work on the parsed copy of new cards and queries only. An existing document,
// action, source, predicate or aggregate must never become a correction slot.
function additions(args: Record<string, unknown>) {
    const proposal = proposalSchema.safeParse(args).data
    if (proposal?.mode === "create") {
        const candidate = workspaceProposalSchema.safeParse(proposal.candidate).data
        if (!candidate || candidate.actions?.length || candidate.apiActions?.length) return
        return { candidate, queries: candidate.queries, cards: candidate.components.filter(c => c.type === "metric") }
    }
    if (proposal?.mode === "operations") {
        const candidate = workspaceOperationsSchema.safeParse(proposal.candidate).data
        if (!candidate || candidate.operations.some(op => op.type !== "query.add" && op.type !== "component.add" && op.type !== "layout.update")) return
        const queries = candidate.operations.flatMap(op => op.type === "query.add" ? [op.query] : [])
        const cards = candidate.operations.flatMap(op => op.type === "component.add" && op.component.type === "metric" ? [op.component] : [])
        return { candidate, queries, cards }
    }
}

type Aggregate = NonNullable<WorkspaceQuery["aggregates"]>[number]

export function metricCorrection(args: Record<string, unknown>, issues: readonly WorkspaceDraftIssue[], evidence: BindingEvidence) {
    if (!issues.length || !issues.every(({ rule, code, path }) => code === "invalid_document" && rule === "custom" &&
        path.length === 3 && path[0] === "components" && (path[2] === "field" || path[2] === "valueFormat"))) return
    const batch = additions(args)
    if (!batch || new Set(batch.queries.map(q => q.id)).size !== batch.queries.length) return
    const slots: MetricChoice[] = []
    const apply: ((fixes: Record<string, unknown>) => void)[] = []
    for (const [index, card] of batch.cards.entries()) {
        const query = batch.queries.find(q => q.id === card.queryId)
        if (!query || query.lookup || !query.aggregates) continue
        const invalid = !query.fields.includes(card.field)
        // A submitted function name can identify a possible output only on
        // a single ungrouped measure. The model must still choose the repair.
        const single = query.fields.length === 1 && query.aggregates.length === 1 &&
            !query.groupBy?.length && !query.timeBucket && !query.sql && !query.api && !query.metricId
        const matches = query.aggregates.filter(m => query.fields.includes(m.as) &&
            (invalid ? (m.fn !== "countRows" && m.field === card.field) || (single && m.fn === card.field) : m.as === card.field))
        const observed = evidence.observedColumns(query.datasourceId, query.table)
        if (!matches.length || !observed?.size || matches.some(m => m.fn !== "countRows" && !observed.has(m.field))) continue
        const format = card.valueFormat
        const compatible = (m: Aggregate) => !format || supportsValueFormat(query, m.as, format)
        // Only public function names and card positions may leave the server.
        // One possible output is still a choice, never an implicit substitution.
        if (invalid) {
            const functions = matches.map(m => m.fn)
            if (new Set(functions).size !== functions.length) return
            const key = "fix" + (slots.length + 1)
            slots.push({ key, position: index + 1, kind: "output", functions })
            apply.push(fixes => { card.field = matches.find(m => m.fn === fixes[key])!.as })
        }
        if (!matches.every(compatible)) {
            if (!matches.every(m => m.fn === "count" || m.fn === "countDistinct" || m.fn === "countRows")) return
            const key = "fix" + (slots.length + 1)
            slots.push({ key, position: index + 1, kind: "format" })
            apply.push(fixes => { card.valueFormat = { format: fixes[key] === "number" ? "number" : "plain" } })
        }
    }
    if (!slots.length) return
    return {
        schema: metricChoicesSchema(slots),
        complete(fixes: Record<string, unknown>) {
            for (const fill of apply) fill(fixes)
            return { ...args, candidate: batch.candidate }
        },
    }
}
