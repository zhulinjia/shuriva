import type { GenerationScope } from "./generation-sources.js"
import type { Proposal } from "./schemas/workspace-tool-input.js"
import type { BindingEvidence } from "./binding-evidence.js"
import type { ApiActionBinding } from "../../shared/schemas/api-action.js"
import { workspaceProposalSchema } from "../../shared/schemas/workspace.js"
import { mapProposalQueries } from "./proposal-queries.js"

export function bindApiActions(value: unknown, evidence: BindingEvidence) {
    const references = workspaceProposalSchema.shape.apiActions.safeParse(value)
    if (!references.success || !references.data) return
    const bindings: ApiActionBinding[] = []
    for (const reference of references.data) {
        const revision = evidence.observedApiRevision(reference.datasourceId, reference.operationId)
        if (!revision) return
        bindings.push({ ...reference, revision })
    }
    return bindings
}

// A proposal identifies an operation by its source and logical name. Only the current
// authorized catalog can provide a revision. Existing bindings are checked before a turn.
export function bindApiReferences(proposal: Proposal, scope: GenerationScope): Proposal | undefined {
    let privateBinding = false
    function bind(value: unknown) {
        if (!value || typeof value !== "object") return value
        if ("api" in value) {
            privateBinding = true
            return value
        }
        if (!("datasourceId" in value) || !("table" in value) ||
            typeof value.datasourceId !== "string" || typeof value.table !== "string") return value
        const entry = scope.bindings.get(value.datasourceId)?.tables.find(table => table.name === value.table)
        return entry?.api ? { ...value, api: { revision: entry.api.revision } } : value
    }
    const bound = mapProposalQueries(proposal, bind)
    return privateBinding ? undefined : bound
}
