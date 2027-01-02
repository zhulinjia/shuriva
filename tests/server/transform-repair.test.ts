import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { transformKey } from "../../server/workspaces/transform-access.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL } from "../../shared/schemas/browser-transform.js"
import { TRANSFORM_READ_HEADER, transformProposalSchema } from "../../shared/schemas/transform-access.js"
import type { TransformCandidate } from "../../shared/schemas/transform-edit.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

const candidate: TransformCandidate = { componentId: "table", source: "opaque bytes", spec: {
    version: 1, kind: "browser-js", target: "name", scope: "value", output: "text",
} }
const fixed = { ...candidate, source: "different opaque bytes" }
const actor = { session: "session", assertCurrent() {} }
const editor = { kind: "saved" as const, workspaceId: randomUUID(), revision: 1, localRevision: 1,
    document: workspaceDocumentSchema.parse({ ...documentFor(randomUUID()), version: 3 }) }
const read = { scope: { kind: "saved" as const, baseline: { id: editor.workspaceId, revision: editor.revision } },
    documentKey: transformKey(editor.document) }
const trial = { ...candidate, read: "a".repeat(43), confirmed: true as const }
const invalid = { reason: "workspace_transform_proposal_expired" }

function deferredCandidate() {
    let resolve!: (value: TransformCandidate) => void
    const promise = new Promise<TransformCandidate>((done) => { resolve = done })
    return { promise, resolve }
}

function fixture(t: TestContext) {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    const input = { editor, session: actor.session, candidate, assertCurrent() {}, repair: async () => fixed }
    const repair = (ref: string) => tickets.repair({ ref, code: "syntax_invalid" }, actor, new AbortController().signal)
    return { tickets, input, repair }
}

test("repair atomically consumes the only model call before awaiting and blocks old trials", async (t) => {
    const { tickets, input, repair } = fixture(t)
    const pending = deferredCandidate()
    let sent = 0
    const { ref } = tickets.issue({ ...input, repair: (code, _signal, check) => {
        check()
        assert.equal(code, "syntax_invalid")
        sent++
        return pending.promise
    } })
    const active = repair(ref)
    await assert.rejects(repair(ref), invalid)
    for (const payload of [trial, { ...trial, proposalRef: ref }, { ...trial, source: "manual change" }]) {
        assert.throws(() => tickets.startTrial(payload, actor, read), invalid)
    }
    pending.resolve(fixed)
    const next = await active
    assert.deepEqual(next.candidate, fixed)
    assert.notEqual(next.ref, ref)
    await assert.rejects(repair(ref), invalid)
    await assert.rejects(repair(next.ref), invalid)
    for (const payload of [trial, { ...trial, proposalRef: ref }, { ...trial, proposalRef: next.ref }, { ...trial, ...fixed }]) {
        assert.throws(() => tickets.startTrial(payload, actor, read), invalid)
    }
    const checked = tickets.startTrial({ ...trial, ...fixed, proposalRef: next.ref }, actor, read)
    assert.ok(checked)
    checked()
    assert.equal(sent, 1)
})

test("candidate identity is pinned, session scoped, time limited and invalidated on scope changes", async (t) => {
    const { tickets, input, repair } = fixture(t)
    const { ref } = tickets.issue(input)
    const payload = { ...trial, proposalRef: ref }
    const other = { ...actor, session: "other" }
    assert.deepEqual(tickets.cancel(ref, other), { cancelled: true })
    assert.throws(() => tickets.startTrial(payload, other, read), invalid)
    assert.throws(() => tickets.startTrial(payload, actor, { ...read, documentKey: "changed" }), invalid)
    assert.throws(() => tickets.startTrial(payload, actor, { ...read, scope: { kind: "draft" } }), invalid)
    assert.throws(() => tickets.startTrial({ ...payload, spec: { ...candidate.spec, scope: "row" } }, actor, read), invalid)
    delete process.env.SHURIVA_BROWSER_TRANSFORMS_AI
    assert.throws(() => tickets.issue(input), invalid)
    await assert.rejects(repair(ref), invalid)
    process.env.SHURIVA_BROWSER_TRANSFORMS_AI = "1"
    delete process.env.SHURIVA_BROWSER_TRANSFORMS
    assert.throws(() => tickets.issue(input), invalid)
    process.env.SHURIVA_BROWSER_TRANSFORMS = "1"
    await assert.rejects(repair(ref), invalid)
    const fresh = tickets.issue(input)
    const future = performance.now() + 120_001
    const time = t.mock.method(performance, "now", () => future)
    await assert.rejects(repair(fresh.ref), invalid)
    time.mock.restore()
    let revoked = false
    const live = tickets.issue({ ...input, assertCurrent() { if (revoked) throw Error("private") } })
    const verify = tickets.startTrial({ ...trial, proposalRef: live.ref }, actor, read)
    assert.ok(verify)
    revoked = true
    assert.throws(verify, invalid)
})

test("changed fields, source scope, cancellation, timeout and provider errors cannot reopen a proposal", async (t) => {
    const { tickets, input, repair } = fixture(t)
    for (const result of [{ ...fixed, componentId: "other" }, { ...fixed, spec: { ...fixed.spec, scope: "row" as const } }]) {
        const { ref } = tickets.issue({ ...input, repair: async () => result })
        await assert.rejects(repair(ref), invalid)
        await assert.rejects(repair(ref), invalid)
    }
    const { ref } = tickets.issue({ ...input, repair: async () => { throw Error("private bytes") } })
    await assert.rejects(repair(ref), { reason: "workspace_transform_repair_failed" })
    await assert.rejects(repair(ref), invalid)
    const pending = deferredCandidate()
    let stopped = false
    const wait = tickets.issue({ ...input, repair: async (_code, signal) => {
        signal.addEventListener("abort", () => { stopped = true })
        return pending.promise
    } })
    const inFlight = repair(wait.ref)
    tickets.cancel(wait.ref, actor)
    pending.resolve(fixed)
    await assert.rejects(inFlight, invalid)
    assert.equal(stopped, true)
    let valid = true
    const revoked = tickets.issue({ ...input, assertCurrent() { if (!valid) throw Error("private") }, repair: async () => {
        valid = false
        return fixed
    } })
    await assert.rejects(repair(revoked.ref), invalid)
})

test("activation changes invalidate stale candidates but unrelated tickets do not evict a valid proposal", async (t) => {
    const { input } = fixture(t)
    let epoch = "first"
    const tickets = new TransformTickets(() => epoch)
    const document = workspaceDocumentSchema.parse({ ...editor.document, components: [{ ...editor.document.components[0],
        transforms: [{ ...candidate.spec, id: randomUUID(), digest: "z".repeat(43), bindingFingerprint: "x".repeat(43) }] }] })
    const attempt = () => tickets.issue({ ...input, editor: { ...editor, document } })
    const { ref } = attempt()
    epoch = "paused"
    const payload = { ...trial, proposalRef: ref }
    assert.throws(() => tickets.startTrial(payload, actor, { ...read, documentKey: transformKey(document) }), invalid)
    const latest = attempt()
    for (let i = 0; i < 32; i++) tickets.issue({ ...input, session: "other " + i })
    const controller = new AbortController()
    assert.deepEqual((await tickets.repair({ ref: latest.ref, code: "syntax_invalid" }, actor, controller.signal)).candidate, fixed)
    const pending = attempt()
    tickets.dispose()
    await assert.rejects(tickets.repair({ ref: pending.ref, code: "syntax_invalid" }, actor, controller.signal), invalid)
})

test("identical source text for 100 distinct display targets has independent preview tickets and separately checked writes", t => {
    const { tickets, input } = fixture(t)
    t.after(() => tickets.dispose())
    const proposals = Array.from({ length: 100 }, (_, index) => tickets.issue({
        ...input, candidate: { ...candidate, spec: { ...candidate.spec, target: "field" + index } },
    }))
    for (const proposal of proposals) {
        const trialInput = { ...trial, ...proposal.candidate, proposalRef: proposal.ref }
        assert.ok(tickets.startTrial(trialInput, actor, read))
        assert.ok(tickets.startTrial(trialInput, actor, read))
        tickets.cancel(proposal.ref, actor)
        assert.throws(() => tickets.startTrial(trialInput, actor, read), invalid)
    }
})

test("only the exact proposal may be retried and previews close the model feedback channel", async t => {
    const { tickets, input, repair } = fixture(t)
    const { ref } = tickets.issue(input)
    const original = { ...trial, proposalRef: ref }
    assert.throws(() => tickets.startTrial(trial, actor, read), invalid)
    assert.throws(() => tickets.startTrial({ ...original, source: "hand edited" }, actor, read), invalid)
    assert.throws(() => tickets.startTrial({ ...original, spec: { ...original.spec, scope: "page" } }, actor, read), invalid)
    const check = tickets.startTrial(original, actor, read)
    await assert.rejects(repair(ref), invalid)
    assert.ok(tickets.startTrial(original, actor, read))
    tickets.cancel(ref, actor)
    assert.throws(check, invalid)
    assert.throws(() => tickets.startTrial(original, actor, read), invalid)
})

test("real Community routes share trial authority, reject extra data and support idempotent cancellation", async (t) => {
    enableTransformProposals(t)
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const other = await login()
    const datasourceId = await createSource(cookie, "local", createSqliteFile("fixture", ["private record"]))
    const document = workspaceDocumentSchema.parse({ ...documentFor(datasourceId), version: 3 })
    const saved = new WorkspaceStore(storage).create(document)
    const headers = { ...WRITE_HEADERS, cookie, [TRANSFORM_HEADER]: TRANSFORM_PROTOCOL, [TRANSFORM_READ_HEADER]: "1" }
    const post = (path: string, payload: object, patch: Record<string, string> = {}) =>
        app.inject({ method: "POST", url: "/api/" + path, payload, headers: { ...headers, ...patch } })
    const cancel = "assistant/transform-cancel"
    const repair = "assistant/transform-repair"
    const trialEndpoint = "workspaces/transforms/trial"
    const capture = t.mock.method(TransformTickets.prototype, "cancel")
    const empty = await post(cancel, { ref: "z".repeat(43) })
    assert.deepEqual(empty.json(), { cancelled: true })
    const call = capture.mock.calls[0]!
    const tickets = call.this as TransformTickets
    const session = call.arguments[1].session
    capture.mock.restore()
    const sent: string[] = []
    const issue = () => tickets.issue({ session, editor: { ...editor, document, workspaceId: saved.id }, candidate,
        assertCurrent() {}, repair: async (code) => { sent.push(code); return fixed } })
    const page = await post("workspaces/" + saved.id + "/query", { revision: 1, componentId: candidate.componentId })
    const current = { ...trial, read: page.json().transformRead }
    const { ref } = issue()
    const request = { ref, code: "contract_invalid" }
    for (const patch of [{ source: candidate.source }, { row: "private record" }, { error: "private message" }, { code: "runtime_invalid" }]) {
        const rejected = await post(repair, { ...request, ...patch })
        assert.equal(rejected.statusCode, 400)
        assert.doesNotMatch(rejected.body, /private|opaque/)
    }
    assert.equal((await post(repair, request, { cookie: other })).statusCode, 409)
    assert.equal((await post(repair, request, { [TRANSFORM_HEADER]: "0" })).statusCode, 409)
    assert.equal((await post(trialEndpoint, current)).statusCode, 409)
    assert.equal((await post(trialEndpoint, { ...current, proposalRef: ref })).statusCode, 200)
    assert.equal((await post(repair, request)).statusCode, 409)
    assert.deepEqual(sent, [])
    const next = issue()
    const response = await post(repair, { ...request, ref: next.ref })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.headers["cache-control"], "no-store")
    const fixedProposal = transformProposalSchema.parse(response.json())
    assert.deepEqual(fixedProposal.candidate, fixed)
    assert.deepEqual(sent, ["contract_invalid"])
    for (let i = 0; i < 2; i++) assert.deepEqual((await post(cancel, { ref: fixedProposal.ref })).json(), { cancelled: true })
    assert.equal((await post(trialEndpoint, { ...current, ...fixed, proposalRef: fixedProposal.ref })).statusCode, 409)
    assert.equal((await post(repair, { ...request, ref: fixedProposal.ref })).statusCode, 409)
    assert.deepEqual(sent, ["contract_invalid"])
})

test("synthetic examples stay outside the bound candidate through correction and trial", async t => {
    const { tickets, input, repair } = fixture(t)
    t.after(() => tickets.dispose())
    const example = { inputs: [{ name: "synthetic" }], expected: ["original"] }
    const corrected = { ...example, expected: ["corrected"] }
    const proposal = tickets.issue({ ...input, example, repair: async () => ({ ...fixed, example: corrected }) })
    assert.deepEqual(proposal.example, example)
    assert.deepEqual(proposal.candidate, candidate)
    const next = await repair(proposal.ref)
    assert.deepEqual(next.example, corrected)
    assert.deepEqual(next.candidate, fixed)
    const check = tickets.startTrial({ ...trial, ...fixed, proposalRef: next.ref }, actor, read)
    check()
    assert.ok(!Object.hasOwn(check, "example"))
    assert.throws(() => tickets.issue({ ...input, example: { ...example, expected: [] } }))
})
