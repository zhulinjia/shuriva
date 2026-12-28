import { queryOperation, querySchema } from "../dist-server/shared/schemas/workspace-query.js"

// Restrict grants to the disposable fixture's explicit tables, even when the test account can see more.
export async function grantFixture(sources, id, names) {
    const { preferences, tables } = await sources.describe(id)
    const granted = tables.filter(t => names.includes(t.name)).map(({ name, columns }) => ({
        name, columns: columns.map(c => ({ name: c.name, allowAiValues: false, permissionOrigin: "auto" })),
    }))
    if (granted.length !== names.length) throw new Error("Not all fixture tables were discovered")
    await sources.updateMetadata(id, { ...preferences, access: { version: 3, tables: granted } })
}

export function readFixture(input) {
    return querySchema.parse({ operation: queryOperation, ...input })
}
