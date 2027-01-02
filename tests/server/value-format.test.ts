import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { chartTimeUnits } from "../../shared/time-grain.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { historyEntrySchema } from "../../server/workspaces/schemas/history.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"

const doc = workspaceDocumentSchema.parse({
    version: 3, title: "统计",
    queries: [{
        id: "q",
        datasourceId: randomUUID(),
        table: "payments",
        fields: ["day", "total", "volume"],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT DATE(paid) AS day, SUM(amount) AS total, COUNT(DISTINCT id) AS volume FROM payments GROUP BY DATE(paid)",
        timeAxis: { field: "paid", as: "day", unit: "day" },
        annotations: { measures: [{ field: "amount", fn: "sum", as: "total" }, { field: "id", fn: "countDistinct", as: "volume" }], dimensions: ["day"] },
    }],
    components: [
        { id: "m", queryId: "q", type: "metric", field: "volume", title: "人数" },
        { id: "c", queryId: "q", type: "chart", chartType: "line", title: "趋势", xField: "day", yField: "total" },
    ],
})
const [metric, chart] = doc.components
const table = { id: "t", type: "table", title: "统计", queryId: "q" }
const history = { workspaceId: randomUUID(), direction: "undo", revision: 1 }

test("new, stored and historical documents reject retired display conversions instead of silently mutating them", () => {
    for (const component of [
        { ...metric, valueFormat: { format: "number", precision: 2 } },
        { ...chart, valueFormat: { format: "currency", currency: "CNY" } },
        { ...chart, xFormat: { format: "datetime" } },
        { ...chart, series: [{ field: "volume", format: { format: "number" } }] },
        { ...chart, appearance: { unit: "units" } },
        { ...table, columns: [{ field: "volume", format: "number" }] },
        { ...table, columns: [{ field: "volume", dictionary: [{ value: 1, label: "首次" }] }] },
    ]) {
        const snapshot = { ...doc, components: [component] }
        const original = structuredClone(snapshot)
        assert.equal(workspaceDocumentSchema.safeParse(snapshot).success, false)
        assert.equal(storedWorkspaceDocumentSchema.safeParse(snapshot).success, false)
        assert.equal(historyEntrySchema.safeParse({ ...history, document: snapshot }).success, false)
        assert.deepEqual(snapshot, original)
    }
})

test("raw data and independently approved chart labels coexist at every grain and in history", () => {
    const transforms = ["day", "total", "volume"].map(target => ({
        id: randomUUID(), digest: "d".repeat(43), bindingFingerprint: "f".repeat(43), version: 1,
        kind: "browser-js", target, scope: "value", output: "text",
    }))
    for (const unit of chartTimeUnits) {
        const components = [
            { ...metric, transforms: [{ ...transforms[2], id: randomUUID() }] },
            { ...chart, transforms, series: [{ field: "volume" }], time: { unit } },
            { ...table, columns: [{ field: "volume", label: "次数", width: 210 }] },
        ]
        const parsed = workspaceDocumentSchema.parse({ ...doc, components })
        assert.deepEqual(parsed.queries, doc.queries)
        assert.deepEqual(storedWorkspaceDocumentSchema.parse(parsed), parsed)
        assert.deepEqual(historyEntrySchema.parse({ ...history, document: parsed }).document, parsed)
    }
})
