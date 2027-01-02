import assert from "node:assert/strict"
import { test } from "node:test"
import { queryOperation, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { reservedConditions, tableViewsSchema, validateViewReferences, type TableView } from "../../shared/schemas/workspace-blocks/table-views.js"
import { applyViewColumns, captureView } from "../../src/components/workspace-blocks/table/views/view-columns.js"

const fields = ["__proto__", "owner"]
const saved = captureView("  Best  ", fields, [
    { field: "owner", hidden: true, width: 99 },
    { field: "amount", label: "金额" },
    { field: "__proto__", label: "编号", align: "right", pin: "left" },
], {
    sorts: [{ field: "__proto__", direction: "desc" }],
    pageSize: 10,
    search: { fields: ["owner"], value: "100%" },
    where: { join: "or", groups: [{ join: "and", rules: [{ field: "__proto__", operator: "gte", values: ["9007199254740993"] }] }] },
})

test("table conditions account for open ranges and an inherited card period", () => {
    const controls = [{ id: "n", operator: "range" }]
    assert.equal(reservedConditions(18, controls), 20)
    assert.equal(reservedConditions(18, controls, {}), 18)
    assert.equal(reservedConditions(18, controls, { n: { from: 0 } }), 19)
    const query = { operation: queryOperation, table: "t", fields: ["n","d"], sql: "SELECT n,d FROM t",
        datasourceId: crypto.randomUUID(), inputs: ["n","d"] }
    const period = { field: "d", range: { type: "fixed", from: "2026-01-01", to: "2026-02-01" } }
    function valid(n: number, child: boolean) {
        const rules = Array.from({ length: n }, (_, i) => ({ field: "n", operator: "ne", values: [i] }))
        const views = [{ name: "V", columns: [{ field: "n", order: 0 }], options: { where: { join: "and", groups: [{ join: "and", rules }] } } }]
        const table = { id: "list", queryId: "q", type: "table", title: "T", views }
        return workspaceDocumentSchema.safeParse({ version: 3, title: "Test", queries: [{ ...query, id: "q" }, ...(child ? [{ ...query, id: "base" }] : [])],
            components: child ? [{ id: "card", title: "C", queryId: "base", type: "count", period,
                filters: [{ field: "n", operator: "gt", value: 0 }] },
                { ...table, subview: { ownerId: "card", event: "inspect", mode: "drawer", title: "Detail" } }]
                : [{ ...table, period }] }).success
    }
    assert.equal(valid(18, false), true)
    assert.equal(valid(19, false), false)
    assert.equal(valid(17, true), true)
    assert.equal(valid(18, true), false)
})

test("a named table view stores the raw-field layout and explicit conditions only", () => {
    const view = tableViewsSchema.parse(JSON.parse(JSON.stringify([saved])))[0]!
    assert.equal(view.name, "Best")
    assert.deepEqual(view.columns, [
        { field: "owner", order: 0, hidden: true, width: 99 },
        { field: "__proto__", order: 1, align: "right", pin: "left" },
    ])
    assert.equal(view.options?.where?.groups[0]?.rules[0]?.values?.[0], "9007199254740993")
    assert.equal(view.options?.search?.value, "100%")
    assert.equal(view.options?.pageSize, 10)
    assert.equal(Object.hasOwn(view.options!, "summary"), false)
    assert.doesNotMatch(JSON.stringify(view), /secret|amount|编号/)
    const onlyLayout = captureView("无条件", fields, [{ field: "owner" }])
    assert.equal(Object.hasOwn(onlyLayout, "options"), false)
    assert.ok(tableViewsSchema.safeParse([onlyLayout]).success)
})

test("named views reject unrecognized data, duplicate names, impossible layouts and unsupported query options", () => {
    for (const invalid of [
        [saved, { ...saved, name: " best " }],
        [{ ...saved, name: "默认视图" }],
        [{ ...saved, name: "   " }],
        [{ ...saved, rows: [] }],
        [{ ...saved, columns: [{ field: "owner", order: 0, label: "扩展" }] }],
        [{ ...saved, columns: [{ field: "owner", order: 0, hidden: true }] }],
        [{ ...saved, columns: [{ field: "owner", order: 0 }, { field: "owner", order: 1 }] }],
        [{ ...saved, options: { ...saved.options, summary: { fn: "count" } } }],
        [{ ...saved, options: { pageSize: 201 } }],
        [{ ...saved, options: { search: { fields: [], value: "a" } } }],
        [{ ...saved, options: { table: "another" } }],
        Array.from({ length: 21 }, (_, i) => ({ ...saved, name: String(i) })),
    ]) assert.equal(tableViewsSchema.safeParse(invalid).success, false)
})

test("all view references are checked against query output, including removals and fixed-filter limits", () => {
    assert.ok(validateViewReferences([saved], fields, 18))
    assert.equal(validateViewReferences([saved], fields, 19), false)
    assert.equal(validateViewReferences([saved], ["owner"]), false)
    for (const options of [
        { sorts: [{ field: "other", direction: "asc" }] },
        { search: { fields: ["other"], value: "x" } },
        { where: { join: "and", groups: [{ join: "or", rules: [{ field: "other", operator: "isNull" }] }] } },
    ] satisfies TableView["options"][]) {
        assert.equal(validateViewReferences([{ ...saved, options }], fields), false)
    }
})

test("activating a view preserves formatting on unrelated query columns, returning to default leaves the source untouched", () => {
    const columns = [
        { field: "__proto__", width: 320, label: "最新编号" },
        { field: "amount", label: "金额" },
    ]
    const merged = applyViewColumns(columns, saved)
    assert.equal(merged?.find((item) => item.field === "__proto__")?.width, undefined)
    assert.equal(merged?.find((item) => item.field === "__proto__")?.label, "最新编号")
    assert.equal(merged?.find((item) => item.field === "owner")?.hidden, true)
    assert.equal(merged?.find((item) => item.field === "amount")?.label, "金额")
    assert.equal(applyViewColumns(columns), columns)
    assert.equal(columns[0]?.width, 320)
})
