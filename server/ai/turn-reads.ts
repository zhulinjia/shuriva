import { rejectedInput, parseToolInput, rejectionFeedback } from "./validation-feedback.js"
import { modelToolSchema } from "../../shared/schemas/assistant-trace.js"
import { listCapabilitiesInputSchema } from "./schemas/capability-contracts.js"
import { taskProgressPageSchema } from "./schemas/task-progress-page.js"
import { directoryTools, isDirectoryRead } from "./tools/directory-tools.js"
import type { Call } from "./turn-state.js"
import type { TurnBudget } from "./model-budget.js"
import type { EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import {
    describeDatasetInputSchema, historyLookupSchema, listApiActionsInputSchema, workspaceDescriptionSchema,
} from "./schemas/workspace-tool-input.js"

const historyTools = {
    search_conversation: "parallel", read_conversation: "parallel",
    get_previous_attempts: "parallel", get_workspace_changes: "parallel",
} as const
export function historyItems(tool: string, data: unknown) {
    if (!Object.hasOwn(historyTools, tool) || !data || typeof data !== "object" ||
        !("items" in data) || !Array.isArray(data.items)) return
    return data.items as unknown[]
}

// A read can require its own step without losing lookup, reuse or paging.
const readTools = {
    ...historyTools,
    list_api_actions: "parallel", describe_workspace: "parallel", describe_dataset: "parallel",
    list_workspace_capabilities: "parallel",
    read_task_progress: "parallel", read_workspace_rules: "parallel",
} satisfies Record<string, "parallel" | "single">
type ReadTool = keyof typeof readTools | keyof typeof directoryTools

export function isReadTool(tool: string): tool is ReadTool {
    return Object.hasOwn(readTools, tool) || isDirectoryRead(tool)
}

// Preview every metadata page in a batch. The next decision must see all of
// them, including history and workspace pages which grant no binding on read.
export { isReadTool as requiresPresentation }

// Summarize only public response fields. Never project lookup arguments,
// arbitrary capability keys, SQL, history search text or tool payloads.
export function deferredRead(item: { ref: string; tool: string; data: unknown }, bytes = Buffer.byteLength(JSON.stringify(item))) {
    const { ref, tool, data } = item
    if (!isReadTool(tool) || bytes <= 256) return item
    const marker = { ref, tool, data: { deferred: true } }
    if (!data || typeof data !== "object") return marker
    if (tool === "describe_dataset" && "sourceId" in data && typeof data.sourceId === "string" &&
        "name" in data && typeof data.name === "string") {
        return { ref, tool, data: { deferred: true, sourceId: data.sourceId, name: data.name } }
    }
    if (tool !== "list_workspace_capabilities") return marker
    const { contract, category } = listCapabilitiesInputSchema.shape
    const name = "contract" in data && contract.safeParse(data.contract).data
    const capabilities = "capabilities" in data && data.capabilities
    const groups = capabilities && typeof capabilities === "object"
        ? category.unwrap().options.filter(key => Object.hasOwn(capabilities, key)) : []
    return { ref, tool, data: { deferred: true, ...(name && { contract: name }), ...(groups.length && { categories: groups }) } }
}

// Recall only moves an existing reference into view. It is never a new
// observation, a binding, or a member of a parallel metadata batch.
export function canDeferDelivery(tool: string) {
    return tool === "recall_results" || isReadTool(tool)
}

// Share the revision boundary between the provider schema and turn parser.
// Ordinary reads can carry the first declaration but cannot change it.
const deliveryTools = new Set(["plan_workspace", "propose_workspace", "plan_transform", "inspect_field", "query_dataset", "propose_sql"])
export function isDeliveryTool(tool: string) {
    return deliveryTools.has(tool)
}

export function canBatchRead(tool: string) {
    if (!isReadTool(tool)) return false
    return (isDirectoryRead(tool) ? directoryTools[tool].mode : readTools[tool]) === "parallel"
}

// Validate before applying any declaration, target, evidence or operation.
export function checkBatch(names: readonly string[], single: boolean) {
    if (names.length < 2) return
    const firstInvalid = single ? 1 : names.findIndex(name => !canBatchRead(name))
    if (firstInvalid < 0) return
    const safe = (name: string) => modelToolSchema.safeParse(name).data ?? "unknown_tool"
    const tool = safe(names[firstInvalid]!)
    const cause = single ? "当前每步仅允许一次调用。" : "第 " + (firstInvalid + 1) + " 项 " + tool + " 必须单独调用。"
    throw rejectedInput([{
        code: "metadata_only", stage: "contract", tool, callIndex: firstInvalid, path: ["calls", firstInvalid],
        reason: cause + "本批全部未执行。下一步只提交一个调用，等待结果后再决定后续操作。已有资料可直接复用。",
        batch: { mode: single ? "single" : "reads", tools: names.slice(0, 12).map(safe), count: names.length, firstInvalid, executed: false },
    }])
}
type Read = { tool: ReadTool; key: string; scope?: unknown[]; first?: boolean; zeroRelationKey?: string }
type Reference = { tool: ReadTool | "validate_query"; ref?: string }
type VerifiedRead = Reference & { evidence?: EvidenceBlock; miss?: boolean; emptyPage?: boolean }
type ReadDetail = "same_request" | "same_result" | "empty_page" | "validated"
type Reuse = VerifiedRead & { detail: ReadDetail; cached: boolean; callIndex?: number }

export type ReadDecision = {
    tool: Reference["tool"] | "recall_results"
    ref?: string
    action: "reuse" | "stalled"
    detail: ReadDetail
    cached: boolean
}

// Only canonicalize validated metadata reads. Never trim a physical identifier, merge
// pages or treat a read for one source as evidence for another.
export function metadataRead(tool: string, args: Record<string, unknown>, onlySource?: string): Read | undefined {
    if (tool === "propose_workspace" || tool === "query_dataset") return
    if (isDirectoryRead(tool)) {
        const input = parseToolInput(directoryTools[tool].inputSchema, args)
        if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool })))
        const { sourceId = onlySource, cursor = 0, search = "" } = input.data
        return { tool, key: JSON.stringify([tool, sourceId, cursor, search.toLowerCase()]), scope: [sourceId], first: cursor === 0 }
    }
    switch (tool) {
        case "read_workspace_rules": case "read_task_progress": {
            const input = parseToolInput(taskProgressPageSchema, args)
            if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool })))
            const { cursor = 0, offset = 0 } = input.data
            return { tool, key: JSON.stringify([tool, cursor, offset]), scope: [], first: cursor === 0 && offset === 0 }
        }
        case "search_conversation": case "read_conversation": case "get_previous_attempts": case "get_workspace_changes": {
            const input = parseToolInput(historyLookupSchema, args)
            if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool })))
            const { cursor = 0, search, offset = 0 } = input.data
            return { tool, key: JSON.stringify([tool, search?.toLowerCase(), cursor, offset]), scope: [], first: cursor === 0 && offset === 0 }
        }
        case "describe_workspace": {
            const input = parseToolInput(workspaceDescriptionSchema, args)
            if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool })))
            const { queryId, catalog, componentId, field, cursor = 0 } = input.data
            return { tool, key: JSON.stringify([tool, queryId, catalog, componentId, field, cursor]),
                ...(catalog && { scope: [catalog], first: cursor === 0 }) }
        }
        case "describe_dataset": {
            const input = parseToolInput(describeDatasetInputSchema, args)
            if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool })))
            const { sourceId, tableName, cursor = 0, relationCursor, field, search, compact = false } = input.data
            const key = (offset?: number) => JSON.stringify([tool, sourceId, tableName, cursor, offset, field, search?.toLowerCase(), compact])
            return { tool, key: key(relationCursor), zeroRelationKey: relationCursor === undefined ? key(0) : undefined,
                scope: [sourceId, tableName], first: cursor === 0 && !relationCursor }
        }
        case "list_api_actions": {
            const input = parseToolInput(listApiActionsInputSchema, args)
            if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool })))
            const { sourceId = onlySource, cursor, search } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, cursor, search?.toLowerCase()]), scope: [sourceId], first: cursor === 0 }
        }
        case "list_workspace_capabilities": {
            const input = parseToolInput(listCapabilitiesInputSchema, args)
            if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool })))
            const { sourceId = onlySource, category } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, category, input.data.contract]) }
        }
    }
}

// The first negative lookup answers a real question. Walking past the end of
// a catalog does not, even if each request uses a different cursor.
function emptyPage(tool: string, data: unknown) {
    if (!data || typeof data !== "object") return false
    if (tool === "read_task_progress" || tool === "read_workspace_rules" || Object.hasOwn(historyTools, tool))
        return "items" in data && Array.isArray(data.items) && !data.items.length
    if (isDirectoryRead(tool)) return directoryTools[tool].empty(data)
    if (tool === "describe_workspace") return "catalog" in data && "returned" in data && data.returned === 0
    if (tool === "list_api_actions") return "actions" in data && Array.isArray(data.actions) && !data.actions.length
    return tool === "describe_dataset" && "columns" in data && Array.isArray(data.columns) && !data.columns.length &&
        "relations" in data && Array.isArray(data.relations) && !data.relations.length
}

type Batch = { advanced: boolean; reused: Reuse[] }

/** Store only this turn's authorized, object-scoped references. Model-facing
 * reminders never include memoization keys, raw requests or evidence rows. */
export class TurnReads {
    readonly #verified = new Map<string, VerifiedRead>()
    readonly #catalog = new Map<string, VerifiedRead>()
    readonly #tables = new Set<string>()
    readonly #sourceFacts = new Map<string, number>()
    #workspaceFacts = 0
    #actionFacts = 0
    #batch: Batch = { advanced: false, reused: [] }
    #last: Reuse[] = []
    readonly #preflights = new Map<string, "select" | "mutation">()
    #validated?: "select" | "mutation"

    get observed() { return this.#tables.size }
    get reused() { return this.#last.length > 0 }
    get validated() { return this.#validated }

    // A help page or search result cannot change what the server may bind.
    // A SELECT depends only on definitions and field evidence on its source.
    dependencies({ tool, args }: Call) {
        if (tool === "validate_query" || tool === "propose_sql" || tool === "query_dataset") {
            return [this.#workspaceFacts, typeof args.sourceId === "string" ? this.#sourceFacts.get(args.sourceId) : undefined]
        }
        if (tool === "propose_workspace" || tool === "plan_workspace") return [this.#workspaceFacts, this.#actionFacts, [...this.#sourceFacts]]
    }

    equivalent(read: Read, data: unknown) {
        if (!read.scope || !read.first && emptyPage(read.tool, data)) return
        const earlier = this.#catalog.get(JSON.stringify([read.tool, read.scope, data]))
        if (earlier) this.#verified.set(read.key, earlier)
        return earlier
    }

    record(read: Read, ref: string, evidence: EvidenceBlock | undefined, data: unknown) {
        const empty = emptyPage(read.tool, data)
        const verified: VerifiedRead = { tool: read.tool, ref, evidence,
            miss: isDirectoryRead(read.tool) && read.first && empty, emptyPage: empty && !read.first }
        this.#verified.set(read.key, verified)
        if (read.zeroRelationKey && data && typeof data === "object" && "nextRelationCursor" in data &&
            data.nextRelationCursor === null) this.#verified.set(read.zeroRelationKey, verified)
        if (empty && !read.first) {
            this.#batch.reused.push({ ...verified, detail: "empty_page", cached: false })
            return
        }
        this.#batch.advanced = true
        if (read.scope) this.#catalog.set(JSON.stringify([read.tool, read.scope, data]), verified)
        if (!data || typeof data !== "object") return
        if (read.tool === "describe_workspace" && !("catalog" in data) || historyItems(read.tool, data)?.some(item =>
            !!item && typeof item === "object" && "query" in item && !!item.query)) this.#workspaceFacts++
        if (read.tool === "list_api_actions" && !empty ||
            read.tool === "list_workspace_capabilities" && "capabilities" in data && data.capabilities &&
            typeof data.capabilities === "object" && "action" in data.capabilities) this.#actionFacts++
        if (read.tool !== "describe_dataset" || !("sourceId" in data) || typeof data.sourceId !== "string" ||
            !("name" in data) || !("columns" in data) || !Array.isArray(data.columns)) return
        this.#tables.add(JSON.stringify([data.sourceId, data.name]))
        this.#sourceFacts.set(data.sourceId, (this.#sourceFacts.get(data.sourceId) ?? 0) + 1)
    }

    find(read?: Read) {
        return read && this.#verified.get(read.key)
    }

    // Validate the whole batch before dispatch. Preserve all distinct requests,
    // including cached ones. A later item can also be answered by an earlier one.
    pending(calls: Call[], onlySource?: string) {
        checkBatch(calls.map(call => call.tool), false)
        const unique = new Map<string, Call>()
        for (const [callIndex, call] of calls.entries()) {
            try {
                const read = metadataRead(call.tool, call.args, onlySource)
                if (!read) throw new Error("Missing metadata reader for registered tool")
                if (!unique.has(read.key)) unique.set(read.key, call)
            } catch (error) {
                const issues = rejectionFeedback(error)
                if (!issues) throw error
                throw rejectedInput(issues.map(issue => ({ ...issue, callIndex })))
            }
        }
        return [...unique.values()]
    }

    reuse(prior: VerifiedRead, callIndex?: number, equivalent = false, restored = false) {
        if (restored && !prior.emptyPage && !prior.miss) this.#batch.advanced = true
        this.#batch.reused.push({ ...prior, callIndex, cached: !equivalent,
            detail: prior.emptyPage ? "empty_page" : equivalent ? "same_result" : "same_request" })
    }

    preflight(ref: string, operation?: "select" | "mutation") {
        if (operation) this.#preflights.set(ref, operation)
        else this.#batch.reused.push({ tool: "validate_query", ref, detail: "validated", cached: true })
        this.#validated = this.#preflights.get(ref)
    }

    complete() {
        const batch = this.#batch
        this.#last = batch.reused
        this.#batch = { advanced: false, reused: [] }
        return batch
    }

    discardBatch() {
        this.#batch = { advanced: false, reused: [] }
        this.#last = []
    }

    resumePlanning() {
        this.discardBatch()
        this.#validated = undefined
    }

    prompt(budget: TurnBudget, remainingTools: number, accepted: boolean, correcting: boolean, reviewNeeded = false) {
        const remainingRequests = budget.remainingRequests
        const finalRequest = remainingRequests === 1
        const finalCorrection = correcting && !budget.canCorrect
        const lastChance = !accepted && budget.shouldDeliver(reviewNeeded)
        if (!this.#verified.size && !this.reused && !this.#validated && !correcting && !lastChance && !budget.progress.lastChanceToAdvance && remainingTools > 1) return
        const reusedReads = this.#last.map(({ tool, ref, detail, callIndex }) => ({ tool, ref, detail, callIndex }))
        const first = reusedReads[0]
        const repeatWouldStop = budget.progress.lastChanceToAdvance
        const canSubmit = !accepted && remainingTools > 0
        const instruction = [
            reusedReads.some(item => item.detail === "same_result") && "不同检索返回了相同目录或字段，请参考已有结果。",
            reusedReads.some(item => item.detail === "empty_page") && "请求的页为空，停止翻页。",
            canSubmit && this.#validated === "select" && "已通过预检的只读查询尚未提交。根据交付目标，用 propose_workspace 提交工作台，仅独立查询用 propose_sql。不要重复预检。",
            canSubmit && this.#validated === "mutation" && "写入提案只核对了结构，尚未执行。仅在用户明确要求时用 propose_sql 提交待确认提案。",
            first && "可引用已有结果，避免重复读取。只查仍缺少的资料。",
            !accepted && repeatWouldStop && "原样重复会停止本轮。请复用已有结果，可直接提交、改换方案或补查缺少的依据。",
            !accepted && !remainingTools && "工具次数已用完，只可依据现有结果答复。",
            !accepted && finalRequest && "这是本轮最后一次请求，调用工具后没有机会再作答。",
            lastChance && !finalRequest && (reviewNeeded
                ? "当前预算可能仅够提交和复核。请留出复核机会，停止非必要查阅。"
                : "按本轮请求大小和耗时估算，预算可能不足以继续查阅。"),
            !accepted && finalCorrection && !finalRequest && "这是本轮最后一次修正机会。",
            !accepted && (repeatWouldStop || lastChance || finalCorrection || remainingTools <= 1) &&
                (remainingTools ? "有可独立使用的部分时立即交付完整可验证的子集，多项需求附 taskProgress，标明缺口、原因和下一步。" : "") +
                "无可交付内容时现在就用 explanation 说明已核实的事实、未完成原因和下一步，必要时附 question。",
        ].filter(Boolean).join("")
        this.#last = []
        return {
            ...(first && { reuse: { tool: first.tool, ref: first.ref }, reusedReads }),
            ...(instruction && { instructionOnReuse: instruction }),
            progress: {
                // Ordinary reads already have their tool and ref in results.
                ...(first && { completed: Array.from(new Set(this.#verified.values()), ({ tool, ref }) => ({ tool, ref })) }),
                ...(Number.isFinite(remainingRequests) && { remainingRequests }),
                ...(Number.isFinite(remainingTools) && { remainingTools }),
                remainingBytes: budget.remainingBytes, remainingMs: budget.remainingMs,
                ...(lastChance && { lastChance }),
                ...(reviewNeeded && !accepted && { reserveForReview: true }),
                ...(repeatWouldStop && { repeatWouldStop }),
                ...(finalCorrection && { finalCorrection }),
                next: accepted || !remainingTools ? "finish" : "use_results",
            },
        }
    }
}
