import { logRequests } from "../http/workspace-log.js"
import type { FastifyInstance } from "fastify"
import { MAX_IMPORT_REQUEST_BYTES } from "../../shared/file-import-limits.js"
import { METADATA_REQUEST_BODY_BYTES } from "../../shared/schemas/datasource-metadata.js"
import { workspaceCreateBodyLimit } from "../http/create-request.js"
import type { Application } from "../application.js"
import { registerApiAccess } from "../http/request-access.js"
import { health } from "./health.js"
import { prepareRefund } from "./actions/refund-prepare.js"
import { executeRefund } from "./actions/refund-execute.js"
import { statusRefund } from "./actions/refund-status.js"
import { prepareExport } from "./actions/export-prepare.js"
import { executeExport } from "./actions/export-execute.js"
import { downloadPage } from "./actions/download.js"
import { prepareNote } from "./actions/prepare.js"
import { executeNote } from "./actions/execute.js"
import { cancelNote } from "./actions/cancel.js"
import { statusNote } from "./actions/status.js"
import { readEvidencePage } from "./ai/evidence-page.js"
import { submitTurn } from "./ai/turn.js"
import { listLogs } from "./log-center/list.js"
import { recordRuntime } from "./log-center/runtime.js"
import { readTrace } from "./ai/read-trace.js"
import { readTurnDiagnostics } from "./ai/diagnostics.js"
import { cancelTransform, repairTransform } from "./ai/transform-repair.js"
import { login } from "./auth/login.js"
import { logout } from "./auth/logout.js"
import { revokeOtherSessions } from "./auth/revoke-others.js"
import { readActivity } from "./instance-activity.js"
import { recordActivity } from "../http/instance-activity.js"
import { getSession } from "./auth/session.js"
import { createFileSource } from "./datasources/create-file-source.js"
import { createDatasource } from "./datasources/create.js"
import { checkConnection, connectionDetails } from "./datasources/connection.js"
import { sourceRepairRequest } from "./datasources/repair.js"
import { createApiSource } from "./datasources/create-api.js"
import { getApiSource } from "./datasources/get-api.js"
import { updateApiSource } from "./datasources/update-api.js"
import { importApi } from "./datasources/import-api.js"
import { discoverGraphql } from "./datasources/discover-graphql.js"
import { testApi } from "./datasources/test-api.js"
import { fillDescriptions } from "./datasources/fill-descriptions.js"
import { sourceDictionary } from "./datasources/dictionary.js"
import { deleteDatasource } from "./datasources/delete.js"
import { listDatasources } from "./datasources/list.js"
import { previewFileImport } from "./datasources/preview-file-import.js"
import { previewFileRelation } from "./datasources/preview-file-relation.js"
import { getDatasourceSchema } from "./datasources/schema.js"
import { profileField } from "./datasources/profile.js"
import { validateRelation } from "./datasources/validate-relation.js"
import { acceptCatalog } from "./datasources/catalog.js"
import { updateFileSource } from "./datasources/update-file-source.js"
import { updateDatasourceMetadata } from "./datasources/update-metadata.js"
import { activateAiProvider } from "./settings/activate-ai-provider.js"
import { listAiProviders } from "./settings/list-ai-providers.js"
import { testAiConnection } from "./settings/test-ai-connection.js"
import { updateAiProviders } from "./settings/update-ai-providers.js"
import { workspaceMemory } from "./workspaces/memory.js"
import { createWorkspace } from "./workspaces/create.js"
import { duplicateWorkspace } from "./workspaces/duplicate.js"
import { manageWorkspace } from "./workspaces/manage.js"
import { deleteWorkspace } from "./workspaces/delete.js"
import { checkDisplayFormula } from "./workspaces/display-formula.js"
import { getWorkspace } from "./workspaces/get.js"
import { listWorkspaces } from "./workspaces/list.js"
import { getQueryDetails } from "./workspaces/query-details.js"
import { readApiComponent } from "./workspaces/api-read.js"
import { prepareApiAction } from "./workspaces/api-prepare.js"
import { readApiRecords } from "./workspaces/api-records.js"
import { confirmApiAction } from "./workspaces/api-confirm.js"
import { cancelApiAction } from "./workspaces/api-cancel.js"
import { resolveApiAction } from "./workspaces/api-resolve.js"
import { historyApiAction } from "./workspaces/api-history.js"
import { previewWorkspace } from "./workspaces/preview.js"
import { runWorkspaceQuery } from "./workspaces/query.js"
import { tableExport } from "./workspaces/table-export.js"
import { updateWorkspace } from "./workspaces/update.js"
import { previewVersion } from "./workspaces/version-preview.js"
import { queryVersion } from "./workspaces/version-query.js"
import { getWorkspaceVersions } from "./workspaces/versions.js"
import { transformTrial } from "./workspaces/transform-trial.js"
import { transformRun } from "./workspaces/transform-run.js"
import { transformRenew } from "./workspaces/transform-renew.js"
import { transformPause } from "./workspaces/transform-pause.js"
import { transformSource } from "./workspaces/transform-source.js"

import { grantDatabase } from "./actions/database-grant.js"
import { authorizeDatabase } from "./actions/database-authorize.js"
import { inspectDatabase } from "./actions/database-inspect.js"
import { reviewInsert } from "./actions/database-insert-review.js"
import { reconcileInsert } from "./actions/database-reconcile.js"
import { prepareDatabase } from "./actions/database-prepare.js"
import { executeDatabase } from "./actions/database-execute.js"
import { cancelDatabase } from "./actions/database-cancel.js"
import { statusDatabase } from "./actions/database-status.js"
import { historyDatabase } from "./actions/database-history.js"

export const API_PREFIX = "/api"

export function registerHealthRoutes(app: FastifyInstance, isReady: Application["isReady"]) {
    app.get("/health/live", (_request, reply) => health(reply))
    app.get("/health/ready", (_request, reply) => health(reply, isReady))
}
const loginPath = "/auth/login"
const createWorkspaceOptions = { bodyLimit: workspaceCreateBodyLimit }
const uploadOptions = { bodyLimit: MAX_IMPORT_REQUEST_BYTES }

function registerDatabaseRoutes(api: FastifyInstance, { database, sessions, logs }: Application) {
    const log = logRequests(logs)
    api.post("/database/grant", (request) => grantDatabase(request, { database, sessions }))
    api.post("/database/authorize", log("authorize", (request) => authorizeDatabase(request, { database, sessions })))
    api.post("/database/inspect", (request) => inspectDatabase(request, { database, sessions }))
    api.post("/database/prepare", log("db_prepare", (request) => prepareDatabase(request, { database, sessions })))
    api.post("/database/insert-review", log("db_review", (request) => reviewInsert(request, { database, sessions })))
    api.post("/database/reconcile", log("db_reconcile", (request) => reconcileInsert(request, { database, sessions })))
    api.post("/database/execute", log("db_execute", (request) => executeDatabase(request, { database, sessions })))
    api.post("/database/cancel", log("db_cancel", (request) => cancelDatabase(request, { database, sessions })))
    api.post("/database/status", (request) => statusDatabase(request, { database, sessions }))
    api.get("/workspaces/:id/database-history", (request) => historyDatabase(request, { database, sessions }))
}

function registerDatasourceRoutes(api: FastifyInstance, { sources, operations, sessions, descriptions, fileImports, connections, repairs }: Application) {
    api.get("/datasources", () => listDatasources(sources))
    api.post("/datasources/api", (request) => createApiSource(request, sources, sessions, operations))
    api.post("/datasources/api/import", (request) => importApi(request, sources, sessions))
    api.post("/datasources/api/graphql", (request, reply) => discoverGraphql(request, sources, sessions, reply))
    api.post("/datasources/api/test", (request, reply) => testApi(request, sources, sessions, reply))
    api.get("/datasources/:id/api", (request) => getApiSource(request, sources, sessions))
    api.put("/datasources/:id/api", (request) => updateApiSource(request, sources, sessions))
    api.post("/datasources", (request, reply) => createDatasource(request, reply, sources, operations, sessions))
    api.get("/datasources/:id/connection", request => connectionDetails(request, connections, sessions))
    api.post("/datasources/:id/connection", (request, reply) => checkConnection(request, reply, connections, sessions, "test"))
    api.put("/datasources/:id/connection", (request, reply) => checkConnection(request, reply, connections, sessions, "save"))
    api.get("/datasources/:id/schema", (request, reply) => getDatasourceSchema(request, reply, sources, sessions))
    api.get("/datasources/:id/impact", (request, reply) => sourceRepairRequest(request, reply, { repairs, sessions }, "impact"))
    api.post("/datasources/:id/repair", (request, reply) => sourceRepairRequest(request, reply, { repairs, sessions }, "repair"))
    api.post("/datasources/:id/profile", (request, reply) => profileField(request, reply, sources, sessions))
    api.post("/datasources/:id/validate-relation", (request, reply) => validateRelation(request, reply, sources, sessions))
    api.post("/datasources/:id/catalog", (request) => acceptCatalog(request, sources, sessions))
    api.put("/datasources/:id/metadata", { bodyLimit: METADATA_REQUEST_BODY_BYTES },
        request => updateDatasourceMetadata(request, sources, sessions))
    api.post("/datasources/:id/descriptions", { bodyLimit: 2048 }, (request, reply) => fillDescriptions(request, reply, descriptions, sessions))
    api.post("/datasources/:id/dictionary", { bodyLimit: 8192 }, (request, reply) => sourceDictionary(request, reply, sources, sessions))
    api.delete("/datasources/:id", (request) => deleteDatasource(request, sources, sessions))
    api.post("/file-import/preview", uploadOptions, (request) => previewFileImport(request, fileImports, sessions))
    api.post("/file-import", uploadOptions, (request, reply) => createFileSource(request, reply, fileImports, operations, sessions))
    api.post("/datasources/:id/file-import", uploadOptions, (request) => updateFileSource(request, fileImports, sessions))
    api.post("/datasources/:id/file-relations/preview", (request) => previewFileRelation(request, sources, sessions))
}

function registerWorkspaceRoutes(api: FastifyInstance, { workspaces, memory, sessions, transforms, operations, apiTransfers, apiActions, tableExports, logs }: Application) {
    const log = logRequests(logs)
    api.post("/workspaces/display-formula", { bodyLimit: 16 * 1024 },
        (request) => checkDisplayFormula(request, workspaces, sessions))
    api.post("/workspaces/transforms/trial", { bodyLimit: 128 * 1024 },
        (request) => transformTrial(request, transforms, sessions))
    api.post("/workspaces/transforms/run", { bodyLimit: 8 * 1024 },
        (request) => transformRun(request, transforms, sessions))
    api.post("/workspaces/transforms/renew", { bodyLimit: 8 * 1024 },
        (request) => transformRenew(request, transforms, sessions))
    api.post("/workspaces/transforms/pause", { bodyLimit: 8 * 1024 },
        (request) => transformPause(request, transforms, sessions))
    api.post("/workspaces/transforms/source", { bodyLimit: 8 * 1024 },
        (request) => transformSource(request, transforms, sessions))
    api.get("/workspaces", (request) => listWorkspaces(request, workspaces))
    api.get("/workspaces/trash", (request) => listWorkspaces(request, workspaces, true))
    api.post("/workspaces/:id/manage", log("manage", (request) => manageWorkspace(request, workspaces, sessions)))
    api.post("/workspaces/:id/duplicate", createWorkspaceOptions,
        log("duplicate", (request, reply) => duplicateWorkspace(request, reply, workspaces, operations, sessions)))
    api.get("/workspaces/:id/assistant-memory", request => workspaceMemory(request, memory, sessions))
    api.post("/workspaces/:id/assistant-memory", { bodyLimit: 8192 }, request => workspaceMemory(request, memory, sessions))
    api.get("/workspaces/:id", (request) => getWorkspace(request, workspaces))
    api.get("/workspaces/:id/versions", (request) => getWorkspaceVersions(request, workspaces))
    api.post("/workspaces/:id/versions/preview", (request) => previewVersion(request, workspaces))
    api.post("/workspaces/:id/versions/query", log("version", (request, reply) => queryVersion(request, reply, workspaces, sessions, transforms)))
    api.post("/workspaces", createWorkspaceOptions, log("create", (request, reply) => createWorkspace(request, reply, workspaces, operations, sessions, memory)))
    api.post("/workspaces/query-details", (request, reply) => getQueryDetails(request, reply, workspaces, sessions))
    api.post("/workspaces/api/read", log("api_read", (request, reply) => readApiComponent(request, reply, workspaces, sessions)))
    api.post("/workspaces/api/actions/records", log("api_records", (request, reply) => readApiRecords(request, reply, apiTransfers, sessions)))
    api.post("/workspaces/api/actions/prepare", log("api_prepare", (request, reply) => prepareApiAction(request, reply, apiActions, apiTransfers, sessions)))
    api.post("/workspaces/api/actions/confirm", log("api_confirm", (request, reply) => confirmApiAction(request, reply, apiActions, apiTransfers, sessions)))
    api.post("/workspaces/api/actions/cancel", log("api_cancel", request => cancelApiAction(request, apiActions, sessions)))
    api.post("/workspaces/api/actions/resolve", log("api_resolve", request => resolveApiAction(request, apiActions, sessions)))
    api.get("/workspaces/:id/api-actions", request => historyApiAction(request, apiActions, sessions))
    api.post("/workspaces/preview", log("preview", (request, reply) => previewWorkspace(request, reply, workspaces, sessions, transforms)))
    api.put("/workspaces/:id", log("save", (request) => updateWorkspace(request, workspaces, sessions, memory)))
    api.delete("/workspaces/:id", log("remove", (request) => deleteWorkspace(request, workspaces, sessions)))
    api.post("/workspaces/:id/query", log("rows", (request, reply) => runWorkspaceQuery(request, reply, workspaces, sessions, transforms)))
    api.post("/workspaces/:id/export-options", (request, reply) => tableExport(request, reply, tableExports, sessions, "options"))
    // Selected-row downloads carry up to one 2 MiB page of values alongside the normal 1 MiB request.
    api.post("/workspaces/:id/export", { bodyLimit: 3 * 1024 * 1024 },
        log("export", (request, reply) => tableExport(request, reply, tableExports, sessions, "download")))
}

function registerActionRoutes(api: FastifyInstance, { notes, sessions, exports, refunds, logs }: Application) {
    const log = logRequests(logs)
    api.post("/workspaces/:id/actions/:actionId/prepare", log("note_prepare", (request) => prepareNote(request, notes, sessions)))
    api.post("/workspaces/:id/actions/:actionId/execute", log("note_execute", (request) => executeNote(request, notes, sessions)))
    api.post("/workspaces/:id/actions/:actionId/cancel", log("note_cancel", (request) => cancelNote(request, notes, sessions)))
    api.get("/action-executions/:executionId", (request) => statusNote(request, notes, sessions))

    api.post("/workspaces/:id/actions/:actionId/export/prepare", log("export_prepare", (request) => prepareExport(request, exports, sessions)))
    api.post("/workspaces/:id/actions/:actionId/export/execute", log("export_execute", (request) => executeExport(request, exports, sessions)))
    api.post("/action-downloads", (request, reply) => downloadPage(request, reply, exports, sessions))

    api.post("/workspaces/:id/actions/:actionId/refund/prepare", log("refund_prepare", (request) => prepareRefund(request, refunds, sessions)))
    api.post("/workspaces/:id/actions/:actionId/refund/execute", log("refund_execute", (request) => executeRefund(request, refunds, sessions)))
    api.get("/refund-executions/:executionId", (request) => statusRefund(request, refunds, sessions))
}

function registerAssistantRoutes(api: FastifyInstance, { settings, sessions, assistant, transformTickets, diagnostics, logs }: Application) {
    api.get("/settings/ai/providers", () => listAiProviders(settings))
    api.put("/settings/ai/providers", (request) => updateAiProviders(request, settings))
    api.post("/settings/ai/active", (request) => activateAiProvider(request, settings))
    api.post("/settings/ai/test", (request, reply) => testAiConnection(request, reply, settings))

    api.post("/assistant/evidence-page", (request, reply) => readEvidencePage(request, reply, { assistant, sessions }))
    api.post("/assistant/turns", (request, reply) => submitTurn(request, reply, { assistant, sessions, diagnostics }))
    api.get("/assistant/traces/:id", request => readTrace(request, logs))
    api.get("/assistant/turns/:id/diagnostics", request => readTurnDiagnostics(request, diagnostics))
    api.post("/assistant/transform-repair", { bodyLimit: 1024 },
        (request, reply) => repairTransform(request, reply, { transformTickets, sessions }))
    api.post("/assistant/transform-cancel", { bodyLimit: 1024 },
        (request) => cancelTransform(request, { transformTickets, sessions }))
}

export function registerApiRoutes(
    app: FastifyInstance,
    services: Application,
    access: { allowedOrigin?: string; secureCookie: boolean; production: boolean },
): void {
    const { sessions, transforms } = services
    registerApiAccess(app, sessions, { prefix: API_PREFIX, loginPath: API_PREFIX + loginPath, ...access })
    app.register(
        async (api) => {
            recordActivity(api, services)
            api.get("/workspaces/:id/logs", request => listLogs(request, services))
            api.post("/workspaces/:id/logs/runtime", { bodyLimit: 2048 }, request => recordRuntime(request, services))
            api.get("/instance/activity", request => readActivity(request, services, access.production))
            api.post("/auth/revoke-others", request => revokeOtherSessions(request, sessions))
            api.post(loginPath, (request, reply) => login(request, reply, sessions, access.secureCookie, transforms.available))
            api.post("/auth/logout", (request, reply) => logout(request, reply, services))
            api.get("/auth/session", () => getSession(sessions, transforms.available))

            registerDatabaseRoutes(api, services)
            registerDatasourceRoutes(api, services)
            registerWorkspaceRoutes(api, services)
            registerActionRoutes(api, services)
            registerAssistantRoutes(api, services)
        },
        { prefix: API_PREFIX },
    )
}
