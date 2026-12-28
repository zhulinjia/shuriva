// Run after pnpm build:app. The CLI never contacts a model provider. Optional
// --pg-bin and --mysql-bin start private temporary servers, never existing ones.
// --variant=all exercises all 18 four-turn conversations.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { parseArgs } from "node:util"
import Database from "better-sqlite3"
import { WorkspaceAssistant } from "../dist-server/server/ai/service.js"
import { createApplication } from "../dist-server/server/application.js"
import { createStorage } from "../dist-server/server/storage.js"
import { localDay, shiftDay } from "../dist-server/shared/calendar-days.js"
import { assistantResponseSchema, assistantTurnSchema } from "../dist-server/shared/schemas/assistant-turn.js"
import { traceEventSchema } from "../dist-server/shared/schemas/assistant-trace.js"
import { datasourceInputSchema } from "../dist-server/shared/schemas/datasource.js"
import { workspaceRuntimeParamsSchema } from "../dist-server/shared/schemas/workspace.js"
import { queryOperation } from "../dist-server/shared/schemas/workspace-query.js"
import { startMysql, startPostgres, temporaryDirectory } from "./temporary-databases.mjs"

const orders = "commerce_orders"
const tickets = "helpdesk_tickets"
const lookalikes = ["commerce_order_events", "commerce_payments", "commerce_refunds", "ticket_history", "ticket_status",
    "customers", "products", "subscriptions", "regions", "agents"]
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
        paid_at ${stamp}, created_at ${stamp} NOT NULL, internal_marker VARCHAR(32), ticket_id INTEGER
    )`)
    await admin.query("CREATE TABLE helpdesk_tickets (id INTEGER PRIMARY KEY, priority INTEGER NOT NULL)")
    await admin.query("INSERT INTO helpdesk_tickets VALUES (1,1),(2,2),(3,1),(4,3),(5,1)")
    await admin.query("CREATE TABLE ticket_history (id INTEGER PRIMARY KEY, ticket_id INTEGER, note VARCHAR(20))")
    await admin.query("INSERT INTO ticket_history VALUES (1,1,'a'),(2,1,NULL),(3,3,'b'),(4,5,NULL),(5,NULL,NULL),(6,99,NULL),(7,2,'c')")
    for (const name of lookalikes.filter(t => t !== "ticket_history")) await admin.query(`CREATE TABLE ${name} (id INTEGER PRIMARY KEY, status VARCHAR(16))`)
    await admin.query("INSERT INTO ticket_status VALUES (1,'new'),(2,'open'),(3,'done')")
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
        await admin.query(`INSERT INTO commerce_orders VALUES (${args}, 1)`, values)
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
        relations: [{ id: randomUUID(), fromTable: orders, toTable: tickets, mappings: [{ from: "ticket_id", to: "id" }], description: "关联工单" }, { id: randomUUID(), fromTable: tickets, toTable: "ticket_status", mappings: [{ from: "priority", to: "id" }], description: "优先级分组" }, { id: randomUUID(), fromTable: "ticket_history", toTable: tickets,
            mappings: [{ from: "ticket_id", to: "id" }], description: "每项历史可关联一张工单" }],
        access: { version: 3, tables: schema.tables.map(t => ({ name: t.name, columns: t.columns.filter(c => c.name !== "internal_marker").map(c => ({ name: c.name, allowAiValues: false, permissionOrigin: "auto" })) })) },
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
    return { engine, sourceId: source.id, paid, open, size: times.length, today, yearStart, times }
}

const call = (tool, args) => ({ kind: "call", tool, args })
const clean = value => JSON.parse(JSON.stringify(value))
const all = ["A", "B", "C", "D", "E", "F"]
const grouped = "SELECT t.priority, COUNT(*) AS entries, COUNT(h.note) AS notes FROM ticket_history h LEFT JOIN helpdesk_tickets t ON h.ticket_id = t.id GROUP BY t.priority"
const joinSql = "SELECT h.id AS history_id, t.priority AS priority, h.note AS note FROM ticket_history h LEFT JOIN helpdesk_tickets t ON h.ticket_id = t.id ORDER BY h.id"
const history = ["ticket_history", tickets]
const task = (instruction, tables, sql, extra = {}) => ({ instruction, tables, sql, ...extra })
const independent = task("单独查询 helpdesk_tickets 中 priority 等于 1 的行数，别动已有工作台。输出别名 total。", [tickets],
    "SELECT COUNT(*) AS total FROM helpdesk_tickets WHERE priority = :p", { independent: true, parameters: { p: 1 } })

function steps({ engine, secondary, today, paid, yearStart }, variant) {
    const number = { id: "search", label: "订单号", field: "order_no", operator: "contains", valueType: "text" }
    const status = { id: "state", label: "状态", field: "status", operator: "eq", valueType: engine === "mysql" ? "integer" : "text" }
    const order = "SELECT order_no, status, paid_at FROM commerce_orders ORDER BY order_no"
    const tomorrow = shiftDay(today, 1)
    const date = "SELECT DATE(paid_at) AS paid_day, COUNT(id) AS paid_count FROM commerce_orders " +
        "WHERE status = :paid GROUP BY DATE(paid_at) ORDER BY paid_day"
    const month = engine === "postgresql" ? "DATE_TRUNC('month', o.paid_at)" :
        engine === "mysql" ? "DATE_FORMAT(o.paid_at, '%Y-%m-01')" : "STRFTIME('%Y-%m-01', o.paid_at)"
    const triple = " FROM commerce_orders o JOIN helpdesk_tickets t ON o.ticket_id = t.id JOIN ticket_status s ON t.priority = s.id"
    const window = "SELECT " + month + " AS month_start, COUNT(*) AS total"
    const tail = triple + " GROUP BY " + month
    const top = "SELECT month_start, total, ROW_NUMBER() OVER (ORDER BY total DESC, month_start) AS pos FROM (" + window + tail + ") AS monthly ORDER BY pos LIMIT 2"
    const dated = "SELECT order_no FROM commerce_orders WHERE paid_at >= :start ORDER BY order_no"
    const ranges = [[today, tomorrow], [shiftDay(today, -1), today], [shiftDay(today, -6), tomorrow], [yearStart, tomorrow]]
    return {
        A: [
            task("创建订单管理工作台。commerce_orders 只列出 order_no、status、paid_at，按 order_no 升序。给订单号增加包含搜索控件。", [orders], order, { controls: [number], bad: "SELECT * FROM commerce_orders" }),
            task("给刚才的表格加一个 status 精确筛选控件，保留订单号搜索。", [orders], order, { change: { controls: [number, status] }, aspect: "controls" }),
            task("再加四张支付成功的订单笔数指标卡，保留原表。按 paid_at 统计今天、昨天、最近7天和最近一年。今天是 " + today +
                "。各自使用独立 COUNT(*) AS total 查询，status 等于 " + paid + "。时间按左闭右开，四组边界为 " + JSON.stringify(ranges) + "。", [orders],
                "SELECT COUNT(*) AS total FROM commerce_orders WHERE status = :paid AND paid_at >= :start AND paid_at < :end", { ranges, add: true }),
            independent,
        ],
        B: [
            task("从 ticket_history h 左连接 helpdesk_tickets t，以 h.ticket_id = t.id 保留所有历史行。只列 h.id、t.priority、h.note，按 h.id 升序，创建表格。", history, joinSql, { columns: [{ field: "history_id", label: "历史编号" }, { field: "note", label: "备注" }] }),
            task("同一张表换成按 t.priority 分组，保留左连接和未匹配组。依次输出 priority、COUNT(*) AS entries、COUNT(h.note) AS notes，按 entries 降序。", history, grouped + " ORDER BY entries DESC", { rebind: true }),
            task("保留上次分组，只看行数至少为2的组，用 HAVING COUNT(*) >= 2，按 entries 降序。", history, grouped + " HAVING COUNT(*) >= 2 ORDER BY entries DESC", { bad: grouped + " HAVING COUNT(missing) >= 2" }),
            task("Keep the same three columns and HAVING filter. Sort by entries ascending instead.", history, grouped + " HAVING COUNT(*) >= 2 ORDER BY entries ASC"),
        ],
        C: [
            task("按付款映射连接三张表，查看订单与优先级说明。", [orders, tickets, "ticket_status"], "SELECT o.order_no, t.id, s.status" + triple + " ORDER BY o.order_no, t.id"),
            task("按月统计笔数。", [orders, tickets, "ticket_status"], window + tail + " ORDER BY total DESC"),
            task("按数量排名，取前两个月。", [orders, tickets, "ticket_status"], top),
            task("一页一条，按第一页、第二页查看。", [orders, tickets, "ticket_status"], top, { limit: 1 }),
        ],
        D: [
            task("按 paid_at 每天统计 status 等于 " + paid + " 的订单笔数，按日期升序展示折线图。", [orders], date,
                { parameters: { paid }, timeAxis: { field: "paid_at", as: "paid_day", unit: "day" } }),
            task("只看最近七天，保持按日。", [orders], date, { aspect: "time", change: { time: { unit: "day", range: { type: "rolling", count: 7, unit: "day" } } } }),
            task("增加对应订单号明细。", [orders], "SELECT order_no, status, paid_at FROM commerce_orders", { add: true, detail: true }),
            task("趋势图改名为支付走势。", [orders], date, { rename: "支付走势" }),
        ],
        E: [
            task("在主库看工单。", [tickets], "SELECT id, priority FROM helpdesk_tickets ORDER BY id"),
            task("再加另一库的同名表。", [tickets], "SELECT id, priority FROM helpdesk_tickets ORDER BY id", { add: true, other: secondary }),
            { ...independent, revoked: true, instruction: "撤销第二库授权后，只在主库查优先级为 1 的工单行数，显示为 total。" },
            independent,
        ],
        F: [
            task("今天起支付的订单。", [orders], dated, { parameters: { start: today } }),
            task("改为昨天起。", [orders], dated, { parameters: { start: shiftDay(today, -1) }, bad: dated.replace(":start", ":missing") }),
            task("改为按状态汇总。", [orders], "SELECT status, COUNT(*) AS total FROM commerce_orders GROUP BY status ORDER BY total DESC", { bad: "SELECT missing FROM commerce_orders" }),
            task("尝试无效字段，原版本必须保留。", [orders], "SELECT missing FROM commerce_orders", { failure: true }),
        ],
    }[variant]
}

function scripted(step, sourceId, index) {
    const datasourceId = step.other ?? sourceId
    const add = step.add
    const id = add ? "more" : "q"
    const query = { id, datasourceId, sql: step.sql, ...(step.parameters && { parameters: step.parameters }),
        ...(step.limit && { limit: step.limit }), ...(step.timeAxis && { timeAxis: step.timeAxis }) }
    const component = { type: "table", id: add ? "moreTable" : "main", queryId: id, title: "结果", ...(step.controls && { controls: step.controls }), ...(step.columns && { columns: step.columns }),
        ...(step.timeAxis && { type: "chart", chartType: "line", xField: "paid_day", yField: "paid_count" }) }
    let attempted = false
    return {
        modelId: "fixture",
        async planEdit() {
            const action = step.detail ? { kind: "subview", targetId: "main", fields: ["order_no", "status", "paid_at"] } : step.independent ? { kind: "other" } : step.rename ? { kind: "rename", targetId: "main", title: step.rename } :
                add ? { kind: "add", outputs: step.ranges?.map(() => "metric") ?? ["table"] } : { kind: "update", targetId: "main", aspect: step.aspect ?? "query" }
            return call("plan_workspace", { actions: step.rebind ? [action, { ...action, aspect: "columns" }] : [action] })
        },
        async request(context) {
            const { results } = context
            if (context.editable && step.bad) {
                assert.ok(context.validation?.length)
                const path = context.editable.find(path => path.at(-1) === "sql")
                assert.ok(path)
                return call("repair_proposal", { revision: context.revision, edits: [{ path, op: "set", value: step.sql }] })
            }
            if (results.at(-1)?.tool === 'propose_workspace' && results.at(-1).ok) return { kind: 'finish', blocks: [{ kind: 'draft', ref: results.at(-1).ref }] }
            if (!results.length) return call("list_datasets", {})
            const next = step.tables.find(name => !results.some(r => r.tool === "describe_dataset" && r.data?.name === name))
            if (next) return call("describe_dataset", { sourceId: datasourceId, tableName: next })
            if (step.independent) return call("propose_sql", { sourceId: datasourceId, sql: step.sql, parameters: step.parameters, destination: "query" })
            if (!index) return call("propose_workspace", { mode: "create", presentation: "live",
                candidate: { version: 2, title: "核验", queries: [step.bad ? { ...query, sql: step.bad } : query], components: [component] } })
            if (!results.some(r => r.tool === "describe_workspace")) return call("describe_workspace", {})
            if (!results.some(r => r.tool === "list_workspace_capabilities")) return call("list_workspace_capabilities", { category: "component" })
            const operations = []
            if (step.rebind) operations.push({ type: "component.update", componentId: "main", changes: { columns: [{ field: "entries", label: "行数" }, { field: "notes", label: "备注数" }] } })
            if (step.change) operations.push({ type: "component.update", componentId: "main", changes: step.change })
            else if (step.rename) operations.push({ type: "component.rename", componentId: "main", title: step.rename })
            else if (step.ranges) {
                for (const [i, [start, end]] of step.ranges.entries()) {
                    const key = "card" + i
                    operations.push({ type: "query.add", query: { ...query, id: key, parameters: { start, end, paid: step.paid } } },
                        { type: "component.add", component: { type: "metric", field: "total", id: "c" + i, title: key, queryId: key } })
                }
            } else if (add) operations.push({ type: "query.add", query }, { type: "component.add", component })
            else {
                if (step.bad && attempted) {
                    assert.ok(context.validation?.length || results.some(r => !r.ok && (r.issues?.length || r.validation?.length)), "Missing repair feedback")
                }
                operations.push({ type: "query.replace", query: step.bad && !attempted ? { ...query, sql: step.bad } : query })
                attempted = true
            }
            return call("propose_workspace", { mode: "operations", presentation: "live", candidate: { operations } })
        },
    }
}

// Independently compute expected values from the seed. No product SQL or period
// compiler is involved, including when comparing the second page of a ranking.
function seededOrders({ times, paid }) {
    return times.map(([day, time, state = paid], i) => ({
        day, time, state: String(state), number: ([0, 2, 8].includes(i) ? "ORD-750-" : "ORD-101-") + i,
    })).sort((a, b) => a.number < b.number ? -1 : a.number > b.number ? 1 : 0)
}

function calendarCounts(rows, month) {
    const groups = new Map()
    for (const { day } of rows) {
        const key = month ? day.slice(0, 7) : day
        groups.set(key, (groups.get(key) ?? 0) + 1)
    }
    return [...groups].sort(([a], [b]) => a.localeCompare(b))
}

// Reconstruct the model's own last submission independently of the stored draft.
// Apply accepted edits independently at the model-specified positions.
function finalProposal(calls) {
    const index = calls.findLastIndex(c => c.tool === "propose_workspace" || c.tool === "propose_sql")
    if (index < 0) return
    const proposal = structuredClone(calls[index])
    for (const call of calls.slice(index + 1)) {
        if (call.tool !== "repair_proposal") continue
        for (const { path, op, value } of call.args.edits) {
            let target = proposal.args
            for (const key of path.slice(0, -1)) {
                assert.ok(Object.hasOwn(target, key), "Unknown repair path")
                target = target[key]
            }
            const key = path.at(-1)
            assert.ok(!["__proto__", "constructor", "prototype"].includes(key))
            if (op === "remove") delete target[key]
            else {
                assert.equal(op, "set")
                target[key] = structuredClone(value)
            }
        }
    }
    return proposal
}

function checkSubmission(calls, document, prior, fixture) {
    const proposal = finalProposal(calls)
    const candidate = proposal?.args.candidate
    const submitted = candidate?.queries ?? candidate?.operations?.filter(o => o.query).map(o => o.query) ??
        (proposal?.tool === "propose_sql" ? [{ ...proposal.args, datasourceId: proposal.args.sourceId ?? (fixture.secondary ? undefined : fixture.sourceId), id: document.queries[0].id }] : [])
    const definitions = new Map()
    if (!fixture.secondary) {
        for (const query of submitted) if (query.sql && !Object.hasOwn(query, "datasourceId")) query.datasourceId = fixture.sourceId
        if (submitted.length === 1 && !Object.hasOwn(submitted[0], "id") && candidate?.components?.every(c => !Object.hasOwn(c, "queryId"))) {
            submitted[0].id = "data"
        }
    }
    for (const query of document.queries) {
        const definition = submitted.findLast(q => q.id === query.id && q.sql) ?? prior?.queries.find(q => q.id === query.id)
        if (!definition) {
            const request = calls.find(c => c.tool === "plan_workspace")?.args.actions.find(a => a.kind === "subview")
            assert.ok(request, "SQL without an explicit proposal")
            assert.deepEqual(query.fields, request.fields)
            assert.equal(query.datasourceId, fixture.sourceId)
            assert.equal(query.table, orders)
            continue
        }
        assert.equal(query.datasourceId, definition.datasourceId)
        assert.equal(query.sql, definition.sql.trim())
        assert.deepEqual(query.parameters, definition.parameters)
        assert.deepEqual(query.inputs, definition.inputs)
        assert.deepEqual(query.timeAxis, definition.timeAxis)
        assert.equal(query.limit, definition.limit ?? 50)
        definitions.set(query.id, definition)
    }
    for (const q of submitted) assert.ok(document.queries.some(item => item.id === q.id))
    const declared = candidate?.components ?? candidate?.operations?.flatMap(op => op.type === "component.add" ? [op.component] : []) ?? []
    for (const component of declared) {
        if (!component.id) continue
        const applied = document.components.find(c => c.id === component.id)
        assert.ok(applied && applied.type === component.type, "Missing or changed component")
        if (component.queryId) assert.equal(applied.queryId, component.queryId)
        if (component.field) assert.equal(applied.field, component.field)
        if (component.period) assert.deepEqual(clean(applied.period), clean(component.period))
    }
    return definitions
}

async function verifyConversation({ sources, workspaces, database: statements }, fixture, variant, { aiModel, selectModel, onEvent, onRound }, signal) {
    const { sourceId, secondary, paid } = fixture
    const expected = seededOrders(fixture)
    const session = randomUUID()
    const conversationId = randomUUID()
    const selection = aiModel ?? { provider: "custom", serviceId: randomUUID(), serviceRevision: 1, modelId: "scripted" }
    let saved, dialogueRef, active, model, calls, report, pendingPatch
    const context = { sessionScope: session, signal }
    const assistant = new WorkspaceAssistant(sources, () => {
        const wrap = name => async (input, options) => {
            assert.doesNotMatch(JSON.stringify({ input, tools: options.tools }), /private-fixture-value|internal_marker|ORD-750-|ORD-101-/)
            if (!selectModel && process.env.DEBUG_MATRIX && input.validation) console.log("feedback", JSON.stringify(input.validation).slice(0, 400))
            // Validation feedback is server-generated. Omit model payloads, values and driver errors.
            if (Array.isArray(input.validation)) {
                for (const { code, path, stage, reason } of input.validation) {
                    // Only the public parser message from our synthetic SQL fixtures.
                    const cause = code === "sql_invalid" && stage === "analysis" ? reason : undefined
                    report.diagnostics.push({ kind: "validation", code, path, stage, cause })
                }
            }
            const reply = await model[name](input, options)
            // Malformed repair envelopes never reach the workspace validator.
            // Only reconstruct patches actually applied to the candidate.
            pendingPatch = reply.kind === "call" && reply.tool === "repair_proposal" ? clean(reply) : undefined
            if (reply.kind === "call" && !pendingPatch) calls.push(clean(reply))
            if (process.env.DEBUG_MATRIX) console.log(reply.tool ?? reply.kind, input.results?.at(-1)?.code ?? "")
            return reply
        }
        return { modelId: model.modelId, request: wrap("request"), ...(model.planEdit && { planEdit: wrap("planEdit") }) }
    }, {
        assertSavedEditor(editor) {
            workspaces.assertRevision(editor.workspaceId, editor.revision)
            return workspaces.requireWorkspace(editor.workspaceId).document
        },
        assertVersions({ editor }) { if (editor) workspaces.assertRevision(editor.workspaceId, editor.revision) },
    })
    async function run(instruction) {
        const editor = saved && { kind: "saved", workspaceId: saved.id, revision: saved.revision, document: saved.document, localRevision: 0 }
        const requestId = randomUUID()
        const input = assistantTurnSchema.parse({ requestId, conversationId, dialogueRef, instruction,
            surface: editor ? "edit" : "create", editor, datasourceIds: active, aiModel: selection })
        const blocks = await assistant.turn(input, { session, signal, assertCurrent: () => signal.throwIfAborted(),
            record(event) {
                if (event.kind === "tool" && pendingPatch && ["propose_workspace", "propose_sql", "query_dataset", "validate_query"].includes(event.tool)) {
                    calls.push(pendingPatch)
                    pendingPatch = undefined
                }
                if (event.kind === "model" && event.bytes > 0) report.requests.push(event)
                if (event.kind === "decision" || event.kind === "rejection" || event.kind === "tool" && event.code !== "ok")
                    report.diagnostics.push(traceEventSchema.parse(event))
                onEvent?.(event)
            },
            onDraftRejected(issues, rule) {
                for (const { code, path } of issues.slice(0, 6))
                    report.diagnostics.push(traceEventSchema.parse({ kind: "rejection", issues: issues.length, code, path, rule }))
            },
            onDialogue(ref) { dialogueRef = ref } })
        assistantResponseSchema.parse({ blocks, requestId, dialogueRef, traceId: randomUUID() })
        return blocks
    }
    async function direct({ sql, parameters, datasourceId, limit = 50 }, component) {
        const result = await statements.inspect({ sql, parameters, datasourceId }, { session, assertCurrent() {} })
        // The count component counts the filtered result, not the raw rows in a
        // page. Reapply only the static component semantics in these fixtures.
        const count = component?.type === "count"
        return sources.execute({ id: "submitted", operation: queryOperation, datasourceId, sql, parameters, table: result.table,
            fields: result.fields.map(f => f.name), filters: count ? component.filters ?? [] : [], limit, offset: 0 },
            count ? "count" : "rows", { period: component?.period })
    }
    async function read(view, component, input = {}) {
        const params = workspaceRuntimeParamsSchema.parse(component.subview?.event === "point" ? {
            link: { componentId: component.subview.ownerId, value: fixture.today, chart: { unit: "day" } },
        } : input)
        const result = view.id ? await workspaces.queryResult(view.id, view.revision, component.id, params, context) :
            await workspaces.previewResult({ document: view.document, componentId: component.id, params }, context)
        return result.rows
    }
    async function runRound(index, step) {
        calls = []
        active = secondary && index < 2 ? [sourceId, secondary] : [sourceId]
        model = selectModel ? selectModel(selection) : scripted({ ...step, paid }, sourceId, index)
        const original = saved && clean(saved)
        if (step.revoked) {
            const { preferences } = await sources.describe(secondary)
            await sources.updateMetadata(secondary, { ...preferences, access: { version: 3, tables: [] } })
            await assert.rejects(read(saved, saved.document.components[1]))
            assert.equal((await read(saved, saved.document.components[0])).length, 5)

        }
        const blocks = await run(step.instruction)
        const message = blocks.find(b => b.kind === "question" || b.kind === "text")?.text
        if (step.failure) {
            assert.ok(message && !blocks.some(b => b.kind === "draft"))
            assert.deepEqual(clean(workspaces.requireWorkspace(saved.id)), original)
            report.execution = "blocked"
            return "blocked"
        }
        if (step.independent) {
            const block = blocks.find(b => b.kind === "sql")
            assert.equal(block?.operation, "select", message)
            const { sql, parameters, sourceId: datasourceId } = block
            report.execution = "checking"
            const submission = finalProposal(calls).args
            assert.equal(submission.sql.trim(), sql)
            assert.deepEqual(submission.parameters, parameters)
            assert.equal(submission.sourceId ?? sourceId, datasourceId)
            const rows = await direct({ sql, parameters, datasourceId })
            assert.deepEqual(clean(workspaces.requireWorkspace(saved.id)), original)
            report.execution = "independent"
            report.rows = [rows.length]
            assert.equal(rows.length, 1)
            assert.equal(Number(rows[0].total), 3)
            return step.revoked ? "revoked+independent=3" : "independent=3"
        }
        const draft = blocks.find(b => b.kind === "draft")
        assert.ok(draft, message ?? "Missing workspace draft")
        report.execution = "checking"
        const definitions = checkSubmission(calls, draft.document, original?.document, fixture)
        const before = await Promise.all(draft.document.components.map(c => read(draft, c)))
        saved = saved ? await workspaces.update(saved.id, saved.revision, draft.document) : await workspaces.create(draft.document)
        saved = workspaces.requireWorkspace(saved.id)
        assert.deepEqual(clean(saved.document), clean(draft.document))
        const after = await Promise.all(saved.document.components.map(c => read(saved, c)))
        assert.deepEqual(after, before)
        const first = saved.document.components[0]
        if (!selectModel && process.env.DEBUG_MATRIX) console.log("round", index + 1, saved.document.queries.map(q => q.sql))
        report.rows = after.map(rows => rows.length)
        if (variant === "A" || variant === "B") {
            for (const [i, component] of saved.document.components.entries()) {
                const definition = definitions.get(component.queryId)
                assert.ok(definition?.sql, "Missing SQL submission")
                const rows = await direct(definition, component)
                assert.deepEqual(clean(rows), clean(after[i]), "Submitted SQL and saved result disagree")
            }
            report.componentTypes = saved.document.components.map(c => c.type)
            report.execution = "direct=preview=saved"
        } else report.execution = "preview=saved"
        if (variant === "A") {
            const table = saved.document.components.find(c => c.type === "table")
            assert.ok(table)
            const displayed = after[saved.document.components.indexOf(table)]
            assert.deepEqual(displayed.map(r => [r.order_no, String(r.status)]), expected.map(r => [r.number, r.state]))
            const controls = [...table.controls ?? [], ...table.pageFilters ?? []]
            const search = controls.find(c => c.field === "order_no" && c.operator === "contains")
            assert.ok(search)
            const state = controls.find(c => c.field === "status" && c.operator === "eq")
            if (index) assert.ok(state)
            const rows = await read(saved, table, { controls: { [search.id]: "750", ...(state && { [state.id]: String(paid) }) } })
            assert.deepEqual(rows.map(r => r.order_no).sort(), state ? ["ORD-750-0", "ORD-750-2"] : ["ORD-750-0", "ORD-750-2", "ORD-750-8"])
            if (index === 2) {
                const counts = saved.document.components.flatMap((c, i) => c.type === "metric" ? [Number(after[i][0]?.[c.field])] :
                    c.type === "count" ? [Number(after[i][0]?.count)] : [])
                assert.deepEqual(counts.sort((a, b) => a - b), [1, 2, 4, 8])
            }
        }
        if (variant === "B") {
            if (step.rebind && !selectModel) assert.deepEqual(first.columns.map(c => c.field), ["entries", "notes"])
            const columns = saved.document.queries.find(q => q.id === first.queryId).fields
            assert.equal(columns.length, 3)
            const values = after[0].map(row => columns.map((key, i) => row[key] === null || (!index && i === 2) ? row[key] : Number(row[key])))
            const counts = [[1, 4, 2], [null, 2, 0], [2, 1, 1]]
            assert.deepEqual(values, [ [[1,1,"a"],[2,1,null],[3,1,"b"],[4,1,null],[5,null,null],[6,null,null],[7,2,"c"]],
                counts, counts.slice(0, 2), counts.slice(0, 2).reverse() ][index])
        }
        if (variant === "C") {
            const monthly = calendarCounts(expected, true)
            const ranked = [...monthly].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([date, n], i) => [date, n, i + 1])
            const totals = rows => rows.map(r => [String(r.month_start).slice(0, 7), Number(r.total)])
            const positions = rows => totals(rows).map((pair, i) => [...pair, Number(rows[i].pos)])
            if (!index) assert.deepEqual(after[0].map(r => [r.order_no, Number(r.id), r.status]), expected.map(r => [r.number, 1, "new"]))
            if (index === 1) assert.deepEqual(totals(after[0]).sort(([a], [b]) => a.localeCompare(b)), monthly)
            if (index === 2) assert.deepEqual(positions(after[0]), ranked)
            if (index === 3) {
                assert.deepEqual(positions(after[0]), ranked.slice(0, 1))
                assert.deepEqual(positions(await read(saved, first, { offset: 1 })), ranked.slice(1))
                assert.deepEqual(await read(saved, first, { offset: 2 }), [])
            }
        }
        if (variant === "D") {
            const matches = expected.filter(r => r.state === String(paid) && (!index || (r.day >= shiftDay(fixture.today, -6) && r.day <= fixture.today)))
            assert.deepEqual(after[0].map(r => [String(r.paid_day).slice(0, 10), Number(r.paid_count)]), calendarCounts(matches, false))
            if (index === 1) {
                const automatic = await read(saved, first, { chart: { range: { type: "rolling", count: 7, unit: "day" } } })
                const days = new Map()
                for (const row of automatic) {
                    const day = String(row.paid_day).slice(0, 10)
                    days.set(day, (days.get(day) ?? 0) + Number(row.paid_count))
                }
                assert.deepEqual([...days], calendarCounts(matches, false))
            }
            if (index >= 2) {
                assert.deepEqual(after[1].map(r => r.order_no).sort(), ["ORD-101-1", "ORD-750-0"])
                assert.ok(after[1].every(r => String(r.status) === String(paid)))
            }
            if (step.rename) assert.equal(first.title, step.rename)
        }
        if (variant === "E") {
            assert.deepEqual(after[0].map(r => [Number(r.id), Number(r.priority)]), [[1,1],[2,2],[3,1],[4,3],[5,1]])
            if (index) assert.deepEqual(after[1].map(r => Number(r.id)), [42])
        }
        if (variant === "F") {
            if (index < 2) assert.deepEqual(after[0].map(r => r.order_no), expected.filter(r => r.day >= shiftDay(fixture.today, -index)).map(r => r.number))
            else {
                const states = [...new Set(expected.map(r => r.state))]
                assert.deepEqual(after[0].map(r => [String(r.status), Number(r.total)]).sort(),
                    states.map(key => [key, expected.filter(r => r.state === key).length]).sort())
            }
        }
        if (step.bad && !selectModel) assert.ok(calls.some(c => c.tool === "repair_proposal"))
        return report.rows
    }
    const evidence = []
    const tasks = steps(fixture, variant)
    assert.equal(tasks.length, 4)
    for (const [index, step] of tasks.entries()) {
        report = { turn: index + 1, requests: [], diagnostics: [], execution: "no_result", sample: "unchecked" }
        try {
            evidence.push(await runRound(index, step))
            report.sample = "passed"
        } catch (error) {
            // A verified proposal can differ from the sample's natural-language
            // expectation. Preserve that distinction and continue paid dialogues.
            if (report.execution === "checking") report.execution = "verification_failed"
            if (!selectModel || !["direct=preview=saved", "independent"].includes(report.execution) || error.code !== "ERR_ASSERTION") throw error
            report.sample = "mismatch"
            evidence.push("sample_mismatch")
        } finally {
            onRound?.(report)
        }
    }
    assert.equal(evidence.length, 4)
    return evidence
}

export async function verifyTaskResults({ engine = "sqlite", bin, variant = "A", aiModel, selectModel, onEvent, onRound } = {}) {
    assert.ok(["sqlite", "mysql", "postgresql"].includes(engine) && all.includes(variant))
    assert.equal(!!aiModel, !!selectModel)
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
    const fixture = await seed(app.sources, engine, server, today)
    if (variant === "E") {
        const path = join(root, "another.sqlite")
        const second = new Database(path)
        try { second.exec("CREATE TABLE helpdesk_tickets (id INTEGER PRIMARY KEY, priority INTEGER NOT NULL); INSERT INTO helpdesk_tickets VALUES (42,2)") }
        finally { second.close() }
        const { id } = await app.sources.create(datasourceInputSchema.parse({ engine: "sqlite", name: "另一库", config: { path } }))
        const { preferences } = await app.sources.describe(id)
        await app.sources.updateMetadata(id, { ...preferences, access: { version: 3, tables: [{ name: tickets, columns: ["id", "priority"].map(name => ({ name, allowAiValues: false, permissionOrigin: "auto" })) }] } })
        fixture.secondary = id
    }
    const result = await verifyConversation(app, fixture, variant, { aiModel, selectModel, onEvent, onRound }, controller.signal)
    assert.equal(localDay(new Date()), today)
    return result
}

if (import.meta.main) {
    const { values } = parseArgs({ options: {
        "pg-bin": { type: "string" }, "mysql-bin": { type: "string" }, variant: { type: "string", default: "A" },
    } })
    const variants = values.variant === "all" ? all : [values.variant]
    if (values.variant === "all") assert.ok(values["pg-bin"] && values["mysql-bin"], "All three database engines are required")
    for (const [engine, bin] of [["sqlite"], ["postgresql", values["pg-bin"]], ["mysql", values["mysql-bin"]]]) {
        if (engine !== "sqlite" && !bin) continue
        for (const variant of variants) {
            try {
                const result = await verifyTaskResults({ engine, bin, variant })
                console.log(engine, variant, "scripted model, 4 steps", JSON.stringify(result))
            } catch (error) {
                process.exitCode = 1
                console.error(engine, variant, error.code ?? "verification_error", error.stack?.match(/verify-task-results\.mjs:\d+/)?.[0])
            }
        }
    }
}
