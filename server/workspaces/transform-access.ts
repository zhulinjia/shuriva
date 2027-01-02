import { transformLookupSchema, type TransformLookup } from "../../shared/schemas/transform-lookup.js"
import { createHash } from "node:crypto"
import { TRANSFORM_TTL_MS, type TransformPauseRequest, type TransformRenewRequest,
    type TransformRunRequest, type TransformTrialRequest, type TransformSourceRequest } from "../../shared/schemas/transform-access.js"
import type { TransformBinding } from "../../shared/schemas/browser-transform.js"
import type { TransformChange } from "../../shared/schemas/transform-edit.js"
import type { WorkspaceHistoryRequest } from "../../shared/schemas/workspace-requests.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { WorkspaceQueryRow } from "../../shared/schemas/workspace-results.js"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { DatasourceService } from "../datasources/service.js"
import type { ReadActionCatalog } from "../actions/read-catalog.js"
import { ServiceError } from "../errors.js"
import { TransformApprovals, TransformSessionTickets, TransformTicketMemory, expired, type Approval } from "./transform-session-tickets.js"
import { assertReadEnabled } from "./bindings.js"
import { automaticTransformInputs, browserTransformsEnabled, projectedFingerprint, type transformProjection } from "./transform-policy.js"
import { transformDigest, type TransformStore } from "./transform-store.js"
import { validateTransformSource, type WorkspaceSources } from "./runtime.js"
import { assertTransformBaseline, editTransforms, transformBindings, verifySources, type ApplyTransform, type TransformWrite } from "./transform-write.js"
import type { HistoryStep } from "./history.js"
import type { WorkspaceStore } from "./store.js"

type Baseline = { id: string; revision: number }
export type TransformReadScope = { kind: "saved"; baseline: Baseline } | { kind: "version"; baseline: Baseline; targetRevision: number }
    | { kind: "draft"; baseline?: Baseline }
export type TransformActor = { session: string; assertCurrent: () => void }
export type TransformProjection = {
    projection: ReturnType<typeof transformProjection>
    metadata: number
    snapshot?: number
    apiCurrent?: { active: boolean }
    related: boolean
    document: WorkspaceDocument
    params: WorkspaceRuntimeParams
}
type Read = Omit<TransformProjection, "document" | "params"> & {
    scope: TransformReadScope
    documentKey: string
    paramsKey: string
    missing: Set<string>
    members: Map<string, Set<string>>
    epochs: Map<string, string | undefined>
}
type ProposalCheck = (() => void) & { dictionary?: TransformLookup; onCommitted?: () => void }
type ProposalAccess = {
    lookupTargets?(session: string, documentKey: string, componentId: string): string[]
    startTrial(input: TransformTrialRequest, actor: TransformActor, read: Pick<Read, "scope" | "documentKey">): ProposalCheck | undefined
}
type Trial = { read: Read; target: string; digest: string; fingerprint: string; assertProposal?: ProposalCheck; dictionary?: TransformLookup }
type Lease = { read: Read; binding: TransformBinding }

export function transformKey(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("base64url")
}

function readFields(read: Read, { target, scope, fields: declared }: TransformBinding | TransformTrialRequest["spec"]) {
    const fields = automaticTransformInputs(read.projection, target, scope, declared)
    // A malformed row must not silently remove a valid column from every other row.
    if (fields.some((field) => read.missing.has(field))) expired()
    return fields
}

// Restrict private mappings to the actual target values of this authorized
// read. Keep only membership digests until the short-lived read expires.
function visibleLookup(read: Read, field: string, dictionary?: TransformLookup) {
    if (!dictionary) return
    const members = read.members.get(field)
    if (!members) expired()
    return dictionary.filter(({ value }) => members.has(transformKey(value)))
}

function enabled() {
    if (!browserTransformsEnabled()) {
        throw new ServiceError("forbidden", "此实例未启用组件脚本。", "workspace_transform_disabled")
    }
}

export class TransformAccess {
    readonly #memory = new TransformTicketMemory()
    readonly #reads = new TransformSessionTickets<Read>(this.#memory)
    readonly #trials = new TransformSessionTickets<Trial>(this.#memory)
    readonly #leases = new TransformSessionTickets<Lease>(this.#memory)
    readonly #approvals = new TransformApprovals()

    constructor(private readonly store: WorkspaceStore, private readonly scripts: TransformStore,
        private readonly sources: WorkspaceSources & Pick<DatasourceService, "isScopeCurrent">, private readonly catalog: ReadActionCatalog,
        private readonly proposals?: ProposalAccess) {}

    get available() { return browserTransformsEnabled() }

    private validity() {
        return { expiresAt: Date.now() + TRANSFORM_TTL_MS, ttlMs: TRANSFORM_TTL_MS, instanceId: this.scripts.instanceId }
    }

    private current(read: Read, actor: TransformActor, binding?: TransformBinding) {
        enabled()
        actor.assertCurrent()
        assertReadEnabled(this.catalog, read.related)
        const base = read.scope.baseline
        if (base && this.store.revision(base.id) !== base.revision) expired()
        if (!this.sources.isScopeCurrent(read.projection.query.datasourceId, read.metadata, read.snapshot)) expired()
        if (read.apiCurrent && !read.apiCurrent.active) expired()
        // Activation belongs to a single target. Pausing one column must not
        // revoke the other columns that happen to share its response.
        if (base && binding && this.scripts.state(base.id, binding.id)?.epoch !== read.epochs.get(binding.id)) expired()
    }

    // The projection is captured by the same validated read that supplies rows.
    // Issue only after pagination and final session, revision and scope checks.
    reader(scope: TransformReadScope, actor: TransformActor) {
        if (!browserTransformsEnabled()) return
        let captured: TransformProjection | undefined
        return {
            capture: (value: TransformProjection) => { captured = value },
            issue: (rows: WorkspaceQueryRow[], apiCurrent?: { active: boolean }) => {
                if (!captured || !rows.length || !browserTransformsEnabled()) return
                const { document, params, ...context } = captured
                const { fields, target } = context.projection
                const missing = new Set<string>()
                for (const name of fields.keys()) {
                    if (!rows.every((row) => Object.hasOwn(row, name))) missing.add(name)
                }
                const epochs = new Map<string, string | undefined>()
                if (scope.baseline) for (const binding of target.transforms ?? []) {
                    epochs.set(binding.id, this.scripts.state(scope.baseline.id, binding.id)?.epoch)
                }
                const documentKey = transformKey(document)
                const members = new Map<string, Set<string>>()
                const targets = new Set(this.proposals?.lookupTargets?.(actor.session, documentKey, target.id))
                for (const binding of target.transforms ?? []) if (binding.lookup) targets.add(binding.target)
                for (const field of targets) {
                    if (fields.has(field) && !missing.has(field))
                        members.set(field, new Set(rows.map(row => transformKey(row[field]))))
                }
                const read = { ...context, apiCurrent, scope, documentKey, paramsKey: transformKey(params), epochs, missing, members }
                this.current(read, actor)
                return { transformRead: this.#reads.issue(actor.session, read) }
            },
        }
    }

    trial(input: TransformTrialRequest, actor: TransformActor) {
        enabled()
        const read = this.#reads.require(actor.session, input.read).value
        this.current(read, actor, read.projection.target.transforms?.find((item) => item.target === input.spec.target))
        if (read.scope.kind === "version" || read.projection.target.id !== input.componentId) expired()
        const fingerprint = projectedFingerprint(read.projection, input.spec)
        const fields = readFields(read, input.spec)
        const evidence: Trial = { read, target: input.spec.target, digest: "", fingerprint }
        // A successful preview has its own short-lived, single-write authority.
        const trial = this.#trials.issue(actor.session, evidence, read)
        try {
            if (input.proposalRef) {
                const check = this.proposals?.startTrial(input, actor, read)
                if (!check) expired()
                evidence.assertProposal = check
                evidence.dictionary = check.dictionary && transformLookupSchema.parse(check.dictionary)
            } else {
                // An existing saved script can be reviewed and reactivated without a new
                // model call. Never authorize changed source, input scope or lookup data.
                const prior = read.projection.target.transforms?.find(item => item.target === input.spec.target)
                const base = read.scope.baseline
                if (!prior || !base || prior.bindingFingerprint !== fingerprint) expired()
                const stored = this.scripts.payload(base.id, prior)
                if (stored.source !== input.source || !!input.spec.lookup !== !!stored.dictionary ||
                    transformDigest(input.spec, input.source, stored.dictionary) !== prior.digest) expired()
                evidence.dictionary = stored.dictionary
            }
            if (!!input.spec.lookup !== !!evidence.dictionary) expired()
            evidence.digest = transformDigest(input.spec, input.source, evidence.dictionary)
            const dictionary = visibleLookup(read, input.spec.target, evidence.dictionary)
            return { trial, digest: evidence.digest, fields, dictionary, bindingFingerprint: fingerprint, ...this.validity() }
        } catch (error) {
            this.#trials.consume(trial)
            throw error
        }
    }

    private approval(actor: TransformActor, read: Read, binding: TransformBinding,
        id = read.scope.baseline?.id, epoch = read.epochs.get(binding.id)) {
        const proof = transformKey([actor.session, id, binding.id, binding.digest, binding.bindingFingerprint,
            epoch, read.metadata, read.snapshot])
        return { session: actor.session, key: id + "/" + binding.id, proof }
    }

    pruneSessions(active: (session: string) => boolean) {
        this.#approvals.pruneSessions(active)
    }

    forgetWorkspace(id: string) {
        this.#approvals.forget(id)
    }

    run(input: TransformRunRequest, actor: TransformActor) {
        enabled()
        return this.store.write(() => {
            const read = this.#reads.require(actor.session, input.read).value
            const { scope, projection } = read
            const base = scope.baseline
            const binding = projection.target.transforms?.find((item) => item.target === input.target && item.digest === input.digest)
            this.current(read, actor, binding)
            if (!base || !binding || input.componentId !== projection.target.id ||
                projectedFingerprint(projection, binding) !== binding.bindingFingerprint) expired()
            const history = scope.kind === "version"
            const state = this.scripts.state(base.id, binding.id)
            if (!history && (!state || state.paused || state.digest !== binding.digest)) {
                throw new ServiceError("forbidden", "此组件脚本已暂停。", "workspace_transform_paused")
            }
            const fields = readFields(read, binding)
            const approval = this.approval(actor, read, binding)
            if (!input.confirmed && (history || !this.#approvals.approved(approval))) {
                throw new ServiceError("forbidden", "请先确认在本设备上运行此组件脚本。", "workspace_transform_confirmation")
            }
            const { source, dictionary } = this.scripts.payload(base.id, binding)
            const entries = visibleLookup(read, binding.target, dictionary)
            actor.assertCurrent()
            const lease = this.#leases.issue(actor.session, { read, binding }, read)
            if (!history && input.confirmed) this.#approvals.grant(approval)
            return { source, fields, dictionary: entries, lease, ...this.validity() }
        })
    }

    renew(input: TransformRenewRequest, actor: TransformActor) {
        enabled()
        return this.store.write(() => {
            const entries = input.leases.map((lease) => this.#leases.require(actor.session, lease))
            for (const { value: { read, binding } } of entries) {
                this.current(read, actor, binding)
                if (read.scope.kind !== "version" && !this.#approvals.approved(this.approval(actor, read, binding))) expired()
            }
            const until = performance.now() + TRANSFORM_TTL_MS
            for (const entry of entries) entry.expires = until
            return this.validity()
        })
    }

    private savedBinding(input: TransformSourceRequest) {
        const saved = this.store.requireWorkspace(input.workspaceId)
        if (saved.revision !== input.revision) expired()
        const component = saved.document.components.find((item) => item.id === input.componentId)
        const binding = component && "transforms" in component &&
            component.transforms?.find((item) => item.target === input.target && item.digest === input.digest)
        if (!binding) expired()
        return { saved, binding }
    }

    async source(input: TransformSourceRequest, actor: TransformActor) {
        enabled()
        actor.assertCurrent()
        assertReadEnabled(this.catalog)
        const { saved } = this.savedBinding(input)
        const scope = await validateTransformSource(this.sources, saved.document, input.componentId, input.target)
        return this.store.write(() => {
            enabled()
            actor.assertCurrent()
            assertReadEnabled(this.catalog, scope.related)
            const { binding } = this.savedBinding(input)
            if (!this.sources.isScopeCurrent(scope.id, scope.metadata, scope.snapshot)) expired()
            return { source: this.scripts.source(saved.id, binding) }
        })
    }

    private authorizeTrial(actor: TransformActor, input: ApplyTransform, documentKey: string,
        saved?: StoredWorkspace, prior?: TransformBinding) {
        const trial = this.#trials.require(actor.session, input.trial).value
        const { read, target, digest } = trial
        const base = read.scope.baseline
        this.current(read, actor, prior)
        trial.assertProposal?.()
        if (read.scope.kind === "version" || base?.id !== saved?.id || base?.revision !== saved?.revision ||
            read.documentKey !== documentKey || read.projection.target.id !== input.componentId ||
            target !== input.spec.target || digest !== transformDigest(input.spec, input.source, trial.dictionary)) expired()
        return trial
    }

    // A copy owns its encrypted sources. Session tickets and live execution grants stay with the original.
    copyPaused(sourceId: string, targetId: string, document: WorkspaceDocument) {
        const bindings = transformBindings(document)
        for (const binding of bindings) {
            const data = this.scripts.payload(sourceId, binding)
            this.scripts.put(targetId, binding, data.source, data.dictionary)
            this.scripts.rotate(targetId, binding, true)
        }
        verifySources(this.scripts, targetId, bindings)
    }

    prepare(document: WorkspaceDocument, changes: TransformChange[], actor: TransformActor, saved?: StoredWorkspace): TransformWrite {
        actor.assertCurrent()
        assertTransformBaseline(document, saved?.document)
        const documentKey = transformKey(document)
        const edit = editTransforms(document, changes, (input, prior) => this.authorizeTrial(actor, input, documentKey, saved, prior))
        return {
            document: edit.document, recheck: edit.recheck,
            validate: () => {
                actor.assertCurrent()
                for (const { input, prior } of edit.applied) this.authorizeTrial(actor, input, documentKey, saved, prior)
            },
            commit: (id) => {
                for (const binding of edit.removed) this.scripts.revoke(id, binding.id)
                const grants = edit.applied.map(({ input, binding, evidence }) => {
                    this.scripts.put(id, binding, input.source, evidence.dictionary)
                    const state = this.scripts.state(id, binding.id)
                    const epoch = state && !state.paused && state.digest === binding.digest
                        ? state.epoch : this.scripts.rotate(id, binding, false)
                    return { grant: this.approval(actor, evidence.read, binding, id, epoch), trial: input.trial,
                        onCommitted: evidence.assertProposal?.onCommitted }
                })
                if (edit.applied.length) verifySources(this.scripts, id, transformBindings(edit.document))
                // The caller publishes only after the enclosing SQLite transaction commits.
                return () => {
                    for (const binding of edit.removed) this.#approvals.forget(id, binding.id)
                    for (const { grant, trial, onCommitted } of grants) {
                        this.#approvals.grant(grant)
                        this.#trials.consume(trial)
                        onCommitted?.()
                    }
                }
            },
        }
    }

    restore(saved: StoredWorkspace, step: HistoryStep, input: WorkspaceHistoryRequest, actor: TransformActor): TransformWrite {
        const bindings = transformBindings(step.document)
        const byId = new Map(bindings.map(binding => [binding.id, binding]))
        const removed = transformBindings(saved.document).filter((item) => !byId.has(item.id))
        const leases = input.transformLeases ?? []
        const activate = input.transformMode === "enable"
        const evidence = new Map<string, Read>()
        const validate = () => {
            actor.assertCurrent()
            if (!activate) return
            if (leases.length !== bindings.length) expired()
            evidence.clear()
            for (const key of leases) {
                const { read, binding } = this.#leases.require(actor.session, key).value
                const { scope } = read
                const original = byId.get(binding.id)
                if (scope.kind !== "version" || scope.baseline.id !== saved.id || scope.baseline.revision !== saved.revision ||
                    scope.targetRevision !== step.revision || original?.digest !== binding.digest ||
                    original.bindingFingerprint !== binding.bindingFingerprint) expired()
                this.current(read, actor, binding)
                evidence.set(binding.id, read)
            }
            if (evidence.size !== bindings.length) expired()
        }
        validate()
        return { document: step.document, validate, commit: (id) => {
            verifySources(this.scripts, id, bindings)
            const grants: Approval[] = []
            for (const binding of removed) this.scripts.revoke(id, binding.id)
            for (const binding of bindings) {
                const epoch = this.scripts.rotate(id, binding, !activate)
                const read = evidence.get(binding.id)
                if (read) grants.push(this.approval(actor, read, binding, id, epoch))
            }
            return () => {
                this.forgetWorkspace(id)
                grants.forEach((grant) => this.#approvals.grant(grant))
            }
        } }
    }

    collect(saved: StoredWorkspace) {
        this.scripts.collect(saved.id, transformBindings(saved.document),
            (keep) => this.store.history.visitRetained(saved.id, (document) => transformBindings(document).forEach(keep)))
    }

    // Pausing must remain available when disabled or the underlying database is offline.
    pause(input: TransformPauseRequest, actor: TransformActor) {
        const paused = this.store.write(() => {
            actor.assertCurrent()
            const { binding } = this.savedBinding(input)
            this.scripts.rotate(input.workspaceId, binding, true)
            return binding
        })
        this.#approvals.forget(input.workspaceId, paused.id)
        return { paused: true as const }
    }
}
