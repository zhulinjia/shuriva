import { randomBytes } from "node:crypto"
import { TRANSFORM_TTL_MS } from "../../shared/schemas/transform-access.js"
import { ServiceError } from "../errors.js"

export function expired(): never {
    throw new ServiceError("conflict", "组件数据或授权已变化，请刷新后重试。", "workspace_transform_expired")
}

// Random capabilities identify a single checked response, never a client-selected
// page number or caller-supplied version preview ID. Restart invalidates them.
export class TransformSessionTickets<T> {
    readonly #items = new Map<string, { session: string; expires: number; value: T }>()
    #cleanup?: NodeJS.Timeout

    // Trial scope callbacks can retain model authorization metadata. Release
    // them on expiry even if the user never makes another request.
    private schedule(delay: number) {
        this.#cleanup = setTimeout(() => {
            this.#cleanup = undefined
            const now = performance.now()
            let next = Infinity
            for (const [key, item] of this.#items) {
                if (item.expires <= now) this.#items.delete(key)
                else next = Math.min(next, item.expires)
            }
            if (next < Infinity) this.schedule(next - now)
        }, Math.ceil(delay)).unref()
    }

    issue(session: string, value: T) {
        const key = randomBytes(32).toString("base64url")
        while (this.#items.size >= 256) this.#items.delete(this.#items.keys().next().value!)
        this.#items.set(key, { session, expires: performance.now() + TRANSFORM_TTL_MS, value })
        if (!this.#cleanup) this.schedule(TRANSFORM_TTL_MS)
        return key
    }

    require(session: string, key: string) {
        const entry = this.#items.get(key)
        if (!entry || entry.session !== session || entry.expires <= performance.now()) expired()
        return entry
    }

    consume(key: string) { this.#items.delete(key) }
}
