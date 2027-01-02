import type { Storage } from "../storage.js"
import { SourceAccess } from "./adapters/source-access.js"
import { DatasourceCatalog } from "./catalog.js"
import { SourceDictionaries } from "./source-dictionaries.js"
import { ConnectionMaintenance, type ConnectionPolicy } from "./connection-maintenance.js"
import { FileImportService } from "./files/import-service.js"
import { FileSnapshots } from "./files/snapshot.js"
import type { WorkspaceReferences } from "./contracts.js"
import { MetadataStore } from "./metadata-store.js"
import { DatasourceService } from "./service.js"
import { ApiService } from "./api/service.js"
import { ApiStore } from "./api/store.js"
import { ApiTransport } from "./api/transport.js"
import { createApiWriter } from "./api/writes.js"

export type { ApiWriter } from "./api/writes.js"

export function createDatasourceModule(storage: Storage, references: WorkspaceReferences) {
    const catalog = new DatasourceCatalog(storage)
    const metadata = new MetadataStore(storage)
    const snapshots = new FileSnapshots(storage, catalog)
    const store = new ApiStore(storage, metadata)
    const transport = new ApiTransport()
    const api = new ApiService(store, transport)
    const apiWriter = createApiWriter(store, transport, storage, id => api.pages.prune(() => true, id))
    const access = new SourceAccess(storage)
    const sources = new DatasourceService(catalog, metadata, snapshots, access, references, api, new SourceDictionaries(storage))
    const fileImports = new FileImportService(catalog, metadata, snapshots)
    const maintain = (policy: ConnectionPolicy) => new ConnectionMaintenance(catalog, metadata, access, policy, storage.fingerprint.bind(storage))
    return { sources, apiWriter, fileImports, requireSource: catalog.requireSource.bind(catalog), maintain }
}
