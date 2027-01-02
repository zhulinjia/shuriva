import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { asSchema } from "ai"
import { z } from "zod"
import { candidateIssues, queryPaths } from "../../server/ai/candidate-paths.js"
import { checkDraft, draftDiagnostics } from "../../server/ai/draft-validation.js"
import { contracts } from "../../server/ai/schemas/capability-contracts.js"
import { modelReadSchema } from "../../server/ai/schemas/workspace-tool-input.js"
import { draftFeedback, draftIssue, draftSchemaIssues, schemaFeedback } from "../../server/ai/validation-feedback.js"
import { redactFilters } from "../../server/ai/workspace-filter-values.js"
import { mergeInsertion } from "../../server/workspaces/editing/insertion.js"
import { workspaceOperationsSchema } from "../../server/workspaces/editing/schemas/operations.js"
import { traceEventSchema } from "../../shared/schemas/assistant-trace.js"
import { queryOperation, workspaceDocumentSchema } from "../../shared/schemas/workspace.js"

const datasourceId = randomUUID()
const query = {
    id: "q", datasourceId, table: "tickets", fields: ["id", "name"],
    operation: queryOperation, sql: "SELECT id, name FROM tickets",
}
const table = { id: "t", title: "工单", type: "table", queryId: query.id }
const document = workspaceDocumentSchema.parse({ version: 3, title: "测试", queries: [query], components: [table] })
const marker = "private-value"

function invalid(schema: z.ZodType, value: unknown) {
    const parsed = schema.safeParse(value)
    assert.ok(!parsed.success)
    return parsed.error
}

test("every published contract key survives projection, including nested and auxiliary tools", async () => {
    const keys = new Set<string>()
    function walk(value: unknown) {
        if (!value || typeof value !== "object") return
        if ("properties" in value && value.properties && typeof value.properties === "object") {
            for (const key of Object.keys(value.properties)) keys.add(key)
        }
        for (const child of Object.values(value)) walk(child)
    }
    for (const contract of contracts.values()) walk(await asSchema(contract).jsonSchema)
    assert.ok(keys.size >= 140)
    const error = invalid(z.string(), 47)
    for (const key of [...keys, "followUp", "descriptions", "blocks", "labels", "targetRef", "revision", "edits", "path", "op", "value"]) {
        assert.deepEqual(schemaFeedback(error, [key])[0]?.path, [key], key)
    }
})

test("a failed query union resolves the matching shape and gives only the exact constraint", () => {
    const issue = schemaFeedback(invalid(modelReadSchema, { id: "q", datasourceId, sql: 72 }), ["candidate", "queries", 1])[0]!
    assert.deepEqual(issue.path, ["candidate", "queries", 1, "sql"])
    assert.equal(issue.stage, "contract")
    assert.equal(issue.constraint?.expected, "string")
    const wrong = invalid(workspaceDocumentSchema, { ...document, components: [{ ...table, columns: [{ field: "id", width: 12 }] }] })
    const width = draftFeedback(draftSchemaIssues(wrong))[0]!
    assert.deepEqual(width.path, ["components", 0, "columns", 0, "width"])
    assert.equal(width.constraint?.minimum, 64)
    assert.match(width.reason, /64/)
    assert.doesNotMatch(width.reason, /SQL/)
})

test("API action validation uses the original public field", () => {
    assert.deepEqual(draftFeedback([draftIssue("invalid_binding", ["apiActions"], "需核对操作引用。")])[0]?.path, ["apiActions"])
})

test("no dynamic record keys, raw values or custom rejection messages enter diagnostics", () => {
    const schema = z.strictObject({ parameters: z.record(z.string(), z.string()) })
    const errors = schemaFeedback(invalid(schema, { parameters: { [marker]: 2, title: 1 }, [marker]: marker }))
    assert.deepEqual(errors.map(e => e.path), [["parameters", "*"], ["parameters", "*"], []])
    const custom = schemaFeedback(invalid(z.string().refine(() => false, marker), marker))
    const unknown = schemaFeedback(invalid(z.enum([marker]), "x"))
    const [trace] = draftDiagnostics([{ code: "invalid_document", message: marker, path: ["queries", 0, "parameters", "title"] }])
    assert.deepEqual(trace?.path, ["queries", 0, "parameters", "*"])
    assert.ok(!traceEventSchema.safeParse({ kind: "rejection", issues: 1, code: trace?.code, path: [marker] }).success)
    assert.doesNotMatch(JSON.stringify([trace, errors, custom, unknown]), /private/)
})

test("a binding error reports the affected component without picking a different chart field", () => {
    const chart = { type: "chart", title: "分组", id: "g", queryId: query.id, xField: "id", yField: "name", chartType: "bar" }
    const tables = [{ name: "tickets", columns: [{ name: "id", type: "INTEGER" }, { name: "name", type: "TEXT" }] }]
    const source = new Map([[datasourceId, { engine: "sqlite" as const, tables, primaryKeyTables: tables }]])
    const validation = checkDraft({ ...document, components: [table, chart] }, redactFilters(undefined), source, {})
    assert.ok("issues" in validation)
    const issue = draftFeedback(validation.issues)[0]!
    assert.deepEqual(issue.path, ["components", 1])
    assert.equal(issue.stage, "binding")
    assert.equal(issue.code, "workspace_invalid_chart_binding")
    assert.match(issue.reason, /数值/)
})

test("stored column indices and insertion IDs map only to the submitted operation", () => {
    const { operations } = workspaceOperationsSchema.parse({ operations: [
        { type: "component.update", componentId: "t", changes: { title: "new" } },
        { type: "component.update", componentId: "t", changes: { columns: [{ field: "name", width: 100 }] } },
    ] })
    const merged = { ...document, components: [{ ...table, columns: [{ field: "id" }, { field: "name" }] }] }
    const issues = [1, 0].map(i => draftIssue("invalid_document", ["components", 0, "columns", i, "width"], "限制"))
    const paths = candidateIssues({ mode: "operations", candidate: { operations } }, merged, operations, issues)
    assert.deepEqual(paths.map(i => i.path), [["operations", 1, "changes", "columns", 0, "width"], ["operations"]])
    const result = mergeInsertion(document, document, "start")!
    const id = result.queries[1]!.id
    assert.notEqual(id, query.id)
    const bound = queryPaths([{ type: "query.add", query: document.queries[0]! }], document, result)
    assert.deepEqual(bound.get(id), ["operations", 0, "query", "sql"])
    assert.ok(!bound.has(query.id))
})
