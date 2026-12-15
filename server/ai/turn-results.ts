import type { z } from "zod"
import type { AssistantBlock, EvidenceBlock } from "../../shared/schemas/assistant-turn.js"
import type { CandidateBlock } from "./candidates.js"
import { aiFailure } from "./failure.js"
import type { finishTurnSchema } from "./schemas/model-output.js"

export type Observation = { ref: string; tool: string; data: unknown }
type RecordOfCall = { observation: Observation; evidence?: EvidenceBlock; draft?: CandidateBlock }

export class TurnResults {
    readonly #items = new Map<string, RecordOfCall>()

    add(entry: RecordOfCall) {
        this.#items.set(entry.observation.ref, entry)
    }

    observations() {
        return Array.from(this.#items.values(), ({ observation }) => observation)
    }

    private objectChoice(ref: string) {
        const [id, position, ...extra] = ref.split(":")
        const evidence = this.#items.get(id!)?.evidence
        if (!evidence || extra.length) throw aiFailure("ai_invalid_reference")
        if (position === undefined && evidence.objectRef) return { label: evidence.title.trim(), ref: evidence.objectRef }
        const row = position && /^\d{1,3}$/.test(position) ? evidence.rows[Number(position)] : undefined
        if (!row?.objectRef) throw aiFailure("ai_invalid_reference")
        return { label: row.cells.slice(0, 2).join(" · ").trim(), ref: row.objectRef }
    }

    finish(blocks: z.infer<typeof finishTurnSchema>["blocks"]): AssistantBlock[] {
        const output: AssistantBlock[] = []
        const shown = new Set<string>()
        let interactive = false
        for (const block of blocks) {
            if (block.kind === "text") {
                for (const ref of block.refs) {
                    const fact = this.#items.get(ref)
                    if (!fact || fact.draft) throw aiFailure("ai_invalid_reference")
                    if (fact.evidence && !shown.has(ref) && !blocks.some((b) => b.kind === "evidence" && b.ref === ref)) {
                        output.push(fact.evidence)
                        shown.add(ref)
                    }
                }
                output.push(block)
                continue
            }
            if (block.kind === "evidence") {
                const evidence = this.#items.get(block.ref)?.evidence
                if (!evidence || shown.has(block.ref)) throw aiFailure("ai_invalid_reference")
                output.push(evidence)
                shown.add(block.ref)
                continue
            }
            if (interactive) throw aiFailure("ai_invalid_response")
            interactive = true
            if (block.kind === "question") {
                output.push({
                    ...block,
                    options: block.options.map(({ label, ref }) => ref ? this.objectChoice(ref) : { label }),
                })
            } else {
                const draft = this.#items.get(block.ref)?.draft
                if (!draft) throw aiFailure("ai_invalid_reference")
                output.push(draft)
            }
        }
        return output
    }
}
