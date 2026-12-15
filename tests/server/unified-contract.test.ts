import { test } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantResponseSchema } from "../../shared/schemas/assistant-turn.js"

const query = {
    id: "revenue", datasourceId: randomUUID(), table: "ledger",
    timeBucket: { field: "event_time", as: "day", unit: "day" },
    fields: ["day", "total"], groupBy: ["day"],
    aggregates: [{ fn: "sum", field: "charge", as: "total" }],
    having: [{ field: "total", operator: "gt", value: 1000 }],
}
const chart = { id: "trend", type: "chart", title: "按日汇总", chartType: "line", xField: "day", yField: "total", queryId: query.id }
const document = { version: 2, title: "趋势", queries: [query], components: [chart] }

test("a live response carries a reusable workspace definition without rows or raw SQL", () => {
    const draft = { kind: "draft", presentation: "live", mode: "create", document }
    const input = { requestId: randomUUID(), traceId: randomUUID(), blocks: [draft] }
    const [block] = assistantResponseSchema.parse(input).blocks
    assert.ok(block?.kind === "draft" && block.presentation === "live")
    assert.deepEqual(workspaceDocumentSchema.parse(JSON.parse(JSON.stringify(block.document))), block.document)
    for (const prop of [{ rows: [] }, { sql: "SELECT 1" }, { presentation: "execute" }]) {
        assert.equal(assistantResponseSchema.safeParse({ ...input, blocks: [{ ...draft, ...prop }] }).success, false)
    }
})

test("chart axes, references, query operators and bucket units are restricted", () => {
    for (const change of [{ xField: "charge" }, { yField: "day" }, { queryId: "missing" }, { chartType: "script" }]) {
        assert.equal(workspaceDocumentSchema.safeParse({ ...document, components: [{ ...chart, ...change }] }).success, false)
    }
    for (const change of [{ aggregates: [{ fn: "raw", field: "x", as: "total" }] },
        { timeBucket: { ...query.timeBucket, unit: "custom" } }, { sql: "SELECT 1" }, { groupBy: [] }]) {
        assert.equal(querySchema.safeParse({ ...query, ...change }).success, false)
    }
    assert.equal(workspaceDocumentSchema.safeParse({ ...document, components: [{ ...chart, chartType: "bar" }] }).success, true)
    const summary = { ...document, components: [{ id: "t", queryId: query.id, title: "汇总", type: "table" }] }
    assert.ok(workspaceDocumentSchema.safeParse(summary).success)
    assert.equal(workspaceDocumentSchema.safeParse({ ...summary, version: 1 }).success, false)
})
