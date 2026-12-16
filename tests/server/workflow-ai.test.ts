import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { test } from "node:test"
import { NotePolicy, type NoteGrant } from "../../server/actions/note-policy.js"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { WorkflowPolicy, type ExportGrant, type RefundGrant, type WorkflowPilot } from "../../server/actions/workflow-policy.js"
import { describeForModel, prepareEditor } from "../../server/ai/candidates.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { querySchema, workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const other = randomUUID()
const table = "claims_" + randomUUID()
const query = { id: "records", datasourceId: sourceId, table, fields: ["serial", "summary", "memo"] }
const page = { id: "page", operation: "file.export", version: 1, trigger: { componentId: "items", event: "pageSubmit" } } as const
const refund = { id: "request", operation: "refund.request", version: 1, trigger: { componentId: "items", event: "rowSubmit" } } as const
const note = { ...refund, id: "note", operation: "support.note.update" }
const candidate = {
    version: 2, title: "售后", queries: [query],
    components: [{ type: "table", id: "items", queryId: "records", title: "记录" }],
    actions: [page, refund, note],
}
const inspect = (id = sourceId) => toolCall("list_workspace_capabilities", { sourceId: id, category: "action" })
const fields = (id = sourceId, cursor = 0) => toolCall("describe_dataset", { sourceId: id, tableName: table, cursor })
const signal = new AbortController().signal
const invalid = { reason: "ai_invalid_workspace" }
const revoked = { reason: "ai_source_scope_changed" }

function fixture(warnings: { code: string; message: string }[] = []) {
    const resourceId = randomUUID()
    const preferences = emptyDatasourcePreferences()
    const sources = {
        getPublic: (id: string) => ({ id, name: "服务", engine: "postgresql" as const }),
        describe: async () => ({ preferences, warnings, tables: [{ name: table, kind: "table" as const, columns: [
            { name: "serial", type: "integer", nullable: false, primaryKeyPosition: 1 },
            { name: "summary", type: "text" }, { name: "memo", type: "text" },
            { name: "rev", type: "integer", nullable: false }, { name: "stage", type: "text" },
            ...Array.from({ length: 36 }, (_, i) => ({ name: "field" + i, type: "text" })),
        ] }] }),
        isScopeCurrent: () => true,
    }
    const requireSource = (id: string) => ({ ...sources.getPublic(id), config: {
        host: "127.0.0.1", port: 5432, schema: "public", ssl: false, database: "shuriva_note_" + resourceId.replaceAll("-", ""),
        user: "reader", password: "fixture-reader",
    } })
    const storage = { fingerprint: (value: string) => createHash("sha256").update(value).digest("hex") }
    const grant = { sourceId, table, scope: "all" as const, revision: 1, enabled: true }
    const download: ExportGrant = { ...grant, columns: ["summary", "serial"] }
    const request: RefundGrant = { ...grant, keyField: "serial", resourceId }
    const notes: NoteGrant = {
        sourceId, table, resourceId, keyField: "serial", versionField: "rev", noteField: "memo", scopeField: "stage",
        scopeValue: "private-stage", writer: { user: "writer", password: "fixture-writer" },
        verifier: { user: "verifier", password: "fixture-verifier" }, canReadDiff: true, revision: 1, enabled: true,
    }
    const refunds = { protocol: "idempotent-refund-status-v1" as const, port: 12345, secret: "x".repeat(36), serviceId: randomUUID(), grants: () => [request] }
    const pilot: WorkflowPilot = { reviewer: "local-operator", exports: () => [download], refunds }
    const catalog = new ReadActionCatalog(undefined,
        new NotePolicy({ grants: () => [notes], reviewer: "local-operator" }, requireSource, storage),
        new WorkflowPolicy(pilot, requireSource, storage))

    async function propose(draft: object, calls = [inspect(), fields()], current?: WorkspaceDocument, onFinish?: () => void) {
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context, { tools }) {
                const { results } = context as MockContext
                const serialized = JSON.stringify(context)
                assert.doesNotMatch(serialized, /bindingFingerprint|fixture-|private-stage|127\.0\.0\.1|"port":12345|executionId|idempotencyKey/)
                for (const secret of [resourceId, refunds.secret, refunds.serviceId]) assert.ok(!serialized.includes(secret))
                for (const { operation } of candidate.actions) assert.equal(Object.hasOwn(tools, operation), false)
                const next = calls[results.length]
                if (next) return next
                const last = results.at(-1)
                if (last?.tool === "propose_workspace") {
                    onFinish?.()
                    return finishDraft(last.ref)
                }
                return toolCall("propose_workspace", { mode: current ? "replace" : "create", candidate: draft })
            },
        }), { catalog })
        const [result] = await assistant.turn(assistantInput({
            datasourceIds: [sourceId, other], current,
            instruction: current ? "重新核实操作和列表" : "生成售后列表，可以导出当前页、在测试服务申请退款和修改客服备注",
        }), turnOptions)
        assert.ok(result?.kind === "draft" && result.document.version === 2)
        return result.document
    }
    return { sources, catalog, download, request, preferences, propose }
}

test("one ordinary table can carry three distinct references without handing execution parameters to the model", async () => {
    const { propose, sources, catalog } = fixture()
    const document = await propose(candidate)
    assert.deepEqual(document.actions?.map((item) => "keyField" in item ? item.keyField : undefined), [undefined, "serial", "serial"])
    assert.equal(new Set(document.actions?.map((item) => item.bindingFingerprint)).size, 3)
    const references = describeForModel(document)
    assert.deepEqual("actions" in references && references.actions, candidate.actions)
    const edit = await propose({ ...references, title: "新标题" }, [toolCall("describe_workspace", {})], document)
    assert.deepEqual(edit.actions, document.actions)
    const resized = { ...references, queries: [{ ...query, limit: 10 }] }
    await assert.rejects(propose(resized, [fields()], document), invalid)
    await assert.rejects(propose(resized, [inspect()], document), invalid)
    assert.deepEqual((await propose(resized, [inspect(), fields()], document)).actions, document.actions)
    const selection = { sourceId, tableName: table }
    const input = assistantInput({ instruction: "编辑", datasourceIds: [sourceId], current: document })
    assert.throws(() => prepareEditor(input.editor, selection), { reason: "ai_binding_unavailable" })
    const restricted = await prepareSources(sources, new Set([sourceId]), signal, selection, catalog)
    assert.deepEqual(restricted.toolSources()[0]?.actions?.map(({ id }) => id), ["schema.describe", "data.query"])
})

test("none of the advertised operations can be dispatched through the model's tool channel", async () => {
    const { propose } = fixture()
    for (const { operation } of candidate.actions) {
        await assert.rejects(propose(candidate, [inspect(), toolCall(operation, {})]), { reason: "ai_invalid_tool_call" })
    }
})

async function removalFixture() {
    const { propose, catalog, sources } = fixture()
    const current = await propose({ ...candidate, actions: [page, refund] })
    const original = structuredClone(current)
    const remove = { kind: "removeAction", targetId: refund.trigger.componentId, actionId: refund.id }
    async function plan(actions: object[]) {
        let plans = 0
        const assistant = new WorkspaceAssistant(sources, () => ({
            async planEdit(context, { tools }) {
                plans++
                assert.deepEqual(Object.keys(tools), ["plan_workspace"])
                assert.ok(context && typeof context === "object" && "actionBindings" in context)
                assert.deepEqual(context.actionBindings, [page, refund].map(item => ({
                    targetId: item.trigger.componentId, actionId: item.id, operation: item.operation,
                })))
                const serialized = JSON.stringify(context)
                assert.doesNotMatch(serialized, /bindingFingerprint|fixture-|private-stage|executionId|idempotencyKey/)
                for (const item of original.actions!) assert.ok(!serialized.includes(item.bindingFingerprint))
                return toolCall("plan_workspace", { actions })
            },
            async request() {
                assert.fail("Removing a reference requires neither document regeneration nor a business operation")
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

test("a planned refund removal yields only a draft and preserves the export binding and table verbatim", async () => {
    const { plan, original, remove } = await removalFixture()
    const result = await plan([remove])
    assert.ok(result.kind === "draft" && result.mode === "edit")
    assert.deepEqual(result.document, { ...original, actions: original.actions!.filter(item => item.id === page.id) })
})

test("a mismatched table, unknown action or mixed plan cannot remove an operation", async () => {
    const { plan, remove } = await removalFixture()
    for (const actions of [
        [{ ...remove, targetId: "other" }],
        [{ ...remove, actionId: "absent" }],
        [remove, { ...remove, actionId: page.id }],
        [{ kind: "rename", targetId: remove.targetId, title: "改名" }, remove],
        [{ ...remove, operation: page.operation }],
    ]) assert.equal((await plan(actions)).kind, "question")
})

test("editing a separate selected source hides the original action bindings and preserves them even after revocation", async () => {
    const { sources, catalog, propose, request } = fixture()
    const current = await propose(candidate)
    current.queries.push({ ...current.queries[0]!, id: "second", datasourceId: other, fields: ["summary"] })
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
            if (results.length === 1) return toolCall("propose_workspace", { mode: "operations", candidate: {
                operations: [{ type: "component.rename", componentId: "other", title: "新标题" }],
            } })
            return finishDraft(results[1]!.ref)
        },
    }), { catalog })
    const input = assistantInput({ instruction: "查看另一个来源", datasourceIds: [sourceId, other] })
    const [first] = await assistant.turn(input, turnOptions)
    assert.ok(first?.kind === "evidence" && first.objectRef)
    const edit = assistantInput({ instruction: "改独立列表标题", datasourceIds: input.datasourceIds, current })
    const [block] = await assistant.turn({ ...edit, continuation: { objectRef: first.objectRef } }, turnOptions)
    assert.ok(block?.kind === "draft" && block.document.version === 2)
    assert.deepEqual(block.document.actions, current.actions)
    assert.deepEqual(block.document.queries, current.queries)
    assert.equal(block.document.components[1]?.title, "新标题")
})

test("new actions require their own source's catalog and the observed columns, even when the old query already projects them", async () => {
    const { propose } = fixture()
    const current = await propose({ ...candidate, actions: [] }, [fields()])
    for (const action of [page, refund]) {
        const draft = { ...candidate, actions: [action] }
        for (const calls of [[fields()], [inspect()], [inspect(other), fields()], [inspect(), fields(other)],
            [toolCall("list_workspace_capabilities", { category: "query" }), fields()]]) {
            await assert.rejects(propose(draft, calls, current), invalid)
        }
        await assert.rejects(propose({ ...draft, actions: [action, { ...action, id: "second" }] }), invalid)
        for (const extra of [{ keyField: "serial" }, { key: 12 }, { url: "https://example.invalid" },
            { bindingFingerprint: "b".repeat(64) }, { version: 2 }, { label: "已退款" }]) {
            await assert.rejects(propose({ ...draft, actions: [{ ...action, ...extra }] }), invalid)
        }
    }
    await assert.rejects(propose({ ...candidate, actions: [{ ...page, trigger: refund.trigger }] }), invalid)
    await assert.rejects(propose({ ...candidate, actions: [{ ...refund, trigger: page.trigger }] }), invalid)
    await assert.rejects(propose({ ...candidate, actions: [page], queries: [{ ...query, fields: ["memo"] }] }), invalid)
    await assert.rejects(propose({ ...candidate, actions: [refund], queries: [{ ...query, fields: ["summary"] }] }), invalid)
    await assert.rejects(propose({ ...candidate, queries: [{ ...query, datasourceId: other }] }, [inspect(), fields(other)]), invalid)
})

test("export only needs the authorized projection, and refund cannot borrow the export's observed fields", async () => {
    const { propose, download, preferences, sources, catalog } = fixture()
    download.columns = ["summary", "field35"]
    const current = await propose({ ...candidate, actions: [] })
    const draft = { ...candidate, actions: [page] }
    await propose(draft, [inspect(), fields(sourceId, 1)], current)
    await assert.rejects(propose({ ...draft, actions: [page, refund] }, [inspect(), fields(sourceId, 1)], current), invalid)
    preferences.aiScope = { mode: "selected", tables: [{ name: table, columns: ["memo"] }] }
    const scope = await prepareSources(sources, new Set([sourceId]), signal, undefined, catalog)
    assert.doesNotMatch(JSON.stringify(scope.toolSources()), /summary|serial|field35|file\.export|refund\.request|support\.note\.update/)
})

test("each grant is checked again at delivery and a changed binding needs fresh evidence", async () => {
    for (const name of ["download", "request"] as const) {
        const f = fixture()
        const current = await f.propose(candidate)
        const grant = f[name]
        grant.revision++
        await assert.rejects(f.propose(candidate, [fields()], current), invalid)
        await assert.rejects(f.propose(candidate, [inspect()], current), invalid)
        const renewed = await f.propose(candidate, [inspect(), fields()], current)
        const changed = renewed.actions?.filter((item, index) => item.bindingFingerprint !== current.actions?.[index]?.bindingFingerprint)
        assert.deepEqual(changed?.map((item) => item.operation), [name === "download" ? page.operation : refund.operation])
        await assert.rejects(f.propose(candidate, [inspect(), fields()], renewed, () => { grant.enabled = false }), revoked)
        await assert.rejects(f.propose(candidate, [], renewed), { reason: "ai_binding_unavailable" })
        await assert.rejects(f.propose(candidate), invalid)
    }
})

test("a protected fixed scope survives a whole-document edit without disclosing its operand to the model", async () => {
    const { sources, catalog, download, request } = fixture()
    download.scope = request.scope = { field: "stage", value: "private-stage" }
    const scoped = querySchema.parse({ ...query, fields: [...query.fields, "stage"], filters: [{ ...request.scope, operator: "eq" }] })
    const { tables } = await sources.describe()
    const actions = [page, refund].map((ref) => catalog.bind(ref, scoped, tables))
    const current = workspaceDocumentSchema.parse({ ...candidate, queries: [scoped], actions })
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /private-stage|bindingFingerprint/)
            const { results } = context as MockContext
            if (!results.length) return toolCall("describe_workspace", {})
            if (results.length === 1) {
                return toolCall("propose_workspace", { mode: "replace", candidate: { ...results[0]!.data as object, title: "新标题" } })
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
        await assert.rejects(propose(candidate), invalid)
    }
})

test("a new grant's scope field must be observed this turn even when the projection was retained", async () => {
    const { request, download, sources, catalog } = fixture()
    download.scope = request.scope = { field: "field35", value: "private-stage" }
    const scope = await prepareSources(sources, new Set([sourceId]), signal, undefined, catalog)
    const serialized = JSON.stringify(scope.toolSources())
    assert.match(serialized, /"scopeField":"field35"/)
    assert.doesNotMatch(serialized, /private-stage/)
    const scoped = querySchema.parse({ ...query, fields: [...query.fields, "field35"], filters: [{ ...request.scope, operator: "eq" }] })
    const current = workspaceDocumentSchema.parse({ ...candidate, queries: [scoped], actions: [] })
    async function propose(includeScope: boolean) {
        const calls = [toolCall("describe_workspace", {}), inspect(), fields()]
        if (includeScope) calls.push(fields(sourceId, 40))
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context) {
                assert.doesNotMatch(JSON.stringify(context), /private-stage|bindingFingerprint/)
                const { results } = context as MockContext
                const next = calls[results.length]
                if (next) return next
                if (results.length === calls.length) {
                    return toolCall("propose_workspace", { mode: "replace", candidate: { ...results[0]!.data as object, actions: [page, refund] } })
                }
                return finishDraft(results.at(-1)!.ref)
            },
        }), { catalog })
        return assistant.turn(assistantInput({ instruction: "新增两项操作", datasourceIds: [sourceId], current }), turnOptions)
    }
    await assert.rejects(propose(false), invalid)
    const [edit] = await propose(true)
    assert.ok(edit?.kind === "draft" && edit.document.version === 2)
    assert.equal(edit.document.actions?.length, 2)
})
