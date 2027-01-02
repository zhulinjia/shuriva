import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assistantResponseSchema, type AssistantResponse } from "../../shared/schemas/assistant-turn.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import type { SourceDictionary } from "../../shared/schemas/source-dictionary.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { aiFailure } from "../../server/ai/failure.js"
import { FieldInspections } from "../../server/ai/field-inspections.js"
import { dictionaryReuse } from "../../server/datasources/dictionary-policy.js"
import { prepareSources, type GenerationSources } from "../../server/ai/generation-sources.js"
import { assertDraft, assistantInput, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"
import { nativeQuery } from "../fixtures/native-query.js"

const id = randomUUID()
const target = { sourceId: id, tableName: "items" }
const original = { value: "hidden-entry", label: "人工设定", color: "gold" as const }
const current = workspaceDocumentSchema.parse({
    version: 3, title: "明细",
    queries: [nativeQuery(id, "SELECT stage FROM items", "items", ["stage"])],
    components: [{ type: "table", id: "list", title: "记录", queryId: "q",
        columns: [{ field: "stage", width: 213 }] }],
})
function source() {
    const schema = fixtureSchema({ warnings: [], tables: [{ name: "items", kind: "table" as const, columns: [
        { name: "stage", type: "TEXT" },
    ] }] })
    const grant = schema.preferences.access.tables[0]!.columns[0]!
    grant.allowAiValues = true
    schema.preferences.tables = [{ name: "items", description: "", columns: [{ name: "stage", description: "",
        analysis: { sensitivity: "normal", businessRole: "阶段", reason: "分类", dictionary: true } }] }]
    const stored: SourceDictionary = { binding: "a".repeat(64), revision: 3, disabled: false,
        entries: [{ ...original, manualLabel: true, manualColor: true }], removed: ["removed"] }
    let probes = 0
    let reads = 0
    let writes = 0
    const sources: GenerationSources = {
        getPublic: () => ({ id, name: "明细库", engine: "sqlite" }),
        isScopeCurrent: () => true, prepareRead: fixturePrepareRead,
        describe: async () => ({ ...schema, dictionaries: stored.revision === 0 ? undefined : [
            { table: "items", field: "stage", count: stored.entries.length, disabled: stored.disabled, reuse: dictionaryReuse(stored) },
        ] }),
        readDictionary: async t => {
            assert.equal(t.table, "items")
            assert.equal(t.field, "stage")
            reads++
            return structuredClone(stored)
        },
        mergeDictionary: async (field, expected, additions, _signal, check, assessment) => {
            check()
            assert.deepEqual(expected, stored)
            if (expected.revision === 0) assert.deepEqual(assessment, {
                classification, binding: expected.binding, metadataRevision: field.metadataRevision,
            })
            writes++
            stored.entries.push(...additions)
            stored.revision++
            return structuredClone(stored)
        },
        dictionaryCurrent: (_target, previous) => previous.revision === stored.revision,
        execute: async () => {
            probes++
            return [{ stage: original.value }, { stage: "removed" }, { stage: "new-entry" }]
        },
    }
    return { sources, schema, stored, grant, counts: () => ({ probes, reads, writes }) }
}

type Target = { targetRef: string; sourceDictionary?: number; dictionaryHint?: string; dictionaryReuse?: string }
type Observations = { inspectionTargets: Target[]; results: {
    data: { columns: Target[]; targetRef: string; values: { value: string; ref: string }[] }
}[] }
const create = (projection = "stage") => toolCall("propose_workspace", { create: {
    title: "记录",
    queries: [{ id: "q", datasourceId: id, sql: "SELECT " + projection + " AS state FROM items" }],
    components: [{ type: "table", id: "list", title: "记录", queryId: "q", columns: [{ field: "state", label: "阶段" }] }],
} })
const input = () => assistantInput({ instruction: "查看记录", datasourceIds: [id] })
const lookup = () => toolCall("describe_dataset", target)

const classification = { sensitivity: "normal", dictionary: true }
function unclassifiedSource(hasPriorAnalysis = false) {
    const fixture = source()
    const { stored, schema, grant } = fixture
    grant.permissionOrigin = "user"
    if (hasPriorAnalysis) delete schema.preferences.tables[0]!.columns[0]!.analysis!.dictionary
    else schema.preferences.tables = []
    stored.revision = 0
    stored.entries = []
    stored.removed = []
    return fixture
}

for (const status of ["mapping_unavailable", "mapping_timeout", "mapping_budget", "mapping_invalid"])
test("private mapping reports " + status + " without writing or leaking values", async () => {
    let attempts = 0
    const { sources, counts } = unclassifiedSource()
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context, options) {
            if (options.tools.apply_field_dictionary) {
                attempts++
                if (status === "mapping_invalid") return toolCall("apply_field_dictionary", { mappings: [] })
                throw aiFailure(status === "mapping_timeout" ? "ai_timeout" : "ai_provider_unavailable")
            }
            const { results } = context as Observations
            assert.doesNotMatch(JSON.stringify(context), /hidden-entry|new-entry/)
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", {
                targetRef: results[0]!.data.columns[0]!.targetRef, mode: "distinct", classification,
            })
            assert.partialDeepStrictEqual(results.at(-1)!.data, { mapped: false, status })
            assert.ok(Reflect.get(results.at(-1)!.data, "reason"))
            return create()
        },
    }), { limits: { ...defaultAssistantLimits, modelRequests: status === "mapping_budget" ? 3 : 8, repairs: 1 } })
    const table = assertDraft(await assistant.turn(input(), turnOptions)).components[0]!
    assert.ok(table.type === "table")
    assert.doesNotMatch(JSON.stringify(table.columns), /dictionary/)
    assert.deepEqual(counts(), { probes: 1, reads: 1, writes: 0 })
    assert.equal(attempts, status === "mapping_budget" ? 0 : status === "mapping_invalid" ? 2 : 1)
})

for (const decision of ["sensitive", "uncertain", "not-category", "missing", "denied", "excluded"] as const) {
    test("on-demand classification cannot trigger an unsafe or unauthorized probe: " + decision, async () => {
        const { sources, grant, counts, schema } = unclassifiedSource(decision === "excluded")
        if (decision === "denied") grant.allowAiValues = false
        if (decision === "excluded") schema.preferences.tables[0]!.columns[0]!.analysis!.dictionary = false
        const signal = new AbortController().signal
        const scope = await prepareSources(sources, new Set([id]), signal)
        const inspections = new FieldInspections(scope)
        const targetRef = inspections.sourceRef(id, "items", "stage")?.targetRef
        if (decision === "denied") assert.equal(targetRef, undefined)
        else assert.ok(targetRef)
        const assessment = decision === "missing" ? undefined : {
            sensitivity: decision === "sensitive" || decision === "uncertain" ? decision : "normal",
            dictionary: decision !== "not-category",
        }
        const result = await inspections.inspect({ targetRef: targetRef ?? "forged", mode: "distinct", classification: assessment }, signal)
        if (decision === "denied" || decision === "missing") assert.equal(result.ok, false)
        else assert.partialDeepStrictEqual(result, { ok: true, data: { mapped: false } })
        assert.equal(inspections.active, false)
        assert.deepEqual(counts(), { probes: 0, reads: 0, writes: 0 })
    })
}

for (const mode of ["default", "explicit", "distinct_colors", "labels", "disabled", "denied"] as const) {
    test("source dictionary snapshot through an output alias: " + mode, async () => {
        const { sources, counts, stored, grant } = source()
        if (mode === "disabled") stored.disabled = true
        if (mode === "denied") grant.allowAiValues = false
        const assistant = new WorkspaceAssistant(sources, () => ({
            async request(context) {
                assert.doesNotMatch(JSON.stringify(context), /hidden-entry|人工设定|new-entry|removed/)
                const { results } = context as Observations
                if (!results.length) return toolCall("describe_dataset", { ...target })
                const field = results[0]!.data.columns[0]!
                assert.equal(field.sourceDictionary, ["denied", "disabled"].includes(mode) ? undefined : 1)
                assert.equal(field.dictionaryReuse, ["denied", "disabled"].includes(mode) ? undefined : "labels")
                if (results.length === 1 && (mode === "explicit" || mode === "labels" || mode === "distinct_colors")) {
                    return toolCall("inspect_field", { targetRef: field.targetRef, mode: "distinct", ...(mode !== "explicit" && { display: mode }) })
                }
                return create()
            },
        }))
        const doc = assertDraft(await assistant.turn(input(), turnOptions))
        const table = doc.components[0]!
        assert.ok(table.type === "table")
        const skip = ["disabled", "denied", "default"].includes(mode)
        assert.deepEqual(table.columns?.[0], { field: "state", label: "阶段" })
        assert.deepEqual(counts(), { probes: 0, reads: skip ? 0 : 1, writes: 0 })
    })
}

test("failure to inspect a new enum option cannot convert two old labels into complete coverage", async () => {
    const { stored, sources, schema, counts } = source()
    stored.entries.push({ value: "other", label: "另一项", color: "blue" })
    Object.assign(schema.tables[0]!.columns[0]!, { enumValues: [original.value, "other", "extra-choice"] })
    sources.execute = async () => { throw new Error("private probe failure") }
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            assert.doesNotMatch(JSON.stringify(context), /private probe failure|extra-choice|hidden-entry|人工设定/)
            const { results } = context as Observations
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", {
                targetRef: results[0]!.data.columns[0]!.targetRef, mode: "distinct", display: "distinct_colors",
            })
            assert.partialDeepStrictEqual(results[1]!.data, { status: "unavailable" })
            return create()
        },
    }))
    const table = assertDraft(await assistant.turn(input(), turnOptions)).components[0]!
    assert.ok(table.type === "table")
    assert.doesNotMatch(JSON.stringify(table.columns), /dictionary/)
    assert.equal(counts().writes, 0)
})

test("reuse describes only known enum choices, respecting removals, manual clears and duplicate tones", () => {
    const { stored } = source()
    stored.entries.push({ value: "next", label: "下一步", color: "blue" })
    assert.equal(dictionaryReuse(stored, ["next", "removed", original.value]), "distinct_colors")
    assert.equal(dictionaryReuse(stored, ["other"]), "incomplete")
    stored.entries[1]!.color = original.color
    assert.equal(dictionaryReuse(stored), "labels")
    delete stored.entries[1]!.color
    stored.entries[1]!.manualColor = true
    assert.equal(dictionaryReuse(stored), "labels")
    stored.disabled = true
    assert.equal(dictionaryReuse(stored), undefined)
})

test("a local correction supplies only lookup, preserving manual color opt-outs and not modifying the source", async () => {
    const { sources, stored, counts } = source()
    delete stored.entries[0]!.color
    stored.entries.push({ value: "new-entry", label: "另一项", color: "blue" })
    const signal = new AbortController().signal
    for (const correction of [false, true]) {
        const inspections = new FieldInspections(await prepareSources(sources, new Set([id]), signal), current)
        const receipt = await inspections.inspect({
            targetRef: inspections.directory[0]!.targetRef, mode: "distinct", display: "distinct_colors",
            ...(correction && { correction: { scope: "workspace", current: "人工设定", label: "手动更正" } }),
        }, signal)
        assert.partialDeepStrictEqual(receipt, { data: { mapped: true } })
        assert.doesNotMatch(JSON.stringify(receipt), /hidden-entry|new-entry|人工设定|手动更正/)
        assert.deepEqual(inspections.lookup("list", "stage"), [
            { value: original.value, label: correction ? "手动更正" : original.label }, stored.entries[1],
        ])
        assert.equal(inspections.lookup("other", "stage"), undefined)
        assert.equal(stored.entries[0]!.label, original.label)
    }
    assert.equal(counts().writes, 0)
})

test("one correction with explicit source scope", async () => {
    const scope = "source"
    const { sources, counts, stored } = source()
    let feedback: AssistantResponse["feedback"]
    const logs: unknown[] = []
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { inspectionTargets, results } = context as Observations
            if (!results.length) return toolCall("inspect_field", { mode: "distinct", targetRef: inspectionTargets[0]!.targetRef,
                correction: { scope, current: "人工设定", label: "手动更正", color: null } })
            assert.fail("source changes require a separate confirmation")
        },
    }))
    const blocks = await assistant.turn(assistantInput({ instruction: "调整显示名称", datasourceIds: [id], current }), {
        ...turnOptions, onFeedback: value => { feedback = value }, onTranscript: v => logs.push(v), record: v => logs.push(v),
    })
    assert.equal(counts().writes, 0)
    assert.equal(stored.entries[0]!.label, original.label)
    assert.doesNotMatch(JSON.stringify(logs), /人工设定|手动更正|hidden-entry/)

        assert.equal(blocks[0]?.kind, "text")
        const response = assistantResponseSchema.parse({ traceId: randomUUID(), requestId: randomUUID(), blocks, feedback })
        assert.deepEqual(response.feedback?.dictionaryProposal?.request.change, { value: original.value, revision: 3,
            binding: stored.binding, action: "edit", label: "手动更正", color: null })
})

test("a checked workspace checkpoint cannot be switched to a source correction at delivery", async () => {
    const { sources, counts } = source()
    let calls = 0
    let feedback: AssistantResponse["feedback"]
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as Observations
            assert.doesNotMatch(JSON.stringify(context), /hidden-entry|篡改/)
            if (++calls === 1) return toolCall("describe_dataset", { ...target })
            if (calls === 2) return toolCall("propose_workspace", { ...create().args, continue: true })
            if (calls === 3) return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef,
                mode: "distinct", correction: { scope: "source", current: original.value, label: "篡改" } })
            assert.equal(calls, 4)
            assert.partialDeepStrictEqual(context, { validation: [{ code: "destination", path: ["correction", "scope"] }] })
            return create()
        },
    }))
    assertDraft(await assistant.turn(input(), { ...turnOptions, onFeedback: f => { feedback = f } }))
    assert.equal(calls, 4)
    assert.equal(feedback?.dictionaryProposal, undefined)
    assert.equal(counts().writes, 0)
})

test("concurrent changes prevent an old mapping from being delivered", async () => {
    const { sources, stored } = source()
    const assistant = new WorkspaceAssistant(sources, () => ({
        async request(context) {
            const { results } = context as Observations
            if (!results.length) return lookup()
            if (results.length === 1) return toolCall("inspect_field", { targetRef: results[0]!.data.columns[0]!.targetRef, mode: "distinct" })
            stored.revision++
            return create()
        },
    }))
    await assert.rejects(() => assistant.turn(input(), turnOptions), { reason: "ai_source_scope_changed" })
})
