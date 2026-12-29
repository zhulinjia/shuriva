import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { fixtureAccess } from "../fixtures/assistant-input.js"
import { strict as assert } from "node:assert"
import { test } from "node:test"
import Database from "better-sqlite3"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { assertClarification, assertDraft, assistantInput, turnOptions } from "../fixtures/assistant-input.js"
import { WorkspaceAssistant, type TurnOptions } from "../../server/ai/service.js"
import { createApplication } from "../../server/application.js"
import { ServiceError } from "../../server/errors.js"
import { executeWorkspaceComponent } from "../../server/workspaces/runtime.js"
import { AI_PROVIDER_PRESETS } from "../../shared/ai-settings.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { createWorkspaceScenarioData } from "../fixtures/workspace-scenario-data.js"
import { createWorkspaceToolboxCases } from "../workspace-toolbox-eval-cases.js"
import { createFixture } from "./fixture.js"

const config = { provider: "openai", baseUrl: AI_PROVIDER_PRESETS.openai.baseUrl, model: AI_PROVIDER_PRESETS.openai.defaultModel, apiKey: "fixture-key" } as const
type ModelRequest = { messages: { role: string; content: string }[]; tools?: { function: { name: string; description: string } }[] }

function toolCall(index: number, name: string, input: object) {
    return { id: `call_${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } }
}

function completion(message: object, finishReason: "tool_calls" | "stop") {
    return Response.json({
        id: "reply_test",
        model: config.model,
        created: 1,
        choices: [{ index: 0, message: { role: "assistant", ...message }, finish_reason: finishReason }],
    })
}

async function scopedSources(t: Parameters<typeof createFixture>[0]) {
    const { storage, directory } = await createFixture(t)
    const { sources, workspaces } = createApplication(storage)
    t.after(() => sources.close())
    const { ordersPath, servicesPath } = createWorkspaceScenarioData(directory)
    const sales = await sources.create({ name: "样例销售", engine: "sqlite", config: { path: ordersPath } })
    const services = await sources.create({ name: "范围外客户库", engine: "sqlite", config: { path: servicesPath } })
    await sources.updateMetadata(services.id, {
        revision: 0, tables: [], relations: [],
        access: fixtureAccess({ subscriptions:["subscription_code","expires_on"], member_cards:["card_no","nickname","membership_band"],
            inventory:["sku_code","label","stock_count"], composite_records:["group_key","local_key"] }),
    })
    await sources.updateMetadata(sales.id, {
        revision: 0,
        tables: [],
        relations: [],
        access: fixtureAccess({ sales_orders: ["order_key", "reference_code", "fulfillment_state"] }),
    })
    const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel(config))
    return { sources, workspaces, sales, services, assistant }
}

function result(context: unknown, tool: string) {
    return (context as { results: { tool: string; data: unknown; ref: string }[] }).results.find((item) => item.tool === tool)
}

function nativeReply(body: ModelRequest, action: ReturnType<typeof toolCall>) {
    assert.equal(body.messages.length, 2)
    assert.match(body.messages[0]!.role, /^(developer|system)$/)
    assert.equal(body.messages[1]?.role, "user")
    return completion({ content: null, tool_calls: [action] }, "tool_calls")
}

function editAssistant(
    sources: ConstructorParameters<typeof WorkspaceAssistant>[0],
    task: Parameters<typeof assistantInput>[0],
    candidate: (current: unknown) => unknown,
    dataset?: { sourceId: string; tableName: string },
) {
    const assistant = new WorkspaceAssistant(sources, () => ({
        request: async (context) => {
            const current = result(context, "describe_workspace")
            if (!current) return { kind: "call", tool: "describe_workspace", args: {} }
            if (dataset && !result(context, "describe_dataset")) return { kind: "call", tool: "describe_dataset", args: dataset }
            const accepted = result(context, "propose_workspace")
            if (accepted) return { kind: "finish", blocks: [{ kind: "draft", ref: accepted.ref }] }
            const mode = task.targetComponentId ? "count" : "replace"
            return { kind: "call", tool: "propose_workspace", args: { mode, candidate: candidate(current.data) } }
        },
    }))
    return assistant
}

function runEdit(...args: Parameters<typeof editAssistant>) {
    return runTurn(editAssistant(...args), args[1])
}

async function runTurn(
    assistant: WorkspaceAssistant,
    task: Parameters<typeof assistantInput>[0],
    options: Partial<TurnOptions> = {},
) {
    return assistant.turn(assistantInput(task), { ...turnOptions, ...options })
}

test("OpenAI toolbox uses authorized metadata on demand and rejects invalid draft bindings before final validation", async (t) => {
    const { sales, services, assistant } = await scopedSources(t)
    const current = workspaceDocumentSchema.parse({
        version: 2,
        title: "销售记录",
        queries: [{
            id: "orders",
            datasourceId: sales.id,
            table: "sales_orders",
            fields: ["order_key", "reference_code", "fulfillment_state"],
            operation: queryOperation, identity: "order_key",
            sql: "SELECT order_key, reference_code, fulfillment_state FROM sales_orders WHERE fulfillment_state = :state",
            parameters: { state:"protected-example-value" },
        }],
        components: [{
            id: "orders",
            type: "table",
            title: "订单",
            queryId: "orders",
            controls: [{ id: "code", label: "订单号", field: "reference_code", operator: "eq", valueType: "text" }],
        }],
    })
    const requests: ModelRequest[] = []
    let invalid: "source" | "field" | undefined
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as ModelRequest
        const user = JSON.parse(body.messages.find(({ role }) => role === "user")!.content)
        requests.push(body)
        if (user.purpose === "edit_plan") {
            assert.deepEqual(body.tools?.map((t) => t.function.name).sort(), [
                "describe_dataset", "describe_workspace", "finish_turn", "list_datasets",
                "list_workspace_capabilities", "plan_workspace", "propose_sql",
                "propose_workspace", "replan", "update_task_progress", "validate_query",
            ])
            assert.deepEqual(user.components, [{ id: "orders", type: "table", title: "订单" }])
            return nativeReply(body, toolCall(0, "plan_workspace", { delivery: { goal: "edit", requirements: [{ requirement: "修改记录标题" }] },
                actions: [{ kind: "workspace", aspect: "title" }] }))
        }
        if (invalid === "source" && user.validation?.[0]?.reason) {
            assert.ok(!JSON.stringify(user).includes(services.id))
            return nativeReply(body, toolCall(3, "finish_turn", { blocks: [{ kind: "question", text: "请确认数据来源。", options: [] }] }))
        }
        if (invalid === "field" && user.submitted) {
            return nativeReply(body, toolCall(6, "finish_turn", { blocks: [{ kind: "question", text: "需要展示哪个已授权的字段？", options: [] }] }))
        }
        const target = { sourceId: invalid === "source" ? services.id : sales.id, tableName: "sales_orders" }
        if (!result(user, "list_datasets")) return nativeReply(body, toolCall(1, "list_datasets", {}))
        if (!result(user, "describe_dataset")) return nativeReply(body, toolCall(2, "describe_dataset", target))
        if (!result(user, "list_workspace_capabilities")) return nativeReply(body, toolCall(3, "list_workspace_capabilities", {}))
        const prior = result(user, "describe_workspace")
        if (!prior) return nativeReply(body, toolCall(4, "describe_workspace", {}))
        const accepted = result(user, "propose_workspace")
        if (accepted) return nativeReply(body, toolCall(6, "finish_turn", { blocks: [{ kind: "draft", ref: accepted.ref }] }))
        const redacted = prior.data as typeof current
        const candidate = {
            ...redacted,
            title: "已审核的销售记录",
            queries: invalid === "field" ? [{id:"orders",datasourceId:sales.id,sql:"SELECT warehouse_note FROM sales_orders"}] : [{id:"orders"}],
        }
        return nativeReply(body, toolCall(5, "propose_workspace", { mode: "replace", candidate }))
    })
    const observed: string[] = []
    const run = () => runTurn(assistant, {
        instruction: "只把工作台标题改成已审核的销售记录。",
        datasourceIds: [sales.id],
        current,
    }, { onToolEvent: ({ tool, code }) => observed.push(`${tool}:${code}`) })
    const generated = assertDraft(await run())
    assert.equal(generated.title, "已审核的销售记录")
    assert.deepEqual(generated.queries, current.queries)
    assert.deepEqual(observed, [
        "list_datasets:ok",
        "describe_dataset:ok",
        "list_workspace_capabilities:ok",
        "describe_workspace:ok",
        "propose_workspace:ok",
    ])
    assert.equal(requests.length, 6)
    const initialContext = JSON.parse(requests[1]!.messages.find(({ role }) => role === "user")!.content)
    assert.ok(initialContext.sources.every((source: object) => !("tables" in source)))
    assert.deepEqual(initialContext.results, [])
    assert.ok(JSON.stringify(requests[3]!.messages).includes("reference_code"))
    const afterDiscovery = requests[4]!
    const proposal = afterDiscovery.tools?.find(tool => tool.function.name === "propose_workspace")
    assert.ok(proposal?.function.description.includes("operations"))
    const context = JSON.parse(afterDiscovery.messages.find(({ role }) => role === "user")!.content)
    const discovery = result(context, "list_workspace_capabilities")
    assert.ok(discovery)
    assert.doesNotMatch(JSON.stringify(discovery.data), /"(versions|minimumDocumentVersion)":/)
    invalid = "source"
    assertClarification(await run())
    assert.equal(observed.at(-1), "describe_dataset:scope_restricted")
    assert.equal(requests.length, 10)
    invalid = "field"
    assertClarification(await run())
    assert.equal(observed.at(-1), "propose_workspace:invalid_draft")
    assert.equal(requests.length, 17)
    const rejected = "SELECT warehouse_note FROM sales_orders"
    for (const [index, body] of requests.entries()) {
        const { submitted, ...context } = JSON.parse(body.messages.find(m => m.role === "user")!.content)
        assert.doesNotMatch(JSON.stringify([body.tools, context]), /warehouse_note/)
        if (index === requests.length - 1) {
            assert.deepEqual(submitted.candidate.queries, [{ id: "orders", datasourceId: sales.id, sql: rejected }])
            assert.ok(context.validation[0].reason)
        } else assert.equal(submitted, undefined)
    }
    assert.match(JSON.stringify(requests), /protected-example-value/)
    assert.ok(!JSON.stringify(requests).includes(config.apiKey))
})

test("OpenAI toolbox bounds unknown tool calls and preserves the previously saved document", async (t) => {
    const { workspaces, sales, assistant } = await scopedSources(t)
    const saved = await workspaces.create(workspaceDocumentSchema.parse({
        version: 2,
        title: "已保存的订单",
        queries: [{ operation: queryOperation, id: "orders", datasourceId: sales.id, table: "sales_orders", fields: ["reference_code"],sql:"SELECT reference_code FROM sales_orders" }],
        components: [{ id: "orders", type: "table", title: "订单", queryId: "orders" }],
    }))
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body)) as ModelRequest
        const planning = requests.length === 0
        if (JSON.parse(body.messages[1]!.content).purpose === "explain_failure") {
            requests.push("explain")
            assert.deepEqual(body.tools?.map(tool => tool.function.name), ["finish_turn"])
            assert.doesNotMatch(body.messages[1]!.content, /unregistered_tool|sales_orders|reference_code/)
            return nativeReply(body, toolCall(2, "unregistered_tool", {}))
        }
        // Planning remains available after the first decision. The model
        // deliberately changes course and submits an unregistered call.
        assert.ok(body.tools?.some(tool => tool.function.name === "plan_workspace"))
        assert.ok(!body.tools?.some(tool => tool.function.name === "unregistered_tool"))
        requests.push(planning ? "plan" : "edit")
        if (planning) return nativeReply(body, toolCall(0, "plan_workspace", { delivery: { goal: "edit", requirements: [{ requirement: "修改订单记录表标题" }] },
            actions: [{ kind: "workspace", aspect: "title" }] }))
        return nativeReply(body, toolCall(1, "unregistered_tool", {}))
    })
    assertClarification(await runTurn(assistant, {
            instruction: "修改订单记录表标题",
            datasourceIds: [sales.id],
            current: saved.document,
        }))

    assert.deepEqual(requests, ["plan", "edit", "edit", "edit", "explain"])
    assert.deepEqual(workspaces.requireWorkspace(saved.id), saved)
})

test("a batch of identical metadata reads executes once and subsequent duplicates stall", async (t) => {
    const { sales, assistant } = await scopedSources(t)
    const observed: string[] = []
    let first = true
    let lastBody = ""
    const fetch = t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        lastBody = String(init.body)
        const delivery = first ? { goal: "answer", requirements: [{ requirement: "查看订单数据集" }] } : undefined
        first = false
        return completion({
            content: null,
            tool_calls: Array.from({ length: 12 }, (_, index) => toolCall(index, "list_datasets", { delivery })),
        }, "tool_calls")
    })
    const [evidence, ...remaining] = await runTurn(assistant, { instruction: "查看订单数据集", datasourceIds: [sales.id] }, {
        onToolEvent: ({ code }) => observed.push(code),
    })
    assert.ok(evidence?.kind === "evidence" && evidence.rows.length)
    assert.equal(assertClarification(remaining).blocked, "repeat_read")

    assert.deepEqual(observed, ["ok"])
    assert.equal(fetch.mock.callCount(), 4)
    const body = JSON.parse(lastBody)
    const prompt = JSON.parse(body.messages[1].content)
    assert.partialDeepStrictEqual(prompt, { purpose: "explain_failure", stopped: "repeat_read" })
    assert.deepEqual(body.tools.map((item: { function: { name: string } }) => item.function.name), ["finish_turn"])
    assert.doesNotMatch(JSON.stringify(prompt), /results|sample|orders/)
})

test("a date range draft starts unfiltered and rejects new placeholders and duplicated controls", async (t) => {
    const { sources, services, assistant } = await scopedSources(t)
    const query = {
        id: "subscriptions",
        datasourceId: services.id,
        sql:"SELECT subscription_code, expires_on FROM subscriptions",
    }
    const range = { id: "window", label: "到期日期", field: "expires_on", operator: "range", valueType: "date" } as const
    const component = { id: "results", type: "table", title: "订阅", queryId: query.id, controls: [range] }
    const draft = { version: 2, title: "订阅到期表", queries: [query], components: [component] }
    const invalidPlaceholder = {
        ...draft,
        queries: [{ ...query, filters: [{ field: "expires_on", operator: "gte", value: "{{start_date}}" }] }],
    }
    const invalidDuplicate = {
        ...draft,
        components: [{ ...component, controls: [range, { ...range, id: "to", label: "结束日期" }] }],
    }
    const invalidControlType = {
        ...draft,
        components: [{ ...component, controls: [{ ...range, valueType: "integer" }] }],
    }
    let candidate: unknown = draft
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as ModelRequest
        const context = JSON.parse(body.messages.find((message) => message.role === "user")!.content)
        if (!result(context, "describe_dataset")) {
            return nativeReply(body, toolCall(1, "describe_dataset", { sourceId: services.id, tableName: "subscriptions",
                delivery: { goal: "create", requirements: [{ requirement: "创建订阅列表" }] } }))
        }
        if (!result(context, "list_workspace_capabilities")) {
            return nativeReply(body, toolCall(2, "list_workspace_capabilities", { category: "component" }))
        }
        const accepted = result(context, "propose_workspace")
        if (accepted) return nativeReply(body, toolCall(4, "finish_turn", { blocks: [{ kind: "draft", ref: accepted.ref }] }))
        return nativeReply(body, toolCall(3, "propose_workspace", { mode: "create", candidate }))
    })
    const generate = (diagnostics: unknown[]) => runTurn(assistant, {
        instruction: "显示订阅编号和到期日期，用户可自行选择起止日期。",
        datasourceIds: [services.id],
    }, { onDraftRejected: (issues) => diagnostics.push(...issues) })
    for (const [invalid, issue] of [
        [invalidPlaceholder, { code: "invalid_document", path: ["queries", 0] }],
        [invalidDuplicate, { code: "invalid_document", path: ["components", 0, "controls", 1] }],
    ]) {
        candidate = invalid
        const diagnostics: unknown[] = []
        assertClarification(await generate(diagnostics))
        assert.deepEqual(diagnostics[0], issue)
    }
    candidate = invalidControlType
    const [corrected] = assertDraft(await generate([])).components
    assert.ok(corrected?.type === "table" && corrected.controls?.[0]?.valueType === "date")
    candidate = draft
    const valid = assertDraft(await generate([]))
    const initialRows = await executeWorkspaceComponent(sources, valid, component.id)
    assert.deepEqual(initialRows.map((row) => row.subscription_code).sort(), ["SUB-0", "SUB-1", "SUB-2", "SUB-3"])
    const filteredRows = await executeWorkspaceComponent(sources, valid, component.id, {
        controls: { [range.id]: { from: "2026-06-01", to: "2026-06-02" } },
    })
    assert.deepEqual(filteredRows.map((row) => row.subscription_code).sort(), ["SUB-1", "SUB-2"])
})

test("editing a saved draft exposes its authorized SQL parameters and preserves existing controls", async (t) => {
    const { services, assistant } = await scopedSources(t)
    const current = workspaceDocumentSchema.parse({
        version: 2,
        title: "订阅表",
        queries: [{
            id: "subscriptions",
            datasourceId: services.id,
            table: "subscriptions",
            fields: ["subscription_code", "expires_on"],
            operation:queryOperation, identity:"subscription_code", sql:"SELECT subscription_code, expires_on FROM subscriptions WHERE expires_on >= :day", parameters:{ day:"2025-10-20" },
        }],
        components: [{
            id: "results",
            type: "table",
            title: "订阅",
            queryId: "subscriptions",
            controls: [
                { id: "window", label: "到期日期", field: "expires_on", operator: "range", valueType: "date" },
            ],
        }],
    })
    t.mock.method(globalThis, "fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
        assert.match(String(init?.body), /2025-10-20/)
        const body = JSON.parse(String(init?.body)) as ModelRequest
        const context = JSON.parse(body.messages.find(({ role }) => role === "user")!.content)
        if (context.purpose === "edit_plan") return nativeReply(body, toolCall(0, "plan_workspace", {
            delivery: { goal: "edit", requirements: [{ requirement: "修改订阅表标题" }] }, actions: [{ kind: "workspace", aspect: "title" }] }))
        const prior = result(context, "describe_workspace")
        if (!prior) return nativeReply(body, toolCall(1, "describe_workspace", {}))
        const accepted = result(context, "propose_workspace")
        if (accepted) return nativeReply(body, toolCall(3, "finish_turn", { blocks: [{ kind: "draft", ref: accepted.ref }] }))
        const renamed = { ...(prior.data as typeof current), title: "新订阅表", queries:[{id:"subscriptions"}] }
        return nativeReply(body, toolCall(2, "propose_workspace", { mode: "replace", candidate: renamed }))
    })

    const updated = assertDraft(await runTurn(assistant, {
        instruction: "只修改标题",
        datasourceIds: [services.id],
        current,
    }))
    assert.deepEqual(updated, { ...current, title: "新订阅表" })
})

test("narrowing AI visibility between model requests stops the next outbound request", async (t) => {
    const { sources, sales, assistant } = await scopedSources(t)
    const fetch = t.mock.method(globalThis, "fetch", async () => {
        await sources.updateMetadata(sales.id, {
            revision: 1,
            tables: [],
            relations: [],
            access: fixtureAccess({ sales_orders: ["reference_code"] }),
        })
        return completion({ content: null, tool_calls: [
            toolCall(1, "describe_dataset", { sourceId: sales.id, tableName: "sales_orders", delivery: { goal: "create", requirements: [{ requirement: "查看订单" }] } }),
        ] }, "tool_calls")
    })

    await assert.rejects(
        runTurn(assistant, { instruction: "查看订单", datasourceIds: [sales.id] }),
        (error: unknown) => error instanceof ServiceError && error.code === "conflict" && error.reason === "ai_source_scope_changed",
    )
    assert.equal(fetch.mock.callCount(), 1)
})

test("removing a selected source before the model completes rejects its draft", async (t) => {
    const { sources, sales, assistant } = await scopedSources(t)
    const draft = {
        version: 2,
        title: "订单记录",
        queries: [{ operation: queryOperation, id: "orders", datasourceId: sales.id, table: "sales_orders", fields: ["reference_code"],sql:"SELECT reference_code FROM sales_orders" }],
        components: [{ id: "orders", type: "table", title: "订单", queryId: "orders" }],
    }
    const fetch = t.mock.method(globalThis, "fetch", async () => {
        await sources.remove(sales.id)
        return completion({ content: null, tool_calls: [toolCall(1, "propose_workspace", {
            delivery: { goal: "create", requirements: [{ requirement: "查看订单" }] }, mode: "create", candidate: draft,
        })] }, "tool_calls")
    })

    await assert.rejects(
        runTurn(assistant, { instruction: "查看订单", datasourceIds: [sales.id] }),
        (error: unknown) => error instanceof ServiceError && error.code === "conflict" && error.reason === "ai_source_scope_changed",
    )
    assert.equal(fetch.mock.callCount(), 1)
})

test("targeted count edits preflight the same bounded patch that is applied on final submission", async (t) => {
    const { sources, sales, assistant } = await scopedSources(t)
    const pageFilters = [{ id: "code", label: "订单号", field: "reference_code", operator: "eq", valueType: "text",
        defaultValue: "private-default" }]
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "其他页面的标题",
        queries: [{
            id: "orders", datasourceId: sales.id, operation: queryOperation, table: "sales_orders", fields: ["fulfillment_state"],
            sql:"SELECT fulfillment_state FROM sales_orders WHERE fulfillment_state <> :state", parameters:{state:"private-query-filter"}, inputs:["reference_code"],
        }],
        components: [
            { id: "list", type: "table", title: "其他组件的标题", queryId: "orders", pageFilters },
            { id: "alert", type: "count", title: "待处理", queryId: "orders", pageFilters,
                filters: [{ field: "fulfillment_state", operator: "eq", value: "private-card-filter" }],
                display: { type: "threshold-alert", props: { threshold: 10 } } },
            { id: "another", type: "count", title: "其他卡", queryId: "orders",
                filters: [{ field: "fulfillment_state", operator: "eq", value: "private-other-filter" }] },
        ],
    })
    const patch = { display: { type: "threshold-alert", props: { threshold: 20 } } }
    const events: string[] = []
    const input = { current, targetComponentId: "alert", datasourceIds: [sales.id], instruction: "超过 20 笔才提醒。" }
    let calls = 0
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        calls++
        const body = JSON.parse(String(init.body)) as ModelRequest
        const context = JSON.parse(body.messages.find((message) => message.role === "user")!.content)
        assert.ok(body.tools?.some(({ function: f }) => f.name === "describe_workspace"))
        assert.equal(context.targetComponentId, "alert")
        assert.match(JSON.stringify(context), /private-query-filter/)
        assert.doesNotMatch(JSON.stringify(context), /private-(?:card|other|default)|其他页面的标题|其他组件的标题|其他卡|warehouse_note/)
        const prior = result(context, "describe_workspace")
        if (!prior) return nativeReply(body, toolCall(1, "describe_workspace", {
            delivery: { goal: "edit", requirements: [{ requirement: input.instruction }] },
        }))
        const accepted = result(context, "propose_workspace")
        if (accepted) return nativeReply(body, toolCall(3, "finish_turn", { blocks: [{ kind: "draft", ref: accepted.ref }] }))
        return nativeReply(body, toolCall(2, "propose_workspace", { mode: "count", candidate: patch }))
    })
    const draft = assertDraft(await runTurn(assistant, input, { onToolEvent: ({ code }) => events.push(code) }))
    assert.deepEqual(events, ["ok", "ok"])
    assert.deepEqual(draft, { ...current, components: current.components.map((c) => c.id === "alert" ? { ...c, ...patch } : c) })

    const inputError = (e: unknown) => e instanceof ServiceError && e.code === "invalid_input"
    await assert.rejects(runTurn(assistant, { ...input, targetComponentId: "absent" }), inputError)
    assert.equal(calls, 2)

    for (const invalid of [current, { filtersFrom: {} }, { queryId: "orders" }, { display: { type: "threshold-alert", props: { threshold: -1 } } }]) {
        assertClarification(await runEdit(sources, input, () => invalid))
    }
    assertClarification(await runEdit(sources, input, (item) => {
        assert.match(JSON.stringify(item), /private-query-filter/)
        return {filters: [{field:"fulfillment_state",operator:"eq",value:"__SHURIVA_FILTER_forged"}]}
    }))
    const filter = { field: "fulfillment_state", operator: "eq", value: "paid" }
    const run = (instruction: string) => runEdit(sources, { ...input, instruction }, () => ({ filters: [filter] }))
    assertClarification(await run("只统计 unpaid"))
    const model = editAssistant(sources, input, () => ({ filters: [filter] }))
    const pending = assertClarification(await runTurn(model, { ...input, instruction: "只统计 paid" }))
    assert.doesNotMatch(pending.text, /private-/)
    const filtered = assertDraft(await model.turn({
        ...assistantInput({ ...input, instruction: pending.options[0]!.label }),
        continuation: { choices: pending.options, choicesRef: pending.choicesRef, optionIndex: 0 },
    }, turnOptions))
    assert.deepEqual(filtered, { ...current, components: current.components.map((c) => c.id === "alert" ? { ...c, filters: [filter] } : c) })
})

test("whole-workspace editing keeps protected filter values bound to their own count card", async (t) => {
    const { sources, sales } = await scopedSources(t)
    const filter = (value: string) => ({ field: "fulfillment_state", operator: "eq", value })
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "统计",
        queries: [{ operation: queryOperation, id: "q", datasourceId: sales.id, table: "sales_orders", fields: ["fulfillment_state"], sql:"SELECT fulfillment_state FROM sales_orders WHERE fulfillment_state = :state", parameters:{state:"private-query"} }],
        components: ["first", "second"].map((id) => ({
            id, type: "count", title: id, queryId: "q", filters: [filter("private-" + id)],
        })),
    })
    const input = { instruction: "修改标题", current, datasourceIds: [sales.id] }
    const run = (misplace: boolean) =>
        runEdit(sources, input, (context) => {
            const data = context as typeof current
            assert.match(JSON.stringify(data), /private-query/)
            assert.doesNotMatch(JSON.stringify(data), /private-(?:first|second)/)
            const [first, second] = data.components
            if (!first || first.type !== "count" || !second || second.type !== "count") throw new Error("missing count cards")
            if (misplace) [first.filters, second.filters] = [second.filters, first.filters]
            return { ...data, title: "新标题",queries:[{ id:"q" }] }
        })
    assert.deepEqual(assertDraft(await run(false)), { ...current, title: "新标题" })
    assertClarification(await run(true))
})

test("AI count conditions check value types independently of the instruction and column notes", async (t) => {
    const { storage, createSqliteFile } = await createFixture(t)
    const file = createSqliteFile("test", [])
    const db = new Database(file)
    db.exec("CREATE TABLE payments(label TEXT, code INTEGER, settled BOOLEAN, documented_code INTEGER, documented_flag BOOLEAN)")
    db.close()
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const source = await sources.create({ name: "付款测试", engine: "sqlite", config: { path: file } })
    await sources.updateMetadata(source.id, {
        revision: 0, access: fixtureAccess({ payments: ["label", "code", "settled", "documented_code", "documented_flag"] }), relations: [],
        tables: [{ name: "payments", description: "", columns: [
            { name: "documented_code", description: "待付款状态编码为 0。" },
            { name: "documented_flag", description: "待付款存为 false。" },
        ] }],
    })
    const current = workspaceDocumentSchema.parse({
        version: 2, title: "付款", queries: [{ operation: queryOperation, id: "q", datasourceId: source.id, table: "payments", fields: ["label"],sql:"SELECT label FROM payments",inputs:["code","settled","documented_code","documented_flag"] }],
        components: [{ type: "count", id: "count", title: "数量", queryId: "q" }],
    })
    const run = (field: string, value: string | number | boolean | null, instruction: string, targeted = true, operator = "eq") => {
        const filters = [{ field, value, operator }]
        const task = { current, instruction, datasourceIds: [source.id], targetComponentId: targeted ? "count" : undefined }
        const assistant = editAssistant(sources, task, () =>
            targeted ? { filters } : { ...current, queries:[{id:"q"}],components: [{ ...current.components[0], filters }] },
            { sourceId: source.id, tableName: "payments" },
        )
        return assistant.turn(assistantInput(task), turnOptions)
    }
    for (const value of [0, false]) {
        assertClarification(await run("label", value, "只统计待付款"))
    }
    for (const targeted of [true, false]) {
        for (const [field, value] of [["code", 0], ["settled", false], ["label", ""], ["label", " "], ["code", 2]] as const) {
            const [card] = assertDraft(await run(field, value, "只统计待付款", targeted)).components
            assert.ok(card?.type === "count")
            assert.deepEqual(card.filters, [{ field, value, operator: "eq" }])
        }
        for (const operator of ["eq", "ne"]) {
            const [card] = assertDraft(await run("label", null, "只统计待付款", targeted, operator)).components
            assert.ok(card?.type === "count")
            assert.deepEqual(card.filters, [{ field: "label", operator, value: null }])
        }
    }
    assertDraft(await run("code", 0, "documented_code 等于 0"))
    assertDraft(await run("code", 0, "code 等于0"))
    assertDraft(await run("code", "9007199254740993", "状态码等于 9007199254740993"))
    assertDraft(await run("settled", false, "付款标记为 false"))
    assertDraft(await run("documented_code", 0, "只统计待付款"))
    assertDraft(await run("documented_flag", false, "只统计待付款"))
    assertDraft(await run("label", "", "只统计空字符串"))
    assertDraft(await run("label", "", "label = ''"))
    for (const blocks of [await run("label", null, "label IS NULL"), await run("label", null, "label IS NOT NULL", true, "ne")]) {
        assert.ok(Array.isArray(blocks) && blocks[0]?.kind === "draft")
    }
})

test("all toolbox references execute and the count requires both page filter recipients", async t => {
    const { storage, directory } = await createFixture(t)
    const { sources } = createApplication(storage)
    t.after(() => sources.close())
    const cases = await createWorkspaceToolboxCases(directory, sources)
    assert.equal(cases.length, 7)
    assert.equal(new Set(cases.map(item => item.id)).size, cases.length)
    for (const item of cases) await item.checkFixture()
    const scenario = cases.find(item => item.id === "count-and-table-filters")
    assert.ok(scenario && "verify" in scenario)
    const pageFilters = [
        { id: "state", field: "fulfillment_state", label: "状态", operator: "eq", valueType: "text", defaultValue: "open" },
        { id: "placed", field: "placed_day", label: "日期", operator: "range", valueType: "date" },
    ]
    const table = { type: "table", title: "订单", id: "table", queryId: "q" }
    const card = { type: "count", title: "笔数", id: "count", queryId: "q", display: { type: "threshold-alert", props: { threshold: 2 } } }
    const draft = {
        version: 2, title: "订单", queries: [{ operation: queryOperation, id: "q", datasourceId: scenario.input.datasourceIds[0], table: "sales_orders",
            fields: ["reference_code", "fulfillment_state", "placed_day"], sql:"SELECT reference_code, fulfillment_state, placed_day FROM sales_orders" }],
    }
    await scenario.verify(workspaceDocumentSchema.parse({
        ...draft, components: [{ ...table, pageFilters }, { ...card, pageFilters }],
    }), [])
    const legacy = workspaceDocumentSchema.safeParse({ ...draft, components: [
        { ...table, controls: pageFilters }, { ...card, filtersFrom: { tableId: table.id, controlIds: ["state", "placed"] } },
    ] })
    assert.equal(legacy.success, false)
    const missingRecipient = workspaceDocumentSchema.parse({ ...draft, components: [{ ...table, pageFilters }, card] })
    await assert.rejects(async () => scenario.verify(missingRecipient, []), { name: "AssertionError" })
})
