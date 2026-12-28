import { readableField } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import Database from "better-sqlite3"
import { DatasourceService } from "../../server/datasources/service.js"
import { displayChanges, displayColumns } from "../../shared/display-plan/document.js"
import { planSize, type DisplayPlan, type DisplayRule } from "../../shared/schemas/workspace-blocks/display-plan.js"
import { workspaceDocumentSchema, type WorkspaceDocument } from "../../shared/schemas/workspace.js"
import { workspaceResponseSchema, type StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import { VERSION_READ_HEADER } from "../../shared/schemas/workspace-versions.js"
import { createFixture, documentFor, WRITE_HEADERS } from "./fixture.js"

function textRule(expected = "prefix", value = "-"): DisplayRule {
    return { id: randomUUID(), when: { op: "text.startsWith", input: { op: "cell" }, expected }, then: { op: "literal", value } }
}

function firstPlan(document: WorkspaceDocument) {
    return [...displayColumns(document).values()][0]!.plan
}

async function fixture(t: TestContext) {
    const { app, login, createSource, createSqliteFile } = await createFixture(t)
    const cookie = await login()
    const path = createSqliteFile("test", [])
    const sourceId = await createSource(cookie, "Display", path)
    const base = workspaceDocumentSchema.parse({ ...documentFor(sourceId), version: 2 })
    function withRules(rules: DisplayRule[], field = "name") {
        return workspaceDocumentSchema.parse({
            ...base, components: [{ ...base.components[0], columns: [{ field, displayPlan: { version: 1, rules } }] }],
        })
    }
    const headers = { ...WRITE_HEADERS, cookie }
    const root = "/api/workspaces"
    const post = (payload: object, url = root) => app.inject({
        method: "POST", url, headers: { ...headers, [VERSION_READ_HEADER]: randomUUID() }, payload,
    })
    const put = (saved: StoredWorkspace, fields: object) => app.inject({
        method: "PUT", url: root + "/" + saved.id, headers, payload: { revision: saved.revision, ...fields },
    })
    const update = (saved: StoredWorkspace, document: WorkspaceDocument) =>
        put(saved, { document, displayChanges: displayChanges(saved.document, document) })
    const create = async (payload: object) => {
        const result = await post(payload)
        assert.equal(result.statusCode, 201, result.body)
        return workspaceResponseSchema.parse(result.json())
    }
    const metadata = (revision: number, relations: object[], narrow = false) => app.inject({
        method: "PUT", headers, url: "/api/datasources/" + sourceId + "/metadata",
        payload: { revision: revision + 1, tables: [], relations, access: { version: 3, tables: [
            { name: "records", columns: (narrow ? ["id"] : ["id", "name", "status"]).map(readableField) },
            ...(relations.length ? ["first", "second"].map(name => ({ name, columns: ["id","title"].map(readableField) })) : []),
        ] } },
    })
    return { app, headers, root, post, put, update, create, withRules, base, metadata, path,
        secondSource: () => createSource(cookie, "Another", createSqliteFile("another", [])) }
}

test("a repeated create returns the committed display bindings and remains editable at the same revision", async t => {
    const { app, headers, root, withRules, update } = await fixture(t)
    const draft = withRules([textRule()])
    const key = randomUUID()
    const submit = () => app.inject({ method: "POST", url: root, headers: { ...headers, "idempotency-key": key }, payload: draft })
    const first = await submit()
    const replay = await submit()
    assert.equal(first.statusCode, 201, first.body)
    assert.equal(replay.statusCode, 201, replay.body)
    assert.deepEqual(replay.json(), first.json())
    const saved = workspaceResponseSchema.parse(replay.json())
    assert.notEqual(firstPlan(saved.document).rules[0]!.id, firstPlan(draft).rules[0]!.id)
    assert.equal(firstPlan(saved.document).bindingFingerprint?.length, 43)
    const rename = await update(saved, { ...saved.document, title: "已更名" })
    assert.equal(rename.statusCode, 200, rename.body)
    assert.equal((await submit()).statusCode, 409)
    const catalog = await app.inject({ method: "GET", url: root, headers })
    assert.deepEqual(catalog.json<{ id: string }[]>().map(item => item.id), [saved.id])
})

test("workspace saves assign IDs once, preserve replacement identity and prevent undeclared loss or duplicate revisions", async (t) => {
    const { base, withRules, create, update, put } = await fixture(t)
    const temporary = textRule()
    const draft = withRules([temporary])
    const first = await create({ initialDocument: draft, document: { ...draft, title: "Edited" } })
    const original = firstPlan(first.document)
    assert.notEqual(original.rules[0]!.id, temporary.id)
    assert.equal(original.bindingFingerprint?.length, 43)
    const undo = workspaceResponseSchema.parse((await put(first, { history: "undo" })).json())
    assert.deepEqual(firstPlan(undo.document), original)
    const saved = workspaceResponseSchema.parse((await put(undo, { history: "redo" })).json())
    assert.deepEqual(firstPlan(saved.document), original)
    assert.equal((await put(saved, { document: base })).statusCode, 409)
    assert.equal((await put(saved, { document: base, displayChanges: { version: 1, columns: [] } })).statusCode, 409)
    const duplicate = structuredClone(saved.document)
    firstPlan(duplicate).rules[0]!.id = randomUUID()
    assert.deepEqual((await update(saved, duplicate)).json(), saved)
    firstPlan(duplicate).rules[0]!.then.value = "changed"
    assert.equal((await update(saved, duplicate)).statusCode, 400)
    const replaced = structuredClone(saved.document)
    firstPlan(replaced).rules[0]!.then.value = "changed"
    const next = workspaceResponseSchema.parse((await update(saved, replaced)).json())
    assert.equal(next.revision, saved.revision + 1)
    assert.deepEqual(next.document, replaced)
    assert.equal((await update(saved, replaced)).statusCode, 409)
    const deleted = workspaceResponseSchema.parse((await update(next, base)).json())
    assert.equal(displayColumns(deleted.document).size, 0)
    const restored = workspaceResponseSchema.parse((await put(deleted, { history: "restore", targetRevision: saved.revision })).json())
    assert.deepEqual(firstPlan(restored.document), original)
})

test("display checks use the final projection, visit all conditions and reject covered or reordered rules", async (t) => {
    const { base, post, withRules, create, update } = await fixture(t)
    const covered = withRules([textRule(), textRule("prefix-more")])
    assert.equal((await post(covered)).json().code, "workspace_display_overlap")
    const rule = textRule()
    rule.when = { op: "any", items: [{ op: "isEmpty", input: { op: "cell" } }, rule.when] }
    assert.equal((await post(withRules([rule], "id"))).json().code, "workspace_display_type")
    const grouped = withRules([rule])
    grouped.queries[0] = { ...base.queries[0]!, fields: ["total"], identity: undefined, sql: "SELECT COUNT(name) AS total FROM records" }
    const column = grouped.components[0]!
    assert.ok(column.type === "table" && column.columns)
    column.columns[0]!.field = "total"
    assert.equal((await post(grouped)).json().code, "workspace_display_type")
    firstPlan(grouped).rules[0]!.when = { op: "isEmpty", input: { op: "cell" } }
    const aggregate = await create(grouped)
    const altered = structuredClone(aggregate.document)
    altered.queries[0]!.sql = "SELECT COUNT(DISTINCT name) AS total FROM records"
    assert.equal((await update(aggregate, altered)).json().code, "workspace_display_binding")
    const saved = await create(withRules([textRule("first"), textRule("second")]))
    const reversed = structuredClone(saved.document)
    firstPlan(reversed).rules.reverse()
    assert.equal((await update(saved, reversed)).json().code, "workspace_display_identity")
})

test("saved rule identity is local to its projected column, source and authorization scope", async (t) => {
    const { base, withRules, create, update, put, metadata, secondSource } = await fixture(t)
    const saved = await create(base)
    const changed = workspaceResponseSchema.parse((await update(saved, withRules([textRule()]))).json())
    const moved = structuredClone(changed.document)
    moved.queries[0]!.datasourceId = await secondSource()
    delete firstPlan(moved).bindingFingerprint
    assert.equal((await update(changed, moved)).json().code, "workspace_display_binding")
    const renamed = structuredClone(changed.document)
    const table = renamed.components[0]!
    assert.ok(table.type === "table" && "columns" in table && table.columns)
    table.columns[0]!.field = "status"
    assert.equal((await update(changed, renamed)).json().code, "workspace_display_identity")
    const deleted = workspaceResponseSchema.parse((await update(changed, base)).json())
    assert.equal((await metadata(0, [], true)).statusCode, 200)
    assert.equal((await update(deleted, withRules([textRule()]))).statusCode, 400)
    assert.equal((await put(deleted, { history: "undo" })).statusCode, 400)
})

test("unchanged lookup alias and relation ID cannot mask a changed mapping during query, preview or save", async (t) => {
    const { path, root, post, withRules, create, update, metadata } = await fixture(t)
    const db = new Database(path)
    try {
        db.exec("CREATE TABLE first (id INTEGER PRIMARY KEY, title TEXT); CREATE TABLE second (id INTEGER PRIMARY KEY, title TEXT)")
    } finally { db.close() }
    const relation = { id: randomUUID(), fromTable: "records", toTable: "first", mappings: [{ from: "id", to: "id" }], description: "" }
    const configured = await metadata(0, [relation])
    assert.equal(configured.statusCode, 200, configured.body)
    const document = withRules([textRule()])
    delete document.queries[0]!.identity
    document.queries[0]!.sql = "SELECT r.id, r.name, r.status, f.title AS linked FROM records r LEFT JOIN first f ON r.id = f.id"
    document.queries[0]!.fields.push("linked")
    const table = document.components[0]!
    assert.ok(table.type === "table" && table.columns)
    table.columns[0]!.field = "linked"
    const saved = await create(document)
    const remapped = await metadata(1, [{ ...relation, toTable: "second" }])
    assert.equal(remapped.statusCode, 200, remapped.body)
    const reads = t.mock.method(DatasourceService.prototype, "execute")
    const request = { revision: saved.revision, componentId: "table" }
    assert.equal((await post(request, root + "/" + saved.id + "/query")).json().code, "sql_invalid")
    assert.equal((await post({ ...request, targetRevision: 1 }, root + "/" + saved.id + "/versions/query")).json().code,
        "sql_invalid")
    const changed = structuredClone(saved.document)
    firstPlan(changed).rules[0]!.then.value = "Changed"
    assert.equal((await update(saved, changed)).json().code, "sql_invalid")
    delete firstPlan(changed).bindingFingerprint
    const preview = await post({ document: changed, baseline: { id: saved.id, revision: saved.revision }, componentId: "table" }, root + "/preview")
    assert.equal(preview.json().code, "sql_invalid")
    assert.equal(reads.mock.callCount(), 0)
})

test("a retained rule on another source does not turn an unrelated edit into a metadata read", async (t) => {
    const { base, withRules, create, update, secondSource } = await fixture(t)
    const other = await secondSource()
    const mixed = withRules([textRule()])
    mixed.queries.push({ ...base.queries[0]!, datasourceId: other, id: "other" })
    mixed.components.push({ id: "another", title: "Other", type: "table", queryId: "other" })
    const saved = await create(mixed)
    const reads = t.mock.method(DatasourceService.prototype, "describe", async () => { throw new Error("offline") })
    const changed = structuredClone(saved.document)
    changed.components[1]!.title = "Updated"
    const response = await update(saved, changed)
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(reads.mock.callCount(), 0)
    assert.deepEqual(firstPlan(response.json().document), firstPlan(saved.document))
})

test("the final binding fingerprints count towards column and workspace byte budgets", async (t) => {
    const { post, base } = await fixture(t)
    function sizedPlan(target: number): DisplayPlan {
        const rules = Array.from({ length: 5 }, (_, i) => textRule(String(i) + "文".repeat(255), "字".repeat(256)))
        const plan = { version: 1 as const, rules }
        let trim = Math.ceil((planSize(plan) - target) / 3)
        for (const rule of rules) {
            const remove = Math.min(255, trim)
            rule.then.value = rule.then.value.slice(remove)
            trim -= remove
        }
        assert.ok(planSize(plan) <= target && planSize(plan) > target - 3)
        return plan
    }
    for (const [count, bytes] of [[1, 8160], [9, 7260]] as const) {
        const components = Array.from({ length: count }, (_, i) => ({
            ...base.components[0], id: "table" + i, columns: [{ field: "name", displayPlan: sizedPlan(bytes) }],
        }))
        const draft = workspaceDocumentSchema.parse({ ...base, components })
        assert.equal((await post(draft)).json().code, "workspace_display_limit")
    }
})
