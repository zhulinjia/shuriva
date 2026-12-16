import { createHash, randomBytes } from "node:crypto"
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
    related: boolean
    document: WorkspaceDocument
    params: WorkspaceRuntimeParams
}
type Read = Omit<TransformProjection, "document" | "params"> & {
    scope: TransformReadScope
    documentKey: string
    paramsKey: string
    missing: Set<string>
    epochs: Map<string, string | undefined>
}
type ProposalAccess = {
    startTrial(input: TransformTrialRequest, actor: TransformActor, read: Pick<Read, "scope" | "documentKey">): (() => void) | undefined
}
type Trial = { read: Read; target: string; digest: string; fingerprint: string; assertProposal?: () => void }
type Lease = { read: Read; binding: TransformBinding }

export function transformKey(value: unknown) {
    return createHash("sha256").update(JSON.stringify(value)).digest("base64url")
}

function expired(): never {
    throw new ServiceError("conflict", "组件数据或授权已变化，请刷新后重试。", "workspace_transform_expired")
}

function readFields(read: Read, { target, scope }: TransformBinding | TransformTrialRequest["spec"]) {
    const fields = automaticTransformInputs(read.projection, target, scope)
    // A malformed row must not silently remove a valid column from every other row.
    if (fields.some((field) => read.missing.has(field))) expired()
    return fields
}

function enabled() {
    if (!browserTransformsEnabled()) {
        throw new ServiceError("forbidden", "此实例未启用组件脚本。", "workspace_transform_disabled")
    }
}

// Random capabilities identify a single checked response, never a client-selected
// page number or caller-supplied version preview ID. Restart invalidates them.
class Tickets<T> {
    readonly #items = new Map<string, { session: string; expires: number; value: T }>()
    #cleanup?: NodeJS.Timeout

    // Trial scope callbacks can retain model authorization metadata. Release
    // them on expiry even if the user never makes another request.
    private schedule(delay: number) {
        this.#cleanup = setTimeout(() => {
            this.#cleanup = undefined
            const now = performance.now()
            let next = Infinity
            for (const [key, item] of this.#items) {
                if (item.expires <= now) this.#items.delete(key)
                else next = Math.min(next, item.expires)
            }
            if (next < Infinity) this.schedule(next - now)
        }, Math.ceil(delay)).unref()
    }

    issue(session: string, value: T) {
        const key = randomBytes(32).toString("base64url")
        while (this.#items.size >= 256) this.#items.delete(this.#items.keys().next().value!)
        this.#items.set(key, { session, expires: performance.now() + TRANSFORM_TTL_MS, value })
        if (!this.#cleanup) this.schedule(TRANSFORM_TTL_MS)
        return key
    }

    require(session: string, key: string) {
        const entry = this.#items.get(key)
        if (!entry || entry.session !== session || entry.expires <= performance.now()) expired()
        return entry
    }

    consume(key: string) { this.#items.delete(key) }
}

export class TransformAccess {
    readonly #reads = new Tickets<Read>()
    readonly #trials = new Tickets<Trial>()
    readonly #leases = new Tickets<Lease>()
    readonly #approvals = new Set<string>()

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
            issue: (rows: WorkspaceQueryRow[]) => {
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
                const read = { ...context, scope, documentKey: transformKey(document), paramsKey: transformKey(params), epochs, missing }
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
        const fingerprint = projectedFingerprint(read.projection, input.spec, true)
        const fields = readFields(read, input.spec)
        const digest = transformDigest(input.spec, input.source)
        if (input.proposalRef && !this.proposals) expired()
        const assertProposal = this.proposals?.startTrial(input, actor, read)
        const trial = this.#trials.issue(actor.session, { read, target: input.spec.target, digest, fingerprint, assertProposal })
        return { trial, digest, fields, bindingFingerprint: fingerprint, ...this.validity() }
    }

    private approval(actor: TransformActor, read: Read, binding: TransformBinding,
        id = read.scope.baseline?.id, epoch = read.epochs.get(binding.id)) {
        return transformKey([actor.session, id, binding.id, binding.digest, binding.bindingFingerprint,
            epoch, read.metadata, read.snapshot])
    }

    private grant(approval: string) {
        if (this.#approvals.size >= 1024) this.#approvals.delete(this.#approvals.values().next().value!)
        this.#approvals.add(approval)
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
            if (!input.confirmed && (history || !this.#approvals.has(approval))) {
                throw new ServiceError("forbidden", "请先确认在本设备上运行此组件脚本。", "workspace_transform_confirmation")
            }
            const source = this.scripts.source(base.id, binding)
            actor.assertCurrent()
            if (!history && input.confirmed) this.grant(approval)
            return { source, fields, lease: this.#leases.issue(actor.session, { read, binding }), ...this.validity() }
        })
    }

    renew(input: TransformRenewRequest, actor: TransformActor) {
        enabled()
        return this.store.write(() => {
            const entries = input.leases.map((lease) => this.#leases.require(actor.session, lease))
            for (const { value: { read, binding } } of entries) {
                this.current(read, actor, binding)
                if (read.scope.kind !== "version" && !this.#approvals.has(this.approval(actor, read, binding))) expired()
            }
            const until = performance.now() + TRANSFORM_TTL_MS
            for (const entry of entries) entry.expires = until
            return this.validity()
        })
    }

    private savedBinding(input: TransformSourceRequest) {
        const saved = this.store.requireWorkspace(input.workspaceId)
        if (saved.revision !== input.revision || saved.document.version !== 2) expired()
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
            target !== input.spec.target || digest !== transformDigest(input.spec, input.source)) expired()
        return trial
    }

    prepare(document: WorkspaceDocument, changes: TransformChange[], actor: TransformActor, saved?: StoredWorkspace): TransformWrite {
        actor.assertCurrent()
        assertTransformBaseline(document, saved?.document)
        const documentKey = transformKey(document)
        let approval: { input: ApplyTransform; prior?: TransformBinding; read: Read } | undefined
        const edit = editTransforms(document, changes, (input, prior) => {
            const trial = this.authorizeTrial(actor, input, documentKey, saved, prior)
            approval = { input, prior, read: trial.read }
            return trial
        })
        return {
            document: edit.document, recheck: edit.recheck,
            validate: () => {
                actor.assertCurrent()
                if (approval) this.authorizeTrial(actor, approval.input, documentKey, saved, approval.prior)
            },
            commit: (id) => {
                for (const binding of edit.removed) this.scripts.revoke(id, binding.id)
                if (!approval || !edit.applied) return
                const { input, read } = approval
                this.scripts.put(id, edit.applied, input.source)
                verifySources(this.scripts, id, transformBindings(edit.document))
                const state = this.scripts.state(id, edit.applied.id)
                const epoch = state && !state.paused && state.digest === edit.applied.digest
                    ? state.epoch : this.scripts.rotate(id, edit.applied, false)
                const grant = this.approval(actor, read, edit.applied, id, epoch)
                return () => {
                    this.grant(grant)
                    this.#trials.consume(input.trial)
                }
            },
        }
    }

    restore(saved: StoredWorkspace, step: HistoryStep, input: WorkspaceHistoryRequest, actor: TransformActor): TransformWrite {
        const bindings = transformBindings(step.document)
        const removed = transformBindings(saved.document).filter((item) => !bindings.some((binding) => binding.id === item.id))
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
                if (scope.kind !== "version" || scope.baseline.id !== saved.id || scope.baseline.revision !== saved.revision ||
                    scope.targetRevision !== step.revision || !bindings.some((item) => item.id === binding.id
                        && item.digest === binding.digest && item.bindingFingerprint === binding.bindingFingerprint)) expired()
                this.current(read, actor, binding)
                evidence.set(binding.id, read)
            }
            if (evidence.size !== bindings.length) expired()
        }
        validate()
        return { document: step.document, validate, commit: (id) => {
            verifySources(this.scripts, id, bindings)
            const grants: string[] = []
            for (const binding of removed) this.scripts.revoke(id, binding.id)
            for (const binding of bindings) {
                const epoch = this.scripts.rotate(id, binding, !activate)
                const read = evidence.get(binding.id)
                if (read) grants.push(this.approval(actor, read, binding, id, epoch))
            }
            return () => grants.forEach((grant) => this.grant(grant))
        } }
    }

    collect(saved: StoredWorkspace) {
        this.scripts.collect(saved.id, transformBindings(saved.document),
            (keep) => this.store.history.visitRetained(saved.id, (document) => transformBindings(document).forEach(keep)))
    }

    // Pausing must remain available when disabled or the underlying database is offline.
    pause(input: TransformPauseRequest, actor: TransformActor) {
        return this.store.write(() => {
            actor.assertCurrent()
            const { binding } = this.savedBinding(input)
            this.scripts.rotate(input.workspaceId, binding, true)
            return { paused: true as const }
        })
    }
}
