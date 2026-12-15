import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { request, type ClientRequest, type IncomingMessage } from "node:http"
import { unavailable } from "./bindings.js"
import { refundCommandSchema, refundReceiptSchema, type RefundCommand } from "./schemas/sandbox-api.js"
import { validSandbox, type Sandbox } from "./workflow-policy.js"

export type { RefundCommand }
export class SandboxNotSent extends Error {}
export type ServiceEndpoint = Pick<Sandbox, "protocol" | "serviceId" | "secret" | "port">
type Outcome = "accepted" | "rejected" | "unknown"

const host = "127.0.0.1"
const path = "/v1/refund-requests"
const timeoutMs = 2_000
const maxResponseBytes = 2_048

function receipt(endpoint: ServiceEndpoint, command: RefundCommand, nonce: string, signature: string, bytes: Buffer): Outcome {
    try {
        const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
        const expected = createHmac("sha256", endpoint.secret).update(JSON.stringify(["response", nonce, body])).digest()
        if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return "unknown"
        const value: unknown = JSON.parse(body)
        // The sandbox signs compact JSON. Reject ambiguous replies with duplicate fields.
        if (JSON.stringify(value) !== body) return "unknown"
        const result = refundReceiptSchema.safeParse(value)
        if (!result.success) return "unknown"
        const row = result.data
        if (row.serviceId !== endpoint.serviceId || row.executionId !== command.executionId || row.resourceId !== command.resourceId ||
            row.key !== command.key || row.digest !== command.digest) return "unknown"
        return row.status
    } catch {
        return "unknown"
    }
}

function receive(response: IncomingMessage, done: (signature: string, bytes: Buffer) => void) {
    const signature = response.headers["x-sandbox-signature"]
    if (response.statusCode !== 200 || response.headers["content-type"] !== "application/json" ||
        response.headers["content-encoding"] !== undefined || typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature) ||
        Number(response.headers["content-length"]) > maxResponseBytes) {
        response.destroy()
        return
    }
    const chunks: Buffer[] = []
    let size = 0
    response.on("data", (chunk: Buffer) => {
        size += chunk.length
        if (size > maxResponseBytes) response.destroy()
        else chunks.push(chunk)
    })
    response.once("end", () => {
        if (response.complete && size <= maxResponseBytes) done(signature, Buffer.concat(chunks))
    })
}

/** One direct connection per operation. A lost reply can only be reconciled with status(). */
export class SandboxApi {
    readonly #endpoint: ServiceEndpoint
    readonly #active = new Set<ClientRequest>()
    #closed = false

    constructor({ protocol, serviceId, port, secret }: ServiceEndpoint) {
        this.#endpoint = { protocol, serviceId, port, secret }
    }

    submit(command: RefundCommand, assertCurrent: () => void) {
        return this.#exchange("POST", command, assertCurrent)
    }

    status(command: RefundCommand, assertCurrent: () => void) {
        return this.#exchange("GET", command, assertCurrent)
    }

    async close() {
        this.#closed = true
        await Promise.all(Array.from(this.#active, (req) => new Promise<void>((resolve) => {
            req.once("close", resolve)
            req.destroy()
        })))
    }

    async #exchange(method: "POST" | "GET", input: RefundCommand, assertCurrent: () => void): Promise<Outcome> {
        const endpoint = this.#endpoint
        const parsed = refundCommandSchema.safeParse(input)
        if (this.#closed || !validSandbox(endpoint) || !parsed.success) unavailable()
        const command = parsed.data
        const { port, serviceId, secret } = endpoint
        const target = method === "POST" ? path : path + "/" + command.executionId
        const body = method === "POST" ? JSON.stringify(command) : ""
        const nonce = randomUUID()
        const mac = createHmac("sha256", secret).update(JSON.stringify([method, target, serviceId, nonce, body])).digest("hex")
        const deadline = performance.now() + timeoutMs
        return new Promise<Outcome>((resolve, reject) => {
            const req = request({
                agent: false, host, port, family: 4, method, path: target, maxHeaderSize: 4_096,
                headers: {
                    connection: "close",
                    authorization: "HMAC-SHA256 " + mac,
                    "x-sandbox-service": serviceId,
                    "x-sandbox-nonce": nonce,
                    ...(method === "POST" && {
                        "content-type": "application/json",
                        "content-length": Buffer.byteLength(body),
                        "idempotency-key": command.executionId,
                    }),
                },
            })
            this.#active.add(req)
            const timer = setTimeout(() => req.destroy(), timeoutMs)
            let attempted = false
            const fail = () => {
                if (method === "POST" && !attempted) reject(new SandboxNotSent())
                else resolve("unknown")
            }
            req.on("error", fail)
            req.once("close", () => {
                clearTimeout(timer)
                this.#active.delete(req)
                fail()
            })
            req.once("information", () => req.destroy())
            req.once("response", (response) => {
                response.once("error", () => resolve("unknown"))
                receive(response, (signature, bytes) => {
                    if (performance.now() < deadline && !req.destroyed) resolve(receipt(endpoint, command, nonce, signature, bytes))
                })
            })
            req.once("socket", (socket) => {
                // No headers or body are flushed until the peer and the live authorization are checked.
                socket.once("connect", () => {
                    if (req.destroyed || this.#closed || socket.remoteAddress !== host || socket.remotePort !== port) {
                        req.destroy()
                        return
                    }
                    try {
                        assertCurrent()
                    } catch (error) {
                        reject(error)
                        req.destroy()
                        return
                    }
                    if (performance.now() >= deadline || this.#closed) req.destroy()
                    else {
                        attempted = true
                        req.end(body)
                    }
                })
            })
        })
    }
}
