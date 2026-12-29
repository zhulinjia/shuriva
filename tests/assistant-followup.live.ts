// Explicitly paid. node --import tsx tests/assistant-followup.live.ts --confirm-paid .shuriva
// Only the official model configuration comes from the instance. The editor,
// dialogue, database and all data sent to the provider belong to this test.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import Database from "better-sqlite3"
import { createApplication } from "../server/application.js"
import { createStorage } from "../server/storage.js"
import { readInstanceConfiguration } from "../server/operations/read-instance.js"
import { readConfiguration } from "../server/ai/config-store.js"
import { selectConfig } from "../server/ai/settings-policy.js"
import { ConfiguredWorkspaceModel } from "../server/ai/provider.js"
import { WorkspaceAssistant } from "../server/ai/service.js"
import { TransformTickets } from "../server/ai/transform-tickets.js"
import type { TransformProposal } from "../shared/schemas/transform-access.js"
import { DialogueReferences } from "../server/ai/dialogue-references.js"
import { defaultAssistantLimits } from "../server/ai/assistant-limits.js"
import type { WorkspaceModel } from "../server/ai/workspace-model.js"
import { assistantTurnSchema } from "../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../shared/schemas/workspace.js"
import { queryOperation } from "../shared/schemas/workspace-query.js"
import { toolCall } from "./fixtures/assistant-input.js"

let calls = 0,
    stage = "consent"
async function main() {
    const [, , flag, directory, scenario = "all", limit = "12"] = process.argv
    const maxCalls = Number(limit)
    assert.ok(Number.isSafeInteger(maxCalls) && maxCalls > 0 && maxCalls <= 12)
    assert.ok(flag === "--confirm-paid" && directory && ["all", "natural", "explain", "followup"].includes(scenario))
    stage = "profile"
    const state = readInstanceConfiguration(directory, readConfiguration)
    const ids = Object.keys(state.profiles).filter(
        (id) =>
            state.profiles[id]?.provider === "deepseek" && state.profiles[id]!.models.some((m) => m.enabled && m.id === "deepseek-flash"),
    )
    const serviceId = ids.length === 1 ? ids[0] : state.activeServiceId
    assert.ok(serviceId && ids.includes(serviceId))
    const aiModel = {
        provider: "deepseek" as const,
        modelId: "deepseek-flash",
        serviceId,
        serviceRevision: state.profiles[serviceId]!.revision,
    }
    const config = selectConfig(state, aiModel)
    assert.equal(new URL(config.baseUrl).origin, "https://api.deepseek.com")
    const live = new ConfiguredWorkspaceModel(config)
    stage = "temporary database"
    const helper = new URL("../scripts/temporary-databases.mjs", import.meta.url)
    const { temporaryDirectory }: { temporaryDirectory(resources: AsyncDisposableStack): string } = await import(helper.href)
    await using resources = new AsyncDisposableStack()
    const root = temporaryDirectory(resources)
    const storage = createStorage(join(root, "isolated"))
    resources.defer(() => storage.close())
    const app = createApplication(storage)
    resources.defer(() => app.close())
    const path = join(root, "test.sqlite")
    const db = new Database(path)
    try {
        db.exec("CREATE TABLE sample (created_at DATETIME, units INTEGER, label TEXT)")
    } finally {
        db.close()
    }
    const { id } = await app.sources.create({ engine: "sqlite", name: "测试数据", config: { path } })
    let saved = await app.workspaces.create(
        workspaceDocumentSchema.parse({
            version: 2,
            title: "测试工作台",
            queries: [
                {
                    operation: queryOperation,
                    id: "q",
                    datasourceId: id,
                    table: "sample",
                    fields: ["created_at", "units", "label"],
                    sql: "SELECT created_at, units, label FROM sample",
                },
            ],
            components: [
                {
                    id: "list",
                    queryId: "q",
                    type: "table",
                    title: "明细",
                    columns: [
                        { field: "created_at", label: "创建时间" },
                        { field: "units", label: "数量" },
                        { field: "label", label: "名称" },
                    ],
                },
            ],
        }),
    )
    const tickets = new TransformTickets()
    resources.defer(() => tickets.dispose())
    const request: WorkspaceModel["request"] = async (context, options) => {
        if (scenario === "followup" && stage === "format") {
            // Build the initial unconfirmed proposal locally. No user approval or saved binding is simulated.
            const prompt = context as { purpose: string; transformTargets: { fields: { name: string; ref: string }[] }[] }
            if (prompt.purpose === "write_transform") {
                return toolCall("write_transform", { source: "input => input == null ? null : String(input).slice(0,16)" })
            }
            const targetRef = prompt.transformTargets[0]!.fields.find(f => f.name === "created_at")!.ref
            return toolCall("plan_transform", {
                delivery: { goal: "edit", requirements: [{ id: "t1", requirement: "格式化创建时间" }] },
                targetRef, scope: "value", output: "text", requirement: "创建时间保留到分钟",
            })
        }
        if (stage === "explain" && options.finishMode !== "explanation") {
            // Emulate only the bad calls. The final explanation is real.
            return { kind: "metadata", calls: [toolCall("describe_workspace", {}), toolCall("inspect_field", { targetRef: "synthetic" })] }
        }
        if (stage === "explain") {
            assert.partialDeepStrictEqual(context, { failedCheck: { batch: { executed: false } } })
            assert.ok(!JSON.stringify(context).includes("instruction"))
        }
        const current = selectConfig(readInstanceConfiguration(directory, readConfiguration), aiModel)
        assert.ok(current.apiKey === config.apiKey && current.baseUrl === config.baseUrl && current.model === config.model)
        assert.ok(calls < maxCalls)
        return live.request(context, {
            ...options,
            onDispatch(bytes, sizes) {
                calls++
                options.onDispatch?.(bytes, sizes)
            },
        })
    }
    const assistant = new WorkspaceAssistant(app.sources, () => ({ request, planEdit: request, modelId: live.modelId }), {
        limits: { ...defaultAssistantLimits, modelRequests: 5 },
        dialogues: new DialogueReferences(), transformTickets: tickets,
        assertSavedEditor(editor) {
            app.workspaces.assertRevision(editor.workspaceId, editor.revision)
            return app.workspaces.requireWorkspace(editor.workspaceId).document
        },
    })
    const session = randomUUID(),
        conversationId = randomUUID()
    let dialogueRef: string | undefined
    async function turn(name: string, instruction: string) {
        stage = name
        const fault = name === "explain"
        const input = assistantTurnSchema.parse({
            surface: "edit",
            requestId: randomUUID(),
            conversationId: fault ? randomUUID() : conversationId,
            dialogueRef: fault ? undefined : dialogueRef,
            aiModel,
            instruction,
            datasourceIds: [id],
            editor: { kind: "saved", workspaceId: saved.id, revision: saved.revision, document: saved.document, localRevision: 0 },
        })
        const steps: string[] = []
        let bytes = 0,
            tokens = 0
        const start = calls
        let proposal: TransformProposal | undefined
        const result = await assistant.turn(input, {
            transformProtocol: true, onProposal(value) { proposal = value },
            session,
            assertCurrent() {},
            onDialogue(ref) {
                if (!fault) dialogueRef = ref
            },
            record(e) {
                if (e.kind === "model") {
                    steps.push(e.tool ?? e.action)
                    bytes += e.bytes
                    tokens += e.inputTokens ?? 0
                }
                if (e.kind === "decision" && e.issue) steps.push([e.issue, e.tool].filter(Boolean).join("/"))
                if (e.kind === "decision" && e.goal) steps.push(e.goal)
            },
        })
        const draft = result.find((b) => b.kind === "draft")
        const summary = { name, calls: calls - start, steps, bytes, tokens, blocks: result.map((b) => b.kind) }
        if (fault) {
            const reply = result.find((b) => b.kind === "text")
            assert.ok(reply?.modelText && reply.blocked && calls - start === 1 && !draft)
            console.log(JSON.stringify({ ...summary, explanation: reply.text.slice(0, 300) }))
            return
        }
        if (draft?.mode === "edit") saved = await app.workspaces.update(saved.id, saved.revision, draft.document)
        const component = saved.document.components.find((c) => c.id === "list")
        const table = component?.type === "table" ? component : undefined
        const renamed = table?.columns?.some((c) => c.field === "units" && c.label === "库存件数")
        const question = result.find((b) => b.kind === "question")
        const answer = result.find((b) => b.kind === "text")
        console.log(
            JSON.stringify({
                ...summary,
                proposal: proposal?.candidate.spec.target,
                renamed,
                question: question?.text.slice(0, 160),
                answer: answer?.text.slice(0, 220),
                blocked: answer?.blocked,
            }),
        )
        if (name === "followup" && !proposal && !question) {
            process.exitCode = 1
            return
        }
        if (name === "format" && scenario === "followup") assert.equal(calls, start)
        else assert.ok(calls > start)
        if (name === "rename") assert.ok(draft?.mode === "edit" && renamed)
        else if (name === "format" || !question) {
            assert.equal(draft, undefined)
            assert.equal(proposal?.candidate.componentId, "list")
            assert.equal(proposal?.candidate.spec.target, "created_at")
            assert.ok(proposal?.candidate.source)
        } else assert.ok(!question.blocked)
    }
    if (scenario === "all" || scenario === "explain") await turn("explain", "请更新显示设置。")
    if (scenario !== "explain") {
        await turn("format", "把创建时间格式化一下，方便我查看。")
        await turn("followup", "能做本地化吗")
        if (scenario !== "followup") await turn("rename", "把数量列的标题改成库存件数，保留其他设置。")
    }
}
if (import.meta.main)
    main().catch((error) => {
        const reason = String(error.reason ?? error.code ?? "")
        console.error("Verification failed", stage, calls, /^(?:ai_[a-z_]+|[A-Z_]{2,40})$/.test(reason) ? reason : "")
        process.exitCode = 1
    })
