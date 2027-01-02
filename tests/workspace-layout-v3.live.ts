// Opt-in, metered. Read the selected model configuration only. Both the
// application and the business fixture are created in a disposable directory.
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import Database from "better-sqlite3"
import { readConfiguration } from "../server/ai/config-store.js"
import { ConfiguredWorkspaceModel } from "../server/ai/provider.js"
import { WorkspaceAssistant } from "../server/ai/service.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import { createApplication } from "../server/application.js"
import { createStorage } from "../server/storage.js"
import { readInstanceConfiguration } from "../server/operations/read-instance.js"
import { ServiceError } from "../server/errors.js"
import { assistantTurnSchema } from "../shared/schemas/assistant-turn.js"
import type { WorkspaceDocument } from "../shared/schemas/workspace.js"
import { componentOrder, layoutNodes, layoutRoot } from "../shared/workspace-layout.js"
import { assistantInput, fixtureAccess, turnOptions } from "./fixtures/assistant-input.js"

function selectedModel(directory: string) {
    const settings = () => readInstanceConfiguration(directory, readConfiguration)
    const state = settings()
    const id = state.activeServiceId
    const active = id && state.profiles[id]
    if (!id || !active) throw new Error("model_unavailable")
    const choice = { provider: active.provider, serviceId: id, modelId: active.defaultModel, serviceRevision: active.revision }
    const config = selectConfig(state, choice)
    const model = new ConfiguredWorkspaceModel(config)
    return { choice, model, assertCurrent() {
        if (!isDeepStrictEqual(config, selectConfig(settings(), choice))) throw new Error("configuration_changed")
    } }
}

async function run(directory: string, configDirectory: string, live: boolean) {
    const dbPath = join(directory, "orders.sqlite")
    const db = new Database(dbPath)
    try {
        db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, status TEXT, amount REAL); INSERT INTO orders VALUES (1,'open',20),(2,'closed',50)")
    } finally { db.close() }
    const storage = createStorage(join(directory, "app"))
    try {
        const app = createApplication(storage)
        try {
            const source = await app.sources.create({ name: "虚构订单", engine: "sqlite", config: { path: dbPath } })
            await app.sources.updateMetadata(source.id, { revision: 0, tables: [], relations: [],
                access: fixtureAccess({ orders: ["id", "status", "amount"] }) })
            const { choice, model, assertCurrent } = selectedModel(configDirectory)
            console.log({ provider: choice.provider, model: choice.modelId, fixture: "sqlite", live })
            if (!live) return
            const assistant = new WorkspaceAssistant(app.sources, () => model)
            async function ask(instruction: string, current?: WorkspaceDocument) {
                const tools: string[] = []
                const input = assistantTurnSchema.parse({ ...assistantInput({ instruction, datasourceIds: [source.id], current }, choice),
                    canvas: { width: 1200, height: 800, assistantExpanded: true, localRevision: 0 } })
                const blocks = await assistant.turn(input, { ...turnOptions, assertCurrent,
                    onToolEvent(event) { tools.push(event.tool + "/" + event.code) },
                    onDraftRejected(issues) { console.log(issues.map(i => [i.code, i.path])) },
                })
                const draft = blocks.find(b => b.kind === "draft")
                console.log({ tools, mode: draft?.mode, kinds: blocks.map(b => b.kind) })
                if (!draft || draft.mode !== (current ? "edit" : "create")) throw new Error("missing_draft")
                return draft.document
            }
            const first = await ask("用订单表制作工作台，左边订单明细表含全部三列，右边上下两张卡，上面订单总数，下面订单金额合计。左右宽度比例 73 比 27。只要这三个组件。")
            const saved = await app.workspaces.create(first)
            const doc = app.workspaces.requireWorkspace(saved.id).document
            const split = (document: WorkspaceDocument) => layoutNodes(layoutRoot(document)).find(n =>
                n.type === "container" && n.direction === "horizontal" && n.children.length === 2)
            const order = (document: WorkspaceDocument) => componentOrder(layoutRoot(document))
            const [left, top, bottom] = order(doc)
            const row = split(doc)
            const ratio = (document: WorkspaceDocument) => {
                const node = split(document)
                if (!node || node.type !== "container") return false
                const [primary, secondary] = node.children
                return primary && secondary && componentOrder(primary).length === 1 && componentOrder(secondary).length === 2 &&
                    Math.abs((primary.weight ?? 1) / (secondary.weight ?? 1) - 73 / 27) < 0.001
            }
            const byId = (id?: string) => doc.components.find(c => c.id === id)
            if (!row || !ratio(doc) || byId(left)?.type !== "table" || byId(bottom)?.type !== "metric" ||
                !["metric", "count"].includes(byId(top)?.type ?? "")) throw new Error("missing_initial_layout")
            console.log("create, save, reopen and 73/27 split verified")
            const next = await ask("仅交换右侧上下两张卡的位置，保持左侧和宽度比例、组件内容与查询不变。", doc)
            if (!ratio(next) || !isDeepStrictEqual(order(next), [left, bottom, top]) ||
                !isDeepStrictEqual(JSON.parse(JSON.stringify(next.components)), doc.components) ||
                !isDeepStrictEqual(JSON.parse(JSON.stringify(next.queries)), doc.queries)) throw new Error("edit_mismatch")
            console.log("local reorder and stable bindings verified")
        } finally { await app.sources.close() }
    } finally { storage.close() }
}

const [mode, directory] = process.argv.slice(2)
if (!directory || (mode !== "--preflight" && mode !== "--live")) throw new Error("Expected --preflight or --live and model configuration directory")
const temporary = mkdtempSync(join(tmpdir(), "shuriva-layout-eval-"))
try {
    await run(temporary, directory, mode === "--live")
} catch (error) {
    const issues = ["model_unavailable", "configuration_changed", "missing_draft", "missing_initial_layout", "edit_mismatch"]
    console.error(error instanceof ServiceError ? error.reason : error instanceof Error && issues.includes(error.message) ? error.message : "evaluation_failed")
    process.exitCode = 1
} finally { rmSync(temporary, { recursive: true, force: true }) }
