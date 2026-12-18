import test from "node:test"
import assert from "node:assert/strict"
import { buildSchema, graphql } from "graphql"
import { apiFixture } from "../fixtures/api-origin.js"
import { apiGraphqlResultSchema } from "../../shared/schemas/api-source.js"

const sdl = `
type Person { id: ID!, name: String!, note: String }
type Query { people(first: Int): [Person!]! }
type Mutation { create(name: String!): Person }
type Subscription { activity: String }
`

test("SDL and explicit discovery produce usable queries, partial errors stay local, writes stay inert", async t => {
    const schema = buildSchema(sdl)
    let mutations = 0
    const { source, save, app, headers, calls } = await apiFixture(t, (_url, raw) => {
        const request = JSON.parse(raw)
        return graphql({ schema, source: request.query, variableValues: request.variables, rootValue: {
            people: () => [{ id: "010", name: "row-not-for-ai", note() { throw Error("private-diagnostic") } }],
            create: () => { mutations++; return null },
        } })
    })
    source.engine = "graphql"
    source.operations = []
    source.schema = sdl
    const url = "/api/datasources/api/graphql"
    const discover = (mode: string, confirmed?: boolean) => app.inject({ headers, url, method: "POST",
        payload: { source, mode, revision: 0, confirmed } })
    const local = await discover("sdl")
    assert.equal(local.statusCode, 200, local.body)
    assert.equal((await discover("introspection")).statusCode, 400)
    assert.deepEqual(calls, [])
    const remote = await discover("introspection", true)
    assert.equal(remote.statusCode, 200, remote.body)
    const result = apiGraphqlResultSchema.parse(remote.json())
    assert.deepEqual(result.operations.map(o => o.kind).sort(), ["read", "write"])
    assert.ok(result.operations.every(op => !op.enabled && !op.automatic))
    const read = result.operations.find(op => op.kind === "read")!
    const write = result.operations.find(op => op.kind === "write")!
    source.schema = result.schema
    source.operations = result.operations
    read.enabled = true
    const { id } = await save()
    const check = (operationId: string) => app.inject({ method: "POST", url: "/api/datasources/api/test", headers,
        payload: { source, revision: 1, id, values: {}, operationId, confirmed: true } })
    assert.equal((await check(write.id)).statusCode, 400)
    assert.equal(calls.length, 1)
    const preview = await check(read.id)
    assert.equal(preview.statusCode, 200, preview.body)
    assert.equal(preview.json().partial, true)
    assert.doesNotMatch(preview.body, /row-not-for-ai|private-diagnostic/)
    assert.equal(mutations, 0)
    assert.equal(calls.length, 2)
})
