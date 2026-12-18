import type { Turn } from "./turn-loop.js"
import { MAX_SENDS } from "./model-budget.js"
import type { AssistantBlock, EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import type { ModelStep } from "./schemas/model-output.js"
import { aiFailure } from "./failure.js"
import {
    describeDatasetInputSchema, listApiActionsInputSchema, listCapabilitiesInputSchema, listDatasetsInputSchema, ruleLookupSchema, workspaceDescriptionSchema,
} from "./schemas/workspace-tool-input.js"
import { withinToolInputLimit } from "./workspace-tools.js"

type ReadTool = "list_api_actions" | "describe_workspace" | "describe_dataset" | "list_datasets" | "list_workspace_capabilities" | "get_business_rules"
type Read = { tool: ReadTool; key: string; search?: boolean; sourceId?: string }
type Reference = { tool: ReadTool; ref: string }
type VerifiedRead = Reference & { evidence?: EvidenceBlock }

export type ReadDecision = Reference & { action: "reuse" | "clarify" | "stalled" }

// Only canonicalize validated metadata reads. Never trim a physical identifier, merge
// pages or treat a read for one source as evidence for another.
export function metadataRead(tool: string, args: Record<string, unknown>, onlySource?: string): Read | undefined {
    if (tool === "propose_workspace" || tool === "query_dataset" || !withinToolInputLimit(args)) return
    switch (tool) {
        case "describe_workspace":
            if (workspaceDescriptionSchema.safeParse(args).success) return { tool, key: tool }
            return
        case "get_business_rules": {
            const input = ruleLookupSchema.safeParse(args)
            if (!input.success) return
            const { sourceId, tableName, field, cursor = 0 } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, tableName, field, cursor]) }
        }
        case "describe_dataset": {
            const input = describeDatasetInputSchema.safeParse(args)
            if (!input.success) return
            const { sourceId, tableName, cursor = 0, relationCursor = 0 } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, tableName, cursor, relationCursor]) }
        }
        case "list_api_actions": {
            const input = listApiActionsInputSchema.safeParse(args)
            if (!input.success) return
            const { sourceId = onlySource, cursor, search } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, cursor, search?.toLowerCase()]) }
        }
        case "list_datasets": {
            const input = listDatasetsInputSchema.safeParse(args)
            if (!input.success) return
            const { sourceId = onlySource, cursor = 0, search = "" } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, cursor, search.toLowerCase()]), sourceId, search: !!search && !cursor }
        }
        case "list_workspace_capabilities": {
            const input = listCapabilitiesInputSchema.safeParse(args)
            if (!input.success) return
            const { sourceId = onlySource, category } = input.data
            return { tool, key: JSON.stringify([tool, sourceId, category]) }
        }
    }
}

/** One turn owns its verified references. A new observation allows another reminder
 * for an older read, but alternating the same requests cannot reset the guard. */
export class TurnReads {
    readonly #verified = new Map<string, VerifiedRead>()
    readonly #reminded = new Set<string>()
    #reuse?: Reference

    record(read: Read | undefined, ref: string, evidence?: EvidenceBlock) {
        this.#reuse = undefined
        this.#reminded.clear()
        if (read) this.#verified.set(read.key, { tool: read.tool, ref, evidence })
    }

    get inspectedWorkspace() {
        return this.#verified.has("describe_workspace")
    }

    find(read?: Read) {
        return read && this.#verified.get(read.key)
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

    remind({ tool, ref }: Reference) {
        if (this.#reminded.has(ref)) return false
        this.#reminded.add(ref)
        this.#reuse = { tool, ref }
        return true
    }

    prompt(remainingRequests: number, remainingTools: number, canEdit: boolean, accepted: boolean) {
        if (!this.#verified.size) return
        const completed = Array.from(this.#verified.values(), ({ tool, ref }) => ({ tool, ref }))
        return {
            reuse: this.#reuse,
            ...(this.#reuse && { instructionOnReuse: "该请求已有结果。请直接引用已有结果回答，或采取不同的下一步。不要重复同一次读取。" }),
            progress: {
                completed, remainingRequests, remainingTools,
                next: accepted || !remainingTools ? "finish" : canEdit ? "operations" : "use_results",
            },
        }
    }

    clarification(prior: VerifiedRead): AssistantBlock[] {
        // Do not offer a selectable table from a different read or source.
        const evidence = prior.evidence
        let text = "助手未完成本次请求。请补充要使用的数据表或业务规则。"
        if (prior.tool === "list_api_actions") text = "已读取接口操作目录，请说明要添加的操作或所属来源。"
        else if (evidence?.objectRef) text = "已读取表结构，尚未完成本次请求。请补充要使用的字段或统计口径。"
        else if (evidence?.rows.length) text = "请在上方选择要使用的表，或补充表的业务名称。"
        else if (prior.tool === "describe_workspace") text = "已读取工作台，尚未应用修改。请补充目标组件或涉及的数据表。"
        return [...(evidence?.rows.length ? [evidence] : []), { kind: "question", text, options: [] }]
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
    const reuse = !consecutiveMiss && index < MAX_SENDS && usage.requests < MAX_SENDS && reads.remind(prior)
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
