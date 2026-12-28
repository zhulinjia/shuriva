import { testAccess } from "../fixtures/native-query.js"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test, { type TestContext } from "node:test"
import { insertFingerprints } from "../../server/actions/database-inserts.js"
import { DatabaseLedger } from "../../server/actions/database-ledger.js"
import { SourceAccess } from "../../server/datasources/adapters/source-access.js"
import { DatasourceCatalog } from "../../server/datasources/catalog.js"
import type { Datasource } from "../../server/datasources/contracts.js"
import { planMutation } from "../../server/datasources/sql/mutation.js"
import { bindWrite } from "../../server/datasources/sql/write-plan.js"
import { grantResultSchema, insertReviewSchema, type WriteGrant } from "../../shared/schemas/database.js"
import { connectionCheckSchema } from "../../shared/schemas/datasource-maintenance.js"
import { createFixture, WRITE_HEADERS } from "./fixture.js"

const records = {
    name: "records", kind: "table" as const,
    columns: [
        { name: "id", type: "integer", primaryKeyPosition: 1, nullable: false },
        { name: "name", type: "text" },
    ],
}
const grant: WriteGrant = { operations: ["insert"], columns: ["name"], maxRows: 1 }

async function setup(t: TestContext, engine: "mysql" | "postgresql") {
    const { app, storage, login } = await createFixture(t)
    const headers = { ...WRITE_HEADERS, cookie: await login() }
    const config = { host: "db.invalid", port: engine === "mysql" ? 3306 : 5432, user: "reader", database: "sample",
        ssl: true, ...(engine === "postgresql" && { schema: "public" }) }
    const connection = { name: "test", engine, config }
    let password = "fixture-expired"
    // Isolate network I/O. Exercise the HTTP grant, connection, and review services against the actual temporary ledger.
    t.mock.method(SourceAccess.prototype, "describe", async (source: Datasource) => {
        if (source.engine !== engine || source.config.password !== password) throw new Error("credential expired")
        return { tables: [records], warnings: [] }
    })
    const post = (action: string, payload: object) => app.inject({
        method: "POST", url: "/api/database/" + action, headers, payload,
    })
    const created = await app.inject({ method: "POST", url: "/api/datasources", headers,
        payload: { ...connection, config: { ...config, password } } })
    assert.equal(created.statusCode, 201)
    const id = created.json<{ id: string }>().id
    const url = "/api/datasources/" + id
    const schema = (await app.inject({ method: "GET", headers, url: url + "/schema" })).json()
    const granted = await app.inject({ method: "PUT", headers, url: url + "/metadata", payload: { ...schema.preferences, access: testAccess([records]) } })
    assert.equal(granted.statusCode, 200, granted.body)
    const change = (method: "POST" | "PUT", payload: object) => app.inject({ method, headers, url: url + "/connection", payload })
    const remove = () => app.inject({ method: "DELETE", url, headers })
    const table = { datasourceId: id, table: records.name }
    const current = async () => grantResultSchema.parse((await post("grant", table)).json())
    const authorize = async () => {
        const { snapshot, revision } = await current()
        const response = await post("authorize", { ...table, confirmed: true, snapshot, revision, grant })
        assert.equal(response.statusCode, 200, response.body)
    }
    await authorize()
    const ledger = new DatabaseLedger(storage)
    const input = { datasourceId: id, sql: "INSERT INTO records(name) VALUES ('pending')" }
    const source = new DatasourceCatalog(storage).requireSource(id)
    const mutation = planMutation(input.sql)
    const insertRows = insertFingerprints(storage, id, mutation, bindWrite(source, records, grant, mutation))
    const session = randomUUID()
    const issue = () => ledger.issue({
        input, operation: "insert", table: records.name, stamp: "fixture", digest: "fixture", insertRows, count: 1, highRisk: false,
    }, session, () => {})
    const { executionId, token } = issue()
    ledger.claim({ executionId, token, confirmed: true }, session)
    password = "fixture-replacement"
    const update = (settings = {}, name = connection.name) => ({
        revision: 1, connection: { ...connection, name, config: { ...config, password, ...settings } },
    })
    return { input, issue, session, ledger, executionId, post, change, current, update, authorize, remove }
}

for (const engine of ["mysql", "postgresql"] as const) {
    test(engine + " repairs only the original account's password while preserving the unresolved INSERT", async t => {
        const { input, issue, session, ledger, executionId, post, change, current, update, authorize, remove } = await setup(t, engine)
        assert.equal((await current()).status, "unavailable")
        assert.equal((await change("POST", update())).statusCode, 200)
        assert.equal((await change("PUT", update())).json().code, "database_operation_pending")
        ledger.transition(executionId, "executing", "unknown")
        assert.equal((await change("PUT", update({}, "renamed"))).json().code, "database_operation_pending")
        const alternatives = [{ host: "new.invalid" }, { port: 5000 }, { database: "other" }, { user: "other" }, { ssl: false },
            ...(engine === "postgresql" ? [{ schema: "new" }] : [])]
        for (const alternative of alternatives) {
            const candidate = update(alternative)
            const check = connectionCheckSchema.parse((await change("POST", candidate)).json())
            assert.ok(check.canSave && check.impact)
            const blocked = await change("PUT", { ...candidate, confirmTarget: true, impactRevision: check.impact.revision })
            assert.equal(blocked.json().code, "database_operation_pending")
        }
        const repaired = await change("PUT", update())
        assert.equal(repaired.statusCode, 200, repaired.body)
        assert.doesNotMatch(repaired.body, /fixture-/)
        assert.equal(connectionCheckSchema.parse(repaired.json()).revision, 2)
        assert.equal(ledger.status(executionId, session).state, "unknown")
        assert.equal((await remove()).json().code, "database_operation_pending")
        assert.equal((await current()).status, "stale")
        assert.equal((await post("insert-review", input)).json().code, "database_grant_stale")
        await authorize()
        assert.throws(issue, { reason: "insert_unresolved" })
        const review = insertReviewSchema.parse((await post("insert-review", input)).json())
        assert.equal(review.executionId, executionId)
        assert.equal((await post("reconcile", {
            input, executionId, reviewToken: review.reviewToken, expiresAt: review.expiresAt,
            confirmed: true, outcome: "absent", tableConfirmation: records.name,
        })).statusCode, 200)
        assert.equal(ledger.status(executionId, session).state, "reviewed_absent")
        assert.equal((await remove()).statusCode, 200)
    })
}
