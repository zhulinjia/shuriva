import type { DatasourceTable } from "@shared/schemas/datasource-metadata"
import { businessRuleSchema, displayScaleUnits, supportsDisplayScale, type BusinessRule } from "@shared/schemas/source-semantics"
import { createClientId } from "@shared/client-id"
import { editMetric, readMetric, type MetricDraft } from "./metric-rule.js"

export type RuleForm = {
    id?: string
    original?: BusinessRule
    field: string
    label: string
    description: string
    aliases: string
    unit: string
    displayScale?: BusinessRule["displayScale"]
    timeZone: string
    dictionary: string
    metric?: MetricDraft
}

export const emptyRule: RuleForm = { field: "", label: "", description: "", aliases: "", unit: "", timeZone: "", dictionary: "" }

export function editRule(rule: BusinessRule): RuleForm {
    return {
        id: rule.id, original: rule, field: rule.field ?? "", label: rule.label, description: rule.description,
        unit: rule.unit ?? "", displayScale: rule.displayScale, timeZone: rule.timeZone ?? "", aliases: rule.aliases?.join("\n") ?? "",
        dictionary: rule.dictionary?.map(entry => formatPair(entry.value, entry.label)).join("\n") ?? "",
        metric: rule.metric && editMetric(rule.metric),
    }
}

export function changeDisplayScale(draft: RuleForm, displayScale: BusinessRule["displayScale"]): RuleForm {
    return { ...draft, displayScale, unit: displayScale ? displayScaleUnits[displayScale] : draft.unit }
}

export function fieldsAvailable(table: DatasourceTable, rule: BusinessRule) {
    const type = table.columns.find(column => column.name === rule.field)?.type
    if (rule.displayScale && !supportsDisplayScale(type, rule.metric?.fn)) return false
    const fields = [rule.field, rule.metric?.timeField, ...rule.metric?.filters.map(f => f.field) ?? []]
    return fields.every(name => !name || table.columns.some(column => column.name === name))
}

const lines = (text: string) => text.split("\n").map(line => line.trim()).filter(Boolean)

// Simple entries remain readable. Quote ambiguous parts so editing a description
// cannot change an exact-match value containing '=' or boundary whitespace.
function formatPair(value: string, label: string) {
    const encode = (part: string) => /[\r\n=]|^"|^\s|\s$/.test(part) ? JSON.stringify(part) : part
    return encode(value) + "=" + encode(label)
}

function parsePair(line: string) {
    const match = /^("(?:[^"\\]|\\.)*"|[^"=][^=]*?)\s*=\s*(.*)$/.exec(line)
    try {
        if (match) {
            const decode = (part: string): string => part.startsWith('"') ? JSON.parse(part) : part
            return { value: decode(match[1]!), label: decode(match[2]!) }
        }
    } catch {
        // Fail visibly instead of applying a partial mapping.
    }
    throw new Error('字典每行写一个“原值=含义”，含等号或首尾空格的原值请用英文双引号包裹。')
}

export function readRule(table: DatasourceTable, draft: RuleForm, visible: BusinessRule[]) {
    if (draft.original && JSON.stringify(visible.find(rule => rule.id === draft.id)) !== JSON.stringify(draft.original)) {
        throw new Error("原规则已被修改或删除，请先保留输入，再取消编辑并核对最新规则。")
    }
    const field = table.columns.find(column => column.name === draft.field)
    if (draft.field && !field) {
        throw new Error("原字段已不存在，请重新选择适用字段。")
    }
    if (draft.displayScale && !supportsDisplayScale(field?.type, draft.metric?.fn)) {
        throw new Error("金额换算仅支持数值字段和非计数指标，请重新选择或取消换算。")
    }
    const aliases = lines(draft.aliases)
    const metric = draft.metric && readMetric(table, draft.field, draft.metric)
    const pairs = lines(draft.dictionary)
    const result = businessRuleSchema.safeParse({
        id: draft.id ?? createClientId(), table: table.name, field: draft.field || undefined, metric,
        label: draft.label, description: draft.description, fingerprint: table.fingerprint, status: "suggestion",
        aliases: aliases.length ? aliases : undefined,
        unit: draft.field && draft.unit.trim() || undefined,
        displayScale: draft.displayScale,
        timeZone: draft.field && draft.timeZone.trim() || undefined,
        dictionary: draft.field && !metric && pairs.length ? pairs.map(parsePair) : undefined,
    })
    if (!result.success) {
        switch (result.error.issues[0]?.path[0]) {
            case "aliases": throw new Error("最多填写 12 个别名，每个不超过 100 个字符，不能重复或与业务术语相同。")
            case "displayScale": throw new Error(result.error.issues[0].message)
            case "timeZone": throw new Error("请填写有效的时区名称，例如 Asia/Shanghai。")
            case "dictionary": throw new Error("字典每行写一个“原值=含义”，原值不能重复。")
            case "label": throw new Error("请填写业务术语。")
            default: throw new Error("请核对业务术语、指标条件和单位。")
        }
    }
    const rule = result.data
    if (visible.some(r => r.id !== rule.id && r.label === rule.label && r.field === rule.field)) {
        throw new Error("同一范围内的业务术语不能重复。")
    }
    return rule
}
