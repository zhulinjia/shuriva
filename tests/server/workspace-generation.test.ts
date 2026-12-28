import { readableField } from "../fixtures/native-query.js"
import { assistantInput, turnOptions } from "../fixtures/assistant-input.js"
import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { ServiceError } from "../../server/errors.js"

const id = randomUUID()
const source = { id, name: "订单", engine: "file" } as const
const schema: DatasourceSchema = {
    tables: [{
        name: "orders",
        columns: [
            { name: "order_id", type: "integer", primaryKeyPosition: 1 },
            { name: "tenant_id", type: "integer", primaryKeyPosition: 2 },
        ],
    }],
    warnings: [],
    preferences: {
        ...emptyDatasourcePreferences(),
        revision: 2,
        access: { version: 3, tables: [{ name: "orders", columns: [readableField("order_id")] }] },
    },
    fileRevision: 7,
}

test("generation only retains authorized metadata and never offers a partial composite key as a row identity", async () => {
    const sources: GenerationSources = {
        getPublic: () => source,
        describe: async () => schema,
        isScopeCurrent: (sourceId, revision, fileRevision) => sourceId === id && revision === 2 && fileRevision === 7,
    }
    const scope = await prepareSources(sources, new Set([id]), new AbortController().signal)
    scope.assertScopeCurrent()
    const dataset = scope.getDataset(id, "orders")
    assert.ok(dataset)
    assert.deepEqual(dataset.columns, [{ name: "order_id", type: "integer" }])
    assert.equal(dataset.primaryKey, undefined)
    assert.equal(dataset.rowKeyField, undefined)
    assert.ok(!JSON.stringify([scope.bindings.get(id), scope.scopeSummary()]).includes("tenant_id"))
})

test("cancelling during datasource discovery promptly rejects generation before invoking the model", async () => {
    const controller = new AbortController()
    let schemaResolved = false
    let discoveryCancelled = false
    let requests = 0
    const generator = new WorkspaceAssistant({
        getPublic: () => source,
        describe: async (_, signal) => {
            signal?.addEventListener("abort", () => { discoveryCancelled = true }, { once: true })
            queueMicrotask(() => controller.abort())
            await new Promise<void>((resolve) => setImmediate(resolve))
            schemaResolved = true
            return schema
        },
        isScopeCurrent: () => true,
    }, () => ({
        request: async () => { requests++ },
    }))
    const pending = generator.turn(assistantInput({ datasourceIds: [id], instruction: "查看订单" }), { ...turnOptions, signal: controller.signal })
    await assert.rejects(pending, (error) => error instanceof ServiceError && error.reason === "ai_cancelled")
    assert.equal(schemaResolved, false)
    assert.equal(discoveryCancelled, true)
    assert.equal(requests, 0)
})
