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
    ["/workspaces/:id/queries/:queryId", ["GET"]],
    ["/workspaces/:id/query", ["POST"]],
    ["/workspaces/preview", ["POST"]],
    ["/ai/generate", ["POST"]],
    ["/settings/ai", ["GET", "PUT"]],
    ["/settings/ai/active", ["POST"]],
    ["/settings/ai/providers", ["GET", "PUT"]],
    ["/settings/ai/test", ["POST"]],
]

test("Community API routes retain their public paths and shared access checks", async (t) => {
    const { app } = await createFixture(t)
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
            }
        }
    }
})
