import assert from "node:assert/strict"
import test from "node:test"
import { chartSchema, chartTypeIssue } from "../../shared/schemas/workspace-blocks/chart.js"
import { contractSection, contracts } from "../../server/ai/schemas/capability-contracts.js"
import { deferredRead, metadataRead, TurnReads } from "../../server/ai/turn-reads.js"
import { WorkspaceTools } from "../../server/ai/workspace-tools.js"

const tool = "list_workspace_capabilities"
const options = {
    signal: new AbortController().signal, sources: [],
    getDataset: () => assert.fail("Contract help must not inspect a dataset"),
    recordAction: () => assert.fail("Contract help must not establish action evidence"),
}

function help(contract: string, section?: string) {
    const registry = new WorkspaceTools(options)
    const result = registry.run(tool, { contract, section })
    assert.ok(result.ok, JSON.stringify(result))
    const data = result.data as {
        contract: string; section?: string; parameters: unknown
        guidance?: { constraints: string; synthetic: boolean; example: object }
    }
    assert.equal(data.contract, contract)
    assert.equal(data.section, section)
    assert.ok(data.parameters)
    assert.equal(registry.tools.propose_workspace, undefined)
    return data
}

test("component help focuses a single model property without the rest of its contract", () => {
    const full = help("component.table")
    const controls = help("component.table", "controls")
    const operator = help("component.table", "controls.operator")
    assert.match(JSON.stringify(controls.parameters), /field.*operator/)
    assert.doesNotMatch(JSON.stringify(controls), /recordView|pageFilters|columns|columnsRef/)
    assert.match(JSON.stringify(operator.parameters), /eq/)
    assert.doesNotMatch(JSON.stringify(operator.parameters), /defaultValue|valueType/)
    assert.ok(JSON.stringify(controls).length < JSON.stringify(full).length)
    assert.match(JSON.stringify(help("operation.component.update", "changes.controls").parameters), /null/)
    assert.match(JSON.stringify(help("component.table", "recordView.sections.columns").parameters), /1.*2.*3/)
    assert.match(JSON.stringify(help("query", "inputs").parameters), /原始列名/)
    assert.match(JSON.stringify(help("layout", "children").parameters), /componentId/)
})

test("illustrative components and edits pass the actual public input contracts and chart combinations", () => {
    for (const contract of ["component.table", "component.metric", "component.count", "component.detail", "component.chart", "layout"]) {
        const { guidance } = help(contract)
        assert.ok(guidance?.synthetic)
        contracts.get(contract)!.parse(guidance.example)
        if (contract === "layout") continue
        const filter = help(contract, "pageFilters").guidance
        assert.ok(filter?.synthetic)
        contracts.get(contract)!.parse(filter.example)
    }
    for (const [contract, sections] of [
        ["component.table", ["controls", "pageFilters", "columns", "recordView"]],
        ["component.chart", ["chartType", "series", "splitBy", "appearance", "time", "analysis"]],
    ] as const) {
        for (const section of sections) {
            const { guidance } = help(contract, section)
            assert.ok(guidance?.constraints && guidance.synthetic)
            assert.ok(Object.hasOwn(guidance.example, section))
            contracts.get(contract)!.parse(guidance.example)
            if (contract === "component.chart") assert.equal(chartTypeIssue(chartSchema.parse(guidance.example)), undefined)
            const edit = help("operation.component.update", "changes." + section).guidance
            assert.ok(edit?.synthetic)
            contracts.get("operation.component.update")!.parse(edit.example)
            const add = help("operation.component.add", "component." + section).guidance
            assert.ok(add?.synthetic)
            contracts.get("operation.component.add")!.parse(add.example)
        }
    }
    const columns = help("operation.component.update", "changes.columns").guidance
    assert.ok(columns)
    contracts.get("operation.component.update")!.parse(columns.example)
    assert.equal(contracts.has("operation.table.columns"), false)
    assert.match(columns.constraints, /至少指定一个展示属性/)
    assert.match(help("component.chart", "analysis.comparison").guidance!.constraints, /time\.range/)
    assert.match(help("component.chart", "series.field").guidance!.constraints, /互不重复/)
})

test("only diagnostics can fall back to an unambiguous parent, never to an arbitrary record key", () => {
    assert.equal(contractSection("component.table", ["controls", 0, "operator"]), "controls.operator")
    assert.equal(contractSection("operation.component.update", ["changes", "columns", 1, "unknown"]), "changes.columns")
    assert.equal(contractSection("component.table", ["recordView", "kind"]), "recordView")
    assert.equal(contractSection("query", ["parameters", "private_key"]), "parameters")
    assert.equal(contractSection("layout", ["children", 0, "children"]), "children")
    assert.equal(contractSection("component.table", ["private_key"]), undefined)
    assert.equal(contractSection("private_key", ["columns"]), undefined)
    const registry = new WorkspaceTools(options)
    for (const args of [
        { contract: "operation.component.update", section: "private_key" },
        { section: "columns" }, { contract: "component.chart", section: "controls" },
        { contract: "component.table", section: "recordView.kind" }, { contract: "query", section: "parameters.private_key" },
        { contract: "component.table", section: "__proto__" }, { contract: "layout", section: "children.children" },
        { contract: "component.table", section: "controls.0.field" }, { contract: "component.table", section: "" },
        { contract: "component.table", section: "columns", category: "private_key" },
    ]) {
        const result = registry.run(tool, args)
        assert.ok(!result.ok && result.code === "invalid_input")
        assert.doesNotMatch(JSON.stringify(result), /private_key|__proto__/)
        if (!("category" in args)) {
            assert.deepEqual(result.validation?.[0]?.path, ["section"])
            const reason = result.validation[0]!.reason
            assert.match(reason, /上一级/)
            if (!args.contract) assert.match(reason, /缺少.*contract/)
            if (args.section === "controls.0.field") assert.match(reason, /下标.*controls/)
            if (args.section === "recordView.kind") assert.match(reason, /多种定义.*recordView/)
            if (args.section === "controls") assert.match(reason, /未知属性.*chartType/)
            if (args.contract === "operation.component.update") {
                assert.match(reason, /componentId.*changes/)
                contracts.get(args.contract)!.parse({type:"component.update",componentId:"list",changes:{rowDetail:{}}})
            }
        }
        assert.throws(() => metadataRead(tool, args))
    }
})

test("whole and nested contracts keep separate cached results and safe recall markers", () => {
    const contract = "component.table"
    const args = { contract, section: "controls" }
    const reads = new TurnReads()
    const read = metadataRead(tool, args)!
    const data = help(contract, args.section)
    reads.record(read, "r1", undefined, data)
    assert.equal(reads.find(metadataRead(tool, args))?.ref, "r1")
    for (const section of [undefined, "columns", "controls.operator"])
        assert.equal(reads.find(metadataRead(tool, { contract, section })), undefined)
    assert.deepEqual(deferredRead({ ref: "r1", tool, data }), { ref: "r1", tool, data: { deferred: true, ...args } })
    const redacted = deferredRead({ ref: "r2", tool, data: { ...data, section: "private_key" } })
    assert.deepEqual(redacted.data, { deferred: true, contract })
})
