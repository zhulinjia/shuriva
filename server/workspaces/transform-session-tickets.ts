import { randomBytes } from "node:crypto"
import { serialize } from "node:v8"
import { TRANSFORM_TTL_MS } from "../../shared/schemas/transform-access.js"
import { ServiceError } from "../errors.js"

export function expired(): never {
    throw new ServiceError("conflict", "组件数据或授权已变化，请刷新后重试。", "workspace_transform_expired")
}

export type Approval = { session: string; key: string; proof: string }

// A session retains at most one proof per saved binding. Replacing a proof
// must never displace another device or another workspace.
export class TransformApprovals {
    readonly #sessions = new Map<string, Map<string, string>>()

    grant({ session, key, proof }: Approval) {
        const grants = this.#sessions.get(session) ?? new Map<string, string>()
        grants.set(key, proof)
        this.#sessions.set(session, grants)
    }

    approved({ session, key, proof }: Approval) {
        return this.#sessions.get(session)?.get(key) === proof
    }

    pruneSessions(active: (session: string) => boolean) {
        for (const session of this.#sessions.keys()) if (!active(session)) this.#sessions.delete(session)
    }

    forget(workspace: string, binding?: string) {
        for (const [session, grants] of this.#sessions) {
            if (binding) grants.delete(workspace + "/" + binding)
            else for (const key of grants.keys()) if (key.startsWith(workspace + "/")) grants.delete(key)
            if (!grants.size) this.#sessions.delete(session)
        }
    }
}

// A read's projection is shared by its trial and lease tickets. Charge it once
// while referenced, plus room for each token, binding reference and callback.
// New requests may wait for expiry under pressure; no live grant is displaced.
const ticketOverhead = 2048
export class TransformTicketMemory {
    readonly #reads = new WeakMap<object, { session: string; bytes: number; references: number }>()
    readonly #usage = new Map<string, number>()
    #total = 0

    constructor(private readonly sessionBytes = 16 * 1024 * 1024, private readonly totalBytes = 64 * 1024 * 1024) {}

    reserve(session: string, read: object) {
        const current = this.#reads.get(read) ?? { session, bytes: serialize(read).length, references: 0 }
        if (session !== current.session) expired()
        const added = ticketOverhead + (current.references ? 0 : current.bytes)
        const used = (this.#usage.get(session) ?? 0) + added
        if (used > this.sessionBytes || this.#total + added > this.totalBytes) {
            throw new ServiceError("rate_limited", "脚本运行凭据占用较高，请稍后重试。", "workspace_transform_busy")
        }
        current.references++
        this.#reads.set(read, current)
        this.#usage.set(session, used)
        this.#total += added
        return () => {
            const released = ticketOverhead + (--current.references ? 0 : current.bytes)
            if (!current.references) this.#reads.delete(read)
            const left = this.#usage.get(session)! - released
            if (left) this.#usage.set(session, left)
            else this.#usage.delete(session)
            this.#total -= released
        }
    }
}

// Random capabilities identify a single checked response, never a client-selected
// page number or caller-supplied version preview ID. Restart invalidates them.
export class TransformSessionTickets<T extends object> {
    readonly #items = new Map<string, { session: string; expires: number; value: T; release: () => void }>()
    #cleanup?: NodeJS.Timeout

    constructor(private readonly memory: TransformTicketMemory) {}

    // Trial scope callbacks can retain model authorization metadata. Release
    // them on expiry even if the user never makes another request.
    private schedule(delay: number) {
        this.#cleanup = setTimeout(() => {
            this.#cleanup = undefined
            const now = performance.now()
            let next = Infinity
            for (const [key, item] of this.#items) {
                if (item.expires <= now) this.consume(key)
                else next = Math.min(next, item.expires)
            }
            if (next < Infinity) this.schedule(next - now)
        }, Math.ceil(delay)).unref()
    }

    issue(session: string, value: T, read: object = value) {
        const key = randomBytes(32).toString("base64url")
        const release = this.memory.reserve(session, read)
        this.#items.set(key, { session, expires: performance.now() + TRANSFORM_TTL_MS, value, release })
        if (!this.#cleanup) this.schedule(TRANSFORM_TTL_MS)
        return key
    }

    require(session: string, key: string) {
        const entry = this.#items.get(key)
        if (!entry || entry.session !== session || entry.expires <= performance.now()) expired()
        return entry
    }

    consume(key: string) {
        const entry = this.#items.get(key)
        if (entry && this.#items.delete(key)) entry.release()
    }
}
