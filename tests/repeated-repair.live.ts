// Explicitly paid. Run with node --import tsx tests/repeated-repair.live.ts --confirm-paid .shuriva [natural|fault] [serviceId]
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import Database from "better-sqlite3"
import { createApplication, type Application } from "../server/application.js"
import { readConfiguration } from "../server/ai/config-store.js"
import { ConfiguredWorkspaceModel } from "../server/ai/provider.js"
import { WorkspaceAssistant } from "../server/ai/service.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import type { WorkspaceModel } from "../server/ai/workspace-model.js"
import { readInstanceConfiguration } from "../server/operations/read-instance.js"
import { createStorage } from "../server/storage.js"
import { assistantResponseSchema, assistantTurnSchema, taskBlocker, type AssistantResponse } from "../shared/schemas/assistant-turn.js"
import { previewWorkspaceSchema } from "../shared/schemas/workspace-requests.js"
import type { WorkspaceQueryRow } from "../shared/schemas/workspace-results.js"
import type { WorkspaceDocument } from "../shared/schemas/workspace.js"
import { readProposal, toolCall } from "./fixtures/assistant-input.js"

const instruction = "创建一个订单管理工作台，可以搜索订单号，按订单状态筛选。"
let stage = "explicit consent"
type Scenario = "natural" | "fault"

function selectModel(directory: string, requested?: string) {
    const state = readInstanceConfiguration(directory, readConfiguration)
    const ids = Object.keys(state.profiles).filter(id => {
        const profile = state.profiles[id]
        return profile?.provider === "deepseek" && profile.models.some(m => m.enabled && m.id === "deepseek-flash")
    })
    const serviceId = requested ?? (ids.length === 1 ? ids[0] : state.activeServiceId)
    assert.ok(serviceId && ids.includes(serviceId))
    const aiModel = { provider: "deepseek" as const, modelId: "deepseek-flash", serviceId, serviceRevision: state.profiles[serviceId]!.revision }
    const config = selectConfig(state, aiModel)
    assert.equal(new URL(config.baseUrl).origin, "https://api.deepseek.com")
    const model = new ConfiguredWorkspaceModel(config)
    const request: WorkspaceModel["request"] = (context, options) => {
        const live = selectConfig(readInstanceConfiguration(directory, readConfiguration), aiModel)
        assert.ok(live.baseUrl === config.baseUrl && live.apiKey === config.apiKey)
        assert.ok(!JSON.stringify(context).includes("QA-ROW-"))
        return model.request(context, options)
    }
    return { aiModel, request }
}

async function seed(app: Application, path: string, scenario: Scenario) {
    const db = new Database(path)
    try {
        // In the fault case even a corrected binding cannot satisfy the search request.
        const orderNumber = scenario === "fault" ? "" : "order_no TEXT PRIMARY KEY NOT NULL,"
        db.exec(`CREATE TABLE commerce_orders (${orderNumber} order_day DATE NOT NULL, status TEXT NOT NULL, amount REAL NOT NULL)`)
        const insert = db.prepare(scenario === "fault" ? "INSERT INTO commerce_orders VALUES (?, ?, ?)"
            : "INSERT INTO commerce_orders VALUES (?, ?, ?, ?)")
        for (const [index, amount] of [100, 240, 400, 520].entries()) {
            const id = scenario === "fault" ? [] : ["QA-ROW-" + (index + 1)]
            insert.run(...id, index < 2 ? "2026-10-12" : "2026-10-13", index % 2 ? "fulfilled" : "pending", amount)
        }
    } finally { db.close() }
    const { id } = await app.sources.create({ engine: "sqlite", name: "测试订单", config: { path } })
    return id
}

function adapter(scenario: Scenario, source: string, target: ReturnType<typeof selectModel>) {
    const stats = { injected: 0, rejected: 0, live: 0, plans: 0, deliveries: 0 }
    const bad = readProposal(source, "SELECT order_day, status, amount FROM commerce_orders", [{
        id: "list", title: "订单列表", type: "table", queryId: "q",
        controls: [{ field: "order_no", operator: "contains" }, { field: "status", operator: "eq" }],
    }])
    const model: WorkspaceModel = {
        modelId: target.aiModel.modelId,
        async request(raw, options) {
            const context = raw as { results: unknown[]; recovery?: { phase: string }; validation?: { code: string }[] }
            if (context.recovery?.phase === "plan") {
                if (scenario === "fault") assert.ok(stats.injected >= 2 && stats.rejected === stats.injected)
                assert.ok(options.tools.update_task_progress)
                stats.plans++
            } else if (context.recovery?.phase === "deliver") {
                assert.ok(stats.plans && options.tools.propose_workspace)
                stats.deliveries++
            } else if (scenario === "fault" && !stats.plans) {
                // Only emulate the failing prefix. All checks, recovery decisions and final proposals run normally.
                if (!context.results.length) return toolCall("describe_dataset", { sourceId: source, tableName: "commerce_orders" })
                if (stats.injected) assert.equal(context.validation?.[0]?.code, "control_field")
                assert.ok(stats.injected < 5)
                stats.injected++
                return structuredClone(bad)
            }
            return target.request(raw, { ...options, onDispatch(bytes, sizes) {
                stats.live++
                options.onDispatch?.(bytes, sizes)
            } })
        },
    }
    return { model, stats }
}

type Table = Extract<WorkspaceDocument["components"][number], { type: "table" }>
type Query = (controls: Record<string, string>) => Promise<WorkspaceQueryRow[]>

// Identify projected aliases by the seeded data. The model never sees these rows.
async function checkOrders(phase: "preview" | "reopened", table: Table, query: Query) {
    stage = phase + " order list"
    const rows = await query({})
    const visible = Object.keys(rows[0] ?? {}).filter(key => !table.columns?.some(c => c.field === key && c.hidden))
    const order = visible.find(key => rows.some(row => row[key] === "QA-ROW-1"))
    const state = visible.find(key => rows.some(row => row[key] === "pending"))
    assert.ok(order && state)
    const controls = [...table.controls ?? [], ...table.pageFilters ?? []]
    const search = controls.find(c => c.field === order || c.field === "order_no")
    const filter = controls.find(c => c.field === state || c.field === "status")
    stage = phase + " control bindings"
    assert.ok(search && filter && search.id !== filter.id)
    assert.ok(controls.every(c => c.defaultValue === undefined))
    assert.ok(search.operator === "contains" || search.operator === "eq")
    assert.equal(filter.operator, "eq")

    function verify(result: WorkspaceQueryRow[], expected: number[]) {
        assert.deepEqual(result.map(row => row[order!]).sort(), expected.map(i => "QA-ROW-" + i))
        for (const row of result) {
            const pending = row[order!] === "QA-ROW-1" || row[order!] === "QA-ROW-3"
            assert.equal(row[state!], pending ? "pending" : "fulfilled")
        }
        return result.length
    }
    const number = { [search.id]: search.operator === "contains" ? "ROW-2" : "QA-ROW-2" }
    const pending = { [filter.id]: "pending" }
    const checks = [
        ["number", number, [2]],
        ["status", pending, [1, 3]],
        ["both", { ...number, [filter.id]: "fulfilled" }, [2]],
        ["noMatch", { ...number, ...pending }, []],
        ["clear", {}, [1, 2, 3, 4]],
    ] as const
    const counts: Record<string, number> = { all: verify(rows, [1, 2, 3, 4]) }
    for (const [name, values, expected] of checks) {
        stage = phase + " " + name
        counts[name] = verify(await query(values), [...expected])
    }
    console.log(JSON.stringify({ phase, search: search.operator, status: filter.operator, counts }))
}

export async function checkPreview(app: Application, reply: AssistantResponse, scenario: Scenario) {
    const draft = reply.blocks.find(b => b.kind === "draft")
    assert.ok(draft?.mode === "create" && !taskBlocker(reply.blocks))
    const { document } = draft
    const table = document.components.filter(c => c.type === "table").find(c =>
        !c.subview && !c.rowsFrom && !c.layout?.hidden && (c.controls?.length ?? 0) + (c.pageFilters?.length ?? 0) >= (scenario === "natural" ? 2 : 1))
    assert.ok(table)
    const preview = (controls: Record<string, string> = {}) => app.workspaces.preview(previewWorkspaceSchema.parse({
        document, componentId: table.id, params: { controls },
    }))
    if (scenario === "natural") {
        await checkOrders("preview", table, preview)
        stage = "save and reopen"
        const saved = await app.workspaces.create(document)
        const reopened = app.workspaces.requireWorkspace(saved.id)
        assert.equal(reopened.revision, saved.revision)
        const loaded = reopened.document.components.find(c => c.id === table.id)
        assert.ok(loaded?.type === "table")
        assert.deepEqual(loaded.controls, table.controls)
        assert.deepEqual(loaded.pageFilters, table.pageFilters)
        await checkOrders("reopened", loaded, controls => app.workspaces.query(reopened.id, reopened.revision, loaded.id, { controls }))
        return
    }
    const rows = await preview()
    const controls = [...table.controls ?? [], ...table.pageFilters ?? []]
    const search = controls.find(c => c.field === "order_no" || /订单号|订单编号/.test(c.label))
    const filter = controls.find(c => c.field === "status" || c.label.includes("状态"))
    const items = reply.feedback?.taskProgress?.items ?? []
    const gap = items.find(i => i.reason && i.suggestion && ["needs_input", "blocked", "alternative"].includes(i.status)
        && /订单号|订单编号|搜索/.test(i.requirement + i.reason))
    console.log(JSON.stringify({ scenario, rows: rows.length, search: !!search, status: !!filter,
        progress: items.map(i => i.status), searchGuidance: !!gap }))
    assert.equal(rows.length, 4)
    stage = scenario + " status"
    assert.ok(filter)
    const filtered = await preview({ [filter.id]: "pending" })
    assert.equal(filtered.length, 2)
    assert.ok(filtered.every(row => Object.values(row).includes("pending")))
    stage = scenario + " search"
    assert.ok(!search && gap)
    assert.ok(items.some(i => i.status === "completed" && i.componentIds?.includes(table.id)))
    assert.ok(!items.some(i => i.status === "completed" && /搜索订单号|订单号搜索/.test(i.requirement)))
}

async function exercise(app: Application, source: string, scenario: Scenario, target: ReturnType<typeof selectModel>) {
    stage = scenario + " generation"
    const { model, stats } = adapter(scenario, source, target)
    const assistant = new WorkspaceAssistant(app.sources, () => model)
    const requestId = randomUUID()
    const input = assistantTurnSchema.parse({ instruction, requestId, conversationId: randomUUID(),
        aiModel: target.aiModel, datasourceIds: [source], surface: "create" })
    let feedback: AssistantResponse["feedback"]
    const blocks = await assistant.turn(input, {
        session: randomUUID(), assertCurrent() {}, onFeedback(value) { feedback = value },
        onDraftRejected(issues) {
            if (issues[0]?.code === "invalid_binding" && issues[0].path.join(".") === "components.0.controls.0.field") stats.rejected++
        },
        record(event) {
            if (event.kind === "decision") console.log(scenario, event.reason, event.issue ?? "")
        },
    })
    const reply = assistantResponseSchema.parse({ blocks, requestId, feedback, traceId: randomUUID() })
    console.log(JSON.stringify({ scenario, model: target.aiModel.modelId, ...stats, blocks: reply.blocks.map(b => b.kind) }))
    assert.ok(stats.live > 0 && (scenario === "natural" || stats.plans > 0 && stats.deliveries > 0))
    const generationCalls = stats.live
    stage = scenario + " preview"
    await checkPreview(app, reply, scenario)
    assert.equal(stats.live, generationCalls)
    console.log(JSON.stringify({ scenario, passed: true, runtimeModelCalls: stats.live - generationCalls }))
}

async function main() {
    const [, , flag, directory, only, serviceId] = process.argv
    assert.ok(flag === "--confirm-paid" && directory && (!only || only === "natural" || only === "fault"))
    stage = "read configured model"
    const target = selectModel(directory, serviceId)
    const helper = new URL("../scripts/temporary-databases.mjs", import.meta.url)
    const { temporaryDirectory }: { temporaryDirectory(resources: AsyncDisposableStack): string } = await import(helper.href)
    for (const scenario of ["natural", "fault"] as const) {
        if (only && only !== scenario) continue
        stage = scenario + " isolated SQLite setup"
        await using resources = new AsyncDisposableStack()
        const root = temporaryDirectory(resources)
        const storage = createStorage(join(root, "isolated"))
        resources.defer(() => storage.close())
        const app = createApplication(storage)
        resources.defer(() => app.close())
        const source = await seed(app, join(root, "orders.sqlite"), scenario)
        await exercise(app, source, scenario, target)
    }
}

if (import.meta.main) main().catch(error => {
    // Keep all model text, query contents, credential material and assertion operands out of the output.
    const reason = String(error.reason ?? error.code ?? "")
    console.error("Verification failed", stage, /^(?:ai_[a-z_]+|[A-Z_]{2,40})$/.test(reason) ? reason : "")
    process.exitCode = 1
})
