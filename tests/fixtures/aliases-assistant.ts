import assert from "node:assert/strict"
import { readProposal, toolCall, type MockContext } from "./assistant-input.js"

type Input = MockContext & {
    sources: { id: string }[]
    revision?: number
    validation?: { code: string; path: (string | number)[]; reason: string; stage?: string; constraint?: { outputField?: string } }[]
}

export function aliasesStep(context: Input) {
    assert.doesNotMatch(JSON.stringify(context), /Alpha|Beta|Gamma/)
    const sourceId = context.sources[0]!.id
    if (!context.results.some(item => item.tool === "describe_dataset")) {
        return toolCall("describe_dataset", { sourceId, tableName: "records" })
    }
    // The second proposal removes only the rejected alias. The non-projected
    // physical column remains available as an explicit filter input.
    const inputs = ["display_name", "status"]
    if (context.validation) {
        assert.equal(context.revision, 1)
        const issue = context.validation[0]!
        assert.partialDeepStrictEqual(issue, {
            code: "query_input_alias", stage: "binding", path: ["candidate", "queries", 0, "inputs", 0],
            constraint: { outputField: "display_name" },
        })
        assert.match(issue.reason, /inputs/)
        assert.match(issue.reason, /输出/)
        inputs.shift()
    }
    return readProposal(sourceId, "SELECT id, name AS display_name FROM records ORDER BY id", [{
        id: "list", title: "记录列表", type: "table", queryId: "q", controls: [
            { field: "display_name", label: "搜索名称", operator: "contains" },
            { field: "status", label: "记录状态", operator: "eq" },
        ],
    }], { inputs })
}
