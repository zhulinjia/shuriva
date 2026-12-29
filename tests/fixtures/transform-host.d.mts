import type { TransformCandidate } from "../../shared/schemas/transform-edit.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { WorkspaceQueryRow } from "../../shared/schemas/workspace-results.js"

import type { TransformLookup } from "../../shared/schemas/transform-lookup.js"

export type TrialData = {
    dictionary?: TransformLookup
    translationKeys?: string[]
    candidate: TransformCandidate
    component: WorkspaceDocument["components"][number]
    query: WorkspaceQuery
    fields: string[]
    rows: WorkspaceQueryRow[]
    expected: (string | null)[][]
}
export function tryProposal(data: TrialData): Promise<"projection" | "execution" | "matched" | "mismatch">
