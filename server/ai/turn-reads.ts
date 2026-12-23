import { rejectedInput, schemaFeedback } from "./validation-feedback.js"
import type { Turn } from "./turn-loop.js"
import type { AssistantBlock, EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import type { ModelStep } from "./schemas/model-output.js"
import { aiFailure } from "./failure.js"
import {
    describeDatasetInputSchema, listApiActionsInputSchema, listCapabilitiesInputSchema, listDatasetsInputSchema, ruleLookupSchema, workspaceDescriptionSchema,
} from "./schemas/workspace-tool-input.js"

const readTools = ["list_api_actions", "describe_workspace", "describe_dataset", "list_datasets", "list_workspace_capabilities", "get_business_rules"] as const
type ReadTool = typeof readTools[number]

export function isReadTool(tool: string): tool is ReadTool {
    return readTools.some(name => name === tool)
}
type Read = { tool: ReadTool; key: string; search?: boolean; sourceId?: string }
type Reference = { tool: ReadTool; ref: string }
type VerifiedRead = Reference & { evidence?: EvidenceBlock }

export type ReadDecision = Reference & { action: "reuse" | "clarify" | "stalled" }

// Only canonicalize validated metadata reads. Never trim a physical identifier, merge
// pages or treat a read for one source as evidence for another.
export function metadataRead(tool: string, args: Record<string, unknown>, onlySource?: string): Read | undefined {
    if (tool === "propose_workspace" || tool === "query_dataset") return
    switch (tool) {
        case "describe_workspace": {
            const input = workspaceDescriptionSchema.safeParse(args)
            if (!input.success) throw rejectedInput(schemaFeedback(input.error))
            return { tool, key: tool }
        }
        case "get_business_rules": {
            const input = ruleLookupSchema.safeParse(args)
            if (!input.success) throw rejectedInput(schemaFeedback(input.error))
            const { sourceId, tableName, field, cursor = 0 } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, tableName, field, cursor]) }
        }
        case "describe_dataset": {
            const input = describeDatasetInputSchema.safeParse(args)
            if (!input.success) throw rejectedInput(schemaFeedback(input.error))
            const { sourceId, tableName, cursor = 0, relationCursor = 0 } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, tableName, cursor, relationCursor]) }
        }
        case "list_api_actions": {
            const input = listApiActionsInputSchema.safeParse(args)
            if (!input.success) throw rejectedInput(schemaFeedback(input.error))
            const { sourceId = onlySource, cursor, search } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, cursor, search?.toLowerCase()]) }
        }
        case "list_datasets": {
            const input = listDatasetsInputSchema.safeParse(args)
            if (!input.success) throw rejectedInput(schemaFeedback(input.error))
            const { sourceId = onlySource, cursor = 0, search = "" } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, cursor, search.toLowerCase()]), sourceId, search: !!search && !cursor }
        }
        case "list_workspace_capabilities": {
            const input = listCapabilitiesInputSchema.safeParse(args)
            if (!input.success) throw rejectedInput(schemaFeedback(input.error))
            const { sourceId = onlySource, category } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, category]) }
        }
    }
}

// A different cursor is not progress if no usable information arrived.
export function emptyPage(tool: string, data: unknown) {
    if (!data || typeof data !== "object") return false
    if (tool === "list_datasets") return "datasets" in data && Array.isArray(data.datasets) && !data.datasets.length
    if (tool === "get_business_rules") return "rules" in data && Array.isArray(data.rules) && !data.rules.length
    if (tool === "list_api_actions") return "actions" in data && Array.isArray(data.actions) && !data.actions.length
    return tool === "describe_dataset" && "columns" in data && Array.isArray(data.columns) && !data.columns.length &&
        "relations" in data && Array.isArray(data.relations) && !data.relations.length
}

/** One turn owns its verified references. A new observation allows another reminder
 * for an older read, but alternating the same requests cannot reset the guard. */
export class TurnReads {
    readonly #verified = new Map<string, VerifiedRead>()
    readonly #catalog = new Map<string, VerifiedRead>()
    readonly #emptyRules = new Map<string, VerifiedRead>()
    #reuse?: Reference

    // Search spelling is not task progress. Keep a single selectable reference
    // for an identical authorized result within the same source and page.
    equivalent(read: Read, data: unknown) {
        if (read.tool !== "list_datasets" || !read.search || emptyPage(read.tool, data)) return
        const earlier = this.#catalog.get(JSON.stringify([read.sourceId, data]))
        if (earlier) this.#verified.set(read.key, earlier)
        return earlier
    }

    get reuse() { return this.#reuse }

    record(read: Read | undefined, ref: string, evidence?: EvidenceBlock, data?: unknown) {
        this.#reuse = undefined
        // Empty rule counts apply only to this authorized table and its observed columns.
        if (read?.tool === "describe_dataset" && data && typeof data === "object" &&
            "businessRuleCount" in data && data.businessRuleCount === 0 &&
            "sourceId" in data && "name" in data && "columns" in data && Array.isArray(data.columns)) {
            for (const field of [undefined, ...data.columns.map(c => c.name)]) {
                const key = JSON.stringify(["get_business_rules", data.sourceId, data.name, field, 0])
                this.#emptyRules.set(key, { tool: read.tool, ref })
            }
        }
        if (!read) return
        const verified = { tool: read.tool, ref, evidence }
        this.#verified.set(read.key, verified)
        if (read.tool === "list_datasets" && read.search && !emptyPage(read.tool, data)) {
            this.#catalog.set(JSON.stringify([read.sourceId, data]), verified)
        }
    }

    get inspectedWorkspace() {
        return this.#verified.has("describe_workspace")
    }

    find(read?: Read) {
        return read && (this.#verified.get(read.key) ?? this.#emptyRules.get(read.key))
    }

    // Validate every request before starting any read. Reusing only known
    // requests must still go through the ordinary no-progress guard.
    pending(calls: Extract<ModelStep, { kind: "call" }>[], onlySource?: string) {
        const unique = new Map<string, (typeof calls)[number]>()
        for (const call of calls) {
            const read = metadataRead(call.tool, call.args, onlySource)
            if (!read) throw aiFailure("ai_invalid_tool_call")
            if (!this.find(read)) unique.set(read.key, call)
        }
        return unique.size ? [...unique.values()] : [calls[0]!]
    }

    resumePlanning() { this.#reuse = undefined }

    remind({ tool, ref }: Reference) {
        this.#reuse = { tool, ref }
        return true
    }

    prompt(remainingRequests: number, remainingTools: number, canEdit: boolean, accepted: boolean) {
        if (!this.#verified.size) return
        const completed = Array.from(new Set(this.#verified.values()), ({ tool, ref }) => ({ tool, ref }))
        return {
            reuse: this.#reuse,
            ...(this.#reuse && { instructionOnReuse: "该请求已有结果。请直接引用已有结果回答，或采取不同的下一步。不要重复同一次读取。" }),
            progress: {
                completed,
                ...(Number.isFinite(remainingRequests) && { remainingRequests }),
                ...(Number.isFinite(remainingTools) && { remainingTools }),
                next: accepted || !remainingTools ? "finish" : canEdit ? "operations" : "use_results",
            },
        }
    }

    blockedAfterReuse() {
        const prior = Array.from(this.#verified.values()).find(item => item.ref === this.#reuse?.ref)
        if (prior) return this.clarification(prior)
    }

    clarification(prior: VerifiedRead): AssistantBlock[] {
        // Do not offer a selectable table from a different read or source.
        const evidence = prior.evidence
        if (prior.tool === "list_datasets" && evidence?.rows.length && evidence.rows.length > 1 &&
            !Array.from(this.#verified.values()).some(item => item.tool === "describe_dataset")) {
            return [evidence, { kind: "question", text: "找到多个候选表，本次要使用哪一张？", options: [] }]
        }
        return [...(evidence?.rows.length ? [evidence] : []), { kind: "question", blocked: "repeat_read",
            text: "助手反复读取已有资料，仍未生成可验证的结果。已保留本次任务。", options: [] }]
    }
}

/** A second identical miss cannot identify a table. Offer the scoped catalog without selecting a table for the user. */
function clarifyTable(turn: Turn, reads: TurnReads, sourceId: string | undefined, index: number): AssistantBlock[] {
    const { tools, evidence, scope, options } = turn
    const args = { sourceId }
    let catalog = reads.find(metadataRead("list_datasets", args))?.evidence
    if (!catalog) {
        const page = tools.run("list_datasets", args)
        if (!page.ok) {
            if (page.code === "budget_exhausted") throw aiFailure("ai_tool_budget_exhausted")
            if (page.code === "output_limit") throw aiFailure("ai_context_too_large")
            throw aiFailure("ai_invalid_tool_call")
        }
        turn.check()
        catalog = evidence.block(options.session, scope, "list_datasets", args, "r" + index)
    }
    if (!catalog?.rows.length) throw aiFailure("ai_no_progress")
    return [catalog, { kind: "question", text: "没有找到与关键词直接匹配的表。请在上方选择要查看的表，再发送原问题。", options: [] }]
}

export async function reuseRead(turn: Turn, reads: TurnReads, read: Read, prior: VerifiedRead, index: number) {
    const { scope, signal, check, usage, candidates, options: { onStage } } = turn
    await scope.assertStructureCurrent(signal)
    check()
    const miss = read.search && !prior.evidence?.rows.length
    const consecutiveMiss = miss && prior.ref === "r" + (index - 1)
    const reuse = !consecutiveMiss && turn.budget.remainingRequests > 0 && !turn.budget.stalled() && reads.remind(prior)
    const decisions = usage.readDecisions ??= []
    const decision: ReadDecision = { tool: read.tool, ref: prior.ref, action: reuse ? "reuse" : "stalled" }
    decisions.push(decision)
    if (reuse) {
        turn.options.record?.({ kind: "decision", reason: "reuse" })
        return
    }
    if (candidates.accepted) throw aiFailure("ai_no_progress")
    onStage?.("delivery")
    check()
    const blocks = miss ? clarifyTable(turn, reads, read.sourceId, index) : reads.clarification(prior)
    turn.options.record?.({ kind: "decision", reason: miss ? "empty_search" : "repeat_read" })
    decision.action = "clarify"
    return blocks
}
