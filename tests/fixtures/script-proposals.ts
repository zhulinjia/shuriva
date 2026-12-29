import { TransformAccess, type TransformProjection } from "../../server/workspaces/transform-access.js"
import { transformTrialRequestSchema } from "../../shared/schemas/transform-access.js"
import type { TestContext } from "node:test"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import type { TransformCandidate } from "../../shared/schemas/transform-edit.js"
import type { TransformLookup } from "../../shared/schemas/transform-lookup.js"
import assert from "node:assert/strict"

// Observe the real ticket owner on an authenticated read. Issue a local model fixture
// through its public proposal API without replacing any of the trial or write checks.
export function scriptProposals(t: TestContext) {
    const prior = process.env.SHURIVA_BROWSER_TRANSFORMS_AI
    process.env.SHURIVA_BROWSER_TRANSFORMS_AI = "1"
    t.after(() => {
        if (prior === undefined) delete process.env.SHURIVA_BROWSER_TRANSFORMS_AI
        else process.env.SHURIVA_BROWSER_TRANSFORMS_AI = prior
    })
    const committed: string[] = []
    const owner = t.mock.method(TransformTickets.prototype, "lookupTargets")
    const propose = (candidate: TransformCandidate, document: WorkspaceDocument, baseline?: { id: string; revision: number }, dictionary?: TransformLookup) => {
        const last = owner.mock.calls.at(-1)
        assert.ok(last)
        const tickets = last.this as TransformTickets
        const editor = baseline ? { kind: "saved" as const, workspaceId: baseline.id, revision: baseline.revision, document, localRevision: 0 }
            : { kind: "newDraft" as const, document, localRevision: 0 }
        return tickets.issue({ session: last.arguments[0], editor, candidate, dictionary, assertCurrent() {}, onCommitted() { committed.push(candidate.spec.target) },
            repair: async () => assert.fail("no model calls in local proposal tests") }).ref
    }
    const reader = TransformAccess.prototype.reader
    const reads = new Map<string, { document: WorkspaceDocument; baseline?: { id: string; revision: number } }>()
    t.mock.method(TransformAccess.prototype, "reader", function(this: TransformAccess, ...args: Parameters<typeof reader>) {
        const result = reader.apply(this, args)
        if (!result) return
        let document: WorkspaceDocument | undefined
        return {
            capture(value: TransformProjection) {
                document = value.document
                result.capture(value)
            },
            issue(rows: Parameters<typeof result.issue>[0]) {
                const issued = result.issue(rows)
                if (issued && document) reads.set(issued.transformRead, { document, baseline: args[0].baseline })
                return issued
            },
        }
    })
    function withProposal(payload: object) {
        const request = transformTrialRequestSchema.safeParse(payload)
        if (!request.success || request.data.proposalRef || process.env.SHURIVA_BROWSER_TRANSFORMS !== "1") return payload
        const { read, componentId, spec, source } = request.data
        const entry = reads.get(read)
        if (!entry) return payload
        const proposalRef = propose({ componentId, spec, source }, entry.document, entry.baseline)
        return { ...payload, proposalRef }
    }
    return Object.assign(propose, { withProposal, committed })
}
