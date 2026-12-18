import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createStorage } from "../../server/storage.js"
import { ApiStore } from "../../server/datasources/api/store.js"
import { MetadataStore } from "../../server/datasources/metadata-store.js"
import type { ApiSource } from "../../shared/schemas/api-source.js"

test("credentials remain encrypted and scoped, revisions are stable only across descriptive changes", t => {
    const folder = mkdtempSync(join(tmpdir(), "api-storage-"))
    const storage = createStorage(folder)
    t.after(() => { storage.close(); rmSync(folder, { recursive: true, force: true }) })
    const store = new ApiStore(storage, new MetadataStore(storage))
    const source: ApiSource = { name: "业务", engine: "rest", endpoint: "https://example.com",
        auth: { kind: "bearer", secret: "never-return-this-test-secret" },
        operations: [{ id: "users", name: "名单", kind: "read", enabled: false, automatic: false, ai: false,
            path: "/users", method: "GET", fields: [], inputs: [], result: [], page: { kind: "none" } }] }
    const { id } = store.save({ source, revision: 0 }, () => {})
    const view = store.settings(id)
    assert.ok(view.configured)
    assert.equal(store.load(id).source.auth.secret, source.auth.secret)
    assert.ok(!JSON.stringify([view, storage.db.prepare("SELECT * FROM datasources").all()]).includes(source.auth.secret!))
    const edit = { source: view.source, revision: view.revision }
    assert.throws(() => store.save({ ...edit, source: { ...view.source, endpoint: "https://different.example.com" } }, () => {}, id))
    edit.source.operations[0]!.name = "新名称"
    store.save(edit, () => {}, id)
    assert.throws(() => store.save(edit, () => {}, id), { code: "conflict" })
    const next = store.settings(id)
    assert.deepEqual(next.revisions, view.revisions)
    next.source.operations[0]!.path = "/other"
    store.save({ source: next.source, revision: next.revision }, () => {}, id)
    assert.notEqual(view.revisions.users, store.settings(id).revisions.users)
})
