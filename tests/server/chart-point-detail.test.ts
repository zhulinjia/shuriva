import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { contracts, sectionReason } from "../../server/ai/schemas/capability-contracts.js"
import { componentGuidance } from "../../server/ai/component-knowledge.js"
import { ServiceError } from "../../server/errors.js"
import { prepareComponentQuery } from "../../server/workspaces/runtime-read.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { ownedTable } from "../../shared/workspace-subviews.js"
import { assertDraft, fixtureSchema, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const datasourceId = randomUUID()
const read = toolCall("describe_dataset", { sourceId: datasourceId, tableName: "events" })
const query = { id: "daily", datasourceId, timeAxis: { field: "observed_at", as: "day", unit: "day" },
    sql: "SELECT DATE(observed_at) AS day, SUM(amount) AS total FROM events GROUP BY DATE(observed_at) ORDER BY day ASC" }
const chart = { type: "chart", chartType: "line", id: "trend", title: "趋势", queryId: query.id,
    xField: "day", yField: "total", time: { unit: "day" } }
const drilldown = { fields: ["id", "state"], mode: "dialog", title: "当日明细" }
const component = { ...chart, drilldown }
const create = (item: object, tool = "propose_workspace") => toolCall(tool, { create: {
    title: "趋势与明细", queries: [query], components: [item],
} })
const add = (item: object) => toolCall("propose_workspace", { operations: [{ type: "query.add", query }, { type: "component.add", component: item }] })

test("chart discovery distinguishes time from point detail and exposes no private query input", () => {
    const contract = contracts.get("component.chart")!
    for (const path of ["time", "drilldown", "drilldown.fields"]) {
        const guidance = componentGuidance("component.chart", path)!
        contract.parse(guidance.example)
        assert.match(guidance.constraints, /timeAxis.*drilldown/)
    }
    const operation = componentGuidance("operation.component.add", "component.drilldown")!
    contracts.get("operation.component.add")!.parse(operation.example)
    contracts.get("operation.component.update")!.parse(componentGuidance("operation.component.update","changes.drilldown")!.example)
    assert.match(sectionReason("component.chart", "unknown")!, /可选属性.*drilldown/)
    assert.equal(contracts.get("component.table")!.safeParse({
        type: "table", title: "表", id: "t", queryId: "q", drilldown,
    }).success, false)
    for (const extra of [{ ownerId: "other" }, { sql: query.sql }, { queryId: "private" }, { subview: {} }]) {
        assert.equal(contract.safeParse({ ...chart, drilldown: { ...drilldown, ...extra } }).success, false)
    }
    assert.equal(contract.safeParse({ ...chart, subview: drilldown }).success, false)
    assert.equal(contracts.get("operation.component.update")!.safeParse({
        type: "component.update", componentId: chart.id, changes: { drilldown },
    }).success, true)
    assert.equal(contract.safeParse({...chart, pointDetail:drilldown}).success,false)
})

test("a proposal can create a calendar chart and private point detail with the same static and submission checks", async () => {
    const trial = scriptedReads(datasourceId, [read, create(component, "check_workspace"), create(component)])
    const result = await trial.run("按天汇总，点开某一天显示编号和状态")
    assert.match(JSON.stringify(trial.requests[2]), /"consistent":true/)
    const doc = assertDraft(result)
    const child = ownedTable(doc, chart.id)!
    assert.deepEqual(child.subview, { ownerId: chart.id, event: "point", mode: "dialog", title: drilldown.title })
    assert.equal(doc.components.length, 2)
    assert.equal(doc.queries.length, 2)
    assert.ok(!("drilldown" in doc.components[0]!))
    const rows = doc.queries.find(q => q.id === child.queryId)!
    assert.equal(rows.table, "events")
    assert.equal(rows.datasourceId, datasourceId)
    assert.deepEqual(rows.fields, drilldown.fields)
    assert.deepEqual(trial.prepared.map(q => q.id), [query.id, rows.id])
    const visible = JSON.stringify(describeForModel(doc))
    for (const id of [child.id, rows.id]) assert.ok(!visible.includes(id))
    const timeOnly = scriptedReads(datasourceId, [read, create(chart)])
    assert.equal(ownedTable(assertDraft(await timeOnly.run()), chart.id), undefined)
})

test("adding a chart resolves its new owner and leaves the existing table and filters intact", async () => {
    const original = workspaceDocumentSchema.parse({ version: 3, title: "清单",
        queries: [{ id: "rows", datasourceId, operation: { id: "data.query", version: 2 },
            sql: "SELECT id, state FROM events", table: "events", fields: ["id", "state"] }],
        components: [{ id: "list", type: "table", queryId: "rows", title: "列表",
            controls: [{ id: "filter", field: "state", label: "状态", operator: "eq", valueType: "text" }] }],
    })
    const before = structuredClone(original)
    const trial = scriptedReads(datasourceId, [read, add(component)])
    const doc = assertDraft(await trial.run("追加按天汇总图，点开看明细，保留列表", original))
    assert.deepEqual(doc.components.find(c => c.id === "list"), before.components[0])
    assert.deepEqual(doc.queries.find(q => q.id === "rows"), before.queries[0])
    assert.equal(ownedTable(doc, chart.id)?.subview?.event, "point")
    assert.deepEqual(original, before)
})

test("runtime point reads inherit the calendar, grouping and active filter, and recheck access on every page", async () => {
    const pageFilters = [{ id: "status", field: "state", operator: "eq", label: "状态" }]
    const proposal = toolCall("propose_workspace", { create: {
        title: "趋势", components: [{ ...component, pageFilters }], queries: [{ ...query, inputs: ["state"] }],
    } })
    const trial = scriptedReads(datasourceId, [read, proposal])
    const doc = assertDraft(await trial.run("按天统计，可选状态，点击一天只看当天的记录"))
    const child = ownedTable(doc, chart.id)!
    const columns = [{ name: "id", type: "INTEGER", nullable: false, primaryKeyPosition: 1 },
        { name: "observed_at", type: "DATETIME" }, { name: "state", type: "TEXT" }, { name: "amount", type: "INTEGER" }]
    const sources = {
        getPublic: () => ({ id: datasourceId, engine: "sqlite" as const, name: "演示" }),
        describe: async () => fixtureSchema({ warnings: [], tables: [{ name: "events", columns }] }),
        execute: () => assert.fail("query planning must not execute SQL"),
    }
    const origin = { kind: "preview" as const, catalog: new ReadActionCatalog() }
    const link = { componentId: chart.id, value: "2026-01-01", chart: { unit: "day" as const }, controls: { status: "active" } }
    const plan = await prepareComponentQuery(sources, doc, child.id, { link, offset: 1 }, {}, origin)
    assert.equal(plan.query.id, child.queryId)
    assert.equal(plan.options.link?.query.sql, query.sql)
    assert.deepEqual(plan.options.link?.query.filters, [{ field: "state", operator: "eq", value: "active" }])
    assert.deepEqual(plan.options.link?.params.chart, link.chart)
    assert.equal(plan.options.link?.params.value, link.value)
    await assert.rejects(prepareComponentQuery(sources, doc, child.id, {}, {}, origin), /所属图表/)
    await assert.rejects(prepareComponentQuery(sources, doc, child.id, { link: { ...link, componentId: "other" } }, {}, origin), /所属图表/)
    columns.shift()
    await assert.rejects(prepareComponentQuery(sources, doc, child.id, { link, offset: 2 }, {}, origin), ServiceError)
})

test("a missing raw column, ungrouped chart or failed detail preflight cannot commit a partial proposal", async () => {
    const missing = { ...component, drilldown: { fields: ["id", "total"] } }
    const ungrouped = toolCall("propose_workspace", { create: {
        title: "按状态", queries: [{ id: "q", datasourceId, sql: "SELECT state, amount FROM events" }],
        components: [{ ...chart, xField: "state", yField: "amount", time: undefined, drilldown, queryId: "q" }],
    } })
    for (const [bad, reason] of [[create(missing), /原始列/], [ungrouped, /唯一的分组维度/]] as const) {
        const trial = scriptedReads(datasourceId, [read, bad, create(component)])
        const doc = assertDraft(await trial.run())
        assert.match(JSON.stringify(trial.requests[2]), reason)
        assert.equal(ownedTable(doc, chart.id)?.subview?.event, "point")
        assert.equal(trial.prepared.length, 2)
    }
    const rejected = scriptedReads(datasourceId, [read, create(component)], {
        reject(q) { if (q.id !== query.id) throw new ServiceError("invalid_input", "预检未通过。", "sql_invalid") },
    })
    assert.ok(!(await rejected.run()).some(item => item.kind === "draft"))
    assert.match(JSON.stringify(rejected.requests[2]), /"components",0,"drilldown"/)
    assert.ok(!JSON.stringify(rejected.requests).includes(rejected.prepared[1]!.id))
})
