import { tablePolicy } from "../shared/schemas/source-access.js"
import { DatabaseService } from "./actions/database-service.js"
import { RefundLedger } from "./actions/refund-ledger.js"
import { RefundService } from "./actions/refund-service.js"
import { PageExport } from "./actions/page-export.js"
import { WorkflowPolicy, validSandbox, type WorkflowPilot } from "./actions/workflow-policy.js"
import { WorkflowPages } from "./workspaces/workflow-pages.js"
import { NoteService } from "./actions/note-service.js"
import { NoteLedger } from "./actions/note-ledger.js"
import { NotePolicy, type NotePilot } from "./actions/note-policy.js"
import { PostgresNoteDriver } from "./datasources/note-postgres.js"
import type { NoteDriver } from "./datasources/note-contracts.js"
import { ReadActionCatalog } from "./actions/read-catalog.js"
import { CreateOperations } from "./create-operation.js"
import { AiSettingsStore } from "./ai/config-store.js"
import { SourceDescriptions } from "./ai/source-descriptions.js"
import { ConfiguredWorkspaceModel, descriptionGenerator, testAiConnection } from "./ai/provider.js"
import { WorkspaceAssistant } from "./ai/service.js"
import { TransformTickets } from "./ai/transform-tickets.js"
import { AiSettingsService } from "./ai/settings-service.js"
import { SessionService } from "./auth/session.js"
import { AuthStore } from "./auth/store.js"
import { createDatasourceModule } from "./datasources/module.js"
import type { Storage } from "./storage.js"
import { WorkspaceService } from "./workspaces/service.js"
import { assertOrdinaryTransformWrite } from "./workspaces/transform-policy.js"
import { WorkspaceStore } from "./workspaces/store.js"
import { TransformAccess } from "./workspaces/transform-access.js"
import { TransformStore } from "./workspaces/transform-store.js"

/** Wire the Community use cases and their persistence adapters once per instance. */
export type PilotOptions = { pilot: NotePilot; driver?: NoteDriver }
export function createApplication(storage: Storage, options?: PilotOptions, workflows?: WorkflowPilot) {
    const sessions = new SessionService(new AuthStore(storage.db))
    const workspaceStore = new WorkspaceStore(storage)
    const ledger = options || NoteLedger.exists(storage) ? new NoteLedger(storage) : undefined
    const endpoint = workflows?.refunds
    const sandbox = endpoint && validSandbox(endpoint) && workflows.reviewer === "local-operator"
    const refundLedger = sandbox || RefundLedger.exists(storage) ? new RefundLedger(storage) : undefined
    const { sources, fileImports, requireSource } = createDatasourceModule(storage, {
        usesDatasource: (id): boolean => {
            database.assertRemovable(id)
            return workspaceStore.usesDatasource(id) || !!ledger?.usesDatasource(id) || !!refundLedger?.usesDatasource(id)
        },
        lookupAliases: (id) => workspaceStore.lookupAliases(id),
    })
    const database = new DatabaseService(storage, sources, requireSource, id => workspaceStore.revision(id), id => workspaceStore.requireWorkspace(id))
    const policy = options && new NotePolicy(options.pilot, requireSource, storage)
    const driver = options && (options.driver ?? new PostgresNoteDriver())
    const workflowPolicy = workflows && new WorkflowPolicy(workflows, requireSource, storage)
    const catalog = new ReadActionCatalog(
        process.env.SHURIVA_DISABLE_RELATED_ROWS === "1" ? ["schema.describe", "data.query"] : undefined, policy, workflowPolicy,
    )
    const scripts = new TransformStore(storage)
    const transformTickets = new TransformTickets((id, bindingId) => scripts.state(id, bindingId)?.epoch)
    const transforms = new TransformAccess(workspaceStore, scripts, sources, catalog, transformTickets)
    const workspaces = new WorkspaceService(workspaceStore, sources, catalog, {
        assertMutable(id) {
            ledger?.assertMutable(id)
            refundLedger?.assertMutable(id)
        },
    }, transforms)
    const pages = workflowPolicy && new WorkflowPages(workspaces, sources, workflowPolicy, storage)
    const refunds = pages && sandbox && workflows && refundLedger ? new RefundService(refundLedger, pages.refundRow, workflows) : undefined
    const exports = pages && workflows?.exports ? new PageExport(storage, pages.exportPage) : undefined
    const notes = new NoteService(policy && driver && ledger ? {
        policy, driver, ledger, workspace: (id) => workspaceStore.requireWorkspace(id),
        restricted: (id, table) => !!tablePolicy(sources.policy(id), table),
    } : undefined)
    const recover = () => {
        database.recover()
        ledger?.recoverPending()
        refundLedger?.recoverPending()
    }
    const close = async () => {
        transformTickets.dispose()
        exports?.close()
        try { await Promise.all([driver?.close(), refunds?.close()]) } finally { await sources.close() }
    }
    const config = new AiSettingsStore(storage)
    const settings = new AiSettingsService(config, testAiConnection)
    const descriptions = new SourceDescriptions(sources, () => ({
        version: JSON.stringify(settings.get()),
        generate: descriptionGenerator(settings.select()),
    }))
    const assistant = new WorkspaceAssistant(sources, (selection) => new ConfiguredWorkspaceModel(settings.select(selection)), {
        catalog, transformTickets,
        assertTransformRevision(workspace) {
            if (workspace) workspaces.assertRevision(workspace.id, workspace.revision)
        },
        assertSavedEditor(editor, negotiated) {
            workspaces.assertRevision(editor.workspaceId, editor.revision)
            const prior = workspaceStore.requireWorkspace(editor.workspaceId)
            assertOrdinaryTransformWrite(prior.document, editor.document, negotiated)
        },
        assertVersions({ aiModel, editor }) {
            if (editor?.kind === "saved") workspaces.assertRevision(editor.workspaceId, editor.revision)
            settings.select(aiModel)
        },
    })
    return { catalog, database, notes, exports, refunds, close, recover, operations: new CreateOperations(storage), sessions, sources,
        fileImports, workspaces, transforms, transformTickets, settings, assistant, descriptions }
}

export type Application = ReturnType<typeof createApplication>
