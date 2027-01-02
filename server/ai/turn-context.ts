import { countEditSchema } from "./schemas/model-output.js"
import { operationKeys } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { layoutContext } from "./layout-context.js"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { resolveBindingTable } from "../workspaces/runtime-validation.js"
import { displayScope } from "./display-scope.js"
import { planningContext } from "./planning-context.js"
import { fitSubviewContext } from "./subview-plan.js"
import { rootBindings } from "./binding-evidence.js"
import { queryDefinitions } from "./candidate-editor.js"
import { describeDataset } from "./tools/describe-dataset.js"
import { targetCapabilities } from "./targeted-edit.js"
import type { openDialogue } from "./dialogue.js"
import type { PreparedScope } from "./turn-scope.js"
import type { Turn } from "./turn-state.js"

type History = ReturnType<typeof openDialogue>["context"]

// Projected history is immutable for this turn. Shrink all entries in the same
// way so a partial prefix can never look like a complete list of requirements.
export function modelHistory(context: History, planBytes: number): History & { taskProgressPage?: { total: number; cursor: number } } {
    const progress = context.taskProgress
    const fits = (value: object) => Buffer.byteLength(JSON.stringify(value)) <= planBytes / 4
    if (!progress || fits(progress)) return context
    const taskProgressPage = { total: progress.items.length, cursor: 0 }
    const taskProgress: typeof progress = { ...progress, items: progress.items.map(({ id, requirement, status, redacted }) =>
        ({ id, requirement, status, redacted })) }
    if (!fits({ taskProgress, taskProgressPage }))
        taskProgress.items = progress.items.map(({ id, status, redacted }) => ({ id, status, redacted }))
    if (!fits({ taskProgress, taskProgressPage }))
        taskProgress.items = progress.items.map(({ status, redacted }) => ({ status, redacted }))
    if (!fits({ taskProgress, taskProgressPage })) taskProgress.items = []
    return { ...context, taskProgress, taskProgressPage }
}

// Only the first decision needs this hint. Never truncate a directory to a
// misleading subset or register a table/field as read on the model's behalf.
export function initialDirectory(turn: Turn, prompt: object) {
    if (turn.delivery || turn.context.surface !== "create" || turn.scope.target || turn.planning ||
        !Object.hasOwn(turn.tools.tools, "describe_dataset")) return
    const sources = turn.scope.toolSources()
    const limit = Math.min(turn.budget.planBytes / 16, turn.budget.planBytes - Buffer.byteLength(JSON.stringify(prompt)))
    // Reject a directory that cannot fit even with empty names before
    // constructing either variant. Never expose a biased partial catalog.
    const minimum = Buffer.byteLength(JSON.stringify({ tableName: "" }))
    if (sources.reduce((bytes, source) => bytes + source.tables.length * minimum, 0) > limit) return
    for (const notes of [true, false]) {
        const directory = sources.map(({ id, tables }) => ({
            sourceId: id,
            tables: tables.map(({ name, description }) => ({
                tableName: name, ...(notes && description && { description: description.slice(0, 80) }),
            })),
        }))
        if (Buffer.byteLength(JSON.stringify({ directory })) <= limit) return directory
    }
}

export function modelContext(input: AssistantTurn, prepared: PreparedScope, continuingEdit: boolean,
    today: string, dialogue: ReturnType<typeof openDialogue>, planBytes: number, onDescribe?: (success: boolean) => void) {
    const { editor, selection, selectedTable, scope, rebind, optionsForModel } = prepared
    const { protectedDraft } = editor
    const canInsert = !!editor.remainder
    const display = displayScope(input.editor?.document ?? editor.original)
    const targets = scope.toolSources()
    const [year, month, day] = today.split("-").map(Number)
    const visible = protectedDraft.current
    const historyContext = dialogue.context
    // Never splice SQL. When definitions would crowd out the rest of the turn,
    // keep the directory and let describe_workspace(queryId) retrieve each one.
    const definitions = visible && queryDefinitions(visible)
    const queries = definitions?.length && Buffer.byteLength(JSON.stringify(definitions)) > planBytes / 8
        ? definitions.map(({ id, datasourceId }) => ({ id, datasourceId, sql: undefined })) : definitions
    const layout = layoutContext(input, visible ?? undefined, planBytes / 8,
        !!(editor.remainder || editor.projection || prepared.standaloneOnly))
    const context = {
        ...layout,
        queries: queries?.length ? queries : undefined,
        calendar: { year, month, day },
        instruction: input.instruction, ...(input.consultation && { consultation: true }), surface: input.surface, attention: dialogue.attention,
        question: display.project(optionsForModel?.question) ?? dialogue.question,
        ...historyContext,
        ...(prepared.standaloneOnly && { standaloneOnly: true }),
        ...(continuingEdit && { continuingEdit: true }),
        optionIndex: optionsForModel ? input.continuation?.optionIndex : undefined,
        choices: optionsForModel?.options.length && optionsForModel.options.every((opt) => display.project(opt.label))
            ? optionsForModel.options : undefined,
        sources: scope.scopeSummary(), ...(input.datasourceIds.length === 1 && targets.length === 1 && targets[0]?.tables.length === 1 && { uniqueDataset: true }),
        warnings: scope.modelWarnings, current: !!protectedDraft.current || canInsert,
        restrictedEdit: !!editor.remainder,
        ...(canInsert && { insertion: { placements: ["start", "end"], newQueriesOnly: true } }),
        ...(rebind.length && { rebind }),
        targetComponentId: input.editor?.targetComponentId, componentScope: editor.projection?.context,
        selection: selectedTable, page: selection?.page,
    }
    // Give the planner the meaning of fields already projected in a single
    // visible table. This does not register execution evidence or expose rows.
    const boundColumns = () => {
        if (!visible || editor.projection || selection || editor.remainder) return
        const { queries } = rootBindings(visible)
        const first = queries[0]
        if (!first || queries.some(q => q.api?.revision !== first.api?.revision ||
            q.datasourceId !== first.datasourceId || q.table !== first.table)) return
        const selected = new Set(queries.flatMap(q => q.fields))
        if (first.api) {
            const source = scope.bindings.get(first.datasourceId)
            if (!source) return
            // An output alias can shadow another physical field. Skip ambiguous labels.
            try {
                for (const query of queries) {
                    const { origins } = resolveBindingTable(query, source).dataset
                    for (const field of query.fields) {
                        const origin = origins.get(field)
                        if (origin?.table !== query.table || origin.field !== field) selected.delete(field)
                    }
                }
            } catch { return }
            if (!selected.size) return
        }
        const page = describeDataset.execute({ sourceId: first.datasourceId, tableName: first.table }, {
            getDataset(id, name) {
                const dataset = scope.getDataset(id, name)
                if (dataset?.api?.revision !== first.api?.revision) return
                return dataset && { ...dataset, columns: dataset.columns.filter(c => selected.has(c.name)) }
            },
        })
        onDescribe?.(page.ok)
        if (!page.ok || !page.data.complete) return
        const columns = page.data.columns.filter(c => c.description).map(({ name, type, description }) => ({ name, type, description }))
        if (columns.length && Buffer.byteLength(JSON.stringify(columns)) <= planBytes / 8) return columns
    }
    const planning = visible && !editor.remainder ? {
        ...layout,
        ...planningContext(visible, selectedTable || editor.projection ? undefined : input.editor, input.editor?.document, dialogue.verifiedEdit),
        boundColumns: boundColumns(), queries: context.queries,
        componentScope: editor.projection?.context,
        calendar: context.calendar, instruction: context.instruction, sources: context.sources, attention: context.attention,
        question: context.question,
        ...historyContext,
    } : undefined
    const focus = planning?.focus
    if (planning && editor.projection) planning.capabilities = targetCapabilities(editor.projection, planning.capabilities)
    if (planning) {
        for (const [id, entries] of Object.entries(planning.capabilities)) {
            planning.capabilities[id] = editor.count ? Object.keys(countEditSchema.shape).map(key => "changes." + key)
                : operationKeys(entries, visible?.components.find(c => c.id === id)?.type ?? "")
        }
        fitSubviewContext(planning, focus?.ownerId, planBytes)
    }
    return { context, planning }
}
