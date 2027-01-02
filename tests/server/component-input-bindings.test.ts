import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { bindControls } from "../../server/ai/control-plan.js"
import { checkDraft } from "../../server/ai/draft-validation.js"
import { bindReadInputs } from "../../server/ai/proposal-queries.js"
import { redactFilters } from "../../server/ai/workspace-filter-values.js"
import { projectTarget, restoreTarget } from "../../server/ai/targeted-edit.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { workspaceContract } from "../../server/ai/schemas/proposal-parameters.js"

const source = randomUUID()
const other = randomUUID()
const columns = [{ name: "id", type: "INTEGER", primaryKeyPosition: 1, nullable: false },
    { name: "name", type: "TEXT" }, { name: "region", type: "TEXT" }]
const table = { name: "events", columns }
const sources = new Map([source, other].map(id => [id, { engine: "sqlite" as const, tables: [table], primaryKeyTables: [table] }]))
const query = { id: "q", sql: "SELECT id, name, region FROM events", datasourceId: source }
const list = { type: "table", id: "list", title: "列表", queryId: "q" }
const page = { id: "area", field: "region", label: "区域", operator: "eq", defaultValue: "private-default" }
const contract = workspaceContract({ target: "new", evidence: new Set(), standaloneOnly: false,
    componentOnly: false, partialEdit: false, sqlSources: [] })

function bind(components: object[], queries = [query]) {
    const proposal = { mode: "create" as const, candidate: { version: 3, title: "记录", queries, components } }
    if (!contract.inputSchema.safeParse(proposal).success) return
    const reads = bindReadInputs(proposal, sources)
    assert.deepEqual(reads.issues, [])
    const bound = bindControls(reads.proposal, undefined, () => sources)
    return workspaceDocumentSchema.safeParse(bound.proposal?.candidate).data
}

test("page filters declare once in either order and bind each explicit receiving field", () => {
    const definition = { ...list, pageFilters: [page] }
    const ref = { ref: "area", field: "name" }
    const receive = (entry: object) => ({ ...list, id: "other", queryId: "r", pageFilters: [entry] })
    const queries = [query, { ...query, id: "r", datasourceId: other }]
    for (const components of [[definition, receive(ref)], [receive(ref), definition]]) {
        const doc = bind(components, queries)
        const recipient = doc?.components.find(c => c.id === "other")
        assert.ok(recipient?.type === "table")
        assert.deepEqual(recipient.pageFilters, [{ ...page, field: "name", valueType: "text" }])
    }
    for (const bad of [page, { ...ref, ref: "missing" }, { ...ref, operator: "contains" },
        { ...ref, field: "id" }, { ...ref, field: "missing" }, { ...ref, valueType: "text" }]) {
        assert.equal(bind([definition, receive(bad)], queries), undefined)
    }
    const single = bind([definition, { ...list, id: "other", queryId: "r" }], queries)
    assert.ok(single?.components[1]?.type === "table" && !single.components[1].pageFilters)
})

test("row details infer only a projected identity of the same source and table", () => {
    const detail = { type: "detail", id: "detail", title: "明细", queryId: "r", rowFrom: { componentId: "list" } }
    const read = { ...query, id: "r" }
    assert.partialDeepStrictEqual(bind([list, detail], [query, read])?.components[1], { rowFrom: { componentId: "list", keyField: "id" } })
    assert.equal(bind([list, detail], [query, { ...read, datasourceId: other }]), undefined)
    for (const sql of ["SELECT name FROM events", "SELECT name AS id FROM events"]) {
        assert.equal(bind([list, detail], [{ ...query, sql }, read]), undefined)
    }
    assert.equal(bind([list, { ...detail, rowFrom: { componentId: "list", keyField: "name" } }], [query, read]), undefined)
})

test("a private default follows the original SQL column, including after a selected component is restored", () => {
    const original = bind([{ ...list, pageFilters: [page] }])!
    const redacted = redactFilters(original)
    const target = projectTarget(original, list.id)
    for (const [sql, valid] of [[query.sql + " ORDER BY id", true], ["SELECT id, name, name AS region FROM events", false]] as const) {
        const replace = (doc: WorkspaceDocument) => ({ ...doc, queries: [{ ...doc.queries[0]!, sql }] })
        const checked = checkDraft(replace(redacted.current!), redacted, sources, {})
        assert.equal("document" in checked, valid)
        const restored = restoreTarget(target, { kind: "draft", mode: "edit", document: replace(target.document) }, undefined, sources)
        assert.equal(restored.kind === "draft", valid)
        if (!valid) assert.doesNotMatch(JSON.stringify([checked, restored]), /private-default/)
    }
})

test("a selected SQL edit revalidates the page filter type even without an initial value", () => {
    const current = bind([{ ...list, pageFilters: [{ ...page, defaultValue: undefined }] }])!
    const target = projectTarget(current, list.id)
    const changed = { ...current.queries[0]!, sql: "SELECT id, name, id AS region FROM events" }
    const document = { ...target.document, queries: [changed] }
    assert.equal(restoreTarget(target, { kind: "draft", mode: "edit", document }, undefined, sources).kind, "question")
})

test("a component selection offers local controls but no shared page changes", () => {
    const selected = workspaceContract({ target: "edit", evidence: new Set(), standaloneOnly: false,
        componentOnly: true, partialEdit: false, sqlSources: [] })
    const accepts = (changes: object) => selected.inputSchema.safeParse({ mode: "operations", candidate: {
        operations: [{ type: "component.update", componentId: list.id, changes }],
    } }).success
    assert.ok(accepts({ controls: [{ field: "region", operator: "eq" }] }))
    assert.equal(accepts({ title: "新标题", pageFilters: null }), false)
})
