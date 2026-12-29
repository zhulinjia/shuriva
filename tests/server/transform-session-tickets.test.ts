import assert from "node:assert/strict"
import test from "node:test"
import { TransformApprovals, TransformSessionTickets, TransformTicketMemory } from "../../server/workspaces/transform-session-tickets.js"

test("a second device can refresh over 256 leases without evicting active trials or crossing sessions", () => {
    const memory = new TransformTicketMemory()
    const trials = new TransformSessionTickets<{ check(): boolean }>(memory)
    const read = { fields: new Map([["value", true]]) }
    const first = trials.issue("first", { check: () => true }, read)
    const other = { fields: read.fields }
    for (let i = 0; i < 1025; i++) trials.issue("second", { check: () => false }, other)
    assert.ok(trials.require("first", first).value.check())
    assert.throws(() => trials.require("second", first), { reason: "workspace_transform_expired" })
    trials.require("first", first).expires = 0
    assert.throws(() => trials.require("first", first), { reason: "workspace_transform_expired" })
})

test("shared projections count once and exhausted byte budgets reject new tickets without dropping active ones", () => {
    const memory = new TransformTicketMemory(6800, 12000)
    const reads = new TransformSessionTickets(memory)
    const leases = new TransformSessionTickets(memory)
    const read = { description: "x".repeat(2000) }
    const initial = reads.issue("a", read)
    const lease = leases.issue("a", { read }, read)
    const busy = { reason: "workspace_transform_busy" }
    assert.throws(() => reads.issue("a", {}), busy)
    const other = reads.issue("b", { ...read })
    assert.throws(() => reads.issue("c", {}), busy)
    assert.equal(reads.require("a", initial).value, read)
    assert.ok(reads.require("b", other))
    reads.consume(initial)
    reads.consume(initial)
    assert.throws(() => reads.issue("a", { ...read }), busy)
    assert.ok(leases.require("a", lease))
    leases.consume(lease)
    assert.ok(reads.issue("a", { ...read }))
})

test("active proofs survive over 1024 other approvals and are forgotten only within their scope", () => {
    const grants = new TransformApprovals()
    const first = { session: "a", key: "one/id", proof: "original" }
    const other = { ...first, session: "b", proof: "other" }
    const last = { ...other, key: "two/id" }
    grants.grant(first)
    grants.grant(other)
    for (let i = 0; i < 1025; i++) grants.grant({ ...other, key: "one/" + i })
    grants.grant(last)
    assert.ok(grants.approved(first))
    assert.ok(grants.approved(other))
    const changed = { ...first, proof: "changed" }
    grants.grant(changed)
    assert.ok(!grants.approved(first))
    assert.ok(grants.approved(changed))
    grants.pruneSessions(session => session === "b")
    assert.ok(!grants.approved(changed))
    assert.ok(grants.approved(other))
    grants.forget("one", "id")
    assert.ok(!grants.approved(other))
    assert.ok(grants.approved({ ...other, key: "one/0" }))
    grants.forget("one")
    assert.ok(!grants.approved({ ...other, key: "one/0" }))
    assert.ok(grants.approved(last))
})
