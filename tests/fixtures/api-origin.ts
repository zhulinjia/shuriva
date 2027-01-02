import { createServer } from "node:http"
import type { TestContext } from "node:test"
import type { ApiOperation, ApiSource } from "../../shared/schemas/api-source.js"
import { createFixture, WRITE_HEADERS } from "../server/fixture.js"

export function operation(patch: Partial<ApiOperation> = {}): ApiOperation {
    return { id: "directory", name: "目录", path: "/list", method: "GET", kind: "read", result: ["items"],
        fields: [{ key: "name", path: ["profile", "name"], type: "string" }], inputs: [],
        page: { kind: "none" }, automatic: false, ai: true, enabled: true, ...patch }
}

export async function apiFixture(t: TestContext, respond: (url: string, body: string) => unknown) {
    const calls: string[] = []
    const http = createServer(async (req, res) => {
        const url = req.url!
        calls.push(url)
        let body = ""
        for await (const chunk of req) body += chunk
        const reply = await respond(url, body)
        if (reply === undefined) return res.destroy()
        res.setHeader("content-type", "application/json")
        res.end(JSON.stringify(reply))
    })
    await new Promise<void>(resolve => http.listen(0, "127.0.0.1", resolve))
    const address = http.address()
    if (!address || typeof address === "string") throw Error("port")
    const endpoint = "http://127.0.0.1:" + address.port
    const old = process.env.SHURIVA_API_ALLOWED_ORIGINS
    process.env.SHURIVA_API_ALLOWED_ORIGINS = endpoint
    t.after(() => {
        if (old === undefined) delete process.env.SHURIVA_API_ALLOWED_ORIGINS
        else process.env.SHURIVA_API_ALLOWED_ORIGINS = old
        http.closeAllConnections()
        http.close()
    })
    const { app, login, storage, createSqliteFile, createSource } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const source: ApiSource = { name: "隔离服务", endpoint, auth: { kind: "none" }, engine: "rest", operations: [operation()] }
    async function save(input: ApiSource = source) {
        const resp = await app.inject({ method: "POST", headers, url: "/api/datasources/api", payload: { source: input, revision: 0 } })
        if (resp.statusCode >= 300) throw Error(resp.body)
        const { id } = resp.json<{ id: string }>()
        const url = "/api/datasources/" + id + "/api"
        const settings = (await app.inject({ method: "GET", headers, url })).json<{ revisions: Record<string, string> }>()
        return { id, url, revisions: settings.revisions }
    }
    return { app, headers, storage, calls, source, save, login, createSqliteFile, createSource }
}
