import assert from "node:assert/strict"
import { grantFixture, readFixture } from "./live-fixtures.mjs"
import { randomUUID } from "node:crypto"
import { WorkspaceAssistant } from "../dist-server/server/ai/service.js"
import { assistantTurnSchema } from "../dist-server/shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema, workspaceRuntimeParamsSchema } from "../dist-server/shared/schemas/workspace.js"

// Both large integer literals round to the same JS number. Keep fixture values as
// decimal text all the way to the temporary server, including during insertion.
const firstId = "9007199254740992"
const secondId = "9007199254740993"
const firstAmount = "9007199254740993.0000000001"
const secondAmount = "9007199254740993.0000000002"
const day = "2026-06-01"

async function prepareOrders(admin, postgres, firstKey, secondKey) {
    await admin.query(postgres ? "SET TIME ZONE 'UTC'" : "SET SESSION time_zone = '+00:00'")
    const stages = "ENUM('open','paid','pending,review','merchant''s review')"
    if (postgres) await admin.query("CREATE TYPE order_stage AS " + stages)
    await admin.query(`CREATE TABLE order_filters (
        id INTEGER PRIMARY KEY, order_no VARCHAR(32), state_text VARCHAR(8), state_code ${postgres ? "SMALLINT" : "TINYINT"},
        external_id BIGINT, amount DECIMAL(30,10), typed_key ${postgres ? "UUID" : "BIGINT UNSIGNED"},
        stage ${postgres ? "order_stage" : stages},
        ordered_at ${postgres ? "TIMESTAMP(6)" : "DATETIME(6)"}, changed_at ${postgres ? "TIMESTAMP(6) WITH TIME ZONE" : "TIMESTAMP(6)"}
    )`)
    const first = ["0012", "02", 2, firstId, firstAmount, firstKey, "paid", day + " 00:00:00.000000"]
    const second = ["12", "2", 3, secondId, secondAmount, secondKey, "open", day + " 23:59:59.999999"]
    // Row 0 matches every filter on row 1 but is excluded by the saved predicate.
    const rows = [first, first, second,
        ["prev", "other", 4, "1", "1", null, "pending,review", "2026-05-31 23:59:59.999999"],
        ["next", "other", 4, "2", "2", null, "merchant's review", "2026-06-02 00:00:00.000000"]]
    for (const [index, row] of rows.entries()) {
        const values = [index, ...row, row.at(-1)]
        if (postgres) await admin.query("INSERT INTO order_filters VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)", values)
        else await admin.execute("INSERT INTO order_filters VALUES (?,?,?,?,?,?,?,?,?,?)", values)
    }
    await admin.query(postgres ? "GRANT SELECT ON order_filters TO reader"
        : "GRANT SELECT ON acceptance.order_filters TO 'reader'@'127.0.0.1'")
}

function control(id, field, valueType, operator = "eq") {
    return { id, label: id, field, valueType, operator }
}

// Script only the model choices. Schema discovery, control compilation, saves
// and reads use the same services and restricted connection as the application.
async function verifyAssistantControls(sources, workspaces, sourceId, postgres, stages, secondKey, signal) {
    const target = { sourceId, tableName: "order_filters" }
    const initial = [{ field: "order_no", intent: "search" }, { field: "stage", intent: "filter" }]
    const extended = [...initial, { field: "external_id", intent: "search" }, { field: "state_code", intent: "filter" },
        { field: "amount", intent: "filter" }, { field: "typed_key", intent: "search" }, { field: "ordered_at", operator: "range" }]
    const fields = ["id", ...extended.map(c => c.field)]
    const query = { id: "orders", datasourceId: sourceId, sql: "SELECT " + fields.join(", ") + " FROM order_filters ORDER BY id" }
    const create = { version: 3, title: "Orders", queries: [query],
        components: [{ id: "list", type: "table", queryId: query.id, title: "Orders", controls: initial }] }
    const update = { operations: [{ type: "component.update", componentId: "list", changes: { controls: extended } }] }
    const call = (tool, args) => ({ kind: "call", tool, args })
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, { beforeSend, tools }) {
            const body = JSON.stringify({ context, tools })
            beforeSend(Buffer.byteLength(body))
            for (const value of [...stages, "enumValues", firstId, secondId, secondKey, firstAmount]) {
                assert.ok(!body.includes(JSON.stringify(value)), "Model input included a private enumeration or row value")
            }
            const { results, surface } = context
            const last = results.at(-1)
            if (!last) return call("describe_dataset", target)
            if (last.tool === "propose_workspace") return { kind: "finish", blocks: [{ kind: "draft", ref: last.ref }] }
            const { columns } = results[0].data
            const field = name => columns.find(c => c.name === name)
            assert.deepEqual(field("stage").controlOperators, ["eq"])
            assert.equal(field("typed_key").valueType, postgres ? "text" : "integer")
            assert.equal(field("ordered_at").valueType, "date")
            if (surface === "edit" && last.tool === "describe_dataset") return call("describe_workspace", {})
            return call("propose_workspace", surface === "edit"
                ? { mode: "operations", candidate: update } : { mode: "create", candidate: create })
        },
    }), {
        assertSavedEditor(editor) {
            workspaces.assertRevision(editor.workspaceId, editor.revision)
            return workspaces.requireWorkspace(editor.workspaceId).document
        },
        assertVersions({ editor }) {
            if (editor) workspaces.assertRevision(editor.workspaceId, editor.revision)
        },
    })
    const session = randomUUID()
    const conversationId = randomUUID()
    const aiModel = { provider: "custom", serviceId: randomUUID(), modelId: "scripted-controls", serviceRevision: 1 }
    let dialogueRef
    async function turn(instruction, saved) {
        const editor = saved && { kind: "saved", workspaceId: saved.id, revision: saved.revision, document: saved.document, localRevision: 0 }
        const input = assistantTurnSchema.parse({ requestId: randomUUID(), conversationId, dialogueRef, instruction,
            surface: editor ? "edit" : "create", editor, datasourceIds: [sourceId], aiModel })
        const result = await assistant.turn(input, { session, signal, assertCurrent: () => signal.throwIfAborted(),
            onDialogue(ref) { dialogueRef = ref } })
        const draft = result.find(block => block.kind === "draft")
        assert.equal(draft?.mode, input.surface, "Scripted assistant should return a validated " + input.surface + " draft")
        return draft.document
    }
    const saved = await workspaces.create(await turn("创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"))
    const controls = saved.document.components[0].controls
    assert.deepEqual(controls.map(c => [c.field, c.operator, c.valueType]), [["order_no", "contains", "text"], ["stage", "eq", "text"]])
    async function search(workspace, values) {
        const filters = workspace.document.components[0].controls
        const controls = Object.fromEntries(Object.entries(values).map(([key, value]) => [filters.find(c => c.field === key).id, value]))
        const params = workspaceRuntimeParamsSchema.parse({ controls })
        const result = await workspaces.queryResult(workspace.id, workspace.revision, "list", params, { sessionScope: session, signal })
        return result.rows.map(row => row.id)
    }
    assert.deepEqual(await search(saved, { order_no: "0012", stage: "paid" }), [0, 1])
    const changed = await turn("保留原有条件，再加外部编号搜索、状态码、金额、业务编号和下单日期范围筛选。", saved)
    const updated = await workspaces.update(saved.id, saved.revision, changed)
    assert.deepEqual(updated.document.queries, saved.document.queries)
    const page = await workspaces.queryResult(updated.id, updated.revision, "list", {}, { sessionScope: session, signal, pageInfo: true })
    assert.deepEqual(page.filterOptions.find(o => o.field === "stage"), { field: "stage", equalityOnly: true, values: stages })
    assert.deepEqual(page.filterOptions.find(o => o.field === "typed_key"), postgres ? { field: "typed_key", equalityOnly: true } : undefined)
    const bound = updated.document.components[0].controls
    assert.deepEqual(bound.slice(0, 2), controls)
    assert.deepEqual(bound.slice(2).map(c => [c.field, c.operator, c.valueType]), [
        ["external_id", "eq", "integer"], ["state_code", "eq", "integer"], ["amount", "eq", "number"],
        ["typed_key", "eq", postgres ? "text" : "integer"], ["ordered_at", "range", "date"],
    ])
    assert.deepEqual(await search(updated, { order_no: "12", stage: "open", external_id: secondId, state_code: "3",
        amount: secondAmount, typed_key: secondKey, ordered_at: { from: day, to: day } }), [2])
    assert.deepEqual(await search(updated, { external_id: firstId, typed_key: secondKey }), [])
}

export async function verifyFieldControls(sources, workspaces, { id, engine }, admin, signal) {
    const postgres = engine === "postgresql"
    const firstKey = postgres ? "8bb50752-1eab-4b3c-8d91-642280fb1b80" : "18446744073709551614"
    const secondKey = postgres ? "8bb50752-1eab-4b3c-8d91-642280fb1b81" : "18446744073709551615"
    await prepareOrders(admin, postgres, firstKey, secondKey)
    await grantFixture(sources, id, ["records", "precise_events", "order_filters"])
    const { tables } = await sources.describe(id, signal)
    const columns = tables.find(t => t.name === "order_filters").columns
    const column = name => columns.find(c => c.name === name)
    assert.equal(column("order_no").maxLength, 32)
    assert.equal(column("amount").precision, 30)
    assert.equal(column("amount").scale, 10)
    assert.equal(column("stage").type, "enum")
    const stages = ["open", "paid", "pending,review", "merchant's review"]
    assert.deepEqual(column("stage").enumValues, stages)
    if (postgres) assert.equal(column("typed_key").type, "uuid")
    else assert.equal(column("typed_key").unsigned, true)
    const create = (controls, pageFilters, fields = ["id", "stage", "ordered_at"]) => workspaces.create(workspaceDocumentSchema.parse({
        version: 3, title: "Order filters",
        queries: [readFixture({ id: "orders", datasourceId: id, table: "order_filters", fields, identity: "id",
            inputs: [...new Set([...controls, ...pageFilters ?? []].map(c => c.field).filter(name => !fields.includes(name)))],
            sql: "SELECT " + fields.join(", ") + " FROM order_filters WHERE id > 0 ORDER BY id" })],
        components: [{ id: "table", type: "table", title: "Orders", queryId: "orders", controls, pageFilters }],
    }))
    const orders = await create([
        control("search", "order_no", "text", "contains"), control("status", "state_text", "text"),
        control("code", "state_code", "integer"), control("external", "external_id", "integer"),
        control("ids", "external_id", "integer", "range"), control("amount", "amount", "number"),
        control("prices", "amount", "number", "range"),
    ])
    const read = async (workspace, controls) => {
        const params = workspaceRuntimeParamsSchema.parse({ controls })
        const result = await workspaces.queryResult(workspace.id, workspace.revision, "table", params, { sessionScope: "live", signal })
        return result.rows.map(row => row.id)
    }
    const invalid = { reason: "workspace_invalid_params" }
    await assert.rejects(read(orders, { external: Number(secondId) }), invalid)
    await assert.rejects(read(orders, { amount: Number(firstAmount) }), invalid)
    await assert.rejects(read(orders, { external: "9223372036854775808" }), invalid)
    for (const [controls, expected] of [
        [{ search: "0012" }, [1]], [{ search: "12" }, [1, 2]], [{ status: "02" }, [1]], [{ status: "2" }, [2]],
        [{ search: "12", code: "02" }, [1]], [{ status: "02", code: "3" }, []],
        [{ external: firstId }, [1]], [{ external: secondId }, [2]], [{ ids: { from: secondId, to: secondId } }, [2]],
        [{ amount: firstAmount }, [1]], [{ amount: secondAmount }, [2]], [{ amount: "90071992547409930000000001e-10" }, [1]],
        [{ prices: { from: firstAmount, to: firstAmount } }, [1]],
    ]) assert.deepEqual(await read(orders, controls), expected, engine + " " + JSON.stringify(controls))

    const typed = await create([control("key", "typed_key", postgres ? "text" : "integer"), control("stage", "stage", "text")], [
        control("date", "ordered_at", "date"), control("dates", "ordered_at", "date", "range"),
        control("updated", "changed_at", "date"), control("updates", "changed_at", "date", "range"),
    ], ["id", "ordered_at"])
    const options = { sessionScope: "live", signal, pageInfo: true }
    const ordinary = await workspaces.queryResult(orders.id, orders.revision, "table", {}, options)
    const filtered = await workspaces.queryResult(typed.id, typed.revision, "table", { controls: { stage: "paid" } }, options)
    assert.deepEqual(ordinary.filterOptions, [{ field: "stage", equalityOnly: true }, { field: "ordered_at", date: true }])
    assert.deepEqual(filtered.filterOptions, [{ field: "ordered_at", date: true }, { field: "stage", values: stages, equalityOnly: true }])
    assert.deepEqual(await read(typed, { key: firstKey }), [1])
    assert.deepEqual(await read(typed, { key: secondKey }), [2])
    await assert.rejects(read(typed, { key: postgres ? "invalid-uuid" : "-1" }), invalid)
    if (!postgres) await assert.rejects(read(typed, { key: "18446744073709551616" }), invalid)
    assert.deepEqual(await read(typed, { stage: "paid" }), [1])
    assert.deepEqual(await read(typed, { stage: "merchant's review" }), [4])
    await assert.rejects(read(typed, { stage: "not-enumerated" }), invalid)
    for (const field of ["typed_key", "stage"]) {
        await assert.rejects(create([control("key", field, "text", "contains")]), { reason: "workspace_invalid_control_binding" })
    }
    const span = { from: day, to: day }
    for (const controls of [{ date: day }, { dates: span }, { updated: day }, { updates: span }]) {
        assert.deepEqual(await read(typed, controls), [1, 2], engine + " " + JSON.stringify(controls))
    }
    await assert.rejects(read(typed, { date: "2026-02-29" }), invalid)
    await verifyAssistantControls(sources, workspaces, id, postgres, stages, secondKey, signal)
    console.log(engine, "Workspace text, status codes, ENUM, adjacent BIGINT and DECIMAL values,", postgres ? "UUID" : "BIGINT UNSIGNED",
        "full calendar days and scripted assistant create/edit/read with private enum values verified")
}
