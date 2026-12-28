import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { modelReadSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { WorkspaceAssistant } from "../../server/ai/service.js"
import { schemaFeedback } from "../../server/ai/validation-feedback.js"
import { editPlanSchema } from "../../server/workspaces/editing/schemas/edit-plan.js"
import { workspaceDescription } from "../../server/ai/candidate-editor.js"
import { planningContext } from "../../server/ai/planning-context.js"
import { displayScope } from "../../server/ai/display-scope.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { queryOperation } from "../../shared/schemas/workspace-query.js"
import { assistantInput, assertDraft, fixturePrepareRead, fixtureSchema, toolCall, turnOptions } from "../fixtures/assistant-input.js"

const sourceId = randomUUID()
const tableName = "measurements"
const columns = [{ name: "name", type: "TEXT" }, { name: "number", type: "INTEGER" }]
const query = { id: "q", datasourceId: sourceId, sql: "SELECT name, number FROM measurements" }
const component = { id: "visible", type: "table", title: "记录", queryId: query.id }
const candidate = { version: 2, title: "看板", queries: [query], components: [component] }
const original = workspaceDocumentSchema.parse({ ...candidate,
    queries: [{ ...query, table: tableName, operation: queryOperation, fields: ["name", "number"] }] })
const source = { id: sourceId, engine: "sqlite" as const, tables: [{ name: tableName }] }
const options = {
    sources: [source], selectedSourceId: sourceId, signal: new AbortController().signal, propose: () => [],
    getDataset: () => ({ name: tableName, columns, engine: source.engine, relations: [], warnings: [] }),
    describeSql: () => ({ ok: true as const, data: { operation: "select" as const, table: tableName } }),
}
const describeWorkspace = (queryId?: string) => workspaceDescription(original, false, 64000, queryId)
const operations = (...items: object[]) => ({ mode: "operations", candidate: { operations: items } })
const rename = { type: "component.rename", componentId: "visible", title: "新名称" }

test("a turn is never classified by a new/resume/supplement flag, and a custom name requires a scoped requirement", () => {
    const registry = new WorkspaceTools(options)
    assert.equal(registry.run("propose_workspace", { mode: "create", candidate }).ok, true)
    for (const continuation of ["new", "resume", "supplement"]) {
        assert.equal(editPlanSchema.safeParse({ continuation, actions: [{ kind: "other" }] }).success, false)
        assert.equal(registry.run("propose_workspace", { mode: "create", candidate, continuation }).ok, false)
    }
    const custom = { kind: "labelFields", scope: "metrics", language: "custom" }
    assert.equal(editPlanSchema.safeParse({ actions: [custom] }).success, false)
    assert.ok(editPlanSchema.safeParse({ actions: [{ ...custom, requirement: "指标使用人数" }] }).success)
    const controls = [{ field: "name", intent: "search" }]
    assert.equal(registry.run("propose_workspace", { mode: "create", candidate: {
        ...candidate, components: [{ ...component, controls }],
    } }).ok, false)
})

test("large field directories say what was omitted and how to retrieve the query", () => {
    const fields = Array.from({ length: 100 }, (_, i) => "field_" + i + "_".repeat(70))
    const document = workspaceDocumentSchema.parse({
        ...original,
        queries: [{ ...original.queries[0], fields, sql: "SELECT " + fields.join(",") + " FROM " + tableName }],
        components: Array.from({ length: 5 }, (_, i) => ({ ...component, id: "list" + i })),
    })
    const plan = planningContext(document)
    assert.ok("fieldsUnavailable" in plan)
    assert.match(plan.fieldsUnavailable, /queryId.*describe_workspace/)
    assert.ok(!Object.hasOwn(plan, "fields"))
    assert.ok(!Object.hasOwn(planningContext(original), "fieldsUnavailable"))
})

test("the display rule directory counts omissions while retaining a recent rule within the same limit", () => {
    const components = Array.from({ length: 13 }, (_, index) => {
        const rules = Array.from({ length: 8 }, (_, i) => ({
            id: "rule_" + index + "_" + i,
            when: { op: "text.eq", input: { op: "cell" }, expected: "private-value-" + i },
            then: { op: "literal", value: "private-label" },
        }))
        return { ...component, id: "table" + index, columns: [{ field: "name", displayPlan: { version: 1, rules } }] }
    })
    const document = workspaceDocumentSchema.parse({ ...original, components })
    const recentRule = { componentId: "table12", field: "name", ruleId: "rule_12_7" }
    const { displayRules, displayRulesOmitted, refs } = displayScope(document, { recentRule })
    assert.equal(displayRulesOmitted, 8)
    assert.equal(displayRules?.length, 96)
    assert.equal(refs.size, 96)
    assert.equal(refs.get(displayRules!.find(rule => rule.recent)!.ruleRef)?.ruleId, recentRule.ruleId)
    assert.doesNotMatch(JSON.stringify(displayRules), /rule_12_|private-/)
    assert.equal(displayScope(original).displayRulesOmitted, undefined)
})

test("published SQL destinations and actual execution use identical source and surface constraints", async () => {
    for (const [context, expected] of [
        [{}, ["query", "create", "mutation"]],
        [{ describeWorkspace }, ["query", "mutation"]],
        [{ sources: [{ ...source, engine: "file" as const }] }, ["query", "create"]],
        [{ standaloneOnly: true }, ["query"]],
    ] as const) {
        const registry = new WorkspaceTools({ ...options, ...context, describeSql(_id, sql) {
            return { ok: true, data: { table: tableName, operation: sql.startsWith("SELECT") ? "select" : "delete" } }
        } })
        const tools = registry.forStep()
        const params = await asSchema(tools.propose_sql!.inputSchema).jsonSchema
        const destination = params.properties?.destination
        assert.ok(destination && typeof destination !== "boolean")
        assert.deepEqual(destination.enum, expected)
        assert.ok(!params.required?.includes("sourceId"))
        for (const mode of ["query", "create", "mutation"]) {
            const sql = mode === "mutation" ? "DELETE FROM measurements WHERE number=1" : query.sql
            const result = registry.run("propose_sql", { sourceId, sql, destination: mode })
            assert.equal(result.ok, expected.some(v => v === mode))
            if (!result.ok) assert.deepEqual(result.validation?.[0]?.path, ["destination"])
        }
        assert.equal(registry.run("validate_query", { sourceId, sql: "DELETE FROM measurements WHERE number=1" }).ok,
            expected.some(v => v === "mutation"))
    }
})

test("retired tools and stored metric input are rejected, including mixed SQL inputs", () => {
    const registry = new WorkspaceTools(options)
    const tools = registry.forStep()
    for (const name of ["get_business_rules", "propose_business_rule"]) {
        assert.equal(tools[name], undefined)
        assert.equal(registry.run(name, { sourceId, tableName }).ok, false)
    }
    const metricId = randomUUID()
    assert.equal(modelReadSchema.safeParse({ id: query.id, datasourceId: sourceId, metricId }).success, false)
    assert.equal(modelReadSchema.safeParse({ ...query, metricId }).success, false)
})

test("API-only tools never advertise relational operations and unavailable references do not create evidence", () => {
    for (const engine of ["graphql", "rest"] as const) {
        const registry = new WorkspaceTools({ ...options, sources: [{ ...source, engine }], observedColumns: () => undefined })
        const tools = registry.forStep()
        assert.ok(tools.query_dataset)
        for (const tool of ["propose_sql", "validate_query"]) {
            assert.equal(tools[tool], undefined)
            assert.equal(registry.run(tool, {}).ok, false)
        }
    }
    const registry = new WorkspaceTools({ ...options, describeWorkspace, getDataset: () => undefined })
    for (const [name, args, expected] of [
        ["describe_workspace", { queryId: "not-visible" }, "queryId"],
        ["describe_dataset", { sourceId, tableName: "not-visible" }, "tableName"],
    ] as const) {
        const failed = registry.run(name, args)
        assert.ok(!failed.ok)
        assert.deepEqual(failed.validation?.[0]?.path, [expected])
        assert.doesNotMatch(JSON.stringify(failed), /not-visible/)
    }
    assert.ok(registry.run("describe_workspace", { queryId: query.id }).ok)
})

test("scope selects proposal modes, schemas and independent creation without touching a hidden target", () => {
    const insert = new WorkspaceTools({ ...options, target: "insert", describeWorkspace })
    const partial = new WorkspaceTools({ ...options, target: "insert", partialEdit: true, describeWorkspace })
    const focus = new WorkspaceTools({ ...options, componentOnly: true, describeWorkspace })
    const full = new WorkspaceTools({ ...options, describeWorkspace })
    const create = { mode: "create", candidate }
    const send = (registry: WorkspaceTools, value: object) => registry.run("propose_workspace", value)
    for (const registry of [insert, partial, focus, full]) {
        assert.equal(send(registry, create).ok, false)
        assert.equal(send(registry, { ...create, independent: true }).ok, registry !== focus)
        assert.equal(send(registry, { ...create, mode: "operations" }).ok, false)
        assert.equal(send(registry, { mode: "replace", candidate }).ok, registry === full)
        assert.equal(send(registry, operations(rename)).ok, registry !== insert)
        assert.equal(send(registry, operations({ type: "component.remove", componentId: "visible" })).ok, registry === full)
        assert.equal(send(registry, operations({ type: "component.add", component: { ...component, type: "placeholder" } })).ok, false)
        assert.equal(send(registry, operations({ type: "component.add", component: { ...component,
            rowsFrom: { componentId: "visible", relationId: randomUUID() } } })).ok, false)
    }
})

test("invalid composite plans identify the offending public field and include the cross-field rule", () => {
    for (const [actions, expected, text] of [
        [[{ kind: "tableColumns", targetId: "visible" }], ["actions", 0, "columns"], /columns.*language/],
        [[{ kind: "remove", targetId: "visible" }, { kind: "other" }], ["actions", 1, "kind"], /other.*单独/],
    ] as const) {
        const plan = editPlanSchema.safeParse({ actions })
        assert.ok(!plan.success)
        const [issue] = schemaFeedback(plan.error)
        assert.deepEqual(issue?.path, expected)
        assert.match(issue!.reason, text)
    }
})

test("a repair changes the invalid width only, preserving public controls before server binding", async () => {
    const path = ["candidate", "components", 0, "columns", 0, "width"]
    const proposal = { ...candidate, components: [{ ...component, controls: [{ field: "name", operator: "contains" }],
        columns: [{ field: "name", width: 12 }] }] }
    const steps = [toolCall("describe_dataset", { sourceId, tableName }),
        toolCall("propose_workspace", { mode: "create", candidate: proposal })]
    let repairs = 0
    const assistant = new WorkspaceAssistant({
        getPublic: () => ({ id: sourceId, engine: "sqlite", name: tableName }), prepareRead: fixturePrepareRead,
        describe: async () => fixtureSchema({ tables: [{ name: tableName, columns }], warnings: [] }), isScopeCurrent: () => true,
    }, () => ({ async request(context, { tools }) {
        if (steps.length) return steps.shift()
        repairs++
        assert.ok(tools.repair_proposal)
        const { validation, revision, editable } = JSON.parse(JSON.stringify(context))
        assert.equal(validation.length, 1)
        assert.deepEqual(validation[0].path, path)
        assert.equal(validation[0].constraint.minimum, 64)
        assert.deepEqual(editable, [path])
        return toolCall("repair_proposal", { revision, edits: [{ op: "set", path, value: 128 }] })
    } }))
    const document = assertDraft(await assistant.turn(assistantInput({ instruction: "列表", datasourceIds: [sourceId] }), turnOptions))
    const table = document.components[0]
    assert.equal(repairs, 1)
    assert.ok(table?.type === "table")
    assert.equal(table.columns?.[0]?.width, 128)
    assert.equal(table.controls?.[0]?.operator, "contains")
    assert.equal(document.queries[0]?.sql, query.sql)
    assert.equal(proposal.components[0]?.columns[0]?.width, 12)
})
