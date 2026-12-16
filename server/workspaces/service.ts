import { isDeepStrictEqual } from "node:util"
import { assertVersionDisplay, versionLayout, versionParams, versionResult } from "./version-preview.js"
import { assertReadEnabled } from "./bindings.js"
import { assertDisplayChanges, prepareDisplayWrite } from "./display-write.js"
import { assertNoTransformCreate, assertOrdinaryTransformWrite, assertTransformProtocol, sameTransformBindings } from "./transform-policy.js"
import { hasTransforms } from "../../shared/schemas/browser-transform.js"
import type { TransformChange } from "../../shared/schemas/transform-edit.js"
import type { TransformAccess, TransformActor } from "./transform-access.js"
import type { TransformWrite } from "./transform-write.js"
import type { DisplayChanges } from "../../shared/schemas/workspace-requests.js"
import { describeVersions } from "./versions.js"
import { componentPageLimit, pageResult, readComponentResult } from "./query-result.js"
import { changedActionBindings, triggerQuery } from "../actions/bindings.js"
import { ReadActionCatalog } from "../actions/read-catalog.js"
import type { CreateOperation } from "../create-operation.js"
import type { StoredWorkspace } from "../../shared/schemas/workspace-response.js"
import type { QueryDetailsRequest, ParsedWorkspacePreview, VersionPreviewRequest, VersionQueryRequest, WorkspaceHistoryRequest } from "../../shared/schemas/workspace-requests.js"
import { hasCountDisplay } from "../../shared/count-displays/registry.js"
import { ServiceError } from "../errors.js"
import type { WorkspaceDocument, WorkspaceRuntimeParams } from "../../shared/schemas/workspace.js"
import type { DatasourceService } from "../datasources/service.js"
import { assertComponentScope, prepareComponentQuery, previewRawQuery, validateWorkspaceForSave, type ComponentReadOptions, type WorkspaceSources } from "./runtime.js"
import { assertWorkspaceRevision, executeLegacyWorkspaceQuery, SavedQueries, type SavedReadOptions } from "./saved-queries.js"
import type { HistoryStep } from "./history.js"
import type { WorkspaceStore } from "./store.js"

export type { TransformAccess, TransformProjection, TransformReadScope } from "./transform-access.js"

type WorkspacePersistence = Pick<WorkspaceStore, "create" | "update" | "write" | "list" | "summaries" | "requireWorkspace" | "revision" | "remove" | "history">
type WorkspaceDataAccess = WorkspaceSources & Pick<DatasourceService, "assertBindings" | "isScopeCurrent" | "queryDetails">

function reviewHistoryBindings(before: WorkspaceDocument, after: WorkspaceDocument) {
    const actionsChanged = changedActionBindings(after, before).length || changedActionBindings(before, after).length
    const relations = (doc: WorkspaceDocument) => doc.version === 2
        ? doc.components.flatMap((item) => item.type === "table" && item.rowsFrom ? [[item.id, item.rowsFrom]] : [])
        : []
    const relationsChanged = JSON.stringify(relations(before)) !== JSON.stringify(relations(after))
    if (!actionsChanged && !relationsChanged) return
    const scope = actionsChanged && relationsChanged ? "操作绑定和表格关联" : actionsChanged ? "操作绑定" : "表格关联"
    throw new ServiceError("conflict", `此次恢复会更改工作台的${scope}。`, "workspace_history_review")
}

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
        const { document } = saved
        if (document.version !== 2 || !document.actions?.length) return saved
        const enabledActionIds = document.actions.flatMap((action) => {
            try {
                const query = triggerQuery(document, action)
                this.#catalog.authorize(query, action, this.#sources.policy?.(query.datasourceId))
                return [action.id]
            } catch {
                return []
            }
        })
        return { ...saved, enabledActionIds }
    }

    list(transforms = false) {
        return this.#store.list().map((saved) => {
            assertTransformProtocol(saved.document, transforms)
            return this.withActionAvailability(saved)
        })
    }

    summaries() { return this.#store.summaries() }

    // Loading the optional authoring adapter cannot affect saved rules or ordinary reads.
    async checkDisplayFormula(source: string) {
        if (process.env.SHURIVA_DISABLE_DISPLAY_FORMULA === "1") {
            throw new ServiceError("unavailable", "高级公式检查已停用，可继续使用普通条件。")
        }
        const { compileDisplayFormula } = await import("./display-formula.js")
        return compileDisplayFormula(source)
    }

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
        for (const sourceId of new Set(document.queries.map((query) => query.datasourceId))) {
            if (!this.#sources.getPublic(sourceId)) {
                throw new ServiceError("conflict", "此版本引用的数据源已移除。", "workspace_history_unavailable")
            }
        }
        return { document, baseline: current.document }
    }

    previewVersion(id: string, input: VersionPreviewRequest, display = false, transforms = false) {
        const { document } = this.previewSnapshot(id, input)
        assertTransformProtocol(document, transforms)
        assertVersionDisplay(document, display)
        this.assertRevision(id, input.revision)
        return versionLayout(document, display)
    }

    async queryVersion(id: string, input: VersionQueryRequest, options: ComponentReadOptions, readId?: string, transforms = false) {
        const { document, baseline } = this.previewSnapshot(id, input)
        assertTransformProtocol(document, transforms)
        assertVersionDisplay(document, readId !== undefined)
        const params = versionParams(document, input.componentId, input.params)
        const result = await readComponentResult(this.#sources, document, input.componentId, params, options, {
            kind: "preview", snapshot: true, baseline, catalog: this.#catalog,
        })
        this.assertRevision(id, input.revision)
        return readId && !options.tableTotal ? versionResult(document, input, readId, result) : result
    }

    assertRevision(id: string, revision: number) {
        assertWorkspaceRevision(this.#store.revision(id), revision)
    }

    remove(id: string, revision: number) {
        this.#store.write(() => {
            this.ledger?.assertMutable(id)
            this.#store.remove(id, revision)
        })
    }

    private checkGrants(document: WorkspaceDocument, previous?: WorkspaceDocument) {
        for (const { query, action } of changedActionBindings(document, previous)) {
            this.#catalog.authorize(query, action, this.#sources.policy?.(query.datasourceId))
        }
    }

    assertCreateInput(document: WorkspaceDocument, initialDocument?: WorkspaceDocument) {
        assertNoTransformCreate(document, initialDocument)
    }

    replayTransformCreate(id: string, revision: number, actor: TransformActor) {
        actor.assertCurrent()
        const saved = this.requireWorkspace(id, true)
        assertWorkspaceRevision(saved.revision, revision)
        assertReadEnabled(this.#catalog, saved.document.components.some((item) => "rowsFrom" in item && !!item.rowsFrom))
        return saved
    }

    private prepareTransform(document: WorkspaceDocument, changes: TransformChange[], actor?: TransformActor, saved?: StoredWorkspace) {
        if (!this.transforms || !actor) throw new ServiceError("forbidden", "请确认组件脚本操作。")
        return this.transforms.prepare(document, changes, actor, saved)
    }

    async create(document: WorkspaceDocument, operation?: CreateOperation, assertCurrent?: () => void, initialDocument?: WorkspaceDocument,
        changes?: TransformChange[], actor?: TransformActor) {
        this.assertCreateInput(document, initialDocument)
        const edit = changes && this.prepareTransform(document, changes, actor)
        const assigned = new Map<string, string>()
        if (initialDocument) initialDocument = prepareDisplayWrite(initialDocument, undefined, assigned)
        const initial = initialDocument && await validateWorkspaceForSave(this.#sources, initialDocument, this.#catalog)
        document = prepareDisplayWrite(edit?.document ?? document, initialDocument, assigned)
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
            const publish = edit?.commit(created.id)
            return { saved: operation?.complete(created) ?? created, publish }
        })
        // Memory grants and one-shot trials cannot roll back with SQLite.
        publish?.()
        return saved
    }

    async update(id: string, revision: number, change: WorkspaceDocument | WorkspaceHistoryRequest,
        assertCurrent?: () => void, displayChanges?: DisplayChanges, transforms = false, changes?: TransformChange[], actor?: TransformActor) {
        const baseline = this.#store.requireWorkspace(id)
        if (baseline.revision !== revision) {
            throw new ServiceError("conflict", "工作台已更新，请读取当前版本。", "workspace_revision_conflict")
        }
        let step: HistoryStep | undefined
        let edit: TransformWrite | undefined
        let document: WorkspaceDocument
        if ("history" in change) {
            step = change.history === "restore"
                ? this.#store.history.select(id, change.targetRevision)
                : this.#store.history.next(id, change.history)
            document = step.document
            assertTransformProtocol(baseline.document, transforms)
            assertTransformProtocol(document, transforms)
            if ((hasTransforms(baseline.document) || hasTransforms(document)) &&
                (change.transformMode || !sameTransformBindings(baseline.document, document))) {
                if (!change.transformMode || !actor || !this.transforms) {
                    throw new ServiceError("conflict", "此操作涉及组件脚本，请确认恢复方式。", "workspace_transform_review")
                }
                edit = this.transforms.restore(baseline, step, change, actor)
            }
            if (step.direction === "restore" && isDeepStrictEqual(document, baseline.document)) {
                throw new ServiceError("conflict", "此版本与当前工作台内容相同。", "workspace_history_unchanged")
            }
            if (!change.confirmBindings) reviewHistoryBindings(baseline.document, document)
        } else {
            assertOrdinaryTransformWrite(baseline.document, change, transforms)
            assertDisplayChanges(baseline.document, change, displayChanges)
            if (changes) edit = this.prepareTransform(change, changes, actor, baseline)
            document = prepareDisplayWrite(edit?.document ?? change, baseline.document)
        }
        const { datasourceIds, revisions } = await validateWorkspaceForSave(this.#sources, document, this.#catalog,
            baseline.document, !!step, edit?.recheck)
        const result = this.#store.write(() => {
            assertCurrent?.()
            this.ledger?.assertMutable(id)
            this.checkGrants(document, baseline.document)
            this.assertRevision(id, revision)
            const missing = baseline.document.components.find((item) => item.type === "count" && item.display && !hasCountDisplay(item.display.type))
            if (missing?.type === "count") {
                throw new ServiceError("conflict", `请恢复计数展示扩展 ${missing.display?.type} 后再修改此工作台。`, "workspace_missing_display")
            }
            this.#sources.assertBindings(datasourceIds, revisions)
            edit?.validate()
            const unchanged = !step && (displayChanges || edit) && isDeepStrictEqual(baseline.document, document)
            const saved = unchanged ? this.#store.history.withStatus(baseline) : this.#store.update(id, revision, document, step)
            const publish = edit?.commit(id)
            if (!unchanged) this.transforms?.collect(saved)
            return { saved, publish }
        })
        result.publish?.()
        return result.saved
    }

    private draftBinding(input: Extract<ParsedWorkspacePreview, { document: WorkspaceDocument }>, transforms: boolean) {
        const { baseline, document } = input
        const saved = baseline && this.#store.requireWorkspace(baseline.id)
        if (baseline) assertWorkspaceRevision(saved?.revision, baseline.revision)
        if (saved) assertOrdinaryTransformWrite(saved.document, document, transforms)
        else assertNoTransformCreate(document)
        const preview = saved ? prepareDisplayWrite(document, saved.document) : document
        return { preview, saved }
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
        const details = await this.#sources.queryDetails(plan.query, plan.resultMode, plan.options)
        assertComponentScope(this.#sources, this.#catalog, plan.options)
        if (version) assertWorkspaceRevision(this.#store.revision(version.id), version.revision)
        return details
    }

    async previewResult(input: ParsedWorkspacePreview, options: ComponentReadOptions = {}, transforms = false) {
        if (!("document" in input)) {
            if (options.tableTotal) throw new ServiceError("invalid_input", "只有表格组件可查询分页总数。")
            return pageResult(await previewRawQuery(this.#sources, input, options, this.#catalog), options.pageInfo ? input.limit : undefined)
        }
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

    legacyQuery(id: string, queryId: string, signal?: AbortSignal) {
        return executeLegacyWorkspaceQuery(this.#store, this.#sources, this.#catalog, id, queryId, signal)
    }

    queryResult(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams, options?: SavedReadOptions) {
        return this.#reads.run(id, revision, componentId, params, options)
    }

    async query(id: string, revision: number, componentId: string, params?: WorkspaceRuntimeParams) {
        return (await this.queryResult(id, revision, componentId, params)).rows
    }
}
