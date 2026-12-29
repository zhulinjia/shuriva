import type { z } from "zod"
import { MAX_ASSISTANT_BLOCKS, type AssistantBlock, type EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { aiFailure } from "./failure.js"
import { ServiceError } from "../errors.js"
import { resultRecallSchema } from "./schemas/result-recall.js"
import { deferredRead, isReadTool } from "./turn-reads.js"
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
        // Presentation and registration are distinct. Workspace and history
        // SQL are registered only from the final authorized wire view.
        const { tool, ref } = entry.observation
        if (presentTogether && isReadTool(tool)) this.#requested.add(ref)
    }

    observations() {
        return Array.from(this.#items.values(), ({ observation }) => observation)
    }

    // requiredContextBytes already includes this page's compact reference.
    restoreBytes(ref: string) {
        const item = this.#items.get(ref)?.observation
        if (!item) return 0
        const bytes = Buffer.byteLength(JSON.stringify(item))
        const marker = deferredRead(item, bytes)
        return marker === item ? 0 : Math.max(0, bytes - Buffer.byteLength(JSON.stringify(marker)))
    }

    // Only an already projected, public metadata observation may be recalled.
    // Drafts, evidence, field probes and validation receipts never enter the index.
    window(maxBytes: number, minimal = false) {
        const items = this.observations()
        const deferred = new Map<string, Observation>()
        const latest = items.at(-1)
        // Reserve mandatory receipts, newly requested pages and compact
        // references first. Only earlier pages compete for the remainder.
        const optional = []
        for (const item of items) {
            const bytes = Buffer.byteLength(JSON.stringify(item))
            maxBytes -= bytes + 1
            if (this.#requested.has(item.ref) || (!this.#requested.size && latest === item)) continue
            const marker = deferredRead(item, bytes)
            if (marker === item) continue
            const extra = bytes - Buffer.byteLength(JSON.stringify(marker))
            if (extra <= 0) continue
            maxBytes += extra
            optional.push({ ref: item.ref, extra })
            deferred.set(item.ref, marker)
        }
        if (!minimal) for (const { ref, extra } of optional.reverse()) {
            if (extra > maxBytes) continue
            maxBytes -= extra
            deferred.delete(ref)
        }
        this.#deferred = new Set(deferred.keys())
        return items.map(item => deferred.get(item.ref) ?? item)
    }

    get deferred() { return this.#deferred.size }

    // A cache hit on a compacted page moves it into the next window. Moving the
    // same page back and forth is not unbounded new evidence.
    restore(ref?: string) {
        if (!ref || !isReadTool(this.#items.get(ref)?.observation.tool ?? "")) return false
        this.#requested.add(ref)
        if (!this.#deferred.has(ref) || this.#restored.has(ref)) return false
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
        if (refs.reduce((n, ref) => n + this.restoreBytes(ref), 0) > room) {
            throw rejectedInput([{ tool: "recall_results", code: "too_big", path: ["refs"],
                reason: refs.length > 1 ? "所选页面合计过大。请按当前任务需要选取更少的引用，分次取回。"
                    : "此页超过当前可用容量。请缩小查询范围或根据现有资料选择下一步。" }])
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
