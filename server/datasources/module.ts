import type { Storage } from "../storage.js"
import { SourceAccess } from "./adapters/source-access.js"
import { DatasourceCatalog } from "./catalog.js"
import { FileImportService } from "./files/import-service.js"
import { FileSnapshots } from "./files/snapshot.js"
import type { WorkspaceReferences } from "./contracts.js"
import { MetadataStore } from "./metadata-store.js"
import { DatasourceService } from "./service.js"

export function createDatasourceModule(storage: Storage, references: WorkspaceReferences) {
    const catalog = new DatasourceCatalog(storage)
    const metadata = new MetadataStore(storage)
    const snapshots = new FileSnapshots(storage, catalog)
    const sources = new DatasourceService(catalog, metadata, snapshots, new SourceAccess(storage), references)
    const fileImports = new FileImportService(catalog, metadata, snapshots, references)
    return { sources, fileImports, requireSource: catalog.requireSource.bind(catalog) }
}
