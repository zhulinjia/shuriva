import assert from "node:assert/strict"
import { randomBytes, randomUUID } from "node:crypto"
import { Agent } from "node:http"
import { createConnection } from "node:net"
import { test, type TestContext } from "node:test"
import { setTimeout as sleep } from "node:timers/promises"
import { SandboxApi, SandboxNotSent, type RefundCommand } from "../../server/actions/sandbox-api.js"
import { startRefundSandbox } from "../fixtures/refund-sandbox.js"

const allow = () => {}

async function fixture(t: TestContext) {
    const sandbox = await startRefundSandbox()
    const api = new SandboxApi(sandbox.endpoint)
    t.after(async () => {
        await api.close()
        await sandbox.close()
    })
    const command: RefundCommand = {
        executionId: randomUUID(), resourceId: randomUUID(), key: 1, digest: randomBytes(32).toString("hex"),
    }
    return { api, sandbox, command, calls: sandbox.calls }
}

test("lost refund reply is reconciled by execution ID only, without another submission", async (t) => {
    const { sandbox, api, command, calls } = await fixture(t)
    sandbox.mode = "disconnect"
    assert.equal(await api.submit(command, allow), "unknown")
    assert.deepEqual(calls, { posts: 1, gets: 0, accepted: 1 })
    sandbox.mode = "missing"
    assert.equal(await api.status(command, allow), "unknown")
    sandbox.mode = "disconnect"
    assert.equal(await api.status(command, allow), "accepted")
    assert.deepEqual(calls, { posts: 1, gets: 2, accepted: 1 })
})

test("the test service enforces idempotency and separately protects the resource and row", async (t) => {
    const { sandbox, api, command, calls } = await fixture(t)
    const submit = () => api.submit(command, allow)
    assert.deepEqual(await Promise.all([submit(), submit()]), ["accepted", "accepted"])
    assert.equal(await api.submit({ ...command, key: 2 }, allow), "unknown")
    assert.equal(await api.submit({ ...command, executionId: randomUUID() }, allow), "rejected")
    assert.equal(calls.accepted, 1)
    sandbox.mode = "reject"
    const other = { ...command, executionId: randomUUID(), key: 2 }
    assert.equal(await api.submit(other, allow), "rejected")
    sandbox.mode = "accept"
    assert.equal(await api.status(other, allow), "rejected")
    assert.equal(await api.submit({ ...other, executionId: randomUUID() }, allow), "accepted")
    assert.equal(calls.accepted, 2)
})

test("invalid commands, endpoints and revoked authorizations are blocked before HTTP dispatch", async (t) => {
    const { sandbox, api, command, calls } = await fixture(t)
    const denied = { reason: "action_unavailable" }
    for (const patch of [{ key: 0 }, { key: 1.5 }, { key: 2 ** 53 }, { executionId: "../" }, { resourceId: "a" },
        { digest: "a".repeat(63) }, { url: "http://127.0.0.1/" }]) {
        await assert.rejects(api.submit({ ...command, ...patch }, allow), denied)
    }
    for (const patch of [{ port: 80 }, { port: 65536 }, { port: 1234.5 }, { serviceId: "../" }, { secret: "short" }]) {
        const invalid = new SandboxApi({ ...sandbox.endpoint, ...patch })
        await assert.rejects(invalid.status(command, allow), denied)
        await invalid.close()
    }
    let authorized = true
    const current = () => {
        if (!authorized) throw new Error("revoked")
    }
    const submit = api.submit(command, current)
    authorized = false
    await assert.rejects(submit, /revoked/)
    await assert.rejects(api.status(command, current), /revoked/)
    assert.deepEqual(calls, { posts: 0, gets: 0, accepted: 0 })
})

test("the connected socket must match both the approved address and port before sending", async (t) => {
    const { api, command, calls, sandbox } = await fixture(t)
    let mismatch = "remoteAddress"
    t.mock.method(Agent.prototype, "createConnection", () => {
        const socket = createConnection({ host: "127.0.0.1", port: sandbox.endpoint.port })
        Object.defineProperty(socket, mismatch, { value: mismatch === "remoteAddress" ? "127.0.0.2" : 80 })
        return socket
    })
    await assert.rejects(api.submit(command, allow), SandboxNotSent)
    mismatch = "remotePort"
    assert.equal(await api.status(command, allow), "unknown")
    assert.deepEqual(calls, { posts: 0, gets: 0, accepted: 0 })
})

test("a valid signature cannot substitute for matching the entire command and service", async (t) => {
    const { api, sandbox, command, calls } = await fixture(t)
    const wrong = new SandboxApi({ ...sandbox.endpoint, secret: randomBytes(32).toString("hex") })
    assert.equal(await wrong.submit(command, allow), "unknown")
    await wrong.close()
    assert.equal(calls.accepted, 0)
    assert.equal(await api.submit(command, allow), "accepted")
    for (const patch of [{ key: 2 }, { digest: "a".repeat(64) }, { resourceId: randomUUID() }]) {
        assert.equal(await api.status({ ...command, ...patch }, allow), "unknown")
    }
    for (const mode of ["wrongId", "wrongService", "wrongSignature", "refunded", "duplicate", "echo"] as const) {
        sandbox.mode = mode
        assert.equal(await api.status(command, allow), "unknown", mode)
    }
    assert.equal(calls.accepted, 1)
})

test("redirects are not followed, malformed and oversized responses never yield a terminal outcome", async (t) => {
    const { api, sandbox, command, calls } = await fixture(t)
    sandbox.mode = "redirect"
    assert.equal(await api.submit(command, allow), "unknown")
    assert.deepEqual(calls, { posts: 1, gets: 0, accepted: 0 })
    sandbox.mode = "bad"
    assert.equal(await api.submit(command, allow), "unknown")
    for (const mode of ["oversize", "chunked", "wrongType", "truncated", "redirect"] as const) {
        sandbox.mode = mode
        assert.equal(await api.status(command, allow), "unknown", mode)
    }
    assert.deepEqual(calls, { posts: 2, gets: 5, accepted: 1 })
})

test("a trickling response hits the absolute timeout and shutdown cancels pending reconciliation", { timeout: 8_000 }, async (t) => {
    const { api, command, sandbox, calls } = await fixture(t)
    sandbox.mode = "timeout"
    assert.equal(await api.submit(command, allow), "unknown")
    const status = api.status(command, allow)
    while (!calls.gets) await sleep(10, undefined, { signal: t.signal })
    await api.close()
    assert.equal(await status, "unknown")
    await assert.rejects(api.submit(command, allow), { reason: "action_unavailable" })
    assert.deepEqual(calls, { posts: 1, gets: 1, accepted: 1 })
})
