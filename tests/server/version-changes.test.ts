import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { versionLayout } from "../../server/workspaces/version-preview.js"
import { describeVersions } from "../../server/workspaces/versions.js"
import { describeVersionChanges, versionLabel } from "../../server/workspaces/version-changes.js"

type Document = WorkspaceDocument

function document(): Document {
    return {
        version: 3, title: "原工作台", description: "",
        queries: [{
            id: "query",
            datasourceId: randomUUID(),
            table: "records",
            fields: ["id", "day"],
            filters: [],
            limit: 50,
            offset: 0,
            operation: { id: "data.query", version: 2 } as const,
            sql: "SELECT id, day FROM records ORDER BY id ASC",
            identity: "id",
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

test("a fixed period stays private in historical titles, layouts and differences", () => {
    const before = document()
    const next = structuredClone(before)
    const table = tableOf(next)
    table.title = "2025年2月1日的订单"
    table.period = { field: "day", range: { type: "fixed", from: "2025-02-01", to: "2025-02-02" } }
    next.layout = { type: "container", direction: "vertical", id: "root", children: [
        { type: "panel", id: "group", title: "2025-02-01 报表", mode: "group", children: [
            { type: "component", componentId: table.id },
        ] },
    ] }
    assert.doesNotMatch(JSON.stringify(versionLayout(next)), /2025/)
    assert.doesNotMatch(JSON.stringify(describeVersionChanges(before, next)), /2025/)
    assert.equal(table.period.range.type, "fixed")
    assert.equal(table.title, "2025年2月1日的订单")
})

test("version changes track the same component across moves, preserving the direction of changes", () => {
    const before = document()
    before.components.push({ id: "sum", title: "总数", type: "count", queryId: "query" })
    const after = structuredClone(before)
    assert.deepEqual(describeVersionChanges(before, after), [])
    after.components.reverse()
    tableOf(after).columns = [{ field: "day", label: "日期", align: "center" }]
    query(after).sql = "SELECT id, day FROM records ORDER BY day DESC"
    query(after).limit = 25
    const changes = describeVersionChanges(before, after).join("\n")
    assert.match(changes, /调整了组件顺序/)
    assert.match(changes, /明细.*day.*日期/)
    assert.match(changes, /调整对齐/)
    assert.match(changes, /修改了 SQL 查询/)
    assert.match(changes, /50.*25/)
    assert.doesNotMatch(changes, /新增|移除/)
    assert.match(describeVersionChanges(after, before).join("\n"), /25.*50/)
})

test("version summaries exclude identifiers, credentials, free text, filter values and action fingerprints", () => {
    const before = document()
    query(before).sql = "SELECT id, day FROM records WHERE day = :day"
    query(before).parameters = { day: "private-filter" }
    const after = structuredClone(before)
    after.title = "<script>alert(1)</script>"
    after.description = "private-description"
    query(after).datasourceId = randomUUID()
    query(after).parameters = { day: "private-filter2" }
    const table = tableOf(after)
    table.controls = [{ id: "filter", label: "日期", field: "day", operator: "eq", valueType: "text", defaultValue: "private-default" }]
    after.actions = [{
        id: "export", version: 1, operation: "file.export", trigger: { componentId: table.id, event: "pageSubmit" },
        bindingFingerprint: "a".repeat(64),
    }]
    const changes = describeVersionChanges(before, after).join("\n")
    assert.match(changes, /切换了数据源/)
    assert.match(changes, /修改了 SQL 参数/)
    assert.match(changes, /导出当前页/)
    assert.doesNotMatch(changes, /private|script|aaaa|alert/)
    assert.equal(changes.includes(query(after).datasourceId), false)
    assert.equal(versionLabel("task_id"), "task_id")
    for (const name of [randomUUID(), "sk-unsafe", "api_key hidden", "Bearer test"]) assert.equal(versionLabel(name), "已隐藏名称")
})

test("added and removed formatted fields do not also appear as label or format resets", () => {
    const before = document()
    tableOf(before).columns = [{ field: "day", label: "日期", align: "center" }]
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

test("query rebindings are distinguished without exposing revisions or SQL", () => {
    const before = document()
    const original = query(before)
    delete original.identity
    original.api = { revision: "a".repeat(64) }
    const next = structuredClone(before)
    assert.deepEqual(describeVersionChanges(before, next), [])
    query(next).sql += " WHERE id > 0"
    assert.deepEqual(describeVersionChanges(before, next), ["「明细」修改了 SQL 查询"])
    query(next).sql = original.sql
    query(next).api = { revision: "b".repeat(64) }
    assert.deepEqual(describeVersionChanges(before, next), ["「明细」重新绑定了接口查询"])
    delete query(next).api
    query(next).sql = "SELECT id, day FROM records"
    assert.deepEqual(describeVersionChanges(before, next), ["「明细」修改了 SQL 查询"])
    assert.deepEqual(describeVersionChanges(next, before), ["「明细」改用接口查询"])
    const changed = structuredClone(next)
    query(changed).sql = "SELECT id, day FROM records WHERE id = 928"
    assert.deepEqual(describeVersionChanges(next, changed), ["「明细」修改了 SQL 查询"])
})

test("action changes compare binding identity, never serialize template bodies into history", () => {
    const before = document()
    const datasourceId = query(before).datasourceId
    const op = { id: "send", datasourceId, operationId: "sendAlert", revision: "c".repeat(64) }
    before.apiActions = [op]
    const next = structuredClone(before)
    next.apiActions = [{ revision: op.revision, operationId: op.operationId, datasourceId, id: op.id }]
    assert.deepEqual(describeVersionChanges(before, next), [])
    next.apiActions = [{ ...op, revision: "d".repeat(64) }]
    next.sqlActions = [{ id: randomUUID(), title: "private", datasourceId, sql: "DELETE FROM records WHERE id = 982" }]
    assert.deepEqual(describeVersionChanges(before, next), ["调整接口操作绑定，执行前仍须逐次确认", "修改了数据库操作模板，未执行写入"])
})

test("an unavailable action-only source hides the old title and both sides of its change summary", () => {
    const current = { id: randomUUID(), revision: 2, updatedAt: new Date().toISOString(), document: document() }
    const older = structuredClone(current.document)
    const datasourceId = randomUUID()
    older.title = "旧接口操作"
    older.apiActions = [{ id: "notify", datasourceId, operationId: "publish", revision: "a".repeat(64) }]
    const snapshots = [{ revision: 1, document: older }]
    const available = describeVersions(current, snapshots, () => true)
    assert.equal(available.versions[1]?.title, older.title)
    assert.ok(available.versions[1]?.restoreChanges.length)
    const hidden = describeVersions(current, snapshots, id => id !== datasourceId)
    assert.equal(hidden.versions[1]?.available, false)
    assert.equal(hidden.versions[1]?.title, "版本不可用")
    assert.deepEqual(hidden.versions[1]?.restoreChanges, [])
    assert.deepEqual(hidden.versions[0]?.changes, [])
    assert.ok(!JSON.stringify(hidden).includes(older.title))
})
