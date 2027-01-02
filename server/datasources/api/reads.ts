import { createHash, randomBytes } from "node:crypto"
import {
    apiReadParamsSchema, type ApiOperation, type ApiReadParams, type ApiSource, type ApiValues,
} from "../../../shared/schemas/api-source.js"
import { apiPageResultSchema, type ApiPageResult } from "../../../shared/schemas/api-workspace.js"
import { querySchema, type ApiQuery, type WorkspaceQuery } from "../../../shared/schemas/workspace-query.js"
import { ServiceError } from "../../errors.js"
import { batchSize, invalid, parameters } from "./parameters.js"
import { projectResponse, upstream } from "./result.js"
import type { ApiStore } from "./store.js"
import { compileDataset } from "../sql/select.js"

export type Read = (id: string, source: ApiSource, op: ApiOperation, values: ApiValues, signal: AbortSignal,
    fields: string[]) => Promise<{ data: unknown; partial: boolean }>
type Cursor = { expires: number; binding: string; value: string; seen: string[] }
const maxCursors = 512
const lifetime = 5 * 60_000

function digest(value: string) {
    return createHash("sha256").update(value).digest("base64url")
}

export function checkRevision(query: ApiQuery, revisions: Record<string, string>) {
    if (query.api.revision !== revisions[query.table]) {
        throw new ServiceError("conflict", "接口已变更，请重新核对工作台中的接口绑定。")
    }
}

export function authorize(query: ApiQuery, op: ApiOperation | undefined, automatic: boolean, params: ApiReadParams) {
    if (!op?.enabled || op.kind !== "read") throw new ServiceError("forbidden", "该接口未开放读取。")
    if (automatic && !op.automatic) throw new ServiceError("forbidden", "此接口仅支持手动读取。")
    if (new Set(query.fields).size !== query.fields.length ||
        query.fields.some(key => !op.fields.some(f => f.key === key)) ||
        params.sort && !query.fields.includes(params.sort.field)) invalid("请核对接口返回字段及排序。")
    return op
}

export class ApiReads {
    // Only opaque handles cross the browser boundary. No response bodies or input values are cached.
    readonly #cursors = new Map<string, Cursor>()

    clear() { this.#cursors.clear() }

    private resolve(token: string | undefined, binding: string) {
        const now = Date.now()
        for (const [key, entry] of this.#cursors) if (entry.expires <= now) this.#cursors.delete(key)
        if (!token) return
        const entry = this.#cursors.get(token)
        if (!entry || entry.binding !== binding) invalid("翻页信息已失效，请从第一页重新查询。")
        return entry
    }

    private remember(value: string, binding: string, prior?: Cursor) {
        const seen = prior?.seen ?? []
        const hash = digest(value)
        if (seen.includes(hash)) upstream("接口重复返回翻页信息，已停止继续读取。")
        if (seen.length >= maxCursors) invalid("本次翻页已达上限，请缩小查询范围。")
        if (this.#cursors.size >= maxCursors) this.#cursors.delete(this.#cursors.keys().next().value!)
        const token = randomBytes(32).toString("base64url")
        this.#cursors.set(token, { binding, value, expires: Date.now() + lifetime, seen: [...seen, hash] })
        return token
    }

    async read(store: ApiStore, send: Read, input: WorkspaceQuery, request: ApiReadParams,
        automatic: boolean, scope: string, signal: AbortSignal): Promise<ApiPageResult> {
        signal.throwIfAborted()
        const parsed = querySchema.safeParse(input)
        const runtime = apiReadParamsSchema.safeParse(request)
        const model = parsed.success && parsed.data
        if (!model || !model.api || !runtime.success || !scope) invalid("接口查询参数无效。")
        const query = { ...model, api: model.api }
        const { source, revisions } = store.load(query.datasourceId)
        checkRevision(query, revisions)
        const params = runtime.data
        const op = authorize(query, source.operations.find(o => o.id === query.table), automatic, params)
        // A fresh operation read can reproduce only original, unfiltered row projections.
        const projection = compileDataset(query.sql, [{ name: op.id, columns: op.fields.map(f => ({ name: f.key, type: f.type })) }], "sqlite")
        if (!projection.streamable || projection.inspection?.predicate || projection.order.length || query.offset ||
            query.filters.length || query.orderBy || query.fields.some(field => projection.origins.get(field)?.field !== field)) {
            invalid("操作取值需要接口原始记录。")
        }
        // A configured batch can exceed the display limit. Validate it before selecting candidates.
        const size = batchSize(op, Math.min(params.size ?? query.limit, query.limit))
        const binding = digest(JSON.stringify([scope, parsed.data, params.sort, size, Object.entries(params.inputs).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0)]))
        const prior = this.resolve(params.cursor, binding)
        const values = parameters(op, { ...params, size }, prior?.value)
        const { data, partial } = await send(query.datasourceId, source, op, values, signal, query.fields)
        signal.throwIfAborted()
        checkRevision(query, store.load(query.datasourceId).revisions)
        const page = projectResponse(op, data, query.fields, size)
        const { rows, total, truncated } = page
        let cursor: string | undefined
        let more: boolean | undefined
        // A server ignoring the requested page size may skip unseen rows on continuation.
        if (!truncated && op.page.kind === "cursor") {
            more = page.more ?? !!page.cursor
            if (more) {
                if (!page.cursor) upstream("接口未返回所需的下一页信息。")
                cursor = this.remember(page.cursor, binding, prior)
            }
        } else if (!truncated && op.page.kind !== "none") {
            more = page.more ?? (total === undefined ? undefined : (params.page ?? 1) * size < total)
        }
        return apiPageResultSchema.parse({ rows, total, partial, truncated, more, cursor })
    }
}
