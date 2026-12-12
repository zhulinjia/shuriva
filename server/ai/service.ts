import type { AiModelSelection } from "../../shared/schemas/ai-settings.js"
import type { GenerationInput } from "../../shared/schemas/generation.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { ServiceError } from "../errors.js"
import { getWorkspaceComponentBinding, validateWorkspaceComponentBinding, validateWorkspaceBindings } from "../workspaces/runtime-validation.js"
import { checkDraft, draftDiagnostics, type WorkspaceDraftDiagnostic } from "./draft-validation.js"
import { aiFailure, cancellationFailure, waitForGeneration } from "./failure.js"
import { prepareSources, type GenerationSources } from "./generation-sources.js"
import type { WorkspaceToolEvent } from "./tools/types.js"
import { applyCountEdit, prepareCountEdit } from "./workspace-count-edit.js"
import { redactFilters } from "./workspace-filter-values.js"
import { WORKSPACE_GENERATION_TIMEOUT_MS, type WorkspaceModel } from "./workspace-model.js"
import { WorkspaceTools } from "./workspace-tools.js"

type GenerationOptions = {
    onModel?: (model: string) => void
    signal?: AbortSignal
    onToolEvent?: (event: WorkspaceToolEvent) => void
    onDraftRejected?: (diagnostics: readonly WorkspaceDraftDiagnostic[]) => void
}

type ModelSelector = (selection?: AiModelSelection) => WorkspaceModel

export class WorkspaceGenerator {
    readonly #sources: GenerationSources
    readonly #selectModel: ModelSelector

    constructor(sources: GenerationSources, selectModel: ModelSelector) {
        this.#sources = sources
        this.#selectModel = selectModel
    }

    async generate(input: GenerationInput, options: GenerationOptions = {}): Promise<WorkspaceDocument> {
        const deadline = AbortSignal.timeout(WORKSPACE_GENERATION_TIMEOUT_MS)
        const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline
        const redacted = redactFilters(input.current)
        const previousQueries = input.current && new Map(input.current.queries.map((query) => [query.id, query]))
        const edit = input.targetComponentId !== undefined ? prepareCountEdit(redacted.current, input.targetComponentId) : undefined
        const model = this.#selectModel(input.aiModel)
        if (model.modelId) options.onModel?.(model.modelId)
        const selectedIds = new Set(input.datasourceIds)
        const requiredQueries = edit ? [edit.query] : input.current?.queries
        if (requiredQueries?.some((query) => !selectedIds.has(query.datasourceId))) {
            throw new ServiceError("invalid_input", "请选择当前工作台使用的全部数据源后重试。")
        }

        try {
            const scope = await prepareSources(this.#sources, edit ? new Set([edit.query.datasourceId]) : selectedIds, signal)
            if (input.current) {
                try {
                    if (edit) validateWorkspaceComponentBinding(getWorkspaceComponentBinding(input.current, edit.component.id), scope.bindings)
                    else validateWorkspaceBindings(input.current, scope.bindings, previousQueries)
                } catch {
                    throw new ServiceError("invalid_input", "当前工作台使用了未提供给 AI 的表或字段，或包含无效的数据绑定。")
                }
            }

            const validate = (output: unknown) => {
                const draft = edit ? applyCountEdit(edit, output) : { document: output }
                if ("issues" in draft) return draft
                return checkDraft(draft.document, redacted, scope.bindings, input.instruction, edit?.component.id, previousQueries)
            }
            const toolRuntime = model.supportsTools
                ? new WorkspaceTools({
                      countEdit: Boolean(edit),
                      sources: scope.toolSources(),
                      getDataset: (id, name) => scope.getDataset(id, name),
                      validate: (draft) => {
                          const check = validate(draft)
                          return "issues" in check ? check.issues : []
                      },
                      signal,
                      onEvent: options.onToolEvent,
                  })
                : undefined
            const context = edit ? {
                instruction: input.instruction,
                targetComponentId: edit.component.id,
                component: edit.component,
                query: edit.query,
                sources: [scope.targetSource(edit.query.datasourceId, edit.query.table, edit.query.lookup)],
            } : {
                instruction: input.instruction,
                sources: scope.promptSources(model.supportsTools),
                current: redacted.current,
            }
            if (Buffer.byteLength(JSON.stringify(context)) > 128 * 1024) {
                throw aiFailure("ai_context_too_large")
            }
            const response = await waitForGeneration(
                () => {
                    scope.assertScopeCurrent()
                    return model.request(context, {
                        signal,
                        countEdit: Boolean(edit),
                        toolRuntime,
                        beforeSend: () => scope.assertScopeCurrent(),
                    })
                },
                signal,
            )
            scope.assertScopeCurrent()
            const checked = validate(response)
            signal.throwIfAborted()
            if ("issues" in checked) {
                const diagnostics = draftDiagnostics(checked.issues)
                try {
                    options.onDraftRejected?.(diagnostics)
                } catch {
                    // Diagnostics must not change the API failure.
                }
                throw aiFailure(checked.issues.some((issue) => issue.code === "unconfirmed_filter_value")
                    ? "ai_unconfirmed_filter_value" : "ai_invalid_workspace")
            }
            return checked.document
        } catch (error) {
            if (error instanceof ServiceError) throw error
            if (signal.aborted) throw cancellationFailure(signal)
            throw aiFailure("ai_invalid_workspace")
        }
    }
}
