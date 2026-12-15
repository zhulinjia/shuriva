import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { once } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import type { RefundCommand, ServiceEndpoint } from "../../server/actions/sandbox-api.js"
import { refundCommandSchema } from "../../server/actions/schemas/sandbox-api.js"

type Mode = "accept" | "reject" | "disconnect" | "missing" | "bad" | "timeout" | "redirect" | "echo" | "wrongId" |
    "wrongService" | "wrongSignature" | "duplicate" | "refunded" | "oversize" | "chunked" | "wrongType" | "truncated"
type Receipt = RefundCommand & { status: "accepted" | "rejected"; serviceId: string }

function reply(res: ServerResponse, record: Receipt, mode: Mode, nonce: string, secret: string) {
    const row: Record<string, unknown> = { ...record }
    if (mode === "wrongId") row.executionId = randomUUID()
    if (mode === "wrongService") row.serviceId = randomUUID()
    if (mode === "refunded") row.status = "refunded"
    if (mode === "echo") row.authorization = res.req.headers.authorization
    if (mode === "oversize" || mode === "chunked") row.detail = "x".repeat(8_192)
    let body = JSON.stringify(row)
    if (mode === "bad") body = "{"
    if (mode === "duplicate") body = '{"status":"rejected",' + body.slice(1)
    const signature = createHmac("sha256", secret).update(JSON.stringify(["response", nonce, body])).digest("hex")
    res.setHeader("content-type", mode === "wrongType" ? "text/html" : "application/json")
    res.setHeader("x-sandbox-signature", mode === "wrongSignature" ? "0".repeat(64) : signature)
    if (mode === "timeout") {
        // Progress without completion must not extend the absolute deadline.
        const timer = setInterval(() => res.write(" "), 100)
        res.once("close", () => clearInterval(timer))
        return
    }
    if (mode === "truncated") res.setHeader("content-length", Buffer.byteLength(body) + 1)
    if (mode === "chunked") res.write(body)
    res.end(mode === "chunked" ? "" : body)
}

/** Ephemeral loopback service. The only side effect is an in-memory application receipt. */
export async function startRefundSandbox() {
    const serviceId = randomUUID()
    const secret = randomBytes(32).toString("hex")
    const receipts = new Map<string, Receipt>()
    const targets = new Set<string>()
    const calls = { posts: 0, gets: 0, accepted: 0 }
    const path = "/v1/refund-requests"
    const server = createServer((req, res) => {
        const mode = sandbox.mode
        const { url, method } = req
        if (method === "POST") calls.posts++
        if (method === "GET") calls.gets++
        const nonce = req.headers["x-sandbox-nonce"]
        const auth = req.headers.authorization
        if (!url || req.headers["x-sandbox-service"] !== serviceId || typeof nonce !== "string" || !auth) {
            res.writeHead(401).end()
            return
        }
        let body = ""
        req.setEncoding("utf8")
        req.on("data", (chunk: string) => {
            body += chunk
            if (body.length > 2_048) req.destroy()
        })
        req.once("end", () => {
            const mac = createHmac("sha256", secret).update(JSON.stringify([method, url, serviceId, nonce, body])).digest("hex")
            const expected = Buffer.from("HMAC-SHA256 " + mac)
            if (Buffer.byteLength(auth) !== expected.length || !timingSafeEqual(Buffer.from(auth), expected)) {
                res.writeHead(401).end()
                return
            }
            if (mode === "redirect") {
                res.writeHead(307, { location: "/not-an-approved-path" }).end()
                return
            }
            if (method === "GET" && url.startsWith(path + "/") && body === "") {
                const record = receipts.get(url.slice(path.length + 1))
                if (!record || mode === "missing") res.writeHead(404).end()
                else reply(res, record, mode, nonce, secret)
                return
            }
            if (method !== "POST" || url !== path || req.headers["content-type"] !== "application/json") {
                res.writeHead(400).end()
                return
            }
            let command: RefundCommand
            try {
                command = refundCommandSchema.parse(JSON.parse(body))
            } catch {
                res.writeHead(400).end()
                return
            }
            const { executionId, resourceId, key, digest } = command
            const prior = receipts.get(executionId)
            if (req.headers["idempotency-key"] !== executionId ||
                (prior && (prior.digest !== digest || prior.resourceId !== resourceId || prior.key !== key))) {
                res.writeHead(409).end()
                return
            }
            const target = resourceId + "/" + key
            const record: Receipt = prior ?? {
                ...command, serviceId, status: mode === "reject" || targets.has(target) ? "rejected" : "accepted",
            }
            receipts.set(executionId, record)
            if (!prior && record.status === "accepted") {
                targets.add(target)
                calls.accepted++
            }
            if (mode === "disconnect") res.destroy()
            else reply(res, record, mode, nonce, secret)
        })
    })
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Sandbox did not bind a TCP port")
    const endpoint: ServiceEndpoint = { protocol: "idempotent-refund-status-v1", serviceId, port: address.port, secret }
    const sandbox = {
        endpoint, calls, mode: "accept" as Mode,
        async close() {
            if (!server.listening) return
            const closed = once(server, "close")
            server.close()
            server.closeAllConnections()
            await closed
        },
    }
    return sandbox
}
