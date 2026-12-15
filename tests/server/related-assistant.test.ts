import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { prepareEditor } from "../../server/ai/candidates.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"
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
        if (hide) preferences.aiScope = { mode: "selected", tables: [
            { name: "members", columns: ["id", "nickname"] },
            { name: "payments", columns: ["id", "amount", "state", "paid_at"] },
        ] }
        const pk = { name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false }
        return { preferences, warnings: [], tables: [
            { name: "members", kind: "table" as const, columns: [pk, { name: "nickname", type: "TEXT" }] },
            { name: "payments", kind: "table" as const, columns: [pk, { name: "member_id", type: "INTEGER" }, { name: "referrer", type: "INTEGER" },
                { name: "amount", type: "INTEGER" }, { name: "state", type: "TEXT" }, { name: "paid_at", type: "DATE" }] },
        ] }
    },
    isScopeCurrent: () => true,
})
const signal = new AbortController().signal
const disabled = new ReadActionCatalog(["schema.describe", "data.query"])

async function generate(instruction = rowsPrompt) {
    const assistant = new WorkspaceAssistant(source(), () => ({
        async request(context) { return relatedStep(context as Parameters<typeof relatedStep>[0]) },
    }))
    const blocks = await assistant.turn(assistantInput({ ...task(), instruction }), turnOptions)
    const draft = blocks.find((item) => item.kind === "draft")
    assert.ok(draft?.presentation === "live" && draft.document.version === 2)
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
        schema.preferences.aiScope = { mode: "selected", tables: [
            { name: "members", columns: ["id", "nickname"] },
            { name: "payments", columns: ["member_id", "amount"] },
        ] }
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
            async request(context) {
                const { results } = context as MockContext
                const page = pages[results.length]
                if (page) return toolCall("describe_dataset", { sourceId: id, tableName: page })
                if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
                return toolCall("propose_workspace", { mode: "create", candidate })
            },
        }), { catalog })
        return assistant.turn(assistantInput(task()), turnOptions)
    }
    const both = ["members", "payments"]
    const { document } = await generate()
    for (const pages of [["members"], ["payments"], []]) await assert.rejects(propose(rowsProposal(id, relationId), pages), ServiceError)
    await assert.rejects(propose(rowsProposal(id, relationId), both, disabled), ServiceError)
    await assert.rejects(propose(rowsProposal(id, randomUUID()), both), ServiceError)
    await assert.rejects(propose(document, both), ServiceError)
})

test("editing keeps related evidence, masks snapshots and prevents partial or revoked edits", async () => {
    const { document } = await generate()
    const request = assistantInput(task(document))
    for (const tableName of ["members", "payments"]) {
        assert.throws(() => prepareEditor(request.editor, { sourceId: id, tableName }), ServiceError)
    }
    let calls = 0
    const model = () => ({
        async request(context: unknown) {
            calls++
            assert.doesNotMatch(JSON.stringify(context), /mappingFingerprint|childField|member_id/)
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            return toolCall("propose_workspace", { mode: "replace", candidate: { ...results[0]!.data as object, title: "调整" } })
        },
    })
    await assert.rejects(new WorkspaceAssistant(source(true), model).turn(request, turnOptions), ServiceError)
    await assert.rejects(new WorkspaceAssistant(source(), model, { catalog: disabled }).turn(request, turnOptions), ServiceError)
    assert.equal(calls, 0)
    const [block] = await new WorkspaceAssistant(source(), model).turn(request, turnOptions)
    assert.ok(block?.kind === "draft")
    assert.deepEqual(block.document, { ...document, title: "调整" })
})

test("a changed mapping needs fresh evidence from both endpoints and cannot degrade to an unrestricted list", async () => {
    const { document } = await generate()
    document.queries[1]!.filters = []
    const input = assistantInput({ ...task(document), instruction: "重新绑定到推荐人" })
    const rebind = (pages: string[], remove: boolean | "delete" = false, rename = false) => new WorkspaceAssistant(source(false, "referrer"), () => ({
        async request(context) {
            const { results, rebind } = context as MockContext & { rebind: string[] }
            assert.deepEqual(rebind, ["payments"])
            assert.doesNotMatch(JSON.stringify(context), /mappingFingerprint|childField/)
            if (!results.length) return toolCall("describe_workspace", {})
            const tableName = pages[results.length - 1]
            if (tableName) return toolCall("describe_dataset", { sourceId: id, tableName })
            if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
            const candidate = structuredClone(results[0]!.data) as ReturnType<typeof rowsProposal>
            if (remove === "delete") {
                candidate.components.splice(1, 1)
                candidate.queries.splice(1, 1)
            } else if (remove) delete candidate.components[1]!.rowsFrom
            if (rename) {
                candidate.components[1]!.id = "newList"
                candidate.components[1]!.queryId = "newQuery"
                candidate.queries[1]!.id = "newQuery"
            }
            return toolCall("propose_workspace", { mode: "replace", candidate })
        },
    })).turn(input, turnOptions)
    const both = ["members", "payments"]
    await assert.rejects(rebind([]), ServiceError)
    await assert.rejects(rebind(["payments"]), ServiceError)
    await assert.rejects(rebind(both, true), ServiceError)
    await assert.rejects(rebind(both, true, true), ServiceError)
    await assert.rejects(rebind(["payments"], false, true), ServiceError)
    assert.ok((await rebind(both, false, true))[0]?.kind === "draft")
    const [deleted] = await rebind(both, "delete")
    assert.ok(deleted?.kind === "draft" && deleted.document.queries.length === 1)
    // A pre-existing independent list must survive removal without becoming a new unbound read.
    document.queries.push({ ...document.queries[1]!, id: "independent" })
    document.components.push({ id: "unrelated", type: "table", queryId: "independent", title: "独立列表" })
    const [retained] = await rebind(both, "delete")
    assert.ok(retained?.kind === "draft" && retained.document.queries[1]?.id === "independent")
    const [block] = await rebind(both)
    assert.ok(block?.kind === "draft" && block.document.version === 2)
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
