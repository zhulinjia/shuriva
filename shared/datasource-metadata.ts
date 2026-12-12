import type { DatasourcePreferences } from "./schemas/datasource-metadata.js"

export function emptyDatasourcePreferences(): DatasourcePreferences {
    return { revision: 0, tables: [], relations: [], aiScope: { mode: "all", tables: [] } }
}
