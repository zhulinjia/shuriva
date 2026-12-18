import type { Storage } from "../storage.js"
import { aiFailure } from "./failure.js"

export type ModelLimits = {
    allowedOrigins?: readonly string[]
    dailyRequests?: number
    dailyTokens?: number
}

type Totals = { requests: number; tokens: number; reserved: number; denied: number }
type Usage = { inputTokens?: number; outputTokens?: number; totalTokens?: number }

function httpsOrigin(origin: string) {
    const url = URL.parse(origin)
    if (!url || url.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/") {
        throw new Error("模型服务白名单必须为 HTTPS 来源。")
    }
    return url.origin
}

function permits(allowed: ReadonlySet<string> | undefined, destination: string) {
    if (!allowed) return true
    const url = URL.parse(destination)
    return !!url && url.protocol === "https:" && !url.username && !url.password && allowed.has(url.origin)
}

function count(value: number | undefined): value is number {
    return value !== undefined && Number.isSafeInteger(value) && value >= 0
}

function chargedTokens(usage: Usage | undefined, estimate: number) {
    if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) return estimate
    const total = Math.max(usage.inputTokens + usage.outputTokens, usage.totalTokens ?? 0)
    return count(total) && total > 0 ? total : estimate
}

function withLedger<T>(work: () => T) {
    try {
        return work()
    } catch {
        throw aiFailure("ai_usage_unavailable")
    }
}

/** One SQLite ledger per installation. No prompt, model name, address or credential is persisted. */
export class ModelPolicy {
    readonly #allowed?: ReadonlySet<string>
    readonly #dailyRequests?: number
    readonly #dailyTokens?: number

    constructor(private readonly db: Storage["db"], limits: ModelLimits = {}, private readonly now = () => new Date()) {
        const { allowedOrigins, dailyRequests, dailyTokens } = limits
        if ((dailyRequests !== undefined && !count(dailyRequests)) || (dailyTokens !== undefined && !count(dailyTokens))) {
            throw new Error("模型每日限额必须为非负整数。")
        }
        this.#allowed = allowedOrigins && new Set(allowedOrigins.map(httpsOrigin))
        this.#dailyRequests = dailyRequests
        this.#dailyTokens = dailyTokens
    }

    get limitsTokens() { return this.#dailyTokens !== undefined }

    private totals(day: string) {
        const row = this.db.prepare("SELECT requests, tokens, reserved, denied FROM ai_daily_usage WHERE day = ?").get(day) as Totals | undefined
        if (row && !Object.values(row).every(count)) throw new Error("Invalid daily counters")
        return row ?? { requests: 0, tokens: 0, reserved: 0, denied: 0 }
    }

    snapshot() {
        const day = this.now().toISOString().slice(0, 10)
        return { day, ...withLedger(() => this.totals(day)), dailyRequests: this.#dailyRequests, dailyTokens: this.#dailyTokens }
    }

    // Reserve synchronously at the last pre-fetch boundary. A crash leaves the reservation charged for that UTC day.
    reserve(destination: string, bytes: number, outputLimit: number) {
        const day = this.now().toISOString().slice(0, 10)
        const estimate = bytes + outputLimit
        if (!count(bytes) || !count(outputLimit) || !count(estimate)) throw aiFailure("ai_usage_unavailable")
        const allowed = permits(this.#allowed, destination)
        const denied = withLedger(() => this.db.transaction(() => {
            this.db.prepare("INSERT INTO ai_daily_usage(day) VALUES (?) ON CONFLICT(day) DO NOTHING").run(day)
            const { requests, tokens, reserved } = this.totals(day)
            const blocked = !allowed || (this.#dailyRequests !== undefined && requests >= this.#dailyRequests) ||
                (this.#dailyTokens !== undefined && estimate > this.#dailyTokens - tokens - reserved)
            const change = blocked
                ? this.db.prepare("UPDATE ai_daily_usage SET denied = denied + 1 WHERE day = ?").run(day)
                : this.db.prepare("UPDATE ai_daily_usage SET requests = requests + 1, reserved = reserved + ? WHERE day = ?").run(estimate, day)
            if (change.changes !== 1) throw new Error("Missing daily ledger update")
            return blocked
        }).immediate())
        if (denied) throw aiFailure(allowed ? "ai_daily_budget_exhausted" : "ai_endpoint_blocked")
        let completed = false
        return (usage?: Usage) => {
            if (completed) return
            const charged = chargedTokens(usage, estimate)
            withLedger(() => {
                const change = this.db.prepare(
                    "UPDATE ai_daily_usage SET reserved = reserved - ?, tokens = tokens + ? WHERE day = ? AND reserved >= ?",
                ).run(estimate, charged, day, estimate)
                if (change.changes !== 1) throw new Error("Missing model reservation")
            })
            completed = true
        }
    }
}
