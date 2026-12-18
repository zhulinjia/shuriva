import { useEffect, useId, useRef, useState } from "react"
import { DISPLAY_FORMULA_BYTES } from "@shared/schemas/display-formula"
import type { DisplayPlan, DisplayRule } from "@shared/schemas/workspace-blocks/display-plan"
import type { WorkspaceQuery, WorkspaceTableColumn } from "@shared/schemas/workspace"
import { Button } from "@/components/ui/button"
import { NativeSelect } from "@/components/ui/native-select"
import { Textarea } from "@/components/ui/textarea"
import type { BlockResult } from "../../shared/types"
import { formulaExamples, formulaFunctions, formulaRange, formulaSource, insertFunction } from "./display-formula-source"
import type { DisplayFormulaTools } from "./display-formula-types"
import { describeCondition, proposeRule } from "./display-rule-form"
import { previewDisplayRules } from "./display-rule-preview"

type Props = {
    column: WorkspaceTableColumn
    columns: readonly WorkspaceTableColumn[]
    query: WorkspaceQuery
    result: BlockResult
    tools: DisplayFormulaTools
    initial?: DisplayRule
    draft?: string
    onDraftChange: (source: string) => void
    targetId: string
    replacing: boolean
    onApply: (plan: DisplayPlan) => void
}
type Check = { pending: true } | { error: string } | { rule: DisplayRule }

function useFormulaInput(tools: DisplayFormulaTools, onDraftChange: Props["onDraftChange"]) {
    const [check, setCheck] = useState<Check>()
    const request = useRef<AbortController | null>(null)
    const input = useRef<HTMLTextAreaElement>(null)
    const hint = useId()
    useEffect(() => () => request.current?.abort(), [])

    function change(next: string) {
        request.current?.abort()
        setCheck(undefined)
        onDraftChange(next)
    }

    function selectTemplate(index: number) {
        const template = tools.templates[index]
        if (!template) return
        const text = formulaSource(template.rule)
        if (text === undefined) {
            request.current?.abort()
            setCheck({ error: "此规则无法完整转换为公式，请选择其他规则。" })
        } else change(text)
    }

    function complete(name: string) {
        const area = input.current
        if (!area) return
        const inserted = insertFunction(area.value, area.selectionStart, area.selectionEnd, name)
        if (!inserted) return
        change(inserted.text)
        requestAnimationFrame(() => {
            if (input.current !== area || area.value !== inserted.text) return
            area.focus()
            area.setSelectionRange(inserted.start, inserted.end)
        })
    }

    async function validate(text: string) {
        request.current?.abort()
        const controller = new AbortController()
        request.current = controller
        setCheck({ pending: true })
        const timeout = window.setTimeout(() => {
            if (controller.signal.aborted) return
            controller.abort()
            setCheck({ error: "公式检查超时，请重试。" })
        }, 10_000)
        controller.signal.addEventListener("abort", () => window.clearTimeout(timeout), { once: true })
        try {
            const compiled = await tools.compile(text, controller.signal)
            if (controller.signal.aborted) return
            if (compiled.ok) setCheck({ rule: compiled.rule })
            else {
                const { line, column, message } = compiled
                setCheck({ error: "第 " + line + " 行第 " + column + " 列，" + message })
                const { start, end } = formulaRange(text, line, column)
                input.current?.focus()
                input.current?.setSelectionRange(start, end)
            }
        } catch {
            if (!controller.signal.aborted) setCheck({ error: "公式检查暂不可用，请重试或使用普通条件。" })
        } finally {
            window.clearTimeout(timeout)
            if (request.current === controller) request.current = null
        }
    }

    return { check, input, hint, change, selectTemplate, complete, validate }
}

export function DisplayFormulaEditor({ column, columns, query, result, tools, initial, draft, onDraftChange, targetId, replacing, onApply }: Props) {
    const source = draft ?? (initial ? formulaSource(initial) : "")
    const { check, input, hint, change, selectTemplate, complete, validate } = useFormulaInput(tools, onDraftChange)

    if (source === undefined) return (
        <>
            <p>当前规则无法完整转换为公式。重新编写后，只有应用新规则才会替换原规则。</p>
            <Button type="button" variant="outline" size="sm" onClick={() => change("")}>重新编写公式</Button>
        </>
    )
    const tooLong = source.length > DISPLAY_FORMULA_BYTES || new TextEncoder().encode(source).byteLength > DISPLAY_FORMULA_BYTES
    const checking = check && "pending" in check
    const proposal = check && "rule" in check ? proposeRule(column.displayPlan, check.rule, targetId, replacing) : undefined
    const candidate = proposal && "plan" in proposal ? proposal : undefined
    const preview = candidate && previewDisplayRules(columns, { ...column, displayPlan: candidate.plan }, query, result, candidate.rule)
    const error = tooLong ? "公式最多 " + DISPLAY_FORMULA_BYTES + " 字节，请缩短后检查。"
        : check && "error" in check ? check.error
        : proposal && "error" in proposal ? proposal.error : preview?.error
    return (
        <div className="grid min-w-0 gap-2">
            <div className="flex min-w-0 gap-1.5">
                <NativeSelect size="sm" aria-label="公式示例" className="min-w-0 flex-1" value=""
                    onChange={(event) => change(formulaExamples.find((item) => item.id === event.target.value)!.source)}>
                    <option disabled value="">公式示例</option>
                    {formulaExamples.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
                </NativeSelect>
                <NativeSelect size="sm" aria-label="复用规则" className="min-w-0 flex-1" value="" disabled={!tools.templates.length}
                    onChange={(event) => selectTemplate(Number(event.target.value))}>
                    <option disabled value="">复用规则</option>
                    {tools.templates.map(({ label }, index) => <option key={index} value={index}>{label}</option>)}
                </NativeSelect>
            </div>
            <Textarea ref={input} aria-label="显示公式" aria-describedby={hint} aria-invalid={!!error}
                className="max-h-48 min-h-20 resize-y overflow-auto font-mono text-xs md:text-xs"
                value={source} placeholder={'v1 == "指定文字" ? "-" : v1'} spellCheck={false}
                onChange={(event) => change(event.target.value)} />
            <div className="flex min-w-0 items-center gap-1.5">
                <NativeSelect size="sm" aria-label="插入函数" className="min-w-0 flex-1" value=""
                    onChange={(event) => complete(event.target.value)}>
                    <option disabled value="">插入函数</option>
                    {formulaFunctions.map(({ name, label }) => <option key={name} value={name}>{name} · {label}</option>)}
                </NativeSelect>
                <Button type="button" variant="outline" size="sm" disabled={checking || tooLong || !source.trim()}
                    onClick={() => void validate(source)}>{checking ? "正在检查…" : "检查公式"}</Button>
            </div>
            <div id={hint} className="text-muted-foreground">
                <p>v1 是本列原值。末尾的 : v1 表示未命中时继续原有显示。</p>
                <details>
                    <summary className="cursor-pointer">参数与复用说明</summary>
                    <p>用双引号包住文字，用 &amp;&amp; 表示同时满足，|| 表示满足其一，可用括号分组。</p>
                    <p>邮箱域名不含 @。afterOnce 只接受单个分隔字符，且原值中只能出现一次。</p>
                    <p>复用会复制本表已有的条件和结果，可在公式里改参数。应用后独立保存，不会改动来源列。</p>
                </details>
            </div>
            {error && <p role="alert" className="wrap-anywhere text-destructive">{error}</p>}
            {candidate && (
                <div role="status" className="min-w-0 rounded-md bg-background p-2 wrap-anywhere">
                    <p className="whitespace-pre-wrap">规则摘要 · {describeCondition(candidate.rule.when)} → {candidate.rule.then.value}</p>
                    {preview?.counts && <p>当前页预计命中 {preview.counts.get(candidate.rule.id) ?? 0} 条</p>}
                    {preview?.hint && <p className="text-muted-foreground">{preview.hint}</p>}
                </div>
            )}
            <Button type="button" size="sm" disabled={!candidate || !!error}
                onClick={() => { if (candidate && !error) onApply(candidate.plan) }}>应用显示规则</Button>
        </div>
    )
}
