import assert from "node:assert/strict"
import test from "node:test"
import { TurnProgress } from "../../server/ai/turn-progress.js"

test("warnings, repeated attempts and split recovery share a limit but retain independent evidence", () => {
    for (const limit of [1, 2, 3]) {
        const progress = new TurnProgress(limit)
        for (let i = 0; i <= limit; i++) {
            assert.equal(progress.attempt("same", "bad"), i < limit)
            assert.equal(progress.lastChanceToAdvance, i + 1 >= limit)
            assert.equal(progress.proposalStalled("x"), i >= limit)
        }
        progress.observed()
        assert.ok(progress.attempt("same", "bad"))
        assert.ok(progress.proposalStalled("x"))
        assert.equal(progress.proposalStalled("y"), false)
    }
})

const select = "SELECT id FROM ledger"

test("new evidence invalidates cached failures, parameter order does not change the decision", () => {
    const progress = new TurnProgress(1)
    const a = { sql: select, parameters: { a: 1, b: "b" } }
    const b = { parameters: { b: "b", a: 1 }, sql: select }
    progress.remember(a, { ok: false, code: "invalid_input", message: "invalid" })
    assert.ok(progress.previous(b))
    assert.ok(progress.attempt(a, "invalid"))
    assert.ok(!progress.attempt(b, "invalid"))
    assert.ok(progress.attempt({ ...a, parameters: { a: 2, b: "b" } }, "invalid"))
    progress.observed()
    assert.equal(progress.previous(b), undefined)
    assert.ok(progress.attempt(b, "invalid"))
})
