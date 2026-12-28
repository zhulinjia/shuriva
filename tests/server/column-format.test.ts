import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { detailEntries } from "../../src/app/community/workspaces/detail-settings.js"
import { insertChoices } from "../../src/app/community/workspaces/insert-fields.js"
import { displayTimestamp, formatNumber } from "../../src/components/workspace-blocks/shared/scalar.js"
import { dictionaryEntry } from "../../src/components/workspace-blocks/table/cells/format-value.js"
import { nativeQuery, testAccess } from "../fixtures/native-query.js"

test("workspace columns format details while preserving raw input units and query values", () => {
    const schema: DatasourceSchema = {
        preferences: emptyDatasourcePreferences(), warnings: [],
        tables: [{ name: "orders", kind: "table", columns: [
            { name: "id", type: "integer", primaryKeyPosition: 1, nullable: false },
            { name: "amount", type: "numeric" }, { name: "time", type: "datetime" }, { name: "status", type: "text" },
        ] }],
    }
    schema.preferences.access = testAccess(schema.tables)
    const query = nativeQuery(randomUUID(), "SELECT id, amount, time, status FROM orders WHERE status = :status",
        "orders", ["id", "amount", "time", "status"], { identity: "id", parameters: { status: "paid" } })
    const doc = workspaceDocumentSchema.parse({
        version: 2, title: "订单", queries: [query],
        components: [{ type: "table", id: "t", title: "列表", queryId: "q", columns: [
            { field: "amount", label: "金额（元）", format: "number", scale: "cents" },
            { field: "time", format: "datetime", timeZone: "Asia/Shanghai" },
            { field: "status", format: "dictionary", dictionary: [{ value: "paid", label: "已支付" }] },
        ] }],
    })
    const table = doc.components[0]!
    assert.ok(table.type === "table")
    const [, money, time] = detailEntries(table, query)
    assert.equal(money?.label, "金额（元）")
    assert.ok(money?.format && time?.format)
    assert.equal(formatNumber("12345", money.format), "123.45")
    assert.match(displayTimestamp("2026-03-01T16:30:00Z", time.format)!.text, /^2026-03-02 00:30/)
    assert.equal(dictionaryEntry("paid", table.columns?.[2])?.label, "已支付")
    const form = insertChoices(schema, query, table)
    assert.ok(typeof form !== "string")
    assert.equal(form.choices.find(c => c.field === "amount")?.label, "amount（原值，分）")
    assert.deepEqual(doc.queries[0]?.parameters, { status: "paid" })
})
