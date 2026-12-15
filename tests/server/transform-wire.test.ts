import assert from "node:assert/strict"
import test from "node:test"
import { inputSize, validJob, validReply, type SandboxJob } from "../../src/app/community/workspaces/runtime/transforms/protocol.js"

const job: SandboxJob = { scope: "row", output: "text", checkOnly: false, inputs: [{ label: 1 }], source: "opaque" }

test("worker envelope rejects sparse rows, extra keys, inconsistent field sets and unsupported values", () => {
    assert.equal(validJob(job), true)
    const sparse = job.inputs.slice()
    sparse[4] = { label: 2 }
    assert.equal(validJob({ ...job, inputs: sparse }), false)
    delete sparse[0]
    assert.equal(validJob({ ...job, inputs: sparse }), false)
    assert.equal(validJob({ ...job, inputs: [{ label: 2 }, { label: 1, extra: "x" }] }), false)
    assert.equal(inputSize([{ label: Number.POSITIVE_INFINITY }]), Infinity)
    assert.equal(validJob({ ...job, inputs: [{ label: 1 }, { private: "extra" }] }), false)
    assert.equal(validJob({ ...job, inputs: [Object.fromEntries(Array.from({ length: 101 }, (_, i) => [i, i]))] }), false)
    assert.equal(inputSize([{ label: 1 }, { private: 2 }]), Infinity)
    assert.equal(inputSize([{ "": "extra" }]), Infinity)
    assert.equal(inputSize([{ ["a".repeat(256)]: 1 }]), Infinity)
    const rows = [{ '方"案': "格式\n", index: 42 }, { '方"案': "金额", index: 12 }]
    assert.equal(inputSize(rows), new TextEncoder().encode(JSON.stringify(rows)).length)
    assert.equal(inputSize([{ field: "\n".repeat(270_000) }]), Infinity)
    assert.deepEqual(validReply({ ok: true, values: ["测试"] }, job, 8), { ok: false, code: "limit" })
    assert.deepEqual(validReply({ ok: false, code: "private" }, job), { ok: false, code: "contract_invalid" })
    for (const code of ["entry_missing", "entry_ambiguous", "entry_async"]) {
        const reply = { ok: false, code }
        const check = { ...job, checkOnly: true, inputs: [] }
        assert.deepEqual(validReply(reply, check), reply)
        assert.deepEqual(validReply(reply, job), { ok: false, code: "contract_invalid" })
        assert.deepEqual(validReply({ ...reply, details: "private" }, check), { ok: false, code: "contract_invalid" })
    }
})
