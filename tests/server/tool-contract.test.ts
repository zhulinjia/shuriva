import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { test } from "node:test"
import { z } from "zod"
import { asSchema } from "ai"
import { defaultAssistantLimits } from "../../server/ai/assistant-limits.js"
import { TurnBudget } from "../../server/ai/model-budget.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"
import { inspectionTools } from "../../server/ai/proposal-inspection.js"
import { workspaceCheckTools } from "../../server/ai/workspace-check.js"
import { correctionTools } from "../../server/ai/proposal-store.js"
import { proposalControlSchema, proposalPageFilterSchema } from "../../server/ai/schemas/control-intent.js"
import { materializeRequest } from "../../server/ai/schemas/workspace-request.js"
import { workspaceContract, publicOperationContracts } from "../../server/ai/schemas/proposal-parameters.js"
import { ConfiguredWorkspaceModel } from "../../server/ai/provider.js"
import { chatToolReply } from "../fixtures/chat-tool-reply.js"
import { parameterHelp } from "../../server/ai/tools/compact-parameters.js"
import { declarations } from "../../server/ai/tools/declarations.js"
import { planningTools, proposalTools } from "../../server/ai/tools/planning.js"
import { WORKSPACE_SYSTEM_PROMPT, workspaceActions, workspaceGuides, workspacePrompt } from "../../server/ai/prompt.js"
import { readFileSync } from "node:fs"

const options = { signal: new AbortController().signal, sources: [], getDataset: () => undefined }
const extension = {
    name: "calendar_info", description: "读取可用日历的编号。",
    inputSchema: z.strictObject({ calendar: z.string().min(1) }),
    execute() { return { ok: true as const, data: { count: 1 } } },
}

async function proposalShape(registry: WorkspaceTools, branch: "create" | "operations" = "create") {
    const { definitions, ...schema } = await asSchema(registry.forStep().propose_workspace!.inputSchema).jsonSchema
    return JSON.parse(JSON.stringify(schema, (_, value) => {
        if (!value?.$ref) return value
        const target = definitions?.[value.$ref.split("/").at(-1)]
        assert.ok(target)
        return target
    })).properties[branch]
}

test("the same creation contract is visible throughout discovery and validation remains mandatory", async () => {
    const registry = new WorkspaceTools({ ...options, propose: () => assert.fail("unvalidated candidate") })
    const tools = registry.forStep()
    const overview = await proposalTools(tools)
    assert.deepEqual(Object.keys(overview), Object.keys(tools))
    assert.ok(overview.list_workspace_capabilities)
    const shape = async (set: typeof tools) => JSON.parse(JSON.stringify(await asSchema(set.propose_workspace!.inputSchema).jsonSchema))
    const first = await shape(overview)
    const { components, queries, layout } = first.properties.create.properties
    assert.ok(queries.items.required.includes("sql"))
    assert.match(queries.items.properties.sql.description, /结果集 ORDER BY.*SELECT.*未输出的主键/)
    assert.match(layout.description, /type=component,componentId,weight\?/)
    assert.match(components.items.description, /type=metric.*field/)
    assert.ok(components.items.properties.controls)
    assert.ok(!first.properties.targets)
    assert.equal(registry.run("propose_workspace", { create: {
        title: "测试", queries: [], components: [{ type: "table", undeclared: true }],
    } }).ok, false)
    assert.deepEqual(await shape(await proposalTools(registry.forStep())), first)
})

test("the optional inspection follows the effective proposal modes without advertising submission fields", async () => {
    for (const [target, goal] of [["new", "create"], ["count", "edit"], ["edit", "edit"], ["edit", "create"], ["insert", "create"]] as const) {
        const registry = new WorkspaceTools({ ...options, target, propose: () => [] })
        const tools = await proposalTools({ ...registry.forStep(), ...workspaceCheckTools }, { goal })
        const check = await asSchema(tools.check_workspace!.inputSchema).jsonSchema
        const proposal = await asSchema(tools.propose_workspace!.inputSchema).jsonSchema
        const branches = (shape: typeof check) => ["create", "operations", "replace"].filter(k => shape.properties?.[k])
        assert.ok(branches(proposal).length)
        assert.deepEqual(branches(check), branches(proposal))
        for (const key of ["mode", "candidate", "independent", "targets", "checkpoint", "continue", "baseRef", "allOrNothing", "followUp"]) {
            assert.ok(!check.properties?.[key], key)
        }
    }
})

test("submission and static contracts retain typed inputs, authorized branches and local references", async () => {
    for (const [target, goal, componentOnly, expected] of [
        ["new", "create", false, ["create"]],
        ["edit", "create", false, ["create"]],
        ["edit", "edit", false, ["operations", "replace"]],
        ["edit", "edit", true, ["operations"]],
        ["insert", "edit", false, ["operations"]],
        ["count", "edit", false, ["operations"]],
    ] as const) {
        const registry = new WorkspaceTools({ ...options, target, componentOnly, propose: () => [] })
        const registered = { ...registry.forStep(), ...workspaceCheckTools }
        const initial = JSON.stringify(await asSchema(registered.propose_workspace!.inputSchema).jsonSchema)
        const projected = await proposalTools(registered, { goal, groups: target !== "count" })
        for (const tool of ["propose_workspace", "check_workspace"]) {
            const { definitions, ...schema } = await asSchema(projected[tool]!.inputSchema).jsonSchema
            const fields = JSON.parse(JSON.stringify(schema, (_, value) => {
                if (!value?.$ref) return value
                const local = definitions?.[value.$ref.split("/").at(-1)]
                assert.ok(local)
                return local
            })).properties
            assert.deepEqual(["operations", "create", "replace"].filter(k => fields[k]), expected)
            if (tool === "check_workspace") {
                assert.deepEqual(Object.keys(fields).filter(k => !["operations", "create", "replace", "placement"].includes(k)), [])
                for (const mode of expected) assert.equal(fields[mode].type, mode === "operations" ? "array" : "object")
                continue
            }
            for (const mode of expected) {
                const branch = fields[mode]
                if (mode === "operations") {
                    assert.equal(branch.type, "array")
                    const type = branch.items.properties.type
                    const op = type.enum ?? [type.const]
                    if (target === "count") {
                        assert.deepEqual(op, ["component.update"])
                        continue
                    }
                    assert.equal(op.includes("component.add"), !componentOnly)
                    assert.equal(op.includes("query.replace"), target !== "insert")
                    assert.equal(op.includes("component.remove"), target === "edit" && !componentOnly)
                } else {
                    const props = branch.properties
                    assert.deepEqual(branch.required.toSorted(), mode === "create" ? ["components", "queries"] : ["components", "queries", "title"])
                    assert.equal(props.version, undefined)
                    assert.equal(props.queries.type, "array")
                    assert.equal(props.components.type, "array")
                    assert.equal(props.components.items.type, "object")
                    if (mode === "replace") {
                        assert.ok(props.components.items.required.includes("id"))
                        assert.ok(props.components.items.required.includes("title"))
                    }
                    assert.equal(props.components.items.properties.queryId.type, "string")
                    assert.ok(props.components.items.properties.type.enum.includes("metric"))
                    const reads = props.queries.items.anyOf ?? [props.queries.items]
                    assert.equal(reads.length, mode === "replace" ? 2 : 1)
                    assert.deepEqual(reads[0].required, mode === "create" ? ["sql"] : ["id", "datasourceId", "sql"])
                    assert.equal(reads[0].properties.sql.type, "string")
                    assert.ok(!props.apiActions)
                }
            }
        }
        assert.equal(JSON.stringify(await asSchema(registered.propose_workspace!.inputSchema).jsonSchema), initial)
    }
})

test("continuing a staged creation is a submit option only, never a static check", async () => {
    const registry = new WorkspaceTools({ ...options, target: "edit", propose: () => [] })
    const tools = await proposalTools({ ...registry.forStep(), ...workspaceCheckTools },
        { goal: "create", groups: true, continuing: true })
    const submit = JSON.parse(JSON.stringify(await asSchema(tools.propose_workspace!.inputSchema).jsonSchema))
    const check = JSON.parse(JSON.stringify(await asSchema(tools.check_workspace!.inputSchema).jsonSchema))
    assert.ok(submit.properties.continue && submit.properties.baseRef)
    assert.ok(!check.properties.continue && !check.properties.baseRef)
    assert.ok(submit.properties.create && check.properties.create)
    assert.equal(check.properties.create.type, "object")
    assert.ok(!check.properties.replace && !check.properties.operations)
})

test("focused parameter help only expands the requested shape and keeps the binding guide available", async () => {
    const registry = new WorkspaceTools({ ...options, propose: () => [] })
    const name = "list_workspace_capabilities"
    const base = await proposalShape(registry)
    assert.equal(registry.run(name, { contract: "component.table", section: "controls.operator" }).ok, true)
    assert.deepEqual(await proposalShape(registry), base)
    assert.equal(registry.run(name, { contract: "component.table", section: "form" }).ok, true)
    const fields = (await proposalShape(registry)).properties.components.items.properties
    assert.equal(fields.form.additionalProperties, false)
    assert.equal(fields.panel, undefined)
    const editing = new WorkspaceTools({ ...options, target: "edit", propose: () => [] })
    for (const goal of ["edit", "create"]) {
        const tools = await proposalTools(editing.forStep(), { goal })
        const proposal = tools.propose_workspace!
        assert.ok(typeof proposal.description === "string")
        assert.match(proposal.description, /count.*COUNT.*metric.*field.*xField.*yField/)
        const schema = await asSchema(proposal.inputSchema).jsonSchema
        for (const key of ["datasourceId", "sql", "queryId"]) assert.match(JSON.stringify(schema), new RegExp(key))
        assert.ok(!schema.properties?.targets)
    }
})

test("workspace guidance follows the visible context and capabilities, never text that names a capability", () => {
    const instruction = "inspect_field, plan_workspace, workingMemory"
    assert.equal(workspacePrompt({ instruction, dialogue: undefined }, {}), WORKSPACE_SYSTEM_PROMPT)
    assert.ok(workspacePrompt({ workingMemory: { notes: [] } }, {}).includes(workspaceGuides.continuity))
    assert.equal(workspacePrompt({ surface: "edit", targetCatalog: [] }, {}), WORKSPACE_SYSTEM_PROMPT)
    assert.ok(workspacePrompt({}, { inspect_field: {} }).includes(workspaceGuides.inspection))
    const all = Object.fromEntries(workspaceActions.flatMap(action => action.tools.map(name => [name, {}])))
    const full = workspacePrompt({ surface: "edit", dialogue: [{}], validation: [] },
        { ...all, inspect_field: {} }, { allowStage: true, allowBatch: true })
    for (const [name, section] of Object.entries(workspaceGuides)) assert.equal(full.includes(section), name !== "summary", name)
    for (const action of workspaceActions) {
        assert.ok(action.text)
        assert.ok(full.includes(action.text))
    }
    const repair = workspacePrompt({}, { repair_proposal: {} })
    assert.match(repair, /rename_component/)
    assert.doesNotMatch(repair, /checkpointRef/)
    assert.ok(full.startsWith(WORKSPACE_SYSTEM_PROMPT))
    assert.doesNotMatch(workspacePrompt({}, { propose_sql: {} }), /propose_workspace|check_workspace|stage\.groups|inspect_field/)
    assert.doesNotMatch(workspacePrompt({}, { propose_workspace: {} }), /stage\.groups|repair_proposal|inspect_proposal|check_workspace/)
    const count = workspacePrompt({ surface: "edit", instruction: "operations，写入" },
        { propose_workspace: {}, describe_workspace: {} }, { modes: ["count"] })
    assert.doesNotMatch(count, /review_delivery|目标验收/)
    assert.doesNotMatch(count, /ORDER BY|工作台布局|调整现有布局|followUp|componentGroup/)
    const write = workspacePrompt({}, { propose_sql: {}, validate_query: {} }, { destinations: ["mutation"] })
    assert.match(write, /明确要求写入/)
    assert.doesNotMatch(write, /ORDER BY|只读 SQL/)
    const read = workspacePrompt({}, { propose_sql: {} }, { destinations: ["query"] })
    assert.match(read, /ORDER BY/)
    assert.doesNotMatch(read, /允许 mutation/)
    const creation = workspacePrompt({ surface: "edit" }, { propose_workspace: {}, describe_workspace: {} }, { modes: ["create"] })
    assert.ok(!creation.includes(workspaceGuides.edit))
    assert.match(creation, /propose_workspace/)
    assert.doesNotMatch(creation, /review_delivery|componentGroup|delivery\.goal/)
    assert.equal(workspacePrompt({ surface: "edit", dialogue: [{}] }, {}, { finishMode: "summary" }),
        WORKSPACE_SYSTEM_PROMPT + "\n\n" + workspaceGuides.summary)
})

test("unfocused creation and edits expose the same exact nested controls and shared constraints", async () => {
    const { $schema: _schema, ...full } = await asSchema(proposalControlSchema).jsonSchema
    const inner = JSON.parse(JSON.stringify(full, (key, v) => key === "description" ? undefined : v))
    const page = JSON.parse(JSON.stringify(await asSchema(proposalPageFilterSchema).jsonSchema,
        (key, value) => key === "$schema" || key === "description" ? undefined : value))
    assert.ok(!("valueType" in inner.properties))
    assert.equal(inner.additionalProperties, false)
    assert.ok(inner.properties.operator.enum.length)
    const command = { ...options, propose: () => [] }
    const creation = await proposalShape(new WorkspaceTools(command))
    const components = creation.properties.components.items.properties
    const check = (fields: typeof components) => {
        assert.deepEqual(fields.controls, { type: "array", maxItems: 8, items: inner })
        const { description: _hint, ...pageFilters } = fields.pageFilters
        assert.deepEqual(pageFilters, { type: "array", minItems: 1, maxItems: 8, items: page })
    }
    check(components)
    assert.equal(components.layout.additionalProperties, false)
    assert.equal(components.fieldLabels.items.additionalProperties, false)
    assert.equal(components.kpi.additionalProperties, false)
    const edit = new WorkspaceTools({ ...command, target: "edit" })
    const operation = (await proposalShape(edit, "operations")).items.properties
    const independent = await proposalShape(edit)
    check(independent.properties.components.items.properties)
    assert.deepEqual(independent.properties.queries.items.required, ["sql"])
    assert.deepEqual(independent.properties.components.items.required, ["type"])
    assert.ok(!independent.required.includes("title"))
    check(operation.component.properties)
    for (const key of ["controls", "pageFilters"]) {
        assert.deepEqual(operation.changes.properties[key].anyOf, [components[key], { type: "null" }])
    }
})

test("a malformed property is rejected by both the outline and the executable proposal", () => {
    const contract = workspaceContract({ target: "new", sqlSources: [{ id: "demo", tables: [] }],
        evidence: new Set(), componentOnly: false, partialEdit: false, standaloneOnly: false })
    assert.ok("outline" in contract && contract.outline)
    const create = (extra: object) => ({ create: {
        title: "记录", queries: [
            { id: "q", datasourceId: "00000000-0000-4000-8000-000000000001", sql: "SELECT ref, stage FROM sample" },
        ],
        components: [{ type: "table", id: "list", title: "记录", queryId: "q", controls: [
            { field: "ref", operator: "contains", ...extra }, { field: "stage", operator: "eq", ...extra },
        ] }],
    } })
    const internal = (extra: object) => materializeRequest(create(extra)).args
    assert.ok(contract.outline.safeParse(create({})).success)
    assert.ok(contract.inputSchema.safeParse(internal({})).success)
    const unknown = { invented: true }
    for (const [root, invalid] of [["create", contract.outline.safeParse(create(unknown))],
        ["candidate", contract.inputSchema.safeParse(internal(unknown))]] as const) {
        assert.equal(invalid.success, false)
        assert.deepEqual(invalid.error?.issues.map(i => [i.code, i.path]),
            [0, 1].map(i => ["unrecognized_keys", [root, "components", 0, "controls", i]]))
    }
})

test("only successful contract lookups expand this turn's outline and never grant operations", async () => {
    const setup = { ...options, propose: () => [] }
    const registry = new WorkspaceTools(setup)
    const tool = "list_workspace_capabilities"
    const base = await proposalShape(registry)
    const components = base.properties.components.items.properties
    assert.equal(components.form, undefined)
    assert.equal(registry.run(tool, { contract: "component.table", extra: true }).ok, false)
    assert.deepEqual(await proposalShape(registry), base)
    assert.equal(registry.run(tool, { contract: "component.table" }).ok, true)
    const focused = await proposalShape(registry)
    assert.equal(focused.properties.components.items.properties.form.additionalProperties, false)
    assert.equal(focused.properties.components.items.properties.panel, undefined)
    assert.deepEqual(focused.properties.components.items.properties.controls, components.controls)
    assert.equal(focused.properties.apiActions, undefined)
    assert.deepEqual(await proposalShape(new WorkspaceTools(setup)), base)
    const edit = new WorkspaceTools({ ...setup, target: "edit" })
    assert.equal(edit.run(tool, { contract: "operation.component.update" }).ok, true)
    const selected = await proposalShape(edit, "operations")
    const changes = selected.items.properties.changes.properties
    assert.ok(changes.filters && changes.controls && changes.pageFilters)
    assert.equal(changes.columns, undefined, "large nested shapes stay in on-demand help")
    const size = JSON.stringify(await asSchema(edit.forStep().propose_workspace!.inputSchema).jsonSchema)
    const full = await Promise.all(publicOperationContracts.map(op => asSchema<unknown>(op).jsonSchema))
    assert.ok(Buffer.byteLength(size) < Buffer.byteLength(JSON.stringify(full)))
})

test("the shared prompt and transport have no dependency on retired planning tools", () => {
    const registry = new WorkspaceTools({
        ...options, sources: [{ id: "source", tables: [] }], propose: () => [],
        describeWorkspace: () => ({}), describeSql: () => ({ ok: false, code: "unavailable", message: "" }),
    })
    registry.run("describe_workspace", {})
    const all = { ...registry.forStep(), ...planningTools("plan", true), ...planningTools("labels"), ...planningTools("source"),
        ...inspectionTools, ...workspaceCheckTools, ...correctionTools }
    const provider = readFileSync(new URL("../../server/ai/provider.ts", import.meta.url), "utf8")
    const help = Object.entries(all).map(([name, tool]) => [name, JSON.stringify([
        tool.description, asSchema(tool.inputSchema).jsonSchema,
    ])] as const)
    // needs_input, distinct_colors and keep_declared are contract literals.
    const advice = WORKSPACE_SYSTEM_PROMPT.replace(/\b(?:describe_workspace|list_workspace_capabilities|propose_workspace|propose_sql|validate_query|check_workspace|inspect_proposal|repair_proposal|inspect_field|update_task_progress|read_task_progress|recall_results|organize_context|needs_input|distinct_colors|keep_declared)\b/g, "")
    for (const name of Object.keys(all)) {
        assert.ok(!advice.includes(name), name)
        assert.ok(!provider.includes('"' + name + '"'), name)
        for (const [other, content] of help) {
            if (other !== name) assert.ok(!content.includes(name), other + " depends on " + name)
        }
    }
    assert.doesNotMatch(advice, /[{}]|candidateSchemas|targetId|editPlan|\b[A-Za-z]+_[A-Za-z]+\b/)
    assert.ok(!all.plan_workspace && !all.replan)
    assert.doesNotMatch(JSON.stringify(asSchema(all.propose_workspace!.inputSchema).jsonSchema), /"links"|linkFromId/)
})

test("the model sees an exact, callable list of parameter contracts before discovery", async () => {
    const registry = new WorkspaceTools(options)
    const schema = await asSchema(registry.forStep().list_workspace_capabilities!.inputSchema).jsonSchema
    const contract = schema.properties?.contract
    assert.ok(contract && typeof contract !== "boolean" && contract.enum?.length)
    for (const name of ["component.table", "operation.component.update", "operation.component.copy", "query"]) {
        assert.ok(contract.enum.includes(name))
    }
    for (const name of contract.enum) {
        const check = new WorkspaceTools(options).run("list_workspace_capabilities", { contract: name })
        assert.ok(check.ok, String(name))
    }
    assert.equal(registry.run("list_workspace_capabilities", { contract: "missing" }).ok, false)
})

test("an extension uses the same validation, isolation, cancellation and budget as built-ins", () => {
    const controller = new AbortController()
    const budget = new TurnBudget({ ...defaultAssistantLimits, toolCalls: 8 })
    const registry = new WorkspaceTools({ ...options, signal: controller.signal, budget }, [extension])
    assert.equal(registry.tools[extension.name]?.execute, undefined)
    assert.equal(new WorkspaceTools(options).tools[extension.name], undefined)
    assert.throws(() => new WorkspaceTools(options, [extension, extension]))
    assert.throws(() => new WorkspaceTools(options, [{ ...extension, name: "finish_turn" }]))
    assert.throws(() => new WorkspaceTools(options, [{ ...extension, name: "assistant_step" }]))
    assert.equal(registry.run(extension.name, { calendar: "a", extra: 1 }).ok, false)
    for (let i = 1; i < budget.limits.toolCalls!; i++) assert.deepEqual(registry.run(extension.name, { calendar: "a" }), extension.execute())
    assert.equal(registry.remainingCalls, 0)
    assert.equal(registry.run(extension.name, { calendar: "a" }).ok, false)
    controller.abort()
    assert.throws(() => registry.run(extension.name, {}), { name: "AbortError" })
})

test("discovery keeps a stable model contract and separate count scope", async () => {
    const setup = { ...options, propose: () => [], describeWorkspace: () => ({}) }
    const registry = new WorkspaceTools(setup)
    const shape = (tools: ReturnType<WorkspaceTools["forStep"]>) =>
        JSON.stringify(asSchema(tools.propose_workspace!.inputSchema).jsonSchema)
    const initial = shape(registry.forStep())
    assert.match(initial, /component\.add/)
    assert.match(initial, /query\.replace/)
    const staged = shape(registry.forStep(true))
    assert.match(staged, /component\.update/)
    assert.doesNotMatch(staged, /component\.copy|component\.derive|columns\.label/)
    assert.match(initial, /component\.copy/)
    const rejected = registry.run("describe_workspace", { componentId: "unknown" })
    assert.ok(!rejected.ok && rejected.validation?.some(issue => issue.reason.includes("catalog") && issue.reason.includes("queryId")))
    assert.equal(registry.run("describe_workspace", { unexpected: true }).ok, false)
    assert.equal(shape(registry.forStep()), initial)
    assert.equal(registry.run("describe_workspace", {}).ok, true)
    assert.equal(shape(registry.forStep()), initial)
    assert.equal(shape(new WorkspaceTools(setup).forStep()), initial)
    const { operations, create, replace } = JSON.parse(initial).properties
    assert.ok(operations && create && replace)
    const countTools = new WorkspaceTools({ ...setup, target: "count" }).forStep()
    const count = JSON.parse(shape(countTools)).properties
    assert.ok(count.operations && !count.replace && !count.create)
    const scoped = await proposalTools(countTools, { goal: "edit" })
    assert.deepEqual(JSON.parse(shape(scoped)).properties.operations, count.operations)
    assert.match(initial, /chartType/)
})

test("the selected count card permits only one explicit update and never grants a second component", () => {
    const countTargetId = "active"
    const accepted: unknown[] = []
    const registry = new WorkspaceTools({ ...options, target: "count", countTargetId, propose(input) {
        accepted.push(input)
        return []
    } })
    const update = { type: "component.update", componentId: countTargetId, changes: { title: "选中统计" } }
    const submit = (input: object) => registry.run("propose_workspace", input).ok
    assert.equal(submit({ operations: [update] }), true)
    for (const args of [
        { operations: [update, update] }, { operations: [{ ...update, componentId: "other" }] },
        { operations: [{ ...update, type: "component.copy" }] }, { operations: [{ ...update, extra: true }] },
        { operations: [update], continue: true }, { operations: [update], baseRef: "stale" },
        { create: {} }, { replace: {} }, { mode: "count", candidate: update.changes },
    ]) assert.equal(submit(args), false)
    assert.equal(accepted.length, 1)
    assert.partialDeepStrictEqual(accepted[0], { candidate: update.changes })
})

test("a different selected table allows insertion or independent creation before and after discovery", () => {
    const registry = new WorkspaceTools({
        ...options, target: "insert", propose: () => [], describeWorkspace: () => ({ insertionOnly: true }),
    })
    const shape = (tools: ReturnType<WorkspaceTools["forStep"]>) =>
        JSON.parse(JSON.stringify(asSchema(tools.propose_workspace!.inputSchema).jsonSchema)).properties
    const assertDestinations = () => {
        const schema = shape(registry.forStep())
        assert.ok(schema.create && schema.operations && !schema.replace && !schema.independent)
    }
    assertDestinations()
    assert.ok(registry.run("describe_workspace", {}).ok)
    assertDestinations()
    assert.doesNotMatch(JSON.stringify(shape(registry.forStep())), /component\.rename|component\.remove|query\.replace/)
})

test("all candidate modes omit obsolete triggers and owner-only bindings, including corrections", () => {
    for (const target of ["new", "edit", "insert", "count"] as const) {
        const tools = new WorkspaceTools({ ...options, target, propose: () => [], describeWorkspace: () => ({}) })
        tools.run("describe_workspace", {})
        const schema = asSchema(tools.forStep().propose_workspace!.inputSchema).jsonSchema
        assert.doesNotMatch(JSON.stringify(schema), /"(links|filtersFrom|openPanel|subview|pointDetail|independent|presentation|candidate)"/)
        if (target === "new" || target === "count") assert.match(JSON.stringify(schema), /\bkpi\b/)
        if (target !== "count") assert.match(JSON.stringify(schema), /\bchart\b/)
    }
})

test("a new read can be selected from the live catalog without changes to the provider", async t => {
    const registry = new WorkspaceTools(options, [extension])
    const args = { calendar: "one" }
    const expected = { kind: "call", tool: extension.name, args }
    const requests: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        requests.push(String(init.body))
        return Response.json(requests.length === 1 ? chatToolReply(args, extension.name) : chatToolReply(expected, "assistant_step"))
    })
    for (const provider of ["deepseek", "custom"] as const) {
        const model = new ConfiguredWorkspaceModel({ provider, baseUrl: "https://model.test", model: "test", apiKey: "test-internal-key" })
        const decision = await model.request({}, { signal: options.signal, tools: registry.tools, beforeSend() {} })
        assert.deepEqual(decision, expected)
        assert.equal(registry.remainingCalls, Infinity)
        const serialized = requests.at(-1)!
        assert.ok(serialized.includes(extension.description))
        const body = JSON.parse(serialized)
        const catalog = provider === "deepseek" ? body.tools.map((item: { function: unknown }) => item.function)
            : JSON.parse(body.messages[1].content).toolCatalog
        const { parameters } = catalog.find((item: { name: string }) => item.name === extension.name)
        assert.equal(parameters.properties.calendar.type, "string")
        assert.deepEqual(parameters.required, ["calendar"])
        assert.ok(!serialized.includes("test-internal-key"))
    }
})

test("an arbitrary dedicated task cannot return a conversational answer", async t => {
    const finish = { blocks: [{ kind: "text", text: "done" }] }
    const replies = [chatToolReply(finish, "finish_turn"), chatToolReply({ kind: "finish", ...finish }, "assistant_step")]
    const sent: string[] = []
    t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
        sent.push(String(init.body))
        return Response.json(replies.shift())
    })
    for (const provider of ["deepseek", "custom"] as const) {
        const model = new ConfiguredWorkspaceModel({ provider, baseUrl: "https://model.test", model: "test", apiKey: "test" })
        await assert.rejects(model.request({}, { allowFinish: false, signal: options.signal, tools: declarations([extension]), beforeSend() {} }),
            { reason: /^ai_invalid_(tool_call|response)$/ })
    }
    assert.deepEqual(JSON.parse(sent[0]!).tools.map((item: { function: { name: string } }) => item.function.name), [extension.name])
    assert.deepEqual(Object.keys(planningTools("labels")), ["name_fields"])
    assert.deepEqual(Object.keys(planningTools("source")), ["write_transform"])
    assert.deepEqual(Object.keys(planningTools("plan", true)), ["plan_transform"])
})

test("a native batch requires both caller permission and a set of independent read tools", async t => {
    const reply = chatToolReply({ calendar: "one" }, extension.name)
    const calls = reply.choices[0]!.message.tool_calls
    calls.push({ ...calls[0]!, id: "second", function: { name: extension.name, arguments: JSON.stringify({ calendar: "two" }) } })
    t.mock.method(globalThis, "fetch", async () => Response.json(reply))
    const model = new ConfiguredWorkspaceModel({ provider: "deepseek", baseUrl: "https://model.test", model: "test", apiKey: "test" })
    const dedicated = { allowFinish: false, signal: options.signal, tools: declarations([extension]), beforeSend() {} }
    await assert.rejects(model.request({}, dedicated), { reason: "ai_invalid_tool_call" })
    await assert.rejects(model.request({}, { ...dedicated, allowBatch: false }), { reason: "ai_invalid_tool_call" })
    await assert.rejects(model.request({}, { ...dedicated, allowBatch: true }), { reason: "ai_invalid_tool_call" })
    const tools = declarations([{ ...extension, name: "describe_dataset",
        inputSchema: z.strictObject({ tableName: z.string(), sourceId: z.uuid() }) }])
    const reads = ["a", "b"].map(tableName => ({ tableName, sourceId: randomUUID() }))
    for (const [i, call] of calls.entries()) {
        call.function = { name: "describe_dataset", arguments: JSON.stringify(reads[i]) }
    }
    assert.deepEqual(await model.request({}, { ...dedicated, tools, allowBatch: true }), {
        kind: "metadata", calls: reads.map(args => ({ kind: "call", tool: "describe_dataset", args })),
    })
})

test("on-demand parameter help preserves nested constraints, references, required and optional keys", () => {
    const doc = parameterHelp({ type: "object", additionalProperties: false, required: ["values"], properties: {
        values: { type: "array", minItems: 1, items: { $ref: "#/definitions/field" } },
        note: { type: "string", maxLength: 80, description: "说明" },
    }, definitions: { field: { type: "string", enum: ["a", "b"] } } })
    assert.deepEqual(doc.parameters, {
        values: { schema: ["#field"], minItems: 1 },
        "note?": { schema: "string", maxLength: 80, description: "说明" },
    })
    assert.deepEqual(doc.definitions, { field: { enum: ["a", "b"] } })
})
