import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { describeVersionChanges, versionLabel } from "../../server/workspaces/version-changes.js"

type Document = Extract<WorkspaceDocument, { version: 2 }>

function document(): Document {
    return {
        version: 2, title: "原工作台", description: "",
        queries: [{
            id: "query", datasourceId: randomUUID(), table: "records", fields: ["id", "day"],
            filters: [], limit: 50, offset: 0, orderBy: { field: "id", direction: "asc" },
        }],
        components: [{ id: "table", type: "table", title: "明细", queryId: "query" }],
    }
}

function query(doc: Document) {
    const item = doc.queries[0]
    assert.ok(item)
    return item
}

function tableOf(doc: Document) {
    const table = doc.components.find((item) => item.type === "table")
    assert.ok(table)
    return table
}

test("version changes track the same component across moves, preserving the direction of changes", () => {
    const before = document()
    before.components.push({ id: "sum", title: "总数", type: "count", queryId: "query" })
    const after = structuredClone(before)
    assert.deepEqual(describeVersionChanges(before, after), [])
    after.components.reverse()
    tableOf(after).columns = [{ field: "day", label: "日期", format: "date" }]
    query(after).orderBy = { field: "day", direction: "desc" }
    query(after).limit = 25
    const changes = describeVersionChanges(before, after).join("\n")
    assert.match(changes, /调整了组件顺序/)
    assert.match(changes, /明细.*day.*日期/)
    assert.match(changes, /原值.*日期/)
    assert.match(changes, /id 升序.*day 降序/)
    assert.match(changes, /50.*25/)
    assert.doesNotMatch(changes, /新增|移除/)
    assert.match(describeVersionChanges(after, before).join("\n"), /day 降序.*id 升序/)
})

test("version summaries exclude identifiers, credentials, free text, filter values and action fingerprints", () => {
    const before = document()
    query(before).filters = [{ field: "day", operator: "eq", value: "private-filter" }]
    const after = structuredClone(before)
    after.title = "<script>alert(1)</script>"
    after.description = "private-description"
    query(after).datasourceId = randomUUID()
    query(after).filters = [{ field: "day", operator: "eq", value: "private-filter2" }]
    const table = tableOf(after)
    table.controls = [{ id: "filter", label: "日期", field: "day", operator: "eq", valueType: "text", defaultValue: "private-default" }]
    after.actions = [{
        id: "export", version: 1, operation: "file.export", trigger: { componentId: table.id, event: "pageSubmit" },
        bindingFingerprint: "a".repeat(64),
    }]
    const changes = describeVersionChanges(before, after).join("\n")
    assert.match(changes, /切换了数据源/)
    assert.match(changes, /day（等于）.*条件值/)
    assert.match(changes, /导出当前页/)
    assert.doesNotMatch(changes, /private|script|aaaa|alert/)
    assert.equal(changes.includes(query(after).datasourceId), false)
    assert.equal(versionLabel("task_id"), "task_id")
    for (const name of [randomUUID(), "sk-unsafe", "api_key hidden", "Bearer test"]) assert.equal(versionLabel(name), "已隐藏名称")
})

test("added and removed formatted fields do not also appear as label or format resets", () => {
    const before = document()
    tableOf(before).columns = [{ field: "day", label: "日期", format: "date" }]
    const after = structuredClone(before)
    query(after).fields = ["id"]
    delete tableOf(after).columns
    assert.deepEqual(describeVersionChanges(before, after), ["「明细」移除字段 day"])
    assert.deepEqual(describeVersionChanges(after, before), ["「明细」新增字段 day"])
})

test("version summaries flag affected actions whenever a restore would require binding review", () => {
    const before = document()
    before.actions = [{
        id: "export", version: 1, operation: "file.export", trigger: { componentId: tableOf(before).id, event: "pageSubmit" },
        bindingFingerprint: "a".repeat(64),
    }]
    const after = structuredClone(before)
    query(after).limit = 25
    const warning = "「明细」重新绑定操作「导出当前页」"
    assert.ok(describeVersionChanges(before, after).includes(warning))
    assert.ok(describeVersionChanges(after, before).includes(warning))
    query(after).limit = query(before).limit
    tableOf(after).columns = [{ field: "day", label: "日期" }]
    assert.ok(!describeVersionChanges(before, after).includes(warning))
    tableOf(after).controls = [{ id: "day", label: "日期", field: "day", operator: "eq", valueType: "text" }]
    assert.ok(describeVersionChanges(before, after).includes(warning))
})

test("version summaries have a bounded size and account for omitted changes", () => {
    const before = document()
    query(before).fields = Array.from({ length: 50 }, (_, i) => "field" + i)
    const after = structuredClone(before)
    tableOf(after).columns = query(after).fields.map((field) => ({ field, label: "名称".repeat(60) }))
    const changes = describeVersionChanges(before, after)
    assert.equal(changes.length, 40)
    assert.equal(changes.at(-1), "另有 11 项修改")
    assert.ok(changes.every((line) => line.length <= 240))
})
