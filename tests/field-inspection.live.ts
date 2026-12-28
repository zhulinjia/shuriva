import assert from "node:assert/strict"
import { join } from "node:path"
import test from "node:test"
import type { Client } from "pg"
import type { Datasource } from "../server/datasources/contracts.js"
import { inspectField } from "../server/datasources/inspect-field.js"
import { createDatasourceModule } from "../server/datasources/module.js"
import { createStorage } from "../server/storage.js"
import { WorkspaceStore } from "../server/workspaces/store.js"
import { fieldPolicy, tablePolicy } from "../shared/schemas/source-access.js"

type TemporaryPostgres = {
    temporaryDirectory(resources: AsyncDisposableStack): string
    startPostgres(resources: AsyncDisposableStack, root: string, bin: string):
        Promise<{ admin: Client; config: Extract<Datasource, { engine: "postgresql" }>["config"] }>
}

test("PostgreSQL inspection honors value grants, revision changes and the distinct limit", async t => {
    const bin = process.env.SHURIVA_PG_BIN
    assert.ok(bin, "Set SHURIVA_PG_BIN to the PostgreSQL binary directory for a disposable server")
    const helpers = new URL("../scripts/temporary-databases.mjs", import.meta.url)
    const { temporaryDirectory, startPostgres }: TemporaryPostgres = await import(helpers.href)
    const resources = new AsyncDisposableStack()
    t.after(() => resources.disposeAsync())
    const root = temporaryDirectory(resources)
    const { admin, config } = await startPostgres(resources, root, bin)
    await admin.query("CREATE TABLE orders (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, status text)")
    await admin.query("GRANT SELECT ON public.orders TO reader")
    await admin.query("INSERT INTO public.orders (status) VALUES (NULL)")

    const storage = createStorage(join(root, "instance"))
    resources.defer(() => storage.close())
    const { sources } = createDatasourceModule(storage, new WorkspaceStore(storage))
    resources.defer(() => sources.close())
    const engine = "postgresql"
    const { id } = await sources.create({ name: "Temporary orders", engine, config })
    const inspect = (metadataRevision: number, field = "status") =>
        inspectField(sources, { id, engine, metadataRevision, table: "orders", field }, t.signal)
    async function grant(allowed: boolean) {
        const { preferences } = await sources.describe(id)
        const column = fieldPolicy(tablePolicy(preferences.access, "orders"), "status")
        assert.ok(column)
        column.permissionOrigin = "user"
        column.allowAiValues = allowed
        return (await sources.updateMetadata(id, preferences)).revision
    }

    assert.deepEqual(await inspect((await sources.describe(id)).preferences.revision), { status: "access_denied" })
    const revision = await grant(true)
    assert.deepEqual(await inspect(revision, "id"), { status: "access_denied" })
    assert.deepEqual(await inspect(revision), { status: "empty" })
    await admin.query("INSERT INTO public.orders (status) VALUES ('pending'), ('fulfilled'), ('pending')")
    const statuses = await inspect(revision)
    assert.equal(statuses.status, "success")
    assert.deepEqual(statuses.values.sort(), ["fulfilled", "pending"])

    await admin.query("INSERT INTO public.orders (status) SELECT 'code-' || i FROM generate_series(1, 18) i")
    const atLimit = await inspect(revision)
    assert.equal(atLimit.status, "success")
    assert.equal(atLimit.values.length, 20)
    await admin.query("INSERT INTO public.orders (status) VALUES ('one-more')")
    assert.deepEqual(await inspect(revision), { status: "too_many_values" })
    const revoked = await grant(false)
    assert.deepEqual(await inspect(revision), { status: "scope_changed" })
    assert.deepEqual(await inspect(revoked), { status: "access_denied" })
})
