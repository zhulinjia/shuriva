import type { DatasourceService } from "../../datasources/service.js"

export async function listDatasources(sources: DatasourceService) {
    return sources.list()
}
