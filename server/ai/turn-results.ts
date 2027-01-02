import type { z } from "zod"
import { MAX_ASSISTANT_BLOCKS, type AssistantBlock, type EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import type { CandidateBlock } from "./candidate-validation.js"
import { aiFailure } from "./failure.js"
import { ServiceError } from "../errors.js"
import { resultRecallSchema } from "./schemas/result-recall.js"
import { deferredRead, isReadTool } from "./turn-reads.js"
import { parseToolInput, rejectedInput } from "./validation-feedback.js"
import type { finishTurnSchema } from "./schemas/model-output.js"

export type Observation = { ref: string; tool: string; data: unknown; callIndex?: number }
type RecordOfCall = { observation: Observation; evidence?: EvidenceBlock; draft?: CandidateBlock }
export type HelpTopic = { contract: string; section?: string }
type HelpDemand = { topics: HelpTopic[]; bytes: number }

// Scope-aware catalogs can also carry action receipts, source IDs or SQL
// restrictions. Only independent, static documentation competes for replay.
function staticHelp({ tool, data }: Observation, topics: HelpTopic[] = []) {
    if (tool !== "list_workspace_capabilities" || !data || typeof data !== "object") return
    if ("writePolicy" in data || "capabilities" in data && data.capabilities && typeof data.capabilities === "object" &&
        Object.keys(data.capabilities).some(key => key !== "component" && key !== "edit" && key !== "display")) return
    const contract = "contract" in data && data.contract
    const part = "section" in data && typeof data.section === "string" && data.section
    const related = topics.some(topic => topic.contract === contract &&
        (!part || !topic.section || part === topic.section || part.startsWith(topic.section + ".") || topic.section.startsWith(part + ".")))
    return related ? "related" : "background"
}

function invalidRef(path: (string | number)[]): never {
    throw rejectedInput([{ tool: "finish_turn", path: ["blocks", ...path], code: "invalid_reference",
        reason: "请从 results 选择已核实的同类引用，检查行号并移除重复展示或无效引用。" }], "ai_invalid_reference")
}

export class TurnResults {
    readonly #items = new Map<string, RecordOfCall>()
    readonly #requested = new Set<string>()
    readonly #usage = new Map<string, { shown: number; recalls: number; restored: boolean }>()
    #deferred = new Set<string>()
    #focus = new Set<string>()

    // Focus changes replay priority only. It never registers an observation
    // or makes a private result eligible for history, citations or execution.
    selection(refs?: string[]) {
        if (!refs) return
        if (refs.some(ref => !this.#usage.has(ref))) throw rejectedInput([{
            tool: "organize_context", path: ["focus"], code: "invalid_reference",
            reason: "只能选择 results 中本轮公开资料的 ref，不能引用提案、取值或预检。",
        }])
        const next = new Set(refs)
        return () => { this.#focus = next }
    }

    get focus() { return this.#focus.size ? [...this.#focus] : undefined }

    add(entry: RecordOfCall, presentTogether = false) {
        this.#items.set(entry.observation.ref, entry)
        // Presentation and registration are distinct. Workspace and history
        // SQL are registered only from the final authorized wire view.
        const { tool, ref } = entry.observation
        if (isReadTool(tool)) {
            this.#usage.set(ref, { shown: 0, recalls: 0, restored: false })
            if (presentTogether) this.#requested.add(ref)
        }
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
    window(maxBytes: number, minimal = false, replayBytes = Infinity, demand?: HelpDemand) {
        const items = this.observations()
        const deferred = new Map<string, Observation>()
        const latest = items.at(-1)
        // A cache hit is not a new observation. It must not evict the
        // most recent binding and manufacture progress on the next read.
        const fresh = [...this.#requested].some(ref => !this.#usage.get(ref)?.shown)
        // Reserve mandatory receipts, newly requested pages and compact
        // references first. Only earlier pages compete for the remainder.
        const optional = new Map<string, { extra: number; help?: ReturnType<typeof staticHelp> }>()
        // System text, tool declarations and earlier receipts can be much
        // larger than a new lookup. They do not signal demand for old help.
        let helpBytes = demand?.topics.length ? demand.bytes : 0
        // The empty array brackets are included in the base prompt.
        let required = Math.max(0, items.length - 1)
        for (const item of items) {
            const bytes = Buffer.byteLength(JSON.stringify(item))
            required += bytes
            const help = demand && staticHelp(item, demand.topics)
            const shown = this.#usage.get(item.ref)?.shown
            if (this.#requested.has(item.ref)) {
                if (!shown && !demand?.topics.length) helpBytes += bytes
                continue
            }
            const unrelated = help === "background" && shown
            if (!this.#requested.size && latest === item && !unrelated && !(shown && this.#deferred.has(item.ref))) continue
            const marker = deferredRead(item, bytes)
            if (marker === item) continue
            const extra = bytes - Buffer.byteLength(JSON.stringify(marker))
            if (extra <= 0) continue
            required -= extra
            optional.set(item.ref, { extra, help })
            deferred.set(item.ref, marker)
        }
        // Charge background pages for the copies already sent. Explicit
        // recalls keep pages available together across subsequent decisions.
        // Ties use most recent access, independent of evidence order.
        maxBytes -= required
        replayBytes -= required
        const priority = (ref: string) => {
            const help = optional.get(ref)?.help
            return help === "background" ? 2 : help === "related" ? 1 : 0
        }
        const ranked = minimal ? [] : [...this.#usage].reverse().sort((a, b) =>
            Number(this.#focus.has(b[0])) - Number(this.#focus.has(a[0])) ||
            b[1].recalls - a[1].recalls || priority(a[0]) - priority(b[0]))
        for (const [ref, usage] of ranked) {
            const page = optional.get(ref)
            if (!page || page.extra > maxBytes) continue
            const { extra, help } = page
            const selected = this.#focus.has(ref) || usage.recalls > 0 || help === "related" ||
                !fresh && ref === latest?.ref && !help && !this.#deferred.has(ref)
            const cost = selected ? extra : extra * (usage.shown + 1)
            if (!selected && usage.shown && cost > replayBytes) continue
            // A large previous send inflates the historical request average.
            // Compare the extra bytes already sent with the current question
            // and requested pages. A recall signals renewed demand.
            if (help === "background" && !selected && usage.shown) {
                const replay = extra * usage.shown
                if (replay > helpBytes) continue
                helpBytes -= replay
            }
            replayBytes -= cost
            maxBytes -= extra
            deferred.delete(ref)
        }
        this.#deferred = new Set(deferred.keys())
        return items.map(item => deferred.get(item.ref) ?? item)
    }

    get deferred() { return this.#deferred.size }

    // Preserve focus on a revisited workspace or dataset. Repeating a static
    // help lookup needs one full presentation, not a permanent reservation.
    restore(ref?: string, explicitRecall = false) {
        const usage = ref && this.#usage.get(ref)
        const item = ref && this.#items.get(ref)?.observation
        if (!ref || !usage || !item || !isReadTool(item.tool)) return false
        this.#requested.add(ref)
        if (explicitRecall || !staticHelp(item)) usage.recalls++
        this.#usage.delete(ref)
        this.#usage.set(ref, usage)
        if (!this.#deferred.has(ref) || usage.restored) return false
        usage.restored = true
        return true
    }

    consumeWindow() {
        // A local repack may project several views before one is dispatched.
        for (const [ref, usage] of this.#usage) if (!this.#deferred.has(ref)) usage.shown++
        this.#requested.clear()
    }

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
        for (const ref of refs) if (this.restore(ref, true)) changed = true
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
