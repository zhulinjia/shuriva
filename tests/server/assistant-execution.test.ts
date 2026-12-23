import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { editPlanSchema } from "../../server/ai/schemas/edit-plan.js"
import { proposalSchema, proposeSqlSchema, queryDatasetInputSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { schemaFeedback } from "../../server/ai/validation-feedback.js"

const sourceId = randomUUID()
const read = { sourceId, tableName: "events", mode: "count" }

test("the four proposal boundaries explicitly reject a second business contract", () => {
    for (const old of [{ requirements: { reviewed: true } }, { revise: 1 }]) {
        for (const result of [
            editPlanSchema.safeParse({ actions: [{ kind: "other" }], ...old }),
            proposalSchema.safeParse({ mode: "create", candidate: {}, ...old }),
            proposeSqlSchema.safeParse({ sourceId, sql: "SELECT id FROM events", ...old }),
            queryDatasetInputSchema.safeParse({ ...read, ...old }),
        ]) {
            assert.ok(!result.success)
            assert.equal(schemaFeedback(result.error)[0]?.code, "unrecognized_keys")
        }
    }
})

test("a grouping cannot lose the raw field to a time bucket or silently ignore a measure", () => {
    const timeBucket = { field: "stamp", unit: "day" }
    for (const [conflict, expected] of [
        [{ groupBy: ["stamp"], timeBucket }, "groupBy"],
        [{ measure: { field: "id", fn: "countDistinct" } }, "measure"],
    ] as const) {
        const result = queryDatasetInputSchema.safeParse({ ...read, ...conflict })
        assert.ok(!result.success)
        const [issue] = schemaFeedback(result.error)
        assert.deepEqual(issue?.path, [expected])
        assert.ok(issue.reason)
        assert.doesNotMatch(JSON.stringify(issue), /stamp|events/)
    }
    assert.ok(queryDatasetInputSchema.safeParse({ ...read, timeBucket, groupBy: ["region"] }).success)
})
