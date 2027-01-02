import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { jsonSchema } from "ai"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { proposalTrace } from "../../server/ai/trace-proposal.js"
import { workspaceCheckTools } from "../../server/ai/workspace-check.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { traceEventSchema, type RequestSizes } from "../../shared/schemas/assistant-trace.js"
import { assistantInput, fixtureSchema, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
function sources(allowed: boolean) {
    const schema = fixtureSchema({ warnings: [], tables: ["granted", "other"].map(name =>
        ({ name, columns: [{ name: "internal_field", type: "TEXT" }] })) })
    schema.preferences.access.tables[0]!.columns[0]!.allowAiValues = allowed
    return { getPublic: () => ({ id, name: "private-source", engine: "sqlite" as const }),
        isScopeCurrent: () => true, describe: async () => schema,
        execute: async () => { throw Error("catalog projection must not read rows") } }
}

test("only in-scope grants make field inspection discoverable during creation", async () => {
    for (const allowed of [false, true]) {
        const data = sources(allowed)
        const scope = await prepareSources(data, new Set([id]), new AbortController().signal, { sourceId: id, tableName: "other" })
        assert.equal(scope.hasInspectionFields, false)
        const seen: boolean[] = []
        const assistant = new WorkspaceAssistant(data, () => ({
            async request(_context, { tools }) {
                seen.push(Object.hasOwn(tools, "inspect_field"))
                return { kind: "finish", blocks: [{ kind: "text", text: "可以先讨论。", refs: [] }] }
            },
        }))
        await assistant.turn(assistantInput({ datasourceIds: [id], instruction: "讨论" }), turnOptions)
        assert.deepEqual(seen, [allowed])
    }
})

test("proposal trace distinguishes absent arrays and wrong shapes without storing the submitted data", () => {
    const tool = { inputSchema: jsonSchema({ type: "object" }) }
    for (const [received, candidate] of [["missing", {}], ["object", { components: { "private-value": 1 } }],
        ["string", { components: "private-value" }]] as const) {
        const trace = proposalTrace(tool, { candidate }, new Set(), [
            { code: "invalid_type", path: ["candidate", "components"], constraint: { expected: "array" }, reason: "private", stage: "contract" },
        ])
        assert.partialDeepStrictEqual(trace.parameterIssues, [{ received, expected: "array" }])
        assert.doesNotMatch(JSON.stringify(trace), /private/)
    }
})

for (const provider of ["deepseek", "anthropic", "custom"] as const) {
    test(provider + " attributes only dispatched protocol shapes to the trace", async t => {
        const config = { provider, model: "test", apiKey: "private", baseUrl: "https://mock.invalid" }
        const model = new ConfiguredWorkspaceModel(config)
        t.mock.method(globalThis, "fetch", async () => Response.json({ error: { message: "private" } }, { status: 429 }))
        const calls: RequestSizes[] = []
        const options = { allowFinish: false, tools: { ...workspaceCheckTools, "private-tool": workspaceCheckTools.check_workspace! },
            signal: new AbortController().signal, onDispatch(_size: number, parts?: RequestSizes) { calls.push(parts!) } }
        await assert.rejects(model.request({}, { ...options, beforeSend() { throw Error("budget") } }))
        assert.equal(calls.length, 0)
        await assert.rejects(model.request({ instruction: "private" }, { ...options, beforeSend() {} }))
        assert.equal(calls.length, 1)
        const wire = calls[0]!.wire
        assert.ok(wire?.checkBytes)
        assert.deepEqual(wire.tools, ["check_workspace"])
        assert.equal(wire.protocol, provider === "deepseek" ? "native" : provider === "custom" ? "catalog" : "structured")
        assert.doesNotMatch(JSON.stringify(calls), /private/)
        assert.ok(!traceEventSchema.safeParse({ kind: "model", action: "call", purpose: "step", elapsedMs: 2,
            bytes: 3, observations: 0, wire: { ...wire, tools: ["private-tool"] } }).success)
    })
}
