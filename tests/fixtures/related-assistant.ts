import { finishDraft, toolCall, type MockContext } from "./assistant-input.js"

export const rowsPrompt = "按会员查看成功流水，state=PAID"
export const mixedPrompt = "查会员、改备注、导出名单、申请退款"

export function rowsProposal(datasourceId: string, relationId: string) {
    return {
        version: 2, title: "会员与流水",
        queries: [
            { id: "people", datasourceId, sql: "SELECT id, nickname FROM members ORDER BY id", limit: 2 },
            { id: "transactions", datasourceId, limit: 2, inputs:["state"],
                sql: "SELECT id, amount FROM payments WHERE state = :state ORDER BY id DESC", parameters: { state: "PAID" } },
        ],
        components: [
            { id: "members", type: "table", queryId: "people", title: "会员列表",
                controls: [{ id: "nickname", field: "nickname", label: "会员昵称", operator: "contains", valueType: "text" }] },
            { id: "payments", type: "table", queryId: "transactions", title: "成功流水", rowsFrom: { componentId: "members", relationId } },
        ],
    }
}

type Input = MockContext & { instruction: string; sources: { id: string; name: string }[] }

export function relatedStep(context: Input) {
    const { instruction, results } = context
    const source = context.sources.find(({ name }) => name === "关联验收库")
    const rebind = instruction === "按最新关系重新绑定到推荐人"
    if (!source || (!rebind && ![rowsPrompt, mixedPrompt].includes(instruction))) return
    if (/小林|小周|mappingFingerprint/.test(JSON.stringify(context))) throw new Error("Unexpected private data in model context")
    const sourceId = source.id
    const last = results.at(-1)
    if (!last && rebind) return toolCall("describe_workspace", {})
    if (!last) return toolCall("list_workspace_capabilities", { category: "action", sourceId })
    if (last.tool === "propose_workspace") {
        if (instruction === mixedPrompt) return { kind: "finish", blocks: [
            { kind: "text", text: "可以查看会员。修改备注、导出名单和申请退款均未开放。", refs: [results[0]!.ref] },
            { kind: "draft", ref: last.ref },
        ] }
        return finishDraft(last.ref)
    }
    if (results.length === 1) return toolCall("describe_dataset", { sourceId, tableName: "members" })
    if (instruction === mixedPrompt) {
        const { queries, components } = rowsProposal(sourceId, "")
        return toolCall("propose_workspace", { mode: "create", presentation: "live", followUp: true, candidate: {
            version: 2, title: "会员查询", queries: queries.slice(0, 1), components: components.slice(0, 1),
        } })
    }
    if (results.length === 2) return toolCall("describe_dataset", { sourceId, tableName: "payments" })
    if (rebind) {
        const candidate = results[0]!.data as ReturnType<typeof rowsProposal>
        return toolCall("propose_workspace", { mode: "replace", presentation: "live", candidate: {
            ...candidate, queries: candidate.queries.map(({ id }) => ({ id })),
        } })
    }
    const { relations } = last.data as { relations: { id: string; source: string }[] }
    const relation = relations.find(({ source }) => source === "user") ?? relations[0]!
    return toolCall("propose_workspace", { mode: "create", presentation: "live", candidate: rowsProposal(sourceId, relation.id) })
}
