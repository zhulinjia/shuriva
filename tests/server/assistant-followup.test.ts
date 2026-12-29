import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { planningContext } from "../../server/ai/planning-context.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { modelDecision } from "../../server/ai/model-decision.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"
import { hundredthDisplay } from "../fixtures/transform-example.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { assistantInput, fixtureSchema, fixturePrepareRead, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID(),
    workspaceId = randomUUID(),
    conversationId = randomUUID()
const sources = {
    getPublic: () => ({ id: sourceId, name: "演示", engine: "sqlite" as const }),
    describe: async () =>
        fixtureSchema({
            warnings: [],
            tables: [
                {
                    name: "sample",
                    columns: [
                        { name: "cost", type: "REAL" },
                        { name: "units", type: "INTEGER" },
                    ],
                },
            ],
        }),
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
}
const initial = workspaceDocumentSchema.parse({
    version: 2,
    title: "项目",
    queries: [
        {
            id: "q",
            datasourceId: sourceId,
            operation: queryOperation,
            table: "sample",
            fields: ["cost", "units"],
            sql: "SELECT cost,units FROM sample",
        },
    ],
    components: ["first", "second"].map((id) => ({ type: "table", id, title: id, queryId: "q" })),
})
const saved = workspaceDocumentSchema.parse({
    ...initial,
    components: [
        initial.components[0],
        {
            ...initial.components[1],
            columns: [{ field: "cost", label: "成本", width: 180 }],
        },
    ],
})
function input(document = initial, revision = 1, dialogueRef?: string) {
    return {
        ...assistantInput({
            current: document,
            instruction: revision === 1 ? "调整第二个表的成本精度" : "再多一位",
            datasourceIds: [sourceId],
        }),
        conversationId,
        dialogueRef,
        editor: { kind: "saved" as const, workspaceId, revision, document, localRevision: 0 },
    }
}

test("C39 large saved edits retain all authorized positions in a bounded index, never raw private values", async t => {
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([sourceId]), t.signal)
    for (const [count, size] of [[8, 1], [9, 1], [8, 210], [40, 220]] as const) {
        const before = workspaceDocumentSchema.parse({ ...initial, components: Array.from({ length: count }, (_, i) =>
            ({ ...initial.components[0], id: "表".repeat(size) + i, columns: [{ field: "cost", hint: "private-caption" }] })) })
        const after = workspaceDocumentSchema.parse({ ...before, components: before.components.map(c => ({
            ...c, columns: [{ field: "cost", hint: "private-caption", label: "成本" }],
        })) })
        const session = turnOptions.session
        const ref = openDialogue(refs, session, input(before), scope, undefined, before, before)
            .finish([{ kind: "draft", mode: "edit", document: after }])
        const turn = input(after, 2, ref)
        const edit = openDialogue(refs, session, turn, scope, undefined, after, after).verifiedEdit
        assert.ok(edit)
        assert.doesNotMatch(JSON.stringify(edit), /private-caption|cost|表|SELECT/)
        const result = planningContext(after, turn.editor, after, edit).lastSavedEdit
        assert.ok(result && Buffer.byteLength(JSON.stringify(result)) <= 1536)
        if (count === 8 && size === 1) {
            assert.ok(Array.isArray(result) && result.length === count)
        } else {
            assert.ok(!Array.isArray(result))
            assert.equal(result.total, count)
            assert.deepEqual(result.componentIndexes.updated, after.components.map((_, index) => index))
            assert.ok("fieldIndexes" in result)
            assert.deepEqual(result.fieldIndexes[count - 1], [0])
            assert.doesNotMatch(JSON.stringify(result), /private-caption|cost|表|SELECT/)
        }
        const reduced = { ...after, components: after.components.slice(1) }
        assert.equal(planningContext(reduced, turn.editor, after, edit).lastSavedEdit, undefined)
        assert.equal(openDialogue(refs, session, input(after, 3, ref), scope, undefined, after, after).verifiedEdit, undefined)
    }
})

test("only a verified consecutive save restores public edit positions without a browser hint", async (t) => {
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([sourceId]), t.signal)
    const session = turnOptions.session
    const finish = (privateContext = false, before = initial) =>
        openDialogue(refs, session, input(), scope, undefined, before, initial).finish(
            [{ kind: "draft", mode: "edit", document: saved }],
            undefined,
            { privateContext },
        )
    const ref = finish()
    assert.ok(ref)
    const edit = refs.read(session, ref).dialogue!.edit
    assert.ok(edit)
    assert.doesNotMatch(JSON.stringify(edit), /cost|second|precision|SELECT/)
    const read = (dialogueRef = ref, revision = 2, doc = saved, persisted = saved, restricted = false) =>
        openDialogue(refs, session, input(doc, revision, dialogueRef), scope, undefined, persisted, doc, restricted).verifiedEdit
    assert.deepEqual(read(), edit)
    assert.equal(read(ref, 3), undefined)
    assert.equal(read(ref, 2, initial), undefined)
    assert.equal(read(ref, 2, saved, initial), undefined)
    assert.equal(read(ref, 2, saved, saved, true), undefined)
    assert.equal(read(finish(true)), undefined)
    assert.equal(read(finish(false, saved)), undefined)
    const scoped = { ...input(saved, 2, ref), editor: { ...input(saved, 2).editor, targetComponentId: "first" } }
    assert.equal(openDialogue(refs, session, scoped, scope, undefined, saved, saved).verifiedEdit, undefined)
})

test("B01–03 a repeated contract in a saved follow-up keeps ordinary plans and isolated script proposals available", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const refs = new DialogueReferences()
    const scope = await prepareSources(sources, new Set([sourceId]), t.signal)
    const ref = openDialogue(refs, turnOptions.session, input(), scope, undefined, initial, initial).finish([
        { kind: "draft", mode: "edit", document: saved },
    ])
    const help = { toolName: "list_workspace_capabilities", input: { contract: "plan.add" } }
    const inspect = { toolName: "describe_dataset", input: { sourceId, tableName: "sample" } }
    for (const script of [false, true]) for (const readTable of [false, true]) {
        const instruction = script ? "第一张表的成本除以一百显示" : "第一张表改名为明细"
        const delivery = { goal: "edit", requirements: [{ requirement: instruction }] }
        const lookups = readTable ? [inspect, help, help] : [help, help]
        let submissions = 0
        let proposals = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            planEdit(raw, options) { return this.request(raw, options) },
            async request(raw, options) {
                const decision = await modelDecision(raw, options, "native")
                const prompt = raw as { purpose?: string; transformTargets: { componentId: string; fields: { name: string; ref: string }[] }[] }
                if (prompt.purpose === "write_transform") {
                    assert.ok(script)
                    assert.deepEqual(Object.keys(decision.tools), ["write_transform"])
                    return decision.calls([{ toolName: "write_transform", input: { source: hundredthDisplay } }])
                }
                assert.ok(options.declareDelivery)
                const next = lookups.shift()
                if (next) return decision.calls([next])
                assert.equal(++submissions, 1)
                assert.partialDeepStrictEqual(raw, { progress: { repeatWouldStop: true } })
                for (const name of ["plan_workspace", "plan_transform", "propose_workspace", help.toolName]) {
                    assert.ok(decision.tools[name], name)
                }
                if (!script) return decision.calls([{ toolName: "plan_workspace", input: {
                    delivery, actions: [{ kind: "rename", targetId: "first", title: "明细" }],
                } }])
                const targetRef = prompt.transformTargets.find(t => t.componentId === "first")?.fields.find(f => f.name === "cost")?.ref
                assert.ok(targetRef)
                return decision.calls([{ toolName: "plan_transform", input: {
                    delivery, requirement: instruction, scope: "value", output: "text", targetRef,
                } }])
            },
        }), { dialogues: refs, assertSavedEditor: () => saved, transformTickets: tickets })
        const blocks = await assistant.turn({ ...input(saved, 2, ref), instruction }, {
            ...turnOptions, transformProtocol: true, onProposal() { proposals++ },
        })
        assert.equal(submissions, 1)
        assert.equal(proposals, Number(script))
        const draft = blocks.find(b => b.kind === "draft")
        if (script) assert.equal(draft, undefined)
        else assert.deepEqual(draft?.document, { ...saved, components: [{ ...saved.components[0], title: "明细" }, saved.components[1]] })
    }
})
