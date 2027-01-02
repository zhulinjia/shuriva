import type { TurnBudget } from "./model-budget.js"
import { compactTargets } from "./workspace-targets.js"
import type { HelpTopic, TurnResults } from "./turn-results.js"
import { deferredRead, historyItems, metadataRead } from "./turn-reads.js"
import type { Call, Progress, Turn } from "./turn-state.js"

import { DRAFT_FEEDBACK_LIMIT, rejectedInput, type Feedback } from "./validation-feedback.js"
import type { WorkingMemory } from "./working-memory.js"

function size(value: object) {
    return Buffer.byteLength(JSON.stringify(value))
}

// Leave room for the next decision's mandatory context. A prior page can be
// recalled, but non-read receipts and the request itself cannot be truncated.
export function requiredContextBytes(prompt: object, budget: TurnBudget, workspace: boolean) {
    const results = "results" in prompt && Array.isArray(prompt.results) ? prompt.results.map(item => deferredRead(item)) : []
    return projectStep({ ...prompt, results }, undefined, budget, true, workspace).bytes
}

// The full selected batch must fit before creating evidence or inspection
// handles. A cached page can differ from a fresh preview under a tighter limit.
export function checkDatasetBatch(turn: Turn, calls: Call[], progress: Progress, indices: Map<Call, number>) {
    let room = turn.tools.readRoom
    let output = turn.tools.remainingOutput
    const selected = new Set<string>()
    const invalid: Feedback[] = []
    for (const call of calls) {
        const sql = call.tool === "validate_query"
        const callIndex = indices.get(call)
        if (!turn.tools.withinInput(call.args)) turn.budget.stop("input")
        if (sql && !progress.sql.permitted(call)) {
            throw rejectedInput([{ tool: call.tool, callIndex, path: ["sql"], code: "sql_destination",
                reason: "整批未执行。修正不能改变受限操作的来源或类型。" }])
        }
        const ref = progress.sql.prior(call) ?? progress.reads.find(metadataRead(call.tool, call.args, progress.onlySource))?.ref
        if (ref) {
            if (selected.has(ref)) continue
            selected.add(ref)
            room -= progress.results.restoreBytes(ref)
        } else {
            const page = turn.tools.previewRead(call.tool, call.args, output)
            if (page && !page.ok && (page.code === "output_limit" || page.validation?.some(issue => issue.code === "too_big"))) {
                throw rejectedInput([{ tool: call.tool, callIndex, path: ["calls"], code: "too_big",
                    reason: "本批资料将超出工具结果额度，整批未执行。请减少资料或使用精简结构。" }])
            }
            if (!page?.ok || sql && (!page.data || typeof page.data !== "object" ||
                !("operation" in page.data) || page.data.operation !== "select")) {
                const issues = page && !page.ok ? page.validation : undefined
                const fallback = sql ? { path: ["sql"], code: "invalid_input", reason: "只可并行预检已有授权结构支持的只读查询。" } :
                    { path: [], code: "invalid_input", reason: "请根据可见目录核对来源、对象及读取参数。" }
                for (const issue of issues?.length ? issues : [fallback]) {
                    invalid.push({ ...issue, tool: call.tool, callIndex, reason: "整批未执行。" + issue.reason })
                }
                if (invalid.length >= DRAFT_FEEDBACK_LIMIT) break
                continue
            }
            const bytes = size(page)
            output -= bytes
            if (bytes > turn.budget.limits.toolOutputBytes || output < 0) {
                throw rejectedInput([{ tool: call.tool, callIndex, path: ["calls"], code: "too_big",
                    reason: "本批资料将超出工具结果额度，整批未执行。请减少资料或使用精简结构。" }])
            }
            room -= size({ ref: "r" + Number.MAX_SAFE_INTEGER, tool: call.tool, data: page.data, ...(sql && { callIndex }) }) + 1
        }
        if (room < 0) throw rejectedInput([{
            tool: call.tool, path: ["calls"], code: "too_big",
            reason: "本批资料合计过大，尚未读取。请按当前任务需要选取更少的表、能力或分页，分次读取。",
        }])
    }
    if (invalid.length) return invalid.slice(0, DRAFT_FEEDBACK_LIMIT)
}

// A directory, a deferred page or a locally rejected serialization cannot
// establish evidence for an unchanged binding. Use the final view only.
export function recordPresentedQueries(turn: Turn, view: object) {
    const { candidates } = turn
    if (!turn.privateContext) turn.workingMemory?.present(view, candidates)
    candidates.recordVisibleQueries(view)
    if ("dialogue" in view) candidates.recordHistory(view.dialogue)
    if ("results" in view && Array.isArray(view.results)) {
        for (const item of view.results) {
            if (item.tool === "describe_workspace") candidates.recordVisibleQueries(item.data)
            candidates.recordHistory(historyItems(item.tool, item.data))
        }
    }
}

// Keep user messages verbatim. Only a whole-message quotation on this
// exact history page can be represented by its cursor and original role.
function compactNotes(view: Record<string, unknown>) {
    if (!Array.isArray(view.workingMemory) || !Array.isArray(view.dialogue)) return
    const notes: NonNullable<ReturnType<WorkingMemory["context"]>["workingMemory"]> = view.workingMemory
    const messages = new Map(view.dialogue.map(message => [message.cursor, message]))
    view.workingMemory = notes.map(note => {
        const { cursor, role, text } = note
        if (cursor === undefined || note.before || note.after || messages.get(cursor)?.[role] !== text) return note
        const reference = { kind: note.kind, role, cursor, textFrom: `dialogue[cursor=${cursor}].${role}` }
        return size(reference) < size(note) ? reference : note
    })
}

// Preserve room for a submission and correction. If even the recent
// requests would not fit, share the remaining space instead of blocking a
// smaller decision. Nothing is reserved or charged until serialization.
function pageAllowance(budget: TurnBudget) {
    const { requests, bytes } = budget.usage
    const remaining = budget.remainingInputBytes
    if (!requests || budget.remainingRequests <= 1) return { available: remaining, replay: Infinity }
    const { affordable, delivery } = budget.decisionRoom()
    const decisions = Math.min(budget.remainingRequests, delivery + Number(budget.canCorrect))
    const average = bytes / requests
    const spare = remaining - (decisions - 1) * budget.estimatedRequestBytes
    const available = Math.max(spare, Math.min(remaining, average) / decisions)
    const replay = budget.averageContextBytes ?? average
    return { available, replay: affordable <= decisions ? replay / decisions : replay }
}

// Read only the server's structural hints, never infer a topic from business
// text. A focused question can cost far less than the original tool catalog.
function helpDemand(view: Record<string, unknown>) {
    const { validation, proposalInspection, workspaceCheck } = view
    const issues = Array.isArray(validation) ? [...validation] : []
    if (workspaceCheck && typeof workspaceCheck === "object" && "issues" in workspaceCheck &&
        Array.isArray(workspaceCheck.issues)) issues.push(...workspaceCheck.issues)
    const topics: HelpTopic[] = []
    function include(hint: unknown) {
        if (hint && typeof hint === "object" && "contract" in hint && typeof hint.contract === "string") {
            const section = "section" in hint && typeof hint.section === "string" ? hint.section : undefined
            topics.push({ contract: hint.contract, section })
        }
    }
    for (const issue of issues) {
        include(issue?.knowledge)
        if (issue?.tool === "validate_query" || issue?.tool === "propose_sql") topics.push({ contract: "query" })
    }
    if (proposalInspection && typeof proposalInspection === "object" && "pages" in proposalInspection &&
        Array.isArray(proposalInspection.pages)) {
        for (const page of proposalInspection.pages) {
            if (!Array.isArray(page?.details)) continue
            for (const entry of page.details) {
                include(entry)
                include(entry?.knowledge)
            }
        }
    }
    // A long list of available outputs or repair options doesn't make an
    // unrelated contract more useful. Count only the focused question.
    const locations = issues.map(issue => ({ path: issue?.path, code: issue?.code, reason: issue?.reason }))
    return { topics, bytes: topics.length ? size({ topics, locations }) : 0 }
}

// Separate the transport window from the authoritative records used by
// validation, delivery, citations and the progress checker.
export function projectStep(prompt: object, results: TurnResults | undefined, budget: TurnBudget, minimal: boolean,
    workspace: boolean) {
    const sourceBytes = size(prompt)
    const limit = Math.min(budget.limits.promptKiB * 1024, budget.remainingInputBytes)
    const project = (tight: boolean) => {
        // Private decisions can shed optional directories without making their
        // observations eligible for recall or registering a new read.
        const view: Record<string, unknown> = { ...prompt }
        if (tight) {
            // A prefilled example may repeat many allowed placements. Keep
            // the actual choices, validation, revision and corrections first.
            if (view.repairImpact && (minimal || sourceBytes > limit)) {
                delete view.repairImpact
                if (view.suggestedRepair) {
                    delete view.suggestedRepair
                    view.correction = "可用 repair_proposal 局部修正标出的位置，也可补查或完整重提。整份提案重新校验。"
                }
            }
            // Optional discovery hints can be reacquired. Never truncate a
            // statement, current instruction, task list, validation or receipt.
            delete view.directory
            delete view.knownDatasets
            if (workspace) {
                compactTargets(view)
                delete view.boundColumns
                if (Array.isArray(view.queries)) {
                    view.queries = view.queries.map(query => ({ id: query.id, datasourceId: query.datasourceId }))
                }
                if (view.fields) {
                    delete view.fields
                    view.fieldsUnavailable = "按 queryId 调用 describe_workspace 读取需要的字段。"
                }
            }
            if (Array.isArray(view.dialogue) && view.dialogue.length > 2 && view.historySize) {
                // Keep as many recent corrections as fit, plus the opening
                // request. Entire messages remain retrievable by cursor.
                const messages = view.dialogue
                const retained = [messages.at(-1)]
                const mandatory = results?.window(0, true, 0)
                const available = Math.min(limit, budget.remainingInputBytes - budget.estimatedEnvelopeBytes)
                let room = available - size({ ...view, ...(mandatory && { results: mandatory }), dialogue: [messages[0], ...retained] })
                for (let i = messages.length - 2; i > 0 && !minimal; i--) {
                    room -= size(messages[i]) + 1
                    if (room < 0) break
                    retained.unshift(messages[i])
                }
                view.dialogue = [messages[0], ...retained]
            }
        }
        // Resolve references only after deciding which history is actually
        // being sent, including a smaller retry before provider dispatch.
        compactNotes(view)
        if (results) {
            const { available, replay } = pageAllowance(budget)
            const base = size({ ...view, results: [] })
            const room = Math.min(limit, available - budget.estimatedEnvelopeBytes) - base
            // A new index has no benefit when a recall cannot be followed by
            // another request. Keep whatever fits the ordinary capacity rules.
            const progress = view.progress
            const final = budget.remainingRequests <= 1 || progress && typeof progress === "object" &&
                "next" in progress && progress.next === "finish"
            view.results = results.window(room, tight, final ? Infinity : replay, final ? undefined : helpDemand(view))
        }
        let bytes = size(view)
        if (tight && Array.isArray(view.workingMemory) && (minimal || bytes > limit)) {
            // The model's classification cannot turn a user constraint
            // into disposable material. Preserve its surrounding words too.
            const anchors = view.workingMemory.filter(note => note?.role === "user")
            if (anchors.length && size({ ...view, workingMemory: anchors }) <= limit) view.workingMemory = anchors
            else {
                delete view.workingMemory
                if (anchors.length && view.historySize) view.memoryNotice = "工作记忆超过窗口。需要时可查阅原对话，勿假定旧约束已取消。"
            }
            bytes = size(view)
        }
        return { view, bytes, sourceBytes, tight, deferred: results?.deferred ?? 0 }
    }
    const first = project(minimal)
    return !minimal && first.bytes > limit ? project(true) : first
}
