import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { localDay, usesClock } from "../../shared/calendar-days.js"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { QueryResultMode, QueryRow } from "../datasources/contracts.js"
import type { WorkspaceSources } from "./runtime.js"

type Pending<T> = { task: Promise<T>; controller: AbortController; readers: number }

/** Share only unfinished work. Each reader can leave without cancelling the other readers. */
class InFlight<T> {
    readonly #pending = new Map<string, Pending<T>>()

    async read(key: string, signal: AbortSignal | undefined, start: (signal: AbortSignal) => Promise<T>) {
        signal?.throwIfAborted()
        let entry = this.#pending.get(key)
        if (!entry) {
            const controller = new AbortController()
            const task = start(controller.signal).finally(() => {
                if (this.#pending.get(key)?.controller === controller) this.#pending.delete(key)
            })
            entry = { task, controller, readers: 0 }
            this.#pending.set(key, entry)
        }
        entry.readers++
        const { task } = entry
        let onAbort: (() => void) | undefined
        try {
            if (!signal) return await task
            return await new Promise<T>((resolve, reject) => {
                onAbort = () => reject(signal.reason)
                signal.addEventListener("abort", onAbort, { once: true })
                if (signal.aborted) onAbort()
                task.then(resolve, reject)
            })
        } finally {
            if (onAbort) signal?.removeEventListener("abort", onAbort)
            if (--entry.readers === 0 && this.#pending.get(key) === entry) {
                this.#pending.delete(key)
                entry.controller.abort()
            }
        }
    }
}

/** One authenticated session and one saved revision. File snapshots keep their own per-request checks. */
export class SharedReads implements WorkspaceSources {
    readonly #metadata = new InFlight<DatasourceSchema>()
    readonly #rows = new InFlight<QueryRow[]>()
    readonly #sources: WorkspaceSources
    readonly isScopeCurrent: WorkspaceSources["isScopeCurrent"]

    constructor(sources: WorkspaceSources) {
        this.#sources = sources
        this.isScopeCurrent = sources.isScopeCurrent?.bind(sources)
    }

    getPublic(id: string) { return this.#sources.getPublic(id) }
    policy(id: string) { return this.#sources.policy?.(id) ?? { version: 3 as const, tables: [] } }

    describe(id: string, signal?: AbortSignal) {
        if (this.getPublic(id)?.engine === "file") return this.#sources.describe(id, signal)
        return this.#metadata.read(id, signal, (shared) => this.#sources.describe(id, shared))
    }

    async execute(
        query: WorkspaceQuery,
        mode: QueryResultMode = "rows",
        options: Parameters<WorkspaceSources["execute"]>[2] = {},
    ) {
        const id = query.datasourceId
        if (this.getPublic(id)?.engine === "file") return this.#sources.execute(query, mode, options)
        const prepared = options.prepared ?? { id, schema: await this.describe(id, options.signal) }
        // Anchored navigation already carries its reference instant in the request key.
        const ranges = [options.period?.range, options.parent?.period?.range, options.link?.period?.range,
            options.chart?.anchor === undefined && options.chart?.range,
            options.link?.params.chart?.anchor === undefined && options.link?.params.chart?.range]
        const evaluatedAt = options.evaluatedAt ?? Date.now()
        const clock = ranges.some(range => range && usesClock(range)) ? evaluatedAt
            : ranges.some(Boolean) ? localDay(new Date(evaluatedAt)) : undefined
        const key = JSON.stringify([
            query, mode, options.pageInfo, options.rowIdentity, options.parent, options.table, options.chart, options.link,
            options.period, clock, options.scopeOwner, prepared.schema.preferences.revision,
        ])
        return this.#rows.read(key, options.signal, (signal) => this.#sources.execute(query, mode, { ...options, prepared, signal, evaluatedAt }))
    }
}
