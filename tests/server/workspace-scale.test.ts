import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, turnOptions } from "../fixtures/assistant-input.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { nativeQuery } from "../fixtures/native-query.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"

const id = randomUUID()
const fields = Array.from({ length: 100 }, (_, i) => "column_" + i)
const schema = fixtureSchema({ warnings: [], tables: [{
    name: "items", kind: "table" as const, columns: fields.map(name => ({ name, type: "TEXT" })),
}] })
for (const field of schema.preferences.access.tables[0]!.columns) {
    Object.assign(field, { allowAiValues: true, permissionOrigin: "user" })
}
const sources = {
    getPublic: () => ({ id, name: "目录", engine: "sqlite" as const }),
    isScopeCurrent: () => true, describe: async () => schema, prepareRead: fixturePrepareRead,
    async execute(): Promise<never> { throw new Error("unexpected probe") },
}
const query = nativeQuery(id, "SELECT " + fields.join(", ") + " FROM items", "items", fields)

for (const count of [2, 3, 14, 15, 16, 17, 18, 19, 30]) for (const focused of [false, true]) {
    test("100 fields × " + count + " tables, rename last from " + (focused ? "selection" : "workspace"), async t => {
        enableTransformProposals(t)
        const tickets = new TransformTickets()
        t.after(() => tickets.dispose())
        const components = Array.from({ length: count }, (_, i) => ({
            id: "list" + i, type: "table", title: "清单" + i, queryId: query.id,
        }))
        const current = workspaceDocumentSchema.parse({ version: 2, title: "工作台", queries: [query], components })
        const targetId = components.at(-1)!.id
        const instruction = "将" + components.at(-1)!.title + "改名为明细"
        const input = assistantInput({ current, instruction, datasourceIds: [id], targetComponentId: focused ? targetId : undefined })
        const sends: { bytes: number; context: number; system: number; tools: number; names: string[] }[] = []
        t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
            const wire = String(init.body)
            const body = JSON.parse(wire)
            const prompt = JSON.parse(body.messages[1].content)
            const names = body.tools.map((t: { function: { name: string } }) => t.function.name)
            sends.push({ bytes: Buffer.byteLength(wire), context: Buffer.byteLength(body.messages[1].content),
                system: Buffer.byteLength(body.messages[0].content), tools: Buffer.byteLength(JSON.stringify(body.tools)), names })
            if (prompt.purpose === "explain_failure")
                return Response.json(chatToolReply({ blocks: [{ kind: "explanation", text: "达到请求上限。" }] }, "finish_turn"))
            if (sends.length > 1) throw new Error("unexpected additional request")
            assert.equal(prompt.instruction, instruction)
            return Response.json(chatToolReply({
                delivery: { goal: "edit", requirements: [{ id: "t1", requirement: instruction }] },
                actions: [{ kind: "rename", targetId, title: "明细" }],
            }, "plan_workspace"))
        })
        const assistant = new WorkspaceAssistant(sources, () => new ConfiguredWorkspaceModel({
            provider: "deepseek", model: "deepseek-flash", baseUrl: "https://mock.invalid", apiKey: "fixture",
        }), { transformTickets: tickets })
        const blocks = await assistant.turn(input, { ...turnOptions, transformProtocol: true, onProposal: () => assert.fail("unexpected script") })
        const [first] = sends
        t.diagnostic(JSON.stringify({ count, focused, ...first, draft: blocks.some(b => b.kind === "draft") }))
        const draft = assertDraft(blocks)
        assert.deepEqual(draft, { ...current, components: current.components.map(c => c.id === targetId ? { ...c, title: "明细" } : c) })
        assert.equal(sends.length, 1)
        assert.ok(first && first.context <= defaultAssistantLimits.promptKiB * 1024)
        assert.ok(first.names.includes("plan_transform"))
        assert.ok(first.names.includes("inspect_field"))
    })
}
