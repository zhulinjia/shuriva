import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { modelDecision } from "../../server/ai/model-decision.js"
import { directoryRead } from "../../server/ai/tools/directory-read.js"
import { directoryTools } from "../../server/ai/tools/directory-tools.js"
import { canBatchRead } from "../../server/ai/decision-capabilities.js"
import { isReadTool, metadataRead, TurnReads } from "../../server/ai/turn-reads.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { directoryToolLabels } from "../../shared/assistant-tool-labels.js"
import { assistantToolEventSchema } from "../../shared/schemas/assistant-diagnostics.js"

const sourceId = randomUUID()
const scope = {
    signal: new AbortController().signal,
    sources: [{ id: sourceId, tables: [{ name: "visible", description: "show", extra: "private-table" }], secret: "private-source" }],
    getDataset: () => assert.fail("unselected metadata must not be loaded"),
    describeSql: () => assert.fail("a directory lookup must not prepare SQL"),
}

test("the directory definitions control transport declarations, projected scope and read identity", async () => {
    assert.deepEqual(Object.keys(directoryTools).sort(), Object.keys(directoryToolLabels).sort())
    const available = new WorkspaceTools(scope)
    const hidden = new WorkspaceTools({ ...scope, sources: [] })
    for (const { name, mode, available: enabled } of Object.values(directoryTools)) {
        assert.equal(assistantToolEventSchema.shape.tool.parse(name), name)
        assert.ok(isReadTool(name))
        assert.equal(canBatchRead(name), mode === "parallel")
        assert.ok(!hidden.forStep()[name])
        assert.equal(hidden.run(name, {}).ok, false)
        if (!enabled(scope.sources)) continue
        const tools = available.forStep()
        assert.ok(tools[name])
        for (const protocol of ["native", "catalog", "structured"] as const) {
            const decision = await modelDecision({}, { tools, allowBatch: true, finishMode: "normal" }, protocol)
            const args = { sourceId }
            const call = { kind: "call", tool: name, args }
            const step = protocol === "native" ? decision.calls([{ toolName: name, input: args }])
                : protocol === "catalog" ? decision.calls([{ toolName: "assistant_step", input: call }])
                : decision.structured({ kind: "call", tool: name, argsJson: JSON.stringify(args) })
            assert.deepEqual(step, call)
        }
        const reads = new TurnReads()
        const read = metadataRead(name, { search: "VISIBLE" }, sourceId)!
        const result = available.run(name, { sourceId, search: "visible" })
        assert.ok(result.ok)
        assert.doesNotMatch(JSON.stringify(result.data), /private-/)
        reads.record(read, "r1", undefined, result.data)
        assert.equal(reads.find(metadataRead(name, { sourceId, cursor: 0, search: "visible" }))?.ref, "r1")
        assert.equal(reads.find(metadataRead(name, { sourceId: randomUUID(), search: "visible" })), undefined)
        assert.equal(reads.find(metadataRead(name, { sourceId, search: "visible", cursor: 1 })), undefined)
        assert.equal(available.run(name, { sourceId: randomUUID(), search: "other" }).ok, false)
        for (const args of [{ cursor: -1 }, { includeRecords: true }]) {
            assert.throws(() => metadataRead(name, args))
            assert.equal(available.run(name, args).ok, false)
        }
    }
})

test("a directory reader cannot opt into a new permission or execute outside its own availability", () => {
    const source = directoryTools.list_datasets
    for (const extra of [{ access: "records" }, { access: "directory", available: () => false }] as const) {
        const reader = directoryRead({
            name: source.name, description: source.description, mode: source.mode, inputSchema: source.inputSchema,
            empty: source.empty, project: () => assert.fail("denied projection was called"),
            // @ts-expect-error No new permission can be acquired through a directory registration.
            access: extra.access, available: "available" in extra ? extra.available : undefined,
        })
        assert.equal(reader.available(scope.sources), false)
        assert.partialDeepStrictEqual(reader.execute({}, scope), { ok: false, code: "scope_restricted" })
    }
})
