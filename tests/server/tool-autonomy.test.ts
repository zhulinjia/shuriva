import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import type { GenerationSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { withDeliveryTargets } from "../../server/ai/tools/planning.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { nativeQuery } from "../fixtures/native-query.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"

const id = randomUUID()
const current = workspaceDocumentSchema.parse({
    version: 2, title: "清单",
    queries: [nativeQuery(id, "SELECT id, state FROM sample", "sample", ["id", "state"])],
    components: [{ type: "table", id: "list", title: "项目", queryId: "q" }],
})
const schema = fixtureSchema({ warnings: [], tables: [{ name: "sample", columns: [
    { name: "id", type: "INTEGER" }, { name: "state", type: "TEXT" },
] }] })
Object.assign(schema.preferences.access.tables[0]!.columns[1]!, { allowAiValues: true, permissionOrigin: "user" })
const sources = {
    getPublic: () => ({ id, name: "sample", engine: "sqlite" as const }),
    isScopeCurrent: () => true, describe: async () => schema, prepareRead: fixturePrepareRead,
    execute: async query => {
        assert.deepEqual(query.fields, ["state"])
        return [{ state: "protected-state" }]
    },
} satisfies GenerationSources

test("C15 C18–19 a plan and a rejected candidate still allow a script with the original scoped target", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const instruction = "将状态处理为便于阅读的文字"
    const delivery = { goal: "edit", requirements: [{ requirement: instruction }] }
    const steps: string[] = []
    let ref: string | undefined
    const assistant = new WorkspaceAssistant(sources, () => ({
        planEdit(raw, options) { return this.request(raw, options) },
        async request(raw, { tools }) {
            const prompt = raw as { transformTargets?: { fields: { ref: string; name: string }[] }[]; validation?: unknown[] }
            if (tools.write_transform) {
                assert.deepEqual(Object.keys(tools), ["write_transform"])
                steps.push("isolated")
                return toolCall("write_transform", { source: "input => String(input)" })
            }
            const currentRef = prompt.transformTargets?.[0]?.fields.find(f => f.name === "state")?.ref
            assert.ok(currentRef)
            assert.ok(tools.plan_workspace && tools.plan_transform && tools.inspect_field && tools.validate_query && tools.propose_workspace)
            assert.ok(!tools.apply_field_dictionary)
            if (!ref) {
                ref = currentRef
                steps.push("plan")
                return toolCall("plan_workspace", { delivery, actions: [{ kind: "update", targetId: "list", aspect: "columns" }] })
            }
            assert.equal(currentRef, ref)
            const modes = await Promise.all([false, true].map(async brief => {
                const projection = await withDeliveryTargets(tools, false, { brief, goal: "edit" })
                assert.deepEqual(Object.keys(projection), Object.keys(tools))
                return (await asSchema(projection.propose_workspace!.inputSchema).jsonSchema).properties?.mode
            }))
            assert.deepEqual(modes[0], modes[1])
            if (!prompt.validation) {
                steps.push("invalid")
                return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                    { type: "component.rename", componentId: "missing", title: "新标题" },
                ] } })
            }
            steps.push("script")
            return toolCall("plan_transform", { targetRef: ref, requirement: instruction, scope: "value", output: "text" })
        },
    }), { transformTickets: tickets })
    const blocks = await assistant.turn(assistantInput({ instruction, current, datasourceIds: [id] }), {
        ...turnOptions, transformProtocol: true, onProposal({ candidate }) {
            assert.equal(candidate.componentId, "list")
            assert.equal(candidate.spec.target, "state")
            steps.push("proposal")
        },
    })
    assert.deepEqual(steps, ["plan", "invalid", "script", "isolated", "proposal"])
    assert.equal(blocks[0]?.kind, "text")
    assert.equal(current.components[0]?.title, "项目")
})

for (const multiple of [false, true]) test(`C16–17 a checkpoint allows isolated mapping and preserves the staged edit, multiple=${multiple}`, async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const rename = { type: "component.rename", componentId: "list", title: "项目状态" }
    const requirements = multiple ? ["翻译状态", "修改标题"] : ["将表格调整为中文状态清单"]
    const delivery = { goal: "edit", requirements: requirements.map(requirement => ({ requirement })) }
    let step = 0, mapped = 0
    const assistant = new WorkspaceAssistant(sources, () => ({
        planEdit(raw, options) { return this.request(raw, options) },
        async request(raw, { tools }) {
            if (tools.apply_field_dictionary) {
                assert.deepEqual(Object.keys(tools), ["apply_field_dictionary"])
                const { results } = raw as { results: { data: { targetRef: string; values: { ref: string }[] } }[] }
                const { targetRef, values } = results[0]!.data
                mapped++
                return toolCall("apply_field_dictionary", { targetRef, mappings: values.map(({ ref }) => ({ ref, label: "已分类" })) })
            }
            assert.doesNotMatch(JSON.stringify(raw), /protected-state|已分类/)
            if (tools.review_delivery) {
                const { expected } = raw as { expected: { taskId: string; possibleRefs: string[] }[] }
                return toolCall("review_delivery", { decision: "deliver", items: expected.map(item =>
                    ({ taskId: item.taskId, status: "completed", refs: item.possibleRefs })) })
            }
            if (++step === 1) return toolCall("propose_workspace", {
                delivery, mode: "operations", candidate: { operations: [rename] }, checkpoint: true,
            })
            const prompt = raw as { checkpoint?: object; scriptContinuation?: string; inspectionTargets: { field: string; targetRef: string }[] }
            assert.ok(prompt.checkpoint)
            assert.ok(tools.inspect_field && tools.propose_workspace && tools.validate_query && tools.describe_workspace)
            assert.ok(!tools.plan_workspace && !tools.plan_transform)
            assert.match(prompt.scriptContinuation!, /check=transform/)
            if (step === 2) return toolCall("inspect_field", {
                targetRef: prompt.inspectionTargets.find(c => c.field === "state")!.targetRef, mode: "distinct",
            })
            assert.equal(step, 3)
            return toolCall("propose_workspace", { mode: "operations", candidate: { operations: [
                rename, { type: "table.columns", componentId: "list", columns: [{ field: "state", label: "分类" }] },
            ] }, targets: [
                { taskId: "t1", kind: "column", componentId: "list", field: "state" },
                ...(multiple ? [{ taskId: "t2", kind: "component", componentId: "list" }] : []),
            ] })
        },
    }), { transformTickets: tickets })
    const input = assistantInput({ current, instruction: requirements.join("，"), datasourceIds: [id] })
    const draft = assertDraft(await assistant.turn(input, { ...turnOptions, transformProtocol: true, onProposal() { assert.fail() } }))
    assert.equal(mapped, 1)
    assert.partialDeepStrictEqual(draft.components[0], { title: rename.title, columns: [
        { field: "state", label: "分类" },
    ] })
    assert.equal(current.components[0]?.title, "项目")
})
