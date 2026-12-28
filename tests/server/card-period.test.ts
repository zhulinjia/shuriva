import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import Database from "better-sqlite3"
import { createApplication } from "../../server/application.js"
import { SavedQueries } from "../../server/workspaces/saved-queries.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { applyCountEdit, prepareCountEdit } from "../../server/ai/workspace-count-edit.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { queryDatasetInputSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { localDay, rangeLabel, resolveTimeRange, shiftDay } from "../../shared/calendar-days.js"
import { fixtureSchema, fixtureAccess,fixturePrepareRead } from "../fixtures/assistant-input.js"
import {queryOperation} from "../../shared/schemas/workspace-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { workspaceResponseSchema } from "../../shared/schemas/workspace-response.js"
import { componentReadKey } from "../../src/app/community/workspaces/runtime/workspace-filter-state.js"
import { assertClarification, assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const instruction = "弄一个今天、昨天、最近7天、最近30天的成功支付订单统计"
const periods = {
    today: { type: "calendar", unit: "day" }, yesterday: { type: "calendar", unit: "day", offset: -1 },
    week: { type: "rolling", unit: "day", count: 7 }, month: { type: "rolling", unit: "day", count: 30 },
} as const
const ids = Object.keys(periods) as (keyof typeof periods)[]
const ranges = Object.values(periods)
function days(range: typeof ranges[number], date: string) {
    const { from, to } = resolveTimeRange(range, new Date(date + "T12:00:00"))
    return { from, to }
}
const field = "paid_at"
const status = { field: "payment_status", operator: "eq", value: "paid" }
const request = (sourceId: string) => ({ sourceId, tableName: "orders", mode: "count", title: "支付成功的订单",
    filters: [status], periods: { field, ranges } })
const orders = (datasourceId: string) => ({
    id: "orders", datasourceId, table: "orders",operation:queryOperation,fields:["id"],sql:"SELECT id FROM orders WHERE payment_status = :state",parameters:{state:"paid"},
})

const submit = (id:string) => {
    const {datasourceId,sql,parameters}=orders(id)
    return { id:"orders",datasourceId,sql,parameters }
}

test("rolling dates include today across months, leap days and years", () => {
    assert.deepEqual(days(periods.week, "2024-03-01"), { from: "2024-02-24", to: "2024-03-01" })
    assert.deepEqual(days(periods.month, "2026-01-01"), { from: "2025-12-03", to: "2026-01-01" })
    assert.deepEqual(days(periods.yesterday, "2026-01-01"), { from: "2025-12-31", to: "2025-12-31" })
    const count = request(randomUUID())
    for (const invalid of [{ mode: "rows", fields: ["id"] }, { groupBy: ["id"] },
        ...[[], [periods.today, periods.today], [periods.today, { ...periods.today, offset: 0 }], ["custom"], ["today"]].map(ranges => ({ periods: { field, ranges } }))]) {
        assert.equal(queryDatasetInputSchema.safeParse({ ...count, ...invalid }).success, false)
    }
})

test("a time-scoped table cannot offer writes that would drop its period", () => {
    const base = { ...orders(randomUUID()),fields:["id","amount"],sql:"SELECT id, amount FROM orders",parameters:undefined,identity:"id" }
    const table = { id: "table", queryId: base.id, type: "table", title: "记录" }
    const period = { field, range: periods.today }
    for (const operations of [["update"], ["delete"], ["insert", "update"]]) {
        const form = { keyField: "id", fields: [{ field: "amount" }], operations, ...(operations.includes("update") && { updateEntry: "toolbar" }) }
        const document = { version: 2, title: "记录", queries: [base], components: [{ ...table, form }] }
        assert.ok(workspaceDocumentSchema.safeParse(document).success)
        assert.equal(workspaceDocumentSchema.safeParse({ ...document, components: [{ ...table, form, period }] }).success, false)
    }
})

test("the assistant uses authorized fields and model-supplied filter values regardless of field comments", async () => {
    const sourceId = randomUUID()
    const input = assistantInput({ instruction, datasourceIds: [sourceId] })
    const decisions: string[] = []
    const run = async (known: boolean, unseen = false) => {
        const assistant = new WorkspaceAssistant({
            getPublic: () => ({ id: sourceId, engine: "sqlite", name: "记录" }),
            prepareRead:fixturePrepareRead,describe:async()=>fixtureSchema({warnings:[],
                tables: [{ name: "orders", columns: [
                    { name: "id", type: "INTEGER" },
                    { name: status.field, type: "TEXT", comment: known ? "paid 表示支付成功" : undefined },
                    ...Array.from({ length: unseen ? 39 : 0 }, (_, i) => ({ name: "extra" + i, type: "TEXT" })),
                    { name: field, type: "DATETIME", comment: "支付成功时间" },
                ] }],
            }),
            isScopeCurrent: () => true,
        }, () => ({
            async request(raw) {
                const { results } = raw as MockContext
                if (!results.length) return toolCall("list_datasets",{})
                assert.doesNotMatch(JSON.stringify(raw), /以便选择订单表/)
                if (results.length === 1) {
                    assert.equal(results[0]?.tool, "list_datasets")
                    return toolCall("describe_dataset", { sourceId, tableName: "orders" })
                }
                if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
                return toolCall("propose_workspace",{mode:"create",presentation:"live",candidate:{
                    version:2,title:"订单统计",queries:[submit(sourceId)],
                    components:ids.map(key=>({id:key,title:rangeLabel(periods[key]),queryId:"orders",type:"count",period:{field,range:periods[key]}})),
                }})
            },
        }))
        return assistant.turn(input, { ...turnOptions, record(event) { if (event.kind === "decision") decisions.push(event.reason) } })
    }
    const [result] = await run(true)
    assert.ok(result?.kind === "draft" && result.presentation === "live")
    assert.deepEqual(result.document.components.map(c => c.type === "count" && c.period?.range), ranges)
    assert.equal(result.document.queries.length, 1)
    assert.deepEqual(result.document.queries[0]?.parameters, {state:"paid"})
    assert.ok(!decisions.includes("model_question"))
    const [unknown] = await run(false)
    assert.ok(unknown?.kind === "draft")
    assert.deepEqual(unknown.document.queries[0]?.parameters, {state:"paid"})
    assertClarification(await run(true, true))
})

test("the assistant preserves exact fixed windows, independent titles and status conditions on creation", async () => {
    const id = randomUUID()
    const candidate = {
        version: 2, title: "订单统计", queries: [submit(id)],
        components: ids.map((key, index) => ({ id: key, title: rangeLabel(ranges[(index + 1) % ranges.length]), queryId: "orders", type: "count",
            period: { field, range: { type: "fixed", ...days(periods[key], "2026-12-20") } } })),
    }
    for (const type of ["DATE", "DATETIME"]) {
        const assistant = new WorkspaceAssistant({
            getPublic: () => ({ id, engine: "sqlite", name: "记录" }),
            prepareRead:fixturePrepareRead,describe:async()=>fixtureSchema({warnings:[], tables: [{ name: "orders", columns: [
                { name: "id", type: "INTEGER" }, { name: field, type },
                { name: status.field, type: "TEXT", comment: "paid 表示支付成功" },
            ] }] }),
            isScopeCurrent: () => true,
        }, () => ({
            async request(raw) {
                const { results } = raw as MockContext
                if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
                if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
                return toolCall("propose_workspace", { mode: "create", candidate })
            },
        }))
        const [draft] = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
        assert.ok(draft?.kind === "draft", type)
        assert.deepEqual(draft.document, workspaceDocumentSchema.parse({...candidate,queries:[orders(id)]}))
    }
})

test("selected count edits never derive title changes from calendar labels", () => {
    const current = workspaceDocumentSchema.parse({ version: 2, title: "统计", queries: [orders(randomUUID())], components: [
        { id: "card", title: "最近7天", type: "count", queryId: "orders", period: { field, range: periods.week } },
    ] })
    const target = prepareCountEdit(current, "card")
    for (const period of [null, { field, range: periods.yesterday }]) {
        for (const title of [undefined, "新标题"]) {
            const edit = applyCountEdit(target, { period, ...(title && { title }) })
            assert.ok("document" in edit)
            const [card] = edit.document.components
            assert.ok(card?.type === "count")
            assert.equal(card.title, title ?? "最近7天")
            assert.deepEqual(card.period, period ?? undefined)
        }
    }
})

test("a checked card preview survives a redundant question and the next turn can edit just one period", async () => {
    const id = randomUUID()
    const candidate = { version: 2, title: "统计", queries: [submit(id)], components: ids.map(id =>
        ({ id, title: rangeLabel(periods[id]), type: "count", period: { field, range: periods[id] }, queryId: "orders" })) }
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id, engine: "sqlite", name: "记录" }),
        prepareRead:fixturePrepareRead,describe:async()=>fixtureSchema({warnings:[], tables: [{ name: "orders", columns: [
            { name: "id", type: "INTEGER" }, { name: field, type: "TIMESTAMP" },
            { name: status.field, type: "TEXT", comment: "paid 表示支付成功" },
        ] }] }),
        isScopeCurrent: () => true,
    }, () => ({
        async planEdit(prompt) {
            assert.ok(prompt && typeof prompt === "object")
            return toolCall("plan_workspace", { actions: [{ kind: "update", aspect: "period", targetId: "today" }] })
        },
        async request(raw) {
            const { results, current } = raw as MockContext & { current: boolean }
            if (current) {
                if (!results.length) return toolCall("describe_workspace", {})
                return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                    { type: "component.update", componentId: "today", changes: { period: { field, range: periods.yesterday } } },
                ] } })
            }
            if (!results.length) return toolCall("describe_dataset", { sourceId: id, tableName: "orders" })
            if (results.length === 1) return toolCall("propose_workspace", { mode: "create", candidate })
            return { kind: "finish", blocks: [{ kind: "question", text: "要不要看预览？" }] }
        },
    }))
    const [draft] = await assistant.turn(assistantInput({ instruction, datasourceIds: [id] }), turnOptions)
    assert.ok(draft?.kind === "draft")
    const [changed] = await assistant.turn(assistantInput({
        instruction: "第一张卡换成昨天", datasourceIds: [id], current: draft.document,
    }), turnOptions)
    assert.ok(changed?.kind === "draft")
    const first = changed.document.components[0]
    assert.deepEqual(first?.type === "count" && first.period?.range, periods.yesterday)
    assert.equal(first?.title, "今天")
    assert.deepEqual(changed.document.components.slice(1), draft.document.components.slice(1))
    assert.deepEqual(changed.document.queries, draft.document.queries)
})

test("SQLite previews, saved counts, aggregates and their details share the period and enforce filter access", async t => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("unused", [])
    const db = new Database(path)
    const day = localDay(new Date())
    const offsetTime = day + "T00:01:00+08:00"
    const sameDay = localDay(new Date(offsetTime)) === day
    try {
        db.exec("CREATE TABLE orders(id INTEGER PRIMARY KEY, paid_at DATETIME, payment_status TEXT, amount INTEGER)")
        const add = db.prepare("INSERT INTO orders(paid_at, payment_status, amount) VALUES (?, ?, 10)")
        for (const offset of [-30, -29, -7, -6, -1, 0, 1]) add.run(shiftDay(day, offset) + " 00:00:00", "paid")
        add.run(day + " 23:59:59.999", "paid")
        add.run(day, "pending")
        add.run(null, "paid")
        add.run(offsetTime + "\r\n", "paid")
        add.run(day + " invalid", "paid")
    } finally { db.close() }
    const datasourceId = await createSource(cookie, "订单", path)
    const base = { ...orders(datasourceId),identity:"id" }
    const period = { field, range: periods.today }
    const document = workspaceDocumentSchema.parse({
        version: 2, title: "记录", queries: [base, { ...orders(datasourceId), id: "sum", fields: ["value"],
            sql:"SELECT SUM(amount) AS value FROM orders WHERE payment_status = :state",
            annotations:{measures:[{field:"amount",fn:"sum",as:"value"}]} },{...base,id:"rows"} ],
        components: [
            ...ids.map(id => ({ id, type: "count", title: rangeLabel(periods[id]), queryId: "orders", period: { field, range: periods[id] } })),
            { id: "copy", type: "count", title: "今天", queryId: "orders", period },
            { id: "all", type: "count", title: "全部", queryId: "orders" },
            { id: "sum", type: "metric", title: "合计", queryId: "sum", field: "value", period },
            { id: "rows", type: "table", title: "明细", queryId: "rows",
                subview: { ownerId: "today", event: "inspect", mode: "drawer", title: "明细" } },
        ],
    })
    const post = (route: string, payload: object) => app.inject({ method: "POST", url: "/api/workspaces" + route, headers, payload })
    const saved = await post("", document)
    assert.equal(saved.statusCode, 201, saved.body)
    const version = workspaceResponseSchema.parse(saved.json())
    assert.deepEqual(version.document, document)
    const read = (componentId: string) => post("/" + version.id + "/query", { revision: version.revision, componentId })
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const shared = new SavedQueries(new WorkspaceStore(storage), sources)
    const executions = t.mock.method(sources, "execute")
    const parallel = await Promise.all(["all", ...ids, "copy"].map(id =>
        shared.run(version.id, version.revision, id, {}, { sessionScope: "same" })))
    const today = sameDay ? 3 : 2
    const yesterday = sameDay ? 1 : 2
    assert.deepEqual(parallel.map(result => result.rows), [11, today, yesterday, 5, 7, today].map(count => [{ count }]))
    assert.equal(executions.mock.callCount(), 5)
    for (const [componentId, expected] of [["today", today], ["yesterday", yesterday], ["week", 5], ["month", 7]] as const) {
        const preview = await post("/preview", { document, componentId })
        assert.equal(preview.statusCode, 200, preview.body)
        assert.deepEqual(preview.json().rows, [{ count: expected }])
        assert.deepEqual((await read(componentId)).json().rows, [{ count: expected }])
    }
    assert.deepEqual((await read("sum")).json().rows, [{ value: today * 10 }])
    assert.deepEqual((await read("rows")).json().rows.sort((a:{id:number}, b:{id:number}) => a.id - b.id), sameDay ? [{ id: 6 }, { id: 8 }, { id: 11 }] : [{ id: 6 }, { id: 8 }])
    const change = (field: string) => workspaceDocumentSchema.parse({ ...document, components: document.components.map(c =>
        c.id === "today" || c.id === "sum" ? { ...c, period: { field, range: periods.yesterday } } : c) })
    const next = change(field)
    for (const id of ["today", "rows", "sum"]) {
        assert.notEqual(componentReadKey(next, id), componentReadKey(version.document, id))
    }
    assert.equal(componentReadKey(next, "week"), componentReadKey(version.document, "week"))
    assert.deepEqual((await post("/preview", { document: next, componentId: "rows" })).json().rows.sort((a:{id:number}, b:{id:number}) => a.id - b.id),
        sameDay ? [{ id: 5 }] : [{ id: 5 }, { id: 11 }])
    assert.equal((await post("", change("amount"))).statusCode, 400)
    const url = "/api/datasources/" + datasourceId
    const { preferences } = (await app.inject({ url: url + "/schema", headers })).json()
    const blocked = await app.inject({ method: "PUT", url: url + "/metadata", headers,
        payload: { ...preferences, access:fixtureAccess({orders:["id","amount","payment_status"]}) } })
    assert.equal(blocked.statusCode, 200, blocked.body)
    for (const componentId of ["today", "sum", "rows"]) {
        assert.equal((await read(componentId)).statusCode, 403)
        assert.equal((await post("/preview", { document, componentId })).statusCode, 403)
    }
})
