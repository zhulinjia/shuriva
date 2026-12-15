import assert from "node:assert/strict"
import test from "node:test"
import { randomUUID } from "node:crypto"
import { transformBindingSchema } from "../../shared/schemas/browser-transform.js"
import { transformCandidateSchema, transformChangeSchema } from "../../shared/schemas/transform-edit.js"

test("source text and trial authorization are isolated from stored and historical descriptors", () => {
    const spec = { version: 1, kind: "browser-js", target: "name", scope: "value", output: "text" }
    const candidate = { componentId: "t", spec, source: "opaque" }
    const descriptor = { ...spec, id: randomUUID(), digest: "a".repeat(43), bindingFingerprint: "b".repeat(43) }
    const change = { action: "apply", ...candidate, priorDigest: null, confirmed: true, trial: randomUUID() }
    assert.ok(transformCandidateSchema.safeParse(candidate).success)
    assert.ok(transformChangeSchema.safeParse(change).success)
    assert.ok(transformBindingSchema.safeParse(descriptor).success)
    for (const extra of [{ source: "opaque" }, { trial: "test" }, { confirmed: true }, { ciphertext: "private" }]) {
        assert.ok(!transformBindingSchema.safeParse({ ...descriptor, ...extra }).success)
    }
    assert.ok(!transformCandidateSchema.safeParse(change).success)
    assert.ok(!transformChangeSchema.safeParse({ ...change, trial: "" }).success)
    assert.ok(!transformChangeSchema.safeParse({ ...change, confirmed: false }).success)
    assert.ok(!transformChangeSchema.safeParse({ ...change, action: "remove" }).success)
})
