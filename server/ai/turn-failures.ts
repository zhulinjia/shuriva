import { isReadTool } from "./turn-reads.js"
import type { Progress } from "./turn-state.js"
import type { Feedback } from "./validation-feedback.js"

type Pending = Pick<Progress, "proposals" | "invalidPlan">

function superseded(issue: Feedback, tool: string) {
    if (issue.batch) return true
    // Reading help can inform a repair, but cannot fix a rejected target.
    if (issue.path[0] === "targets") return tool === "plan_workspace" || tool === "propose_workspace" ||
        tool === "plan_transform" || tool === "replan"
    return !issue.tool || issue.tool === "finish_turn" || issue.path[0] === "delivery"
}

// The correction for the next step and the failure blocking delivery can
// differ. Keep the original proposal in ProposalStore, never copy its payload.
export class TurnFailures {
    #primary?: Feedback
    #validation?: Feedback[]
    #rejectedBatches = 0
    #single = false

    get primary() { return this.#primary }
    get validation(): readonly Feedback[] | undefined { return this.#validation }
    get rejectedBatches() { return this.#rejectedBatches }
    get requiresSingle() { return this.#single }

    // Only secondary lookups and malformed steps can leave an earlier
    // proposal blocking delivery. A new submission gets its own diagnosis.
    #blockingIssue(validation: Feedback[], progress: Pending, source: "decision" | "probe" | "submission") {
        const issue = validation[0]
        if (source === "submission" || issue?.batch) return issue
        const declaration = source === "decision" ?
            validation.find(item => item.path[0] === "targets" || item.path[0] === "delivery") : undefined
        const unresolved = progress.proposals.active?.validation[0] ??
            (progress.invalidPlan || progress.proposals.hasPrevious ? this.#primary : undefined)
        return declaration ?? unresolved ?? issue
    }

    rejectDecision(validation: Feedback[], progress: Pending) {
        if (validation[0]?.batch) {
            this.#rejectedBatches++
            this.#single = true
        }
        this.#primary = this.#blockingIssue(validation, progress, "decision")
        this.#remember(validation)
    }

    rejectTool(tool: string, validation: Feedback[], progress: Pending) {
        const active = progress.proposals.active
        const probe = isReadTool(tool) || tool === "validate_query" && !!active && active.original.tool !== tool
        this.#primary = this.#blockingIssue(validation, progress, probe ? "probe" : "submission")
        if (probe) this.#remember(validation)
        return { probe }
    }

    #remember(validation: Feedback[]) {
        const tool = validation[0]?.tool
        const targets = tool && isReadTool(tool) ? this.#validation?.filter(issue => issue.path[0] === "targets") : undefined
        this.#validation = targets?.length ? [...validation, ...targets] : validation
    }

    rejectPlan(validation: Feedback[]) {
        this.#primary = validation[0]
        this.#validation = validation
    }

    acceptDecision(tool: string, progress: Pending) {
        if (!this.#primary || superseded(this.#primary, tool)) this.#primary = progress.proposals.active?.validation[0]
        if (this.#validation?.length) this.#validation = this.#validation.filter(issue => !superseded(issue, tool))
    }

    resolveLookup(tool: string, progress: Pending) {
        this.#single = false
        this.#validation = this.#validation?.filter(issue => issue.tool !== tool)
        if (this.#primary?.tool !== tool) return
        const target = tool === "recall_results" ? undefined : this.#validation?.find(issue => issue.path[0] === "targets")
        this.#primary = target ?? progress.proposals.active?.validation[0] ?? this.#validation?.[0]
    }

    replan(progress: Pending) {
        this.#validation = progress.proposals.active?.validation ?? this.#validation
    }

    // A new step can consume a correction without resolving the underlying problem.
    consumeCorrection() { this.#validation = undefined }

    resolveProposal() {
        this.#single = false
        this.#validation = undefined
        this.#primary = undefined
    }
}
