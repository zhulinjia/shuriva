import assert from "node:assert/strict"

// Only for disposable schemas created by the browser runner. Capture exactly
// the current objects so subsequent schema changes still need explicit access.
export function fixtureAccess(tables) {
    return { version: 3, tables: tables.map(({ name, columns }) => ({
        name, columns: columns.map(column => ({ name: column.name, allowAiValues: false, permissionOrigin: "auto" })),
    })) }
}

export async function grantFixture(page, origin, id) {
    const resource = origin + "/api/datasources/" + id
    const schema = await page.request.get(resource + "/schema")
    assert.equal(schema.status(), 200, await schema.text())
    const { tables, preferences, fileRevision } = await schema.json()
    const response = await page.request.put(resource + "/metadata", {
        headers: { origin, "x-shuriva-request": "1" },
        data: { ...preferences, expectedFileRevision: fileRevision, access: fixtureAccess(tables) },
    })
    assert.equal(response.status(), 200, await response.text())
    return response.json()
}
