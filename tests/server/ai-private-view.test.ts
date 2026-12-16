import { respectsOwnership } from "../../server/ai/subview-plan.js"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { assistantResponseSchema, type AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceV2DocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, scriptedDraft, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const chart = { id: "trend", title: "每日注册人数", type: "chart", chartType: "line", xField: "day", yField: "users", queryId: "days" }
const list = { id: "list", title: "原用户列表", type: "table", queryId: "people" }
const count = { id: "total", title: "用户总数", type: "count", queryId: "people" }
const point = { kind: "subview", targetId: chart.id }
const defaults = ["id", "name", "status", "registered"]
const all = [...defaults, "optional_note"]
type Document = ReturnType<typeof workspaceV2DocumentSchema.parse>

function assertPlannerScope(context: unknown, current: Document) {
    const { components, capabilities } = context as {
        components: { id: string; subview?: { fields: string[] } }[]
        capabilities: Record<string, string[]>
    }
    const serialized = JSON.stringify(context)
    assert.doesNotMatch(serialized, /private-filter|private-row|private_note|local_only|salary/)
    const roots = current.components.filter(c => c.type === "placeholder" || !c.subview).map(c => c.id)
    assert.deepEqual(components.map(c => c.id), roots)
    assert.deepEqual(Object.keys(capabilities).sort(), [...roots].sort())
    for (const child of current.components) {
        if (child.type === "placeholder" || !child.subview) continue
        const { ownerId } = child.subview
        assert.ok(capabilities[ownerId]?.includes("subview"))
        assert.ok(!serialized.includes(child.id))
        const owner = components.find(c => c.id === ownerId)
        const query = current.queries.find(q => q.id === child.queryId)
        assert.ok(query)
        assert.deepEqual(owner?.subview, { ...child.subview, fields: query.fields })
    }
}

async function setup(t: TestContext) {
    const { createSource, createSqliteFile, app, login } = await createFixture(t)
    const cookie = await login()
    const headers = { ...WRITE_HEADERS, cookie }
    const path = createSqliteFile("active", [])
    const db = new Database(path)
    try {
        db.exec(`
            ALTER TABLE records ADD COLUMN registered DATETIME;
            ALTER TABLE records ADD COLUMN optional_note TEXT;
            ALTER TABLE records ADD COLUMN private_note TEXT;
            ALTER TABLE records ADD COLUMN local_only TEXT;
            ALTER TABLE records ADD COLUMN salary INTEGER;
            INSERT INTO records (name, status, registered) VALUES
              ('private-row','private-filter','2026-01-03 12:00:00'),
              ('different-day','private-filter','2026-01-04 00:00:00'),
              ('different-status','other','2026-01-03 20:00:00');
        `)
    } finally { db.close() }
    const id = await createSource(cookie, "注册", path)
    const url = "/api/datasources/" + id
    async function describe() {
        const response = await app.inject({ headers, url: url + "/schema" })
        assert.equal(response.statusCode, 200, response.body)
        return response.json<DatasourceSchema>()
    }
    const { preferences } = await describe()
    const access = { tables: [{ name: "records", columns: [
        { name: "private_note", visible: false }, { name: "local_only", ai: false },
        { name: "salary", read: false, aggregate: true }, { name: "optional_note", defaultVisible: false },
    ] }] }
    const limited = await app.inject({ headers, method: "PUT", url: url + "/metadata", payload: { ...preferences, access } })
    assert.equal(limited.statusCode, 200, limited.body)
    const source = { describe, getPublic: () => ({ id, name: "注册", engine: "sqlite" as const }), isScopeCurrent: () => true }
    const base = { datasourceId: id, table: "records" }
    const initial = workspaceV2DocumentSchema.parse({
        version: 2, title: "独立业务块", components: [chart, list, count],
        queries: [{
            ...base, id: "days", fields: ["day", "users"], groupBy: ["day"],
            timeBucket: { field: "registered", as: "day", unit: "day" },
            filters: [{ field: "status", operator: "eq", value: "private-filter" }],
            aggregates: [{ fn: "count", field: "id", as: "users" }],
        }, { ...base, id: "people", fields: ["id", "name"], limit: 1, orderBy: { field: "id", direction: "desc" } }],
    })
    async function edit(current: Document, instruction: string, ...actions: object[]) {
        const before = structuredClone(current)
        let plans = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async planEdit(context) {
                plans++
                assertPlannerScope(context, current)
                return toolCall("plan_workspace", { actions })
            },
            async request() { throw Error("A scoped operation must not fall back to an unrestricted workspace proposal") },
        }))
        const input = assistantInput({ current, instruction, datasourceIds: [id] })
        const blocks = await assistant.turn(input, turnOptions)
        assistantResponseSchema.parse({ requestId: input.requestId, traceId: id, blocks })
        assert.deepEqual(current, before)
        assert.equal(plans, 1)
        assert.equal(blocks.length, 1)
        return blocks[0]!
    }
    async function read(document: Document, componentId: string, params = {}) {
        const response = await app.inject({
            headers, method: "POST", url: "/api/workspaces/preview", payload: { document, componentId, params },
        })
        assert.equal(response.statusCode, 200, response.body)
        return response.json().rows
    }
    return { source, initial, edit, read, id }
}

function draft(block: AssistantBlock) {
    assert.ok(block.kind === "draft" && block.document.version === 2, block.kind)
    assert.equal(block.mode, "edit")
    assert.equal(block.presentation, "live")
    return block.document
}

function childOf(document: Document, ownerId: string) {
    const children = document.components.filter(c => c.type !== "placeholder" && c.subview?.ownerId === ownerId)
    assert.equal(children.length, 1)
    const child = children[0]
    assert.ok(child?.type === "table" && child.subview)
    const query = document.queries.find(q => q.id === child.queryId)
    assert.ok(query)
    return { child, query, view: child.subview }
}

test("a point opens a private day query, follow-ups reuse its IDs, and removal restores the original document", async t => {
    const { initial, edit, read } = await setup(t)
    const one = draft(await edit(initial, "点击折线图看当天注册用户，只展示姓名", { ...point, fields: ["name"] }))
    const first = childOf(one, chart.id)
    assert.equal(first.view.mode, "drawer")
    assert.equal(first.view.event, "point")
    assert.deepEqual(first.query.fields, ["name"])
    const two = draft(await edit(one, "全部都要显示，标题改成当天注册", { ...point, fields: "all", title: "当天注册" }))
    const next = childOf(two, chart.id)
    assert.equal(next.child.id, first.child.id)
    assert.equal(next.query.id, first.query.id)
    assert.equal(next.view.title, "当天注册")
    assert.deepEqual(next.query.fields, all)
    for (const doc of [one, two]) {
        assert.deepEqual(doc.components.filter(c => c.id !== first.child.id), initial.components)
        assert.deepEqual(doc.queries.filter(q => q.id !== first.query.id), initial.queries)
        assert.deepEqual(await read(doc, list.id), [{ id: 3, name: "different-status" }])
    }
    const link = { componentId: chart.id, value: "2026-01-03", chart: { unit: "day" } }
    assert.deepEqual(await read(one, first.child.id, { link }), [{ name: "private-row" }])
    const rows = await read(two, next.child.id, { link })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].name, "private-row")
    assert.deepEqual(Object.keys(rows[0]).sort(), [...all].sort())
    const end = draft(await edit(two, "删除折线图的查看明细入口", { ...point, remove: true }))
    assert.deepEqual(end, initial)
})

test("a modal owned by a count and a chart drawer keep independent queries even on the same table", async t => {
    const { initial, edit } = await setup(t)
    const one = draft(await edit(initial, "点折线图打开侧栏", point))
    assert.deepEqual(childOf(one, chart.id).query.fields, defaults)
    const two = draft(await edit(one, "用户总数点开弹窗显示编号", {
        kind: "subview", targetId: count.id, mode: "dialog", fields: ["id"],
    }))
    const card = childOf(two, count.id)
    assert.equal(card.view.mode, "dialog")
    assert.equal(card.view.event, "inspect")
    assert.deepEqual(card.query.fields, ["id"])
    assert.notEqual(card.query.id, list.queryId)
    assert.notEqual(card.query.id, childOf(one, chart.id).query.id)
    assert.deepEqual(two.components.filter(c => c.id !== card.child.id), one.components)
    assert.deepEqual(two.queries.filter(q => q.id !== card.query.id), one.queries)
})

test("removing a chart releases only its own private view and queries, leaving a peer detail and list intact", async t => {
    const { initial, source, edit, read, id } = await setup(t)
    const withCard = draft(await edit(initial, "给总数卡片加明细", { ...point, targetId: count.id, fields: ["id"] }))
    const current = draft(await edit(withCard, "点击折线图查看当天所有用户", { ...point, fields: "all" }))
    const assistant = new WorkspaceAssistant(source, () => ({
        async planEdit(context) {
            assertPlannerScope(context, current)
            return toolCall("plan_workspace", { actions: [{ kind: "remove", targetId: chart.id }] })
        },
        async request() {
            const operations = [{ type: "component.remove", componentId: chart.id }]
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations } })
        },
    }))
    const input = assistantInput({ current, instruction: "删除每日注册人数折线图", datasourceIds: [id] })
    const [result] = await assistant.turn(input, turnOptions)
    assert.ok(result?.kind === "draft")
    assert.deepEqual(result.document, {
        ...withCard, components: withCard.components.filter(c => c.id !== chart.id),
        queries: withCard.queries.filter(q => q.id !== chart.queryId),
    })
    const after = workspaceV2DocumentSchema.parse(result.document)
    assert.deepEqual(await read(after, list.id), await read(initial, list.id))
})

test("repeating an existing or already removed entry produces a valid text response without a new revision", async t => {
    const { initial, edit } = await setup(t)
    const one = draft(await edit(initial, "点折线图查看注册明细", point))
    const repeated = await edit(one, "还是看原来这些字段", point)
    const absent = await edit(initial, "删除查看注册明细的入口", { ...point, remove: true })
    for (const result of [repeated, absent]) {
        assert.ok(result.kind === "text")
        assert.deepEqual(result.refs, [])
    }
})

test("forbidden fields, unrelated targets and mixed edits never degrade to another operation", async t => {
    const { initial, edit } = await setup(t)
    for (const actions of [
        ...["private_note", "salary", "local_only", "unknown"].map(field => [{ ...point, fields: ["name", field] }]),
        [{ ...point, targetId: "absent" }], [{ ...point, targetId: list.id }],
        [point, { kind: "rename", targetId: list.id, title: "错误修改" }],
    ]) {
        const result = await edit(initial, "点击折线图查看明细", ...actions)
        assert.equal(result.kind, "question", JSON.stringify(actions))
    }
})

test("a generic replacement cannot silently turn a public table into a private detail", async t => {
    const { source, initial, id } = await setup(t)
    const current = { ...initial, components: initial.components.filter(c => c.type !== "count") }
    const task = { current, datasourceIds: [id], instruction: "点折线图查看明细" }
    await assert.rejects(scriptedDraft(source, task, "replace", visible => {
        const doc = visible as Document
        const subview = { ownerId: chart.id, title: "非法替换", mode: "drawer", event: "point" }
        return { ...doc, components: doc.components.map(c => c.id === list.id ? { ...c, subview } : c) }
    }), { reason: "ai_invalid_workspace" })
})

test("generic edits cannot rewrite a private component or its query", async t => {
    const { initial, edit } = await setup(t)
    const current = draft(await edit(initial, "点击折线图查看当天所有用户", { ...point, fields: "all" }))
    const { query, child } = childOf(current, chart.id)
    assert.ok(respectsOwnership(current, { ...current, title: "仅修改工作台标题" }))
    const modified = structuredClone(current)
    modified.queries.find(q => q.id === query.id)!.limit = 1
    assert.equal(respectsOwnership(current, modified), false)
    const changed = structuredClone(current)
    changed.components.find(c => c.id === child.id)!.title = "替换私有明细"
    assert.equal(respectsOwnership(current, changed), false)
    assert.equal(respectsOwnership(current, initial), false)
})
