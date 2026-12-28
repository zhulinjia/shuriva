import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { formatOptionsShape, scaleLabel, tableScales } from "../../shared/schemas/workspace-blocks/table-format.js"
import { fieldMeaning, valueFormatSchema } from "../../shared/schemas/workspace-blocks/value-format.js"
import { prepareWorkspaceEdit } from "../../server/workspaces/editing/workspace-edit.js"
import { historyEntrySchema } from "../../server/workspaces/schemas/history.js"
import { storedWorkspaceDocumentSchema } from "../../shared/schemas/workspace-response.js"
import { statisticDraftChanges } from "../../src/app/community/workspaces/statistic-draft-changes.js"
import { formattedValue } from "../../src/components/workspace-blocks/shared/scalar.js"
import { formatCellText } from "../../src/components/workspace-blocks/table/cells/format-value.js"

const doc = workspaceDocumentSchema.parse({
    version: 2, title: "统计",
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
const patch = (componentId: string, changes: object) => prepareWorkspaceEdit(doc, {
    operations: [{ type: "component.update", componentId, changes }],
})

test("date buckets, aggregates and raw keys retain independent meanings within the bound query", () => {
    const q = doc.queries[0]!
    assert.deepEqual(fieldMeaning(q, "total"), { field: "total", source: "amount", operation: "sum" })
    assert.deepEqual(fieldMeaning(q, "day"), { field: "day", source: "paid", operation: "day" })
    assert.equal(fieldMeaning({ ...q, annotations: undefined }, "total").operation, "raw")
    const valueFormat = { format: "currency", currency: "CNY", precision: 2, scale: "wan" }
    const chart = patch("c", { valueFormat, xFormat: { format: "date" } })
    assert.ok(chart)
    assert.deepEqual(workspaceDocumentSchema.parse(chart.document).queries, doc.queries)
    for (const edit of [patch("m", { valueFormat }), patch("c", { xFormat: valueFormat }), patch("c", { valueFormat: { format: "date" } })]) {
        assert.ok(!workspaceDocumentSchema.safeParse(edit?.document).success)
    }
    assert.ok(!patch("m", { xFormat: { format: "date" } }))
    const table = (field: string, format: object) => workspaceDocumentSchema.safeParse({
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

test("scale options keep the same labels, allowed formats and exact conversion across displays", () => {
    const description = formatOptionsShape.scale.description
    assert.ok(description && description.includes("分转元") && description.includes("已经是百分数"))
    assert.equal(description.split("、").length, tableScales.length)
    assert.equal(scaleLabel("wan", "chart"), "万")
    assert.equal(scaleLabel("wan", "table"), "元转万元")
    assert.equal(scaleLabel("unit", "table", "percent"), "比例（0.5 = 50%）")
    assert.equal(scaleLabel("percent", "summary"), "已是百分数")
    for (const scale of tableScales) {
        assert.ok(scaleLabel(scale, "table") && scaleLabel(scale, "chart") && scaleLabel(scale, "summary"))
        for (const format of ["number", "currency", "percent"] as const) {
            const options = { format, scale, precision: 0 }
            const accepted = scale === "unit" || (format === "percent") === (scale === "percent")
            assert.equal(valueFormatSchema.safeParse(options).success, accepted)
            if (accepted) assert.equal(formatCellText("12345.5", options), formattedValue("12345.5", options))
        }
    }
    assert.equal(formattedValue("0.5", { format: "percent", scale: "unit" }), "50%")
    assert.equal(formattedValue("0.5", { format: "percent", scale: "percent" }), "0.5%")
    assert.equal(formatCellText("0.5", { format: "progress" }), "0.5%")
})

test("persisted and historical tables use the same aggregate formats as new documents", () => {
    const column = { field: "volume", label: "次数", width: 210, dictionary: [{ value: 1, label: "首次" }] }
    const table = { id: "t", type: "table", title: "统计", queryId: "q" }
    const snapshot = { ...doc, components: [...doc.components, { ...table, columns: [
        { ...column, format: "currency", currency: "CNY", scale: "cents", precision: 2 },
        { field: "total", format: "date", timeZone: "UTC" },
        { field: "day", format: "number" },
    ] }] }
    const original = structuredClone(snapshot)
    const history = { workspaceId: randomUUID(), direction: "undo", revision: 1 }
    assert.equal(workspaceDocumentSchema.safeParse(snapshot).success, false)
    assert.equal(storedWorkspaceDocumentSchema.safeParse(snapshot).success, false)
    assert.equal(historyEntrySchema.safeParse({ ...history, document: snapshot }).success, false)
    assert.deepEqual(snapshot, original)
    const valid = { ...doc, components: [{ ...table, columns: [{ ...column, format: "number", precision: 0 }] }] }
    assert.deepEqual(storedWorkspaceDocumentSchema.parse(valid), workspaceDocumentSchema.parse(valid))
    assert.deepEqual(historyEntrySchema.parse({ ...history, document: valid }).document, workspaceDocumentSchema.parse(valid))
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
