import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import { taskBlocker, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { traceIssueSchema, type BlockedReason, type TraceSummary } from "../../shared/schemas/assistant-trace.js"
import type { PendingTask } from "./turn-privacy.js"
import type { TransformQueue } from "./transform-plan.js"
import type { AssistantActivity } from "../../shared/schemas/assistant-activity.js"
import type { WorkspaceDocument, WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { TaskProgress } from "../../shared/schemas/task-progress.js"
import { taskDialogue, type TaskSnapshot } from "./task-dialogue.js"
import type { GenerationScope } from "./generation-sources.js"
import type { DialogueReferences } from "./dialogue-references.js"
import type { TraceWriter } from "./turn-trace.js"
import type { WorkspaceDraftDiagnostic } from "./draft-validation.js"
import { displayScope, taskProjection } from "./display-scope.js"
import { dialogueBytes, WorkingMemory, type MemorySnapshot } from "./working-memory.js"
import { compileReadInput } from "./proposal-queries.js"
import { resolveBindingTable } from "../workspaces/runtime-validation.js"
import { ServiceError } from "../errors.js"
import { editPositions, type EditPositions } from "./saved-edit.js"

type Exchange = {
    rules?: string
    id: string
    events?: AssistantTurn["events"]
    activity?: AssistantActivity[]
    blocked?: BlockedReason
    error?: TraceSummary["failure"]
    issue?: string
    changes?: ReturnType<typeof changesToDraft>
    consultation?: true
    returnScope?: string
    selectionKey?: string
    scope: string
    subject?: string
    table?: string
    user?: string
    modelText?: true
    assistant?: string
    query?: Pick<WorkspaceQuery, "datasourceId" | "parameters"> & { sql: string }
    question?: string
    draft?: true
    proposalDigest?: string
    saved?: true
    focus?: AssistantTurn["focus"]
    failure?: WorkspaceDraftDiagnostic[]
}

export type Dialogue = {
    type: "dialogue"; id: string; workspaceId?: string; turns: Exchange[]
    workingMemory?: MemorySnapshot
    tasks?: TaskSnapshot
    edit?: EditPositions
    tableTarget?: AssistantTurn["tableTarget"]
    pending?: { task: PendingTask; anchor: string; subject: string; rules?: string; expires: number }
    transformIntents?: { refs: string[]; scope: string; rules?: string; expires: number }
    transformQueue?: TransformQueue & { scope: string; rules?: string; expires: number }
    reviewEdit?: true
}

function changesToDraft(before: WorkspaceDocument | undefined, after: WorkspaceDocument) {
    const previous = new Map(before?.components.map(c => [c.id, c]))
    const added: string[] = []
    const updated: string[] = []
    for (const component of after.components) {
        const old = previous.get(component.id)
        if (!old) added.push(component.type)
        else if (!isDeepStrictEqual(old, component)) updated.push(component.type)
        previous.delete(component.id)
    }
    return { added, updated, removed: [...previous.values()].map(c => c.type),
        queriesChanged: !isDeepStrictEqual(before?.queries ?? [], after.queries) }
}

function documentDigest(document: WorkspaceDocument) {
    return createHash("sha256").update(JSON.stringify(document)).digest("base64url")
}

// Prompt selection never deletes a turn from the underlying conversation.
function windowed<T extends { query?: unknown; draft?: true; saved?: boolean }>(items: T[], bytes: number) {
    const keep = new Set<number>()
    function take(i: number) {
        const item = items[i]
        if (!item || keep.has(i)) return
        const size = Buffer.byteLength(JSON.stringify(item)) + 1
        if (size > bytes) return
        bytes -= size
        keep.add(i)
    }
    const anchor = items.findIndex(t => t.draft)
    take(items.length - 1)
    take(items.findLastIndex(t => t.query))
    take(items.findLastIndex(t => t.draft))
    take(items.findLastIndex(t => t.saved))
    take(0)
    take(anchor)
    take(anchor - 1)
    for (let i = items.length - 2; i > 0; i--) take(i)
    return items.filter((_, i) => keep.has(i))
}

function excerpt(text: string | undefined, limit: number) {
    if (!text || text.length <= limit) return text
    const side = Math.floor(limit / 2)
    return text.slice(0, side) + " […] " + text.slice(-side)
}

function singleSubject(scope: GenerationScope, ids: string[], document?: WorkspaceDocument) {
    if (ids.length !== 1 || scope.sourceIds().length !== 1) return
    const first = document?.queries[0]
    if (!document || !first || document.queries.some(q =>
        q.datasourceId !== first.datasourceId || q.table !== first.table)) return
    const source = scope.bindings.get(first.datasourceId)
    if (!source || !scope.getDataset(first.datasourceId, first.table)) return
    // The base table alone cannot prove a JOIN is safe to carry into a future
    // single-table scope. Never bind history to an unverified editor snapshot.
    try {
        for (const query of document.queries) {
            const { dataset } = resolveBindingTable(query, source)
            if (dataset && (dataset.dependencies.size !== 1 || !dataset.dependencies.has(first.table))) return
        }
    } catch (error) {
        if (!(error instanceof ServiceError)) throw error
        return
    }
    return scope.dialogueSubject({ sourceId: first.datasourceId, tableName: first.table })
}

export function readDialogue(refs: DialogueReferences, session: string, input: AssistantTurn, record?: TraceWriter) {
    if (!input.dialogueRef || !input.conversationId) return
    const workspaceId = input.editor?.kind === "saved" ? input.editor.workspaceId : undefined
    const { dialogue, status } = refs.read(session, input.dialogueRef)
    if (dialogue && (dialogue.id !== input.conversationId ||
        (dialogue.workspaceId && dialogue.workspaceId !== workspaceId && !input.consultation))) {
        record?.({ kind: "dialogue", status: "context_changed" })
        return
    }
    record?.({ kind: "dialogue", status })
    return dialogue
}

function retainDialogue(turns: Exchange[], { project, history }: ReturnType<typeof displayScope>, after?: ReturnType<typeof displayScope>) {
    // Discard newly protected text from the next sealed copy as well.
    // Removing a filter later must not reveal its former value again.
    const clean = (text?: string) => {
        return after ? after.project(project(text)) : project(text)
    }
    return turns.map(t => {
        let user = clean(t.user)
        if (!user && t.draft && t.user) {
            const masked = history(t.user)
            user = masked && after ? after.history(masked) : masked
        }
        return { ...t, user, assistant: clean(t.assistant), question: clean(t.question) }
    })
}

// An authenticated exchange is still only history. Rebind each SELECT to the
// current authorization before releasing its SQL or parameters to the model.
function replayQuery(turn: Exchange, fingerprint: string, scope: GenerationScope) {
    if (!turn.query || turn.scope !== fingerprint) return
    const bound = compileReadInput({ id: "sql", ...turn.query }, scope.bindings, [])
    if (!("diagnostic" in bound)) return turn.query
}

function dialogueView(input: AssistantTurn, turns: Exchange[], allowed: Exchange[], fingerprint: string, scope: GenerationScope,
    { project, history }: ReturnType<typeof displayScope>, projectFocus: (focus?: AssistantTurn["focus"]) => AssistantTurn["focus"]) {
    const latest = turns.at(-1)
    const same = latest?.scope === fingerprint && allowed.includes(latest) ? latest : undefined
    const messages = allowed.map(t => ({
        id: t.id, user: t.draft && t.user ? history(t.user) : project(t.user),
        assistant: t.scope === fingerprint ? project(t.assistant) : undefined,
        draft: t.draft,
        ...(t.saved && { saved: true }),
        ...(t.query && { query: replayQuery(t, fingerprint, scope) }),
        ...(t.scope === fingerprint && {
            modelText: t.modelText, focus: projectFocus(t.focus), failure: t.failure, issue: t.issue, changes: t.changes, blocked: t.blocked, error: t.error,
            activity: t.activity, events: t.events,
        }),
    })).filter(t => t.user || t.assistant || t.query || t.error || t.blocked || t.activity?.length || t.events?.length)
    // A change in visibility must never reveal the other scope's text, SQL,
    // paths or identities. Only value-free outcomes can cross that boundary.
    const visibleTurns = new Set(allowed)
    const outcomes = turns.filter(t => !visibleTurns.has(t) && (t.blocked || t.error || t.events || t.activity?.length))
        .slice(-5).map(({ blocked, error, events, activity }) => ({
            blocked, error, events, activity: activity?.slice(-6).map(({ tool, code }) => ({ tool, code })),
        }))
    const compact = messages.map(({ id: _id, activity, ...t }, cursor) => ({
        ...t, cursor, user: excerpt(t.user, 800), assistant: excerpt(t.assistant, 550),
        activity: activity?.slice(-8).map(({ kind, tool, code }) => ({ kind, tool, code })),
    }))
    const lastRead = compact.findLast(t => t.query)
    const bytes = dialogueBytes + (lastRead ? Buffer.byteLength(JSON.stringify(lastRead)) : 0)
    const dialogue = windowed(compact, bytes)
    // Preserve the most recent complete business discussion whenever it fits.
    // The compact selection already reserved room for earlier milestones.
    let room = bytes - Buffer.byteLength(JSON.stringify(dialogue))
    for (const item of dialogue.slice().reverse()) {
        const full = messages[item.cursor]!
        for (const key of ["user", "assistant"] as const) {
            if (item[key] === full[key]) continue
            const extra = Buffer.byteLength(JSON.stringify(full[key])) - Buffer.byteLength(JSON.stringify(item[key]))
            if (extra > room) continue
            item[key] = full[key]
            room -= extra
        }
    }
    const byId = new Map(messages.map(item => [item.id, item]))
    const transcript = input.restoreHistory ? turns.slice(-96).flatMap(turn => {
        const t = byId.get(turn.id)
        if (!t) return turn.consultation ? [{ id: turn.id, question: "", answer: "这轮只进行了对话，没有操作工作台。", activity: turn.activity }] : []
        const status = t.saved ? "已核实保存的工作台版本。" : t.draft ? "已生成工作台草稿。" :
            t.query ? "已生成查询方案。" : t.error || t.blocked ? "本轮未完成。" : undefined
        const note = t.modelText && t.assistant ? "模型说明 · 执行和保存状态以系统记录为准。" :
            t.blocked && t.assistant ? "系统诊断" : undefined
        const answer = [status, note, t.assistant].filter(Boolean).join("\n") || "已保留操作记录。"
        return [{ id: t.id, question: t.user ?? "", activity: t.activity, answer }]
    }) : undefined
    return {
        messages, transcript,
        context: {
            dialogue: dialogue.length ? dialogue : undefined,
            ...(messages.length && { historySize: messages.length }),
            ...(outcomes.length && { otherScopeOutcomes: outcomes }),
            ...(input.events?.length && { events: input.events }),
            previousFailure: same?.failure,
        },
        question: project(same?.question),
    }
}

export function openDialogue(refs: DialogueReferences, session: string, input: AssistantTurn, scope: GenerationScope,
    prior: Dialogue | null | undefined = readDialogue(refs, session, input), persisted?: WorkspaceDocument, visible?: WorkspaceDocument | null,
    standaloneOnly = false, displayAnchor?: string,rules?:string) {
    // Both current and historical hints must be visible in this turn. The full
    // editor is used only to redact private values, never to discover components.
    function projectFocus(focus?: AssistantTurn["focus"]) {
        if (!focus) return
        const { sourceId, tableName, componentId } = focus
        const component = visible?.components.find(c => c.id === componentId && c.type !== "placeholder")
        const table = sourceId && tableName && scope.getDataset(sourceId, tableName) ? { sourceId, tableName } : undefined
        if (component || table) return { ...table, ...(component && { componentId: component.id }) }
    }
    const attention = projectFocus(input.focus)
    const workspaceId = input.editor?.kind === "saved" ? input.editor.workspaceId : undefined
    const document = standaloneOnly ? undefined : input.editor?.document
    const selectionKey = createHash("sha256").update(JSON.stringify([...new Set(input.datasourceIds)].sort())).digest("base64url")
    const fingerprint = createHash("sha256").update(JSON.stringify([
        [...new Set(input.datasourceIds)].sort(), scope.fingerprint(), input.editor?.targetComponentId, standaloneOnly,
    ])).digest("base64url")
    const subject = input.editor?.targetComponentId ? undefined : singleSubject(scope, input.datasourceIds, document)
    const display = displayScope(input.editor?.document)
    const { project, history } = display
    const turns: Exchange[] = (prior?.turns ?? []).map(t => {
        if (t.consultation && t.returnScope === fingerprint && t.selectionKey === selectionKey) return { ...t, scope: fingerprint }
        return { ...t }
    })
    // A delivered proposal may have been cancelled, changed or rejected locally.
    // Only a server-loaded workspace can establish that its contents were saved.
    const proposed = turns.findLast(t => t.proposalDigest)
    const matches = workspaceId && persisted && proposed?.proposalDigest === documentDigest(persisted)
    if (matches && proposed) {
        proposed.saved = true
        delete proposed.proposalDigest
    }
    const sourceId = input.datasourceIds.length === 1 ? input.datasourceIds[0] : undefined
    const target = sourceId && scope.target && !input.editor?.targetComponentId && !standaloneOnly ? scope.target : undefined
    // Only a previously restricted table can be lifted into the full workspace,
    // after rechecking the exact source, table, schema and permission revision.
    const allowed = turns.filter(t => {
        // Preserve the sealed history, but never replay the model's earlier
        // interpretation of a withdrawn or superseded rule as present advice.
        if(t.rules && t.rules!==rules) return false
        if (t.scope === fingerprint) return true
        if (standaloneOnly || input.editor?.targetComponentId) return false
        if (subject && subject === t.subject) return true
        if (!sourceId || scope.target || !t.table || !t.subject || !scope.getDataset(sourceId, t.table)) return false
        return scope.dialogueSubject({ sourceId, tableName: t.table }) === t.subject
    })
    // Check both the editor revision and the current source permissions. A
    // reminder describes an unresolved step, never authorizes the next one.
    function pendingSubject({ target, kind }: PendingTask) {
        if (!visible || !displayAnchor || standaloneOnly || input.consultation || input.surface !== "edit" ||
            kind === "mapping_information" && !scope.canInspect) return
        const component = visible.components.find(c => c.id === target.componentId)
        if (!component || component.type === "placeholder") return
        const query = visible.queries.find(q => q.id === component.queryId)
        if (!query || !(component.type === "count" && kind === "transform" && target.field === "count" || query.fields.includes(target.field)) ||
            !scope.getDataset(query.datasourceId, query.table)) return
        return scope.dialogueSubject({ sourceId: query.datasourceId, tableName: query.table })
    }
    const pending = prior?.pending
    const reminder = pending && pending.anchor === displayAnchor && pending.expires > Date.now() &&
        pending.rules === rules && pending.subject === pendingSubject(pending.task) ? pending.task : undefined
    const recorded = prior?.transformIntents
    const transformIntents = recorded && recorded.scope === fingerprint && recorded.rules === rules &&
        recorded.expires > Date.now() && !standaloneOnly && !input.consultation &&
        !input.events?.some(event => event !== "declined" && event !== "cancelled" && event !== "discarded") &&
        input.surface === "edit" && persisted && isDeepStrictEqual(persisted, document) ? recorded : undefined
    const queue = prior?.transformQueue
    const transformQueue = queue && queue.scope === fingerprint && queue.rules === rules && queue.expires > Date.now() &&
        !input.consultation && !standaloneOnly && !input.events?.length &&
        (!queue.after || persisted && isDeepStrictEqual(persisted, document)) ? queue : undefined
    const tasks = taskDialogue(prior?.tasks, scope, fingerprint, !standaloneOnly && !input.consultation &&
        !input.editor?.targetComponentId && !scope.target && scope.sourceIds().length === input.datasourceIds.length, project, rules)
    const view = dialogueView(input, turns, allowed, fingerprint, scope, display, projectFocus)
    const publicText = document ? taskProjection(document) : project
    const cursors = new Map(view.messages.map((message, cursor) => [message.id, cursor]))
    const workingMemory = input.conversationId && !input.consultation && !standaloneOnly
        ? new WorkingMemory(scope, {
            scope: fingerprint, rules, target: scope.target && JSON.stringify([scope.target.sourceId, scope.target.tableName]),
        }, [
            ...turns.map(t => t.scope === fingerprint && t.rules === rules
                ? { cursor: cursors.get(t.id), user: publicText(t.user), assistant: publicText(t.assistant) } : {}),
            { user: publicText(input.instruction) },
        ], prior?.workingMemory) : undefined
    const savedEditor = input.editor?.kind === "saved" && !standaloneOnly && !input.consultation && !scope.target &&
        !input.editor.targetComponentId && persisted && isDeepStrictEqual(persisted, document) ? input.editor : undefined
    const verifiedEdit = savedEditor && matches && proposed && proposed === turns.at(-1) &&
        proposed.scope === fingerprint && proposed.rules === rules && allowed.includes(proposed) &&
        prior?.workspaceId === workspaceId && prior?.edit?.revision === savedEditor.revision ? prior.edit : undefined
    const origin = prior?.tasks?.atomic?.origin
    const originals = origin ? allowed.filter(t => t.id === origin && t.scope === fingerprint && t.rules === rules) : []
    const instruction = originals.length === 1 ? publicText(originals[0]?.user) : undefined
    const taskContext = !standaloneOnly && !input.consultation && prior?.tasks
        ? tasks.context(document && documentDigest(document), !!instruction) : undefined
    return {
        ...view, context: { ...view.context, ...taskContext, ...(reminder && { pendingTask: reminder }) },
        attention, verifiedEdit, transformQueue, transformIntents, workingMemory, reviewEdit: prior?.reviewEdit,
        finish(blocks: AssistantBlock[], failure?: WorkspaceDraftDiagnostic[], info: {
            taskProgress?: TaskProgress
            atomic?: { goal: "create" | "edit"; report?: TaskProgress }
            taskLink?: TaskSnapshot["link"]
            publicTaskProgress?: TaskProgress
            pending?: PendingTask
            transformQueue?: TransformQueue
            intentRefs?: string[]
            privateContext?: boolean; activity?: AssistantActivity[]; error?: TraceSummary["failure"]; issue?: string
        } = {}) {
            if (!input.conversationId) return
            const draft = blocks.find(b => b.kind === "draft")
            const reads = blocks.filter(b => b.kind === "sql")
            const privateContent = info.privateContext || info.taskProgress?.privateContext || reads.some(b => b.operation !== "select") ||
                blocks.some(b => (b.kind === "question" || b.kind === "text") && b.privateContext)
            const privateTurn = privateContent
            const user = privateTurn ? undefined : draft || reads.length ? history(input.instruction) : project(input.instruction)
            const blocked = taskBlocker(blocks)
            const question = blocks.find(b => b.kind === "question")
            const query = !privateTurn && reads.length === 1 ? reads[0] : undefined
            // No rows, mutation proposals, confirmation handles or private operands.
            const answer = !privateTurn && user ? blocks.flatMap(b => {
                if (b.kind !== "text" && b.kind !== "question") return []
                const parts = b.systemFacts ? [b.systemFacts, b.modelText ? "模型说明" : "系统诊断", b.text] : [b.text]
                return b.kind === "question" ? [...parts, ...b.options.map(o => o.label)] : parts
            }).join("\n") : undefined
            if (user || query || draft || info.activity?.length || info.error || blocked || turns.length || input.events?.length) {
                turns.push({
                    id: input.requestId, scope: fingerprint, table: target?.tableName, events: input.events,rules,
                    activity: info.activity, blocked, error: info.error, consultation: input.consultation, selectionKey,
                    returnScope: input.consultation ? turns.findLast(t => !t.consultation && t.selectionKey === selectionKey)?.scope : undefined,
                    ...(query?.operation === "select" && { query: { datasourceId: query.sourceId, sql: query.sql, parameters: query.parameters } }),
                    focus: query ? projectFocus({ sourceId: query.sourceId, tableName: query.table }) : attention,
                    issue: privateTurn ? undefined : traceIssueSchema.safeParse(info.issue).data,
                    changes: draft && !privateTurn && !standaloneOnly && !input.editor?.targetComponentId && !scope.target
                        ? changesToDraft(draft.mode === "edit" ? document : undefined, draft.document) : undefined,
                    proposalDigest: draft ? documentDigest(draft.document) : undefined,
                    subject: target ? scope.dialogueSubject(target) : draft && !input.editor?.targetComponentId
                        ? singleSubject(scope, input.datasourceIds, draft.document) : undefined,
                    modelText: answer && blocks.some(b => (b.kind === "text" || b.kind === "question") && b.modelText) ? true : undefined,
                    user: user || undefined, assistant: answer ? project(answer) : undefined,
                    question: privateTurn || blocked ? undefined : project(question?.text), draft: draft ? true : undefined,
                    failure: !privateTurn && !draft && failure?.length ? failure.slice(0, 4) : undefined,
                })
            }
            const tableTarget = input.consultation ? prior?.tableTarget : input.tableTarget ?? (target &&
                prior?.tableTarget?.sourceId === target.sourceId && prior.tableTarget.tableName === target.tableName ? prior.tableTarget : undefined)
            const expires = Date.now() + 15 * 60_000
            const stamp = !draft && !reads.length && info.pending && pendingSubject(info.pending)
            const next = stamp && displayAnchor && info.pending
                ? { task: info.pending, subject: stamp, anchor: displayAnchor, rules, expires } : undefined
            if (!turns.length && !tableTarget && !next && !info.transformQueue?.targets.length && !info.intentRefs?.length) return
            const after = draft && displayScope(draft.document)
            // SQL and consultation are independent of pending workspace requirements.
            // A public plan that changed styling is still useful after projection
            // against BOTH documents. Private tools may only retain a pre-tool plan.
            const atomic = !privateContent && user && !draft && !reads.length && !input.consultation && !standaloneOnly
                ? info.atomic ?? (taskContext?.taskConstraints && { goal: taskContext.taskConstraints.goal, report: info.taskProgress }) : undefined
            const sameGroup = origin && atomic && taskContext?.taskConstraints?.goal === atomic.goal
            const report = standaloneOnly || input.consultation || reads.length ? undefined :
                privateContent || !user ? info.publicTaskProgress : atomic?.report ?? info.taskProgress
            const base = draft?.document ?? document
            const retained = retainDialogue(turns, display, after)
            return refs.issue(session, {
                type: "dialogue", id: input.conversationId, workspaceId: workspaceId ?? prior?.workspaceId,
                edit: !privateTurn && draft?.mode === "edit" && savedEditor
                    ? editPositions(savedEditor.document, draft.document, savedEditor.workspaceId, savedEditor.revision + 1) : undefined,
                tableTarget, pending: next, turns: retained,
                workingMemory: input.consultation ? prior?.workingMemory :
                    workingMemory?.snapshot(retained, !!privateTurn, draft && taskProjection(draft.document)),
                transformIntents: info.intentRefs?.length ? { refs: info.intentRefs, scope: fingerprint, rules, expires } : transformIntents,
                transformQueue: info.transformQueue?.targets.length ? { ...info.transformQueue, scope: fingerprint, rules, expires } : undefined,
                tasks: tasks.retain(report, (report || atomic) && base ? documentDigest(base) : undefined, after?.project, info.taskLink,
                    atomic && { goal: atomic.goal, origin: sameGroup ? origin : input.requestId }),
                reviewEdit: !draft && (blocked || info.error || prior?.reviewEdit) ? true : undefined,
            })
        },
    }
}
