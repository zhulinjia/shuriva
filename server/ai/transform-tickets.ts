import { randomBytes } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { AssistantTurn } from "../../shared/schemas/assistant-turn.js"
import { transformSpec } from "../../shared/schemas/browser-transform.js"
import { transformCandidateSchema, type TransformCandidate } from "../../shared/schemas/transform-edit.js"
import type { TransformProposal, TransformRepairRequest, TransformTrialRequest } from "../../shared/schemas/transform-access.js"
import { ServiceError } from "../errors.js"
import { transformKey, type TransformActor, type TransformReadScope } from "../workspaces/transform-access.js"
import { browserTransformsEnabled } from "../workspaces/transform-policy.js"

const lifetime = 120_000
const capacity = 32
type Issue = {
    session: string
    editor: NonNullable<AssistantTurn["editor"]>
    candidate: TransformCandidate
    assertCurrent(): void
    repair(code: TransformRepairRequest["code"], signal: AbortSignal, assertCurrent: () => void): Promise<TransformCandidate>
}
type Ticket = {
    session: string
    baseline: TransformReadScope["baseline"]
    documentKey: string
    componentId: string
    spec: TransformCandidate["spec"]
    sourceKey: string
    previousKey?: string
    expires: number
    assertCurrent: Issue["assertCurrent"]
    repair?: Issue["repair"]
    pending?: AbortController
    timer?: NodeJS.Timeout
}

function expired(): never {
    throw new ServiceError("conflict", "脚本提案已失效，请重新提出需求。", "workspace_transform_proposal_expired")
}

// Capture only the checked version/scope callback, never the HTTP request, editor,
// candidate body, model repair callback or rows in the final trial authority.
function current(check: () => void, epoch: () => string | undefined) {
    const expected = epoch()
    return () => {
        if (!browserTransformsEnabled() || process.env.SHURIVA_BROWSER_TRANSFORMS_AI !== "1" || epoch() !== expected) expired()
        try { check() } catch { expired() }
    }
}

export class TransformTickets {
    readonly #tickets = new Map<string, Ticket>()

    constructor(private readonly epoch?: (workspaceId: string, bindingId: string) => string | undefined) {}

    get available() {
        return browserTransformsEnabled() && process.env.SHURIVA_BROWSER_TRANSFORMS_AI === "1"
    }

    private close(ref: string) {
        const ticket = this.#tickets.get(ref)
        if (!ticket) return
        this.#tickets.delete(ref)
        clearTimeout(ticket.timer)
        ticket.pending?.abort()
    }

    dispose() {
        for (const ref of this.#tickets.keys()) this.close(ref)
    }

    private register(ticket: Ticket, candidate: TransformCandidate): TransformProposal {
        const remaining = ticket.expires - performance.now()
        if (remaining <= 0) expired()
        while (this.#tickets.size >= capacity) this.close(this.#tickets.keys().next().value!)
        const ref = randomBytes(32).toString("base64url")
        ticket.timer = setTimeout(() => this.close(ref), Math.ceil(remaining)).unref()
        this.#tickets.set(ref, ticket)
        return { ref, candidate }
    }

    issue({ session, editor, candidate, assertCurrent, repair }: Issue): TransformProposal {
        if (!session || !this.available) expired()
        const checked = transformCandidateSchema.parse(candidate)
        const { componentId, spec } = checked
        const baseline = editor.kind === "saved" ? { id: editor.workspaceId, revision: editor.revision } : undefined
        const documentKey = transformKey(editor.document)
        const target = editor.document.components.find((item) => item.id === componentId)
        const bindingId = target && "transforms" in target ? target.transforms?.find((item) => item.target === spec.target)?.id : undefined
        const check = current(assertCurrent, () => baseline && bindingId ? this.epoch?.(baseline.id, bindingId) : undefined)
        check()
        // A newer request for this target supersedes its older pending repair.
        for (const [ref, other] of this.#tickets) {
            if (other.session === session && other.baseline?.id === baseline?.id && other.componentId === componentId &&
                other.spec.target === spec.target) this.close(ref)
        }
        return this.register({ session, baseline, componentId, documentKey, spec: transformSpec(spec),
            sourceKey: transformKey(checked.source), assertCurrent: check, repair, expires: performance.now() + lifetime }, checked)
    }

    private require(ref: string, actor: TransformActor) {
        actor.assertCurrent()
        const ticket = this.#tickets.get(ref)
        if (!ticket || ticket.session !== actor.session) expired()
        if (ticket.expires <= performance.now()) {
            this.close(ref)
            expired()
        }
        try { ticket.assertCurrent() } catch {
            this.close(ref)
            expired()
        }
        return ticket
    }

    cancel(ref: string, actor: TransformActor) {
        actor.assertCurrent()
        if (this.#tickets.get(ref)?.session === actor.session) this.close(ref)
        return { cancelled: true as const }
    }

    async repair({ ref, code }: TransformRepairRequest, actor: TransformActor, signal: AbortSignal) {
        const ticket = this.require(ref, actor)
        const repair = ticket.repair
        if (!repair || ticket.pending) expired()
        // Claim synchronously before the first await. No failure can reopen the
        // model call, including cancellation, timeout or a changed authorization.
        delete ticket.repair
        ticket.pending = new AbortController()
        const deadline = AbortSignal.any([signal, ticket.pending.signal])
        const check = () => {
            if (deadline.aborted || this.require(ref, actor) !== ticket) expired()
        }
        try {
            check()
            const next = transformCandidateSchema.safeParse(await repair(code, deadline, check))
            check()
            if (!next.success || next.data.componentId !== ticket.componentId ||
                !isDeepStrictEqual(transformSpec(next.data.spec), ticket.spec)) expired()
            const candidate = next.data
            delete ticket.pending
            this.close(ref)
            return this.register({ ...ticket, sourceKey: transformKey(candidate.source), previousKey: ticket.sourceKey }, candidate)
        } catch (error) {
            this.close(ref)
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "脚本修复未完成，请重新提出需求。", "workspace_transform_repair_failed")
        }
    }

    startTrial(input: TransformTrialRequest, actor: TransformActor,
        read: { scope: TransformReadScope; documentKey: string }): (() => void) | undefined {
        if (!this.#tickets.size && !input.proposalRef) return
        actor.assertCurrent()
        const { proposalRef, componentId, spec } = input
        const original = proposalRef ? this.require(proposalRef, actor) : undefined
        const baseline = read.scope.baseline
        const sourceKey = transformKey(input.source)
        if (original && (original.pending || original.componentId !== componentId || original.spec.target !== spec.target ||
            original.baseline?.id !== baseline?.id || original.baseline?.revision !== baseline?.revision ||
            original.documentKey !== read.documentKey || (original.previousKey === sourceKey && original.sourceKey !== sourceKey))) expired()

        // Dropping the ref or changing the scope cannot bypass the race. Treat only
        // genuinely edited text as a manual trial, closing the original first.
        const retire: string[] = []
        for (const [ref, ticket] of this.#tickets) {
            if (ticket.session !== actor.session) continue
            if (ticket.expires <= performance.now()) { this.close(ref); continue }
            if (ticket.sourceKey === sourceKey || ticket.previousKey === sourceKey) {
                if (ticket === original && !isDeepStrictEqual(transformSpec(spec), ticket.spec)) expired()
                if (ticket !== original && (!original || ticket.pending)) expired()
                retire.push(ref)
            } else if (ticket.baseline?.id === baseline?.id && ticket.componentId === componentId && ticket.spec.target === spec.target) {
                if (ticket.pending) expired()
                retire.push(ref)
            }
        }
        for (const ref of retire) this.close(ref)
        return original?.sourceKey === sourceKey ? original.assertCurrent : undefined
    }
}
