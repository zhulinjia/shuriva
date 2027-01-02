import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import test from "node:test"
import { resolveQueryTable } from "../../server/datasources/query-binding.js"
import { WorkspaceStore } from "../../server/workspaces/store.js"
import { transformFingerprint } from "../../server/workspaces/transform-policy.js"
import { TRANSFORM_HEADER, TRANSFORM_PROTOCOL, type TransformSpec } from "../../shared/schemas/browser-transform.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { assistantInput } from "../fixtures/assistant-input.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

test("assistant verifies editor descriptors against the saved revision before model selection", async (t) => {
    const { app, storage, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const datasourceId = await createSource(cookie, "空表", createSqliteFile("empty", []))
    const plain = workspaceDocumentSchema.parse({ ...documentFor(datasourceId), version: 3 })
    const component = plain.components[0]
    const query = plain.queries[0]!
    assert.ok(component?.type === "table")
    const spec: TransformSpec = {
        kind: "browser-js", version: 1, scope: "value", target: "name", output: "text",
    }
    const columns = query.fields.map((name) => ({ name, type: name === "id" ? "INTEGER" : "TEXT", primaryKeyPosition: name === "id" ? 1 : undefined }))
    const projection = resolveQueryTable(query, [{ name: query.table, columns }], "sqlite")
    const bindingFingerprint = transformFingerprint(component, query, spec, "sqlite", projection)
    const digest = createHash("sha256").update("editor-test").digest("base64url")
    const binding = { ...spec, id: randomUUID(), bindingFingerprint, digest }
    const bound = workspaceDocumentSchema.parse({ ...plain, components: [{ ...component, transforms: [binding] }] })
    const store = new WorkspaceStore(storage)
    const saved = store.create(bound)
    const unbound = store.create(plain)

    async function check(code: string, document: WorkspaceDocument, baseline?: { id: string; revision: number }, version: string = TRANSFORM_PROTOCOL) {
        const input = assistantInput({ current: document, instruction: "把表格改名为清单", datasourceIds: [datasourceId] })
        if (baseline) input.editor = {
            kind: "saved", workspaceId: baseline.id, revision: baseline.revision, localRevision: 0, document,
        }
        const response = await app.inject({
            method: "POST", url: "/api/assistant/turns", payload: input,
            headers: { ...WRITE_HEADERS, cookie, ...(version && { [TRANSFORM_HEADER]: version }) },
        })
        assert.equal(response.json().code, code, response.body)
        assert.ok(!response.body.includes(binding.id) && !response.body.includes(bindingFingerprint) && !response.body.includes(digest))
    }

    // No model is configured. Only correctly authorized editors can reach that check.
    await check("ai_provider_not_configured", plain, undefined, "")
    await check("ai_provider_not_configured", plain, unbound, "")
    await check("ai_provider_not_configured", { ...bound, title: "本地改名" }, saved)
    await check("workspace_transform_change", bound)
    for (const version of ["", "1", "2", "3", "4"]) await check("workspace_transform_protocol", bound, saved, version)
    await check("workspace_transform_change", bound, unbound)
    await check("workspace_transform_change", plain, saved)
    await check("workspace_revision_conflict", bound, { ...saved, revision: saved.revision + 1 })
    for (const patch of [{ id: randomUUID() }, { digest: "A".repeat(43) }, { bindingFingerprint: "B".repeat(43) }]) {
        const forged = workspaceDocumentSchema.parse({
            ...plain, components: [{ ...component, transforms: [{ ...binding, ...patch }] }],
        })
        await check("workspace_transform_change", forged, saved)
    }
    assert.equal(store.revision(saved.id), saved.revision)
    assert.equal(store.revision(unbound.id), unbound.revision)
})
