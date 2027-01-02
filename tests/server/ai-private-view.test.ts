import { fitSubviewContext, planTableColumns, respectsOwnership } from "../../server/ai/subview-plan.js"
import { concreteEdits } from "../../server/workspaces/editing/schemas/edit-commands.js"
import { PLAN_BYTES } from "../../server/ai/model-budget.js"
import { recordEdit, refocusSubview, visibleEdits } from "../../shared/recent-edits.js"
import assert from "node:assert/strict"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { bindNativeRead } from "../../server/datasources/query-binding.js"
import { assertDraft, fixtureAccess, fixturePrepareRead, finishDraft, type MockContext, proposalDocument } from "../fixtures/assistant-input.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { Candidates } from "../../server/ai/candidates.js"
import { describeForModel, prepareEditor } from "../../server/ai/candidate-editor.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { assistantResponseSchema, assistantTurnSchema, type AssistantBlock } from "../../shared/schemas/assistant-turn.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import {
    assertClarification, scriptedTurn, assistantInput, scriptedDraft, toolCall, turnOptions, unavailableExplanation,
} from "../fixtures/assistant-input.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"
import { detailRequest, initialTemplate, templateRequest } from "../../src/components/create/business-template.js"

const chart = { id: "trend", title: "每日注册人数", type: "chart", chartType: "line", xField: "day", yField: "users", queryId: "days" }
const list = { id: "list", title: "原用户列表", type: "table", queryId: "people" }
const count = { id: "total", title: "用户总数", type: "count", queryId: "people" }
const detail = (drilldown: object | null, componentId:string = chart.id) => ({ type:"component.update",componentId, changes:{drilldown} })
const point = detail({})
const defaults = ["id", "name", "status", "registered"]
const all = [...defaults, "optional_note"]
const timeAxis = { field: "registered", as: "day", unit: "day" as const }
type Document = ReturnType<typeof workspaceDocumentSchema.parse>

test("large detail tables retain the active projection and do not exhaust the planning budget", () => {
    const fields = Array.from({ length: 100 }, (_, i) => "field" + i)
    const components = Array.from({ length: 6 }, (_, i) => ({ subview: {
        ownerId: "card" + i, fields, columns: fields.map(field => ({ field, label: "中".repeat(110), width: 180 })),
    } }))
    const plan = { components, instruction: "继续修改" }
    const focused = structuredClone(components[0])
    assert.ok(Buffer.byteLength(JSON.stringify(plan)) > PLAN_BYTES)
    fitSubviewContext(plan, "card0")
    assert.ok(Buffer.byteLength(JSON.stringify(plan)) <= PLAN_BYTES)
    assert.deepEqual(components[0], focused)
    for (const item of components) assert.deepEqual(item.subview.fields, fields)
    assert.ok(components.some(item => "omitted" in item.subview))
    fitSubviewContext(plan, undefined, 1024)
    assert.ok(components.some(item => !Object.hasOwn(item.subview, "fields") && "omitted" in item.subview))
})

function assertPlannerScope(context: unknown, current: Document) {
    const { components, capabilities } = context as {
        components: { id: string; subview?: { fields: string[] } }[]
        capabilities: Record<string, string[]>
    }
    const serialized = JSON.stringify(context)
    assert.doesNotMatch(serialized, /private-row|private_note|local_only|salary/)
    if (current.queries.some(q => q.id === "days" && q.parameters?.state === "private-filter")) assert.match(serialized, /private-filter/)
    const roots = current.components.filter(c => c.type === "placeholder" || !c.subview).map(c => c.id)
    assert.deepEqual(components.map(c => c.id), roots)
    assert.deepEqual(Object.keys(capabilities).sort(), [...roots].sort())
    for (const child of current.components) {
        if (child.type === "placeholder" || !child.subview) continue
        const { ownerId } = child.subview
        assert.ok(capabilities[ownerId]?.includes("changes.drilldown"))
        assert.ok(!serialized.includes(child.id))
        const owner = components.find(c => c.id === ownerId)
        const query = current.queries.find(q => q.id === child.queryId)
        assert.ok(query)
        const columns = child.type === "table" && child.columns
        assert.deepEqual(owner?.subview, { ...child.subview, fields: query.fields, ...(columns && { columns }) })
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
    const access = fixtureAccess({ records: [...all] })
    const limited = await app.inject({ headers, method: "PUT", url: url + "/metadata", payload: { ...preferences, access } })
    assert.equal(limited.statusCode, 200, limited.body)
    const schema = await describe()
    const source = { describe: async () => structuredClone(schema), prepareRead: fixturePrepareRead,
        getPublic: () => ({ id, name: "注册", engine: "sqlite" as const }), isScopeCurrent: () => true }
    const initial = workspaceDocumentSchema.parse({
        version: 3, title: "独立业务块", components: [chart, list, count],
        queries: [bindNativeRead({
            id: "days", datasourceId: id, timeAxis,
            sql: "SELECT DATE(registered) AS day, COUNT(id) AS users FROM records WHERE status = :state GROUP BY DATE(registered)",
            parameters: { state: "private-filter" },
        }, schema.tables, "sqlite", [], access).query, bindNativeRead({
            id: "people", datasourceId: id, sql: "SELECT id, name FROM records ORDER BY id DESC", limit: 1,
        }, schema.tables, "sqlite", [], access).query],
    })
    async function edit(current: Document, instruction: string, ...actions: object[]) {
        const before = structuredClone(current)
        let plans = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(context, options) {
                if (options.finishMode === "explanation") return unavailableExplanation(context, options)
                plans++
                assertPlannerScope(context, current)
                if (plans > 1) {
                    const retry = context as { validation?: { reason: string }[] }
                    assert.ok(retry.validation?.[0]?.reason)
                }
                return toolCall("propose_workspace", { operations: actions })
            },
        }))
        const input = assistantInput({ current, instruction, datasourceIds: [id] })
        const blocks = await assistant.turn(input, turnOptions)
        assistantResponseSchema.parse({ requestId: input.requestId, traceId: id, blocks })
        assert.deepEqual(current, before)
        if (blocks[0]?.kind === "question") assert.ok(plans >= 1)
        else assert.equal(plans,1)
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
    assert.ok(block.kind === "draft" && block.document.version === 3, JSON.stringify(block))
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

test("the trend template creates a standalone chart before the next request compiles its point drawer", async t => {
    const { source, id, edit, read } = await setup(t)
    const instruction = templateRequest({ ...initialTemplate, period: "year" })
    const trend = await scriptedDraft(source, { instruction, datasourceIds: [id] }, "create", () => ({
        version: 3, title: "每日注册人数",
        queries: [{ id: "days", datasourceId: id, timeAxis,
            sql: "SELECT DATE(registered) AS day, COUNT(DISTINCT id) AS users FROM records GROUP BY DATE(registered)" }],
        components: [{ ...chart, time: { range: { type: "calendar", unit: "year", throughToday: true }, unit: "day" } }],
    }), "records")
    assert.equal(trend.components.length, 1)
    const next = draft(await edit(trend, detailRequest("users"), detail({fields: ["id"]})))
    const { child, view } = childOf(next, chart.id)
    assert.equal(view.mode, "drawer")
    assert.deepEqual(next.components[0], trend.components[0])
    const link = { componentId: chart.id, value: "2026-01-03", chart: { unit: "day" } }
    const rows = await read(next, child.id, { link })
    assert.deepEqual(rows.map((row: { id: number }) => row.id).sort(), [1, 3])
})

test("explicit child targeting exposes just the child and reattaches it without rewriting its chart or sibling list", async t => {
    const { initial, source, id, edit } = await setup(t)
    const current = draft(await edit(initial, "展开选中日期的明细", detail({fields: defaults})))
    const { child, query } = childOf(current, chart.id)
    const columns = [{ field: "name", width: 213, label: "客户" }]
    const run = (action: object) => {
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(context, options) {
                if (options.finishMode === "explanation") return unavailableExplanation(context, options)
                const serialized = JSON.stringify(context)
                assert.doesNotMatch(serialized, /"title":"每日注册人数"|原用户列表|用户总数|private-row|独立业务块/)
                const plan = JSON.parse(serialized)
                assert.deepEqual(plan.components.map((c: { id: string }) => c.id), [child.id])
                assert.ok(!plan.capabilities[child.id].includes("layout.move") && !plan.capabilities[child.id].includes("changes.rowDetail"))
                assert.equal(plan.componentScope.queryId, query.id)
                assert.equal(plan.componentScope.parentType, "chart")
                return toolCall("propose_workspace", { operations: [action] })
            },
        }))
        return assistant.turn(assistantInput({ current, instruction: "调整这里的显示", datasourceIds: [id], targetComponentId: child.id }), turnOptions)
    }
    const [block] = await run({ type: "component.update", componentId: child.id, changes:{columns} })
    const result = draft(block!)
    assert.deepEqual(result, { ...current, components: current.components.map(c => c.id === child.id ? { ...c, columns } : c) })
    for (const action of [{ type: "component.update", componentId: list.id, changes:{title:"越界"} }, { type: "component.remove", componentId: child.id }]) {
        const [blocked] = await run(action)
        assert.ok(blocked?.kind === "question" && blocked.text.includes("选中"))
    }
})

test("the same column action handles independent and owned tables without crossing targets", async t => {
    const { initial, edit, source, id } = await setup(t)
    const current = draft(await edit(initial, "展开当天对应的条目", detail({fields: defaults})))
    const { child, query } = childOf(current, chart.id)
    const generalContext = JSON.stringify(describeForModel(current))
    assert.ok(!generalContext.includes(child.id) && !generalContext.includes(query.id))
    const columns = [{ field: "name", width: 197, label: "称呼" }]
    const standalone = { type: "component.update", componentId: list.id, changes:{columns} }
    const nested = {type:"columns.label",componentId:chart.id,part:"subview",columns}
    const changed = draft(await edit(current, "单改弹出层里的称呼", nested))
    assert.deepEqual(childOf(changed, chart.id).child.columns, columns)
    assert.deepEqual(changed.queries, current.queries)
    assert.deepEqual(changed.components.filter(c => c.id !== child.id), initial.components)
    const other = draft(await edit(current, "改独立列表", standalone))
    const root = other.components.find(c => c.id === list.id)
    assert.ok(root?.type === "table")
    assert.deepEqual(root.columns, columns)
    assert.deepEqual(childOf(other, chart.id).child, child)
    for (const column of [{ field: "name", width: 197 }, { field: "name", label: "称呼" }]) {
        const repeated = await edit(other, "确认这列的配置", { ...standalone, changes:{columns: [column]} })
        assert.ok(repeated.kind === "text" && repeated.text.includes("未重复保存"))
    }
    for (const action of [{ ...standalone, componentId: child.id }, detail({columns},list.id),
        detail({ columns: [{ field: "local_only", width: 98 }] }), { ...standalone, componentId: chart.id }]) {
        assert.equal((await edit(current, "调整列", action)).kind, "question")
    }
    const extra = { ...count, id: "side_count", queryId: "counts", subview: child.subview }
    const multi = workspaceDocumentSchema.parse({ ...current, components: [...current.components, extra],
        queries: [...current.queries, { ...query, id: "counts", fields: ["id"], sql: "SELECT id FROM records" }] })
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(ctx, options) {
            if (options.finishMode === "explanation") return unavailableExplanation(ctx, options)
            assert.doesNotMatch(JSON.stringify(ctx), /side_count|private-row/)
            return toolCall("propose_workspace", { operations: [nested] })
        },
    }))
    const run = async (doc: Document) => (await assistant.turn(assistantInput({
        instruction: "里面的表格，改下称呼那一栏", current: doc, datasourceIds: [id],
    }), turnOptions))[0]!
    const result = draft(await run(multi))
    assert.deepEqual(result.components.find(c => c.id === extra.id), multi.components.at(-1))
    assert.deepEqual(result.queries, multi.queries)
    const recent = recordEdit(multi, { id, revision: 3, document: result })
    assert.equal(visibleEdits({ workspaceId: id, revision: 3, recent }, result)?.[0]?.[0]?.part, "subview")
    const ambiguous = workspaceDocumentSchema.parse({ ...multi,
        components: [...current.components, { ...child, id: "second", queryId: "counts" }] })
    assert.equal((await run(ambiguous)).kind, "question")
})

test("compatible split settings commit once, conflicts and cross-target settings never commit partially", async t => {
    const { initial, edit } = await setup(t)
    const current = draft(await edit(initial, "居中打开", detail({fields: defaults, mode: "dialog"})))
    const width = detail({ columns:[{field:"name",width:190}] })
    const hide = detail({ columns:[{field:"name",hidden:true}] })
    const side = detail({mode: "drawer"})
    for (const actions of [[side, width, hide], [hide, width, side], [side, detail({columns: [{ field: "name", hidden: true, width: 190 }]})]]) {
        const next = draft(await edit(current, "从右边展开，先藏起名称并保留它的宽度", ...actions))
        const { view, child } = childOf(next, chart.id)
        assert.equal(view.mode, "drawer")
        assert.deepEqual(child.columns, [{ field: "name", width: 190, hidden: true }])
        assert.deepEqual(next.queries, current.queries)
        assert.deepEqual(next.components.filter(c => c.id !== child.id), initial.components)
    }
    for (const extra of [detail(null), detail({mode: "dialog"}), { ...width, componentId: count.id },
        detail({ columns: [{ field: "name", width: 250 }] }), { type:"component.update", componentId:list.id,changes:{columns:[{field:"name",hidden:true}]} }]) {
        assert.equal((await edit(current, "冲突请求", width, side, extra)).kind, "question")
    }
})

const nameFailure = "字段名称未通过校验，原配置已保留。"
function explainNames(context: unknown, options: { tools: object; finishMode?: string }) {
    assert.partialDeepStrictEqual(context, { purpose: "explain_failure" })
    assert.equal(options.finishMode, "explanation")
    assert.deepEqual(Object.keys(options.tools), [])
    assert.doesNotMatch(JSON.stringify(context), /private-|rows_|detail_|local_only|原姓名|targetRef/)
    return { kind: "finish", blocks: [{ kind: "explanation", text: nameFailure }] }
}

test("saved focus preserves the specific nested table without exposing private IDs, records or stale targets", async t => {
    const { initial, edit, source, id } = await setup(t)
    const current = draft(await edit(initial, "侧边栏显示注册用户", detail({fields: defaults})))
    const { child } = childOf(current, chart.id)
    child.columns = [{ field: "name", label: "姓名", hint: "private-hint", group: "private-label" }]
    const recent = recordEdit(initial, { document: current, id, revision: 2 })
    const editor = { workspaceId: id, revision: 2, recent }
    const projected = [[{ id: chart.id, change: "updated", part: "subview" }]]
    assert.deepEqual(visibleEdits(editor, current), projected)
    const repeated = await edit(initial, "已有入口", detail({fields: defaults}))
    const same = await edit(draft(repeated), "点图表查看用户", detail({fields:defaults}))
    assert.ok(same.kind === "text" && same.subviewOwnerId === chart.id,JSON.stringify(same))
    assert.ok(same.text.includes(chart.title))
    const again = refocusSubview({ document: current, id, revision: 2 }, same.subviewOwnerId)
    assert.deepEqual(visibleEdits({ ...editor, recent: again }, current), projected)
    assert.equal(visibleEdits(editor, initial), undefined)
    for (const item of [{ id: child.id }, { id: count.id, subviewId: child.id }, { id: chart.id, subviewId: "different" }]) {
        const forged = { ...recent, turns: [[{ ...item, change: "updated" as const }]] }
        assert.equal(visibleEdits({ ...editor, recent: forged }, current), undefined)
    }
    const removed = recordEdit(current, { document: initial, id, revision: 3 }, recent)
    assert.deepEqual(removed.turns, [[], []])
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(context) {
            const plan = context as { focus: unknown; recentEdits: unknown; components: { id: string; subview?: { columns: unknown } }[] }
            assert.deepEqual(plan.focus, { ownerId: chart.id, part: "subview" })
            assert.deepEqual(plan.recentEdits, projected)
            assert.deepEqual(plan.components.find(c => c.id === chart.id)?.subview?.columns, [{ field: "name", label: "姓名" }])
            assert.doesNotMatch(JSON.stringify(plan), /private-row|rows_|detail_/)
            return toolCall("propose_workspace", { operations: [detail({mode: "dialog"})] })
        },
    }))
    const input = assistantInput({ current, datasourceIds: [id], instruction: "改成居中显示" })
    const result = await assistant.turn(assistantTurnSchema.parse({
        ...input, editor: { ...input.editor, ...editor, kind: "saved" },
    }), turnOptions)
    assert.equal(childOf(draft(result[0]!), chart.id).view.mode, "dialog")
    let checks = 0
    const mistaken = new WorkspaceAssistant(source, () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") return explainNames(context, options)
            checks++
            return toolCall("propose_workspace", { operations: [{ type: "fields.label", scope: "charts", language: "zh" }] })
        },
    }), { limits: { ...defaultAssistantLimits, repairs: 1 } })
    const [rejected] = await mistaken.turn(assistantTurnSchema.parse({
        ...input, instruction: "里面的列表数据字段要用中文显示", editor: { ...input.editor, ...editor, kind: "saved" },
    }), turnOptions)
    // One planning call followed by one label attempt and its configured repair.
    assert.equal(checks, 3)
    assert.partialDeepStrictEqual(rejected, { kind: "text", modelText: true, text: nameFailure })
})

test("opening a new detail view without fields cannot silently expose every authorized field", async t => {
    const { initial, edit } = await setup(t)
    const result = await edit(initial, "点击折线图查看当天明细", point)
    assert.equal(result.kind, "question")
})

test("a point opens a private day query, follow-ups reuse its IDs, and removal restores the original document", async t => {
    const { initial, edit, read } = await setup(t)
    const one = draft(await edit(initial, "点击折线图看当天注册用户，只展示姓名", detail({fields: ["name"]})))
    const first = childOf(one, chart.id)
    assert.equal(first.view.mode, "drawer")
    assert.equal(first.view.event, "point")
    assert.deepEqual(first.query.fields, ["name"])
    const two = draft(await edit(one, "全部都要显示，标题改成当天注册", detail({fields: "all", title: "当天注册"})))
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
    const end = draft(await edit(two, "删除折线图的查看明细入口", detail(null)))
    assert.deepEqual(end, initial)
})

test("a modal owned by a count and a chart drawer keep independent queries even on the same table", async t => {
    const { initial, edit } = await setup(t)
    const one = draft(await edit(initial, "点折线图打开侧栏显示全部字段", detail({fields: "all"})))
    assert.deepEqual(childOf(one, chart.id).query.fields, all)
    const two = draft(await edit(one, "用户总数点开弹窗显示编号", detail({mode: "dialog", fields: ["id"]}, count.id)))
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
    const withCard = draft(await edit(initial, "给总数卡片加明细", detail({fields: ["id"]}, count.id)))
    const current = draft(await edit(withCard, "点击折线图查看当天所有用户", detail({fields: "all"})))
    const assistant = new WorkspaceAssistant(source, () => ({
        async request() {
            const operations = [{ type: "component.remove", componentId: chart.id }]
            return toolCall("propose_workspace", { operations })
        },
    }))
    const input = assistantInput({ current, instruction: "删除每日注册人数折线图", datasourceIds: [id] })
    const [result] = await assistant.turn(input, turnOptions)
    assert.ok(result?.kind === "draft")
    assert.deepEqual(result.document, {
        ...withCard, components: withCard.components.filter(c => c.id !== chart.id),
        queries: withCard.queries.filter(q => q.id !== chart.queryId),
    })
    const after = workspaceDocumentSchema.parse(result.document)
    assert.deepEqual(await read(after, list.id), await read(initial, list.id))
})

test("repeating an existing or already removed entry produces a valid text response without a new revision", async t => {
    const { initial, edit } = await setup(t)
    const one = draft(await edit(initial, "点折线图查看注册明细", detail({fields: defaults})))
    const repeated = await edit(one, "还是看原来这些字段", detail({fields:defaults}))
    const absent = await edit(initial, "删除查看注册明细的入口", detail(null))
    for (const result of [repeated, absent]) {
        assert.ok(result.kind === "text")
        assert.deepEqual(result.refs, [])
    }
})

test("forbidden fields, unrelated targets and mixed edits never degrade to another operation", async t => {
    const { initial, edit } = await setup(t)
    for (const actions of [
        ...["private_note", "salary", "local_only", "unknown"].map(field => [detail({fields: ["name", field]})]),
        [detail({}, "absent")], [detail({}, list.id)],
        [point, { type: "component.update", componentId: list.id, changes:{title:"错误修改"} }],
    ]) {
        const result = await edit(initial, "点击折线图查看明细", ...actions)
        assert.equal(result.kind, "question", JSON.stringify(actions))
    }
})

test("a generic replacement cannot silently turn a public table into a private detail", async t => {
    const { source, initial, id } = await setup(t)
    const current = { ...initial, components: initial.components.filter(c => c.type !== "count") }
    const task = { current, datasourceIds: [id], instruction: "点折线图查看明细" }
    assertClarification(await scriptedTurn(source, task, "replace", visible => {
        const doc = visible as Document
        const subview = { ownerId: chart.id, title: "非法替换", mode: "drawer", event: "point" }
        return { ...doc, queries: doc.queries.map(({ id }) => ({ id })),
            components: doc.components.map(c => c.id === list.id ? { ...c, subview } : c) }
    }))
})

test("an independent replacement preserves undisclosed views, including their original query positions", async t => {
    const { initial, source, edit, id } = await setup(t)
    const current = draft(await edit(initial, "明细只看编号", detail({fields: ["id"]})))
    const { child, query } = childOf(current, chart.id)
    current.components.unshift(current.components.pop()!)
    current.queries.unshift(current.queries.pop()!)
    const task = { current, datasourceIds: [id], instruction: "主列表每页 25 条" }
    const assistant = new WorkspaceAssistant(source, () => ({
        async request(raw) {
            const { results } = raw as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("describe_dataset", { sourceId: id, tableName: "records" })
            const last = results.at(-1)!
            if (last.tool === "propose_workspace") return finishDraft(last.ref)
            const visible = results[0]!.data as Document
            assert.ok(!JSON.stringify(visible).includes(child.id))
            const queries = visible.queries.map(q => q.id !== list.queryId ? { id: q.id } : {
                id: q.id, datasourceId: id, sql: "SELECT id, name FROM records ORDER BY id DESC", limit: 25,
            })
            return toolCall("propose_workspace", { replace: proposalDocument({ ...visible, queries }) })
        },
    }))
    const result = assertDraft(await assistant.turn(assistantInput(task), turnOptions))
    const expected = structuredClone(current)
    expected.queries.find(q => q.id === list.queryId)!.limit = 25
    assert.deepEqual(result, expected)
    for (const collision of ["component", "query"]) {
        assertClarification(await scriptedTurn(source, task, "replace", raw => {
            const visible = raw as Document
            const root = visible.components.find(c => c.id === list.id)!
            if (collision === "component") root.id = child.id
            else {
                visible.queries.find(q => q.id === list.queryId)!.id = query.id
                for (const c of visible.components) if (c.type !== "placeholder" && c.queryId === list.queryId) c.queryId = query.id
            }
            return { ...visible, queries: visible.queries.map(({ id }) => ({ id })) }
        }))
    }
})

test("a public check or proposal only resolves public bindings when suggesting control fields", async t => {
    const { initial, source, edit, id } = await setup(t)
    const current = draft(await edit(initial, "点折线图打开侧栏显示全部字段", detail({fields: "all"})))
    const { query, child } = childOf(current, chart.id)
    assert.ok(query.fields.includes("optional_note"))
    const editor = prepareEditor(assistantInput({ current, datasourceIds: [id], instruction: "核对筛选" }).editor)
    const scope = await prepareSources(source, new Set([id]), new AbortController().signal)
    const candidates = new Candidates(editor, scope, {})
    const controls = [{ field: "unavailable", operator: "eq" }]
    const update = (componentId: string) => ({ mode: "operations" as const, candidate: {
        operations: [{ type: "component.update", componentId, changes: { controls } }],
    } })
    for (const inspect of [candidates.checkConsistency.bind(candidates), candidates.propose.bind(candidates)]) {
        const hidden = inspect(update(child.id))
        assert.ok(hidden.length)
        assert.doesNotMatch(JSON.stringify(hidden), /optional_note/)
        const replacement = inspect({ mode: "replace", candidate: { version: 3, title: "表格",
            queries: [{ id: query.id }], components: [{ ...list, queryId: query.id, controls }] } })
        assert.equal(replacement[0]?.diagnostic?.code, "unknown_query")
        assert.doesNotMatch(JSON.stringify(replacement), /optional_note/)
        const visible = inspect(update(list.id))
        assert.ok(visible[0]?.diagnostic?.constraint?.availableFields?.some(item => item.field === "name"))
        assert.doesNotMatch(JSON.stringify(visible), /optional_note/)
    }
})

test("a private filter is not metadata evidence for new public bindings or a direct card target", async t => {
    const { initial, source, edit, id } = await setup(t)
    const current = draft(await edit(initial, "明细仅展示编号", detail({fields: ["id"]})))
    const { query, child } = childOf(current, chart.id)
    query.sql = "SELECT id FROM records WHERE optional_note = :privateValue"
    query.parameters = { privateValue: "secret" }
    const instruction = "新增一份备注列表"
    const editor = prepareEditor(assistantInput({ current, datasourceIds: [id], instruction }).editor)
    assert.doesNotMatch(JSON.stringify(describeForModel(current)), /optional_note|secret/)
    const scope = await prepareSources(source, new Set([id]), new AbortController().signal)
    const candidates = new Candidates(editor, scope, {})
    const operations = [
        { type: "query.add", query: {
            id: "notes",
            datasourceId: id,
            sql: "SELECT optional_note FROM records",
        } },
        { type: "component.add", component: { ...list, id: "extra", title: "备注", queryId: "notes" } },
    ]
    const propose = () => candidates.propose({ mode: "operations", candidate: { operations } })
    assert.equal(propose()[0]?.code, "invalid_binding")
    assert.ok(!candidates.accepted)
    candidates.evidence.recordPage(id, "records", ["optional_note"], [])
    assert.deepEqual(propose(), [])
    await candidates.prepare(new AbortController().signal)
    assert.ok(candidates.accepted)
    const card = workspaceDocumentSchema.parse({ ...current, components: current.components.map(c =>
        c.id === child.id ? { ...count, id: child.id, queryId: query.id, subview: child.subview } : c) })
    const renamed = await scriptedDraft(source, {
        current: card, instruction: "修改这张卡片标题", datasourceIds: [id], targetComponentId: child.id,
    }, "count", () => ({ title: "明细数量" }))
    assert.deepEqual(renamed, { ...card, components: card.components.map(c => c.id === child.id ? { ...c, title: "明细数量" } : c) })
})

test("generic edits cannot rewrite a private component or its query", async t => {
    const { initial, edit } = await setup(t)
    const current = draft(await edit(initial, "点击折线图查看当天所有用户", detail({fields: "all"})))
    const { query, child } = childOf(current, chart.id)
    assert.ok(respectsOwnership(current, { ...current, title: "仅修改工作台标题" }))
    const modified = structuredClone(current)
    modified.queries.find(q => q.id === query.id)!.limit = 1
    assert.equal(respectsOwnership(current, modified), false)
    const changed = structuredClone(current)
    changed.components.find(c => c.id === child.id)!.title = "替换私有明细"
    assert.equal(respectsOwnership(current, changed), false)
    assert.equal(respectsOwnership(current, initial), false)
    const removed = workspaceDocumentSchema.parse({
        ...initial, components: initial.components.filter(c => c.id !== chart.id),
        queries: initial.queries.filter(q => q.id !== chart.queryId),
    })
    assert.ok(respectsOwnership(current, removed))
    const reused = workspaceDocumentSchema.parse({
        ...removed, components: [...removed.components, { ...list, id: "unexpected", queryId: query.id }],
        queries: [...removed.queries, query],
    })
    assert.equal(respectsOwnership(current, reused), false)
})

test("nested column patches survive field changes without modifying the source chart, a sibling, or any other query", async t => {
    const { initial, edit, read } = await setup(t)
    const start = draft(await edit(initial, "点卡片查看", detail({fields: defaults}, count.id)))
    const original = draft(await edit(start, "点折线图", detail({fields: defaults})))
    childOf(original, chart.id).child.title = "独立的内表标题"
    const columns = [{ field: "name", label: "姓名", order: 0 }, { field: "registered", label: "注册时间" }]
    const formatted = draft(await edit(original, "里面的姓名放第一列，注册时间列改标题", detail({columns})))
    const resized = draft(await edit(formatted, "姓名列宽180", detail({columns: [{ field: "name", width: 180 }]})))
    const { child, query } = childOf(resized, chart.id)
    assert.equal(child.title, "独立的内表标题")
    assert.deepEqual(child.columns, [{ ...columns[0], width: 180 }, columns[1]])
    assert.deepEqual(resized.queries, original.queries)
    const narrow = draft(await edit(resized, "只显示姓名", detail({fields: ["name"]})))
    assert.deepEqual(childOf(narrow, chart.id).child.columns, [child.columns![0]])
    const hidden = draft(await edit(original, "隐藏编号", detail({columns: [{ field: "id", hidden: true }]})))
    const show = draft(await edit(hidden, "只展示编号", detail({fields: ["id"], columns: [{ field: "id", hidden: false }]})))
    assert.equal(childOf(show, chart.id).child.columns?.[0]?.hidden, false)
    for (const document of [formatted, resized, narrow]) {
        assert.deepEqual(document.components.filter(c => c.id !== child.id), start.components)
        assert.deepEqual(document.queries.filter(q => q.id !== query.id), start.queries)
    }
    assert.deepEqual(await read(narrow, list.id), await read(initial, list.id))
    for (const changes of [
        { columns: [{ field: "local_only", label: "不可见" }] },
        { columns: [{ field: "optional_note", label: "未输出" }] },
        { columns: defaults.map(field => ({ field, hidden: true })) },
        { columns, remove: true },
    ]) assert.equal((await edit(resized, "修改明细", detail({...changes}))).kind, "question")
})

test("custom headers require a scoped instruction and complete the authorized slots for tables and owned details", async t => {
    const { initial, edit, source, id } = await setup(t)
    const current = draft(await edit(initial, "查看当天用户", detail({fields: defaults})))
    const { child } = childOf(current, chart.id)
    child.columns = [{ field: "name", label: "private-caption", width: 151 }]
    const requirement = "表头使用法语，保留指定的缩写"
    for (const nested of [false, true]) {
        const action = { type: "columns.label", componentId: nested ? chart.id : list.id, ...(nested && { part: "subview" }), language: "custom",
            columns: [{ field:"id", label:"ID" }] }
        assert.equal(concreteEdits.safeParse({actions:[{kind:"tableColumns",targetId:action.componentId,language:"custom",columns:action.columns}]}).success, false)
        let requests = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(input, options) {
                const prompt = input as { purpose?: string; surface?: string; groups: { fields: { field: string; ref: string }[] }[] }
                if (prompt.surface === "edit") return toolCall("propose_workspace", { operations: [{ ...action, requirement }] })
                assert.deepEqual(Object.keys(options.tools), ["name_fields"])
                assert.partialDeepStrictEqual(prompt, {
                    purpose: nested ? "subview_labels" : "table_labels", language: "custom", instruction: requirement,
                })
                assert.doesNotMatch(JSON.stringify(prompt), /private-|rows_|detail_|local_only|SELECT|datasourceId|queryId/)
                const fields = prompt.groups[0]!.fields
                assert.deepEqual(fields.map(f => f.field), nested ? ["name", "status", "registered"] : ["name"])
                const labels = fields.map(({ ref }, i) => ({ ref, label: ["Nom", "Statut", "Inscription"][i] }))
                requests++
                if (nested && requests === 1) return toolCall("name_fields", { labels: labels.slice(1) })
                if (nested) assert.match(JSON.stringify(prompt), /missing_ref/)
                return toolCall("name_fields", { labels })
            },
        }))
        const result = assertDraft(await assistant.turn(assistantInput({ current, instruction: requirement, datasourceIds: [id] }), turnOptions))
        assert.equal(requests, nested ? 2 : 1)
        const target = result.components.find(c => c.id === (nested ? child.id : list.id))
        assert.ok(target?.type === "table")
        assert.deepEqual(Object.fromEntries(target.columns!.map(c => [c.field, c.label])), nested
            ? { id: "ID", name: "Nom", status: "Statut", registered: "Inscription" } : { id: "ID", name: "Nom" })
        if (nested) assert.equal(target.columns!.find(c => c.field === "name")?.width, 151)
        assert.deepEqual(result.queries, current.queries)
        assert.deepEqual(result.components.filter(c => c.id !== target.id), current.components.filter(c => c.id !== target.id))
    }
    assert.equal(await planTableColumns(current, {
        kind: "tableColumns", targetId: list.id, language: "custom", requirement: "引用 private-filter 命名",
    }, async () => assert.fail("private filter must not reach name_fields")), undefined)
})

test("Chinese headers use only private output keys, reject incomplete batches and preserve other settings", async t => {
    const { initial, edit, source, id } = await setup(t)
    const current = draft(await edit(initial, "查看当天用户", detail({fields: defaults})))
    const { child } = childOf(current, chart.id)
    child.columns = [{ field: "name", label: "原姓名", width: 151 }]
    const before = structuredClone(current)
    for (const valid of [false, true]) {
        let requests = 0
        const assistant = new WorkspaceAssistant(source, () => ({
            async request(context, options) {
                if (options.finishMode === "explanation") {
                    assert.equal(valid, false)
                return explainNames(context, options)
                }
                const prompt = context as { purpose?: string; surface?: string; groups: { fields: { field: string; ref: string }[] }[] }
                const requirement = "沿用对话约定，name 叫姓名"
                if (prompt.surface === "edit") return toolCall("propose_workspace", { operations: [detail({language: "zh", requirement})] })
                requests++
                assert.equal(prompt.purpose, "subview_labels")
                assert.equal(Reflect.get(prompt, "instruction"), requirement)
                const fields = prompt.groups[0]!.fields
                assert.deepEqual(fields.map(f => f.field), ["id", "name", "status", "registered"])
                assert.doesNotMatch(JSON.stringify(prompt), /private-|rows_|detail_|local_only|原姓名/)
                const labels = fields.map(({ ref }, i) => ({ ref, label: ["编号", "姓名", "状态", "注册时间"][i] }))
                return toolCall("name_fields", { labels: valid ? labels : labels.slice(1) })
            },
        }), { limits: { ...defaultAssistantLimits, repairs: 1 } })
        const input = assistantInput({ current, instruction: "里面的列表数据字段要用中文显示", datasourceIds: [id] })
        const [block] = await assistant.turn(input, turnOptions)
        assert.equal(requests, valid ? 1 : 2)
        assert.deepEqual(current, before)
        if (!valid) {
            assert.partialDeepStrictEqual(block, { kind: "text", modelText: true, text: nameFailure })
            continue
        }
        const result = draft(block!)
        const translated = childOf(result, chart.id).child
        assert.deepEqual(translated.columns?.map(c => c.label), ["姓名", "编号", "状态", "注册时间"])
        assert.equal(translated.columns?.[0]?.width, 151)
        translated.columns = child.columns
        assert.deepEqual(result, current)
    }
})
