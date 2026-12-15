import assert from "node:assert/strict"
import { test } from "node:test"
import type { HTTPMethods } from "fastify"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const endpoints: [string, HTTPMethods[]][] = [
    ["/auth/login", ["POST"]],
    ["/auth/logout", ["POST"]],
    ["/auth/session", ["GET"]],
    ["/datasources", ["GET", "POST"]],
    ["/datasources/:id", ["DELETE"]],
    ["/datasources/:id/sqlite-path", ["PUT"]],
    ["/datasources/:id/schema", ["GET"]],
    ["/datasources/:id/metadata", ["PUT"]],
    ["/datasources/:id/file-import", ["POST"]],
    ["/datasources/:id/file-relations/preview", ["POST"]],
    ["/file-import", ["POST"]],
    ["/file-import/preview", ["POST"]],
    ["/workspaces", ["GET", "POST"]],
    ["/workspaces/:id", ["GET", "PUT", "DELETE"]],
    ["/workspaces/:id/versions", ["GET"]],
    ["/workspaces/:id/versions/preview", ["POST"]],
    ["/workspaces/:id/versions/query", ["POST"]],
    ["/workspaces/:id/queries/:queryId", ["GET"]],
    ["/workspaces/:id/query", ["POST"]],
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
    ["/workspaces/display-formula", ["POST"]],
    ["/workspaces/transforms/trial", ["POST"]],
    ["/workspaces/transforms/run", ["POST"]],
    ["/workspaces/transforms/renew", ["POST"]],
    ["/workspaces/transforms/pause", ["POST"]],
    ["/workspaces/transforms/source", ["POST"]],
    ["/workspaces/preview", ["POST"]],
    ["/assistant/evidence-page", ["POST"]],
    ["/assistant/turns", ["POST"]],
    ["/assistant/transform-repair", ["POST"]],
    ["/assistant/transform-cancel", ["POST"]],
    ["/settings/ai", ["GET", "PUT"]],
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
    assert.equal(list.headers["cache-control"], "no-store")
    const page = await app.inject({ method: "GET", url: "/community" })
    assert.notEqual(page.headers["cache-control"], "no-store")
    for (const [path, methods] of endpoints) {
        const pattern = "/api" + path
        const url = pattern.replace(":id", "00000000-0000-4000-8000-000000000002").replace(":queryId", "records")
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
