import { memo, useState } from "react"
import { displayScaleUnits, supportsDisplayScale, type BusinessRule } from "@shared/schemas/source-semantics"
import { aggregateLabels, describeFilters } from "@/components/workspace-blocks/shared/query-description"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { selectStyle, type TableSettings } from "./source-settings-types"
import { MetricRuleFields } from "./metric-rule-fields"
import { changeDisplayScale, editRule, emptyRule, fieldsAvailable, readRule, type RuleForm } from "./source-rule-form"

export type { RuleForm }

type Props = Pick<TableSettings, "table" | "current" | "change"> & {
    semantics: TableSettings["preferences"]["semantics"]
    draft?: RuleForm
    onDraft: (input?: RuleForm) => void
}

function useRuleDraft({ table, semantics, change, draft = emptyRule, onDraft }: Props) {
    const [error, setError] = useState("")
    const setDraft = (input: RuleForm) => {
        setError("")
        onDraft(Object.values(input).some(Boolean) ? input : undefined)
    }
    const rules = semantics ?? []
    const set = (semantics: BusinessRule[]) => change(previous => ({ ...previous, semantics }))
    const visible = rules.filter(rule => rule.table === table.name)
    function submit() {
        try {
            const rule = readRule(table, draft, visible)
            set([...rules.filter(r => r.id !== draft.id), rule])
            setDraft(emptyRule)
        } catch (reason) {
            setError(reason instanceof Error ? reason.message : "请核对业务规则。")
        }
    }
    return { draft, setDraft, error, rules, set, visible, submit }
}

const scaleLabels = { cents: "分转元", wan: "元转万元" }

function RuleSummary({ rule }: { rule: BusinessRule }) {
    const { metric, unit, aliases, timeZone, dictionary, displayScale } = rule
    const details = [aliases && "别名 " + aliases.join("、"), unit && "单位 " + unit,
        displayScale && "显示 " + scaleLabels[displayScale], timeZone && "时区 " + timeZone]
    return <>
        {rule.description && <p>{rule.description}</p>}
        {details.some(Boolean) && <p className="text-xs text-muted-foreground">{details.filter(Boolean).join(" · ")}</p>}
        {metric && <p className="text-xs text-muted-foreground">
            指标 · {aggregateLabels[metric.fn]}{metric.timeField && " · 时间趋势 " + metric.timeField}
            {!!metric.filters.length && " · " + describeFilters(metric.filters)}
        </p>}
        {!!dictionary?.length && <p className="text-xs text-muted-foreground">
            字典 {dictionary.map(item => item.value + " = " + item.label).join("，")}
        </p>}
    </>
}

type DraftSettings = Pick<ReturnType<typeof useRuleDraft>, "draft" | "setDraft">

function RuleBinding({ table, draft, setDraft }: DraftSettings & Pick<TableSettings, "table">) {
    const field = table.columns.find(c => c.name === draft.field)
    const scalable = supportsDisplayScale(field?.type, draft.metric?.fn)
    const showScale = scalable || !!draft.displayScale
    const incompatible = !!(draft.timeZone.trim() || draft.dictionary.trim())
    return <>
        <div className={"grid min-w-0 gap-3 " + (showScale ? "sm:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-3")}>
            <label className="grid min-w-0 gap-1">适用字段
                <select className={selectStyle} value={draft.field} onChange={e => setDraft({
                    ...draft, field: e.target.value, unit: "", displayScale: undefined, dictionary: "", timeZone: "",
                    metric: e.target.value ? draft.metric : undefined,
                })}>
                    <option value="">整张表</option>
                    {draft.field && !field && <option disabled value={draft.field}>{draft.field}（已失效）</option>}
                    {table.columns.map(c => <option key={c.name}>{c.name}</option>)}
                </select>
            </label>
            <label className="grid min-w-0 gap-1">业务术语
                <Input placeholder="例如，实际支付金额" value={draft.label} maxLength={100} onChange={e => setDraft({ ...draft, label: e.target.value })} />
            </label>
            {draft.field && <label className="grid min-w-0 gap-1">单位
                <Input placeholder={draft.displayScale ? displayScaleUnits[draft.displayScale] : "原值单位，例如，分"}
                    value={draft.unit} maxLength={32} readOnly={!!draft.displayScale}
                    onChange={e => setDraft({ ...draft, unit: e.target.value })} />
            </label>}
            {showScale && <label className="grid min-w-0 gap-1">金额换算
                <select className={selectStyle} value={draft.displayScale ?? ""} disabled={incompatible && !draft.displayScale}
                    onChange={e => {
                        const choice = e.target.value
                        setDraft(changeDisplayScale(draft, choice === "cents" || choice === "wan" ? choice : undefined))
                    }}>
                    <option value="">不换算</option>
                    {Object.entries(scaleLabels).map(([scale, label]) =>
                        <option key={scale} value={scale} disabled={!scalable}>{label}</option>)}
                </select>
            </label>}
        </div>
        {showScale && <p className="text-xs leading-5 text-muted-foreground">
            {!scalable ? "字段类型已变化，请取消换算或重新选择数值字段。" : incompatible ?
                "金额换算不能与枚举字典或业务时区同时使用。" :
                "单位指原值单位。确认并保存规则后，可在工作台应用换算。查询和筛选仍使用原值。"}
        </p>}
    </>
}

function RuleOptions({ draft, setDraft }: DraftSettings) {
    const [open, setOpen] = useState(!!(draft.aliases || draft.timeZone))
    const showZone = draft.field && !draft.displayScale
    return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer text-xs text-muted-foreground">{showZone ? "别名与业务时区" : "业务别名"}（可选）</summary>
        <div className="mt-2 grid min-w-0 items-start gap-3 sm:grid-cols-2">
            <label className="grid min-w-0 gap-1">别名
                <Textarea rows={2} placeholder="每行一个别名，最多 12 个" value={draft.aliases}
                    onChange={e => setDraft({ ...draft, aliases: e.target.value })} />
            </label>
            {showZone && <div className="grid min-w-0 gap-1">
                <label className="grid min-w-0 gap-1">业务时区
                    <Input placeholder="例如 Asia/Shanghai" value={draft.timeZone}
                        onChange={e => setDraft({ ...draft, timeZone: e.target.value })} />
                </label>
                <p className="text-xs leading-5 text-muted-foreground">
                    工作台可按 Asia/Shanghai 或 UTC 显示带时区的时间。其他时区仅作说明，查询时不会自动换算。
                </p>
            </div>}
        </div>
    </details>
}

export const SourceRules = memo(function SourceRules(props: Props) {
    const { table, current } = props
    const { draft, setDraft, error, rules, set, visible, submit } = useRuleDraft(props)
    const incomplete = !table.fingerprint || !!current.warnings.length
    return <div className="space-y-3 text-sm">
        <p className="text-xs leading-5 text-muted-foreground">确认并保存后，AI 可使用授权范围内的业务规则。选择字段和聚合方式后，工作台可复用该指标。请勿填写个人信息、凭证或记录样本。</p>
        {incomplete && <p className="text-xs text-warning">结构不完整，规则暂不可用。请刷新结构后再保存或确认。</p>}
        {visible.map(r => {
            const stale = r.fingerprint !== table.fingerprint || !fieldsAvailable(table, r)
            return <div key={r.id} className="space-y-1 rounded-md bg-muted/60 p-3 wrap-anywhere">
                <div className="flex flex-wrap items-center gap-2">
                    <strong>{r.label}</strong><span>{r.field ?? "整张表"}</span>
                    {incomplete || stale
                        ? <span className="text-xs text-warning">{incomplete ? "暂不可用" : "结构已变化，规则失效。请编辑后重新确认。"}</span>
                        : <span className="text-xs text-muted-foreground">{r.status === "confirmed" ? "已确认" : "待确认"}</span>}
                </div>
                <RuleSummary rule={r} />
                <div className="flex flex-wrap gap-1">
                    {!incomplete && !stale && r.status !== "confirmed" && <Button size="sm" onClick={() =>
                        set(rules.map(item => item.id === r.id ? { ...r, status: "confirmed" } : item))}>确认规则</Button>}
                    <Button size="sm" variant="outline" onClick={() => setDraft(editRule(r))}>编辑规则</Button>
                    <Button size="sm" variant="ghost" onClick={() => {
                        if (draft.id === r.id) setDraft(emptyRule)
                        set(rules.filter(item => item.id !== r.id))
                    }}>删除规则</Button>
                </div>
            </div>
        })}
        <RuleBinding table={table} draft={draft} setDraft={setDraft} />
        <label className="grid gap-1">业务说明
            <Textarea placeholder="说明术语的含义、统计口径或例外情况" maxLength={600} value={draft.description}
                onChange={e => setDraft({ ...draft, description: e.target.value })} />
        </label>
        <RuleOptions key={draft.id} draft={draft} setDraft={setDraft} />
        {draft.field && <MetricRuleFields columns={table.columns} metric={draft.metric} update={metric =>
            setDraft({ ...draft, metric, displayScale: metric?.fn === "count" || metric?.fn === "countDistinct" ? undefined : draft.displayScale })} />}
        {draft.metric && draft.dictionary.trim() && <p className="text-xs text-warning">保存为指标会移除原枚举字典。</p>}
        {draft.id && <p className="text-xs text-muted-foreground">修改后需重新确认。停用或更改指标会影响引用它的工作台。</p>}
        {draft.field && !draft.metric && !draft.displayScale && <label className="grid gap-1">枚举字典
            <Textarea placeholder={'可选，每行写一个原值=含义，含等号的原值如 "state=paid"=已支付'} value={draft.dictionary}
                onChange={e => setDraft({ ...draft, dictionary: e.target.value })} />
        </label>}
        {error && <p role="alert" className="text-destructive">{error}</p>}
        <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={incomplete} onClick={submit}>
                {draft.id ? "保存规则" : "添加建议"}
            </Button>
            {draft.id && <Button size="sm" variant="ghost" onClick={() => setDraft(emptyRule)}>取消编辑</Button>}
        </div>
        {!!current.ruleHistory?.length && <details>
            <summary className="cursor-pointer">规则历史</summary>
            <p className="my-2 text-xs text-muted-foreground">恢复只替换当前表的规则。先核对内容，再确认和保存。</p>
            {current.ruleHistory.map(entry => {
                const prior = entry.semantics.filter(r => r.table === table.name)
                return <div className="space-y-1 border-t py-2 wrap-anywhere" key={entry.revision}>
                    {prior.map(r => <div key={r.id}>{r.field ?? "整张表"} · {r.label}<RuleSummary rule={r} /></div>)}
                    <Button size="sm" variant="outline" disabled={incomplete || !prior.length || prior.some(r => !fieldsAvailable(table, r))}
                        onClick={() => set([...rules.filter(r => r.table !== table.name), ...prior.map(r =>
                            ({ ...r, status: "suggestion" as const, fingerprint: table.fingerprint! }))])}>
                        恢复第 {entry.revision} 版到草稿
                    </Button>
                </div>
            })}
        </details>}
    </div>
})
