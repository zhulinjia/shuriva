import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { ProposalStore } from "../../server/ai/proposal-store.js"
import { workspaceContract } from "../../server/ai/schemas/proposal-parameters.js"
import { parseToolInput } from "../../server/ai/validation-feedback.js"
import { assertDraft, readProposal, scriptedReads, toolCall } from "../fixtures/assistant-input.js"

const id = randomUUID()
const sql = "SELECT id, state AS phase FROM events"
const inspect = toolCall("describe_dataset", { sourceId: id, tableName: "events" })
const hidden = { privateExtra: "unseen-token", anotherSecret: { value: "not-public" } }
const table = { id: "list", type: "table", title: "明细", queryId: "q" }
const control = { field: "phase", operator: "eq", label: "阶段" }
const numbered = { field: "id", operator: "eq", label: "编号" }
const path = (name: string, index: number) => ["candidate", "components", 0, name, index]
const keep = (name: string, index: number) => ({ path: path(name, index), op: "keep_declared" })
const patch = (...edits: object[]) => toolCall("repair_proposal", { revision: 1, edits })
const contract = workspaceContract({ target: "new", componentOnly: false, partialEdit: false, standaloneOnly: false,
    evidence: new Set(), sqlSources: [{ id, tables: [] }] }).inputSchema

test("two control objects are fixed in one explicit decision, without a second proposal or an unsafe echo", async () => {
    const broken = readProposal(id, sql, [{ ...table, controls: [{ ...numbered, ...hidden }, { ...control, ...hidden }] }])
    const original = structuredClone(broken)
    const trial = scriptedReads(id, [inspect, broken, patch(keep("controls", 0), keep("controls", 1))])
    const doc = assertDraft(await trial.run())
    assert.deepEqual(broken, original)
    assert.partialDeepStrictEqual(doc.components[0], { ...table, controls: [numbered, control] })
    assert.equal(trial.prepared.length, 1)
    assert.equal(trial.requests.length, 3)
    for (const name of ["repair_proposal", "describe_dataset", "propose_workspace"]) {
        assert.ok(trial.contracts[2]?.includes(name), name)
    }
    assert.partialDeepStrictEqual(trial.requests[2], {
        editable: [], revision: 1,
        suggestedRepair: { revision: 1, edits: [keep("controls", 0), keep("controls", 1)] },
        objects: [0, 1].map(i => ({ path: path("controls", i), retained: ["field", "label", "operator"] })),
        validation: [0, 1].map(i => ({ code: "unrecognized_keys", path: path("controls", i) })),
    })
    assert.doesNotMatch(JSON.stringify(trial.requests), /privateExtra|unseen-token|anotherSecret|not-public/)
})

test("mixed errors allow metadata lookup and a combined repair of a leaf, column and page filter", async () => {
    const column = { field: "phase", label: "进度", width: 180 }
    const broken = readProposal(id, sql, [{ ...table, columns: [{ ...column, width: 0, ...hidden }],
        pageFilters: [{ ...numbered, ...hidden }], controls: [control] }])
    const detail = toolCall("list_workspace_capabilities", { contract: "component.table" })
    const width = { op: "set", path: [...path("columns", 0), "width"], value: column.width }
    const trial = scriptedReads(id, [inspect, broken, detail, patch(width, keep("columns", 0), keep("pageFilters", 0))])
    const doc = assertDraft(await trial.run())
    assert.partialDeepStrictEqual(doc.components[0], { columns: [column], pageFilters: [numbered], controls: [control] })
    assert.equal(trial.prepared.length, 1)
    assert.equal(trial.requests.length, 4)
    assert.ok(trial.contracts[2]?.includes("list_workspace_capabilities"))
    assert.ok(trial.contracts[3]?.includes("propose_workspace"))
    assert.ok(trial.contracts[3]?.includes("repair_proposal"))
    assert.doesNotMatch(JSON.stringify(trial.requests), /privateExtra|unseen-token|anotherSecret|not-public/)
})

test("a successful SQL preflight still allows choosing between a new proposal and a suggested correction", async () => {
    const broken = readProposal(id, sql, [{ ...table, controls: [{ ...control, ...hidden }] }])
    const trial = scriptedReads(id, [inspect, toolCall("validate_query", { sourceId: id, sql }), broken, patch(keep("controls", 0))])
    assertDraft(await trial.run())
    assert.match(JSON.stringify(trial.requests[2]), /预检.*尚未执行或交付/)
    assert.match(JSON.stringify(trial.requests[3]), /当前问题见 validation/)
    assert.doesNotMatch(JSON.stringify(trial.requests[3]), /尚未提交|用 propose_workspace 提交工作台/)
    assert.ok(trial.contracts[3]?.includes("propose_workspace"))
    assert.ok(trial.contracts[3]?.includes("repair_proposal"))
})

test("the model can decline an object projection and replan when retained properties would lose intent", async () => {
    const broken = readProposal(id, sql, [{ ...table, controls: [{ ...numbered, ...hidden }] }])
    const rebuilt = readProposal(id, sql, [{ ...table, controls: [numbered, control] }])
    const trial = scriptedReads(id, [inspect, broken, rebuilt])
    const doc = assertDraft(await trial.run())
    assert.ok(trial.contracts[2]?.includes("propose_workspace"))
    assert.ok(trial.contracts[2]?.includes("repair_proposal"))
    assert.ok(!trial.contracts[2]?.includes("replan"))
    assert.partialDeepStrictEqual(doc.components[0], { controls: [numbered, control] })
    assert.equal(trial.prepared.length, 1)
})

test("keeping declared properties cannot skip a binding check", async () => {
    const rejected = readProposal(id, sql, [{ ...table, controls: [{ ...control, field: "state", ...hidden }] }])
    const rebound = toolCall("repair_proposal", { revision: 2,
        edits: [{ op: "set", path: [...path("controls", 0), "field"], value: "phase" }] })
    const trial = scriptedReads(id, [inspect, rejected, patch(keep("controls", 0)), rebound])
    const doc = assertDraft(await trial.run())
    assert.partialDeepStrictEqual(trial.requests[3], { revision: 2, validation: [{ code: "control_field" }] })
    assert.partialDeepStrictEqual(doc.components[0], { controls: [control] })
    assert.equal(trial.prepared.length, 1)
})

test("invalid nested SQL metadata and malformed envelopes never reflect arbitrary keys during a correction", () => {
    const store = new ProposalStore()
    const query = { id: "q", datasourceId: id, sql, timeAxis: { field: "observed_at", as: "day", ...hidden } }
    const entry = { ...table, controls: [{ ...control, ...hidden }] }
    for (const args of [
        { mode: "create", candidate: { version: 3, title: "明细", queries: [query], components: [entry] } },
        { mode: "operations", candidate: { operations: [{ type: "query.replace", query }] } },
        { mode: hidden, candidate: { queries: [{ ...query, limit: hidden }] } },
    ]) {
        const parsed = parseToolInput(contract, args)
        assert.ok(!parsed.success)
        store.reject({ kind: "call", tool: "propose_workspace", args }, parsed.validation)
        const ctx = store.context()
        assert.doesNotMatch(JSON.stringify(ctx), /privateExtra|unseen-token|anotherSecret|not-public/)
        if (args.mode === "create") {
            assert.ok(ctx && "objects" in ctx)
            assert.deepEqual(ctx.objects?.map(o => o.path), [path("controls", 0)])
        }
    }
    store.reject({ kind: "call", tool: "propose_sql", args: { sourceId: id, sql, parameters: { limit: hidden } } }, [])
    assert.equal(store.context()?.submitted, undefined)
})

const stored = (controls:object[]) => ({ mode:"create",candidate:{version:3,title:"分析", queries:[{id:"q",datasourceId:id,sql}],components:[{...table, controls}]}})

test("the active revision retains only the filtered submission until cleared or replaced", () => {
    const store = new ProposalStore()
    const proposal = stored([{...control,...hidden}])
    for (const next of ["clear", "reject"]) {
        store.reject({ kind: "call", tool:"propose_workspace",args:proposal }, [])
        const submitted = store.context()?.submitted
        assert.ok(submitted)
        assert.ok(store.active)
        assert.doesNotMatch(JSON.stringify(store.context()), /privateExtra|unseen-token|anotherSecret|not-public/)
        if (next === "reject") store.reject({ kind: "call", tool: "propose_workspace", args: {} }, [])
        else store.clear()
        assert.equal(store.context()?.submitted, undefined)
    }
})

test("component projection can discard a misplaced setting but cannot silently discard binding keys", async () => {
    const root = { op: "keep_declared", path: ["candidate", "components", 0] }
    const broken = readProposal(id, sql, [{ ...table, placeholder: "not-public" }])
    const trial = scriptedReads(id, [inspect, broken, patch(root)])
    assert.partialDeepStrictEqual(assertDraft(await trial.run()).components[0], table)
    assert.doesNotMatch(JSON.stringify(trial.requests), /not-public/)
    for (const key of ["sourceId", "destination", "actions", "script", "__proto__"]) {
        const proposal = readProposal(id, sql, [{ ...table, [key]: "not-public" }])
        const parsed = parseToolInput(contract, proposal.args)
        assert.ok(!parsed.success)
        const store = new ProposalStore()
        store.reject({ kind: "call", tool: proposal.tool, args: { ...proposal.args } }, parsed.validation)
        assert.throws(() => store.apply({ revision: 1, edits: [root] }))
    }
})

test("object correction cannot replace valid values, touch siblings or use a stale or repeated path", () => {
    const proposal = { tool:"propose_workspace",args:stored([{...control,...hidden}, numbered]) }
    const original = structuredClone(proposal)
    const parsed = parseToolInput(contract, proposal.args)
    assert.ok(!parsed.success)
    assert.equal(parsed.validation[0]?.unknownCount, 2)
    const store = new ProposalStore()
    store.reject({ kind: "call", tool: proposal.tool, args: { ...proposal.args } }, parsed.validation)
    const valid = keep("controls", 0)
    for (const edits of [[keep("controls", 1)], [keep("queries", 0)], [valid, valid],
        [{ ...valid, value: { field: "id" } }], [{ ...valid, op: "remove" }],
        [{ ...valid, op: "set", value: numbered }], [{ ...valid, path: ["candidate", "components", 0] }],
        [{ ...valid, path: [...valid.path, "__proto__"] }]]) {
        assert.throws(() => store.apply({ revision: 1, edits }))
    }
    assert.throws(() => store.apply({ revision: 2, edits: [valid] }))
    const fixed = store.apply({ revision: 1, edits: [valid] })
    assert.deepEqual(fixed.args, stored([control,numbered]))
    assert.deepEqual(proposal, original)
    store.reject({ kind: "call", tool: proposal.tool, args: { ...proposal.args } }, parsed.validation)
    assert.throws(() => store.apply({ revision: 1, edits: [valid] }))
    store.clear()
    assert.throws(() => store.apply({ revision: 2, edits: [valid] }))
})
