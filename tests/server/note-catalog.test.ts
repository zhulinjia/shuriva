import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { test } from "node:test"
import { NotePolicy, type NoteGrant } from "../../server/actions/note-policy.js"
import { ReadActionCatalog } from "../../server/actions/read-catalog.js"
import { describeForModel } from "../../server/ai/candidate-editor.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { triggerQuery } from "../../server/actions/bindings.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import {
    fixturePrepareRead, assertClarification, assistantInput, finishDraft, toolCall, turnOptions, unavailableExplanation, type MockContext, proposalDocument, } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const resourceId = randomUUID()
const source = { id: sourceId, name: "服务", engine: "postgresql" as const }
const config = { host: "127.0.0.1", port: 5432, schema: "public", ssl: false,
    database: "shuriva_note_" + resourceId.replaceAll("-", ""), user: "reader", password: "fixture-reader" }
const query = { id: "ticket", datasourceId: sourceId, sql: "SELECT pk, memo FROM tickets" }
const candidate = {
    version: 3, title: "售后", queries: [query],
    components: [{ type: "table", id: "items", queryId: "ticket", title: "查询" }],
    actions: [{ id: "update", operation: "support.note.update", version: 1, trigger: { componentId: "items", event: "rowSubmit" } }],
}

async function propose(mode: "ok" | "revoke" | "hidden" | "noFields" | "noCatalog" | "forged" | "disabled", current?: WorkspaceDocument) {
    const grant: NoteGrant = {
        sourceId, resourceId, table: "tickets", keyField: "pk", versionField: "rev", noteField: "memo", writer: { user: "note_writer", password: "fixture-writer" },
        verifier: { user: "note_verifier", password: "fixture-verifier" }, enabled: mode !== "disabled", canReadDiff: true, revision: current ? 2 : 1,
    }
    const policy = new NotePolicy({ grants: () => [grant], reviewer: "local-operator" }, () => ({ ...source, config }), {
        fingerprint: (value) => createHash("sha256").update(value).digest("hex"),
    })
    const preferences = emptyDatasourcePreferences()
    preferences.access = { version: 3, tables: [{ name: "tickets",
        columns: ["pk", "memo", "rev", "stage"].filter(name => mode !== "hidden" || name !== "memo").map(readableField) }] }
    const sources = {
        prepareRead: fixturePrepareRead,
        getPublic: () => source, isScopeCurrent: () => true,
        describe: async () => ({ preferences, warnings: [], tables: [{ name: "tickets", kind: "table" as const, columns: [
            { name: "pk", type: "integer", nullable: false, primaryKeyPosition: 1 }, { name: "rev", type: "integer", nullable: false },
            { name: "memo", type: "text" }, { name: "stage", type: "text" },
        ] }] }),
    }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            const { tools } = options
            const { results } = context as MockContext
            assert.doesNotMatch(JSON.stringify(context), /bindingFingerprint|fixture-writer|fixture-verifier|allowed-state|fixture-reader/)
            if (options.finishMode === "explanation") {
                assert.doesNotMatch(JSON.stringify(context), /support\.note\.update|memo|tickets|fixture-|SELECT/)
                return unavailableExplanation(context, options)
            }
            if (mode === "disabled") {
                assert.doesNotMatch(JSON.stringify(context), /support\.note\.update|bindingFingerprint/)
                assert.partialDeepStrictEqual(context, { standaloneOnly: true })
                assert.equal(tools.propose_workspace, undefined)
                assert.equal(tools.describe_workspace, undefined)
                return toolCall("propose_workspace", { replace: proposalDocument(candidate) })
            }
            if (current) {
                assert.deepEqual((context as { rebind?: string[] }).rebind, ["items"])
                if (!results.length) return toolCall("describe_workspace", {})
            }
            if (!results.some((item) => item.tool === "list_workspace_capabilities") && mode !== "noCatalog") return toolCall("list_workspace_capabilities", { sourceId, category: "action" })
            if (mode === "hidden") assert.doesNotMatch(JSON.stringify(results), /support\.note\.update|memo/)
            if (mode !== "noFields" && !results.some((item) => item.tool === "describe_dataset")) {
                return toolCall("describe_dataset", { sourceId, tableName: "tickets" })
            }
            const last = results.at(-1)
            if (last?.tool === "propose_workspace") {
                assert.equal(mode, "revoke")
                grant.enabled = false
                return finishDraft(last.ref)
            }
            const draft = mode === "forged" ? { ...candidate, actions: [{ ...candidate.actions[0], keyField: "pk" }] } : candidate
            return toolCall("propose_workspace", {
                [current ? "replace" : "create"]: proposalDocument(draft), ...(mode === "revoke" && { followUp: true }),
            })
        },
    }), { catalog: new ReadActionCatalog(undefined, policy) })
    return assistant.turn(assistantInput({ datasourceIds: [sourceId], current, instruction: current ? "重新绑定客服备注" : "创建售后列表，可修改客服备注" }), turnOptions)
}

test("a new note action requires both observed capability and field evidence, without exposing execution details", async () => {
    const [draft] = await propose("ok")
    assert.ok(draft?.kind === "draft" && draft.document.version === 3)
    const binding = draft.document.actions?.[0]
    assert.ok(binding?.operation === "support.note.update" && binding.keyField === "pk")
    const scoped = structuredClone(draft.document)
    const table = scoped.components.find(item => item.type === "table")
    assert.ok(table)
    table.period = { field: "day", range: { type: "calendar", unit: "day" } }
    assert.equal(workspaceDocumentSchema.safeParse(scoped).success, false)
    assert.throws(() => triggerQuery(scoped, binding), { reason: "action_unavailable" })
    assert.doesNotMatch(JSON.stringify(describeForModel(draft.document)), /bindingFingerprint|allowed-state|fixture-writer/)
    for (const mode of ["noFields", "noCatalog", "hidden", "forged"] as const) {
        assertClarification(await propose(mode))
    }
})

test("revoking the grant at the last model step prevents stale action delivery", async () => {
    await assert.rejects(propose("revoke"), { reason: "ai_source_scope_changed" })
})

test("renewed permission needs a new reviewed binding, with fresh capabilities and fields", async () => {
    const [old] = await propose("ok")
    assert.ok(old?.kind === "draft" && old.document.version === 3)
    const fingerprint = old.document.actions![0]!.bindingFingerprint
    assert.ok(assertClarification(await propose("disabled", old.document)).blocked)
    assertClarification(await propose("noCatalog", old.document))
    assertClarification(await propose("noFields", old.document))
    const [edit] = await propose("ok", old.document)
    assert.ok(edit?.kind === "draft" && edit.mode === "edit" && edit.document.version === 3)
    assert.notEqual(edit.document.actions![0]!.bindingFingerprint, fingerprint)
    assert.equal(old.document.actions![0]!.bindingFingerprint, fingerprint)
})
