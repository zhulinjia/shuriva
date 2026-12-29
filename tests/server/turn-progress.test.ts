import { TurnResults } from "../../server/ai/turn-results.js"
import assert from "node:assert/strict"
import test from "node:test"
import { TurnProgress } from "../../server/ai/turn-progress.js"

test("C21 warnings and repeated attempts share one limit and a verified binding changes the evidence", () => {
    for (const limit of [1, 2, 3]) {
        const progress = new TurnProgress(limit)
        for (let i = 0; i <= limit; i++) {
            assert.equal(progress.attempt("same", "bad"), i < limit)
            assert.equal(progress.lastChanceToAdvance, i + 1 >= limit)
        }
        assert.ok(progress.attempt("same", "bad", "new binding"))
        assert.equal(progress.attempt("same", "bad"), false)
        progress.observed()
        assert.ok(progress.attempt("same", "bad"))
    }
})

const select = "SELECT id FROM ledger"
const invalid = { ok: false as const, code: "invalid_input" as const, message: "invalid",
    validation: [{ code: "invalid_type", reason: "invalid", path: [], stage: "contract" as const }] }

test("C27 temporary failures and truncated fingerprints cannot suppress validation", () => {
    const progress = new TurnProgress(2)
    for (const failure of [
        { ok: false, code: "unavailable", message: "invalid" } as const,
        { ...invalid, validation: [{ code: "sql_invalid", stage: "prepare" as const, path: ["sql"], reason: "invalid" }] },
        { ...invalid, validation: [{ code: "unavailable_dependency", stage: "analysis" as const, path: [], reason: "invalid" }] },
        { ...invalid, validation: undefined },
    ]) {
        progress.remember(select, failure)
        assert.equal(progress.previous(select), undefined)
    }
    const deep = (value: string) => Array.from({ length: 68 }).reduce<unknown>(node => [node], value)
    progress.remember(deep("a"), invalid)
    assert.equal(progress.previous(deep("b")), undefined)
})

test("new evidence invalidates cached failures, parameter order does not change the decision", () => {
    const progress = new TurnProgress(1)
    const a = { sql: select, parameters: { a: 1, b: "b" } }
    const b = { parameters: { b: "b", a: 1 }, sql: select }
    progress.remember(a, invalid)
    assert.ok(progress.previous(b))
    assert.ok(progress.attempt(a, "invalid"))
    assert.ok(!progress.attempt(b, "invalid"))
    assert.ok(progress.attempt({ ...a, parameters: { a: 2, b: "b" } }, "invalid"))
    progress.observed()
    assert.equal(progress.previous(b), undefined)
    assert.ok(progress.attempt(b, "invalid"))
})


test("B21–22 the first deferred page advances once through either path and mixed batches count once", () => {
    for (const explicit of [true, false]) {
        const results = new TurnResults()
        const progress = new TurnProgress(2)
        for (const ref of ["r1", "r2", "r3"]) results.add({ observation: { ref, tool: "describe_workspace", data: { text: ref.repeat(512) } } })
        const restore = (refs: string[]) => {
            results.window(1, true)
            const advanced = explicit ? results.recall({ refs }) : refs.map(ref => results.restore(ref)).some(Boolean)
            results.consumeWindow()
            return progress.read(advanced)
        }
        assert.ok(progress.read(false))
        assert.ok(restore(["r1"]))
        assert.equal(progress.lastChanceToAdvance, false)
        assert.ok(restore(["r1"]))
        assert.equal(progress.lastChanceToAdvance, true)
        assert.ok(restore(["r1", "r2"]))
        assert.equal(progress.lastChanceToAdvance, false)
        assert.ok(restore(["r2"]))
        assert.equal(restore(["r1"]), false)
    }
})

test("B24 an unrelated status update cannot erase a failed binding or give it a new allowance", () => {
    const progress = new TurnProgress(1)
    progress.remember("binding", invalid)
    assert.ok(progress.attempt("binding", "invalid"))
    assert.ok(progress.attempt("update_task_progress", [{ id: "t1", status: "pending" }]))
    assert.equal(progress.previous("binding"), invalid)
    assert.equal(progress.attempt("binding", "invalid"), false)
})
