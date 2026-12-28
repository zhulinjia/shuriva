import { queryOperation, type WorkspaceQuery } from "../../shared/schemas/workspace-query.js"
import type { FieldAccess, SourceAccess } from "../../shared/schemas/source-access.js"

export function nativeQuery(datasourceId: string, sql: string, table: string, fields: string[], extra: Partial<WorkspaceQuery> = {}): WorkspaceQuery {
    return { id: "q", operation: queryOperation, datasourceId, sql, table, fields, filters: [], limit: 50, offset: 0, ...extra }
}

export function readableField(name: string): FieldAccess {
    return { name, allowAiValues: false, permissionOrigin: "auto" }
}

export function testAccess(tables: readonly { name: string; columns: readonly { name: string }[] }[]): SourceAccess {
    return { version: 3, tables: tables.map(({ name, columns }) => ({ name, columns: columns.map(c => readableField(c.name)) })) }
}
