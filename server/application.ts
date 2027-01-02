import { ServiceError } from "./errors.js"
import { DatabaseService } from "./actions/database-service.js"
import { ApiActions } from "./actions/api-actions.js"
import { ApiTransfers } from "./workspaces/api-transfer.js"
import { RefundLedger } from "./actions/refund-ledger.js"
import { RefundService } from "./actions/refund-service.js"
import { PageExport } from "./actions/page-export.js"
import { WorkflowPolicy, validSandbox, type WorkflowPilot } from "./actions/workflow-policy.js"
import { WorkflowPages } from "./workspaces/workflow-pages.js"
import { NoteService } from "./actions/note-service.js"
import { NoteLedger } from "./actions/note-ledger.js"
import { denied, NotePolicy, type NotePilot } from "./actions/note-policy.js"
import { PostgresNoteDriver } from "./datasources/note-postgres.js"
import type { NoteDriver } from "./datasources/note-contracts.js"
import { WorkspaceMemoryService } from "./ai/workspace-memory.js"
import { ReadActionCatalog } from "./actions/read-catalog.js"
import { CreateOperations } from "./create-operation.js"
import { AiSettingsStore } from "./ai/config-store.js"
import { SourceDescriptions } from "./ai/source-descriptions.js"
import { ConfiguredWorkspaceModel, descriptionGenerator, dictionaryGenerator, testAiConnection } from "./ai/provider.js"
import { defaultDescriptionLimits, readAssistantLimits } from "./ai/assistant-limits.js"
import { WorkspaceAssistant } from "./ai/service.js"
import { DialogueReferences } from "./ai/dialogue-references.js"
import { LogCenter } from "./operations/log-center.js"
import { TurnDiagnostics } from "./ai/turn-diagnostics.js"
import { TransformTickets } from "./ai/transform-tickets.js"
import { AiSettingsService } from "./ai/settings-service.js"
import { ModelPolicy } from "./ai/model-policy.js"
import { modelLimits } from "./config/model-limits.js"
import { InstanceActivity } from "./operations/instance-activity.js"
import { instanceState } from "./operations/readiness.js"
import { SessionService } from "./auth/session.js"
import { AuthStore } from "./auth/store.js"
import { createDatasourceModule } from "./datasources/module.js"
import type { Storage } from "./storage.js"
import { WorkspaceService } from "./workspaces/service.js"
import { assertOrdinaryTransformWrite } from "./workspaces/transform-policy.js"
import { WorkspaceStore } from "./workspaces/store.js"
import { SourceRepairs } from "./workspaces/source-repair.js"
import { TableExports } from "./workspaces/table-export.js"
import { TransformAccess } from "./workspaces/transform-access.js"
import { TransformStore } from "./workspaces/transform-store.js"

/** Wire the Community use cases and their persistence adapters once per instance. */
export type PilotOptions = { pilot: NotePilot; driver?: NoteDriver }
export function createApplication(storage: Storage, options?: PilotOptions, workflows?: WorkflowPilot) {
    const limits = modelLimits(process.env)
    const modelPolicy = new ModelPolicy(storage.db, limits)
    const activity = new InstanceActivity(storage.db)
    const auth = new AuthStore(storage.db)
    const sessions = new SessionService(auth)
    const workspaceStore = new WorkspaceStore(storage)
    const ledger = options || NoteLedger.exists(storage) ? new NoteLedger(storage) : undefined
    const endpoint = workflows?.refunds
    const sandbox = endpoint && validSandbox(endpoint) && workflows.reviewer === "local-operator"
    const refundLedger = sandbox || RefundLedger.exists(storage) ? new RefundLedger(storage) : undefined
    const pending = (id: string, passwordOnly = false): boolean => {
        database.assertConnectionMutable(id, passwordOnly)
        return apiActions.usesDatasource(id) || !!ledger?.usesDatasource(id) || !!refundLedger?.usesDatasource(id)
    }
    const { sources, apiWriter, fileImports, requireSource, maintain } = createDatasourceModule(storage, {
        usesDatasource: id => pending(id) || workspaceStore.usesDatasource(id),
    })
    const database = new DatabaseService(storage, sources, requireSource, id => workspaceStore.revision(id), id => workspaceStore.requireWorkspace(id))
    const apiActions = new ApiActions(storage, apiWriter, id => workspaceStore.requireWorkspace(id))
    const connections = maintain({ workspaces: id => workspaceStore.connectionImpact(id), assertMutable(id, passwordOnly) {
        if (pending(id, passwordOnly)) throw new ServiceError("conflict", "该连接有操作尚未完成，请先核对操作状态。")
    } })
    const policy = options && new NotePolicy(options.pilot, requireSource, storage)
    const driver = options && (options.driver ?? new PostgresNoteDriver())
    const workflowPolicy = workflows && new WorkflowPolicy(workflows, requireSource, storage)
    const catalog = new ReadActionCatalog(
        process.env.SHURIVA_DISABLE_RELATED_ROWS === "1" ? ["schema.describe", "data.query"] : undefined, policy, workflowPolicy,
    )
    const scripts = new TransformStore(storage)
    const apiTransfers = new ApiTransfers(storage, sources, id => workspaceStore.requireWorkspace(id), catalog)
    const transformTickets = new TransformTickets((id, bindingId) => scripts.state(id, bindingId)?.epoch)
    const transforms = new TransformAccess(workspaceStore, scripts, sources, catalog, transformTickets)
    const workspaces = new WorkspaceService(workspaceStore, sources, catalog, {
        assertMutable(id) {
            ledger?.assertMutable(id)
            apiActions.assertMutable(id)
            refundLedger?.assertMutable(id)
        },
    }, transforms)
    const pages = workflowPolicy && new WorkflowPages(workspaces, sources, workflowPolicy, storage)
    const refunds = pages && sandbox && workflows && refundLedger ? new RefundService(refundLedger, pages.refundRow, workflows) : undefined
    const exports = pages && workflows?.exports ? new PageExport(storage, pages.exportPage) : undefined
    const notes = new NoteService(policy && driver && ledger ? {
        policy, driver, ledger, workspace: (id) => workspaceStore.requireWorkspace(id),
        access: (id) => sources.policy(id),
        async assertTarget(id, revision, component, field, key) {
            const result = await workspaces.queryResult(id, revision, component, undefined,
                { target: { purpose: "status", identity: { field, value: key } } })
            if (result.rows.length !== 1 || result.rows[0]?.[field] !== key) denied()
        },
    } : undefined)
    let sessionCleanup: NodeJS.Timeout | undefined
    const recover = () => {
        database.recover()
        apiActions.recover()
        sources.api.pages.recover()
        ledger?.recoverPending()
        refundLedger?.recoverPending()
        function sweep() {
            const now = Date.now()
            auth.expire(now)
            sources.api.pages.prune(session => (auth.expiresAt(session) ?? 0) > now)
            transforms.pruneSessions(session => (auth.expiresAt(session) ?? 0) > now)
        }
        sweep()
        sessionCleanup ??= setInterval(() => {
            // Expired sessions already fail access checks. Retry disk cleanup after transient contention.
            try { sweep() } catch { /* next sweep */ }
        }, 5 * 60_000).unref()
    }
    const logs = new LogCenter(storage.dataDir, Date.now, storage)
    const diagnostics = new TurnDiagnostics(undefined, logs.save, logs)
    const close = async () => {
        clearInterval(sessionCleanup)
        diagnostics.dispose()
        logs.close()
        transformTickets.dispose()
        exports?.close()
        try { await Promise.all([driver?.close(), refunds?.close()]) } finally { await sources.close() }
    }
    const { settings, assistant, descriptions, memory } = createAssistant(storage, modelPolicy, sources,
        catalog, transformTickets, workspaces, workspaceStore)
    return { memory, catalog, database, apiActions, apiTransfers, notes, exports, refunds, close, recover, operations: new CreateOperations(storage), sessions, sources,
        connections, fileImports, workspaces, tableExports: new TableExports(workspaceStore, sources, catalog),
        repairs: new SourceRepairs(workspaceStore, sources, catalog, workspaces),
        activity, modelPolicy, restrictedOrigins: limits.allowedOrigins !== undefined,
        isReady: () => instanceState(storage).status === "ready",
        transforms, transformTickets, settings, assistant, descriptions, diagnostics, logs }
}

function createAssistant(storage: Storage, modelPolicy: ModelPolicy, sources: ReturnType<typeof createDatasourceModule>["sources"],
    catalog: ReadActionCatalog, transformTickets: TransformTickets, workspaces: WorkspaceService, workspaceStore: WorkspaceStore) {
    const memory = new WorkspaceMemoryService(storage, sources, workspaceStore, catalog)
    const settings = new AiSettingsService(new AiSettingsStore(storage), (config, signal) => testAiConnection(config, signal, modelPolicy))
    const limits = readAssistantLimits()
    const descriptions = new SourceDescriptions(sources, () => {
        const { version, config } = settings.activeModel()
        return { version, generate: descriptionGenerator(config, modelPolicy), dictionary: dictionaryGenerator(config, modelPolicy) }
    }, readAssistantLimits(process.env, defaultDescriptionLimits))
    const assistant = new WorkspaceAssistant(sources, (selection) => new ConfiguredWorkspaceModel(settings.select(selection), undefined, undefined, modelPolicy), {
        memory, catalog, transformTickets, limits, dialogues: new DialogueReferences(storage),
        assertTransformRevision(workspace) { if (workspace) workspaces.assertRevision(workspace.id, workspace.revision) },
        assertSavedEditor(editor, negotiated) {
            workspaces.assertRevision(editor.workspaceId, editor.revision)
            const prior = workspaceStore.requireWorkspace(editor.workspaceId)
            assertOrdinaryTransformWrite(prior.document, editor.document, negotiated)
            return prior.document
        },
        assertVersions({ aiModel, editor }) {
            if (editor?.kind === "saved") workspaces.assertRevision(editor.workspaceId, editor.revision)
            settings.select(aiModel)
        },
    })
    return { settings, assistant, descriptions, memory }
}

export type Application = ReturnType<typeof createApplication>
