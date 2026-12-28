import type { z } from "zod"
import { MAX_ASSISTANT_BLOCKS, type AssistantBlock, type EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { aiFailure } from "./failure.js"
import { ServiceError } from "../errors.js"
import { resultRecallSchema } from "./schemas/result-recall.js"
import { isReadTool } from "./turn-reads.js"
import { parseToolInput, rejectedInput } from "./validation-feedback.js"
import type { finishTurnSchema } from "./schemas/model-output.js"

export type Observation = { ref: string; tool: string; data: unknown }
type RecordOfCall = { observation: Observation; evidence?: EvidenceBlock; draft?: CandidateBlock }

function invalidRef(path: (string | number)[]): never {
    throw rejectedInput([{ tool: "finish_turn", path: ["blocks", ...path], code: "invalid_reference",
        reason: "请从 results 选择已核实的同类引用，检查行号并移除重复展示或无效引用。" }], "ai_invalid_reference")
}

export class TurnResults {
    readonly #items = new Map<string, RecordOfCall>()
    readonly #requested = new Set<string>()
    readonly #restored = new Set<string>()
    #deferred = new Set<string>()

    add(entry: RecordOfCall, presentTogether = false) {
        this.#items.set(entry.observation.ref, entry)
        // Only these tools register binding evidence at execution time.
        // Workspace and history SQL are recorded from the actual wire view.
        const { tool, ref } = entry.observation
        if (presentTogether && (tool === "describe_dataset" || tool === "list_api_actions" ||
            tool === "list_workspace_capabilities")) this.#requested.add(ref)
    }

    observations() {
        return Array.from(this.#items.values(), ({ observation }) => observation)
    }

    // Only an already projected, public metadata observation may be recalled.
    // Drafts, evidence, field probes and validation receipts never enter the index.
    window(maxBytes: number, minimal = false) {
        const items = this.observations()
        const deferred = new Set<string>()
        const latest = items.at(-1)
        // Explicitly selected pages take priority over recency. Account for
        // all of them first, including a page from the start of the turn.
        for (const ref of this.#requested) maxBytes -= Buffer.byteLength(JSON.stringify(this.#items.get(ref)!.observation))
        for (const item of items.slice().reverse()) {
            if (!isReadTool(item.tool) || this.#requested.has(item.ref)) continue
            const size = Buffer.byteLength(JSON.stringify(item))
            if ((!this.#requested.size && latest === item) || (!minimal && size <= maxBytes)) {
                maxBytes -= size
            } else if (size > 256) deferred.add(item.ref)
        }
        this.#deferred = deferred
        return items.map(item => {
            if (!deferred.has(item.ref)) return item
            const { tool, ref, data } = item
            // Never echo the lookup arguments (history search, input values etc.).
            const table = tool === "describe_dataset" && data && typeof data === "object" &&
                "sourceId" in data && typeof data.sourceId === "string" && "name" in data && typeof data.name === "string"
                ? { sourceId: data.sourceId, name: data.name } : undefined
            return { tool, ref, data: { deferred: true, ...table } }
        })
    }

    get deferred() { return this.#deferred.size }

    // A cache hit on a compacted page moves it into the next window. Moving the
    // same page back and forth is not unbounded new evidence.
    restore(ref?: string) {
        if (!ref || !this.#deferred.has(ref)) return false
        this.#requested.add(ref)
        if (this.#restored.has(ref)) return false
        this.#restored.add(ref)
        return true
    }

    consumeWindow() { this.#requested.clear() }

    recall(input: unknown, room = Infinity) {
        const parsed = parseToolInput(resultRecallSchema, input)
        if (!parsed.success) throw rejectedInput(parsed.validation)
        const { refs } = parsed.data
        if (refs.some(ref => !this.#deferred.has(ref))) throw rejectedInput([{
            tool: "recall_results", code: "invalid_reference", path: ["refs"],
            reason: "只取回当前 results 中标为 deferred 的引用。已提供的内容可直接使用。",
        }])
        if (refs.length > 1 && refs.reduce((n, ref) =>
            n + Buffer.byteLength(JSON.stringify(this.#items.get(ref)!.observation)), 0) > room) {
            throw rejectedInput([{ tool: "recall_results", code: "too_big", path: ["refs"],
                reason: "所选页面合计过大。请按当前任务需要选取更少的引用，分次取回。" }])
        }
        let changed = false
        for (const ref of refs) if (this.restore(ref)) changed = true
        return changed
    }

    // A preview has exactly one server-owned candidate. Narrative and evidence
    // are optional. Never let an invented citation supply content or replace it.
    deliver(blocks: z.infer<typeof finishTurnSchema>["blocks"], accepted?: CandidateBlock): AssistantBlock[] {
        const output = this.expand(blocks, accepted)
        if (output.length > MAX_ASSISTANT_BLOCKS) throw aiFailure("ai_invalid_response")
        return output
    }

    private expand(blocks: z.infer<typeof finishTurnSchema>["blocks"], accepted?: CandidateBlock): AssistantBlock[] {
        const question = blocks.find(b => b.kind === "question")
        if (!accepted) return this.finish(blocks)
        let checkedQuestion: Extract<AssistantBlock, { kind: "question" }> | undefined
        try {
            const output = this.finish(blocks)
            if (output.includes(accepted)) return output
            if (blocks.some(b => b.kind === "explanation")) return [accepted, ...output]
            checkedQuestion = output.find(block => block.kind === "question")
        } catch (error) {
            if (!(error instanceof ServiceError && error.reason === "ai_invalid_reference")) throw error
        }
        const seen = new Set<string>()
        const facts = blocks.filter(b => {
            if (b.kind === "evidence") {
                if (seen.has(b.ref) || !this.#items.get(b.ref)?.evidence) return false
                seen.add(b.ref)
                return true
            }
            if (b.kind !== "text" || !b.refs.length) return false
            return b.refs.every(ref => this.#items.has(ref) && !this.#items.get(ref)?.draft)
        })
        const verified = this.finish(facts)
        if (checkedQuestion) return [...verified, accepted, checkedQuestion]
        // No object tokens or choices survive an invalid citation. A free-form
        // reply requires fresh evidence and confers no selection or permission.
        return question ? [...verified, accepted, { kind: "question", text: question.text, options: [] }] : [...verified, accepted]
    }

    private objectChoice(ref: string, path: (number | string)[]) {
        const [id, position, ...extra] = ref.split(":")
        const evidence = this.#items.get(id!)?.evidence
        if (!evidence || extra.length) invalidRef(path)
        if (position === undefined && evidence.objectRef) return { label: evidence.title.trim(), ref: evidence.objectRef }
        const row = position && /^\d{1,3}$/.test(position) ? evidence.rows[Number(position)] : undefined
        if (!row?.objectRef) invalidRef(path)
        return { label: row.cells.slice(0, 2).join(" · ").trim(), ref: row.objectRef }
    }

    finish(blocks: z.infer<typeof finishTurnSchema>["blocks"]): AssistantBlock[] {
        const output: AssistantBlock[] = []
        const shown = new Set<string>()
        const interactive = new Set<"question" | "draft">()
        for (const [index, block] of blocks.entries()) {
            if (block.kind === "text" || block.kind === "explanation") {
                for (const [position, ref] of block.refs.entries()) {
                    const fact = this.#items.get(ref)
                    if (!fact || fact.draft) invalidRef([index, "refs", position])
                    if (fact.evidence && !shown.has(ref) && !blocks.some((b) => b.kind === "evidence" && b.ref === ref)) {
                        output.push(fact.evidence)
                        shown.add(ref)
                    }
                }
                output.push({ ...block, kind: "text" })
                continue
            }
            if (block.kind === "evidence") {
                const evidence = this.#items.get(block.ref)?.evidence
                if (!evidence || shown.has(block.ref)) invalidRef([index, "ref"])
                output.push(evidence)
                shown.add(block.ref)
                continue
            }
            if (interactive.has(block.kind)) throw aiFailure("ai_invalid_response")
            interactive.add(block.kind)
            if (block.kind === "question") {
                output.push({
                    kind: "question", text: block.text,
                    options: block.options.map(({ label, ref }, j) => ref ? this.objectChoice(ref, [index, "options", j, "ref"]) : { label }),
                })
            } else {
                const draft = this.#items.get(block.ref)?.draft
                if (!draft) invalidRef([index, "ref"])
                output.push(draft)
            }
        }
        return output
    }
}
