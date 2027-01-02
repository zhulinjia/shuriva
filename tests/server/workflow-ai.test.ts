import { nativeQuery, testAccess, readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { test } from "node:test"
import { NotePolicy, type NoteGrant } from "../../server/actions/note-policy.js"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { WorkflowPolicy, type ExportGrant, type RefundGrant, type WorkflowPilot } from "../../server/actions/workflow-policy.js"
import { describeForModel, prepareEditor } from "../../server/ai/candidate-editor.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { actionOperations } from "../../shared/action-operations.js"
import { actionReferenceSchema } from "../../shared/schemas/action-binding.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import {
    fixturePrepareRead, assertClarification, assertDraft, assistantInput, finishDraft, toolCall, turnOptions, unavailableExplanation, type MockContext, proposalDocument, } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const other = randomUUID()
const table = "claims_" + randomUUID()
const query = { id: "records", datasourceId: sourceId, sql: `SELECT serial, summary, memo FROM "${table}"` }
const page = { id: "page", operation: "file.export", version: 1, trigger: { componentId: "items", event: "pageSubmit" } } as const
const refund = { id: "request", operation: "refund.request", version: 1, trigger: { componentId: "items", event: "rowSubmit" } } as const
const note = { ...refund, id: "note", operation: "support.note.update" }
const candidate = {
    version: 3, title: "售后", queries: [query],
    components: [{ type: "table", id: "items", queryId: "records", title: "记录" }],
    actions: [page, refund, note],
}
const inspect = (id = sourceId) => toolCall("list_workspace_capabilities", { sourceId: id, category: "action" })
const fields = (id = sourceId, cursor = 0) => toolCall("describe_dataset", { sourceId: id, tableName: table, cursor })
const signal = new AbortController().signal
const revoked = { reason: "ai_source_scope_changed" }

function fixture(warnings: { code: string; message: string }[] = []) {
    const resourceId = randomUUID()
    const preferences = emptyDatasourcePreferences()
    const tables = [{ name: table, kind: "table" as const, columns: [
            { name: "serial", type: "integer", nullable: false, primaryKeyPosition: 1 },
            { name: "summary", type: "text" }, { name: "memo", type: "text" },
            { name: "rev", type: "integer", nullable: false }, { name: "stage", type: "text" },
            ...Array.from({ length: 36 }, (_, i) => ({ name: "field" + i, type: "text" })),
        ] }]
    preferences.access = testAccess(tables)
    const sources = {
        prepareRead: fixturePrepareRead,
        getPublic: (id: string) => ({ id, name: "服务", engine: "postgresql" as const }),
        describe: async () => ({ preferences, warnings, tables }),
        isScopeCurrent: () => true,
    }
    const requireSource = (id: string) => ({ ...sources.getPublic(id), config: {
        host: "127.0.0.1", port: 5432, schema: "public", ssl: false, database: "shuriva_note_" + resourceId.replaceAll("-", ""),
        user: "reader", password: "fixture-reader",
    } })
    const storage = { fingerprint: (value: string) => createHash("sha256").update(value).digest("hex") }
    const grant = { sourceId, table, revision: 1, enabled: true }
    const download: ExportGrant = { ...grant, columns: ["summary", "serial"] }
    const request: RefundGrant = { ...grant, keyField: "serial", resourceId }
    const notes: NoteGrant = {
        sourceId, table, resourceId, keyField: "serial", versionField: "rev", noteField: "memo", writer: { user: "writer", password: "fixture-writer" },
        verifier: { user: "verifier", password: "fixture-verifier" }, canReadDiff: true, revision: 1, enabled: true,
    }
    const refunds = { protocol: "idempotent-refund-status-v1" as const, port: 12345, secret: "x".repeat(36), serviceId: randomUUID(), grants: () => [request] }
    const pilot: WorkflowPilot = { reviewer: "local-operator", exports: () => [download], refunds }
    const catalog = new ReadActionCatalog(undefined,
        new NotePolicy({ grants: () => [notes], reviewer: "local-operator" }, requireSource, storage),
        new WorkflowPolicy(pilot, requireSource, storage))

    async function propose(draft: object, calls = [inspect(), fields()], current?: WorkspaceDocument, onDelivery?: () => void) {
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, options) {
                const { tools } = options
                const { results } = context as MockContext
                const serialized = JSON.stringify(context)
                assert.doesNotMatch(serialized, /bindingFingerprint|fixture-|private-stage|127\.0\.0\.1|"port":12345|executionId|idempotencyKey/)
                for (const secret of [resourceId, refunds.secret, refunds.serviceId]) assert.ok(!serialized.includes(secret))
                for (const { operation } of candidate.actions) assert.equal(Object.hasOwn(tools, operation), false)
                if (options.finishMode === "explanation") return unavailableExplanation(context, options)
                const next = calls[results.length]
                if (next) return next
                assert.notEqual(results.at(-1)?.tool, "propose_workspace")
                return toolCall("propose_workspace", { [current ? "replace" : "create"]: proposalDocument(draft) })
            },
        }), { catalog })
        return assistant.turn(assistantInput({
            datasourceIds: [sourceId, other], current,
            instruction: current ? "重新核实操作和列表" : "生成售后列表，可以导出当前页、在测试服务申请退款和修改客服备注",
        }), { ...turnOptions, onStage(stage) { if (stage === "delivery") onDelivery?.() } })
    }
    return { sources, catalog, download, request, preferences, propose }
}

test("registered operation versions and triggers agree with authorized discovery and reject mismatched references", async () => {
    const { catalog, sources } = fixture()
    const scope = await prepareSources(sources, new Set([sourceId]), signal, undefined, catalog)
    const offered = scope.toolSources()[0]?.actions?.filter(a => Object.hasOwn(actionOperations, a.id))
    assert.deepEqual(offered?.map(({ id, version, resultKind }) => ({ id, version, resultKind })),
        Object.values(actionOperations).map(({ id, version, resultKind }) => ({ id, version, resultKind })))
    assert.equal(offered?.length, candidate.actions.length)
    for (const { id, version, event } of Object.values(actionOperations)) {
        const action = candidate.actions.find(item => item.operation === id)
        assert.ok(action)
        assert.equal(action.trigger.event, event)
        assert.equal(actionReferenceSchema.safeParse(action).success, true)
        for (const change of [{ version: version + 1 }, { operation: "not.registered" }, { bindingFingerprint: "a".repeat(64) },
            { trigger: { ...action.trigger, event: event === "rowSubmit" ? "pageSubmit" : "rowSubmit" } }]) {
            assert.equal(actionReferenceSchema.safeParse({ ...action, ...change }).success, false)
        }
    }
})

test("one ordinary table can carry three distinct references without handing execution parameters to the model", async () => {
    const { propose, sources, catalog } = fixture()
    const document = assertDraft(await propose(candidate))
    assert.deepEqual(document.actions?.map((item) => "keyField" in item ? item.keyField : undefined), [undefined, "serial", "serial"])
    assert.equal(new Set(document.actions?.map((item) => item.bindingFingerprint)).size, 3)
    const references = describeForModel(document)
    assert.deepEqual("actions" in references && references.actions, candidate.actions)
    const edit = assertDraft(await propose({ ...references, title: "新标题", queries: [{ id: query.id }] }, [toolCall("describe_workspace", {})], document))
    assert.deepEqual(edit.actions, document.actions)
    const resized = { ...references, queries: [{ ...query, limit: 10 }] }
    assertClarification(await propose(resized, [fields()], document))
    assertClarification(await propose(resized, [inspect()], document))
    assert.deepEqual((assertDraft(await propose(resized, [inspect(), fields()], document))).actions, document.actions)
    const selection = { sourceId, tableName: table }
    const input = assistantInput({ instruction: "编辑", datasourceIds: [sourceId], current: document })
    assert.throws(() => prepareEditor(input.editor, selection), { reason: "ai_binding_unavailable" })
    const restricted = await prepareSources(sources, new Set([sourceId]), signal, selection, catalog)
    assert.deepEqual(restricted.toolSources()[0]?.actions?.map(({ id }) => id), ["schema.describe", "data.query"])
})

test("none of the advertised operations can be dispatched through the model's tool channel", async () => {
    const { propose } = fixture()
    for (const { operation } of candidate.actions) {
        assertClarification(await propose(candidate, [inspect(), toolCall(operation, {})]))
    }
})

async function removalFixture() {
    const { propose, catalog, sources } = fixture()
    const current = assertDraft(await propose({ ...candidate, actions: [page, refund] }))
    const original = structuredClone(current)
    const remove = { type: "action.remove", componentId: refund.trigger.componentId, actionId: refund.id }
    async function plan(actions: object[]) {
        let plans = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, options) {
                const serialized = JSON.stringify(context)
                assert.doesNotMatch(serialized, /bindingFingerprint|fixture-|private-stage|executionId|idempotencyKey/)
                for (const item of original.actions!) assert.ok(!serialized.includes(item.bindingFingerprint))
                if (options.finishMode === "explanation") return unavailableExplanation(context, options)
                const { tools } = options
                plans++
                assert.ok(tools.propose_workspace && tools.describe_workspace)
                for (const action of original.actions!) assert.ok(!Object.hasOwn(tools, action.operation))
                assert.ok(context && typeof context === "object" && "actionBindings" in context)
                assert.deepEqual(context.actionBindings, [page, refund].map(item => ({
                    componentId: item.trigger.componentId, actionId: item.id, operation: item.operation,
                })))
                return toolCall("propose_workspace", { operations: actions })
            },
        }), { catalog })
        const blocks = await assistant.turn(assistantInput({
            current, datasourceIds: [sourceId], instruction: "仅移除申请退款入口，保留导出和列表。",
        }), turnOptions)
        assert.ok(plans > 0)
        assert.deepEqual(current, original)
        assert.equal(blocks.length, 1)
        return blocks[0]!
    }
    return { plan, original, remove }
}

test("a refund removal yields only a draft and preserves the export binding and table verbatim", async () => {
    const { plan, original, remove } = await removalFixture()
    const result = await plan([remove])
    assert.ok(result.kind === "draft" && result.mode === "edit")
    assert.deepEqual(result.document, { ...original, actions: original.actions!.filter(item => item.id === page.id) })
})

test("a mismatched table, unknown action or mixed proposal cannot remove an operation", async () => {
    const { plan, remove } = await removalFixture()
    for (const actions of [
        [{ ...remove, componentId: "other" }],
        [{ ...remove, actionId: "absent" }],
        [remove, { ...remove, actionId: page.id }],
        [{ type: "component.update", componentId: remove.componentId, changes: { title: "改名" } }, remove],
        [{ ...remove, operation: page.operation }],
    ]) assert.equal((await plan(actions)).kind, "question")
})

test("editing a separate selected source hides the original action bindings and preserves them even after revocation", async () => {
    const { sources, catalog, propose, request } = fixture()
    const current = assertDraft(await propose(candidate))
    current.queries.push({ ...nativeQuery(other, `SELECT summary FROM "${table}"`, table, ["summary"], { id: "second" }) })
    current.components.push({ type: "table", id: "other", queryId: "second", title: "独立列表" })
    request.enabled = false
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results, current } = context as MockContext & { current: boolean }
            if (!current) return results.length ? { kind: "finish", blocks: [{ kind: "evidence", ref: results[0]!.ref }] } : fields(other)
            const serialized = JSON.stringify(context)
            assert.ok(!serialized.includes(sourceId))
            assert.doesNotMatch(serialized, /bindingFingerprint|file\.export|refund\.request|support\.note\.update|memo|serial/)
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) return toolCall("propose_workspace", { operations: [{ type: "component.update", componentId: "other", changes: { title: "新标题" } }] })
            return finishDraft(results[1]!.ref)
        },
    }), { catalog })
    const input = assistantInput({ instruction: "查看另一个来源", datasourceIds: [sourceId, other] })
    const [first] = await assistant.turn(input, turnOptions)
    assert.ok(first?.kind === "evidence" && first.objectRef)
    const edit = assistantInput({ instruction: "改独立列表标题", datasourceIds: input.datasourceIds, current })
    const [block] = await assistant.turn({ ...edit, continuation: { objectRef: first.objectRef } }, turnOptions)
    assert.ok(block?.kind === "draft" && block.document.version === 3)
    assert.deepEqual(block.document.actions, current.actions)
    assert.deepEqual(block.document.queries, current.queries)
    assert.equal(block.document.components[1]?.title, "新标题")
})

test("new actions require their own source's catalog and the observed columns, even when the old query already projects them", async () => {
    const { propose } = fixture()
    const current = assertDraft(await propose({ ...candidate, actions: [] }, [fields()]))
    for (const action of [page, refund]) {
        const draft = { ...candidate, actions: [action] }
        for (const calls of [[fields()], [inspect()], [inspect(other), fields()], [inspect(), fields(other)],
            [toolCall("list_workspace_capabilities", { category: "query" }), fields()]]) {
            assertClarification(await propose(draft, calls, current))
        }
        assertClarification(await propose({ ...draft, actions: [action, { ...action, id: "second" }] }))
        for (const extra of [{ keyField: "serial" }, { key: 12 }, { url: "https://example.invalid" },
            { bindingFingerprint: "b".repeat(64) }, { version: 2 }, { label: "已退款" }]) {
            assertClarification(await propose({ ...draft, actions: [{ ...action, ...extra }] }))
        }
    }
    assertClarification(await propose({ ...candidate, actions: [{ ...page, trigger: refund.trigger }] }))
    assertClarification(await propose({ ...candidate, actions: [{ ...refund, trigger: page.trigger }] }))
    assertClarification(await propose({ ...candidate, actions: [page], queries: [{ ...query, sql: `SELECT memo FROM "${table}"` }] }))
    assertClarification(await propose({ ...candidate, actions: [refund], queries: [{ ...query, sql: `SELECT summary FROM "${table}"` }] }))
    assertClarification(await propose({ ...candidate, queries: [{ ...query, datasourceId: other }] }, [inspect(), fields(other)]))
})

test("export only needs the authorized projection, and refund cannot borrow the export's observed fields", async () => {
    const { propose, download, preferences, sources, catalog } = fixture()
    download.columns = ["summary", "field35"]
    const current = assertDraft(await propose({ ...candidate, actions: [] }))
    const draft = { ...candidate, actions: [page], queries: [{ id: query.id }] }
    assertDraft(await propose(draft, [inspect(), fields(sourceId, 1)], current))
    assertClarification(await propose({ ...draft, actions: [page, refund] }, [inspect(), fields(sourceId, 1)], current))
    preferences.access = { version: 3, tables: [{ name: table, columns: [readableField("memo")] }] }
    const scope = await prepareSources(sources, new Set([sourceId]), signal, undefined, catalog)
    assert.doesNotMatch(JSON.stringify(scope.toolSources()), /summary|serial|field35|file\.export|refund\.request|support\.note\.update/)
})

test("each grant is checked again at delivery and a changed binding needs fresh evidence", async () => {
    for (const name of ["download", "request"] as const) {
        const f = fixture()
        const current = assertDraft(await f.propose(candidate))
        const grant = f[name]
        grant.revision++
        assertClarification(await f.propose(candidate, [fields()], current))
        assertClarification(await f.propose(candidate, [inspect()], current))
        const renewed = assertDraft(await f.propose(candidate, [inspect(), fields()], current))
        const changed = renewed.actions?.filter((item, index) => item.bindingFingerprint !== current.actions?.[index]?.bindingFingerprint)
        assert.deepEqual(changed?.map((item) => item.operation), [name === "download" ? page.operation : refund.operation])
        await assert.rejects(f.propose(candidate, [inspect(), fields()], renewed, () => { grant.enabled = false }), revoked)
        assert.ok(assertClarification(await f.propose(candidate, [], renewed)).blocked)
        assertClarification(await f.propose(candidate))
    }
})

test("a whole-document edit exposes authorized SQL parameters but preserves private action bindings", async () => {
    const { sources, catalog } = fixture()
    const scoped = nativeQuery(sourceId, query.sql + " WHERE stage = :stage", table, ["serial", "summary", "memo"],
        { id: query.id, identity: "serial", parameters: { stage: "defined-stage" } })
    const { tables, preferences } = await sources.describe()
    const actions = [page, refund].map((ref) => catalog.bind(ref, scoped, tables, preferences.access))
    const current = workspaceDocumentSchema.parse({ ...candidate, queries: [scoped], actions })
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            assert.partialDeepStrictEqual(context, { queries: [{ id: query.id, sql: scoped.sql, parameters: scoped.parameters }] })
            const payload = JSON.stringify(context)
            assert.doesNotMatch(payload, /private-stage|bindingFingerprint|fixture-|executionId|idempotencyKey/)
            for (const action of actions) assert.ok(!payload.includes(action.bindingFingerprint))
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) {
                return toolCall("propose_workspace", { replace: proposalDocument({ ...results[0]!.data as object, title: "新标题", queries: [{ id: query.id }] }) })
            }
            return finishDraft(results[1]!.ref)
        },
    }), { catalog })
    const [edit] = await assistant.turn(assistantInput({ instruction: "改标题", datasourceIds: [sourceId], current }), turnOptions)
    assert.ok(edit?.kind === "draft")
    assert.deepEqual(edit.document, { ...current, title: "新标题" })
})

test("evidence paging reuses the configured catalog and rejects pages after an action grant changes", async () => {
    const { sources, catalog, download } = fixture()
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as MockContext
            return results.length ? { kind: "finish", blocks: [{ kind: "evidence", ref: results[0]!.ref }] } : fields()
        },
    }), { catalog })
    const [first] = await assistant.turn(assistantInput({ instruction: "查看结构", datasourceIds: [sourceId] }), turnOptions)
    assert.ok(first?.kind === "evidence" && first.pageRef)
    const next = () => assistant.evidencePage(turnOptions.session, first.pageRef!, signal, () => true)
    assert.equal((await next()).rows[0]?.cells[0], "field35")
    download.enabled = false
    await assert.rejects(next(), revoked)
})

test("partial metadata suppresses all saved operations even when read tools can still describe the table", async () => {
    for (const code of ["comments_omitted", "relations_incomplete", "relations_outside_scope"]) {
        const { sources, catalog, propose } = fixture([{ code, message: "private metadata warning" }])
        const scope = await prepareSources(sources, new Set([sourceId]), signal, undefined, catalog)
        const serialized = JSON.stringify(scope.toolSources())
        assert.match(serialized, /data\.query/)
        assert.doesNotMatch(serialized, /private metadata warning|file\.export|refund\.request|support\.note\.update/)
        assertClarification(await propose(candidate))
    }
})

test("a stale action grant with unrecognized attributes cannot supply new operations", async () => {
    const { request, download, sources, catalog } = fixture()
    Object.assign(download, { scope: { field: "field35", value: "private-stage" } })
    Object.assign(request, { scope: "all" })
    const scope = await prepareSources(sources, new Set([sourceId]), signal, undefined, catalog)
    assert.doesNotMatch(JSON.stringify(scope.toolSources()), /file\.export|refund\.request|private-stage/)
})
