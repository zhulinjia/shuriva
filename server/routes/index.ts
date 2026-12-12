import type { FastifyInstance } from "fastify"
import { MAX_IMPORT_REQUEST_BYTES } from "../../shared/file-import-limits.js"
import type { Application } from "../application.js"
import { registerApiAccess } from "../http/request-access.js"
import { generateWorkspace } from "./ai/generate.js"
import { login } from "./auth/login.js"
import { logout } from "./auth/logout.js"
import { getSession } from "./auth/session.js"
import { createFileSource } from "./datasources/create-file-source.js"
import { createDatasource } from "./datasources/create.js"
import { deleteDatasource } from "./datasources/delete.js"
import { listDatasources } from "./datasources/list.js"
import { previewFileImport } from "./datasources/preview-file-import.js"
import { previewFileRelation } from "./datasources/preview-file-relation.js"
import { getDatasourceSchema } from "./datasources/schema.js"
import { updateFileSource } from "./datasources/update-file-source.js"
import { rebindSqlite } from "./datasources/rebind-sqlite.js"
import { updateDatasourceMetadata } from "./datasources/update-metadata.js"
import { activateAiProvider } from "./settings/activate-ai-provider.js"
import { getAiSettings } from "./settings/get-ai-settings.js"
import { listAiProviders } from "./settings/list-ai-providers.js"
import { testAiConnection } from "./settings/test-ai-connection.js"
import { updateAiProviders } from "./settings/update-ai-providers.js"
import { updateAiSettings } from "./settings/update-ai-settings.js"
import { createWorkspace } from "./workspaces/create.js"
import { deleteWorkspace } from "./workspaces/delete.js"
import { getWorkspace } from "./workspaces/get.js"
import { runLegacyQuery } from "./workspaces/legacy-query.js"
import { listWorkspaces } from "./workspaces/list.js"
import { previewWorkspace } from "./workspaces/preview.js"
import { runWorkspaceQuery } from "./workspaces/query.js"
import { updateWorkspace } from "./workspaces/update.js"

export const API_PREFIX = "/api"
const loginPath = "/auth/login"
const uploadOptions = { bodyLimit: MAX_IMPORT_REQUEST_BYTES }

export function registerApiRoutes(
    app: FastifyInstance,
    { operations, sessions, sources, fileImports, workspaces, settings, generator }: Application,
    access: { allowedOrigin?: string; secureCookie: boolean },
): void {
    registerApiAccess(app, sessions, { prefix: API_PREFIX, loginPath: API_PREFIX + loginPath, allowedOrigin: access.allowedOrigin })
    app.register(
        async (api) => {
            api.post(loginPath, (request, reply) => login(request, reply, sessions, access.secureCookie))
            api.post("/auth/logout", (request, reply) => logout(request, reply, sessions))
            api.get("/auth/session", () => getSession(sessions))

            api.get("/datasources", () => listDatasources(sources))
            api.post("/datasources", (request, reply) => createDatasource(request, reply, sources, operations))
            api.get("/datasources/:id/schema", (request, reply) => getDatasourceSchema(request, reply, sources))
            api.put("/datasources/:id/sqlite-path", (request) => rebindSqlite(request, sources))
            api.put("/datasources/:id/metadata", (request) => updateDatasourceMetadata(request, sources))
            api.delete("/datasources/:id", (request) => deleteDatasource(request, sources))
            api.post("/file-import/preview", uploadOptions, (request) => previewFileImport(request, fileImports))
            api.post("/file-import", uploadOptions, (request, reply) => createFileSource(request, reply, fileImports, operations))
            api.post("/datasources/:id/file-import", uploadOptions, (request) => updateFileSource(request, fileImports))
            api.post("/datasources/:id/file-relations/preview", (request) => previewFileRelation(request, sources))

            api.get("/workspaces", (request) => listWorkspaces(request, workspaces))
            api.get("/workspaces/:id", (request) => getWorkspace(request, workspaces))
            api.post("/workspaces", (request, reply) => createWorkspace(request, reply, workspaces, operations))
            api.post("/workspaces/preview", (request, reply) => previewWorkspace(request, reply, workspaces))
            api.put("/workspaces/:id", (request) => updateWorkspace(request, workspaces))
            api.delete("/workspaces/:id", (request) => deleteWorkspace(request, workspaces))
            api.get("/workspaces/:id/queries/:queryId", (request, reply) => runLegacyQuery(request, reply, workspaces))
            api.post("/workspaces/:id/query", (request, reply) => runWorkspaceQuery(request, reply, workspaces))

            api.get("/settings/ai", () => getAiSettings(settings))
            api.get("/settings/ai/providers", () => listAiProviders(settings))
            api.put("/settings/ai/providers", (request) => updateAiProviders(request, settings))
            api.post("/settings/ai/active", (request) => activateAiProvider(request, settings))
            api.put("/settings/ai", (request) => updateAiSettings(request, settings))
            api.post("/settings/ai/test", (request, reply) => testAiConnection(request, reply, settings))

            api.post("/ai/generate", (request, reply) => generateWorkspace(request, reply, generator))
        },
        { prefix: API_PREFIX },
    )
}
