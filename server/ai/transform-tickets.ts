import { transformExampleSchema, type TransformExample } from "../../shared/schemas/transform-preview.js"
import type { DictionaryMapping } from "../../shared/schemas/source-dictionary.js"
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
type Issue = {
    onCommitted?: () => void
    example?: TransformExample
    dictionary?: DictionaryMapping[]
    session: string
    editor: NonNullable<AssistantTurn["editor"]>
    candidate: TransformCandidate
    assertCurrent(): void
    repair(code: TransformRepairRequest["code"], signal: AbortSignal, assertCurrent: () => void): Promise<TransformCandidate & { example?: TransformExample }>
}
type Ticket = {
    onCommitted?: Issue["onCommitted"]
    dictionary?: DictionaryMapping[]
    session: string
    baseline: TransformReadScope["baseline"]
    documentKey: string
    componentId: string
    spec: TransformCandidate["spec"]
    sourceKey: string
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

    private register(ticket: Ticket, candidate: TransformCandidate, example?: TransformExample): TransformProposal {
        const remaining = ticket.expires - performance.now()
        if (remaining <= 0) expired()
        const ref = randomBytes(32).toString("base64url")
        ticket.timer = setTimeout(() => this.close(ref), Math.ceil(remaining)).unref()
        this.#tickets.set(ref, ticket)
        return { ref, candidate, ...(example && { example }) }
    }

    issue({ session, editor, candidate, assertCurrent, repair, dictionary, example, onCommitted }: Issue): TransformProposal {
        if (!session || !this.available) expired()
        const checked = transformCandidateSchema.parse(candidate)
        if (example) example = transformExampleSchema.parse(example)
        const { componentId, spec } = checked
        if (!!spec.lookup !== Boolean(dictionary?.length)) expired()
        const baseline = editor.kind === "saved" ? { id: editor.workspaceId, revision: editor.revision } : undefined
        const documentKey = transformKey(editor.document)
        const target = editor.document.components.find((item) => item.id === componentId)
        const bindingId = target && "transforms" in target ? target.transforms?.find((item) => item.target === spec.target)?.id : undefined
        const check = current(assertCurrent, () => baseline && bindingId ? this.epoch?.(baseline.id, bindingId) : undefined)
        check()
        // A newer request for this target supersedes its older pending repair.
        for (const [ref, other] of this.#tickets) {
            if (other.session === session && other.baseline?.id === baseline?.id && (baseline || other.documentKey === documentKey) && other.componentId === componentId &&
                other.spec.target === spec.target) this.close(ref)
        }
        return this.register({ session, baseline, dictionary, onCommitted, componentId, documentKey, spec: transformSpec(spec),
            sourceKey: transformKey(checked.source), assertCurrent: check, repair, expires: performance.now() + lifetime }, checked, example)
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
            const { example, ...repaired } = await repair(code, deadline, check)
            const next = transformCandidateSchema.safeParse(repaired)
            check()
            if (!next.success || next.data.componentId !== ticket.componentId ||
                !isDeepStrictEqual(transformSpec(next.data.spec), ticket.spec)) expired()
            const candidate = next.data
            delete ticket.pending
            this.close(ref)
            return this.register({ ...ticket, sourceKey: transformKey(candidate.source) }, candidate, example && transformExampleSchema.parse(example))
        } catch (error) {
            this.close(ref)
            if (error instanceof ServiceError) throw error
            throw new ServiceError("unavailable", "脚本修复未完成，请重新提出需求。", "workspace_transform_repair_failed")
        }
    }

    lookupTargets(session: string, documentKey: string, componentId: string) {
        const fields = []
        for (const ticket of this.#tickets.values()) {
            if (ticket.session !== session || ticket.documentKey !== documentKey || ticket.componentId !== componentId ||
                !ticket.dictionary?.length || ticket.pending || ticket.expires <= performance.now()) continue
            try { ticket.assertCurrent() } catch { continue }
            fields.push(ticket.spec.target)
        }
        return fields
    }

    startTrial(input: TransformTrialRequest, actor: TransformActor,
        read: { scope: TransformReadScope; documentKey: string }) {
        const { proposalRef, componentId, spec } = input
        if (!proposalRef) expired()
        const ticket = this.require(proposalRef, actor)
        const baseline = read.scope.baseline
        if (ticket.pending || ticket.componentId !== componentId || !isDeepStrictEqual(transformSpec(spec), ticket.spec) ||
            ticket.baseline?.id !== baseline?.id || ticket.baseline?.revision !== baseline?.revision ||
            ticket.documentKey !== read.documentKey || ticket.sourceKey !== transformKey(input.source)) expired()
        // An unchanged proposal can be previewed again with a fresh authorized read.
        // After seeing real inputs its no-data repair channel must stay closed.
        delete ticket.repair
        const check = () => {
            if (this.#tickets.get(proposalRef) !== ticket || ticket.expires <= performance.now()) expired()
            ticket.assertCurrent()
        }
        return Object.assign(check, { dictionary: ticket.dictionary, onCommitted: () => {
            this.close(proposalRef)
            ticket.onCommitted?.()
        } })
    }
}
