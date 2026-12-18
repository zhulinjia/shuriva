import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { businessRuleSchema } from "../../shared/schemas/source-semantics.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { displayChoices } from "../../src/app/community/workspaces/business-display.js"
import { detailEntries } from "../../src/app/community/workspaces/detail-settings.js"
import { insertChoices } from "../../src/app/community/workspaces/insert-fields.js"
import { appendBusinessMetric, manageComponent } from "../../src/app/community/workspaces/component-management.js"
import { displayTimestamp, formatNumber } from "../../src/components/workspace-blocks/shared/scalar.js"
import { dictionaryEntry } from "../../src/components/workspace-blocks/table/cells/format-value.js"

const source = randomUUID()
const fingerprint = "b".repeat(64)
const raw = { table: "orders", status: "confirmed", fingerprint, description: "" }
const amount = businessRuleSchema.parse({ ...raw, id: randomUUID(), field: "amount", label: "金额", unit: "分", displayScale: "cents" })
const fields = ["amount", "time", "status"]
const schema: DatasourceSchema = {
    preferences: { ...emptyDatasourcePreferences(), semantics: [
        amount,
        businessRuleSchema.parse({ ...raw, id: randomUUID(), field: "time", label: "时间", timeZone: "Asia/Shanghai" }),
        businessRuleSchema.parse({ ...raw, id: randomUUID(), field: "status", label: "状态", dictionary: [{ value: "paid", label: "已支付" }] }),
    ] },
    warnings: [], tables: [{ name: "orders", kind: "table", fingerprint, columns: fields.map(name => ({ name, type: name === "amount" ? "numeric" : "text" })), relations: [] }],
}
const doc = workspaceDocumentSchema.parse({
    version: 2, title: "订单", queries: [{ id: "q", table: "orders", datasourceId: source, fields,
        filters: [{ field: "status", operator: "eq", value: "paid" }] }],
    components: [{ type: "table", id: "t", title: "列表", queryId: "q", columns: [{ field: "amount", width: 240 }] }],
})
const query = doc.queries[0]!
const block = doc.components[0]!
if (block.type !== "table") throw Error()

test("display rules copy exactly once to a layout draft and preserve raw predicates", () => {
    const columns = displayChoices(source, schema, query, block).map(c => c.column)
    const draft = manageComponent(doc, "t", { action: "display", columns })
    const table = draft.components[0]!
    assert.ok(table.type === "table")
    assert.equal(table.columns?.[0]?.width, 240)
    assert.equal(formatNumber("12345", columns[0]!), "123.45")
    assert.equal(columns[0]?.label, "金额（元）")
    assert.match(displayTimestamp("2026-03-01T16:30:00Z", columns[1]!)!.text, /^2026-03-02 00:30/)
    assert.equal(dictionaryEntry("paid", columns[2])?.label, "已支付")
    assert.deepEqual(draft.queries, doc.queries)
    assert.equal(block.columns?.[0]?.scale, undefined)
    assert.deepEqual(displayChoices(source, schema, query, table), [])
})

test("reuse converted displays in row details and reserve raw units for database input", () => {
    const catalog = structuredClone(schema)
    Object.assign(catalog.tables[0]!.columns[2]!, { primaryKeyPosition: 1, nullable: false })
    const columns = displayChoices(source, catalog, query, block).map(c => c.column)
    const table = manageComponent(doc, "t", { action: "display", columns }).components[0]!
    assert.ok(table.type === "table")
    const [money, time] = detailEntries(table, query)
    assert.equal(money?.label, "金额（元）")
    assert.ok(money?.format)
    assert.equal(formatNumber("12345", money.format), "123.45")
    assert.equal(time?.format?.timeZone, "Asia/Shanghai")
    const form = insertChoices(catalog, query, table)
    assert.ok(typeof form !== "string")
    assert.equal(form.choices.find(c => c.field === "amount")?.label, "amount（原值，分）")
})

test("exclude stale, other-source, masked and pending rules", () => {
    assert.deepEqual(displayChoices(randomUUID(), schema, query, block), [])
    const next = structuredClone(schema)
    next.preferences.access = { tables: [{ name: "orders", columns: [{ name: "amount", mask: "partial" }] }] }
    next.preferences.semantics![1]!.status = "suggestion"
    next.preferences.semantics![2]!.fingerprint = "a".repeat(64)
    assert.deepEqual(displayChoices(source, next, query, block), [])
})

test("metrics share unit conversion without copying private filters into a chart or a card", () => {
    const rule = businessRuleSchema.parse({ ...amount, metric: { fn: "sum", timeField: "time",
        filters: [{ field: "status", operator: "eq", value: "private-status" }] } })
    const next = appendBusinessMetric(appendBusinessMetric(doc, rule, source, false), rule, source, true)
    assert.doesNotMatch(JSON.stringify(next), /private-status/)
    for (const component of next.components.slice(1)) {
        assert.ok(component.type === "chart" || component.type === "metric")
        assert.equal(formatNumber("12345", component.valueFormat!), "123.45")
    }
})

test("display choices respect explicit view and generated-column consent and exclude partition parents", () => {
    const next = structuredClone(schema)
    const table = next.tables[0]!
    next.preferences.access = { tables: [], fieldDefault: "standard" }
    table.partitioned = true
    assert.deepEqual(displayChoices(source, next, query, block), [])
    table.partitioned = false
    table.kind = "view"
    assert.deepEqual(displayChoices(source, next, query, block), [])
    next.preferences.access.tables.push({ name: "orders", read: true })
    assert.equal(displayChoices(source, next, query, block).length, 3)
    table.columns[0]!.generated = true
    assert.equal(displayChoices(source, next, query, block).length, 2)
    next.preferences.access.tables[0]!.columns = [{ name: "amount", read: true }]
    assert.equal(displayChoices(source, next, query, block).length, 3)
})

test("the preview describes the applied mapping when an entry also documents its time zone", () => {
    const next = structuredClone(schema)
    next.preferences.semantics![2]!.timeZone = "UTC"
    assert.equal(displayChoices(source, next, query, block)[2]?.detail, "字典 · 1 项")
})
