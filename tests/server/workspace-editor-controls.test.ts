import { workspaceCreateBody } from "../../src/app/community/workspaces/workspace-create-body.js"
import assert from "node:assert/strict"
import test from "node:test"
import { editorControls } from "../../src/app/community/workspaces/editor-controls.js"
import type { WorkspaceDocument } from "../../shared/schemas/workspace.js"

const table = { type: "table" as const, id: "one", title: "列表", queryId: "records" }
const other = { ...table, id: "two" }
const draft: WorkspaceDocument = {
    version: 3, title: "工作台", description: "",
    queries: [{
        id: "records",
        datasourceId: "source",
        table: "records",
        fields: ["id"],
        offset: 0,
        limit: 50,
        filters: [],
        operation: { id: "data.query", version: 2 } as const,
        sql: "SELECT id FROM records",
        identity: "id",
    }],
    components: [table, other],
}
const ready = { draft, busy: false, editingLocked: false, editBlocked: false, dirty: false, saved: true, using: false }

test("use mode retains authorized runtime actions and exports without allowing edits", () => {
    const controls = editorControls({ ...ready, using: true }, () => assert.fail("unexpected edit"), () => assert.fail("reset"))
    controls.apply(draft)
    assert.equal(controls.commitBlock, undefined)
    assert.equal(controls.commitComponents, undefined)
    assert.ok(controls.apiEditorDisabled && controls.scriptsLocked)
    assert.ok(controls.apiActionsEnabled && controls.actionsEnabled && controls.tableExportsEnabled)
})

test("manual changes notify the assistant once and keep sibling blocks intact", () => {
    let changes = 0
    const edits: WorkspaceDocument[] = []
    const controls = editorControls(ready, next => { edits.push(next); return next !== draft }, () => { changes++ })
    controls.apply(draft)
    assert.equal(changes, 0)
    const next = { ...table, title: "改名" }
    controls.commitBlock!(next)
    assert.deepEqual(edits[1]?.components, [next, other])
    assert.equal(edits[1]?.components[1], other)
    controls.commitComponents!([other, next])
    controls.apply({ ...draft, title: "更新" })
    assert.equal(changes, 3)
})

test("pending operations and conflicts disable edits and execution, unsaved work cannot run actions", () => {
    const controls = (part: Partial<Parameters<typeof editorControls>[0]>) =>
        editorControls({ ...ready, ...part }, () => assert.fail("unexpected edit"), () => assert.fail("unexpected reset"))
    for (const flags of [{ busy: true }, { editingLocked: true }]) {
        const blocked = controls(flags)
        assert.equal(blocked.commitComponents, undefined)
        assert.equal(blocked.commitBlock, undefined)
        assert.ok(blocked.scriptsLocked && blocked.apiEditorDisabled)
        assert.ok(!blocked.apiActionsEnabled && !blocked.actionsEnabled)
        blocked.apply(draft)
    }
    const pending = controls({ dirty: true })
    assert.ok(pending.commitComponents && pending.apiEditorDisabled && pending.scriptsLocked)
    assert.ok(!pending.actionsEnabled && !pending.apiActionsEnabled)
    const fresh = controls({ saved: false, dirty: true })
    assert.ok(!fresh.actionsEnabled && !fresh.apiActionsEnabled && !fresh.apiEditorDisabled)
    const open = controls({})
    assert.ok(open.apiActionsEnabled && open.actionsEnabled)
})

test("first save retains undo for removed bindings, but skips a superseded API revision", () => {
    const action = { id: "x", operationId: "publish", datasourceId: "source", revision: "a".repeat(64) }
    const next = { ...action, revision: "b".repeat(64) }
    const before = { ...draft, version: 3 as const, apiActions: [action] }
    assert.deepEqual(workspaceCreateBody(before, draft), { document: draft, initialDocument: before })
    assert.deepEqual(workspaceCreateBody(before, draft, true), draft)
    const changed = { ...before, apiActions: [next] }
    assert.deepEqual(workspaceCreateBody(before, changed), changed)
    const withApi = { ...before, queries: before.queries.map(q => ({ ...q, api: { revision: action.revision } })) }
    const rebound = { ...before, queries: before.queries.map(q => ({ ...q, api: { revision: next.revision } })) }
    assert.deepEqual(workspaceCreateBody(withApi, rebound), rebound)
    const removed = { ...withApi, queries: [], components: [] }
    assert.deepEqual(workspaceCreateBody(withApi, removed, true), removed)
    assert.deepEqual(workspaceCreateBody(withApi, removed), { document: removed, initialDocument: withApi })
})
