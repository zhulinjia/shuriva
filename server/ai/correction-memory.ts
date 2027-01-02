import type { z } from "zod"
import { modelToolSchema, traceIssueSchema } from "../../shared/schemas/assistant-trace.js"
import { layoutConstraintSchema, type LayoutConstraint } from "../../shared/schemas/workspace.js"
import { proposalBindingKindSchema } from "./schemas/proposal-correction.js"
import type { ProposalComparison } from "./proposal-difference.js"
import { feedbackPath, type Feedback } from "./validation-feedback.js"
import { exactAttemptKey } from "./turn-progress.js"
import type { Call } from "./turn-state.js"

type Correction = { probe?: boolean; local?: boolean; subject?: number }
type Revision = { revision: number; comparison?: ProposalComparison }
type Delta = ProposalComparison & {
    stillReported?: number
    notReported?: number
    newlyReported?: number
    returned?: number
}
type Summary = {
    tool: z.infer<typeof modelToolSchema>
    code: z.infer<typeof traceIssueSchema>
    stage?: Feedback["stage"]
    path: Feedback["path"]
    layoutKind?: LayoutConstraint["kind"]
    pageFilterKind?: NonNullable<NonNullable<Feedback["constraint"]>["pageFilter"]>["kind"]
    bindingKind?: z.infer<typeof proposalBindingKindSchema>
    componentIndex?: number
    queryIndex?: number
    subject?: number
    callIndex?: number
    revision?: number
    delta?: Delta
    envelope?: true
    probe?: true
    attempts: number
    repeated?: number
    changed?: number
    cached?: number
    method?: "local" | "resubmit"
    status: "failed" | "unverified" | "passed" | "retired"
}

type Checks = Map<string, Summary>

function index(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function diagnosis(issue: Feedback) {
    const code = traceIssueSchema.safeParse(issue.code).data
    if (!code) return
    const stage = issue.stage && ["contract", "analysis", "prepare", "binding"].includes(issue.stage) ? issue.stage : undefined
    const path = feedbackPath(issue.path)
    const layoutKind = issue.constraint?.layout && layoutConstraintSchema.shape.kind.safeParse(issue.constraint.layout.kind).data
    const binding = issue.constraint?.binding
    const bindingKind = binding && proposalBindingKindSchema.safeParse(binding.kind).data
    return { code, ...(stage && { stage }), path, ...(layoutKind && { layoutKind }),
        ...(issue.constraint?.pageFilter && { pageFilterKind: issue.constraint.pageFilter.kind }),
        ...(binding && bindingKind && { bindingKind,
            ...(index(binding.componentIndex) && { componentIndex: binding.componentIndex }),
            ...(index(binding.queryIndex) && { queryIndex: binding.queryIndex }) }) }
}

// A turn-local index of public diagnostics. Only the projection is windowed.
// Never store a Feedback, its message, arbitrary keys or a tool input.
export class CorrectionMemory {
    readonly #main: Checks = new Map()
    readonly #probe: Checks = new Map()
    readonly #envelopes: Checks = new Map()
    readonly #retired = new Map<string, Summary>()
    readonly #subjects = new Map<string, number>()
    #sequence = 0
    #workspace?: { revision: number; last: Set<string>; seen: Set<string> }

    // Never equate independent checks based on a shared tool name or batch
    // position. A turn-local ordinal is the only identity shown to the model.
    subject({ tool, args }: Pick<Call, "tool" | "args">) {
        if (tool !== "validate_query" && tool !== "propose_sql" && tool !== "check_workspace") return
        const key = exactAttemptKey([tool, args])
        if (!key) return ++this.#sequence
        if (!this.#subjects.has(key)) this.#subjects.set(key, ++this.#sequence)
        return this.#subjects.get(key)!
    }

    discardComparison() {
        this.#workspace = undefined
        for (const item of this.#main.values()) delete item.delta
    }

    // Track distinct public diagnostic slots only for an uninterrupted sequence
    // of comparable rejections. A check omitted on a later pass may have been
    // skipped by the validator, so absence is never recorded as success.
    #compare(validation: readonly Feedback[], proposal?: Revision) {
        const previous = this.#workspace
        this.discardComparison()
        if (!proposal) return
        const last = new Set<string>()
        for (const issue of validation) {
            const item = diagnosis(issue)
            if (!item || item.path.includes("*") || item.path.length !== issue.path.length) return
            last.add(JSON.stringify(item))
        }
        const { revision, comparison } = proposal
        if (!previous || !comparison || comparison.fromRevision !== previous.revision || revision !== previous.revision + 1) {
            this.#workspace = { revision, last, seen: new Set(last) }
            return
        }
        const delta: Delta = { fromRevision: comparison.fromRevision, areas: [...comparison.areas] }
        for (const key of last) {
            const field = previous.last.has(key) ? "stillReported" : previous.seen.has(key) ? "returned" : "newlyReported"
            delta[field] = (delta[field] ?? 0) + 1
            previous.seen.add(key)
        }
        const absent = previous.last.size - (delta.stillReported ?? 0)
        if (absent) delta.notReported = absent
        this.#workspace = { revision, last, seen: previous.seen }
        return delta
    }

    reject(tool: string, validation: readonly Feedback[], options: Correction & {
        repeated?: boolean; proposal?: Revision; subjects?: ReadonlyMap<number, number>
    } = {}) {
        const name = modelToolSchema.safeParse(tool).data
        const checks = options.probe ? this.#probe : this.#main
        const delta = options.probe ? undefined : this.#compare(validation, name === "propose_workspace" ? options.proposal : undefined)
        if (!name) return
        let retry = false
        for (const item of checks.values()) {
            if (item.status === "failed" && item.tool === name && item.subject === options.subject) retry = true
            if (item.status === "failed") item.status = "unverified"
            if (options.proposal && !options.proposal.comparison && !options.probe &&
                item.tool === name && item.status === "unverified") item.status = "retired"
        }
        const updated = new Map<string, Summary>()
        for (const issue of validation) {
            const slot = diagnosis(issue)
            if (!slot) continue
            const subject = index(issue.callIndex) ? options.subjects?.get(issue.callIndex) : options.subject
            const key = JSON.stringify([name, slot, subject ?? issue.callIndex])
            if (updated.has(key)) continue
            const prior = checks.get(key)
            if (prior?.status === "retired" || prior?.status === "passed") {
                this.#retired.delete(key)
                this.#retired.set(key, prior)
            }
            const result: Summary = prior?.status === "unverified" ? prior : {
                tool: name, ...slot, ...(options.probe && { probe: true }), attempts: 0, status: "failed",
            }
            if (subject !== undefined) result.subject = subject
            if (index(issue.callIndex)) result.callIndex = issue.callIndex
            else delete result.callIndex
            if (options.proposal) result.revision = options.proposal.revision
            if (delta && !updated.size) result.delta = delta
            if (options.local) result.method = "local"
            else if (delta || result.attempts || retry) result.method = "resubmit"
            result.attempts++
            result.status = "failed"
            if (issue.cached) result.cached = (result.cached ?? 0) + 1
            if (options.repeated || issue.cached) result.repeated = (result.repeated ?? 0) + 1
            else if (result.attempts > 1) result.changed = (result.changed ?? 0) + 1
            updated.set(key, result)
        }
        // Maintain diagnostic order within the newest rejection.
        for (const [key, item] of [...updated].reverse()) {
            checks.delete(key)
            checks.set(key, item)
        }
    }

    // An invalid decision may concern several different tools. A later parse
    // retires only its own envelope, never a candidate or SQL diagnostic.
    rejectEnvelope(issues: readonly Feedback[]) {
        const seen = new Set<string>()
        for (const issue of issues) {
            const tool = modelToolSchema.safeParse(issue.tool).data
            const slot = diagnosis(issue)
            if (!tool || !slot) continue
            const position = index(issue.callIndex) ? { callIndex: issue.callIndex } : undefined
            const key = JSON.stringify([tool, slot, position])
            if (seen.has(key)) continue
            seen.add(key)
            const prior = this.#envelopes.get(key)
            const attempts = prior?.status === "failed" ? prior.attempts + 1 : 1
            this.#envelopes.delete(key)
            this.#envelopes.set(key, { tool, ...slot, ...position, status: "failed", attempts, envelope: true })
        }
    }

    admitted(tool: string) {
        for (const item of this.#envelopes.values()) {
            if (item.tool === tool) item.status = "retired"
        }
    }

    // This is a receipt for the checked tool only, never proof of delivery.
    passed(tool: string, options: Correction = {}) {
        if (!options.probe) this.discardComparison()
        for (const item of (options.probe ? this.#probe : this.#main).values()) {
            if (item.tool !== tool || item.status !== "failed" && !(options.subject && item.status === "unverified")) continue
            if (item.subject !== options.subject) {
                item.status = "unverified"
                continue
            }
            item.attempts++
            item.method = options.local ? "local" : "resubmit"
            item.status = "passed"
        }
    }

    // Reusing a previously verified result retires this failed approach.
    // It does not revalidate the failed input or count as a successful retry.
    reused(tool: string, probe: boolean, subject?: number) {
        if (!probe) this.discardComparison()
        for (const item of (probe ? this.#probe : this.#main).values()) {
            if (item.status === "failed" && item.tool === tool) item.status = item.subject === subject ? "retired" : "unverified"
        }
    }


    context(maxBytes = Infinity) {
        const items = [this.#envelopes, this.#main, this.#probe, this.#retired].flatMap(group => [...group.values()].reverse())
            .sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed"))
        const result: Summary[] = []
        let bytes = 2 // JSON array brackets
        for (const item of items) {
            const next = structuredClone(item)
            bytes += Number(result.length > 0)
            let size = Buffer.byteLength(JSON.stringify(next))
            if (next.delta && bytes + size > maxBytes) {
                delete next.delta
                size = Buffer.byteLength(JSON.stringify(next))
            }
            bytes += size
            if (bytes > maxBytes) break
            result.push(next)
        }
        return result.length ? result : undefined
    }
}
