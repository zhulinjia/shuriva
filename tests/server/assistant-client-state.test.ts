import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { activeControls, expiredComponent, expiredTable, reloadSubject, retainedScope, selectedTable } from "../../src/app/community/workspaces/assistant-controls.js"
import { appendEvent, confirmedSources, editorHistory, failedThread, recordExchange, reloadThread, restoredHistory, type AssistantReply, type AssistantThread } from "../../src/app/community/workspaces/creation-history.js"
import { tabDialoguesSchema, type AssistantBlock } from "../../shared/schemas/assistant-turn.js"

const table = { ref: "locked", label: "流水", fromChoice: true, limited: true }

test("typed answers never replay a question signature, including a private question or one with no choices", () => {
    for (const block of [question, { ...question, options: [] }, { ...question, privateContext: true as const }]) {
        const view = { reply: { blocks: [block] } }
        assert.equal(activeControls(view), undefined)
        assert.deepEqual(activeControls({ ...view, selected: table }), { objectRef: table.ref, recentRule: undefined })
        assert.equal(activeControls({ ...view, optionIndex: 4 }), undefined)
    }
    assert.equal(activeControls({ reply: { blocks: [question] }, optionIndex: 0 })?.optionIndex, 0)
})

test("events retain the latest 32 user actions in order, never replaying instructions", () => {
    let thread: AssistantThread = { conversationId: randomUUID(), sourceIds: [] }
    for (let i = 0; i < 33; i++) thread = appendEvent(thread, "undo")
    thread = appendEvent(thread, "save_failed")
    assert.deepEqual(thread.events, [...Array(31).fill("undo"), "save_failed"])
})

test("an acknowledged failure clears only the events sent, including when the queue was full", () => {
    let submitted: AssistantThread = { conversationId: randomUUID(), sourceIds: [] }
    for (let i = 0; i < 32; i++) submitted = appendEvent(submitted, "undo")
    const error = { stage: "model" as const, code: "ai_timeout", dialogueRef: "acknowledged" }
    const consumed = failedThread(submitted, error, submitted)
    assert.equal(consumed.events, undefined)
    assert.equal(consumed.dialogueRef, "acknowledged")
    const current = appendEvent(submitted, "declined")
    assert.deepEqual(failedThread(current, error, submitted).events, ["declined"])
    const unsealed = failedThread(current, { ...error, dialogueRef: undefined }, submitted)
    assert.deepEqual(unsealed.events?.slice(-2), ["declined", "failed"])
})

test("source failures survive alert dismissal and consultation until the selected sources are confirmed", () => {
    const thread = { conversationId: randomUUID(), sourceIds: [randomUUID()], dialogueRef: "sealed" }
    for (const [code, reason] of [["ai_sources_restricted", "sources_restricted"], ["forbidden", "sources_restricted"],
        ["unavailable", "sources_unavailable"], ["ai_timeout", "sources_unavailable"]] as const) {
        const failed = failedThread(thread, { stage: "sources", code })
        assert.equal(failed.sourceIssue, reason)
        assert.deepEqual(failed.events, [reason])
        const afterConsultation = { ...failed, events: undefined }
        const restored = tabDialoguesSchema.parse([{ workspace: "new", sourceIds: thread.sourceIds, thread: reloadThread(afterConsultation) }])
        assert.equal(restored[0]?.thread.sourceIssue, reason)
        const confirmed = confirmedSources(afterConsultation)
        assert.equal(confirmed.sourceIssue, undefined)
        assert.deepEqual(confirmed.events, ["scope_changed"])
        assert.equal(confirmed.dialogueRef, thread.dialogueRef)
    }
    const expired = failedThread(thread, { stage: "sources", code: "ai_source_scope_changed" })
    assert.equal(expired.sourceIssue, undefined)
    assert.deepEqual(expired.events, ["scope_changed"])
    assert.equal(failedThread(thread, { stage: "model", code: "ai_timeout" }).sourceIssue, undefined)
    assert.equal(failedThread(thread, { stage: "sources", code: "workspace_revision_conflict" }).sourceIssue, undefined)
})

test("private prose stays out of navigation history, preserving the authorised tool timeline", () => {
    const activity = [{ kind: "tool" as const, tool: "describe_dataset", code: "ok" }]
    const reply: AssistantReply = {
        instruction: "private input", requestId: randomUUID(), traceId: randomUUID(), delivered: false,
        sourceIds: [], conversationId: randomUUID(), dialogueRef: "sealed", activity,
        blocks: [{ kind: "text", text: "private result", privateContext: true, refs: [] }],
        transcript: [{ id: randomUUID(), question: "之前的问题", answer: "之前的回复", activity }],
    }
    const records = recordExchange([], reply)
    assert.equal(records.length, 2)
    assert.deepEqual(records.at(-1)?.activity, activity)
    assert.doesNotMatch(JSON.stringify(records), /private|sealed/)
    const editor = editorHistory([], [{ role: "user", text: reply.instruction, transient: true, run: reply },
        { role: "assistant", reply }])
    assert.deepEqual(editor[0]?.activity, activity)
    assert.doesNotMatch(JSON.stringify(editor), /private|sealed/)
})

const question: Extract<AssistantBlock, { kind: "question" }> = {
    kind: "question", choicesRef: "question", text: "选择统计口径", options: [{ label: "已支付", ref: "other" }],
}

test("restoring an authorised history after a restricted explanation keeps local chronology and deduplicates by turn id", () => {
    const question = { id: randomUUID(), question: "为什么不能修改？", answer: "工作台已变化。" }
    const previous = { id: randomUUID(), question: "显示总数", answer: "已生成查询方案。" }
    const later = { id: randomUUID(), question: "", answer: "未完成。" }
    const transcript = [previous, { ...question, question: "", answer: "咨询" }]
    assert.deepEqual(restoredHistory([question, later], transcript), [previous, question, later])
})

test("a committed edit keeps a fixed table and discards temporary hints and stale questions", () => {
    const saved = retainedScope({ selected: table, reply: { blocks: [question] }, optionIndex: 0 })
    assert.equal(saved.selected?.fromChoice, false)
    assert.equal(activeControls(saved)?.objectRef, "locked")
    assert.equal(activeControls(saved)?.choices, undefined)
    assert.equal(retainedScope({ selected: { ...table, limited: false } }).selected, undefined)
    assert.equal(retainedScope({ warning: expiredTable }).warning, expiredTable)
})

test("choosing a signed option cannot replace the restricted table, and blocked questions never replay choices", () => {
    const view = { ...retainedScope({ selected: table }), reply: { blocks: [question] }, optionIndex: 0 }
    assert.equal(activeControls(view)?.choicesRef, "question")
    assert.equal(activeControls(view)?.optionIndex, 0)
    assert.equal(activeControls(view)?.objectRef, "locked")
    const next = activeControls({ ...view, reply: { blocks: [{ ...question, blocked: "repeat_read" }] } })
    assert.equal(next?.choicesRef, undefined)
    assert.equal(next?.objectRef, "locked")
    assert.equal(activeControls({ ...view, warning: expiredTable }), undefined)
})

test("reload keeps only sealed selections or re-selection flags, never component names or table references", () => {
    const selected = selectedTable("orders", randomUUID())
    assert.equal(reloadSubject(selected.subject, "orders", false), "sealed")
    assert.equal(reloadSubject(selected.subject, "other", false), "reselect")
    assert.equal(reloadSubject(true, true, false), "sealed")
    assert.equal(reloadSubject(undefined, undefined, false, { selected: table }), "reselect")
    assert.equal(reloadSubject(undefined, undefined, true), "component")
    assert.equal(reloadSubject(undefined, undefined, false, { warning: expiredComponent }), "component")
    const thread = { conversationId: randomUUID(), sourceIds: [randomUUID()], dialogueRef: "sealed" }
    const item = { workspace: randomUUID(), sourceIds: thread.sourceIds, subject: "component", thread }
    assert.ok(tabDialoguesSchema.safeParse([item, { ...item, subject: "sealed", thread: { ...thread, events: ["undo"] } }]).success)
    assert.ok(!tabDialoguesSchema.safeParse([{ ...item, resumable: true }]).success)
    assert.ok(!tabDialoguesSchema.safeParse([{ ...item, thread: { ...thread, interrupted: true } }]).success)
    assert.ok(!tabDialoguesSchema.safeParse([{ ...item, selected }]).success)
    assert.ok(!tabDialoguesSchema.safeParse([{ ...item, instruction: "private" }]).success)
})
