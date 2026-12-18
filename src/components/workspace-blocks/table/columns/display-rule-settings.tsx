import { useRef, useState } from "react"
import { Pencil, Trash2 } from "lucide-react"
import { planKey } from "@shared/display-plan/document"
import { changeDisplayPlan } from "@shared/display-plan/edit"
import { displayLimits, type DisplayPlan, type DisplayRule } from "@shared/schemas/workspace-blocks/display-plan"
import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import { createClientId } from "@shared/client-id"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"
import type { BlockResult } from "../../shared/types"
import { describeCondition, operators, proposeDisplayRule, ruleForm, type RuleForm } from "./display-rule-form"
import { previewDisplayRules } from "./display-rule-preview"
import { DisplayFormulaEditor } from "./display-formula-editor"
import type { DisplayFormulaTools } from "./display-formula-types"

type Settings = {
    column: WorkspaceTableColumn
    columns: readonly WorkspaceTableColumn[]
    query: WorkspaceQuery
    result: BlockResult
    formula?: DisplayFormulaTools
    onApply: (plan: DisplayPlan | undefined) => void
}

function useRuleDraft({ column, columns, query, result, formula, onApply }: Settings) {
    const plan = column.displayPlan
    const rules = plan?.rules ?? []
    const [newId] = useState(createClientId)
    const [editing, setEditing] = useState<DisplayRule>()
    const [advanced, setAdvanced] = useState(false)
    // Text survives mode switches. A successful check belongs only to its mounted editor.
    const [formulaDraft, setFormulaDraft] = useState<string>()
    const [form, setForm] = useState(() => ruleForm())
    const [message, setMessage] = useState("")
    const expectedInput = useRef<HTMLInputElement>(null)
    const valueInput = useRef<HTMLInputElement>(null)
    const full = !editing && rules.length >= displayLimits.rules
    const proposal = proposeDisplayRule(plan, form, editing?.id ?? newId, !!editing)
    const candidate = "plan" in proposal ? proposal : undefined
    const tools = advanced && !full ? formula : undefined
    const preview = tools ? {} : previewDisplayRules(columns, candidate ? { ...column, displayPlan: candidate.plan } : column,
        query, result, candidate?.rule)

    function edit(rule?: DisplayRule) {
        if (rule && rule.id === editing?.id) return
        setFormulaDraft(undefined)
        setAdvanced(false)
        setEditing(rule)
        setForm(ruleForm(rule))
        setMessage("")
    }

    function change(patch: Partial<RuleForm>) {
        setForm({ ...form, ...patch })
        setMessage("")
    }

    function apply() {
        if ("error" in proposal) {
            setMessage(proposal.error)
            if (proposal.focus === "expected") expectedInput.current?.focus()
            if (proposal.focus === "value") valueInput.current?.focus()
            return
        }
        if (!preview.error) onApply(proposal.plan)
    }

    function remove(id: string) {
        const next = changeDisplayPlan(plan, { kind: "remove", id })
        if (next) {
            const remaining = previewDisplayRules(columns, { ...column, displayPlan: next }, query, result)
            if (remaining.error) return setMessage(remaining.error)
        }
        onApply(next)
    }

    function setMode(advanced: boolean) {
        setAdvanced(advanced)
        setMessage("")
    }

    return {
        rules, editing, edit, remove, apply, message, setMode, full, preview, candidate,
        inputs: { form, change, expectedInput, valueInput },
        advanced: {
            tools, draft: formulaDraft, onDraftChange: setFormulaDraft,
            initial: candidate?.rule ?? editing, targetId: editing?.id ?? newId, replacing: !!editing,
        },
    }
}

function RuleInputs({ form, change, expectedInput, valueInput }: ReturnType<typeof useRuleDraft>["inputs"]) {
    return (
        <>
            {form.preserved ? <p>保留原有复杂条件，此处仅修改显示结果。</p> : (
                <>
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <NativeSelect size="sm" aria-label="显示条件" value={form.op}
                            onChange={(event) => change({ op: event.target.value as RuleForm["op"] })}>
                            {Object.entries(operators).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
                        </NativeSelect>
                        {form.op !== "isEmpty" && (
                            <Input ref={expectedInput} aria-label="匹配内容" className="h-7 flex-[1_1_8rem]" maxLength={512}
                                placeholder={form.op === "email" ? "如 example.com" : "输入匹配内容"} value={form.expected}
                                onChange={(event) => change({ expected: event.target.value })} />
                        )}
                    </div>
                    {form.op === "email" ? <p className="text-muted-foreground">仅匹配完整域名，不含 @，忽略英文大小写。</p>
                        : form.op !== "isEmpty" && (
                            <label className="flex items-center gap-1.5 text-muted-foreground">
                                <Checkbox checked={form.insensitive} onCheckedChange={(checked) => change({ insensitive: checked })} />
                                忽略英文大小写
                            </label>
                        )}
                </>
            )}
            <label className="flex min-w-0 items-center gap-2">
                <span className="shrink-0">显示为</span>
                <Input ref={valueInput} aria-label="显示结果" className="h-7" placeholder="如 - 或 暂无" maxLength={512}
                    value={form.value} onChange={(event) => change({ value: event.target.value })} />
            </label>
        </>
    )
}

function RuleEditor(props: Settings) {
    const { column, columns, query, result, formula, onApply } = props
    const { rules, editing, edit, remove, apply, message, setMode, full, preview, candidate, inputs, advanced } = useRuleDraft(props)
    const { tools } = advanced
    return (
        <div className="mt-1 grid min-w-0 gap-2 leading-relaxed">
            <p className="text-muted-foreground">仅影响本表显示与复制，详情、查询和已授权导出仍用原值。</p>
            {rules.length > 0 && (
                <div className="min-w-0">
                    <p>按顺序使用第一条匹配的规则</p>
                    <ol className="divide-y">
                        {rules.map((rule, i) => (
                            <li key={rule.id} className="flex min-w-0 items-center gap-1 py-1">
                                <div className="min-w-0 flex-1 wrap-anywhere">
                                    <p className="whitespace-pre-wrap">{i + 1}. {describeCondition(rule.when)} → {rule.then.value}</p>
                                    {preview.counts && !candidate && <p className="text-muted-foreground">当前页命中 {preview.counts.get(rule.id) ?? 0} 条</p>}
                                </div>
                                <Button type="button" size="icon-sm" variant="ghost" aria-label={"修改第 " + (i + 1) + " 条显示规则"}
                                    aria-pressed={editing?.id === rule.id} onClick={() => edit(rule)}><Pencil /></Button>
                                <Button type="button" size="icon-sm" variant="ghost" aria-label={"删除第 " + (i + 1) + " 条显示规则"}
                                    onClick={() => remove(rule.id)}><Trash2 /></Button>
                            </li>
                        ))}
                    </ol>
                </div>
            )}
            {editing && <p className="font-medium">修改第 {rules.findIndex((rule) => rule.id === editing.id) + 1} 条显示规则</p>}
            {!full && formula && (
                <div className="flex items-center gap-1">
                    <Button type="button" size="xs" variant={!tools ? "secondary" : "ghost"} aria-pressed={!tools}
                        onClick={() => setMode(false)}>普通条件</Button>
                    <Button type="button" size="xs" variant={tools ? "secondary" : "ghost"} aria-pressed={!!tools}
                        onClick={() => setMode(true)}>高级公式</Button>
                </div>
            )}
            {full ? <p>此列已有 {displayLimits.rules} 条规则，请先修改或删除已有规则。</p> : tools ? (
                <DisplayFormulaEditor {...advanced} column={column} columns={columns} query={query}
                    result={result} tools={tools} onApply={onApply} />
            ) : (
                <RuleInputs {...inputs} />
            )}
            {!tools && <div role="status" className="text-muted-foreground">
                {candidate && preview.counts && <p>当前页预计命中 {preview.counts.get(candidate.rule.id) ?? 0} 条</p>}
                {preview.hint && <p>{preview.hint}</p>}
            </div>}
            {(message || preview.error) && <p role="alert" className="text-destructive">{message || preview.error}</p>}
            {!full && <div className="flex flex-wrap gap-2">
                {editing && <Button type="button" size="sm" variant="ghost" onClick={() => edit()}>取消修改</Button>}
                {!tools && <Button type="button" size="sm" className="flex-1" disabled={!!candidate && !!preview.error} onClick={apply}>应用显示规则</Button>}
            </div>}
        </div>
    )
}

export function DisplayRuleSettings(props: Settings) {
    const [opened, setOpened] = useState(false)
    const plan = props.column.displayPlan
    return (
        <details className="min-w-0 border-y py-1.5" onToggle={(event) => { if (event.currentTarget.open) setOpened(true) }}>
            <summary className="cursor-pointer py-1 font-medium">
                <span>满足条件时显示</span>
                {plan && <span className="ml-2 font-normal text-muted-foreground">{plan.rules.length} 条</span>}
            </summary>
            {opened && <RuleEditor key={planKey(plan)} {...props} />}
        </details>
    )
}
