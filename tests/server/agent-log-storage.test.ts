import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { mkdtempDisposableSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { TurnTrace } from "../../server/ai/turn-trace.js"
import { LogCenter } from "../../server/operations/log-center.js"
import { SecretCodec } from "../../server/secrets.js"
import { agentLogDetailSchema, agentLogPageSchema } from "../../shared/schemas/agent-log.js"
import type { AssistantTrace } from "../../shared/schemas/assistant-trace.js"

const input = () => ({ requestId: randomUUID(), surface: "create" as const,
    aiModel: { provider: "custom" as const, serviceId: randomUUID(), serviceRevision: 1, modelId: "test-model" } })
const sample = (): AssistantTrace => {
    let value: AssistantTrace | undefined
    new TurnTrace(input(), randomUUID()).finish(report => { value = report }, "answer")
    assert.ok(value)
    return value
}
const detail = (text: string) => ({ kind: "detail" as const, category: "context" as const, data: { text } })
function setup(t: TestContext) {
    const folder = mkdtempDisposableSync(join(tmpdir(), "shuriva-log-"))
    const path = join(folder.path, "assistant-traces.sqlite")
    const codec = new SecretCodec(randomBytes(32))
    let now = Date.now()
    const open = (key: SecretCodec | null = codec) => new LogCenter(folder.path, () => now, key ?? undefined)
    let history = open()
    t.after(() => {
        history.close()
        folder.remove()
    })
    return {
        path, history, codec,
        reopen(key?: SecretCodec | null) {
            history.close()
            history = open(key)
            return history
        },
        at(time: number) { now = time },
    }
}

test("a running preview is claimed exactly once, keeps encrypted steps, and expires with its report", t => {
    const env = setup(t)
    const { history } = env
    const traceId = randomUUID()
    const draft = randomUUID()
    const workspaceId = randomUUID()
    const request = input()
    const trace = new TurnTrace(request, traceId, randomUUID(), history, draft)
    const event = detail("protected-synthetic-content")
    trace.detail(event)
    const first = agentLogDetailSchema.parse(history.execution(traceId))
    assert.partialDeepStrictEqual(first.summary, { state: "running", incomplete: true, detailed: true, outcome: "partial" })
    assert.deepStrictEqual(first.entries[0]?.event, event)
    assert.equal(history.executions({ scope: "unassigned" }).items[0]?.traceId, traceId)
    const create = (id: string) => history.record({ kind: "operation", code: "create", outcome: "succeeded",
        workspaceId: id, requestId: randomUUID(), startedAt: Date.now(), elapsedMs: 2 }, draft)
    create(workspaceId)
    create(randomUUID())
    assert.equal(history.execution(traceId).summary.workspaceId, workspaceId)
    trace.record({ kind: "stage", stage: "sources" })
    trace.finish(report => history.save(report, draft), "failed", undefined, "provider")
    assert.deepEqual(history.executions({ scope: "unassigned" }).items, [])
    const list = agentLogPageSchema.parse(history.executions({ id: request.requestId, workspaceId, outcome: "failed" }))
    assert.partialDeepStrictEqual(list.items[0]!, { state: "finished", incomplete: false, detailed: true, workspaceId, traceId, failure: "provider" })
    const raw = history.list(workspaceId, { kind: "ai" })
    assert.equal(raw.items[0]?.requestId, request.requestId)
    assert.doesNotMatch(JSON.stringify([raw, list, history.read(traceId, workspaceId)]), /protected-synthetic-content/)
    assert.ok(!readFileSync(env.path).includes("protected-synthetic-content"))
    assert.ok(!readFileSync(env.path + "-wal").includes("protected-synthetic-content"))
    const reopened = env.reopen()
    assert.deepEqual(reopened.execution(traceId).entries.map(item => item.event), [event, { kind: "stage", stage: "sources" }])
    const expiry = first.summary.startedAt + 14 * 86_400_000
    env.at(expiry - 1)
    assert.equal(reopened.execution(traceId).summary.state, "finished")
    env.at(expiry)
    assert.throws(() => reopened.execution(traceId), { code: "not_found" })
    assert.equal(reopened.executions({}).items.length, 0)
    reopened.start()
    const db = new Database(env.path, { readonly: true })
    try {
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM agent_entries").get(), { n: 0 })
        assert.deepEqual(db.prepare("SELECT count(*) AS n FROM agent_runs").get(), { n: 0 })
    } finally {
        db.close()
    }
})

test("unfinished traces survive restart, late and duplicate submissions cannot overwrite history", t => {
    const env = setup(t)
    const final = sample()
    const traceId = final.traceId
    const initial = { ...final, outcome: "partial" as const, incomplete: true }
    env.history.beginTrace(initial)
    env.history.appendTrace(traceId, { seq: 1, at: 1, event: detail("first") })
    env.history.save({ ...final, requestId: randomUUID() })
    assert.equal(env.history.execution(traceId).summary.state, "running")
    assert.throws(() => env.history.read(traceId, null), { code: "not_found" })
    const reopened = env.reopen()
    const before = reopened.execution(traceId)
    assert.partialDeepStrictEqual(before.summary, { state: "interrupted", incomplete: true, outcome: "partial", detailed: true })
    assert.deepEqual(before.entries.map(i => i.event), [detail("first")])
    reopened.beginTrace(initial)
    reopened.appendTrace(traceId, { seq: 2, at: 2, event: detail("unrelated") })
    reopened.save(final)
    assert.deepEqual(reopened.execution(traceId), before)
    assert.equal(reopened.executions({}).writeFailed, true)
})

test("unfinished executions are never business partials, workspace rows, model options or final-outcome cursors", t => {
    const env = setup(t)
    const { history } = env
    const workspaceId = randomUUID()
    const partial = { ...sample(), workspaceId, outcome: "partial" as const, model: "0000000000000001" }
    const done = { ...partial, traceId: randomUUID() }
    const pending = { ...partial, traceId: randomUUID(), model: "0000000000000002", incomplete: true }
    history.save(partial)
    history.beginTrace({ ...done, incomplete: true })
    history.save(done)
    history.beginTrace(pending)
    const check = (logs: LogCenter, state: "running" | "interrupted") => {
        const all = logs.executions({ workspaceId })
        assert.deepEqual(all.items.map(row => row.state), [state, "finished", "finished"])
        assert.deepEqual(logs.executions({ workspaceId, outcome: "partial" }).items.map(row => row.traceId),
            [done.traceId, partial.traceId])
        assert.deepEqual(logs.executions({ workspaceId, before: pending.traceId }).items.map(row => row.traceId),
            [done.traceId, partial.traceId])
        assert.deepEqual(logs.executions({ workspaceId, outcome: "partial", before: pending.traceId }).items, [])
        assert.deepEqual(logs.executions({ workspaceId, outcome: "partial", before: done.traceId }).items.map(row => row.traceId),
            [partial.traceId])
        const page = logs.list(workspaceId, {})
        assert.deepEqual(page.items.map(item => item.kind === "ai" && item.traceId), [done.traceId, partial.traceId])
        assert.deepEqual(page.models.map(m => m.model), [partial.model])
        assert.deepEqual(logs.list(workspaceId, { before: pending.traceId }).items, [])
        assert.throws(() => logs.read(pending.traceId, workspaceId), { code: "not_found" })
        assert.throws(() => logs.read(done.traceId, null), { code: "not_found" })
        assert.equal(logs.read(done.traceId, workspaceId).outcome, "partial")
    }
    check(history, "running")
    check(env.reopen(), "interrupted")
})

test("losing a stored entry before or after completion marks the timeline incomplete without hiding surviving steps", t => {
    const { history, path } = setup(t)
    history.start()
    const db = new Database(path)
    try {
        for (const position of ["before", "middle", "end", "all"]) {
            const traceId = randomUUID()
            const trace = new TurnTrace(input(), traceId, undefined, history)
            for (let i = 1; i <= 3; i++) trace.detail(detail("step " + i))
            const drop = db.prepare("DELETE FROM agent_entries WHERE trace = ? AND seq = ?")
            if (position === "before") drop.run(traceId, 2)
            trace.finish(history.save, "answer")
            if (position !== "before") {
                assert.equal(history.execution(traceId).summary.incomplete, false)
                if (position === "all") db.prepare("DELETE FROM agent_entries WHERE trace = ?").run(traceId)
                else drop.run(traceId, position === "end" ? 3 : 2)
            }
            const page = history.execution(traceId)
            assert.equal(history.executions({ id: traceId }).items[0]?.incomplete, true)
            assert.partialDeepStrictEqual(page.summary, { incomplete: true, outcome: "answer", state: "finished" })
            assert.deepEqual(page.entries.map(entry => entry.seq), position === "all" ? [] : position === "end" ? [1, 2] : [1, 3])
        }
    } finally {
        db.close()
    }
})

test("ambiguous writers stop at the last durable entry and missing steps stay explicitly incomplete", t => {
    const env = setup(t)
    const { history } = env
    const traceId = randomUUID()
    const first = new TurnTrace(input(), traceId, undefined, history)
    first.detail(detail("before-collision"))
    const collision = new TurnTrace(input(), traceId, undefined, history)
    collision.detail(detail("duplicate"))
    first.detail(detail("after-collision"))
    collision.finish(history.save, "answer")
    first.finish(history.save, "answer")
    const interrupted = history.execution(traceId)
    assert.equal(interrupted.summary.state, "interrupted")
    assert.equal(interrupted.summary.incomplete, true)
    assert.deepEqual(interrupted.entries.map(step => step.event), [detail("before-collision")])

    const final = sample()
    history.beginTrace({ ...final, outcome: "partial", incomplete: true })
    history.appendTrace(final.traceId, { seq: 1, at: 1, event: detail("valid") })
    history.appendTrace(final.traceId, { seq: 2, at: -1, event: detail("invalid") })
    history.appendTrace(final.traceId, { seq: 3, at: 3, event: detail("next") })
    history.save(final)
    assert.equal(history.executions({}).writeFailed, true)
    const detailPage = env.reopen().execution(final.traceId)
    assert.deepEqual(detailPage.entries.map(entry => entry.seq), [1, 3])
    assert.partialDeepStrictEqual(detailPage.summary, { state: "finished", incomplete: true })
})

test("a busy journal at startup still preserves an incomplete public report if the final write succeeds", t => {
    const { history, path } = setup(t)
    history.start()
    const writer = new Database(path)
    const traceId = randomUUID()
    const trace = writer.transaction(() => {
        const recording = new TurnTrace(input(), traceId, undefined, history)
        recording.detail(detail("missing"))
        recording.record({ kind: "stage", stage: "sources" })
        return recording
    }).immediate()
    writer.close()
    trace.finish(history.save, "answer")
    const result = history.execution(traceId)
    assert.partialDeepStrictEqual(result.summary, { state: "finished", incomplete: true, detailed: false })
    assert.deepEqual(result.entries.map(entry => entry.event), [{ kind: "stage", stage: "sources" }])
    assert.equal(history.executions({}).writeFailed, true)
})

test("execution pages hold stable across tied times, different workspaces and filtered cursors", t => {
    const { history } = setup(t)
    const prior = sample()
    const workspaceId = randomUUID()
    const other = randomUUID()
    const expected: string[] = []
    for (let i = 0; i < 53; i++) {
        const traceId = randomUUID()
        expected.unshift(traceId)
        history.save({ ...prior, traceId, workspaceId })
    }
    const foreign = randomUUID()
    history.save({ ...prior, workspaceId: other, traceId: foreign })
    history.save(prior)
    const filter = { workspaceId, from: prior.startedAt, until: prior.startedAt + 1, provider: prior.provider, model: prior.model,
        outcome: prior.outcome, conversationId: prior.conversationId, id: prior.requestId }
    const pages: string[] = []
    let before: string | undefined
    for (const count of [25, 25, 3]) {
        const page = history.executions({ ...filter, before })
        assert.equal(page.items.length, count)
        assert.ok(page.items.every(item => !item.detailed && item.state === "finished" && item.workspaceId === workspaceId))
        pages.push(...page.items.map(item => item.traceId))
        before = page.next ?? undefined
    }
    assert.equal(before, undefined)
    assert.deepEqual(pages, expected)
    assert.deepEqual(history.executions({ workspaceId, before: foreign }).items, [])
    assert.deepEqual(history.executions({ id: foreign, workspaceId }).items, [])
    assert.deepEqual(history.executions({ until: prior.startedAt }).items, [])
    assert.deepEqual(history.executions({ conversationId: randomUUID() }).items, [])
    assert.deepEqual(history.executions({ scope: "all" }).items.slice(0, 2).map(item => item.traceId), [prior.traceId, foreign])
    assert.deepEqual(history.executions({ scope: "unassigned" }).items.map(item => item.traceId), [prior.traceId])
})

test("large legacy reports, full timelines and oversize individual steps remain recoverable", t => {
    const { history } = setup(t)
    const id = randomUUID()
    const timeline = new TurnTrace(input(), id)
    for (let i = 0; i < 800; i++) timeline.record({ kind: "stage", stage: "sources" })
    timeline.finish(history.save, "answer")
    const report = history.read(id, null)
    assert.equal(report.events.length, 800)
    assert.ok(Buffer.byteLength(JSON.stringify(report)) > 32_768)
    assert.equal(report.incomplete, false)
    assert.equal(history.execution(id).summary.detailed, false)
    assert.equal(history.execution(id).next, 25)
    const end = history.execution(id, { after: 798 })
    assert.deepEqual(end.entries.map(item => item.seq), [799, 800])
    assert.equal(end.next, null)
    const traceId = randomUUID()
    const trace = new TurnTrace(input(), traceId, undefined, history)
    const large = "字".repeat(400_000)
    trace.detail(detail(large))
    for (let i = 0; i < 28; i++) trace.record({ kind: "stage", stage: "sources" })
    trace.finish(history.save, "cancelled")
    const first = history.execution(traceId)
    assert.equal(first.summary.outcome, "cancelled")
    assert.deepEqual(first.entries.map(item => item.event), [detail(large)])
    assert.equal(first.next, 1)
    const second = history.execution(traceId, { after: first.next })
    assert.equal(second.entries.length, 25)
    assert.equal(second.next, 26)
    const last = history.execution(traceId, { after: second.next })
    assert.deepEqual(last.entries.map(item => item.seq), [27, 28, 29])
    assert.equal(last.next, null)
})

test("failed writes never escape, malformed protected entries and swapped ciphertext cannot be read as another step", t => {
    const env = setup(t)
    const { history } = env
    const first = randomUUID()
    const second = randomUUID()
    for (const id of [first, second]) {
        const trace = new TurnTrace(input(), id, undefined, history)
        trace.detail(detail(id))
        trace.detail(detail("other"))
        trace.finish(history.save, "draft")
    }
    const db = new Database(env.path)
    try {
        const replace = db.prepare("UPDATE agent_entries SET encrypted_payload = (SELECT encrypted_payload FROM agent_entries WHERE trace = ? AND seq = ?) WHERE trace = ? AND seq = 1")
        replace.run(second, 1, first)
        assert.throws(() => history.execution(first), { code: "unavailable" })
        replace.run(second, 2, second)
        assert.throws(() => history.execution(second), { code: "unavailable" })
        const otherPurpose = env.codec.seal({ purpose: "other", traceId: first, entry: { seq: 1, at: 1, event: detail("other") } })
        db.prepare("UPDATE agent_entries SET encrypted_payload = ? WHERE trace = ? AND seq = 1").run(otherPurpose, first)
        assert.throws(() => history.execution(first), { code: "unavailable" })
    } finally { db.close() }
    const missingKey = env.reopen(null)
    assert.throws(() => missingKey.execution(second), { code: "unavailable" })
    const fresh = randomUUID()
    const trace = new TurnTrace(input(), fresh, undefined, missingKey)
    trace.detail(detail("never-in-plaintext"))
    trace.finish(missingKey.save, "failed")
    assert.equal(missingKey.executions({}).writeFailed, true)
    assert.equal(missingKey.execution(fresh).summary.incomplete, true)
    assert.deepEqual(missingKey.execution(fresh).entries, [])
    assert.ok(!readFileSync(env.path).includes("never-in-plaintext"))
    assert.ok(!readFileSync(env.path + "-wal").includes("never-in-plaintext"))
})
