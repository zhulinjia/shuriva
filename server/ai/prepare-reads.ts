import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { componentPreflights } from "../workspaces/component-plan.js"
import { changedBindingQueries } from "../workspaces/bindings.js"
import type { CandidateBlock } from "./candidate-validation.js"
import type { GenerationScope } from "./generation-sources.js"
import { sqlIssue } from "./proposal-queries.js"
import type { WorkspaceDraftIssue } from "./tools/types.js"
import { aiFailure } from "./failure.js"

export async function prepareCandidateReads(scope: GenerationScope, draft: CandidateBlock,
    original: WorkspaceDocument | undefined, signal: AbortSignal, paths?: ReadonlyMap<string, (string | number)[]>):
    Promise<{ issue: WorkspaceDraftIssue; issues: WorkspaceDraftIssue[] } | undefined> {
    const issues: WorkspaceDraftIssue[] = []
    const changed = changedBindingQueries(draft.document, draft.mode === "edit" ? original : undefined)
    for (const [i, query] of draft.document.queries.entries()) {
        if (!query.sql || !changed.has(query.id)) continue
        if (!scope.bindings.has(query.datasourceId)) throw aiFailure("ai_source_scope_changed")
        const path = paths?.get(query.id) ?? ["queries", i, "sql"]
        try {
            for (const plan of componentPreflights(draft.document, query)) {
                await scope.prepareRead(plan.query, signal, plan.options, plan.resultMode)
            }
        } catch (error) {
            signal.throwIfAborted()
            issues.push(sqlIssue(error, path, "prepare"))
            if (issues.length === 8) break
        }
    }
    if (issues.length) return { issue: issues[0]!, issues }
}
