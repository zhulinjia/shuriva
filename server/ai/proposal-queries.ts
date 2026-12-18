import { querySchema } from "../../shared/schemas/workspace-query.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"

export function mapProposalQueries(proposal: Proposal, visit: (value: unknown) => unknown): Proposal {
    const { candidate, mode } = proposal
    if (mode === "operations" && Array.isArray(candidate.operations)) {
        const operations = candidate.operations.map((item: unknown) =>
            item && typeof item === "object" && "type" in item && item.type === "query.add" && "query" in item
                ? { ...item, query: visit(item.query) } : item)
        return { ...proposal, candidate: { ...candidate, operations } }
    }
    if ((mode === "create" || mode === "replace") && Array.isArray(candidate.queries)) {
        return { ...proposal, candidate: { ...candidate, queries: candidate.queries.map(visit) } }
    }
    return proposal
}

// A declared time bucket names a dimension. Only complete the redundant group key
// when the entire output is that bucket and its measures. Never infer a field or grain.
export function completeTimeGrouping(value: unknown) {
    if (!value || typeof value !== "object" || !("timeBucket" in value)) return value
    const query = querySchema.safeParse(value).data
    if (!query?.timeBucket || !query.aggregates || query.api || query.sql || query.distinct || query.lookup) return value
    const { as, field } = query.timeBucket
    if (as === field || query.groupBy && (query.groupBy.length !== 1 || query.groupBy[0] !== field)) return value
    const outputs = new Set([as, ...query.aggregates.map(measure => measure.as)])
    if (outputs.size !== query.aggregates.length + 1 || outputs.size !== query.fields.length ||
        !query.fields.every(name => outputs.delete(name))) return value
    return { ...value, groupBy: [as] }
}
