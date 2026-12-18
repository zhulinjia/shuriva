import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http"
import { test, type TestContext } from "node:test"
import { ApiTransport, validateEndpoint } from "../../server/datasources/api/transport.js"

const none = { kind: "none" } as const
const denied = { code: "forbidden" }
const get = { method: "GET", path: "" }

async function local(t: TestContext) {
    const hits: { url: string; headers: IncomingHttpHeaders; body: string }[] = []
    const pending: ServerResponse[] = []
    const server = createServer(async (request, response) => {
        let body = ""
        for await (const chunk of request) body += String(chunk)
        hits.push({ url: request.url!, headers: request.headers, body })
        response.setHeader("Content-Type", "application/json")
        switch (request.url) {
            case "/v1/redirect": return response.writeHead(302, { location: "/other" }).end("{}")
            case "/v1/compressed": return response.writeHead(200, { "content-encoding": "gzip" }).end("{}")
            case "/v1/large":
                response.write("[")
                return response.end(" ".repeat(2097152) + "]")
            case "/v1/bad": return response.end("bad-secret")
            case "/v1/deep": return response.end("[".repeat(80) + "]".repeat(80))
            case "/v1/empty": return response.writeHead(204).end()
            case "/v1/rate": return response.writeHead(429).end('{"retry":true}')
            case "/v1/stall":
                pending.push(response)
                response.write("[")
                return
            default: return response.end('{"ok":true}')
        }
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    assert.ok(address && typeof address === "object")
    const origin = "http://127.0.0.1:" + address.port
    const before = process.env.SHURIVA_API_ALLOWED_ORIGINS
    process.env.SHURIVA_API_ALLOWED_ORIGINS = origin
    const transport = new ApiTransport()
    t.after(() => {
        if (before === undefined) delete process.env.SHURIVA_API_ALLOWED_ORIGINS
        else process.env.SHURIVA_API_ALLOWED_ORIGINS = before
        transport.close()
        server.closeAllConnections()
        server.close()
    })
    return { hits, pending, transport, server, origin, endpoint: origin + "/v1" }
}

test("only exact deployment origins may opt into private addresses or HTTP without secrets", async t => {
    const { endpoint, origin, hits, transport } = await local(t)
    validateEndpoint("https://example.com", { kind: "bearer" })
    validateEndpoint("https://example.com", { kind: "header", header: "X-API-Key" })
    for (const url of [
        "ftp://example.org", "http://example.org", "https://localhost", "https://127.1", "https://[::ffff:127.0.0.1]",
        "https://[fe80::1]", "https://[::1]", "https://169.254.169.254", "https://10.1.0.1", "https://168.63.129.16",
        "https://0x7f000001", "https://0.0.0.0", "https://[::127.0.0.1]", "https://user:pass@example.com",
        "https://example.com/api?a=b", "https://example.com/fr#secret", "https://example.com/x/%2e%2e",
        origin.replace("127.0.0.1", "localhost"), origin.replace("http:", "https:"),
    ]) assert.throws(() => validateEndpoint(url, none), denied)
    assert.throws(() => validateEndpoint(endpoint, { kind: "basic", user: "u", secret: "p" }), denied)
    assert.throws(() => validateEndpoint("https://example.com", { kind: "header", header: "Host" }), denied)
    await assert.rejects(transport.request("s", "https://example.com", { kind: "bearer" }, get), denied)
    assert.equal(hits.length, 0)
})

test("requests stay inside the service prefix and credentials and routing headers cannot be replaced", async t => {
    const { hits, transport, endpoint } = await local(t)
    for (const path of ["/../", "/.%2e", "/%252e%252e/", "/hidden%2f", "/a\\b", "//example.com", "?x=y", "/?x", "/#x", "/%0d"]) {
        await assert.rejects(transport.request("s", endpoint, none, { ...get, path }), denied)
    }
    for (const name of ["Host", "transfer-encoding", "aUTHorization", "Content-length", "X-Original-URL", "Cookie",
        "X-HTTP-Method-Override", "Proxy-Authorization", "Idempotency-Key", "Bad\r\nHeader"]) {
        await assert.rejects(transport.request("s", endpoint, none, { ...get, headers: { [name]: "v" } }), denied)
    }
    assert.equal(hits.length, 0)
    const result = await transport.request("s", endpoint + "/", none, {
        method: "POST", path: "/users", query: new URLSearchParams({ q: "a&b" }),
        headers: { "X-Language": "zh" }, body: { flag: false, count: 0 }, idempotencyKey: "once-1",
    })
    assert.deepEqual(result, { status: 200, body: { ok: true } })
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.url, "/v1/users?q=a%26b")
    assert.equal(hits[0]?.headers["idempotency-key"], "once-1")
    assert.equal(hits[0]?.headers["x-language"], "zh")
    assert.deepEqual(JSON.parse(hits[0]!.body), { flag: false, count: 0 })
})

test("no redirects or retries, malformed or oversized replies never escape as diagnostics", async t => {
    const { hits, transport, endpoint } = await local(t)
    const read = (path: string) => transport.request("s", endpoint, none, { ...get, path })
    for (const path of ["/redirect", "/bad", "/large", "/deep", "/compressed"]) {
        await assert.rejects(read(path), error => {
            assert.doesNotMatch(String(error), /bad-secret|127\.0\.0\.1/)
            return true
        })
    }
    assert.deepEqual(await read("/empty"), { status: 204, body: null })
    assert.deepEqual(await read("/rate"), { status: 429, body: { retry: true } })
    assert.equal(hits.length, 7)
})

test("cancellation, a saturated source and shutdown never block other sources or leak permits", async t => {
    const { transport, endpoint, server, pending } = await local(t)
    const abort = new AbortController()
    const busy = Array.from({ length: 4 }, () => assert.rejects(
        transport.request("a", endpoint, none, { ...get, path: "/stall" }, abort.signal), { name: "AbortError" }))
    while (pending.length < 4) await once(server, "request").then(() => new Promise(resolve => setImmediate(resolve)))
    await assert.rejects(transport.request("a", endpoint, none, get), { code: "rate_limited" })
    assert.equal((await transport.request("b", endpoint, none, get)).status, 200)
    abort.abort()
    await Promise.all(busy)
    assert.equal((await transport.request("a", endpoint, none, get)).status, 200)
    const stalled = transport.request("a", endpoint, none, { ...get, path: "/stall" })
    await once(server, "request")
    transport.close()
    await assert.rejects(stalled)
    await assert.rejects(transport.request("a", endpoint, none, get), { code: "unavailable" })
})
