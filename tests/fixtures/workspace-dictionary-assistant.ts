import assert from "node:assert/strict"
import { toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & {
    sources: { id: string }[]
    instruction: string
    revision?: number
    validation?: { code: string; stage: string; path: (string | number)[] }[]
    objects?: { path: (string | number)[] }[]
    toolCatalog?: { name: string }[]
}
type Column = { name: string; targetRef?: string; sourceDictionary?: number; dictionaryHint?: string; dictionaryReuse?: string }
type Probe = { targetRef: string; values: { ref: string; value: string }[] }

// A browser scenario has its own provider process. Refuse any second request
// for raw values, including when the user repeats the original instruction.
let mapped = false
let proposals = 0

export function workspaceDictionaryStep(context: Input) {
    const { sources, results, instruction, validation, revision, objects, toolCatalog } = context
    const first = results[0]
    if (first?.tool === "inspect_field") {
        assert.equal(mapped, false)
        const { targetRef, values } = first.data as Probe
        assert.deepEqual(values.map(item => item.value).sort(), ["open", "paid"])
        mapped = true
        return toolCall("apply_field_dictionary", { targetRef, reusable: true,
            mappings: values.map(({ ref, value }) => value === "open"
                ? { ref, label: "待支付", color: "orange" } : { ref, label: "已支付", color: "green" }),
        })
    }
    assert.doesNotMatch(JSON.stringify({ ...context, toolCatalog: undefined }),
        /SO-\d{2}|"open"|"paid"|待支付|已支付|privateExtra|privatePayload/)
    if (validation) {
        assert.equal(proposals, 4)
        assert.equal(revision, 1)
        assert.ok(toolCatalog?.some(tool => tool.name === "repair_proposal"))
        const paths = [0, 1].map(i => ["candidate", "components", 0, "controls", i])
        assert.deepEqual(validation.map(({ stage, code, path }) => ({ stage, code, path })),
            paths.map(path => ({ stage: "contract", code: "unrecognized_keys", path })))
        assert.ok(objects)
        assert.deepEqual(objects.map(item => item.path), paths)
        return toolCall("repair_proposal", { revision, edits: objects.map(({ path }) => ({ op: "keep_declared", path })) })
    }
    const sourceId = sources[0]!.id
    const schema = results.find(r => r.tool === "describe_dataset")
    if (!schema) return toolCall("describe_dataset", { sourceId, tableName: "orders" })
    const { columns } = schema.data as { columns: Column[] }
    assert.deepEqual(columns.filter(c => c.targetRef).map(c => c.name), ["status"])
    const state = columns.find(c => c.name === "status")!
    if (!results.some(r => r.tool === "inspect_field")) {
        assert.equal(state.sourceDictionary, mapped ? 2 : undefined)
        assert.equal(state.dictionaryHint, mapped ? "recommended" : "classify")
        assert.equal(state.dictionaryReuse, mapped ? "distinct_colors" : undefined)
        if (!state.dictionaryReuse && instruction.includes("翻译")) return toolCall("inspect_field", {
            targetRef: state.targetRef, mode: "distinct", display: "distinct_colors",
            ...(!mapped && { classification: { sensitivity: "normal", dictionary: true } }),
        })
    }
    // Keep the original three creation paths intact. Only the fourth proposal
    // injects undeclared keys, with distinct sentinels for names and values.
    const inject = ++proposals === 4
    return toolCall("propose_workspace", { mode: "create", presentation: "live", candidate: {
        version: 2, title: "订单管理",
        queries: [{ id: "orders", datasourceId: sourceId, sql: "SELECT id, reference, status FROM orders ORDER BY id", limit: 20 }],
        components: [{ type: "table", id: "list", title: "订单列表", queryId: "orders", controls: [
            { field: "reference", operator: "contains", label: "搜索订单号", ...(inject && { privateExtraA: "privatePayloadA" }) },
            { field: "status", operator: "eq", label: "订单状态", ...(inject && { privateExtraB: { nested: "privatePayloadB" } }) },
        ] }],
    } })
}
