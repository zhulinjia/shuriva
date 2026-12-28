import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { DialogueReferences } from "../../server/ai/dialogue-references.js"
import { openDialogue } from "../../server/ai/dialogue.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { modelDecision } from "../../server/ai/model-decision.js"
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
            columns: [{ field: "cost", label: "成本", width: 180, format: "number", precision: 2, scale: "cents" }],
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

for (const lookup of [false, true])
    test("a saved edit remains actionable " + (lookup ? "after inspecting capabilities" : "in one decision"), async () => {
        const refs = new DialogueReferences()
        const scope = await prepareSources(sources, new Set([sourceId]), new AbortController().signal)
        const ref = openDialogue(refs, turnOptions.session, input(), scope, undefined, initial, initial).finish([
            { kind: "draft", mode: "edit", document: saved },
        ])
        let requests = 0
        const assistant = new WorkspaceAssistant(
            sources,
            () => ({
                async request(raw, options) {
                    requests++
                    assert.partialDeepStrictEqual(raw, { lastSavedEdit: [{ id: "second", change: "updated", fields: ["cost"] }] })
                    const decision = await modelDecision(raw, options, "native")
                    const { tools } = decision
                    assert.ok(options.declareDelivery && options.deferReadDelivery)
                    if (lookup && requests === 1) {
                        const toolName = "list_workspace_capabilities"
                        assert.throws(() =>
                            decision.calls([
                                { toolName, input: { delivery: { goal: "answer", requirements: [{ requirement: "查看" }] } } },
                            ]),
                        )
                        return decision.calls([{ toolName, input: {} }])
                    }
                    assert.match(String(tools.describe_workspace!.description), /可并行读取/)
                    assert.match(String(tools.plan_workspace!.description), /单独调用/)
                    assert.match(String(tools.plan_workspace!.description), /display \{format=.*precision\?=integer.*timeZone\?=.*local/)
                    assert.ok(tools.propose_workspace && tools.validate_query && tools.list_workspace_capabilities)
                    const actions = [
                        {
                            kind: "formatField",
                            targetId: "second",
                            role: "column",
                            field: "cost",
                            display: { format: "number", precision: 3, scale: "cents" },
                        },
                    ]
                    assert.throws(() => decision.calls([{ toolName: "plan_workspace", input: { actions } }]))
                    return decision.calls([
                        {
                            toolName: "plan_workspace",
                            input: {
                                actions,
                                delivery: { goal: "edit", requirements: [{ id: "t1", requirement: "再多一位", proof: "column" }] },
                            },
                        },
                    ])
                },
            }),
            { dialogues: refs, assertSavedEditor: () => saved },
        )
        const blocks = await assistant.turn(input(saved, 2, ref), turnOptions)
        assert.equal(requests, lookup ? 2 : 1)
        const result = blocks.find((b) => b.kind === "draft")!.document
        assert.deepEqual(result.components[0], initial.components[0])
        assert.deepEqual(result.queries, saved.queries)
        assert.partialDeepStrictEqual(result.components[1], {
            columns: [{ field: "cost", label: "成本", width: 180, format: "number", precision: 3, scale: "cents" }],
        })
    })
