import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema, workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { fieldMeaning, valueFormatSchema } from "../../shared/schemas/workspace-blocks/value-format.js"
import { prepareWorkspaceEdit } from "../../server/ai/workspace-edit.js"
import { historyEntrySchema } from "../../server/workspaces/schemas/history.js"
import { storedWorkspaceDocumentSchema } from "../../server/workspaces/schemas/stored-document.js"
import { statisticDraftChanges } from "../../src/app/community/workspaces/statistic-draft-changes.js"
import { formattedValue } from "../../src/components/workspace-blocks/shared/scalar.js"
import { formatCellText } from "../../src/components/workspace-blocks/table/cells/format-value.js"

const doc = workspaceV2DocumentSchema.parse({
    version: 2, title: "统计",
    queries: [{ id: "q", datasourceId: randomUUID(), table: "payments", fields: ["day", "total", "volume"],
        timeBucket: { field: "paid", as: "day", unit: "day" }, groupBy: ["day"],
        aggregates: [{ field: "amount", fn: "sum", as: "total" }, { field: "id", fn: "countDistinct", as: "volume" }] }],
    components: [
        { id: "m", queryId: "q", type: "metric", field: "volume", title: "人数" },
        { id: "c", queryId: "q", type: "chart", chartType: "line", title: "趋势", xField: "day", yField: "total" },
    ],
})
const patch = (componentId: string, changes: object) => prepareWorkspaceEdit(doc, {
    operations: [{ type: "component.update", componentId, changes }],
})

test("date buckets, aggregates and raw keys retain independent meanings within the bound query", () => {
    const q = doc.queries[0]!
    assert.deepEqual(fieldMeaning(q, "total"), { field: "total", source: "amount", operation: "sum" })
    assert.deepEqual(fieldMeaning(q, "day"), { field: "day", source: "paid", operation: "day" })
    assert.equal(fieldMeaning({ ...q, aggregates: [] }, "total").operation, "raw")
    const valueFormat = { format: "currency", currency: "CNY", precision: 2, scale: "wan" }
    const chart = patch("c", { valueFormat, xFormat: { format: "date" } })
    assert.ok(chart)
    assert.deepEqual(workspaceV2DocumentSchema.parse(chart.document).queries, doc.queries)
    for (const edit of [patch("m", { valueFormat }), patch("c", { xFormat: valueFormat }), patch("c", { valueFormat: { format: "date" } })]) {
        assert.ok(!workspaceV2DocumentSchema.safeParse(edit?.document).success)
    }
    assert.ok(!patch("m", { xFormat: { format: "date" } }))
    const table = (field: string, format: object) => workspaceV2DocumentSchema.safeParse({
        ...doc, components: [{ type: "table", id: "t", title: "统计", queryId: "q", columns: [{ field, ...format }] }],
    }).success
    assert.ok(!table("day", valueFormat))
    assert.ok(!table("volume", valueFormat))
    assert.ok(table("volume", { format: "badge" }))
    assert.ok(table("total", valueFormat))
})

test("the same currency, precision, date and scale produce identical text for cards, charts and tables", () => {
    for (const [raw, options, text] of [
        ["123456.78", { format: "currency", currency: "CNY", precision: 2, scale: "wan" }, "¥12.35万"],
        ["900719925474099301", { format: "number", scale: "cents" }, "9,007,199,254,740,993.01"],
        ["2024-01-01", { format: "date" }, "2024-01-01"],
        [null, { format: "percent" }, "—"],
    ] as const) {
        assert.equal(formattedValue(raw, options), text)
        assert.equal(formatCellText(raw, options), text)
    }
    for (const options of [{ format: "date", precision: 1 }, { format: "number", currency: "USD" },
        { format: "percent", scale: "wan" }, { format: "currency", timeZone: "UTC" }, { format: "number", sql: "..." }]) {
        assert.ok(!valueFormatSchema.safeParse(options).success)
    }
})

test("only persisted tables and historical snapshots fall back to raw display for obsolete aggregate formats", () => {
    const column = { field: "volume", label: "次数", width: 210, dictionary: [{ value: 1, label: "首次" }] }
    const table = { id: "t", type: "table", title: "统计", queryId: "q" }
    const snapshot = { ...doc, components: [...doc.components, { ...table, columns: [
        { ...column, format: "currency", currency: "CNY", scale: "cents", precision: 2 },
        { field: "total", format: "date", timeZone: "UTC" },
        { field: "day", format: "number" },
    ] }] }
    const original = structuredClone(snapshot)
    const expected = workspaceDocumentSchema.parse({ ...doc, components: [...doc.components, { ...table, columns: [
        { ...column, format: "plain" }, { field: "total", format: "plain" }, { field: "day", format: "plain" },
    ] }] })
    assert.ok(!workspaceDocumentSchema.safeParse(snapshot).success)
    assert.deepEqual(storedWorkspaceDocumentSchema.parse(snapshot), expected)
    const entry = historyEntrySchema.parse({ workspaceId: randomUUID(), direction: "undo", revision: 1, document: snapshot })
    assert.deepEqual(entry.document, expected)
    assert.deepEqual(snapshot, original)
    const valid = { ...doc, components: [{ ...table, columns: [{ ...column, format: "number", precision: 0 }] }] }
    assert.deepEqual(storedWorkspaceDocumentSchema.parse(valid), workspaceDocumentSchema.parse(valid))
    for (const invalid of [{ field: "missing", format: "date" }, { ...column, format: "currency", precision: -1 }]) {
        assert.ok(!storedWorkspaceDocumentSchema.safeParse({ ...doc, components: [{ ...table, columns: [invalid] }] }).success)
    }
})

test("draft changes report metric and both chart formats, including precision and unit-only changes", () => {
    const [metric, chart] = doc.components
    assert.ok(metric?.type === "metric" && chart?.type === "chart")
    const updated = { ...metric, valueFormat: { format: "number" as const, precision: 2 } }
    assert.match(statisticDraftChanges(metric, updated).join(""), /人数.*指标格式.*数字.*2 位小数/)
    assert.match(statisticDraftChanges(updated, { ...updated, valueFormat: { format: "number", precision: 0 } }).join(""), /0 位小数/)
    const amount = { ...chart, valueFormat: { format: "currency" as const, currency: "CNY" as const } }
    const changes = statisticDraftChanges(amount, {
        ...amount, valueFormat: { ...amount.valueFormat, scale: "cents" }, xFormat: { format: "date" },
    })
    assert.equal(changes.length, 2)
    assert.match(changes[0]!, /趋势.*横轴格式.*日期/)
    assert.match(changes[1]!, /趋势.*纵轴格式.*分转元/)
    assert.deepEqual(statisticDraftChanges(amount, structuredClone(amount)), [])
})
