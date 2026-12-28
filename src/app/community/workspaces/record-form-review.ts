import type { RecordForm } from "@shared/schemas/database"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { changedRecordForms } from "@shared/workspace-binding-changes"

const entries = {
    row: "逐条编辑（仅单条）",
    toolbar: "工具栏编辑（可批量）",
    both: "逐条和工具栏编辑（可批量）",
}
const inputs = { text: "文本", textarea: "多行", date: "日期", number: "数字", boolean: "是非" }

function describe(form: RecordForm) {
    const operations = []
    if (form.operations.includes("insert")) {
        operations.push(form.standalone === "button" ? "独立新增按钮" : form.standalone ? "独立新增表单" : "工具栏新增")
    }
    if (form.updateEntry) operations.push(entries[form.updateEntry])
    if (form.operations.includes("delete")) operations.push("删除选中记录")
    const fields = form.fields.map(({ field, input, label, required }) => {
        const name = label && field !== label ? label + " (" + field + ")" : field
        return name + "（" + inputs[input ?? "text"] + (required ? "，必填" : "") + "）"
    })
    const shared = form.updateEntry && form.operations.includes("insert")
    return operations.join("、") + "，主键 " + form.keyField +
        (fields.length ? (shared ? "，新增与编辑共用字段（主键不可修改）" : "，字段 ") + fields.join("、") : "")
}

// A replacement query can retarget an unchanged form. Never print SQL, parameters or row values here.
export function recordFormChanges(before: WorkspaceDocument, after: WorkspaceDocument, names: ReadonlyMap<string, string>) {
    const changes: string[] = []
    for (const { prior, next, sameQuery } of changedRecordForms(before, after)) {
        const summary = (item: typeof next) => {
            if (!item?.query) return "无"
            const { datasourceId, table } = item.query
            return (names.get(datasourceId) ?? datasourceId) + " / " + table + "，" + describe(item.form)
        }
        const heading = "「" + (next ?? prior)!.title + "」记录操作"
        if (!prior) changes.push("将添加" + heading + "，" + summary(next))
        else if (!next) changes.push("将移除" + heading + "，原设置为 " + summary(prior))
        else changes.push(heading + (sameQuery ? "" : "的查询发生变化，") + "从 " + summary(prior) + " 改为 " + summary(next))
    }
    if (changes.length) changes.push("保存只更新操作配置。实际写入仍需表级授权、预检和逐次确认。")
    return changes
}
