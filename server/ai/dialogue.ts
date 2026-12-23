import { isDeepStrictEqual } from "node:util"
import { createHash } from "node:crypto"
import { taskBlocker, type AssistantBlock, type AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import type { BlockedReason } from "../../shared/schemas/assistant-trace.js"
import { MAX_ASSISTANT_INSTRUCTION } from "../../shared/assistant-limits.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { displayChanges } from "../../shared/display-plan/document.js"
import type { GenerationScope } from "./generation-sources.js"
import type { EvidenceReferences } from "./evidence-references.js"
import type { WorkspaceDraftDiagnostic } from "./draft-validation.js"
import { displayScope } from "./display-scope.js"
import { ServiceError } from "../errors.js"

type Exchange = {
    scope: string
    subject?: string
    table?: string
    user: string
    assistant?: string
    question?: string
    draft?: true
    failure?: WorkspaceDraftDiagnostic[]
}

export type Dialogue = {
    type: "dialogue"; id: string; workspaceId?: string; turns: Exchange[]; interrupted: boolean
    tableTarget?: AssistantTurn["tableTarget"]
    proposedRule?: { sourceId: string; scope: string; stamp: string }
    pending?: Omit<PendingTask, "goal"> & { goal?: string }
}

// Only user-authored text can be carried as a requirement. The model's
// question, selected object and previous proposal confer no new authority.
type PendingTask = {
    anchor: string
    reason: BlockedReason | "question"
    goal: string
    clarification?: string
}

function anchor({ surface, editor }: AssistantTurn) {
    return createHash("sha256").update(JSON.stringify([
        surface, editor?.kind, editor?.kind === "saved" ? editor.revision : editor?.localRevision,
        editor?.targetComponentId, editor?.document,
    ])).digest("base64url")
}

type Continuation = import("./schemas/edit-plan.js").EditPlan["continuation"]

function nextTask(input: AssistantTurn, user: string, reason: PendingTask["reason"], previous?: PendingTask, how?: Continuation): PendingTask {
    const current = { anchor: anchor(input), reason }
    if (previous && how !== "new") {
        if (how === "resume" || user === previous.goal) return { ...previous, ...current }
        if (how === "supplement" || (previous.reason === "question" && previous.goal === input.continuation?.goal)) {
            const combined = previous.clarification ? previous.clarification + "\n" + user : user
            return { ...current, goal: previous.goal, clarification: combined.length <= MAX_ASSISTANT_INSTRUCTION ? combined : user }
        }
    }
    return { ...current, goal: user }
}

// Keep the first request, the instructions that led to the first draft and
// recent corrections. The page retains the full transcript independently.
function windowed<T>(items: T[], anchor: number, bytes: number) {
    const keep = new Set<number>()
    function take(i: number) {
        const item = items[i]
        if (!item || keep.has(i)) return
        const size = Buffer.byteLength(JSON.stringify(item)) + 1
        if (size > bytes) return
        bytes -= size
        keep.add(i)
    }
    take(items.length - 1)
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
    if (!first || first.sql || first.lookup || document?.queries.some(q =>
        q.datasourceId !== first.datasourceId || q.table !== first.table || q.sql || q.lookup)) return
    if (!scope.getDataset(first.datasourceId, first.table)) return
    return scope.objectFingerprint({ sourceId: first.datasourceId, tableName: first.table })
}

function privateDraft(before: WorkspaceDocument | undefined, after: WorkspaceDocument) {
    if (after.queries.some(q => q.sql) || (before && displayChanges(before, after))) return true
    // First-time table formatting can be generated automatically. Keep the
    // user's public instruction after the new document's literals are removed.
    // A change to an existing style is still a private editing turn.
    if (!before) return after.components.some(c => c.type === "table" && c.columns?.some(col => col.displayPlan))
    const styles = (doc?: WorkspaceDocument) => doc?.components.flatMap(c => c.type === "table" ?
        c.columns?.flatMap(col => col.dictionary || col.rules || col.displayPlan
            ? [[c.id, col.field, col.dictionary, col.rules, col.displayPlan]] : []) ?? [] : []) ?? []
    return !isDeepStrictEqual(styles(before), styles(after))
}

export function readDialogue(refs: EvidenceReferences, session: string, input: AssistantTurn) {
    if (!input.dialogueRef || !input.conversationId) return
    const workspaceId = input.editor?.kind === "saved" ? input.editor.workspaceId : undefined
    try {
        const prior = refs.read(session, input.dialogueRef, "dialogue")
        if (prior.id === input.conversationId && (!prior.workspaceId || prior.workspaceId === workspaceId)) return prior
    } catch (error) {
        // A restarted server cannot read a tab's old text. This does not affect
        // authorization, which is checked separately for every interactive ref.
        if (!(error instanceof ServiceError && error.reason === "ai_source_scope_changed")) throw error
    }
}

export function openDialogue(refs: EvidenceReferences, session: string, input: AssistantTurn, scope: GenerationScope,
    prior = readDialogue(refs, session, input)) {
    const workspaceId = input.editor?.kind === "saved" ? input.editor.workspaceId : undefined
    const document = input.editor?.document
    const fingerprint = createHash("sha256").update(JSON.stringify([
        [...new Set(input.datasourceIds)].sort(), scope.fingerprint(),
    ])).digest("base64url")
    const subject = singleSubject(scope, input.datasourceIds, document)
    const { project, history } = displayScope(undefined, undefined, document)
    const expected = prior?.proposedRule
    const actual = expected && scope.dialogueRule(expected.sourceId)
    const confirmed = actual && expected && input.datasourceIds.length === scope.sourceIds().length &&
        actual.stamp === expected.stamp ? actual : undefined
    // Carry only public user text from the identical pre-confirmation scope.
    // Previous answers, failures, pending goals, selections and dates stay invalid.
    const turns: Exchange[] = (prior?.turns ?? []).map(t => confirmed && t.scope === expected?.scope
        ? { user: t.user, scope: fingerprint, draft: t.draft } : t)
    const sourceId = input.datasourceIds.length === 1 ? input.datasourceIds[0] : undefined
    const target = sourceId && scope.target && !scope.target.lookup && !scope.target.sqlKey ? scope.target : undefined
    // Only a previously restricted table can be lifted into the full workspace,
    // after rechecking the exact source, table, schema and permission revision.
    const allowed = turns.filter(t => {
        if (t.scope === fingerprint || (subject && subject === t.subject)) return true
        if (!sourceId || scope.target || !t.table || !t.subject || !scope.getDataset(sourceId, t.table)) return false
        return scope.objectFingerprint({ sourceId, tableName: t.table }) === t.subject
    })
    const last = turns.at(-1)
    const latest = !prior?.interrupted && last?.scope === fingerprint && project(last.user) &&
        (!prior?.pending || prior.pending.anchor === anchor(input)) ? last : undefined
    const goal = latest && prior?.pending && project(prior.pending.goal ?? latest.user)
    const active = goal && prior?.pending && (!prior.pending.clarification || project(prior.pending.clarification))
        ? { ...prior.pending, goal } : undefined
    // Relevance belongs to the model. Only an explicit structured continuation
    // can make prior submitted literals eligible as evidence for this turn.
    const pending = active ? { goal: active.goal, clarification: active.clarification } : undefined
    const pendingTask = active && {
        reason: active.reason,
        goal: !input.continuation?.goal ? excerpt(active.goal, 800) : undefined,
        clarification: !input.continuation?.clarification ? excerpt(active.clarification, 550) : undefined,
    }
    const previousFailure = latest?.failure
    const question = project(latest?.question)
    const messages = allowed.map(t => ({
        user: excerpt(t.draft ? history(t.user) : project(t.user), 800),
        assistant: t.scope === fingerprint ? excerpt(project(t.assistant), 550) : undefined,
        draft: t.draft,
    })).filter(t => t.user || t.assistant)
    if (confirmed) {
        const receipt = project(`已确认业务规则「${confirmed.label}」，适用于 ${confirmed.table}${confirmed.field ? "." + confirmed.field : ""}。请重新核实当前规则。`)
        if (receipt) messages.push({ user: undefined, assistant: receipt, draft: undefined })
    }
    const dialogue = windowed(messages, messages.findIndex(t => t.draft), 10_240)
    return {
        context: { dialogue: dialogue.length ? dialogue : undefined, previousFailure, pendingTask },
        question, pending,
        finish(blocks: AssistantBlock[], failure?: WorkspaceDraftDiagnostic[], continuation?: Continuation) {
            if (!input.conversationId) return
            const draft = blocks.find(b => b.kind === "draft")
            const privateTurn = blocks.some(b => b.kind === "sql" || (b.kind === "text" && b.ruleProposal) ||
                ((b.kind === "question" || b.kind === "text") && b.privateContext)) ||
                (draft && privateDraft(document, draft.document))
            const user = privateTurn ? undefined : draft ? history(input.instruction) : project(input.instruction)
            const blocked = taskBlocker(blocks)
            const question = blocks.find(b => b.kind === "question")
            const task = !draft && user && (blocked || question) ? nextTask(input, user, blocked ?? "question", active, continuation) : undefined
            if (user) {
                // Keep prose only. Never retain tool output, SQL, records, controls,
                // private display settings or a proposed document as conversation.
                const answer = blocks.flatMap(b => b.kind === "text" && !b.refs.length ? [b.text] :
                    b.kind === "question" ? [b.text, ...b.options.flatMap(o => o.ref ? [] : [o.label])] : [])
                turns.push({
                    scope: fingerprint, table: target?.tableName,
                    subject: target ? scope.objectFingerprint(target) : draft && singleSubject(scope, input.datasourceIds, draft.document),
                    user, assistant: draft || blocked ? undefined : excerpt(project(answer.join("\n")), 1200),
                    question: blocked ? undefined : excerpt(project(question?.text), 400), draft: draft ? true : undefined,
                    failure: !draft && failure?.length ? failure.slice(0, 4) : undefined,
                })
            }
            const tableTarget = input.tableTarget ?? (input.surface === "create" && target &&
                prior?.tableTarget?.sourceId === target.sourceId && prior.tableTarget.tableName === target.tableName ? prior.tableTarget : undefined)
            const proposal = blocks.find(b => b.kind === "text" && b.ruleProposal)
            const rule = proposal?.kind === "text" ? proposal.ruleProposal : undefined
            const change = rule && input.datasourceIds.length === scope.sourceIds().length && scope.dialogueRule(rule.sourceId, rule)
            const proposedRule = change && rule ? { sourceId: rule.sourceId, stamp: change.stamp, scope: fingerprint } : undefined
            if (!turns.length && !tableTarget && !proposedRule) return
            // Discard newly protected text from the next sealed copy as well.
            // Removing a filter later must not reveal its former value again.
            const after = draft && displayScope(undefined, undefined, draft.document)
            const clean = (text?: string) => {
                return after ? after.project(project(text)) : project(text)
            }
            const safe = turns.flatMap(t => {
                if (clean(t.user)) return [t]
                if (!t.draft) return []
                const visible = history(t.user)
                const masked = visible && after ? after.history(visible) : visible
                return masked ? [{ ...t, user: masked }] : []
            })
            for (const turn of safe) {
                turn.assistant = clean(turn.assistant)
                turn.question = clean(turn.question)
            }
            // Keep a task only if all its conditions fit. A truncated instruction
            // is useful for conversation but must never become a retry constraint.
            const latest = safe.at(-1)
            const saved = task && { ...task, goal: task.goal !== user ? task.goal : undefined }
            const taskBytes = saved ? Buffer.byteLength(JSON.stringify(saved)) : 0
            const pending = latest && taskBytes + Buffer.byteLength(JSON.stringify(latest)) < 46_000 ? saved : undefined
            const retained = windowed(safe, safe.findIndex(t => t.draft), 46_000 - (pending ? taskBytes : 0))
            return refs.issue(session, {
                type: "dialogue", id: input.conversationId, workspaceId, tableTarget, proposedRule,
                turns: retained, interrupted: !user || retained.at(-1) !== turns.at(-1), pending,
            })
        },
    }
}
