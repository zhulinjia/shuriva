import type { ApiOperation } from "@shared/schemas/api-source"

// Discovery is additive. Never infer permissions from a sample or move a policy between response nodes.
export function discoveredFields(op: ApiOperation, found: Pick<ApiOperation, "result" | "fields">):
    { message: string; change?: Partial<ApiOperation> } {
    if (op.fields.length && op.result.join(".") !== found.result.join(".")) {
        return { message: "返回节点不同，请先核对返回数据路径及原字段权限。" }
    }
    const paths = new Set(op.fields.map(f => f.path.join(".")))
    const keys = new Set(op.fields.map(f => f.key))
    const extra = found.fields.filter(f => !paths.has(f.path.join(".")))
    if (!extra.length) return { message: "没有新字段，保留现有配置。" }
    if (extra.some(f => keys.has(f.key)) || extra.length + op.fields.length > 100) {
        return { message: "新字段与已有名称冲突或合计超过 100 个，请手动添加。" }
    }
    const fields = [...op.fields, ...extra.map(f => ({ ...f, ai: false, mask: !!op.fields.length }))]
    return {
        change: { fields, result: found.result, enabled: false, ai: false, automatic: false },
        message: `将保留已有字段，新增 ${extra.length} 个字段${op.fields.length ? "（默认脱敏）" : ""}。请核对后重新开启接口、AI 和自动读取。`,
    }
}
