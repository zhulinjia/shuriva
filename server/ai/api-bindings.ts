import type { BindingEvidence } from "./binding-evidence.js"
import type { ApiActionBinding } from "../../shared/schemas/api-action.js"
import { workspaceProposalSchema } from "../../shared/schemas/workspace.js"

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
