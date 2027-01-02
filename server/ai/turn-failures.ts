import { isReadTool } from "./turn-reads.js"
import type { Progress } from "./turn-state.js"
import type { Feedback } from "./validation-feedback.js"

type Pending = Pick<Progress, "proposals" | "rejectedOperation">

export function auxiliaryCheck(tool: string, progress: Pending) {
    const active = progress.proposals.active
    return isReadTool(tool) || !!active && active.original.tool !== tool &&
        (tool === "validate_query" || tool === "update_task_progress" || tool === "inspect_field")
}

function superseded(issue: Feedback, tool: string) {
    if (issue.batch) return true
    return !issue.tool || issue.tool === tool || issue.tool === "finish_turn"
}

// The correction for the next step and the failure blocking delivery can
// differ. Keep the original proposal in ProposalStore, never copy its payload.
export class TurnFailures {
    #blocking?: readonly Feedback[]
    #validation?: Feedback[]
    #rejectedBatches = 0
    #single = false

    get primary() { return this.#blocking?.[0] }
    get proposalChecks() {
        return this.primary?.tool === "propose_workspace" && !this.primary.batch ? this.#blocking : undefined
    }
    get latestFailure() {
        const last = this.#validation?.[0]
        return last !== this.primary ? last : undefined
    }
    get validation(): readonly Feedback[] | undefined { return this.#validation }
    get rejectedBatches() { return this.#rejectedBatches }
    get requiresSingle() { return this.#single }

    // Only secondary lookups and malformed steps can leave an earlier
    // proposal blocking delivery. A new submission gets its own diagnosis.
    #unresolved(progress: Pending) {
        return progress.proposals.active?.validation ??
            (progress.rejectedOperation ? this.#blocking : undefined)
    }

    rejectDecision(validation: Feedback[], progress: Pending) {
        if (validation[0]?.batch) {
            this.#rejectedBatches++
            this.#single = true
        }
        // A rejected batch never ran. It cannot replace any of the checks
        // against the still-active version, even when the retry budget ends.
        this.#blocking = this.#unresolved(progress) ?? validation
        this.#remember(validation)
    }

    rejectTool(tool: string, validation: Feedback[], progress: Pending) {
        const probe = auxiliaryCheck(tool, progress)
        this.#blocking = probe ? this.#unresolved(progress) ?? validation : validation
        if (probe) this.#remember(validation)
        return { probe }
    }

    #remember(validation: Feedback[]) {
        this.#validation = validation
    }

    rejectOperation(validation: Feedback[]) {
        this.#blocking = validation
        this.#validation = validation
    }

    acceptDecision(tool: string, progress: Pending) {
        if (!this.primary || superseded(this.primary, tool)) this.#blocking = progress.proposals.active?.validation
        if (this.#validation?.length) this.#validation = this.#validation.filter(issue => !superseded(issue, tool))
    }

    resolveLookup(tool: string, progress: Pending) {
        this.#single = false
        // A successful lookup supersedes the rejected combination regardless
        // of which member was listed first, but not the proposal it inspected.
        this.#validation = this.#validation?.filter(issue => !issue.batch && issue.tool !== tool)
        if (!this.primary?.batch && this.primary?.tool !== tool) return
        this.#blocking = progress.proposals.active?.validation ?? this.#validation
    }


    // A new step can consume a correction without resolving the underlying problem.
    consumeCorrection() { this.#validation = undefined }

    resolveProposal() {
        this.#single = false
        this.#validation = undefined
        this.#blocking = undefined
    }
}
