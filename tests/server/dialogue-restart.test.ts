import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import Database from "better-sqlite3"
import { createApp } from "../../server/app.js"
import { AuthStore } from "../../server/auth/store.js"
import { createStorage } from "../../server/storage.js"
import type { Dialogue } from "../../server/ai/dialogue.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { EvidenceReferences } from "../../server/ai/evidence-references.js"
import { assistantResponseSchema, taskBlocker } from "../../shared/schemas/assistant-turn.js"
import { assistantTraceSchema } from "../../shared/schemas/assistant-trace.js"
import { assistantInput, readProposal, toolCall } from "../fixtures/assistant-input.js"
import { seedModelService } from "../fixtures/model-service.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"

test("a restart retains the blocked request for a retry and does not resume another login or replay its controls", async t => {
    const { app, storage, login, createSqliteFile, createSource } = await createFixture(t)
    const cookie = await login()
    const id = await createSource(cookie, "测试订单", createSqliteFile("paid", ["private-row"]))
    const input = { ...assistantInput({ instruction, datasourceIds: [id] }), conversationId: randomUUID() }
    seedModelService(storage, { provider: "custom", baseUrl: "https://example.test", apiKey: "fixture", model: input.aiModel.modelId })
    const inspect = toolCall("describe_dataset", { sourceId: id, tableName: "records", delivery: { goal: "create", requirements: [{ requirement: instruction }] } })
    const proposal = (field: string) => readProposal(id, "SELECT id, name AS order_no, status FROM records", [{
        type: "table", id: "orders", queryId: "q", title: "订单", controls: [
            { field, operator: "contains" }, { field: "status", operator: "eq" },
        ],
    }])
    const steps = [inspect, proposal("private_missing"), { kind: "finish", blocks: [
        { kind: "explanation", text: "筛选字段未匹配，未生成预览。" },
    ] }, inspect, proposal("order_no")]
    const sent: string[] = []
    let correcting = false
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        sent.push(String(init.body))
        if (sent.length === 3) {
            const pending = await app.inject({ url: "/api/assistant/turns/" + input.requestId + "/diagnostics", headers: { cookie } })
            correcting = pending.json().adjustingFilters === true
        }
        return Response.json(chatToolReply(steps.shift(), "assistant_step"))
    })
    const post = (server: typeof app, payload: object, loginCookie = cookie) => server.inject({
        method: "POST", url: "/api/assistant/turns", headers: { ...WRITE_HEADERS, cookie: loginCookie }, payload,
    })
    const first = await post(app, input)
    assert.equal(first.statusCode, 200, first.body)
    const failed = assistantResponseSchema.parse(first.json())
    assert.equal(taskBlocker(failed.blocks), "validation")
    assert.ok(correcting)
    const finished = await app.inject({ url: "/api/assistant/turns/" + input.requestId + "/diagnostics", headers: { cookie } })
    assert.equal(finished.json().adjustingFilters, undefined)
    assert.ok(failed.dialogueRef?.startsWith("s."))
    assert.equal(sent.length, 3)
    const other = await login()
    const next = createStorage(storage.dataDir)
    const restarted = await createApp(next)
    try {
        const retry = { ...input, requestId: randomUUID(), instruction: "重试一下", dialogueRef: failed.dialogueRef, restoreHistory: true }
        for (const [loginCookie, conversationId] of [[other, input.conversationId], [cookie, randomUUID()]] as const) {
            const denied = await post(restarted, { ...retry, requestId: randomUUID(), conversationId }, loginCookie)
            assert.equal(denied.statusCode, 409, denied.body)
            assert.equal(denied.json().code, "ai_dialogue_unavailable")
        }
        assert.equal(sent.length, 3)
        const response = await post(restarted, retry)
        assert.equal(response.statusCode, 200, response.body)
        const result = assistantResponseSchema.parse(response.json())
        assert.ok(result.blocks.some(block => block.kind === "draft"))
        assert.equal(result.transcript?.[0]?.question, instruction)
        assert.equal(sent.length, 5)
        assert.ok(sent[3]?.includes(instruction))
        assert.doesNotMatch(sent.join(""), /private_missing|private-row/)
        const db = new Database(join(storage.dataDir, "assistant-traces.sqlite"), { readonly: true })
        try {
            const reports = db.prepare<[], { report: string }>("SELECT report FROM traces ORDER BY seq").all()
                .map(row => assistantTraceSchema.parse(JSON.parse(row.report)))
            assert.equal(reports.length, 4)
            assert.ok(reports[0]?.events.some(({ event }) => event.kind === "rejection" && event.binding === "control_field" &&
                event.queryResolved && event.filterableCount === 3))
            assert.deepEqual(reports.slice(1).map(r => r.events.find(e => e.event.kind === "dialogue")?.event), [
                { kind: "dialogue", status: "session_changed" }, { kind: "dialogue", status: "context_changed" },
                { kind: "dialogue", status: "restarted" },
            ])
            assert.doesNotMatch(JSON.stringify(reports), /private_missing|private-row|搜索订单号|SELECT id|order_no/)
        } finally { db.close() }
    } finally {
        await restarted.close()
        next.close()
    }
})

test("large encrypted branches survive reopening, isolate tabs, and expire with their login", t => {
    const dir = mkdtempSync(join(tmpdir(), "shuriva-dialogue-"))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const first = createStorage(dir)
    const session = randomUUID()
    const other = randomUUID()
    const refs = new DialogueReferences(first)
    const dialogue: Dialogue = { id: randomUUID(), type: "dialogue", display: { anchor: "private", expires: Date.now() + 10_000 },
        turns: [{ id: randomUUID(), scope: "scope", user: "private-history".repeat(4000) }] }
    const evidence = new EvidenceReferences().issue(session, { type: "choices", digest: "ok", scope: "narrow" })
    let a: string, b: string, c: string
    try {
        const insert = first.db.prepare("INSERT INTO sessions VALUES (?,?)")
        for (const key of [session, other]) insert.run(key, Date.now() + 60_000)
        a = refs.issue(session, dialogue)
        b = refs.issue(session, { ...dialogue, reviewEdit: true })
        c = refs.issue(other, dialogue)
        assert.ok(a.startsWith("d.") && a !== b)
        assert.ok(refs.read(session, a).dialogue?.display)
        assert.doesNotMatch(JSON.stringify(first.db.prepare("SELECT * FROM assistant_dialogue_snapshots").all()), /private-history/)
    } finally { first.close() }
    const storage = createStorage(dir)
    try {
        const reopened = new DialogueReferences(storage)
        assert.deepEqual(reopened.read(session, a).dialogue?.turns, dialogue.turns)
        assert.equal(reopened.read(session, a).dialogue?.reviewEdit, undefined)
        assert.equal(reopened.read(session, b).dialogue?.reviewEdit, true)
        assert.equal(reopened.read(session, b).dialogue?.display, undefined)
        assert.equal(reopened.read(other, a).dialogue, undefined)
        assert.equal(reopened.read(session, a + "x").status, "invalid")
        assert.equal(reopened.read(session, "s." + storage.seal({ dialogue })).status, "invalid")
        assert.throws(() => new EvidenceReferences().read(session, evidence, "choices"), { reason: "ai_source_scope_changed" })
        const count = () => storage.db.prepare("SELECT count(*) FROM assistant_dialogue_snapshots").pluck().get()
        const auth = new AuthStore(storage.db)
        auth.revoke(session)
        assert.equal(reopened.read(session, a).status, "snapshot_missing")
        assert.equal(count(), 1)
        storage.db.prepare("UPDATE sessions SET expires_at=0 WHERE token_hash=?").run(other)
        assert.equal(reopened.read(other, c).status, "snapshot_missing")
        assert.throws(() => reopened.issue(other, dialogue), { code: "unauthorized" })
        auth.expire(Date.now())
        assert.equal(count(), 0)
    } finally { storage.close() }
})
