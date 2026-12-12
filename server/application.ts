import { CreateOperations } from "./create-operation.js"
import { AiSettingsStore } from "./ai/config-store.js"
import { ConfiguredWorkspaceModel, testAiConnection } from "./ai/provider.js"
import { WorkspaceGenerator } from "./ai/service.js"
import { AiSettingsService } from "./ai/settings-service.js"
import { SessionService } from "./auth/session.js"
import { AuthStore } from "./auth/store.js"
import { createDatasourceModule } from "./datasources/module.js"
import type { Storage } from "./storage.js"
import { WorkspaceService } from "./workspaces/service.js"
import { WorkspaceStore } from "./workspaces/store.js"

/** Wire the Community use cases and their persistence adapters once per instance. */
export function createApplication(storage: Storage) {
    const sessions = new SessionService(new AuthStore(storage.db))
    const workspaceStore = new WorkspaceStore(storage.db)
    const { sources, fileImports } = createDatasourceModule(storage, workspaceStore)
    const workspaces = new WorkspaceService(workspaceStore, sources)
    const config = new AiSettingsStore(storage)
    const settings = new AiSettingsService(config, testAiConnection)
    const generator = new WorkspaceGenerator(sources, (selection) => new ConfiguredWorkspaceModel(settings.select(selection)))
    return { operations: new CreateOperations(storage), sessions, sources, fileImports, workspaces, settings, generator }
}

export type Application = ReturnType<typeof createApplication>
