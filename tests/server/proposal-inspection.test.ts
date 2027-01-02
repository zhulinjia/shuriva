import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { assistantInput, assertDraft, readProposal, scriptedReads, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const id = randomUUID()
const request = toolCall("describe_dataset", { sourceId: id, tableName: "events" })
const sql = "SELECT id, state FROM events"
const control = { field: "state", label: "never-echo-label", operator: "eq" }
const table = { type: "table", id: "list", title: "never-echo-title", queryId: "q", controls: [control] }
const path = ["candidate", "components", 0, "controls", 0]
const broken = readProposal(id, sql, [{ ...table, controls: [{ ...control, placeholder: "never-echo-placeholder",
    "never-echo-key": { value: "never-echo-nested" } }] }])
const direct = readProposal(id, sql, [table])
const patch = (revision: number) => toolCall("repair_proposal", { revision, edits: [{ op: "keep_declared", path }] })
const look = (section: string, { revision = 1, ...args }: { revision?: number; [key: string]: unknown } = {}) =>
    toolCall("inspect_proposal", { revision, items: [{ section, ...args }] })
const component = look("component", { index: 0 })

test("feedback identifies the exact contract and safe technical properties without arbitrary keys or values", async () => {
    const help = toolCall("list_workspace_capabilities", { contract: "component.table", section: "controls" })
    const trial = scriptedReads(id, [request, broken, component, help, patch(1)])
    const doc = assertDraft(await trial.run())
    assert.partialDeepStrictEqual(doc.components[0], { controls: [control] })
    assert.ok(!trial.contracts[1]?.includes("inspect_proposal"))
    for (const name of ["inspect_proposal", "repair_proposal", "propose_workspace", "list_workspace_capabilities"])
        assert.ok(trial.contracts[2]?.includes(name), name)
    assert.partialDeepStrictEqual(trial.requests[2], { revision: 1, validation: [{
        path, code: "unrecognized_keys", unknownCount: 2, unsupportedProperties: ["placeholder"],
        knowledge: { contract: "component.table", section: "controls" },
        provided: { settings: { operator: "eq" } },
    }], correctionMemory: [{ path, tool: "propose_workspace", status: "failed", attempts: 1 }] })
    assert.partialDeepStrictEqual(trial.requests[3], { revision: 1,
        proposalInspection: { pages: [{ section: "component", total: 2, details: [
            { contract: "component.table", queryIndex: 0 }, { path, settings: { operator: "eq" } },
        ] }] } })
    assert.ok(!JSON.stringify(trial.requests[4]).includes('"proposalInspection"'))
    assert.doesNotMatch(JSON.stringify(trial.requests), /never-echo/)
    assert.equal(trial.prepared.length, 1)
})

test("the same revision can be inspected together, with no partial page from an invalid sibling", async () => {
    for (const step of [
        toolCall("inspect_proposal", { revision: 1, items: [{ section: "component", index: 0 }, { section: "issues" }] }),
        { kind: "metadata", calls: [component, look("issues")] },
    ]) {
        const trial = scriptedReads(id, [request, broken, step, patch(1)])
        assertDraft(await trial.run())
        assert.partialDeepStrictEqual(trial.requests[3], { proposalInspection: { revision: 1, pages: [
            { section: "component", index: 0, total: 2 }, { section: "issues", details: [{ path }] },
        ] } })
        assert.doesNotMatch(JSON.stringify(trial.requests), /never-echo/)
    }
    for (const step of [
        toolCall("inspect_proposal", { revision: 1, section: "issues" }),
        toolCall("inspect_proposal", { revision: 1, items: [{ section: "issues" }, { section: "component", index: 49 }] }),
        { kind: "metadata", calls: [component, look("issues", { revision: 2 })] },
        { kind: "metadata", calls: [component, patch(1)] },
        { kind:"metadata",calls:[direct,component] },
    ]) {
        const trial = scriptedReads(id, [request, broken, step, component, patch(1)])
        assertDraft(await trial.run())
        assert.doesNotMatch(JSON.stringify(trial.requests[3]), /proposalInspection|never-echo/)
        assert.partialDeepStrictEqual(trial.requests[4], { revision: 1, proposalInspection: { pages: [{ section: "component" }] } })
        assert.doesNotMatch(JSON.stringify((trial.requests[4] as { validation: object[] }).validation), /metadata_only/)
    }
})

test("checking a candidate is optional and never changes its revision, delivery or authorization", async () => {
    for (const choices of [[patch(1)], [direct], [look("issues"), direct], [look("overview"), look("query", { index: 0 }), patch(1)]]) {
        const trial = scriptedReads(id, [request, broken, ...choices])
        const doc = assertDraft(await trial.run())
        assert.partialDeepStrictEqual(doc.components[0], { controls: [control] })
        assert.equal(trial.prepared.length, 1)
        for (const item of trial.requests.slice(2)) assert.partialDeepStrictEqual(item, { revision: 1 })
        assert.doesNotMatch(JSON.stringify(trial.requests), /never-echo/)
    }
})

test("a failed layout links back to components by position without exposing labels or object IDs", async () => {
    const layout = { type: "container", id: "never-echo-root", direction: "horizontal", gap: 14,
        children: [{ type: "component", componentId: "never-echo-id", weight: 0 }] }
    const proposal = toolCall("propose_workspace", { create: {
        title: "分析", queries: [{ id: "q", datasourceId: id, sql }],
        components: [{ ...table, id: "never-echo-id" }], layout,
    } })
    const leaf = ["candidate", "layout", "children", 0]
    const fix = toolCall("repair_proposal", { revision: 1, edits: [{ op: "set", path: [...leaf, "weight"], value: 1 }] })
    const trial = scriptedReads(id, [request, proposal, look("layout"), fix])
    const doc = assertDraft(await trial.run())
    assert.partialDeepStrictEqual(doc.layout, { children: [{ weight: 1 }] })
    assert.partialDeepStrictEqual(trial.requests[2], { validation: [{
        path: [...leaf, "weight"], provided: { kind: "number" },
        owner: { settings: { type: "component" } }, knowledge: { contract: "layout" },
    }] })
    assert.partialDeepStrictEqual(trial.requests[3], { proposalInspection: { pages: [{ details: [
        { settings: { type: "container", direction: "horizontal", gap: 14 } },
        { path: leaf, componentIndex: 0, settings: { type: "component" } },
    ] }] } })
    assert.doesNotMatch(JSON.stringify(trial.requests), /never-echo/)
})

test("a large inspection continues only at the returned page boundary for that revision and section", async () => {
    const columns = Array.from({ length: 600 }, () => ({ field: "state", label: "never-echo-label", width: 140 }))
    const large = readProposal(id, sql, [{ ...table, columns }])
    const first = scriptedReads(id, [request, large, component, direct])
    assertDraft(await first.run())
    const { proposalInspection: { pages: [page] } } = first.requests[3] as {
        proposalInspection: { pages: [{ returned: number; nextCursor: number; total: number }] } }
    assert.equal(page.total, columns.length + 2)
    assert.ok(page.returned > 0 && page.returned < page.total)
    assert.equal(page.nextCursor, page.returned)
    const cursor = page.nextCursor
    const trial = scriptedReads(id, [request, large, component, look("component", { index: 0, cursor }), direct])
    assertDraft(await trial.run())
    assert.partialDeepStrictEqual(trial.requests[4], { proposalInspection: { pages: [{
        cursor, details: [{ path: ["candidate", "components", 0, "columns", cursor - 1] }],
    }] } })
    assert.doesNotMatch(JSON.stringify(trial.requests), /never-echo/)
    const replacement = scriptedReads(id, [request, large, component, large,
        look("component", { index: 0, revision: 2, cursor }), direct])
    assertDraft(await replacement.run())
    assert.partialDeepStrictEqual(replacement.requests[5], {
        revision: 2, validation: [{ tool: "inspect_proposal", code: "invalid_reference", path: ["items", 0, "cursor"] }],
    })
    assert.doesNotMatch(JSON.stringify(replacement.requests[5]), /proposalInspection|never-echo/)
})

test("work progress and auxiliary lookup failures leave the original proposal editable", async () => {
    const report = toolCall("update_task_progress", { items: [{ id: "list", requirement: "明细", status: "in_progress" }] })
    const bad = toolCall("validate_query", { sourceId: id, sql: "SELECT id, COUNT(*) FROM events" })
    const trial = scriptedReads(id, [request, broken, report, bad, component, patch(1)])
    assertDraft(await trial.run())
    assert.partialDeepStrictEqual(trial.requests[3], { revision: 1 })
    assert.partialDeepStrictEqual(trial.requests[5], { revision: 1, proposalInspection: { pages: [{ section: "component" }] },
        correctionMemory: [{ tool: "propose_workspace", status: "failed" }, { tool: "validate_query", probe: true, status: "failed" }] })
    assert.match(JSON.stringify(trial.requests[4]), /SELECT 第 2 项.*AS/)
    assert.ok(trial.contracts[5]?.includes("repair_proposal"))
})

test("correcting a lookup and reusing an earlier preflight leave different evidence", async () => {
    const missing = toolCall("describe_dataset", { sourceId: id, tableName: "missing" })
    const lookup = scriptedReads(id, [missing, request, direct])
    assertDraft(await lookup.run())
    assert.partialDeepStrictEqual(lookup.requests[2], { correctionMemory: [
        { tool: "describe_dataset", status: "passed", attempts: 2, probe: true },
    ] })
    const valid = toolCall("validate_query", { sourceId: id, sql })
    const bad = toolCall("validate_query", { sourceId: id, sql: "SELECT COUNT(*) FROM events" })
    const query = scriptedReads(id, [request, valid, bad, valid, direct])
    assertDraft(await query.run())
    assert.partialDeepStrictEqual(query.requests[4], { correctionMemory: [
        { tool: "validate_query", status: "unverified", attempts: 1 },
    ] })
})

test("an old, invalid or hidden inspection cannot project an arbitrary subtree or revive a retired revision", async () => {
    for (const invalid of [
        look("component", { index: 0, revision: 2 }), look("component", { index: 7 }),
        look("component", { index: 0, cursor: 1 }),
        look("issues", { path: ["parameters", "never-echo-key"] }), look("query", { index: 0, cursor: 5 }),
    ]) {
        const trial = scriptedReads(id, [request, broken, invalid, patch(1)])
        assertDraft(await trial.run())
        assert.partialDeepStrictEqual(trial.requests[3], { revision: 1 })
        assert.doesNotMatch(JSON.stringify(trial.requests), /proposalInspection|never-echo/)
    }
    const revised=scriptedReads(id,[request,broken,component,broken,look("component",{index:0}),patch(2)])
    assertDraft(await revised.run())
    assert.partialDeepStrictEqual(revised.requests[4],{revision:2})
    assert.doesNotMatch(JSON.stringify(revised.requests[5]),/proposalInspection|never-echo/)
})

test("inspection cannot renew the same failed proposal or count as an actual submission", async () => {
    const trial = scriptedReads(id, [request, broken, component, broken, component, broken, look("issues"), patch(3)])
    const events: { kind: string; tool?: string; reason?: string }[] = []
    const result = await trial.assistant.turn(assistantInput({ instruction: "查看明细", datasourceIds: [id] }), {
        ...turnOptions, record: event => events.push(event),
    })
    assertDraft(result)
    assert.partialDeepStrictEqual(trial.requests[6], { revision: 3, correctionMemory: [
        { tool: "propose_workspace", attempts: 3, repeated: 2, cached: 2 },
    ] })
    assert.doesNotMatch(JSON.stringify(trial.requests.slice(6)), /never-echo|SELECT id/)
    assert.equal(events.filter(e => e.tool === "propose_workspace" && e.reason === "retry").length, 1)
    assert.equal(events.filter(e => e.tool === "propose_workspace" && e.kind === "tool").length, 2)
    assert.equal(trial.prepared.length, 1)
})

test("repeated inspection without new evidence stops and produces no new tool evidence", async () => {
    const declared = toolCall(request.tool, { ...request.args })
    const trial = scriptedReads(id, [declared, broken, component, component, component, { kind: "finish", blocks: [] }])
    const blocks = await trial.run()
    assert.ok(!blocks.some(block => block.kind === "draft"))
    assert.equal(trial.prepared.length, 0)
    assert.partialDeepStrictEqual(trial.requests.at(-1), { purpose: "explain_failure", stopped: "no_progress" })
    assert.doesNotMatch(JSON.stringify(trial.requests.at(-1)), /never-echo|proposalInspection|correctionMemory/)
})
