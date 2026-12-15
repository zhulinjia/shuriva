import { getLookupMatchField } from "@shared/file-lookup"
import type { WorkspaceQuery } from "@shared/schemas/workspace"
import type { WorkspaceQueryRow } from "@shared/schemas/workspace-results"

export function indexLookupFields(fields: readonly string[], lookup: WorkspaceQuery["lookup"]) {
    if (!lookup) return
    return {
        matchField: getLookupMatchField(fields),
        aliases: new Set(lookup.fields.map((item) => item.as)),
    }
}

export function isUnmatched(row: WorkspaceQueryRow, field: string, lookup: ReturnType<typeof indexLookupFields>) {
    return lookup && row[lookup.matchField] === 0 && lookup.aliases.has(field)
}
