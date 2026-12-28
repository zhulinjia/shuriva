// Explicitly paid. Run with node --import tsx tests/partial-workspace.live.ts --confirm-paid .shuriva
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import Database from "better-sqlite3"
import { createApplication, type Application } from "../server/application.js"
import { readConfiguration } from "../server/ai/config-store.js"
import { displayScope } from "../server/ai/display-scope.js"
import { ConfiguredWorkspaceModel } from "../server/ai/provider.js"
import { WorkspaceAssistant } from "../server/ai/service.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import type { WorkspaceModelOptions } from "../server/ai/workspace-model.js"
import { readInstanceConfiguration } from "../server/operations/read-instance.js"
import { createStorage } from "../server/storage.js"
import { assistantResponseSchema, assistantTurnSchema, type AssistantResponse } from "../shared/schemas/assistant-turn.js"
import type { TaskProgress } from "../shared/schemas/task-progress.js"
import { traceEventSchema } from "../shared/schemas/assistant-trace.js"
import { previewWorkspaceSchema } from "../shared/schemas/workspace-requests.js"
import type { WorkspaceDocument } from "../shared/schemas/workspace.js"

let stage = "explicit consent"
const dictionary = [{ value: "pending", label: "待处理" }, { value: "fulfilled", label: "已完成" }]

function selectModel(directory: string) {
    const state = readInstanceConfiguration(directory, readConfiguration)
    const ids = Object.keys(state.profiles).filter(id => state.profiles[id]?.provider === "deepseek")
    const serviceId = ids.length === 1 ? ids[0] : state.activeServiceId
    assert.ok(serviceId && ids.includes(serviceId))
    const aiModel = { provider: "deepseek" as const, modelId: "deepseek-flash", serviceId, serviceRevision: state.profiles[serviceId]!.revision }
    const config = selectConfig(state, aiModel)
    assert.equal(new URL(config.baseUrl).origin, "https://api.deepseek.com")
    const model = new ConfiguredWorkspaceModel(config)
    let resumed: boolean | undefined
    let outstanding: string[] = []
    const observe = (name: "request" | "planEdit") => (context: unknown, options: WorkspaceModelOptions) => {
        const live = selectConfig(readInstanceConfiguration(directory, readConfiguration), aiModel)
        assert.ok(live.baseUrl === config.baseUrl && live.apiKey === config.apiKey)
        assert.ok(!JSON.stringify(context).includes("QA-ROW-"))
        if (context && typeof context === "object" && "surface" in context && context.surface === "edit") {
            // A later tool call may produce a new report. Only the first edit request proves continuity.
            if (resumed === undefined) {
                const previous = "taskProgress" in context ? context.taskProgress as Partial<TaskProgress> | undefined : undefined
                const retained = previous?.items?.filter(item => outstanding.includes(item.requirement)) ?? []
                resumed = retained.some(item => /利润|成本/.test(item.requirement))
                console.log(JSON.stringify({ resumed, retainedRequests: retained.length,
                    rechecking: "taskProgressNeedsReview" in context, hasHistory: "historySize" in context }))
            }
        }
        return model[name](context, options)
    }
    function remember(items: TaskProgress["items"]) {
        outstanding = items.filter(i => !["completed", "skipped"].includes(i.status)).map(i => i.requirement)
    }
    return { aiModel, remember, resumed: () => resumed === true, select: () => ({
        modelId: model.modelId, request: observe("request"), planEdit: observe("planEdit"),
    }) }
}

async function seed({ sources }: Application, path: string) {
    const db = new Database(path)
    try {
        db.exec(`CREATE TABLE commerce_orders (
            order_no TEXT PRIMARY KEY NOT NULL, order_day DATE NOT NULL, status TEXT NOT NULL, amount REAL NOT NULL
        );
        INSERT INTO commerce_orders VALUES
            ('QA-ROW-1','2026-10-12','pending',100), ('QA-ROW-2','2026-10-12','fulfilled',240),
            ('QA-ROW-3','2026-10-13','pending',400), ('QA-ROW-4','2026-10-13','fulfilled',520)`)
    } finally { db.close() }
    const { id } = await sources.create({ engine: "sqlite", name: "测试订单", config: { path } })
    return id
}

async function exercise(app: Application, source: string, target: ReturnType<typeof selectModel>) {
    const assistant = new WorkspaceAssistant(app.sources, target.select)
    const session = randomUUID()
    const conversationId = randomUUID()
    let dialogueRef: string | undefined
    async function run(instruction: string, current?: WorkspaceDocument) {
        const requestId = randomUUID()
        const input = assistantTurnSchema.parse({ instruction, requestId, dialogueRef, conversationId,
            aiModel: target.aiModel, datasourceIds: [source], surface: current ? "edit" : "create",
            editor: current && { kind: "newDraft", document: current, localRevision: 1 }, events: current && ["manual_edit"] })
        let feedback: AssistantResponse["feedback"]
        const blocks = await assistant.turn(input, {
            session, assertCurrent() {}, onDialogue(ref) { dialogueRef = ref }, onFeedback(value) { feedback = value },
            onDraftRejected(issues) { console.log("rejected", issues.map(issue => issue.code)) },
            onUsage({ requests, repair }) { console.log(JSON.stringify({ requests, repair })) },
            record(event) {
                const trace = traceEventSchema.safeParse(event).data
                if (trace?.kind === "tool") console.log(trace.tool, trace.code)
                if (trace?.kind === "decision") console.log(trace.reason, trace.issue ?? "")
            },
        })
        const reply = assistantResponseSchema.parse({ blocks, requestId, feedback, dialogueRef, traceId: randomUUID() })
        const draft = reply.blocks.find(b => b.kind === "draft")
        const report = reply.feedback?.taskProgress
        const items = report?.items ?? []
        const { project } = displayScope(undefined, undefined, draft?.document)
        const protectedTasks = items.filter(i => [i.requirement, i.id, i.reason, i.suggestion, ...i.componentIds ?? []]
            .some(value => value && !project(value))).length
        console.log(input.surface, JSON.stringify({ blocks: reply.blocks.map(b => b.kind), components: draft?.document.components.map(c => c.type),
            tasks: items.map(i => i.status), guidance: items.filter(i => i.reason && i.suggestion).length,
            privateReport: !!report?.privateContext, protectedTasks, instructionSafe: !!project(instruction) }))
        assert.ok(dialogueRef)
        assert.equal(draft?.mode, input.surface)
        assert.ok(draft)
        return { document: draft.document, items }
    }
    const preview = (document: WorkspaceDocument, componentId: string) =>
        app.workspaces.preview(previewWorkspaceSchema.parse({ document, componentId, params: {} }))
    stage = "initial partial draft"
    const first = await run("创建订单管理工作台。需要订单列表，把状态 pending 显示为待处理、fulfilled 显示为已完成，并用不同颜色区分，" +
        "每日销售额趋势折线图（按 order_day 汇总所有订单的 amount，单位元），利润统计、客户地区分布、异常订单提醒和每天自动发送日报。")
    const table = first.document.components.find(c => c.type === "table")
    const chart = first.document.components.find(c => c.type === "chart")
    stage = "initial table and sales"
    assert.ok(table && chart)
    const list = await preview(first.document, table.id)
    const sales = await preview(first.document, chart.id)
    const column = table.columns?.find(c => c.field === "status")
    const mapped = dictionary.map(d => column?.dictionary?.find(m => m.value === d.value && m.label === d.label))
    const colors = mapped.map(m => m?.color)
    const checks = {
        list: list.length === 4,
        translated: mapped.every(Boolean),
        colored: colors.every(Boolean) && new Set(colors).size === 2,
        dailySales: chart.chartType === "line" && sales.length === 2 &&
            sales.map(row => Number(row[chart.yField])).sort((a, b) => a - b).join() === "340,920",
        partial: first.items.some(i => i.status === "completed") &&
            first.items.some(i => i.reason && i.suggestion && ["needs_input", "blocked", "alternative"].includes(i.status)),
    }
    console.log(JSON.stringify(checks))
    target.remember(first.items)
    const manual = structuredClone(first.document)
    manual.components.find(c => c.id === table.id)!.title = "人工核对的订单明细"
    const before = structuredClone(manual)
    stage = "follow-up with profit rule"
    const next = await run("继续完成上次没做完的利润统计。全部订单都计入，成本为销售额的 75%，" +
        "请新增一张总利润指标卡。保留现有组件和我的手动修改。其余缺少条件的需求先保留待处理。", manual)
    stage = "verify edits"
    const retained = before.components.every(c => next.document.components.some(n => n.id === c.id && n.title === c.title))
    const metric = next.document.components.find(c => c.type === "metric" && !before.components.some(old => old.id === c.id))
    assert.ok(metric?.type === "metric")
    const profit = await preview(next.document, metric.id)
    const total = Number(profit[0]?.[metric.field])
    console.log(JSON.stringify({ retained, resumed: target.resumed(), profitMatches: total === 315 }))
    assert.equal(total, 315)
    assert.ok(retained && target.resumed())
    assert.ok(next.items.some(i => i.status === "completed" && i.componentIds?.includes(metric.id)))
    for (const prior of before.components) assert.deepEqual(next.document.components.find(c => c.id === prior.id), prior)
    for (const prior of before.queries) assert.deepEqual(next.document.queries.find(q => q.id === prior.id), prior)
    stage = "save and reread in isolated instance"
    const saved = await app.workspaces.create(next.document)
    for (const [id, expected] of [[table.id, list], [chart.id, sales], [metric.id, profit]] as const) {
        assert.deepEqual(await app.workspaces.query(saved.id, saved.revision, id), expected)
    }
    stage = "check all requested outcomes"
    assert.ok(Object.values(checks).every(Boolean))
    console.log("Partial creation, continuation, manual edits, saved sales and profit passed")
}

async function main() {
    const [, , flag, directory] = process.argv
    assert.ok(flag === "--confirm-paid" && directory)
    stage = "read configured model"
    const target = selectModel(directory)
    stage = "isolated SQLite setup"
    const helper = new URL("../scripts/temporary-databases.mjs", import.meta.url)
    const { temporaryDirectory }: { temporaryDirectory(resources: AsyncDisposableStack): string } = await import(helper.href)
    await using resources = new AsyncDisposableStack()
    const root = temporaryDirectory(resources)
    const storage = createStorage(join(root, "isolated"))
    resources.defer(() => storage.close())
    const app = createApplication(storage)
    resources.defer(() => app.close())
    const source = await seed(app, join(root, "orders.sqlite"))
    await exercise(app, source, target)
}

main().catch(error => {
    // No model text, driver messages, SQL, credential material or assertion operands in output.
    const reason = String(error.reason ?? error.code ?? "")
    console.error("Verification failed", stage, /^(?:ai_[a-z_]+|[A-Z_]{2,40})$/.test(reason) ? reason : "")
    process.exitCode = 1
})
