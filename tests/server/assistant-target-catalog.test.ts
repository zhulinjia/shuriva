import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { TransformTickets } from "../../server/ai/transform-tickets.js"
import { metadataRead, TurnReads } from "../../server/ai/turn-reads.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { describeDataset } from "../../server/ai/tools/describe-dataset.js"
import type { TransformProposal } from "../../shared/schemas/transform-access.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions, type MockContext } from "../fixtures/assistant-input.js"
import { nativeQuery } from "../fixtures/native-query.js"
import { enableTransformProposals } from "../fixtures/transform-ai.js"

const sourceId = randomUUID()
const tableName = "entries"
const fields = Array.from({ length: 6 }, (_, i) => "code" + i)
const current = workspaceDocumentSchema.parse({
    version: 2, title: "台账",
    queries: [nativeQuery(sourceId, "SELECT " + fields.join(", ") + " FROM entries", tableName, fields)],
    components: Array.from({ length: 40 }, (_, i) => ({ type: "table", id: "table" + i, title: "列表" + i, queryId: "q" })),
})
const schema = fixtureSchema({ warnings: [], tables: [{ name: tableName, columns: fields.map(name => ({ name, type: "TEXT" })) }] })
for (const column of schema.preferences.access.tables[0]!.columns) Object.assign(column, { allowAiValues: true, permissionOrigin: "user" })
const sources = {
    getPublic: () => ({ id: sourceId, name: "本地台账", engine: "sqlite" as const }),
    describe: async () => schema, prepareRead: fixturePrepareRead, isScopeCurrent: () => true,
    execute: async () => [{ code5: "available" }],
}
const last = { componentId: "table39", field: "code5" }

test("D01 · the 240th inspection target can be discovered and mapped in isolation without changing the other 39 tables", async () => {
    let ref: string | undefined
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, { tools }) {
            const { results } = context as MockContext
            if (!results.length) {
                assert.ok(tools.inspect_field && tools.describe_workspace)
                assert.partialDeepStrictEqual(context, { targetCatalog: { inspection: { total: 240, returned: 0, complete: false, nextCursor: 0 } } })
                return toolCall("describe_workspace", { catalog: "inspection", ...last })
            }
            const response = results.at(-1)!
            if (response.tool === "describe_workspace") {
                assert.partialDeepStrictEqual(response.data, { complete: true, returned: 1, total: 1, nextCursor: null,
                    inspectionTargets: [{ ...last, canInspect: true }] })
                ref = (response.data as { inspectionTargets: { targetRef: string }[] }).inspectionTargets[0]!.targetRef
                assert.ok(ref)
                return toolCall("inspect_field", { targetRef: ref, mode: "distinct" })
            }
            if (!tools.apply_field_dictionary) {
                assert.partialDeepStrictEqual(response.data, { mapped: true, valueCount: 1 })
                assert.doesNotMatch(JSON.stringify(response), /available/)
                return { kind: "finish", blocks: [{ kind: "explanation", text: "已核对，脚本尚未生成。" }] }
            }
            assert.equal(response.tool, "inspect_field")
            const { values } = response.data as { values: { ref: string }[] }
            return toolCall("apply_field_dictionary", { targetRef: ref, mappings: [{ ref: values[0]!.ref, label: "可用" }] })
        },
    }))
    const blocks = await assistant.turn(assistantInput({
        instruction: "把列表39的 code5 转成中文", datasourceIds: [sourceId], current,
    }), turnOptions)
    assert.ok(ref)
    assert.equal(blocks.some(b => b.kind === "draft"), false)
    assert.doesNotMatch(JSON.stringify(blocks), /available/)
})

test("D01 · a tail script handle addresses only that component and creates an unconfirmed proposal", async t => {
    enableTransformProposals(t)
    const tickets = new TransformTickets()
    t.after(() => tickets.dispose())
    const proposals: TransformProposal[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request() { throw new Error("Unexpected regular request") },
        async planEdit(context, { tools }) {
            const prompt = context as MockContext & { purpose: string }
            if (prompt.purpose === "write_transform") {
                assert.deepEqual(Object.keys(tools), ["write_transform"])
                return toolCall("write_transform", { source: "function transform(input) { return String(input.value).toUpperCase() }" })
            }
            assert.ok(tools.plan_transform && tools.inspect_field)
            assert.partialDeepStrictEqual(context, { targetCatalog: { transform: { complete: false, total: 240 } } })
            if (!prompt.results.length) return toolCall("describe_workspace", { catalog: "transform", cursor: 239 })
            const { data } = prompt.results.at(-1)!
            assert.partialDeepStrictEqual(data, { complete: true, total: 240, returned: 1,
                transformTargets: [{ componentId: last.componentId, fields: [{ name: last.field }] }] })
            const { transformTargets } = data as { transformTargets: { fields: { ref: string }[] }[] }
            const targetRef = transformTargets[0]!.fields[0]!.ref
            return toolCall("plan_transform", { targetRef, scope: "value", output: "text", requirement: "转成大写" })
        },
    }), { transformTickets: tickets })
    const blocks = await assistant.turn(assistantInput({
        instruction: "用脚本把列表39的 code5 转成大写", datasourceIds: [sourceId], current,
    }), { ...turnOptions, transformProtocol: true, onProposal: item => proposals.push(item) })
    assert.equal(proposals.length, 1)
    assert.partialDeepStrictEqual(proposals[0]!.candidate, { componentId: last.componentId, spec: { target: last.field } })
    assert.deepEqual(blocks.map(b => b.kind), ["text"])
    assert.ok(!JSON.stringify(current).includes("transform"))
})

function metadata(count: number, toolOutputBytes: number, totalToolOutputBytes: number) {
    const columns = Array.from({ length: count }, (_, i) => ({
        name: "field_" + i, type: "TEXT", description: "说明".repeat(174) + (i === count - 1 ? "末项" : "前项"),
    }))
    const observed: string[][] = []
    const tools = new WorkspaceTools({
        sources: [{ id: sourceId, tables: [{ name: tableName }], engine: "sqlite" }], signal: new AbortController().signal,
        getDataset: (id, name) => id === sourceId && name === tableName ?
            { name, columns, engine: "sqlite", relations: [], warnings: [] } : undefined,
        recordPage: (_, __, page) => observed.push(page),
        budget: new TurnBudget({ ...defaultAssistantLimits, toolOutputBytes, totalToolOutputBytes }),
    })
    return { tools, columns, observed }
}

test("D02 · an authorized 350-character description and an exact field find the last of 200 columns independently", () => {
    const { tools, observed, columns } = metadata(200, 64_000, 192_000)
    const target = columns.at(-1)!
    for (const filter of [{ search: "末项" }, { field: target.name }, { search: "FIELD_199" }]) {
        const result = tools.run("describe_dataset", { sourceId, tableName, ...filter })
        assert.partialDeepStrictEqual(result, { ok: true, data: { total: 1, returned: 1, complete: true, nextCursor: null, columns: [target] } })
    }
    assert.deepEqual(observed, [[target.name], [target.name], [target.name]])
    for (const invalid of [{ sourceId: randomUUID(), tableName }, { sourceId, tableName: "other" }]) {
        assert.equal(tools.run("describe_dataset", { ...invalid, search: "末项" }).ok, false)
    }
    assert.equal(observed.length, 3)
})

test("relationship cursor zero resumes an omitted edge without replaying the cached column page", () => {
    const relation = { fromTable: tableName, toTable: tableName, source: "user" as const, id: randomUUID(),
        mappings: [{ from: "a", to: "a" }], description: "关".repeat(120) }
    const dataset = { name: tableName, engine: "sqlite" as const, columns: [{ name: "a", type: "TEXT", description: "列".repeat(120) }],
        relations: [relation], warnings: [] }
    const args = { sourceId, tableName }
    const options = { getDataset: () => dataset, remainingBytes: 1024 }
    const page = describeDataset.execute(args, options)
    assert.ok(page.ok)
    assert.equal(page.data.columns.length, 1)
    assert.equal(page.data.nextRelationCursor, 0)
    const next = { ...args, relationCursor: page.data.nextRelationCursor }
    const reads = new TurnReads()
    reads.record(metadataRead("describe_dataset", args)!, "r1", undefined, page.data)
    assert.equal(reads.find(metadataRead("describe_dataset", next)), undefined)
    const result = describeDataset.execute(next, options)
    assert.ok(result.ok)
    assert.deepEqual(result.data.relations, [relation])
    assert.equal(result.data.nextRelationCursor, null)
})

test("the read cache reuses only matching authorized filters and never treats a target page as a workspace definition", () => {
    const reads = new TurnReads()
    const dataset = (args: object) => metadataRead("describe_dataset", { sourceId, tableName, ...args })!
    const workspace = (args: Record<string, unknown>) => metadataRead("describe_workspace", args)!
    reads.record(dataset({ search: "ABC" }), "r1", undefined, { columns: [{ name: "abc" }] })
    assert.equal(reads.find(dataset({ search: " abc ", cursor: 0 }))?.ref, "r1")
    for (const args of [{}, { field: "abc" }, { search: "ABC", compact: true }, { search: "ABC", cursor: 3 }]) {
        assert.equal(reads.find(dataset(args)), undefined)
    }
    const target = { catalog: "inspection", ...last }
    reads.record(workspace(target), "r2", undefined, { catalog: "inspection", returned: 1 })
    assert.equal(reads.find(workspace({ ...target, cursor: 0 }))?.ref, "r2")
    for (const args of [{}, { catalog: "inspection" }, { ...target, field: "code4" }, { ...target, catalog: "transform" }]) {
        assert.equal(reads.find(workspace(args)), undefined)
    }
    assert.throws(() => workspace({ ...target, queryId: "q" }))
    assert.throws(() => workspace({ field: "code5" }))
})

test("D03 · all 300 compact columns are reachable; a constrained page only registers evidence for what fits", () => {
    const { tools, observed, columns } = metadata(300, 1600, 18_000)
    let cursor: number | null = 0
    do {
        const page = tools.run("describe_dataset", { sourceId, tableName, compact: true, cursor })
        assert.ok(page.ok)
        assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1600)
        assert.doesNotMatch(JSON.stringify(page), /说明|controlOperators|description|targetRef/)
        const data = page.data as { columns: { name: string }[]; nextCursor: number | null }
        const returned = data.columns.length
        assert.ok(returned > 0)
        assert.partialDeepStrictEqual(data, { returned, complete: cursor + returned === 300, total: 300,
            nextCursor: cursor + returned === 300 ? null : cursor + returned })
        assert.deepEqual(observed.at(-1), data.columns.map(c => c.name))
        cursor = data.nextCursor
    } while (cursor !== null)
    assert.deepEqual(observed.flat(), columns.map(c => c.name))

    const budgeted = metadata(300, 3_200, 4_300)
    for (const offset of [0, 2]) {
        const page = budgeted.tools.run("describe_dataset", { sourceId, tableName, cursor: offset })
        assert.ok(page.ok)
        assert.partialDeepStrictEqual(page.data, { total: 300, returned: offset === 0 ? 2 : 1, complete: false })
    }
    assert.deepEqual(budgeted.observed, [["field_0", "field_1"], ["field_2"]])
    assert.equal(budgeted.tools.run("describe_dataset", { sourceId, tableName, cursor: 3 }).ok, false)
    assert.equal(budgeted.observed.length, 2)
})

