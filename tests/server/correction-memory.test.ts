import assert from "node:assert/strict"
import test from "node:test"
import { CorrectionMemory } from "../../server/ai/correction-memory.js"
import type { Feedback } from "../../server/ai/validation-feedback.js"

const workspace = "propose_workspace"
const check = "validate_query"
const query: Feedback = { stage: "analysis", code: "sql_invalid", path: ["sql"], reason: "private SQL diagnostic" }

test("preflight identities survive reordering and do not treat a sibling pass as a repair", () => {
    const memory = new CorrectionMemory()
    const a = memory.subject({ tool: check, args: { sourceId: "private-1", sql: "private text" } })!
    const b = memory.subject({ tool: check, args: { sourceId: "private-2", sql: "private text" } })!
    assert.notEqual(a, b)
    assert.equal(memory.subject({ tool: check, args: { sql: "private text", sourceId: "private-1" } }), a)
    memory.reject(check, [{ ...query, callIndex: 0 }, { ...query, callIndex: 2 }],
        { subjects: new Map([[0, a], [2, b]]) })
    assert.partialDeepStrictEqual(memory.context(), [{ subject: a, callIndex: 0 }, { subject: b, callIndex: 2 }])
    memory.passed(check, { subject: b })
    assert.equal(memory.context()?.find(item => item.subject === a)?.status, "unverified")
    assert.equal(memory.context()?.find(item => item.subject === b)?.status, "passed")
    memory.reject(check, [{ ...query, callIndex: 1 }], { subjects: new Map([[1, a]]) })
    assert.partialDeepStrictEqual(memory.context()![0], { subject: a, callIndex: 1, attempts: 2 })
    assert.doesNotMatch(JSON.stringify(memory.context()), /private/)
    memory.rejectEnvelope([0, 2].map(callIndex => ({ ...query, tool: check, callIndex })))
    assert.equal(memory.context()!.filter(item => item.envelope).length, 2)
    let nested: Record<string, unknown> = {}
    for (let i = 0; i < 65; i++) nested = { nested }
    const deep = { tool: "check_workspace", args: nested }
    assert.notEqual(memory.subject(deep), memory.subject(deep))
})
const binding: Feedback = {
    stage: "binding", code: "control_field", path: ["candidate", "components", 0, "controls", 1, "field"],
    reason: "private field name",
}

test("repeat, cache and changed-input counts come from separate validation facts", () => {
    const memory = new CorrectionMemory()
    memory.passed(check)
    assert.equal(memory.context(), undefined)
    memory.reject(check, [query])
    const first = memory.context()
    assert.deepEqual(first, [{
        tool: check, stage: "analysis", code: "sql_invalid", path: ["sql"], attempts: 1, status: "failed",
    }])
    memory.reject(check, [{ ...query, cached: true }], { repeated: true })
    memory.reject(check, [query], { repeated: true })
    memory.reject(check, [query], { local: true })
    assert.deepEqual(memory.context(), [{
        ...first![0], attempts: 4, repeated: 2, cached: 1, changed: 1, method: "local",
    }])
    memory.passed(check)
    assert.partialDeepStrictEqual(memory.context(), [{ status: "passed", method: "resubmit", attempts: 5 }])
    assert.equal(first![0]!.status, "failed")
    assert.equal(new CorrectionMemory().context(), undefined)
})

test("a changed diagnostic cannot certify the prior check and a local pass resolves only the latest one", () => {
    const memory = new CorrectionMemory()
    memory.reject(workspace, [binding])
    const title: Feedback = { stage: "contract", path: ["candidate", "title"], code: "too_small", reason: "" }
    memory.reject(workspace, [title], { local: true })
    assert.partialDeepStrictEqual(memory.context(), [
        { status: "failed", code: "too_small", method: "local" },
        { status: "unverified", code: "control_field", path: binding.path },
    ])
    memory.reject(workspace, [binding])
    assert.partialDeepStrictEqual(memory.context(), [
        { status: "failed", code: "control_field", method: "resubmit", attempts: 2, changed: 1 },
        { status: "unverified", code: "too_small" },
    ])
    memory.passed(workspace, { local: true })
    memory.passed(workspace)
    assert.partialDeepStrictEqual(memory.context(), [
        { status: "passed", code: "control_field", method: "local", attempts: 3 },
        { status: "unverified", code: "too_small" },
    ])
})

test("auxiliary failures, successful lookups and cached probes cannot clear the main rejection", () => {
    const memory = new CorrectionMemory()
    memory.reject(workspace, [binding])
    const main = memory.context()![0]!
    memory.reject(check, [query], { probe: true })
    memory.reject(check, [{ ...query, cached: true }], { probe: true })
    memory.passed("describe_dataset", { probe: true })
    memory.passed(check)
    assert.deepEqual(memory.context()![0], main)
    assert.partialDeepStrictEqual(memory.context()![1], {
        tool: check, probe: true, attempts: 2, repeated: 1, cached: 1, status: "failed",
    })
    memory.passed(check, { probe: true })
    assert.deepEqual(memory.context()![0], main)
    assert.equal(memory.context()![1]!.status, "passed")
    memory.passed(workspace)
    assert.equal(memory.context()![0]!.status, "passed")
})

test("reusing a verified result retires unresolved checks without erasing a real pass or reactivating an earlier revision", () => {
    const memory = new CorrectionMemory()
    memory.reject(check, [query], { probe: true })
    memory.passed(check, { probe: true })
    memory.reject(workspace, [binding])
    memory.reused(workspace, false)
    memory.passed(workspace, { local: true })
    assert.partialDeepStrictEqual(memory.context(), [
        { tool: workspace, status: "retired", attempts: 1 },
        { tool: check, status: "passed", attempts: 2 },
    ])
    memory.reject(workspace, [binding])
    assert.partialDeepStrictEqual(memory.context()![0], { tool: workspace, status: "failed", attempts: 1 })
    assert.equal(memory.context()!.at(-1)?.status, "retired")
})

test("the public summary retains only contract slots and never reflects diagnostic content, keys or references", () => {
    const memory = new CorrectionMemory()
    const secret = "private_value"
    const unsafe = {
        ...query, path: ["candidate", "queries", 0, "parameters", "title", secret], reason: secret,
        tool: secret, constraint: { outputField: secret }, allowedProperties: [secret],
    }
    memory.reject(secret, [unsafe])
    memory.reject(check, [{ ...unsafe, code: secret }])
    assert.equal(memory.context(), undefined)
    memory.reject(workspace, [{ ...unsafe, stage: secret as Feedback["stage"] }])
    const path = ["candidate", "queries", 0, "parameters", "*", "*"]
    assert.deepEqual(memory.context(), [{ tool: workspace, code: query.code, path, status: "failed", attempts: 1 }])
    unsafe.path[0] = secret
    memory.context()![0]!.path[1] = secret
    assert.deepEqual(memory.context()![0]!.path, path)
    assert.doesNotMatch(JSON.stringify(memory.context()), /private|title/)
})

test("a tight wire budget projects whole diagnoses without losing the current failure or mutating history", () => {
    const memory = new CorrectionMemory()
    memory.reject(workspace, [binding])
    memory.passed(workspace)
    memory.reject(check, [query], { probe: true })
    const all = memory.context()!
    assert.equal(all[0]?.status, "failed")
    const first = all.slice(0, 1)
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
    assert.equal(memory.context(bytes(first) - 1), undefined)
    assert.deepEqual(memory.context(bytes(first)), first)
    assert.deepEqual(memory.context(bytes(all) - 1), first)
    assert.deepEqual(memory.context(bytes(all)), all)
    assert.deepEqual(memory.context(), all)
})

test("independent issues from one rejection remain addressable beyond the last pair of checks", () => {
    const memory = new CorrectionMemory()
    const issues = [0, 1, 2, 3].map(i => ({ ...binding, path: ["components", i, "queryId"] }))
    memory.reject(workspace, issues)
    assert.deepEqual(memory.context()?.map(i => i.path), issues.map(i => i.path))
    memory.reject(workspace, issues.slice(-1))
    assert.equal(memory.context()?.[0]?.attempts, 2)
    assert.equal(memory.context()?.filter(i => i.status === "unverified").length, 3)
    memory.passed(workspace)
    assert.equal(memory.context()?.filter(i => i.status === "passed").length, 1)
})

test("an admitted envelope retires only its own tool in a rejected batch", () => {
    const memory = new CorrectionMemory()
    memory.rejectEnvelope([{ ...query, tool: check }, { ...binding, tool: "describe_dataset" }])
    memory.admitted("describe_dataset")
    memory.passed("describe_dataset", { probe: true })
    const items = memory.context()!
    assert.equal(items.find(item => item.tool === check)?.status, "failed")
    assert.equal(items.find(item => item.tool === "describe_dataset")?.status, "retired")
    assert.ok(items.every(item => item.envelope))
})
