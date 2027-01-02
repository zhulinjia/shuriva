import { rejectedInput, parseToolInput, rejectionFeedback } from "./validation-feedback.js"
import { historyTools, checkBatch, isReadTool, type ReadTool } from "./decision-capabilities.js"
import { contractSchema, listCapabilitiesInputSchema } from "./schemas/capability-contracts.js"
import { taskProgressPageSchema } from "./schemas/task-progress-page.js"
import { directoryTools, isDirectoryRead } from "./tools/directory-tools.js"
import type { Call } from "./turn-state.js"
import type { TurnBudget } from "./model-budget.js"
import type { EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import {
    describeDatasetInputSchema, historyLookupSchema, listApiActionsInputSchema, workspaceDescriptionSchema, validateSqlSchema,
} from "./schemas/workspace-tool-input.js"

export function historyItems(tool: string, data: unknown) {
    if (!Object.hasOwn(historyTools, tool) || !data || typeof data !== "object" ||
        !("items" in data) || !Array.isArray(data.items)) return
    return data.items as unknown[]
}

// Preview every metadata page in a batch. The next decision must see all of
// them, including history and workspace pages which grant no binding on read.
export { isReadTool, isReadTool as requiresPresentation }

// Position within this response's matches. A filtered lookup's total is
// not the size of a table, and an empty last page has no reliable start.
function pagePosition(page: unknown) {
    if (!page || typeof page !== "object" || !("returned" in page) || !("total" in page) || !("nextCursor" in page)) return
    const { returned, total, nextCursor } = page
    if (typeof returned !== "number" || typeof total !== "number" || !Number.isSafeInteger(returned) ||
        !Number.isSafeInteger(total) || returned <= 0 || returned >= total) return
    const end = nextCursor === null ? total : nextCursor
    if (typeof end !== "number" || !Number.isSafeInteger(end) || end < returned || end > total) return
    return { cursor: end - returned, returned }
}

// Summarize only public response fields. Never project lookup arguments,
// arbitrary capability keys, SQL, history search text or tool payloads.
export function deferredRead(item: { ref: string; tool: string; data: unknown }, bytes = Buffer.byteLength(JSON.stringify(item))) {
    const { ref, tool, data } = item
    if (!isReadTool(tool) || bytes <= 256) return item
    const marker = { ref, tool, data: { deferred: true } }
    if (!data || typeof data !== "object") return marker
    if (tool === "describe_dataset" && "sourceId" in data && typeof data.sourceId === "string" &&
        "name" in data && typeof data.name === "string") {
        const columnPage = pagePosition(data)
        const relationPage = "relationPage" in data && pagePosition(data.relationPage)
        return { ref, tool, data: { deferred: true, sourceId: data.sourceId, name: data.name,
            ...(columnPage && { columnPage }), ...(relationPage && { relationPage }) } }
    }
    if (tool !== "list_workspace_capabilities") return marker
    const { contract, category } = listCapabilitiesInputSchema.shape
    const name = "contract" in data && contract.safeParse(data.contract).data
    const section = name && "section" in data && typeof data.section === "string" &&
        contractSchema(name, data.section) && data.section
    const capabilities = "capabilities" in data && data.capabilities
    const groups = capabilities && typeof capabilities === "object"
        ? category.unwrap().options.filter(key => Object.hasOwn(capabilities, key)) : []
    return { ref, tool, data: { deferred: true, ...(name && { contract: name }), ...(section && { section }),
        ...(groups.length && { categories: groups }) } }
}

type Read = { tool: ReadTool; key: string; scope?: unknown[]; first?: boolean; zeroRelationKey?: string }
type Reference = { tool: ReadTool | "validate_query"; ref?: string }
type VerifiedRead = Reference & { evidence?: EvidenceBlock; miss?: boolean; emptyPage?: boolean }
type ReadDetail = "restored" | "same_request" | "same_result" | "empty_page" | "validated"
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
    if (tool === "propose_workspace") return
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
            const { queryId, catalog, componentId, field, layoutNodeId, cursor = 0 } = input.data
            return { tool, key: JSON.stringify([tool, queryId, catalog, componentId, field, cursor, layoutNodeId]),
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
            const { sourceId = onlySource, category, contract, section } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, category, contract, section]) }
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
    readonly #sourceFacts = new Map<string, Set<string>>()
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
    queryDependencies(sourceId: unknown) {
        return [this.#workspaceFacts, typeof sourceId === "string" ? this.#sourceFacts.get(sourceId)?.size : undefined]
    }

    dependencies({ tool, args }: Call) {
        if (tool === "validate_query" || tool === "propose_sql") return this.queryDependencies(args.sourceId)
        if (tool === "propose_workspace") return [this.#workspaceFacts, this.#actionFacts,
            Array.from(this.#sourceFacts, ([source, fields]) => [source, fields.size])]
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
        // A different page size or description cannot grant a new binding.
        const facts = this.#sourceFacts.get(data.sourceId) ?? new Set<string>()
        facts.add(JSON.stringify([data.name]))
        for (const column of data.columns) {
            if (column && typeof column === "object" && "name" in column)
                facts.add(JSON.stringify([data.name, column.name]))
        }
        if ("relations" in data && Array.isArray(data.relations)) {
            for (const relation of data.relations) facts.add(JSON.stringify([data.name, "relation", relation]))
        }
        this.#sourceFacts.set(data.sourceId, facts)
    }

    find(read?: Read) {
        return read && this.#verified.get(read.key)
    }

    // Validate the whole batch before dispatch. Preserve all distinct requests,
    // including cached ones. A later item can also be answered by an earlier one.
    pending(calls: Call[], onlySource?: string) {
        checkBatch(calls.map(call => call.tool), false, calls.map(call => call.args))
        const unique = new Map<string, Call>()
        for (const [callIndex, call] of calls.entries()) {
            try {
                if (call.tool === "validate_query") {
                    const input = parseToolInput(validateSqlSchema, call.args)
                    if (!input.success) throw rejectedInput(input.validation.map(issue => ({ ...issue, tool: call.tool })))
                    call.args = input.data
                    const key = JSON.stringify([call.tool, input.data])
                    if (!unique.has(key)) unique.set(key, call)
                    continue
                }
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
            detail: prior.emptyPage ? "empty_page" : equivalent ? "same_result" : restored ? "restored" : "same_request" })
    }

    preflight(ref: string, operation?: "select" | "mutation", callIndex?: number) {
        if (operation && callIndex !== undefined) this.#batch.advanced = true
        if (operation) this.#preflights.set(ref, operation)
        else this.#batch.reused.push({ tool: "validate_query", ref, detail: "validated", cached: true, callIndex })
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

    prompt(budget: TurnBudget, remainingTools: number, options: {
        accepted: boolean; correcting: boolean; canDiscuss: boolean
    }) {
        const { accepted, correcting, canDiscuss } = options
        const remainingRequests = budget.remainingRequests
        const finalRequest = remainingRequests === 1
        const finalCorrection = correcting && !budget.canCorrect
        const { affordable, delivery } = budget.decisionRoom()
        const lastChance = !accepted && affordable <= delivery
        const conserve = !accepted && budget.canCorrect && affordable === delivery + 1
        if (!this.#verified.size && !this.reused && !this.#validated && !correcting && !lastChance && !conserve && !budget.progress.lastChanceToAdvance && remainingTools > 1) return
        const reusedReads = this.#last.map(({ tool, ref, detail, callIndex, miss }) =>
            ({ tool, ref, detail, callIndex, ...(miss && { noMatch: true }) }))
        const first = reusedReads[0]
        const repeatRisk = budget.progress.lastChanceToAdvance
        const canSubmit = !accepted && remainingTools > 0
        const instruction = [
            reusedReads.some(item => item.noMatch)
                ? "检索没有命中。空结果不代表没有相关业务数据。可对照该引用的 availableTables 和已读结构判断候选，有实质歧义时提出具体选择。"
                : reusedReads.some(item => item.detail === "same_result") && "不同检索返回了相同目录或字段，请参考已有结果。",
            reusedReads.some(item => item.detail === "empty_page") && "本次请求的页为空。",
            canSubmit && this.#validated === "select" && (correcting
                ? "已有只读查询通过预检。预检仅对该查询有效，当前问题见 validation，仍需核实最终方案。"
                : "只读查询预检通过。预检只验证该查询，尚未执行或交付。"),
            canSubmit && this.#validated === "mutation" && "写入仅核对结构，尚未执行，仍需单独授权和确认。",
            first && "reusedReads 对应上一批调用，正文按 ref 在 results 中，只有 deferred 才需按需取回。相同请求不会返回新内容。",
            !accepted && repeatRisk && budget.progress.repeatedRead && !budget.progress.atReadLimit &&
                "请勿反复取回同一批资料。可用已有结果换方案，按需整理业务要点或补查缺少的依据。",
            !accepted && correcting && repeatRisk && budget.progress.repeatedFailure &&
                "请针对未通过的校验改变输入或补充相关依据。连续相同失败会结束本轮。",
            conserve && "按最近请求开销估算，余量有限。尽量给交付和纠错留出空间。",
            !accepted && !remainingTools && "工具次数已用完，只可依据现有结果答复。",
            !accepted && finalRequest && "这是本轮最后一次请求，调用工具后没有机会再作答。",
            lastChance && !finalRequest && "按本轮请求大小和耗时估算，预算可能不足以继续查阅。",
            !accepted && finalCorrection && !finalRequest && "这是本轮最后一次修正机会。",
            !accepted && (repeatRisk || lastChance || finalCorrection || remainingTools <= 1) &&
                (canDiscuss ? "分析或讨论可用 text 给出具体建议、布局理由和待核实条件。" : "") +
                (remainingTools ? "需要生成且依据足够时直接提案，用户要求整体交付时不交付部分修改。" : "") +
                "操作未完成时用同一个 explanation 说明事实、阻碍及可行建议，必要时附 question。自行安排分组，不要求用户拆分需求。",
        ].filter(Boolean).join("")
        this.#last = []
        return {
            ...(first && { reuse: { tool: first.tool, ref: first.ref }, reusedReads }),
            ...(instruction && { instructionOnReuse: instruction }),
            progress: {
                ...(Number.isFinite(remainingRequests) && { remainingRequests }),
                ...(Number.isFinite(remainingTools) && { remainingTools }),
                remainingBytes: budget.remainingBytes, remainingMs: budget.remainingMs,
                ...(conserve && { reserveForCorrection: true }),
                ...(budget.progress.atReadLimit && { lookupStalled: true }),
                ...(lastChance && { lastChance }),
                ...(repeatRisk && { repeatRisk }),
                ...(finalCorrection && { finalCorrection }),
                next: accepted || !remainingTools ? "finish" : "use_results",
            },
        }
    }
}
