import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { prepareEditor } from "../../server/ai/candidate-editor.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import type { WorkspaceModel } from "../../server/ai/workspace-model.js"
import { ServiceError } from "../../server/errors.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import {
    fixtureAccess, fixturePrepareRead, assertClarification, assistantInput, finishDraft, toolCall, turnOptions,
    unavailableExplanation, type MockContext, proposalDocument, } from "../fixtures/assistant-input.js"
import { mixedPrompt, relatedStep, rowsPrompt, rowsProposal } from "../fixtures/related-assistant.js"

const id = randomUUID()
const relationId = randomUUID()
const other = randomUUID()
const task = (current?: WorkspaceDocument) => ({ instruction: rowsPrompt, datasourceIds: [id], current })
const source = (hide = false, from = "member_id") => ({
    getPublic: (sourceId: string) => ({ id: sourceId, name: "关联验收库", engine: "sqlite" as const }),
    describe: async (sourceId: string) => {
        const preferences = emptyDatasourcePreferences()
        if (sourceId === id) preferences.relations = [
            { id: relationId, fromTable: "payments", toTable: "members", mappings: [{ from, to: "id" }], description: "" },
        ]
        preferences.access = fixtureAccess({ members: ["id", "nickname"], payments: ["id", "amount", "state", "paid_at", ...(hide ? [] : ["member_id", "referrer"])] })
        const pk = { name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false }
        return { preferences, warnings: [], tables: [
            { name: "members", kind: "table" as const, columns: [pk, { name: "nickname", type: "TEXT" }] },
            { name: "payments", kind: "table" as const, columns: [{ ...pk }, { name: "member_id", type: "INTEGER" }, { name: "referrer", type: "INTEGER" },
                { name: "amount", type: "INTEGER" }, { name: "state", type: "TEXT" }, { name: "paid_at", type: "DATE" }] },
        ] }
    },
    prepareRead: fixturePrepareRead,
    isScopeCurrent: () => true,
})
const signal = new AbortController().signal
const disabled = new ReadActionCatalog(["schema.describe", "data.query"])

async function generate(instruction = rowsPrompt) {
    const assistant = new WorkspaceAssistant(source(), () => ({
        async request(context) { return relatedStep(context as Parameters<typeof relatedStep>[0]) },
    }))
    const input = assistantInput({ ...task(), instruction })
    const blocks = await assistant.turn(input, turnOptions)
    const draft = blocks.find((item) => item.kind === "draft")
    assert.ok(draft?.mode === "create" && draft.presentation === undefined && draft.document.version === 3, JSON.stringify(blocks))
    return { document: draft.document, blocks }
}

test("related rows require an executable relation in the source's AI scope and an installed reader", async () => {
    const ids = new Set([id, other])
    const scope = await prepareSources(source(), ids, signal)
    assert.deepEqual(scope.toolSources().map((s) => s.actions?.map((action) => action.id)), [
        ["schema.describe", "data.query", "data.relatedRows"], ["schema.describe", "data.query"],
    ])
    assert.throws(() => new ReadActionCatalog(["schema.describe", "data.relatedRows"]))
    const hidden = source()
    const describe = hidden.describe
    hidden.describe = async (sourceId) => {
        const schema = await describe(sourceId)
        schema.preferences.access = fixtureAccess({ members: ["id", "nickname"], payments: ["member_id", "amount"] })
        schema.tables[1]!.columns[0]!.name = "hidden_primary_key"
        return schema
    }
    const restrictedKeys = await prepareSources(hidden, ids, signal)
    assert.equal(restrictedKeys.supports(id, "data.relatedRows"), false)
    assert.doesNotMatch(JSON.stringify(restrictedKeys.bindings.get(id)), /hidden_primary_key/)
    for (const restricted of [
        await prepareSources(source(true), ids, signal),
        await prepareSources(source(), ids, signal, undefined, disabled),
        await prepareSources(source(), ids, signal, { sourceId: id, tableName: "payments" }),
    ]) assert.equal(restricted.supports(id, "data.relatedRows"), false)
    const { document } = await generate()
    const child = document.components[1]!
    assert.ok(child.type === "table" && child.rowsFrom)
    assert.equal(child.rowsFrom.keyField, "id")
    assert.equal(child.rowsFrom.childField, "member_id")
    assert.match(child.rowsFrom.mappingFingerprint, /^[\w-]{43}$/)
    assert.equal(workspaceDocumentSchema.safeParse(rowsProposal(id, relationId)).success, false)
    for (const proposal of [
        { ...document, components: [...document.components, { id: "total", title: "合计", type: "count", queryId: child.queryId }] },
        { ...document, components: [...document.components, { id: "one", title: "详情", type: "detail", queryId: child.queryId }] },
        { ...document, queries: [{ ...document.queries[0], distinct: true }, document.queries[1]] },
        { ...document, queries: [{ ...document.queries[0], groupBy: ["id"] }, document.queries[1]] },
        { ...document, queries: [{ ...document.queries[0], datasourceId: other }, document.queries[1]] },
        { ...document, queries: [{ ...document.queries[0], fields: ["nickname"] }, document.queries[1]] },
    ]) assert.equal(workspaceDocumentSchema.safeParse(proposal).success, false)
})

test("a guessed relation or a forged server mapping cannot stand in for both metadata pages", async () => {
    function propose(candidate: unknown, pages: string[], catalog?: ReadActionCatalog) {
        const assistant = new WorkspaceAssistant(source(), () => ({
            async request(context, options) {
                if (options.finishMode === "explanation") {
                    assert.doesNotMatch(JSON.stringify(context), /mappingFingerprint|childField|member_id|referrer/)
                    return unavailableExplanation(context, options)
                }
                const { results } = context as MockContext
                const page = pages[results.length]
                if (page) return toolCall("describe_dataset", { sourceId: id, tableName: page })
                if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
                return toolCall("propose_workspace", { create: proposalDocument(candidate as object) })
            },
        }), { catalog })
        return assistant.turn(assistantInput(task()), turnOptions)
    }
    const both = ["members", "payments"]
    const { document } = await generate()
    for (const pages of [["members"], ["payments"], []]) assertClarification(await propose(rowsProposal(id, relationId), pages))
    assertClarification(await propose(rowsProposal(id, relationId), both, disabled))
    assertClarification(await propose(rowsProposal(id, randomUUID()), both))
    assertClarification(await propose(document, both))
})

test("editing keeps related evidence, masks snapshots and prevents partial or revoked edits", async () => {
    const { document } = await generate()
    const request = assistantInput(task(document))
    for (const tableName of ["members", "payments"]) {
        assert.throws(() => prepareEditor(request.editor, { sourceId: id, tableName }), ServiceError)
    }
    let calls = 0
    const model = (): WorkspaceModel => ({
        async request(context, options) {
            calls++
            assert.doesNotMatch(JSON.stringify(context), /mappingFingerprint|childField|member_id/)
            if (options.finishMode === "explanation") return unavailableExplanation(context, options)
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            return toolCall("propose_workspace", { replace: proposalDocument({ ...results[0]!.data as object, queries:document.queries.map(({id})=>({id})),title: "调整" }) })
        },
    })
    for (const assistant of [new WorkspaceAssistant(source(true), model), new WorkspaceAssistant(source(), model, { catalog: disabled })]) {
        const [blocked] = await assistant.turn(request, turnOptions)
        assert.equal(blocked?.kind, "question")
    }
    assert.ok(calls >= 2)
    const [block] = await new WorkspaceAssistant(source(), model).turn(request, turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, { ...document, title: "调整" })
})

test("a changed mapping needs its current relation and both fields, including those in visible SQL", async () => {
    const { document } = await generate()

    const input = assistantInput({ ...task(document), instruction: "重新绑定到推荐人" })
    const rebind = (pages: string[], remove: boolean | "delete" = false, rename = false) => new WorkspaceAssistant(source(false, "referrer"), () => ({
        async request(context, options) {
            if (options.finishMode === "explanation") {
                assert.doesNotMatch(JSON.stringify(context), /mappingFingerprint|childField|member_id|referrer/)
                return unavailableExplanation(context, options)
            }
            const { results, rebind } = context as MockContext & { rebind: string[] }
            assert.deepEqual(rebind, ["payments"])
            assert.doesNotMatch(JSON.stringify(context), /mappingFingerprint|childField/)
            if (!results.length) return toolCall("describe_workspace", {})
            const tableName = pages[results.length - 1]
            if (tableName) return toolCall("describe_dataset", { sourceId: id, tableName })
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            const candidate = structuredClone(results[0]!.data) as ReturnType<typeof rowsProposal>
            if (remove === "delete") return toolCall("propose_workspace", { operations:[{type:"component.remove",componentId:candidate.components[1]!.id}] })
            if (remove) delete candidate.components[1]!.rowsFrom
            if (rename) {
                candidate.components[1]!.id = "newList"
            }
            return toolCall("propose_workspace", { replace: proposalDocument({...candidate,queries:candidate.queries.map(({id})=>({id}))}) })
        },
    })).turn(input, turnOptions)
    const both = ["members", "payments"]
    assertClarification(await rebind([]))
    // SELECT id FROM members already supplies one endpoint. The fresh mapping
    // still requires referrer from payments, which neither definition uses.
    assertClarification(await rebind(["members"]))
    const [verified] = await rebind(["payments"])
    assert.ok(verified?.kind === "draft" && verified.document.components[1]?.type === "table")
    assert.equal(verified.document.components[1].rowsFrom?.childField, "referrer")
    assertClarification(await rebind(both, true))
    assertClarification(await rebind(both, true, true))
    assertClarification(await rebind(["members"], false, true))
    assert.ok((await rebind(both, false, true))[0]?.kind === "draft")
    const [deleted] = await rebind(both, "delete")
    assert.ok(deleted?.kind === "draft" && deleted.document.queries.length === 1)
    // A pre-existing independent list must survive removal without becoming a new unbound read.
    document.queries.push({ ...document.queries[1]!, id: "independent" })
    document.components.push({ id: "unrelated", type: "table", queryId: "independent", title: "独立列表" })
    const [retained] = await rebind(both, "delete")
    assert.ok(retained?.kind === "draft" && retained.document.queries[1]?.id === "independent")
    const [block] = await rebind(both)
    assert.ok(block?.kind === "draft" && block.document.version === 3)
    const changed = block.document.components[1]
    const old = document.components[1]
    assert.ok(changed?.type === "table" && old?.type === "table")
    assert.equal(changed.rowsFrom?.childField, "referrer")
    assert.equal(old.rowsFrom?.childField, "member_id")
    assert.notEqual(changed.rowsFrom?.mappingFingerprint, old.rowsFrom?.mappingFingerprint)
})

test("a mixed request delivers a saveable read and lists all three unavailable actions", async () => {
    const { blocks, document } = await generate(mixedPrompt)
    const text = blocks.find((item) => item.kind === "text")
    assert.match(text?.text ?? "", /修改备注.*导出名单.*申请退款.*未开放/)
    assert.equal(document.queries.length, 1)
    assert.equal(document.components[0]?.type, "table")
    assert.equal("actions" in document, false)
})
