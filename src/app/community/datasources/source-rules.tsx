import { useState } from "react"
import { businessRuleSchema, type BusinessRule } from "@shared/schemas/source-semantics"
import { aggregateLabels, describeFilters } from "@/components/workspace-blocks/shared/query-description"
import { createClientId } from "@/lib/client-id"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { selectStyle, type TableSettings } from "./source-settings-types"
import { editMetric, readMetric, type MetricDraft } from "./metric-rule"
import { MetricRuleFields } from "./metric-rule-fields"

export type RuleForm = { id?: string; field: string; label: string; description: string; unit: string; dictionary: string; metric?: MetricDraft }
const empty: RuleForm = { field: "", label: "", description: "", unit: "", dictionary: "" }

type Props = TableSettings & {
    draft?: RuleForm
    onDraft: (input?: RuleForm) => void
}

function useRuleDraft({ table, preferences, change, draft = empty, onDraft }: Props) {
    const setDraft = (input: RuleForm) => onDraft(Object.values(input).some(Boolean) ? input : undefined)
    const [error, setError] = useState("")
    const rules = preferences.semantics ?? []
    const set = (semantics: BusinessRule[]) => change(previous => ({ ...previous, semantics }))
    const visible = rules.filter(rule => rule.table === table.name)
    const edit = (r: BusinessRule) => {
        setError("")
        setDraft({ ...r, field: r.field ?? "", unit: r.unit ?? "", metric: r.metric && editMetric(r.metric),
            dictionary: r.dictionary?.map(entry => entry.value + "=" + entry.label).join("\n") ?? "" })
    }
    function submit() {
        const pairs = draft.dictionary.split("\n").map(s => s.trim()).filter(Boolean)
        let metric
        try {
            metric = draft.metric && readMetric(table, draft.field, draft.metric)
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "请核对指标配置。")
            return
        }
        const result = businessRuleSchema.safeParse({
            id: draft.id ?? createClientId(), table: table.name, field: draft.field || undefined, metric,
            label: draft.label, description: draft.description, fingerprint: table.fingerprint, status: "suggestion",
            unit: draft.field && draft.unit.trim() || undefined,
            dictionary: draft.field && !metric && pairs.length ? pairs.map(line => {
                const [value, ...label] = line.split("=")
                return { value: value?.trim(), label: label.join("=").trim() }
            }) : undefined,
        })
        if (!result.success || visible.some(r => r.id !== result.data.id && r.label === result.data.label && r.field === result.data.field)) {
            setError(metric ? "请核对业务术语、指标条件和单位，术语不能为空或重复。" :
                "请检查术语是否为空或重复。字典每行写一个“原值=含义”，原值不能重复。")
            return
        }
        set([...rules.filter(r => r.id !== draft.id), result.data])
        setDraft(empty)
        setError("")
    }
    return { draft, setDraft, error, setError, rules, set, visible, edit, submit }
}

function MetricSummary({ rule }: { rule: BusinessRule }) {
    const { metric } = rule
    return metric && <span className="block text-xs text-muted-foreground">
        指标 · {aggregateLabels[metric.fn]}{metric.timeField && " · 按日趋势 " + metric.timeField}
        {!!metric.filters.length && " · " + describeFilters(metric.filters)}
    </span>
}

export function SourceRules(props: Props) {
    const { table, current } = props
    const { draft, setDraft, error, setError, rules, set, visible, edit, submit } = useRuleDraft(props)
    return <div className="space-y-3 text-sm">
        <p className="text-xs leading-5 text-muted-foreground">确认并保存后，AI 可使用授权范围内的业务规则。选择字段和聚合方式后，工作台可复用该指标。请勿填写个人信息、凭证或记录样本。</p>
        {visible.map(r => {
            const stale = r.fingerprint !== table.fingerprint || !!current.warnings.length
            return <div key={r.id} className="space-y-1 rounded-md bg-muted/60 p-3 wrap-anywhere">
                <div className="flex flex-wrap items-center gap-2">
                    <strong>{r.label}</strong><span>{r.field ?? "整张表"} {r.unit}</span>
                    <span className="text-xs text-muted-foreground">{stale ? "结构已变化，请重新核对" : r.status === "confirmed" ? "已确认" : "待确认"}</span>
                </div>
                <p>{r.description}</p>
                <MetricSummary rule={r} />
                {r.dictionary && <p>{r.dictionary.map(item => item.value + " = " + item.label).join("，")}</p>}
                <div className="flex flex-wrap gap-1">
                    {!stale && r.status !== "confirmed" && <Button size="sm" onClick={() =>
                        set(rules.map(item => item.id === r.id ? { ...r, status: "confirmed" } : item))}>确认规则</Button>}
                    <Button size="sm" variant="outline" onClick={() => edit(r)}>编辑规则</Button>
                    <Button size="sm" variant="ghost" onClick={() => {
                        if (draft.id === r.id) setDraft(empty)
                        set(rules.filter(item => item.id !== r.id))
                    }}>删除规则</Button>
                </div>
            </div>
        })}
        <div className="grid min-w-0 gap-3 md:grid-cols-3">
            <label className="grid min-w-0 gap-1">适用字段
                <select className={selectStyle} value={draft.field} onChange={e => setDraft({ ...draft, field: e.target.value, unit: "", dictionary: "",
                    metric: e.target.value ? draft.metric : undefined })}>
                    <option value="">整张表</option>
                    {table.columns.map(c => <option key={c.name}>{c.name}</option>)}
                </select>
            </label>
            <label className="grid min-w-0 gap-1">业务术语
                <Input placeholder="例如，实际支付金额" value={draft.label} maxLength={100} onChange={e => setDraft({ ...draft, label: e.target.value })} />
            </label>
            {draft.field && <label className="grid min-w-0 gap-1">单位
                <Input placeholder="可选，例如，分" value={draft.unit} maxLength={32} onChange={e => setDraft({ ...draft, unit: e.target.value })} />
            </label>}
        </div>
        <label className="grid gap-1">业务说明
            <Textarea placeholder="说明术语的含义、统计口径或例外情况" maxLength={600} value={draft.description}
                onChange={e => setDraft({ ...draft, description: e.target.value })} />
        </label>
        {draft.field && <MetricRuleFields columns={table.columns} metric={draft.metric} update={metric => setDraft({ ...draft, metric })} />}
        {draft.metric && draft.dictionary.trim() && <p className="text-xs text-warning">保存为指标会移除原枚举字典。</p>}
        {draft.id && <p className="text-xs text-muted-foreground">修改后需重新确认。停用或更改指标会影响引用它的工作台。</p>}
        {draft.field && !draft.metric && <label className="grid gap-1">枚举字典
            <Textarea placeholder="可选，每行写一个原值=含义" value={draft.dictionary}
                onChange={e => setDraft({ ...draft, dictionary: e.target.value })} />
        </label>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={!table.fingerprint || !!current.warnings.length} onClick={submit}>
                {draft.id ? "保存规则" : "添加建议"}
            </Button>
            {draft.id && <Button size="sm" variant="ghost" onClick={() => { setDraft(empty); setError("") }}>取消编辑</Button>}
        </div>
        {!!current.ruleHistory?.length && <details>
            <summary className="cursor-pointer">规则历史</summary>
            <p className="my-2 text-xs text-muted-foreground">恢复只替换当前表的规则。先核对内容，再确认和保存。</p>
            {current.ruleHistory.map(entry => {
                const prior = entry.semantics.filter(r => r.table === table.name)
                return <div className="space-y-1 border-t py-2 wrap-anywhere" key={entry.revision}>
                    {prior.map(r => <p key={r.id}>{r.field ?? "全表"} · {r.label} {r.unit}　{r.description}
                        {r.dictionary?.map(d => d.value + "=" + d.label).join("、")}<MetricSummary rule={r} /></p>)}
                    <Button size="sm" variant="outline" disabled={!prior.length || prior.some(r => r.field && !table.columns.some(c => c.name === r.field))}
                        onClick={() => set([...rules.filter(r => r.table !== table.name), ...prior.map(r =>
                            ({ ...r, status: "suggestion" as const, fingerprint: table.fingerprint! }))])}>
                        恢复第 {entry.revision} 版到草稿
                    </Button>
                </div>
            })}
        </details>}
    </div>
}
