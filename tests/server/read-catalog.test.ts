import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { ReadActionCatalog, type ReadAction } from "../../server/actions/read-catalog.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { ServiceError } from "../../server/errors.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import { queryOperation, querySchema, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, finishDraft, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"

const ready = randomUUID()
const limited = randomUUID()
const hidden = randomUUID()
const name = "inventory_" + randomUUID()
const sources = {
    getPublic: (id: string) => ({ id, engine: "sqlite" as const, name: id }),
    describe: async (id: string) => {
        const preferences = emptyDatasourcePreferences()
        if (id === hidden) preferences.aiScope = { mode: "selected", tables: [] }
        return {
            preferences, tables: [{ name, columns: [{ name: "asset", type: "TEXT" }] }],
            warnings: id === limited ? [{ code: "tables_truncated" as const, message: "private" }] : [],
        }
    },
    isScopeCurrent: () => true,
}
const signal = new AbortController().signal
const query = { id: "q", operation: queryOperation, datasourceId: ready, table: name, fields: ["asset"] }
const draft = {
    version: 2, title: "资产", queries: [query],
    components: [{ type: "table", id: "list", queryId: "q", title: "资产" }],
}
const input = () => assistantInput({ instruction: "查看资产，也想修改备注、导出和退款", datasourceIds: [ready, limited] })

test("read actions are scoped per source, omit identifiers outside scope and do not expose table evidence", async () => {
    const scope = await prepareSources(sources, new Set([ready, limited, hidden]), signal)
    const tools = new WorkspaceTools({ sources: scope.toolSources(), signal, getDataset: () => undefined })
    const list = (sourceId?: string) => tools.run("list_workspace_capabilities", { sourceId, category: "action" })
    const all = list()
    assert.ok(all.ok)
    const { capabilities } = all.data as { capabilities: { action: ReadAction[] } }
    assert.deepEqual(capabilities.action.map((item) => [item.sourceId, item.id, item.version]), [
        [ready, "schema.describe", 1], [ready, "data.query", 1], [limited, "schema.describe", 1],
    ])
    assert.ok(!JSON.stringify(all).includes(name) && !JSON.stringify(all).includes(hidden))
    assert.deepEqual(list(hidden), list(randomUUID()))
    assert.equal(list(hidden).ok, false)
    assert.doesNotMatch(JSON.stringify(list(limited)), /data.query|private/)
    assert.equal(tools.run("data.update", {}).ok, false)
    assert.throws(() => new ReadActionCatalog(["schema.describe", "data.query", "data.query"]))
    assert.throws(() => new ReadActionCatalog(["schema.describe", "data.delete" as "data.query"]))
})

test("discovery provides versioned bindings, never authorizes an unseen or disabled operation", async () => {
    const withCandidate = (candidate: unknown, inspect = true, catalog = new ReadActionCatalog()) =>
        new WorkspaceAssistant(sources, () => ({
            async request(context) {
                const { results } = context as MockContext
                if (!results.length) return toolCall("list_workspace_capabilities", { category: "action", sourceId: ready })
                if (results.length === 1 && inspect) return toolCall("describe_dataset", { sourceId: ready, tableName: name })
                if (results.at(-1)?.tool === "propose_workspace") return finishDraft(results.at(-1)!.ref)
                return toolCall("propose_workspace", { mode: "create", candidate, presentation: "live" })
            },
        }), { catalog }).turn(input(), turnOptions)

    const [block] = await withCandidate(draft)
    assert.ok(block?.kind === "draft" && block.presentation === "live")
    assert.deepEqual(block.document.queries[0]?.operation, queryOperation)
    assert.equal(workspaceDocumentSchema.safeParse({ ...draft, version: 1 }).success, false)
    await assert.rejects(withCandidate(draft, false), ServiceError)
    await assert.rejects(withCandidate(draft, true, new ReadActionCatalog(["schema.describe"])), ServiceError)
    await assert.rejects(withCandidate({ ...draft, queries: [{ ...query, datasourceId: limited }] }), ServiceError)
    for (const operation of [{ id: "data.update", version: 1 }, { id: "data.query", version: 2 }, { ...queryOperation, sql: "raw" }]) {
        assert.equal(querySchema.safeParse({ ...query, operation }).success, false)
        await assert.rejects(withCandidate({ ...draft, queries: [{ ...query, operation }] }), ServiceError)
    }
})
