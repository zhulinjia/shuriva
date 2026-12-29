import assert from "node:assert/strict"

type FollowupContext = {
    purpose?: string
    instruction: string
    transformTargets?: { title: string; fields: { name: string; ref: string; existing?: boolean }[] }[]
    inputs?: { name: string }[]
}

let places = 0

// The previous script stays private across a reload. The model can still identify
// the only bound amount column by the current target metadata.
export function followupStep(context: FollowupContext) {
    assert.doesNotMatch(JSON.stringify(context), /member-only-|proposalDigest|toFixed\(|bindingFingerprint/)
    if (context.purpose === "write_transform") {
        assert.deepEqual(context.inputs?.map(item => item.name), ["amount"])
        return { kind: "call", tool: "write_transform", args: { source: "v => Number(v).toFixed(" + places + ")" } }
    }
    assert.equal(context.purpose, "edit_plan")
    const targets = context.transformTargets?.flatMap(table => table.fields
        .filter(field => field.name === "amount").map(field => ({ ...field, title: table.title })))
    assert.equal(targets?.length, 2)
    const next = context.instruction === "再多一位"
    const target = targets?.find(field => next ? field.existing : field.title === "第二张表")
    assert.ok(target)
    assert.equal(target.title, "第二张表")
    if (next) {
        assert.equal(targets?.filter(item => item.existing).length, 1)
        places = 3
    } else {
        assert.equal(context.instruction, "第二张表的金额保留两位小数")
        places = 2
    }
    return { kind: "call", tool: "plan_transform", args: {
        delivery: { goal: "edit", requirements: [{ requirement: context.instruction }] },
        requirement: context.instruction, targetRef: target.ref, scope: "value", output: "text",
    } }
}
