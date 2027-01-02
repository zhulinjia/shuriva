import assert from "node:assert/strict"
import { test } from "node:test"
import type { HTTPMethods } from "fastify"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const endpoints: [string, HTTPMethods[]][] = [
    ["/auth/login", ["POST"]],
    ["/auth/logout", ["POST"]],
    ["/auth/revoke-others", ["POST"]],
    ["/instance/activity", ["GET"]],
    ["/auth/session", ["GET"]],
    ["/database/grant", ["POST"]],
    ["/database/authorize", ["POST"]],
    ["/database/inspect", ["POST"]],
    ["/database/prepare", ["POST"]],
    ["/database/insert-review", ["POST"]],
    ["/database/reconcile", ["POST"]],
    ["/database/execute", ["POST"]],
    ["/database/cancel", ["POST"]],
    ["/database/status", ["POST"]],
    ["/workspaces/:id/database-history", ["GET"]],
    ["/datasources", ["GET", "POST"]],
    ["/datasources/api", ["POST"]],
    ["/datasources/api/test", ["POST"]],
    ["/datasources/api/import", ["POST"]],
    ["/datasources/api/graphql", ["POST"]],
    ["/datasources/:id/api", ["GET", "PUT"]],
    ["/datasources/:id/connection", ["GET", "POST", "PUT"]],
    ["/datasources/:id", ["DELETE"]],
    ["/datasources/:id/schema", ["GET"]],
    ["/datasources/:id/impact", ["GET"]],
    ["/datasources/:id/repair", ["POST"]],
    ["/datasources/:id/profile", ["POST"]],
    ["/datasources/:id/validate-relation", ["POST"]],
    ["/datasources/:id/catalog", ["POST"]],
    ["/datasources/:id/descriptions", ["POST"]],
    ["/datasources/:id/metadata", ["PUT"]],
    ["/datasources/:id/file-import", ["POST"]],
    ["/datasources/:id/file-relations/preview", ["POST"]],
    ["/file-import", ["POST"]],
    ["/file-import/preview", ["POST"]],
    ["/workspaces", ["GET", "POST"]],
    ["/workspaces/trash", ["GET"]],
    ["/workspaces/:id/manage", ["POST"]],
    ["/workspaces/:id/duplicate", ["POST"]],
    ["/workspaces/:id", ["GET", "PUT", "DELETE"]],
    ["/workspaces/:id/versions", ["GET"]],
    ["/workspaces/:id/versions/preview", ["POST"]],
    ["/workspaces/:id/versions/query", ["POST"]],
    ["/workspaces/:id/query", ["POST"]],
    ["/workspaces/:id/export-options", ["POST"]],
    ["/workspaces/:id/export", ["POST"]],
    ["/workspaces/query-details", ["POST"]],
    ["/workspaces/api/read", ["POST"]],
    ["/workspaces/api/actions/records", ["POST"]],
    ["/workspaces/api/actions/prepare", ["POST"]],
    ["/workspaces/api/actions/confirm", ["POST"]],
    ["/workspaces/api/actions/cancel", ["POST"]],
    ["/workspaces/api/actions/resolve", ["POST"]],
    ["/workspaces/:id/api-actions", ["GET"]],
    ["/workspaces/:id/actions/:actionId/prepare", ["POST"]],
    ["/workspaces/:id/actions/:actionId/execute", ["POST"]],
    ["/workspaces/:id/actions/:actionId/cancel", ["POST"]],
    ["/action-executions/:executionId", ["GET"]],
    ["/workspaces/:id/actions/:actionId/export/prepare", ["POST"]],
    ["/workspaces/:id/actions/:actionId/export/execute", ["POST"]],
    ["/action-downloads", ["POST"]],
    ["/workspaces/:id/actions/:actionId/refund/prepare", ["POST"]],
    ["/workspaces/:id/actions/:actionId/refund/execute", ["POST"]],
    ["/refund-executions/:executionId", ["GET"]],
    ["/workspaces/transforms/trial", ["POST"]],
    ["/workspaces/transforms/run", ["POST"]],
    ["/workspaces/transforms/renew", ["POST"]],
    ["/workspaces/transforms/pause", ["POST"]],
    ["/workspaces/transforms/source", ["POST"]],
    ["/workspaces/preview", ["POST"]],
    ["/assistant/evidence-page", ["POST"]],
    ["/assistant/turns", ["POST"]],
    ["/workspaces/:id/logs", ["GET"]],
    ["/workspaces/:id/logs/runtime", ["POST"]],
    ["/assistant/traces/:id", ["GET"]],
    ["/assistant/executions", ["GET"]],
    ["/assistant/executions/:id", ["GET"]],
    ["/assistant/turns/:id/diagnostics", ["GET"]],
    ["/assistant/transform-repair", ["POST"]],
    ["/assistant/transform-cancel", ["POST"]],
    ["/settings/ai/active", ["POST"]],
    ["/settings/ai/providers", ["GET", "PUT"]],
    ["/settings/ai/test", ["POST"]],
]

test("Community API routes retain their public paths and shared access checks", async (t) => {
    const { app, login } = await createFixture(t)
    const cookie = await login()
    const retired = await app.inject({ method: "POST", url: "/api/ai/generate", headers: { ...WRITE_HEADERS, cookie } })
    assert.equal(retired.statusCode, 404)
    assert.doesNotMatch(retired.body, /<!doctype html>/i)
    const list = await app.inject({ method: "GET", url: "/api/workspaces", headers: { cookie } })
    assert.equal(list.statusCode, 200)
    assert.deepEqual(list.json(), [])
    assert.equal(list.headers["cache-control"], "no-store")
    for (const view of ["summary", "full"]) {
        const obsolete = await app.inject({ method: "GET", url: "/api/workspaces?view=" + view, headers: { cookie } })
        assert.equal(obsolete.statusCode, 400)
    }
    const page = await app.inject({ method: "GET", url: "/community" })
    assert.notEqual(page.headers["cache-control"], "no-store")
    for (const [path, methods] of endpoints) {
        const pattern = "/api" + path
        const url = pattern.replace(":id", "00000000-0000-4000-8000-000000000002")
        for (const method of methods) {
            assert.ok(app.hasRoute({ method, url: pattern }), `Missing ${method} ${pattern}`)
            if (method !== "GET") {
                assert.equal((await app.inject({ method, url })).statusCode, 403, `${method} ${pattern} request origin`)
            }
            if (path !== "/auth/login") {
                const response = await app.inject({ method, url, headers: WRITE_HEADERS })
                assert.equal(response.statusCode, 401, `${method} ${pattern} session`)
                assert.equal(response.headers["cache-control"], "no-store")
            }
        }
    }
})
