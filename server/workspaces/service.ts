import { consumesFirstRow } from "./component-plan.js"
import { prepareHistoryRestore } from "./history-restore.js"
import { isDeepStrictEqual } from "node:util"
import type { ParsedApiComponentRequest } from "../../shared/schemas/api-workspace.js"
import { getWorkspaceComponentBinding } from "./component-binding.js"
import { workspaceSourceIds } from "../../shared/workspace-sources.js"
import { versionLayout, versionParams, versionResult } from "./version-preview.js"
import { apiSnapshotScope, assertReadEnabled } from "./bindings.js"
import { assertNoTransformCreate, assertOrdinaryTransformWrite, assertTransformProtocol } from "./transform-policy.js"
import type { TransformChange } from "../../shared/schemas/transform-edit.js"
import type { TransformAccess, TransformActor } from "./transform-access.js"
import type { TransformWrite } from "./transform-write.js"
import { describeVersions } from "./versions.js"
import { chartResult, componentPageLimit, readComponentResult } from "./query-result.js"
import { changedActionBindings, withAvailableActions } from "../actions/bindings.js"
import { ReadActionCatalog } from "../actions/read-catalog.js"
import type { CreateOperation } from "../create-operation.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { DuplicateWorkspace } from "../../shared/schemas/workspace-duplicate.js"
import { DEFAULT_REQUEST_BODY_BYTES } from "../request-limits.js"
import type { QueryDetailsRequest, ParsedWorkspacePreview, VersionPreviewRequest, VersionQueryRequest, WorkspaceHistoryRequest } from "../../shared/schemas/workspace-requests.js"
import { hasCountDisplay } from "../../shared/count-displays/registry.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import { snapshotQuery, type DatasourceService } from "../datasources/service.js"
import { assertComponentScope, prepareComponentQuery, validateWorkspaceForSave, type ComponentReadOptions, type WorkspaceSources } from "./runtime.js"
import { assertWorkspaceRevision, SavedQueries, type SavedReadOptions } from "./saved-queries.js"
import type { HistoryStep } from "./history.js"
import type { WorkspaceStore } from "./store.js"
import type { WorkspaceManage } from "../../shared/schemas/workspace-summary.js"

export type { TransformAccess, TransformProjection, TransformReadScope } from "./transform-access.js"

type WorkspacePersistence = Pick<WorkspaceStore, "create" | "update" | "write" | "summaries" | "manage" | "requireWorkspace" | "revision" | "remove" | "history">
type WorkspaceDataAccess = WorkspaceSources & Pick<DatasourceService, "assertBindings" | "isScopeCurrent" | "queryDetails"> &
    Partial<Pick<DatasourceService, "api">>

export class WorkspaceService {
    readonly #store: WorkspacePersistence
    readonly #sources: WorkspaceDataAccess
    readonly #reads: SavedQueries
    readonly #catalog: ReadActionCatalog

    constructor(store: WorkspacePersistence, sources: WorkspaceDataAccess, catalog = new ReadActionCatalog(),
        private readonly ledger?: { assertMutable(id: string): void }, private readonly transforms?: TransformAccess) {
        this.#store = store
        this.#sources = sources
        this.#catalog = catalog
        this.#reads = new SavedQueries(store, sources, catalog)
    }

    withActionAvailability(saved: StoredWorkspace): StoredWorkspace {
        return withAvailableActions(saved, (query, action) =>
            this.#catalog.authorize(query, action, this.#sources.policy?.(query.datasourceId)))
    }

    summaries(trash = false) { return this.#store.summaries(trash) }

    requireWorkspace(id: string, transforms?: boolean) {
        const saved = this.#store.requireWorkspace(id)
        if (transforms !== undefined) assertTransformProtocol(saved.document, transforms)
        return this.withActionAvailability(this.#store.history.withStatus(saved))
    }

    versions(id: string) {
        const current = this.#store.requireWorkspace(id)
        const history = this.#store.history.snapshots(id)
        const result = describeVersions(current, history, (sourceId) => !!this.#sources.getPublic(sourceId))
        this.assertRevision(id, current.revision)
        return result
    }

    private previewSnapshot(id: string, { revision, targetRevision }: VersionPreviewRequest) {
        assertReadEnabled(this.#catalog)
        const current = this.#store.requireWorkspace(id)
        assertWorkspaceRevision(current.revision, revision)
        const document = targetRevision === revision ? current.document : this.#store.history.select(id, targetRevision).document
        for (const sourceId of workspaceSourceIds(document)) {
            if (!this.#sources.getPublic(sourceId)) {
                throw new ServiceError("conflict", "此版本引用的数据源已移除。", "workspace_history_unavailable")
            }
        }
        return { document, baseline: current.document }
    }

    previewVersion(id: string, input: VersionPreviewRequest, transforms: boolean) {
        const { document } = this.previewSnapshot(id, input)
        assertTransformProtocol(document, transforms)
        this.assertRevision(id, input.revision)
        return versionLayout(document)
    }

    async queryVersion(id: string, input: VersionQueryRequest, options: ComponentReadOptions, readId: string, transforms: boolean) {
        const { document, baseline } = this.previewSnapshot(id, input)
        assertTransformProtocol(document, transforms)
        const params = versionParams(document, input.componentId, input.params)
        const result = await readComponentResult(this.#sources, document, input.componentId, params, options, {
            kind: "preview", snapshot: true, baseline, catalog: this.#catalog,
        })
        this.assertRevision(id, input.revision)
        return options.tableTotal ? result : versionResult(input, readId, result)
    }

    assertRevision(id: string, revision: number) { assertWorkspaceRevision(this.#store.revision(id), revision) }

    manage(id: string, input: WorkspaceManage, assertCurrent: () => void) {
        this.#store.write(() => {
            assertCurrent()
            if (input.action === "trash" || input.action === "restore") this.ledger?.assertMutable(id)
            this.#store.manage(id, input)
        })
    }

    remove(id: string, revision: number, assertCurrent?: () => void) {
        this.#store.write(() => {
            assertCurrent?.()
            this.ledger?.assertMutable(id)
            this.#store.remove(id, revision)
        })
        this.transforms?.forgetWorkspace(id)
    }

    private checkGrants(document: WorkspaceDocument, previous?: WorkspaceDocument) {
        for (const { query, action } of changedActionBindings(document, previous)) {
            this.#catalog.authorize(query, action, this.#sources.policy?.(query.datasourceId))
        }
    }

    assertCreateInput(document: WorkspaceDocument, initialDocument?: WorkspaceDocument) {
        assertNoTransformCreate(document, initialDocument)
    }

    // Receipts omit documents. A draft cannot reproduce server-assigned script bindings.
    createReplayLoader(actor?: TransformActor) {
        if (!actor) return
        return (id: string, revision: number) => {
            actor?.assertCurrent()
            const saved = this.requireWorkspace(id, !!actor)
            assertWorkspaceRevision(saved.revision, revision)
            assertReadEnabled(this.#catalog, saved.document.components.some((item) => "rowsFrom" in item && !!item.rowsFrom))
            return saved
        }
    }

    private prepareTransform(document: WorkspaceDocument, changes: TransformChange[], actor?: TransformActor, saved?: StoredWorkspace) {
        if (!this.transforms || !actor) throw new ServiceError("forbidden", "请确认组件脚本操作。")
        return this.transforms.prepare(document, changes, actor, saved)
    }

    duplicate(id: string, { revision, title }: DuplicateWorkspace, transforms: boolean, assertCurrent: () => void, operation?: CreateOperation) {
        const saved = this.requireWorkspace(id, transforms && !!this.transforms)
        assertWorkspaceRevision(saved.revision, revision)
        const document = { ...saved.document, title }
        if (Buffer.byteLength(JSON.stringify(document)) > DEFAULT_REQUEST_BODY_BYTES) {
            throw new ServiceError("invalid_input", "单个工作台文档不能超过 1 MiB。")
        }
        return this.persist(document, operation, assertCurrent, undefined, {
            document, validate: () => this.assertRevision(id, revision),
            commit: target => { this.transforms?.copyPaused(id, target, document) },
        })
    }

    async create(document: WorkspaceDocument, operation?: CreateOperation, assertCurrent?: () => void, initialDocument?: WorkspaceDocument,
        changes?: TransformChange[], actor?: TransformActor, saveTask?: (saved: StoredWorkspace) => () => void) {
        this.assertCreateInput(document, initialDocument)
        const edit = changes && this.prepareTransform(document, changes, actor)
        return this.persist(document, operation, assertCurrent, initialDocument, edit, saveTask)
    }

    private async persist(document: WorkspaceDocument, operation?: CreateOperation, assertCurrent?: () => void,
        initialDocument?: WorkspaceDocument, edit?: TransformWrite, saveTask?: (saved: StoredWorkspace) => () => void) {
        const initial = initialDocument && await validateWorkspaceForSave(this.#sources, initialDocument, this.#catalog)
        document = edit?.document ?? document
        const { datasourceIds, revisions } = await validateWorkspaceForSave(this.#sources, document, this.#catalog)
        const { saved, publish } = this.#store.write(() => {
            // The session may have been revoked while reading schema. Check under the same write lock as the receipt.
            assertCurrent?.()
            const prior = operation?.replay<StoredWorkspace>()
            if (prior) return { saved: prior, publish: undefined }
            this.#sources.assertBindings(datasourceIds, revisions)
            this.checkGrants(document)
            if (initial && initialDocument) {
                this.#sources.assertBindings(initial.datasourceIds, initial.revisions)
                this.checkGrants(initialDocument)
            }
            edit?.validate()
            const created = this.#store.create(document, initialDocument)
            const publish = saveTask?.(created) ?? edit?.commit(created.id)
            return { saved: operation?.complete(created) ?? created, publish }
        })
        // Memory grants and one-shot trials cannot roll back with SQLite.
        publish?.()
        return saved
    }

    async update(id: string, revision: number, change: WorkspaceDocument | WorkspaceHistoryRequest,
        assertCurrent?: (catalogVersion: (id: string) => string | undefined) => void,
        transforms = false, changes?: TransformChange[], actor?: TransformActor, saveTask?: (saved: StoredWorkspace) => () => void) {
        const baseline = this.#store.requireWorkspace(id)
        if (baseline.revision !== revision) {
            throw new ServiceError("conflict", "工作台已更新，请读取当前版本。", "workspace_revision_conflict")
        }
        let step: HistoryStep | undefined
        let edit: TransformWrite | undefined
        let document: WorkspaceDocument
        if ("history" in change) {
            const restore = prepareHistoryRestore(this.#store.history, baseline, change, transforms, this.transforms, actor)
            step = restore.step
            edit = restore.edit
            document = step.document
        } else {
            assertOrdinaryTransformWrite(baseline.document, change, transforms)
            if (changes) edit = this.prepareTransform(change, changes, actor, baseline)
            document = edit?.document ?? change
        }
        const { datasourceIds, revisions, catalogVersion } = await validateWorkspaceForSave(this.#sources, document, this.#catalog,
            baseline.document, !!step, edit?.recheck)
        const result = this.#store.write(() => {
            assertCurrent?.(catalogVersion)
            this.ledger?.assertMutable(id)
            this.checkGrants(document, baseline.document)
            this.assertRevision(id, revision)
            const missing = baseline.document.components.find((item) => item.type === "count" && item.display && !hasCountDisplay(item.display.type))
            if (missing?.type === "count") {
                throw new ServiceError("conflict", `请恢复计数展示扩展 ${missing.display?.type} 后再修改此工作台。`, "workspace_missing_display")
            }
            this.#sources.assertBindings(datasourceIds, revisions)
            edit?.validate()
            const unchanged = !step && edit && isDeepStrictEqual(baseline.document, document)
            const saved = unchanged ? this.#store.history.withStatus(baseline) : this.#store.update(id, revision, document, step)
            const publish = saveTask?.(saved) ?? edit?.commit(id)
            if (!unchanged) this.transforms?.collect(saved)
            return { saved, publish }
        })
        result.publish?.()
        return result.saved
    }

    private draftBinding(input: ParsedWorkspacePreview, transforms: boolean) {
        const { baseline, document } = input
        const saved = baseline && this.#store.requireWorkspace(baseline.id)
        if (baseline) assertWorkspaceRevision(saved?.revision, baseline.revision)
        if (saved) assertOrdinaryTransformWrite(saved.document, document, transforms)
        else assertNoTransformCreate(document)
        return { preview: document, saved }
    }

    async apiRead({ scope, componentId, params, automatic, runtime = {}, refresh, snapshotId, purpose }: ParsedApiComponentRequest, session: string | undefined,
        signal: AbortSignal, transforms: boolean, actor?: TransformActor, assertSession?: () => void, draft?: string) {
        if (!session || !this.#sources.api || automatic && scope.kind !== "saved") {
            throw new ServiceError("forbidden", "当前上下文不允许此接口请求。")
        }
        assertReadEnabled(this.#catalog, false)
        const version = scope.kind === "draft" ? scope.baseline : scope
        const check = () => {
            assertSession?.()
            assertReadEnabled(this.#catalog, false)
            if (version) this.assertRevision(version.id, version.revision)
        }
        check()
        const document = scope.kind === "saved" ? this.#store.requireWorkspace(scope.id).document :
            scope.kind === "version" ? this.previewSnapshot(scope.id, scope).document :
            this.draftBinding({ ...scope, componentId }, transforms).preview
        assertTransformProtocol(document, transforms)
        const reader = purpose !== "total" && actor && transforms && actor.session === session ? this.transforms?.reader(scope.kind === "draft"
            ? { kind: "draft", baseline: scope.baseline }
            : scope.kind === "saved" ? { kind: "saved", baseline: scope }
                : { kind: "version", baseline: scope, targetRevision: scope.targetRevision }, actor) : undefined
        const binding = getWorkspaceComponentBinding(document, componentId)
        if (!binding.query.api) throw new ServiceError("invalid_input", "组件未绑定 API 查询。")
        if (purpose && (binding.component.type !== "table" || purpose === "complete" && binding.component.subview)) {
            throw new ServiceError("invalid_input", "只能从当前主表格补齐接口数据。")
        }
        if (runtime.chart?.compare && (!snapshotId || scope.kind === "version")) {
            throw new ServiceError("invalid_input", "时间对比需要当前图表已读取的快照。")
        }
        if (scope.kind === "version") runtime = versionParams(document, componentId, runtime)
        let defaults: Parameters<NonNullable<ComponentReadOptions["defaults"]>>[0] = {}
        const plan = await prepareComponentQuery(this.#sources, document, componentId, runtime,
            { signal, pageInfo: true, capture: reader?.capture, defaults: value => { defaults = value } }, scope.kind === "saved"
                ? { kind: "saved", catalog: this.#catalog }
                : { kind: "preview", catalog: this.#catalog, snapshot: scope.kind === "version" })
        const { result, current, calendar } = await this.#sources.api.pages.read({
            ...plan, params, check, session, automatic, refresh, snapshotId, purpose, signal,
            firstOnly: consumesFirstRow(binding.component), tablePage: binding.component.type === "table",
            scope: apiSnapshotScope(scope, draft),
        })
        check()
        return { ...result, ...defaults, ...chartResult(calendar, scope.kind === "version"), ...reader?.issue(result.rows, current) }
    }

    async queryDetails(input: QueryDetailsRequest, signal: AbortSignal, transforms: boolean) {
        const { componentId, params = {}, mode } = input
        const version = input.kind === "saved" ? input : input.baseline
        let document: WorkspaceDocument
        let baseline: WorkspaceDocument | undefined
        if (input.kind === "saved") {
            const current = this.#store.requireWorkspace(input.id)
            assertWorkspaceRevision(current.revision, input.revision)
            document = current.document
            assertTransformProtocol(document, transforms)
        } else {
            const draft = this.draftBinding(input, transforms)
            document = draft.preview
            baseline = draft.saved?.document
        }
        const pageInfo = componentPageLimit(document, componentId, params, mode === "page") !== undefined
        const plan = await prepareComponentQuery(this.#sources, document, componentId, params,
            { signal, pageInfo, tableTotal: mode === "total" },
            input.kind === "draft" ? { kind: "preview", baseline, catalog: this.#catalog }
                : { kind: "saved", catalog: this.#catalog })
        const { query, bindingSource, resultMode, options } = plan
        const details = query.api
            ? snapshotQuery(query, bindingSource.tables, bindingSource.access, resultMode, options).describe(bindingSource.engine)
            : await this.#sources.queryDetails(query, resultMode, options)
        assertComponentScope(this.#sources, this.#catalog, plan.options)
        if (version) assertWorkspaceRevision(this.#store.revision(version.id), version.revision)
        return details
    }

    async previewResult(input: ParsedWorkspacePreview, options: ComponentReadOptions = {}, transforms = false) {
        const { baseline, componentId, params } = input
        const { preview, saved } = this.draftBinding(input, transforms)
        const result = await readComponentResult(this.#sources, preview, componentId, params, options, {
            kind: "preview", baseline: saved?.document, catalog: this.#catalog,
        })
        if (baseline) assertWorkspaceRevision(this.#store.revision(baseline.id), baseline.revision)
        return result
    }

    async preview(input: ParsedWorkspacePreview) {
        return (await this.previewResult(input)).rows
    }

    queryResult(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams, options?: SavedReadOptions) {
        return this.#reads.run(id, revision, componentId, params, options)
    }

    async query(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams) {
        return (await this.queryResult(id, revision, componentId, params)).rows
    }
}
