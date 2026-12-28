import { createHash } from "node:crypto"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { ServiceError } from "../errors.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import { isApiEngine } from "../../shared/schemas/datasource.js"
import { prepareEditor, validateEditor } from "./candidate-editor.js"
import type { AssistantEvidence } from "./evidence.js"
import { aiFailure } from "./failure.js"
import { prepareSources, type GenerationSources } from "./generation-sources.js"

export type PreparedScope = Awaited<ReturnType<typeof prepareScope>>

export async function prepareScope(input: AssistantTurn, session: string, signal: AbortSignal, sources: GenerationSources,
        evidence: AssistantEvidence, catalog?: ReadActionCatalog) {
    const ids = new Set(input.consultation ? [] : input.datasourceIds)
    const { objectRef, pageRef, choices, choicesRef } = input.continuation ?? {}
    const selection = objectRef ? evidence.resolve(session, objectRef, ids)
        : pageRef ? evidence.resolve(session, pageRef, ids, "page") : undefined
    // A table picked in the structure browser narrows access. Authorize it against
    // the current AI projection in prepareSources before constructing any model context.
    const selectedTable = selection?.target ?? input.tableTarget
    // Saved mutation templates are inert admin settings, never assistant input or editable by a model.
    const current = input.editor?.document
    const templates = current?.sqlActions
    const scopedEditor = input.editor && current && templates ?
        { ...input.editor, document: { ...current, sqlActions: undefined } } : input.editor
    // A partially authorized document cannot be a source of evidence, context or
    // edits. Restrict this turn to explicitly independent, authorized reads.
    const outside = !scopedEditor?.targetComponentId && current && workspaceSourceIds(current).some(id => !ids.has(id))
    let editor = prepareEditor(outside ? undefined : scopedEditor, selectedTable)
    const query = editor.projection?.query
    if (query && selectedTable && (query.datasourceId !== selectedTable.sourceId || query.table !== selectedTable.tableName)) {
        throw aiFailure("ai_source_scope_changed")
    }
    const target = selectedTable ?? (query && { sourceId: query.datasourceId, tableName: query.table, componentQuery: query })
    const scope = await prepareSources(sources, ids, signal, target, catalog)
    if (selection) evidence.assertCurrent(scope, selection)
    if (!input.consultation && !scope.scopeSummary().length && (outside || !current?.apiActions?.length)) {
        throw new ServiceError("forbidden", "所选范围内没有 AI 可用的表、字段或接口。请核对读取权限和接口授权。", "ai_sources_restricted")
    }
    const optionsForModel = choices && choicesRef
        ? evidence.resolveChoices(session, choicesRef, choices, ids, scope, input.editor?.targetComponentId,
            input.conversationId, input.editor?.kind === "saved" ? input.editor.workspaceId : undefined) : undefined
    let standaloneOnly = !!outside
    let rebind: string[] = []
    try {
        rebind = validateEditor(editor, scope)
    } catch (error) {
        if (!(error instanceof ServiceError) || error.reason !== "ai_binding_unavailable" || editor.projection ||
            ![...scope.bindings.values()].some(source => source.tables.length && !isApiEngine(source.engine))) throw error
        standaloneOnly = true
        editor = prepareEditor(undefined)
    }
    if (standaloneOnly && optionsForModel?.filter) throw aiFailure("ai_source_scope_changed")
    const displayAnchor = () => createHash("sha256").update(JSON.stringify({
        editor: input.editor, model: input.aiModel, selectedTable, scope: scope.fingerprint(), ids: [...ids].sort(),
    })).digest("hex")
    // Only a choice issued by our filter validator can confirm that exact change.
    // A model-authored option, an old goal or ordinary free text conveys no authority.
    const filterAnchor = () => createHash("sha256").update(JSON.stringify([displayAnchor(), input.conversationId])).digest("base64url")
    const pending = optionsForModel?.filter
    if (pending && pending.anchor !== filterAnchor()) throw aiFailure("ai_source_scope_changed")
    const filterApproval = pending && input.continuation?.optionIndex === 0 && choices?.[0]
        ? [...(pending.previous ?? []), pending.digest] : undefined
    const declinedFilter = !!pending && input.continuation?.optionIndex === 1
    const history = standaloneOnly ? undefined : input.continuation
    return { editor, scope, selectedTable, selection, standaloneOnly, optionsForModel: standaloneOnly ? undefined : optionsForModel, rebind, displayAnchor, history, templates, filterAnchor, filterApproval, declinedFilter }
}
