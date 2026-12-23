// Run after pnpm build:app. The CLI never contacts a model provider. Optional
// --pg-bin and --mysql-bin start private temporary servers, never existing ones.
// --variant=all exercises the original four windows and the four year phrasings.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { parseArgs } from "node:util"
import Database from "better-sqlite3"
import { WorkspaceAssistant } from "../dist-server/server/ai/service.js"
import { createApplication } from "../dist-server/server/application.js"
import { createStorage } from "../dist-server/server/storage.js"
import { localDay, rangeKey, shiftDay } from "../dist-server/shared/calendar-days.js"
import { assistantResponseSchema, assistantTurnSchema } from "../dist-server/shared/schemas/assistant-turn.js"
import { datasourceInputSchema } from "../dist-server/shared/schemas/datasource.js"
import { workspaceRuntimeParamsSchema } from "../dist-server/shared/schemas/workspace.js"
import { startMysql, startPostgres, temporaryDirectory } from "./temporary-databases.mjs"

const orders = "commerce_orders"
const tickets = "helpdesk_tickets"
const lookalikes = ["commerce_order_events", "commerce_payments", "commerce_refunds", "ticket_history", "ticket_status",
    "customers", "products", "subscriptions", "regions", "agents"]
const list = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
const independent = "另外打开一个独立查询，统计 helpdesk_tickets 表中 priority 等于 1 的工单总数，不修改工作台。"
const days = [
    ["今天", { type: "calendar", unit: "day" }, 2],
    ["昨天", { type: "calendar", unit: "day", offset: -1 }, 1],
]
const originalPeriods = [...days,
    ["最近7天", { type: "rolling", unit: "day", count: 7 }, 4],
    ["最近30天", { type: "rolling", unit: "day", count: 30 }, 6],
]
const annualPeriods = [...days, ["最近1年", { type: "rolling", unit: "year", count: 1 }, 8]]
// Vary only the middle instruction. Expectations are independent of the
// assistant's interpretation, including how many cards the planner requests.
const scenarios = new Map([
    ["default", { statistics: "增加订单成功支付统计，我需要统计今天、昨天、最近7天、最近30天", periods: originalPeriods }],
    ["year-digit", { statistics: "统计支付订单数 需要今天、昨天、最近1年的", periods: annualPeriods }],
    ["year-zh", { statistics: "统计支付订单数 需要今天、昨天、最近一年的", periods: annualPeriods }],
    ["year-spoken", { statistics: "帮我加几个数呗，今儿、昨儿、往回这一整年各有多少单付成功了？", periods: annualPeriods }],
    ["year-en", { statistics: "Add counts of successfully paid orders for today, yesterday and the trailing year.", periods: annualPeriods }],
])

function sameWindow(actual, expected) {
    if (rangeKey(actual) === rangeKey(expected)) return true
    return expected.type === "rolling" && expected.unit === "year" && actual?.type === "rolling" &&
        (actual.unit === "month" && actual.count === 12 || actual.unit === "quarter" && actual.count === 4)
}

async function database(resources, root, engine, bin) {
    if (engine !== "sqlite") {
        assert.ok(bin, "The temporary engine requires a binary directory")
        const start = engine === "mysql" ? startMysql : startPostgres
        return start(resources, root, bin)
    }
    const path = join(root, "business.sqlite")
    const db = new Database(path)
    resources.defer(() => db.close())
    return { admin: { query: (sql, values = []) => db.prepare(sql).run(...values) }, config: { path } }
}

async function seed(sources, engine, { admin, config }, today) {
    const pg = engine === "postgresql"
    const mysql = engine === "mysql"
    const id = pg ? "UUID" : mysql ? "BIGINT UNSIGNED" : "TEXT"
    const stamp = pg ? "TIMESTAMP" : "DATETIME"
    const statusType = mysql ? "TINYINT" : "VARCHAR(16)"
    const paid = mysql ? 2 : "paid"
    const open = mysql ? 1 : "pending"
    const refunded = mysql ? 3 : "refunded"
    await admin.query(`CREATE TABLE commerce_orders (
        id ${id} PRIMARY KEY NOT NULL, order_no VARCHAR(30) NOT NULL, status ${statusType} NOT NULL,
        paid_at ${stamp}, created_at ${stamp} NOT NULL, internal_marker VARCHAR(32)
    )`)
    await admin.query("CREATE TABLE helpdesk_tickets (id INTEGER PRIMARY KEY, priority INTEGER NOT NULL)")
    await admin.query("INSERT INTO helpdesk_tickets VALUES (1,1),(2,2),(3,1),(4,3),(5,1)")
    await admin.query("CREATE TABLE ticket_history (id INTEGER PRIMARY KEY, ticket_id INTEGER, note VARCHAR(20))")
    await admin.query("INSERT INTO ticket_history VALUES (1,1,'a'),(2,1,NULL),(3,3,'b'),(4,5,NULL),(5,NULL,NULL),(6,99,NULL),(7,2,'c')")
    for (const name of lookalikes.filter(t => t !== "ticket_history")) await admin.query(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, status VARCHAR(16))`)
    // One trailing year ends just before tomorrow. Seed adjacent seconds on
    // each edge, independently of the production period resolver.
    const tomorrow = shiftDay(today, 1)
    const yearStart = String(Number(tomorrow.slice(0, 4)) - 1) +
        (tomorrow.endsWith("-02-29") ? "-02-28" : tomorrow.slice(4))
    const times = [
        [today, "00:00:00"], [today, "23:59:59"], [shiftDay(today, -1), "23:59:59"],
        [shiftDay(today, -6), "00:00:00"], [shiftDay(today, -7), "23:59:59"],
        [shiftDay(today, -29), "00:00:00"], [shiftDay(today, -30), "23:59:59"],
        [tomorrow, "00:00:00"], [today, "12:00:00", open],
        [yearStart, "00:00:00"], [shiftDay(yearStart, -1), "23:59:59"], [today, "14:00:00", refunded],
    ]
    for (const [index, [day, time, status = paid]] of times.entries()) {
        const key = pg ? randomUUID() : mysql ? String(9007199254740992n + BigInt(index)) : "row-" + index
        const no = [0, 2, 8].includes(index) ? "ORD-750-" + index : "ORD-101-" + index
        const values = [key, no, status, day + " " + time, shiftDay(day, -3) + " 12:00:00", "private-fixture-value"]
        const args = pg ? "$1,$2,$3,$4,$5,$6" : "?,?,?,?,?,?"
        await admin.query(`INSERT INTO commerce_orders VALUES (${args})`, values)
    }
    if (engine !== "sqlite") {
        for (const table of [orders, tickets, ...lookalikes]) {
            await admin.query(pg ? `GRANT SELECT ON ${table} TO reader` : `GRANT SELECT ON acceptance.${table} TO 'reader'@'127.0.0.1'`)
        }
    }
    const source = await sources.create(datasourceInputSchema.parse({ engine, name: "隔离业务库", config }))
    const schema = await sources.describe(source.id)
    assert.equal(schema.tables.length, 12)
    await sources.updateMetadata(source.id, {
        ...schema.preferences,
        relations: [{ id: randomUUID(), fromTable: "ticket_history", toTable: tickets,
            mappings: [{ from: "ticket_id", to: "id" }], description: "每项历史可关联一张工单" }],
        aiScope: { mode: "all", tables: [], excluded: [{ name: orders, columns: ["internal_marker"] }] },
        tables: [
            { name: tickets, description: "工单", columns: [{ name: "priority", description: "工单优先级" }] },
            { name: orders, description: "订单主表，每行一张订单", columns: [
                { name: "id", description: "内部主键" },
                { name: "order_no", description: "订单号，支持按部分号码搜索" },
                { name: "status", description: `订单状态，${paid} 表示支付成功，${open} 表示未支付，${refunded} 表示已退款` },
                { name: "paid_at", description: "支付时间，按此字段统计成功支付订单笔数" },
                { name: "created_at", description: "下单时间" },
            ] },
        ],
    })
    return { sourceId: source.id, paid, open, size: times.length, today, yearStart, times }
}

function scriptedModel({ sourceId, paid, open, statistics, periods }, direct) {
    const call = (tool, args) => ({ kind: "call", tool, args })
    const target = { sourceId, tableName: orders }
    return {
        async planEdit({ instruction }) {
            if (instruction === statistics) {
                return call("plan_workspace", {
                    actions: [{ kind: "add", outputs: periods.map(() => "count") }],
                })
            }
            assert.equal(instruction, independent)
            return call("plan_workspace", {
                actions: [{ kind: "other" }],
            })
        },
        async request({ instruction, results, task }) {
            const tableName = instruction === independent ? tickets : orders
            if (direct && instruction === statistics) {
                assert.ok(task.append && task.metadata.columns.some(c => c.name === "paid_at"))
                return call("query_dataset", { ...target, mode: "count",
                    periods: { field: "paid_at", ranges: periods.map(([, range]) => range) },
                    filters: [{ field: "status", operator: "eq", value: paid }] })
            }
            if (!results.length) return call("list_datasets", {})
            if (!results.some(r => r.tool === "describe_dataset")) return call("describe_dataset", { sourceId, tableName })
            if (instruction === list) {
                return call("query_dataset", { ...target, mode: "rows", fields: ["order_no", "status", "created_at"],
                    ...(direct && typeof paid === "number" && { columns: [{ field: "status", format: "dictionary",
                        dictionary: [{ value: open, label: "未支付" }, { value: paid, label: "已支付" }] }] }),
                    controls: [{ field: "order_no", intent: "search" }, { field: "status", intent: "filter" }] })
            }
            if (instruction === independent) {
                return call("query_dataset", { independent: true, sourceId, tableName, mode: "count",
                    filters: [{ field: "priority", operator: "eq", value: 1 }] })
            }
            if (!results.some(r => r.tool === "describe_workspace")) return call("describe_workspace", {})
            if (!results.some(r => r.tool === "list_workspace_capabilities")) {
                return call("list_workspace_capabilities", { category: "component" })
            }
            const query = { id: "stats", datasourceId: sourceId, table: orders, fields: ["id"],
                filters: [{ field: "status", operator: "eq", value: paid }] }
            const operations = [{ type: "query.add", query }, ...periods.map(([title, range], i) => ({
                type: "component.add", component: { id: "period" + i, type: "count", queryId: query.id, title, period: { field: "paid_at", range } },
            }))]
            return call("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations } })
        },
    }
}

// Compare the final submitted arguments against the checked document before
// testing results. A structurally valid different interpretation stays visible.
function checkSubmission(calls, draft, saved) {
    const submitted = calls.findLast(c => c.tool === "query_dataset" || c.tool === "propose_workspace")
    assert.ok(submitted, "Missing execution proposal")
    assert.ok(!calls.slice(calls.indexOf(submitted) + 1).some(c => c.tool === "repair_workspace"),
        "A partial correction needs its own independent reference before claiming plan fidelity")
    const { args, tool } = submitted
    const { queries, components } = draft.document
    const added = draft.mode === "edit" ? components.filter(c => !saved.document.components.some(old => old.id === c.id)) : components
    const checkQuery = (query, spec) => {
        assert.ok(query)
        if (spec.sourceId ?? spec.datasourceId) assert.equal(query.datasourceId, spec.sourceId ?? spec.datasourceId)
        if (spec.tableName ?? spec.table) assert.equal(query.table, spec.tableName ?? spec.table)
        if (spec.fields) assert.deepEqual(query.fields, spec.fields)
        if (spec.orderBy?.field) assert.deepEqual(query.orderBy, spec.orderBy)
        if (spec.limit) assert.equal(query.limit, spec.limit)
        if (spec.aggregates) assert.deepEqual(query.aggregates, spec.aggregates)
        assert.deepEqual(query.filters, spec.filters ?? [])
    }
    if (tool === "query_dataset") {
        const windows = args.periods?.ranges.map(range => ({ field: args.periods.field, range })) ?? [args.period]
        assert.equal(added.length, windows.length)
        for (const [index, c] of added.entries()) {
            const query = queries.find(q => q.id === c.queryId)
            checkQuery(query, args)
            assert.equal(c.period?.field, windows[index]?.field)
            assert.equal(rangeKey(c.period?.range), rangeKey(windows[index]?.range))
            if (args.mode === "count") assert.equal(c.type, "count")
            if (args.measure) {
                const measure = query.aggregates.find(a => a.as === c.field)
                assert.equal(measure.fn, args.measure.fn)
                assert.equal(measure.field, args.measure.field)
            }
            for (const control of args.controls ?? []) {
                const visible = [...(c.controls ?? []), ...(c.pageFilters ?? [])].find(v => v.field === control.field)
                assert.ok(visible)
                if (control.operator) assert.equal(visible.operator, control.operator)
            }
        }
    } else {
        const ops = args.candidate.operations
        const outputs = ops ? ops.filter(op => op.type === "component.add").map(op => op.component) : args.candidate.components
        const inputs = ops ? ops.filter(op => op.type === "query.add").map(op => op.query) : args.candidate.queries
        for (const spec of inputs) checkQuery(queries.find(q => q.id === spec.id) ?? (queries.length === 1 && queries[0]), spec)
        assert.equal(added.length, outputs.length)
        for (const [index, spec] of outputs.entries()) {
            const c = spec.id ? added.find(item => item.id === spec.id) : added[index]
            assert.equal(c.type, spec.type)
            if (spec.queryId) assert.equal(c.queryId, spec.queryId)
            if (spec.field) assert.equal(c.field, spec.field)
            assert.equal(c.period?.field, spec.period?.field)
            assert.equal(rangeKey(c.period?.range), rangeKey(spec.period?.range))
        }
    }
}

// Evaluate the known test rows independently of the query compiler. Never
// derive the expected interval from the wording or from a component title.
function expectedCount(fixture, binding, card) {
    assert.equal(binding.table, orders)
    assert.equal(binding.datasourceId, fixture.sourceId)
    assert.ok(!binding.groupBy?.length && !binding.sql)
    assert.ok(card.type === "count" || binding.aggregates?.some(m =>
        m.as === card.field && (m.fn === "countRows" || m.fn === "count" && ["id", "order_no", "status", "paid_at"].includes(m.field))))
    const { field, range } = card.period
    assert.ok(["created_at", "paid_at"].includes(field))
    let start, end
    const { today, yearStart } = fixture
    if (range.type === "fixed") {
        start = range.from
        end = range.to
    } else if (range.type === "calendar" && range.unit === "day" && !range.toDate) {
        start = end = shiftDay(today, range.offset ?? 0)
    } else if (range.type === "rolling" && range.unit === "day") {
        start = shiftDay(today, 1 - range.count)
        end = today
    } else if (sameWindow(range, annualPeriods[2][1])) {
        start = yearStart
        end = today
    } else {
        assert.fail("Unsupported test interval " + rangeKey(range))
    }
    return fixture.times.filter(([date, , status = fixture.paid]) => {
        const current = field === "paid_at" ? date : shiftDay(date, -3)
        return current >= start && current <= end && binding.filters.every(filter => {
            if (filter.field === "status" && filter.operator === "eq") return String(status) === String(filter.value)
            if (filter.field === "paid_at" && filter.operator === "ne" && filter.value === null) return true
            assert.fail("Unsupported test predicate " + filter.field + "/" + filter.operator)
        })
    }).length
}

function checkedModel(model, previous, calls) {
    let first = true
    const wrap = name => async (context, options) => {
        const input = JSON.stringify({ context, tools: options.tools })
        assert.ok(!/private-fixture-value|internal_marker|ORD-750-|ORD-101-/.test(input), "Restricted field or record in model context")
        if (previous && first) {
            const messages = context.dialogue ?? []
            assert.ok(messages.some(turn => turn.user === previous),
                "Previous instruction mismatch (turns: " + messages.length +
                ", masked: " + messages.some(turn => turn.user?.includes("…")) + ")")
        }
        first = false
        const reply = await model[name](context, options)
        if (reply.kind === "call") calls.push(structuredClone(reply))
        return reply
    }
    return { modelId: model.modelId, request: wrap("request"), ...(model.planEdit && { planEdit: wrap("planEdit") }) }
}

async function verifyConversation({ sources, workspaces }, fixture, { aiModel, selectModel, onEvent }, signal, direct = false) {
    const { sourceId, paid, open, size, statistics, periods } = fixture
    let previous, dialogueRef
    const calls = []
    const session = randomUUID()
    const conversationId = randomUUID()
    const assistant = new WorkspaceAssistant(sources,
        selection => checkedModel(selectModel ? selectModel(selection) : scriptedModel(fixture, direct), previous, calls), {
            assertSavedEditor(editor) {
                workspaces.assertRevision(editor.workspaceId, editor.revision)
                return workspaces.requireWorkspace(editor.workspaceId).document
            },
            assertVersions({ editor }) {
                if (editor) workspaces.assertRevision(editor.workspaceId, editor.revision)
            },
        })
    const selection = aiModel ?? { provider: "custom", serviceId: randomUUID(), serviceRevision: 1, modelId: "scripted" }
    async function turn(instruction, saved) {
        calls.length = 0
        const editor = saved && { kind: "saved", workspaceId: saved.id, revision: saved.revision, document: saved.document, localRevision: 0 }
        const requestId = randomUUID()
        const input = assistantTurnSchema.parse({ requestId, conversationId, dialogueRef, instruction,
            surface: editor ? "edit" : "create", editor, datasourceIds: [sourceId], aiModel: selection })
        const blocks = await assistant.turn(input, {
            session, signal, assertCurrent: () => signal.throwIfAborted(), record: onEvent,
            onDialogue(ref) { dialogueRef = ref },
        })
        assert.ok(dialogueRef)
        assistantResponseSchema.parse({ blocks, dialogueRef, requestId, traceId: randomUUID() })
        const draft = blocks.find(b => b.kind === "draft")
        assert.equal(draft?.mode, instruction === statistics ? "edit" : "create",
            blocks.find(b => b.kind === "question" || b.kind === "text" && b.blocked)?.text)
        checkSubmission(calls, draft, saved)
        // A business value can also occur verbatim in the user's sentence.
        // Verify the whole safe remainder survives in the next request.
        previous = instruction
        if (instruction === statistics) {
            const hidden = new Set([String(paid)])
            for (const component of draft.document.components) {
                for (const column of component.columns ?? []) {
                    for (const entry of column.dictionary ?? []) hidden.add(String(entry.value))
                }
            }
            previous = instruction.replace(/[A-Za-z0-9_]+/g, word => hidden.has(word) ? "…" : word)
        }
        return draft.document
    }
    async function read(saved, component, controls) {
        const params = workspaceRuntimeParamsSchema.parse({ controls })
        const options = { sessionScope: session, signal }
        const result = saved.id
            ? await workspaces.queryResult(saved.id, saved.revision, component.id, params, options)
            : await workspaces.previewResult({ document: saved.document, componentId: component.id, params }, options)
        return result.rows
    }
    async function verifyList(saved) {
        const tables = saved.document.components.filter(c => c.type === "table")
        assert.equal(tables.length, 1)
        const [table] = tables
        const binding = saved.document.queries.find(q => q.id === table.queryId)
        assert.equal(binding?.datasourceId, sourceId)
        assert.equal(binding?.table, orders)
        const controls = [...(table.controls ?? []), ...(table.pageFilters ?? [])]
        const number = controls.find(c => c.field === "order_no" && c.operator === "contains")
        const state = controls.find(c => c.field === "status" && c.operator === "eq")
        assert.ok(number && state, "Expected number search and status filter")
        assert.equal((await read(saved, table)).length, size)
        for (const [value, expected] of [[paid, ["ORD-750-0", "ORD-750-2"]], [open, ["ORD-750-8"]]]) {
            const rows = await read(saved, table, { [number.id]: "750", [state.id]: String(value) })
            assert.deepEqual(rows.map(row => row.order_no).sort(), expected)
        }
    }
    async function count(saved, component) {
        assert.ok(component?.type === "count" || component?.type === "metric")
        const rows = await read(saved, component)
        assert.equal(rows.length, 1)
        return Number(rows[0][component.type === "count" ? "count" : component.field])
    }
    const original = await turn(list)
    const created = await workspaces.create(original)
    assert.deepEqual(created.document, original)
    await verifyList(created)
    const changed = await turn(statistics, created)
    const updated = await workspaces.update(created.id, created.revision, changed)
    assert.deepEqual(updated.document, changed)
    await verifyList(updated)
    const cards = updated.document.components.filter(c => c.type !== "table")
    const totals = []
    assert.ok(cards.length)
    for (const card of cards) {
        const binding = updated.document.queries.find(q => q.id === card.queryId)
        const actual = await count(updated, card)
        assert.equal(actual, expectedCount(fixture, binding, card), rangeKey(card.period.range))
        totals.push(actual)
    }
    if (selectModel) {
        console.log("verified", cards.map(c => [c.period?.field, rangeKey(c.period?.range)]), totals)
    } else {
        assert.equal(cards.length, periods.length)
        for (const [index, [label, range, expected]] of periods.entries()) {
            assert.equal(cards[index].period.field, "paid_at", label)
            assert.ok(sameWindow(cards[index].period.range, range), label)
            assert.equal(totals[index], expected, label)
        }
    }
    const before = workspaces.requireWorkspace(updated.id).document
    const separate = { document: await turn(independent, updated) }
    assert.equal(separate.document.components.length, 1)
    const binding = separate.document.queries.find(q => q.id === separate.document.components[0].queryId)
    assert.equal(binding?.datasourceId, sourceId)
    assert.equal(binding?.table, tickets)
    const urgent = await count(separate, separate.document.components[0])
    assert.equal(urgent, 3)
    workspaces.assertRevision(updated.id, updated.revision)
    assert.deepEqual(workspaces.requireWorkspace(updated.id).document, before)
    return { totals, urgent }
}

// One request exercises a real, explicitly mapped two-table aggregate on
// every engine. A nullable column count and row count must stay distinct.
async function verifyJoinedCounts({ sources, workspaces }, sourceId, signal) {
    let submitted
    let repaired = false
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request({ results, validation }, { tools }) {
            if (validation) {
                assert.ok(tools.repair_workspace && !repaired, JSON.stringify(validation))
                assert.deepEqual(validation[0].path, ["queries", 0, "having", 0, "value"])
                assert.ok(!JSON.stringify(validation).includes("invalid-quantity"))
                repaired = true
                return { kind: "call", tool: "repair_workspace", args: { fix1: { value: 2 } } }
            }
            for (const tableName of ["ticket_history", tickets]) {
                if (!results.some(r => r.data?.name === tableName)) {
                    return { kind: "call", tool: "describe_dataset", args: { sourceId, tableName } }
                }
            }
            const relation = results.flatMap(r => r.data?.relations ?? []).find(r => r.toTable === tickets)
            assert.ok(relation, "Both ends of the authorized relationship must be visible")
            submitted = {
                id: "history", datasourceId: sourceId, table: "ticket_history",
                lookup: { relationId: relation.id, fields: [{ field: "priority", as: "tier" }] },
                fields: ["tier", "entries", "notes"], groupBy: ["tier"], filters: [],
                aggregates: [{ fn: "countRows", field: "*", as: "entries" }, { fn: "count", field: "note", as: "notes" }],
                having: [{ field: "entries", operator: "gte", value: 2 }],
                orderBy: { field: "entries", direction: "desc" }, limit: 20, offset: 0,
            }
            return { kind: "call", tool: "propose_workspace", args: { mode: "create", presentation: "live",
                candidate: { version: 2, title: "记录数与有备注的记录数", queries: [{ ...submitted,
                    having: [{ ...submitted.having[0], value: "invalid-quantity" }] }],
                    components: [{ id: "breakdown", queryId: "history", type: "table", title: "按工单优先级分组" }] } } }
        },
    }))
    const session = randomUUID()
    const blocks = await assistant.turn(assistantTurnSchema.parse({
        surface: "create", requestId: randomUUID(), conversationId: randomUUID(), datasourceIds: [sourceId],
        instruction: "统计每个优先级的历史条数和有备注的条数，保留未匹配记录，至少两条才显示",
        aiModel: { provider: "custom", serviceId: randomUUID(), serviceRevision: 1, modelId: "scripted" },
    }), { session, signal, assertCurrent: () => signal.throwIfAborted() })
    const draft = blocks.find(b => b.kind === "draft")
    assert.ok(draft, blocks[0]?.text)
    const saved = await workspaces.create(draft.document)
    assert.ok(repaired, "Expected a checked HAVING correction before executing the joined query")
    assert.deepEqual(saved.document.queries, [submitted])
    const result = await workspaces.queryResult(saved.id, saved.revision, "breakdown", workspaceRuntimeParamsSchema.parse({}),
        { sessionScope: session, signal })
    assert.deepEqual(result.rows.map(r => [r.tier === null ? null : Number(r.tier), Number(r.entries), Number(r.notes)]),
        [[1, 4, 2], [null, 2, 0]])
}

export async function verifyTaskResults({ engine = "sqlite", bin, variant = "default", aiModel, selectModel, onEvent } = {}) {
    assert.ok(["sqlite", "mysql", "postgresql"].includes(engine))
    assert.equal(!!aiModel, !!selectModel)
    const scenario = scenarios.get(variant)
    assert.ok(scenario, "Expected one variant from " + [...scenarios.keys()].join(", "))
    await using resources = new AsyncDisposableStack()
    const controller = new AbortController()
    const interrupt = () => controller.abort()
    for (const signal of ["SIGINT", "SIGTERM"]) {
        process.on(signal, interrupt)
        resources.defer(() => process.off(signal, interrupt))
    }
    const root = temporaryDirectory(resources)
    const server = await database(resources, root, engine, bin)
    const storage = createStorage(join(root, "app"))
    resources.defer(() => storage.close())
    const app = createApplication(storage)
    resources.defer(() => app.sources.close())
    const today = localDay(new Date())
    const fixture = { ...await seed(app.sources, engine, server, today), ...scenario }
    const result = await verifyConversation(app, fixture, { aiModel, selectModel, onEvent }, controller.signal)
    // Exercise both compilation paths locally. Provider runs always use only
    // the single three-turn conversation supplied by the caller.
    if (!selectModel) {
        const direct = await verifyConversation(app, fixture, {}, controller.signal, true)
        assert.deepEqual(direct, result)
        if (variant === "default") await verifyJoinedCounts(app, fixture.sourceId, controller.signal)
    }
    assert.equal(localDay(new Date()), today, "The test crossed local midnight. Repeat on one calendar day.")
    return result
}

if (import.meta.main) {
    const { values } = parseArgs({ options: {
        "pg-bin": { type: "string" }, "mysql-bin": { type: "string" }, variant: { type: "string", default: "default" },
    } })
    const variants = values.variant === "all" ? [...scenarios.keys()] : [values.variant]
    for (const [engine, bin] of [["sqlite"], ["postgresql", values["pg-bin"]], ["mysql", values["mysql-bin"]]]) {
        if (engine !== "sqlite" && !bin) continue
        for (const variant of variants) {
            const result = await verifyTaskResults({ engine, bin, variant })
            console.log(engine, variant, "scripted model, 12 tables, two 3-turn paths, search and filter retained, counts", result)
        }
    }
}
