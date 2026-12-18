import { lookup } from "node:dns"
import { request as httpRequest, type IncomingMessage } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP, type LookupFunction } from "node:net"
import ipaddr from "ipaddr.js"
import type { ApiAuth } from "../../../shared/schemas/api-source.js"
import { ServiceError } from "../../errors.js"

export type ApiRequest = {
    method: string
    path: string
    query?: URLSearchParams
    headers?: Record<string, string>
    idempotencyKey?: string
    body?: unknown
}

const responseLimit = 2 * 1024 * 1024
const timeout = 10000

function denied(): never {
    throw new ServiceError("forbidden", "请核对 API 目标、路径、请求头和认证方式。")
}

function invalidResponse(): never {
    throw new ServiceError("upstream_failure", "接口响应不符合要求，请检查大小、编码和 JSON 结构。")
}

function allowedAddress(address: string, internal: boolean) {
    const ip = ipaddr.process(address)
    const range = ip.range()
    if (ip.toString() === "168.63.129.16" || ip.toString() === "fd00:ec2::254") return false
    if (range === "unicast") return ip.kind() === "ipv4" || (ip.toByteArray()[0]! >> 5) === 1
    return internal && (range === "private" || range === "uniqueLocal" || range === "loopback")
}

// Validate the records returned to the socket itself. Never resolve a checked name a second time.
function pinnedLookup(internal: boolean): LookupFunction {
    return (host, options, done) => {
        lookup(host, { all: true }, (error, addresses) => {
            if (error || !addresses.length || !addresses.every(item => allowedAddress(item.address, internal))) {
                done(new Error("Endpoint unavailable"), "")
                return
            }
            if (options.all) done(null, addresses)
            else done(null, addresses[0]!.address, addresses[0]!.family)
        })
    }
}

// Check before URL parsing can normalize dot segments, backslashes or encoded separators.
export function checkPath(path: string) {
    if (!path) return
    if (!path.startsWith("/") || path.includes("//") || /[?#\\;\p{Cc}]|%25/iu.test(path)) denied()
    for (const segment of path.split("/")) {
        const decoded = decodeURIComponent(segment)
        if (decoded === "." || decoded === ".." || /[/\\?#;\p{Cc}]/u.test(decoded)) denied()
    }
}

export function headerName(name: string) {
    const key = name.toLowerCase()
    if (!/^[a-z][a-z0-9-]{0,99}$/.test(key) ||
        /^(host|connection|keep-alive|content-.*|transfer-encoding|te|trailer|upgrade|expect|proxy-.*|cookie|set-cookie|accept.*|authorization|forwarded|via|origin|referer|idempotency-key|x-(forwarded|original|rewrite|real-ip|http-method|method-override|host).*)$/.test(key)) denied()
    return key
}

function target(endpoint: string, auth: ApiAuth) {
    try {
        const match = /^https?:\/\/([^/?#@\\\s]+)(\/.*)?$/i.exec(endpoint)
        if (!match || endpoint.trim() !== endpoint || /\p{Cc}/u.test(endpoint)) denied()
        checkPath(match[2] ?? "")
        const url = new URL(endpoint)
        const internal = (process.env.SHURIVA_API_ALLOWED_ORIGINS ?? "").split(",").some(origin => origin.trim() === url.origin)
        if (url.protocol !== "https:" && (!internal || auth.kind !== "none")) denied()
        const host = url.hostname.replace(/^\[|\]$/g, "")
        if (isIP(host) && !allowedAddress(host, internal)) denied()
        if (!internal && /(^|\.)localhost\.?$/.test(host)) denied()
        if (auth.kind === "basic" && (!auth.user || /[:\p{Cc}]/u.test(auth.user))) denied()
        if (auth.kind === "header") headerName(auth.header ?? "")
        if (auth.kind === "none" && auth.secret || auth.kind !== "basic" && auth.secret && /[^\x20-\x7e]/.test(auth.secret)) denied()
        return { url, internal }
    } catch { return denied() }
}

export function validateEndpoint(endpoint: string, auth: ApiAuth): void {
    target(endpoint, auth)
}

export class RequestNotSent extends ServiceError {}

// This step is shared by write review and dispatch. It does not open a socket or perform DNS lookups.
export function prepareRequest(endpoint: string, auth: ApiAuth, request: ApiRequest) {
    const { url, internal } = target(endpoint, auth)
    const { path, method, query } = request
    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method) || method === "GET" && request.body !== undefined) denied()
    checkPath(path)
    if (path) url.pathname = url.pathname.replace(/\/$/, "") + path
    if (query) url.search = query.toString()
    const body = JSON.stringify(request.body)
    if (url.href.length > 16384 || body && Buffer.byteLength(body) > 1024 * 1024) denied()
    const headers = requestHeaders(auth, request.headers, body)
    if (request.idempotencyKey !== undefined) {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(request.idempotencyKey)) denied()
        headers["idempotency-key"] = request.idempotencyKey
    }
    return { url, internal, method, body, headers }
}

function requestHeaders(auth: ApiAuth, custom: ApiRequest["headers"], body?: string) {
    const headers: Record<string, string> = { accept: "application/json", "accept-encoding": "identity", connection: "close" }
    if (auth.kind !== "none") {
        if (!auth.secret) denied()
        if (auth.kind === "header") headers[headerName(auth.header!)] = auth.secret
        else if (auth.kind === "bearer") headers.authorization = "Bearer " + auth.secret
        else if (auth.kind === "basic") headers.authorization = "Basic " + Buffer.from(auth.user + ":" + auth.secret).toString("base64")
        else denied()
    }
    if (body !== undefined) {
        headers["content-type"] = "application/json"
        headers["content-length"] = String(Buffer.byteLength(body))
    }
    for (const [name, value] of Object.entries(custom ?? {})) {
        const key = headerName(name)
        if (key in headers || /[^\x20-\x7e]/.test(value)) denied()
        headers[key] = value
    }
    if (Buffer.byteLength(JSON.stringify(headers)) > 16384) denied()
    return headers
}

function boundJson(value: unknown, depth = 0) {
    if (depth > 32) invalidResponse()
    if (value && typeof value === "object") {
        for (const item of Object.values(value)) boundJson(item, depth + 1)
    }
}

async function readJson(response: IncomingMessage) {
    try {
        const status = response.statusCode
        const encoding = response.headers["content-encoding"]
        if (!status || status >= 300 && status < 400 || encoding && encoding !== "identity" ||
            Number(response.headers["content-length"]) > responseLimit) invalidResponse()
        const chunks: Buffer[] = []
        let size = 0
        for await (const chunk of response) {
            size += chunk.length
            if (size > responseLimit) invalidResponse()
            chunks.push(chunk)
        }
        if (!response.complete || !size && status !== 204) invalidResponse()
        const body: unknown = size ? JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) : null
        boundJson(body)
        return { status, body }
    } finally { response.destroy() }
}

export class ApiTransport {
    readonly #active = new Map<string, number>()
    readonly #shutdown = new AbortController()
    #total = 0

    close() { this.#shutdown.abort() }

    async request(sourceId: string, endpoint: string, auth: ApiAuth, request: ApiRequest, signal?: AbortSignal) {
        signal?.throwIfAborted()
        if (this.#shutdown.signal.aborted) throw new RequestNotSent("unavailable", "API 连接已关闭。")
        const count = this.#active.get(sourceId) ?? 0
        if (count >= 4 || this.#total >= 32) throw new RequestNotSent("rate_limited", "接口请求较多，请稍后再试。")
        const { url, internal, method, body, headers } = prepareRequest(endpoint, auth, request)
        this.#active.set(sourceId, count + 1)
        this.#total++
        const deadline = AbortSignal.timeout(timeout)
        const stop = AbortSignal.any([this.#shutdown.signal, deadline, ...signal ? [signal] : []])
        try {
            const send = url.protocol === "https:" ? httpsRequest : httpRequest
            const response = await new Promise<IncomingMessage>((resolve, reject) => {
                // Fresh direct sockets keep validation and credentials scoped to this request.
                const req = send(url, {
                    method, headers, lookup: pinnedLookup(internal), agent: false, signal: stop, rejectUnauthorized: true,
                }, resolve)
                req.on("error", reject)
                req.end(body)
            })
            if (request.idempotencyKey && response.statusCode === 202) {
                // The provider need not send a receipt body for an asynchronously accepted write.
                response.destroy()
                return { status: 202, body: null }
            }
            return await readJson(response)
        } catch (error) {
            signal?.throwIfAborted()
            if (error instanceof ServiceError) throw error
            if (deadline.aborted) throw new ServiceError("upstream_failure", "接口响应超时。")
            throw new ServiceError("upstream_failure", "接口请求失败，请检查网络、服务和返回格式。")
        } finally {
            const remaining = this.#active.get(sourceId)! - 1
            if (remaining) this.#active.set(sourceId, remaining)
            else this.#active.delete(sourceId)
            this.#total--
        }
    }
}
