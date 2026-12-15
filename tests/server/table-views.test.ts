import assert from "node:assert/strict"
import { test } from "node:test"
import { tableViewsSchema, validateViewReferences, type TableView } from "../../shared/schemas/workspace-blocks/table-views.js"
import { applyViewColumns, captureView } from "../../src/components/workspace-blocks/table/views/view-columns.js"

const fields = ["__proto__", "owner"]
const saved = captureView("  Best  ", fields, [
    { field: "owner", hidden: true, width: 99, dictionary: [{ value: "secret", label: "隐藏" }] },
    { field: "formula", label: "合计" },
    { field: "__proto__", label: "编号", align: "right", format: "number", pin: "left" },
], {
    sorts: [{ field: "__proto__", direction: "desc" }],
    pageSize: 10,
    search: { fields: ["owner"], value: "100%" },
    where: { join: "or", groups: [{ join: "and", rules: [{ field: "__proto__", operator: "gte", values: ["9007199254740993"] }] }] },
    summary: { fn: "count" },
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
    assert.doesNotMatch(JSON.stringify(view), /secret|formula|编号/)
    const onlyLayout = captureView("无条件", fields, [{ field: "owner" }], { summary: { fn: "count" } })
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

test("activating a view preserves formatting and computed columns, returning to default leaves the source untouched", () => {
    const columns = [
        { field: "__proto__", width: 320, label: "最新编号" },
        { field: "formula", label: "合计" },
    ]
    const merged = applyViewColumns(columns, saved)
    assert.equal(merged?.find((item) => item.field === "__proto__")?.width, undefined)
    assert.equal(merged?.find((item) => item.field === "__proto__")?.label, "最新编号")
    assert.equal(merged?.find((item) => item.field === "owner")?.hidden, true)
    assert.equal(merged?.find((item) => item.field === "formula")?.label, "合计")
    assert.equal(applyViewColumns(columns), columns)
    assert.equal(columns[0]?.width, 320)
})
