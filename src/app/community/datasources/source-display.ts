import type { EngineMarkEngine } from "@/components/datasources/engine-mark"
import type { PublicDatasource } from "@shared/schemas/datasource"

export const engineName: Record<PublicDatasource["engine"], EngineMarkEngine> = {
  sqlite: "SQLite", postgresql: "PostgreSQL", mysql: "MySQL", file: "文件",
  rest: "REST API", graphql: "GraphQL",
}
