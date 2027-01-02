import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, sep } from "node:path"
import type { TestContext } from "node:test"
import Database from "better-sqlite3"
import { hash } from "argon2"
import { createApplication } from "../../server/application.js"
import { createApp } from "../../server/app.js"
import { createStorage } from "../../server/storage.js"
import type { ExportGrant, RefundGrant, Sandbox, WorkflowPilot } from "../../server/actions/workflow-policy.js"
import { nativeQuery, testAccess } from "./native-query.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { WRITE_HEADERS } from "../server/fixture.js"

export const pageAction = {
    id: "csv", operation: "file.export", version: 1, trigger: { event: "pageSubmit", componentId: "list" },
} as const
export const requestAction = {
    id: "refund", operation: "refund.request", version: 1, trigger: { event: "rowSubmit", componentId: "list" },
} as const

export async function workflowFixture(t: TestContext, sandbox?: Omit<Sandbox, "grants">, options?: { oversizedExport: true }) {
    const resources = new AsyncDisposableStack()
    t.after(() => resources.disposeAsync())
    const directory = mkdtempSync(join(tmpdir(), "shuriva-workflow-"))
    resources.defer(() => {
        const path = realpathSync(directory)
        assert.ok(path.startsWith(realpathSync(tmpdir()) + sep + "shuriva-workflow-"))
        rmSync(path, { recursive: true, force: true })
    })
    const storage = createStorage(join(directory, "app"))
    resources.defer(() => { if (storage.db.open) storage.close() })
    storage.db.prepare("INSERT INTO admin(id, username, password_hash) VALUES (1, ?, ?)").run("admin", await hash("shuriva"))
    const path = join(directory, "test.sqlite")
    const db = new Database(path)
    resources.defer(() => { db.close() })
    db.exec(`CREATE TABLE payments(id INTEGER PRIMARY KEY, buyer TEXT, internal TEXT);
        INSERT INTO payments VALUES (1,'阿岚','不可导出'),(2,'=2+3','不可导出'),(3,'小河','不可导出');`)
    if (options?.oversizedExport) {
        db.prepare("UPDATE payments SET buyer = ?").run("x".repeat(180_000))
        db.exec("INSERT INTO payments SELECT id + 3, buyer, internal FROM payments")
    }
    const grants: ExportGrant[] = []
    const refunds: RefundGrant[] = []
    const workflows: WorkflowPilot = {
        reviewer: "local-operator",
        exports: () => grants,
        refunds: sandbox && { ...sandbox, grants: () => refunds },
    }
    const seed = createApplication(storage, undefined, workflows)
    try {
        const source = await seed.sources.create({ engine: "sqlite", name: "结算验收库", config: { path } })
        const sourceId = source.id
        const base = { sourceId, table: "payments", enabled: true, revision: 1 }
        grants.push({ ...base, columns: ["id", "buyer"] })
        if (sandbox) refunds.push({ ...base, keyField: "id", resourceId: randomUUID() })
        const query = nativeQuery(sourceId, "SELECT id, buyer, internal FROM payments ORDER BY id", "payments", ["id", "buyer", "internal"], {
            id: "records", identity: "id",
            limit: options?.oversizedExport ? 6 : 2,
        })
        const { preferences, tables } = await seed.sources.describe(sourceId)
        const access = testAccess(tables)
        await seed.sources.updateMetadata(sourceId, { ...preferences, access })
        const refs = sandbox ? [pageAction, requestAction] : [pageAction]
        const candidate = { version: 3, title: "结算验收", queries: [query],
            components: [{ type: "table", id: "list", title: "支付记录", queryId: "records" }], actions: refs }
        const document = workspaceDocumentSchema.parse({ ...candidate, actions: refs.map((ref) => seed.catalog.bind(ref, query, tables, access)) })
        const saved = await seed.workspaces.create(document)
        return { storage, sourceId, path, db, grants, refunds, workflows, saved, resources, candidate, directory }
    } finally { await seed.close() }
}

export type WorkflowFixture = Awaited<ReturnType<typeof workflowFixture>>
export async function workflowHttp(fixture: WorkflowFixture) {
    const app = await createApp(fixture.storage, { workflows: fixture.workflows })
    const login = async () => {
        const res = await app.inject({ method: "POST", url: "/api/auth/login", headers: WRITE_HEADERS,
            payload: { username: "admin", password: "shuriva" } })
        assert.equal(res.statusCode, 200)
        return String(res.headers["set-cookie"]).split(";")[0]!
    }
    const session = await login()
    const post = (url: string, payload: object, cookie = session) => app.inject({
        method: "POST", url, headers: { ...WRITE_HEADERS, cookie }, payload,
    })
    const base = "/api/workspaces/" + fixture.saved.id + "/actions/"
    return { app, login, session, post, base }
}
