import { test } from "node:test"
import assert from "node:assert/strict"
import { buildSchema, graphqlSync } from "graphql"
import {
    fromIntrospection, graphqlRequest, importGraphql, introspectionRequest, validateGraphql,
} from "../../server/datasources/api/graphql.js"

const sdl = `
    type Query {
        members(first: Int!, after: String, filter: Criteria): MemberConnection!
        profile(id: ID!): Member
        names: [String!]!
        count: Int!
    }
    type Subscription { notification: String }
    enum Status { ACTIVE BLOCKED }
    input Criteria { keyword: String, state: Status!, ids: [ID!] }
    input Note { id: ID!, body: String! }
    type Mutation { addNote(input: Note!): Boolean! }
    type PageInfo { hasNextPage: Boolean!, endCursor: String }
    type MemberConnection { edges: [Edge!]!, pageInfo: PageInfo!, totalCount: Int! }
    type Edge { cursor: String!, node: Member! }
    type Membership { level: Int!, parent: Membership }
    type Member { id: ID!, nickname: String, membership: Membership, secret: String, notes: [String!]! }
`
const schema = buildSchema(sdl)

test("SDL and introspection discover disabled roots and keep subscriptions out", () => {
    const request = introspectionRequest()
    const body = graphqlSync({ schema, source: (request.body as { query: string }).query })
    const discovered = importGraphql(fromIntrospection(body))
    const local = importGraphql(sdl)
    assert.deepEqual(discovered.operations, local.operations)
    assert.ok(local.warnings.some(line => line.includes("订阅")))
    assert.deepEqual(local.operations.map(op => op.id), ["members", "profile", "names", "count", "addNote"])
    assert.ok(local.operations.every(op => !op.enabled && !op.automatic && !op.ai))
    validateGraphql(local.schema, local.operations)
    assert.throws(() => fromIntrospection({ ...body, errors: [{ message: "private" }] }), { code: "invalid_input" })
    assert.throws(() => importGraphql("type Query { broken"), { code: "invalid_input" })
})

test("an editable definition cannot remove enum choices to make a sort appear executable", () => {
    const schema = "enum Dir { ASC DESC } type Item { name: String } type Query { items(by: String, dir: Dir): [Item] }"
    const operation = importGraphql(schema).operations[0]!
    const order = { field: "by", direction: "dir", allowed: ["name"] }
    assert.throws(() => validateGraphql(schema, [{ ...operation, order }]))
    const inputs = operation.inputs.map(input => ({ ...input, choices: undefined }))
    assert.throws(() => validateGraphql(schema, [{ ...operation, inputs, order }]))
    validateGraphql(schema.replace("ASC DESC", "asc desc"), [{ ...operation, order, inputs:
        inputs.map(input => input.key === "dir" ? { ...input, choices: ["asc", "desc"] } : input) }])
})

test("selected Relay fields, pagination and typed filters execute against the source schema", () => {
    const op = importGraphql(sdl).operations[0]!
    assert.equal(op.page.kind, "cursor")
    assert.deepEqual(op.result, ["edges"])
    const keyword = 'quote } mutation { addNote(input: null) }'
    const values = { first: 2, filter_keyword: keyword, filter_state: "ACTIVE", filter_ids: ["A", "B"] }
    const request = graphqlRequest(sdl, op, values, ["id", "membership_level"])
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> }
    assert.doesNotMatch(query, /quote|secret|mutation|notes|nickname|parent/)
    assert.deepEqual(variables, { first: 2, filter: { keyword, state: "ACTIVE", ids: ["A", "B"] } })
    const members = {
        edges: [{ node: { id: "A", membership: { level: 2 } } }],
        pageInfo: { endCursor: "opaque", hasNextPage: true }, totalCount: 4,
    }
    const result = graphqlSync({ schema, source: query, rootValue: { members }, variableValues: variables })
    assert.ok(!result.errors)
    assert.deepEqual(JSON.parse(JSON.stringify(result.data)), { members })
    for (const bad of [{}, { first: "2" }, { first: 201 }, { first: 2, filter_state: "wrong" }, { first: 2, filter_keyword: keyword },
        { first: 2, extra: "untrusted" }, { first: 2, filter_ids: "invalid" }]) {
        assert.throws(() => graphqlRequest(sdl, op, Object.fromEntries(Object.entries(bad))), { code: "invalid_input" })
    }
    assert.throws(() => graphqlRequest(sdl, op, values, ["outside"]), { code: "invalid_input" })
})

test("selection metadata cannot add roots, request subscriptions or reclassify a mutation", () => {
    const { operations } = importGraphql(sdl)
    const op = operations.at(-1)!
    assert.equal(op.kind, "write")
    const values = { input_id: "id", input_body: "body" }
    const { query, variables } = graphqlRequest(sdl, op, values).body as { query: string; variables: Record<string, unknown> }
    assert.match(query, /^mutation /)
    assert.equal((query.match(/addNote/g) ?? []).length, 1)
    assert.deepEqual(variables, { input: { id: "id", body: "body" } })
    for (const change of [{ kind: "read" as const }, { root: "notification" }, { root: "addNote }" },
        { method: "GET" as const }, { path: "/other" }, { inputs: [] }]) {
        assert.throws(() => graphqlRequest(sdl, { ...op, ...change }, values), { code: "invalid_input" })
    }
    const profile = operations[1]!
    const fields = [{ key: "level", path: ["membership", ...Array(7).fill("parent"), "level"], type: "integer" as const }]
    assert.throws(() => validateGraphql(sdl, [{ ...profile, fields }]), { code: "invalid_input" })
    assert.throws(() => validateGraphql(sdl, [{ ...profile, fields: [{ key: "id", path: ["id"], type: "integer" }] }]))
})

test("scalar and single-list operations use no invalid nested selection", () => {
    for (const op of importGraphql(sdl).operations.slice(2, 4)) {
        const { query } = graphqlRequest(sdl, op, {}).body as { query: string }
        assert.deepEqual(op.fields[0]?.path, [])
        const result = graphqlSync({ schema, source: query, rootValue: { count: 3, names: ["A"] } })
        assert.ok(!result.errors && result.data)
    }
})
