import assert from "node:assert/strict"

type FollowupContext = {
    instruction: string
    toolCatalog?: { name: string; parameters?: { required?: string[] } }[]
    results: { tool: string }[]
    lastSavedEdit?: { id: string; change: string; fields?: string[] }[]
    recentEdits?: unknown
    fields?: Record<string, { field: string; display?: { precision?: number } }[]>
}

// Both tables bind the same query. Only the verified, saved change should
// identify which table and field the short follow-up refers to after reload.
export function followupStep(context: FollowupContext) {
    assert.doesNotMatch(JSON.stringify(context), /member-only-|proposalDigest/)
    assert.equal(context.recentEdits, undefined)
    const plan = context.toolCatalog?.find(t => t.name === "plan_workspace")
    assert.ok(plan?.parameters?.required?.includes("delivery"))
    let targetId = "paymentsSecond"
    let field = "amount"
    let precision = 2
    if (context.instruction === "再多一位") {
        assert.deepEqual(context.lastSavedEdit, [{ id: targetId, change: "updated", fields: [field] }])
        const change = context.lastSavedEdit[0]!
        targetId = change.id
        field = change.fields![0]!
        const current = context.fields?.[targetId]?.find(column => column.field === field)?.display?.precision
        assert.equal(current, 2)
        precision = current + 1
        if (!context.results.length) {
            const read = context.toolCatalog?.find(t => t.name === "list_workspace_capabilities")
            assert.ok(read && !read.parameters?.required?.includes("delivery"))
            return { kind: "call", tool: read.name, args: {} }
        }
        assert.deepEqual(context.results.map(result => result.tool), ["list_workspace_capabilities"])
    } else {
        assert.equal(context.instruction, "第二张表的金额保留两位小数")
        assert.equal(context.lastSavedEdit, undefined)
    }
    return { kind: "call", tool: "plan_workspace", args: {
        delivery: { goal: "edit", requirements: [{ requirement: context.instruction, proof: "column" }] },
        actions: [{ kind: "formatField", targetId, field, role: "column", display: { format: "number", precision } }],
    } }
}
