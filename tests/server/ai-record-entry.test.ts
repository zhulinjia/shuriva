import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { prepareSources } from "../../server/ai/generation-sources.js"
import { projectTarget, targetCapabilities } from "../../server/ai/targeted-edit.js"
import { proposeWorkspace } from "../../server/ai/tools/workspace.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { emptyDatasourcePreferences } from "../../shared/datasource-metadata.js"
import type { DatasourceSchema } from "../../shared/schemas/datasource-metadata.js"
import { workspaceDocumentSchema } from "../../shared/schemas/workspace.js"
import { allowsPatch, planningCapabilities } from "../../shared/schemas/workspace-blocks/capabilities.js"
import { scriptedDraft } from "../fixtures/assistant-input.js"
import { documentFor } from "./fixture.js"

const id = randomUUID()
const schema: DatasourceSchema = {
    tables: [{ name: "records", kind: "table", columns: [
        { name: "id", type: "INTEGER", primaryKeyPosition: 1 },
        { name: "name", type: "TEXT" }, { name: "status", type: "TEXT" },
    ] }],
    warnings: [], preferences: emptyDatasourcePreferences(),
}
const source = {
    getPublic: () => ({ id, engine: "sqlite" as const, name: "records" }),
    describe: async () => schema, isScopeCurrent: () => true,
}

test("database entry discovery exposes draft binding and confirmation, never an execution tool", async () => {
    const signal = new AbortController().signal
    const scope = await prepareSources(source, new Set([id]), signal)
    const tools = new WorkspaceTools({ signal, sources: scope.toolSources(), getDataset: scope.getDataset.bind(scope) })
    const result = tools.run("list_workspace_capabilities", { category: "interaction" })
    assert.ok(result.ok)
    assert.match(JSON.stringify(result.data), /recordEntry.*standalone.*button.*预检确认/)
    assert.match(proposeWorkspace.description, /table\.form\.standalone/)
    assert.ok(!Object.keys(tools.tools).some(name => /execute|authorize/.test(name)))
})

test("standalone form and button proposals validate only with an independent insert binding", async () => {
    const template = documentFor(id)
    for (const standalone of ["form", "button"]) {
        const form = { standalone, keyField: "id", operations: ["insert"], fields: [{ field: "name", input: "text" }] }
        const component = { ...template.components[0], form }
        const document = workspaceDocumentSchema.parse({ ...template, components: [component] })
        const actions = planningCapabilities(document.components, document)
        assert.deepEqual(actions.table, ["panel", "rename", "move", "resize", "remove", "form"])
        assert.ok(!allowsPatch(document.components[0]!, { columns: [] }))
        const target = projectTarget(document, "table")
        assert.equal(target.context.standalone, standalone)
        assert.equal(target.context.queryReadOnly, true)
        assert.deepEqual(targetCapabilities(target, planningCapabilities(target.document.components, target.document)), { table: ["rename", "resize"] })
        const instruction = standalone === "form" ? "给我一块单独的姓名录入区域" : "只放个按钮，点开再填新记录"
        const submit = (candidate: unknown) => scriptedDraft(source, { instruction, datasourceIds: [id] },
            "create", () => candidate, "records")
        assert.deepEqual(await submit(document), document)
        await assert.rejects(submit({ ...document, components: [{ ...component, form: { ...form, operations: ["update"] } }] }))
        await assert.rejects(submit({ ...document, components: [component, { ...template.components[0], id: "other" }] }))
    }
})
