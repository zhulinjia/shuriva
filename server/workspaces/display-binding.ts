import { createHash } from "node:crypto"
import type { WorkspaceQuery } from "../../shared/schemas/workspace.js"
import type { resolveQueryTable } from "../datasources/query.js"

type Projection = ReturnType<typeof resolveQueryTable>

// Presentation follows the actual projection. A user relation can retain its public
// id after its destination or key mapping changes, and an aggregate can reuse an alias.
export function columnOrigin(query: WorkspaceQuery, field: string, projection: Projection) {
    const origin = projection.dataset?.origins.get(field)
    // Keep the reserved slot stable for saved display and script binding fingerprints.
    return [field, origin?.table, origin?.field, createHash("sha256")
        .update(JSON.stringify([query.sql, query.api, query.timeAxis, null])).digest("hex")]
}
