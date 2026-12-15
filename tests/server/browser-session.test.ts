import assert from "node:assert/strict"
import test from "node:test"
import { QueryClient } from "@tanstack/react-query"
import { replaceCachedSession, sessionQuery } from "../../src/app/community/auth/session-query.js"
import { api, ApiError } from "../../src/services/api/http.js"
import { browserSession } from "../../src/services/api/session-lifecycle.js"

test("session revalidation clears private caches and ignores a delayed success from the previous session", async (t) => {
    const client = new QueryClient()
    t.after(() => client.clear())
    replaceCachedSession(client, { username: "old" })
    client.setQueryData(["live-ai-providers"], { revision: 1 })
    client.setQueryData(["live-workspaces"], [{ title: "private" }])
    let complete!: (value: Response) => void
    t.mock.method(globalThis, "fetch", (path: string) => path.endsWith("/auth/session")
        ? Promise.resolve(Response.json({}, { status: 401 }))
        : new Promise<Response>((resolve) => { complete = resolve }))
    const oldWrite = api("/settings/ai/providers", { method: "PUT", body: {} })
        .then((state) => client.setQueryData(["live-ai-providers"], state))
    const generation = browserSession.generation
    assert.equal(await client.fetchQuery(sessionQuery), null)
    assert.equal(browserSession.generation, generation + 1)
    assert.equal(client.getQueryData(["live-ai-providers"]), undefined)
    assert.equal(client.getQueryData(["live-workspaces"]), undefined)
    complete(Response.json({ revision: 2 }))
    await assert.rejects(oldWrite, { name: "AbortError" })
    assert.equal(client.getQueryData(["live-ai-providers"]), undefined)
    await client.fetchQuery(sessionQuery)
    assert.equal(browserSession.generation, generation + 1)
})

for (const scenario of [
    { name: "login", initial: null, next: { username: "new" }, response: () => Response.json({}, { status: 401 }) },
    { name: "logout", initial: { username: "old" }, next: null, response: () => Response.json({ username: "old" }) },
]) {
    test(`late session reads cannot overwrite ${scenario.name}`, async (t) => {
        const client = new QueryClient()
        t.after(() => client.clear())
        client.setQueryData(sessionQuery.queryKey, scenario.initial)
        let signal: AbortSignal | null | undefined
        let deliver: (value: Response) => void
        // A server response may already be in progress when the browser aborts.
        t.mock.method(globalThis, "fetch", (_path: string, options: RequestInit) => {
            signal = options.signal
            return new Promise<Response>((resolve) => { deliver = resolve })
        })
        const read = client.fetchQuery(sessionQuery)
        replaceCachedSession(client, scenario.next)
        assert.ok(signal?.aborted)
        deliver!(scenario.response())
        await read
        assert.deepEqual(client.getQueryData(sessionQuery.queryKey), scenario.next)
    })
}

test("a delayed or concurrent 401 only expires the session that made the request", async (t) => {
    const responses: Array<(response: Response) => void> = []
    t.mock.method(globalThis, "fetch", () => new Promise<Response>((resolve) => responses.push(resolve)))
    const listener = t.mock.fn()
    const unsubscribe = browserSession.onExpired(listener)
    t.after(unsubscribe)

    function respondUnauthorized() {
        const respond = responses.shift()
        assert.ok(respond)
        respond(Response.json({ error: "Session expired" }, { status: 401 }))
    }

    const staleRequest = api("/workspaces")
    browserSession.markChanged()
    respondUnauthorized()
    await assert.rejects(staleRequest, ApiError)
    assert.equal(listener.mock.callCount(), 0)

    for (const path of ["/auth/login", "/auth/session"]) {
        const auth = api(path)
        respondUnauthorized()
        await assert.rejects(auth, ApiError)
    }
    assert.equal(listener.mock.callCount(), 0)

    const first = api("/workspaces")
    const second = api("/datasources")
    respondUnauthorized()
    respondUnauthorized()
    await Promise.all([assert.rejects(first, ApiError), assert.rejects(second, ApiError)])
    assert.equal(listener.mock.callCount(), 1)

    unsubscribe()
    const next = api("/workspaces")
    respondUnauthorized()
    await assert.rejects(next, ApiError)
    assert.equal(listener.mock.callCount(), 1)
})
