import assert from "node:assert/strict"
import test from "node:test"
import { editPlanSchema } from "../../server/ai/schemas/edit-plan.js"

test("planning distinguishes display intent from structural operations and never accepts executable data", () => {
    for (const kind of ["addView", "changeView"]) {
        const plan = { actions: [{ kind, targetId: "trend", chartType: "bar" }] }
        assert.deepEqual(editPlanSchema.parse(plan), plan)
        assert.equal(editPlanSchema.safeParse({ actions: [{ ...plan.actions[0], queryId: "hidden" }] }).success, false)
        assert.equal(editPlanSchema.safeParse({ actions: [{ kind, chartType: "bar" }] }).success, false)
    }
    for (const kind of ["move", "copy", "remove", "layout", "other"]) {
        const target = ["move", "copy", "remove"].includes(kind) ? { targetId: "trend" } : {}
        assert.ok(editPlanSchema.safeParse({ actions: [{ kind, ...target }] }).success)
    }
    for (const action of [{ kind: "update", targetId: "trend", aspect: "query", queryChanges: { orderBy: true } }, { kind: "add", outputs: ["line"] },
        { kind: "workspace", aspect: "title" }]) assert.ok(editPlanSchema.safeParse({ actions: [action] }).success)
    for (const actions of [[], [{ kind: "update" }], [{ kind: "update", targetId: "trend" }], [{ kind: "update", aspect: "query" }],
        [{ kind: "add", count: 1 }], [{ kind: "other" }, { kind: "add" }], [{ kind: "remove" }], [{ kind: "add", sql: "x" }]]) {
        assert.equal(editPlanSchema.safeParse({ actions }).success, false)
    }
})
