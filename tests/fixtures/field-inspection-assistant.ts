import assert from "node:assert/strict"
import { toolCall, type MockContext } from "./assistant-input.js"

type Target = { field: string; componentId: string; canInspect: boolean; targetRef?: string; dictionaryHint?: string }
type Input = MockContext & { purpose?: string; inputs?: { name: string; lookup?: boolean }[];
    transformTargets?: { componentId: string; fields: { name: string; ref: string }[] }[]; targetComponentId?: string; inspectionTargets?: Target[]; instruction: string }

// Only replace the provider. The actual assistant resolves the selected component,
// issues the read, validates references and applies the column operation.
export function fieldInspectionStep(context: Input) {
    const { inspectionTargets, results } = context
    if (context.purpose === "write_transform") {
        assert.ok(context.inputs?.[0]?.lookup)
        assert.doesNotMatch(JSON.stringify({ ...context, toolCatalog: undefined }), /fulfilled|待处理|已完成|SO-\d{2}/)
        return toolCall("write_transform", {
            source: "(v,lookup) => { const item = lookup(v); return item ? {text:item.label,tone:item.color,presentation:'badge'} : null }",
        })
    }
    assert.doesNotMatch(JSON.stringify(context), /SO-\d{2}|对照表/)
    if (!inspectionTargets && results[0]?.tool === "inspect_field") {
        const data = results[0].data as { targetRef: string; status: string; values: { ref: string; value: string }[] }
        assert.equal(data.status, "success")
        assert.deepEqual(data.values.map(item => item.value).sort(), ["fulfilled", "pending"])
        const mappings = data.values.map(({ ref, value }) => value === "fulfilled"
            ? { ref, label: "已完成", color: "green" } : { ref, label: "待处理", color: "orange" })
        return toolCall("apply_field_dictionary", { targetRef: data.targetRef, mappings, reusable: true })
    }
    assert.equal(context.targetComponentId, "list")
    assert.ok(inspectionTargets)
    assert.deepEqual(inspectionTargets.map(t => t.field), ["id", "reference", "status"])
    assert.ok(inspectionTargets.every(t => t.componentId === "list"))
    // Only the isolated mapper sees raw values. Static schemas use "pending" for task progress.
    assert.doesNotMatch(JSON.stringify({ ...context, toolCatalog: undefined }), /fulfilled|pending|已完成|待处理/)
    if (context.instruction === "重新核对订单状态") {
        assert.ok(inspectionTargets.every(t => !t.canInspect && !t.targetRef))
        return { kind: "finish", blocks: [{ kind: "text", text: "取值权限已关闭。", refs: [] }] }
    }
    assert.deepEqual(inspectionTargets.filter(t => t.canInspect).map(t => t.field), ["status"])
    const { targetRef, dictionaryHint } = inspectionTargets.find(t => t.field === "status")!
    assert.ok(targetRef)
    if (!results.length) return toolCall("inspect_field", { targetRef, mode: "distinct",
        ...(dictionaryHint === "classify" && { classification: { sensitivity: "normal", dictionary: true } }),
    })
    assert.equal(results.length, 1)
    assert.equal(results[0]!.tool, "inspect_field")
    assert.partialDeepStrictEqual(results[0]!.data, { targetRef, status: "success", mapped: true, valueCount: 2 })
    const field = context.transformTargets?.find(item => item.componentId === "list")?.fields.find(item => item.name === "status")
    assert.ok(field)
    return toolCall("plan_transform", {
        requirement: context.instruction, targetRef: field.ref, scope: "value", output: "text", lookup: true,
    })
}
