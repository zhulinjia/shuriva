import { useLayoutEffect, useRef, useState } from "react"
import { SqlButton } from "./database/button"
import type { AssistantBlock, EvidenceBlock } from "@shared/schemas/assistant-turn"
import { Button } from "@/components/ui/button"
import { fetchEvidencePage } from "@/services/api/ai"
import { ApiError, apiErrorMessage } from "@/services/api/http"
import type { AssistantContext } from "./use-assistant-context"
import { RuleConfirmation } from "./rule-confirmation"

type Interactions = {
    context: AssistantContext
    onFill: (label: string, fromReference?: boolean) => void
    hasTableTarget?: boolean
    hasComponentTarget?: boolean
    inputEmpty: boolean
    onSelect: () => void
    disabled: boolean
}

function useEvidencePages(initial: EvidenceBlock, controls?: Interactions) {
    const [pages, setPages] = useState([initial])
    const [pending, setPending] = useState(false)
    const [failure, setFailure] = useState("")
    const request = useRef<AbortController | null>(null)
    const block = pages.at(-1)!
    const busy = pending || controls?.disabled
    const context = controls?.context

    const active = !!context
    useLayoutEffect(() => () => { request.current?.abort() }, [active])
    async function showPage(ref: string) {
        if (!context || busy || request.current) return
        const controller = new AbortController()
        request.current = controller
        setPending(true)
        setFailure("")
        try {
            const page = await fetchEvidencePage(ref, controller.signal)
            if (controller.signal.aborted) return
            setPages((current) => [...current, page])
            context.page(page)
        } catch (error) {
            if (controller.signal.aborted) return
            if (error instanceof ApiError && (error.assistant?.action === "refresh" || error.status === 403)) {
                context.invalidate("结果已失效，请重新提交原问题。")
            } else {
                setFailure(apiErrorMessage(error, "无法加载结果，请重试。"))
            }
        } finally {
            request.current = null
            if (!controller.signal.aborted) setPending(false)
        }
    }

    function goBack() {
        const previous = pages.at(-2)
        if (!previous || !context) return
        setPages((current) => current.slice(0, -1))
        setFailure("")
        context.page(previous)
    }

    function select(label: string, ref: string) {
        context?.select(label, ref)
        // While resolving a table question, let the user confirm the original request without retyping it.
        const pending = context?.reply?.blocks.some((item) => item.kind === "question" && !item.blocked && !item.options.length)
        if (pending && controls?.inputEmpty && context?.next?.goal) controls.onFill(context.next.goal)
        else controls?.onSelect()
    }
    return { context, block, pending, busy, failure, active, canGoBack: pages.length > 1, select, showPage, goBack }
}

function EvidenceTable({ initial, controls }: { initial: EvidenceBlock; controls?: Interactions }) {
    const { context, block, pending, busy, failure, active, canGoBack, select, showPage, goBack } = useEvidencePages(initial, controls)
    const showActions = context && block.rows.some((row) => (!controls?.hasComponentTarget && row.objectRef) || row.pageRef)
    return (
        <section className="min-w-0">
            <div className="mb-2 flex flex-wrap items-center gap-2">
                <h3 className="font-medium wrap-anywhere">{block.title}</h3>
                {context && !controls?.hasTableTarget && !controls?.hasComponentTarget && block.objectRef && (
                    <Button size="xs" variant="outline" disabled={busy} aria-pressed={context.selected?.ref === block.objectRef}
                        onClick={() => select(block.title, block.objectRef!)}>
                        {context.selected?.ref === block.objectRef
                            ? block.isApi ? "已选此接口" : "已选此表"
                            : block.isApi ? "选择此接口" : "选择此表"}
                    </Button>
                )}
            </div>
            {block.warning && <p className="mb-1 text-warning">{block.warning}</p>}
            {block.rows.length ? (
                <div className="max-h-72 max-w-full overflow-auto rounded-md border">
                    <table className="w-full text-left text-label">
                        <thead className="sticky top-0 z-10 bg-muted">
                            <tr>
                                {block.columns.map((column, index) => <th className="px-2 py-1.5 font-medium" key={index}>{column}</th>)}
                                {showActions && <th className="sticky right-0 w-px bg-muted px-2 py-1.5 font-medium">操作</th>}
                            </tr>
                        </thead>
                        <tbody>
                            {block.rows.map((row, index) => {
                                const label = row.cells.slice(0, 2).join(" · ")
                                return (
                                    <tr key={index} className="border-t">
                                        {row.cells.map((cell, i) => <td key={i} className="min-w-20 px-2 py-1.5 wrap-anywhere">{cell || "—"}</td>)}
                                        {showActions && (
                                            <td className="sticky right-0 space-x-1 bg-card px-2 py-1.5 whitespace-nowrap">
                                                {row.pageRef && (
                                                    <Button size="xs" variant="ghost" disabled={busy} aria-label={`展开 ${label}`}
                                                        onClick={() => void showPage(row.pageRef!)}>字段</Button>
                                                )}
                                                {!controls?.hasComponentTarget && row.objectRef && (
                                                    <Button size="xs" variant="outline" disabled={busy} aria-label={`选择 ${label}`}
                                                        aria-pressed={context.selected?.ref === row.objectRef}
                                                        onClick={() => select(label, row.objectRef!)}>
                                                        {context.selected?.ref === row.objectRef ? "已选" : "选择"}
                                                    </Button>
                                                )}
                                            </td>
                                        )}
                                    </tr>
                                )
                            })}
                        </tbody>
                    </table>
                </div>
            ) : <p className="text-muted-foreground">当前范围内没有可展示的结果。</p>}
            <div className="mt-1 flex flex-wrap gap-2">
                {context && canGoBack && <Button size="xs" variant="outline" disabled={busy} onClick={goBack}>返回上一页</Button>}
                {context && block.pageRef && (
                    <Button variant="outline" size="xs" disabled={busy} onClick={() => void showPage(block.pageRef!)}>下一页</Button>
                )}
                {active && pending && <span role="status" className="text-muted-foreground">读取中…</span>}
                {active && failure && <span role="alert" className="text-destructive">{failure}</span>}
            </div>
        </section>
    )
}

// Keep the original explanation accessible without making users read a second field table.
export function AssistantText({ text, withTable = false, conversation = false }: { text: string; withTable?: boolean; conversation?: boolean }) {
    const lines = text.split("\n")
    const redundant = withTable && lines.some((line) => /^\s*\|?\s*:?-{2,}:?\s*\|/.test(line))
    const paragraphs = conversation ? text.split(/\r?\n\s*\r?\n/) : [text]
    const body = <div className="space-y-3">{paragraphs.map((paragraph, index) => (
        <p key={index} className="whitespace-pre-wrap">{paragraph.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((span, i) =>
            span.startsWith("**") && span.endsWith("**") ? <strong key={i}>{span.slice(2, -2)}</strong>
                : span.length > 1 && span.startsWith("`") && span.endsWith("`") ? <code key={i}>{span.slice(1, -1)}</code> : span
        )}</p>
    ))}</div>
    if (!redundant) return body
    return <details><summary className="cursor-pointer text-label text-muted-foreground">查看助手原文</summary>{body}</details>
}

export function AssistantResults({ blocks, controls, conversation = false }: { blocks: AssistantBlock[]; controls?: Interactions; conversation?: boolean }) {
    const visible = blocks.filter((block) => block.kind !== "draft")
    if (!visible.length) return null
    return (
        <section aria-label="助手回复" className={conversation
            ? "grid min-w-0 grid-cols-1 gap-3 wrap-anywhere"
            : "grid min-w-0 gap-3 text-body leading-relaxed wrap-anywhere"} aria-live="polite">
            {visible.map((block, index) => {
                if (block.kind === "evidence") return <EvidenceTable key={index} initial={block} controls={controls} />
                if (block.kind === "text" && block.ruleProposal) {
                    return <RuleConfirmation key={index} proposal={block.ruleProposal} active={!!controls}
                        selected={!!controls?.context.selected} onSaved={controls?.context.ruleSaved} disabled={!!controls?.disabled} />
                }
                if (block.kind === "sql") return <div key={index} className="grid justify-items-start gap-2">
                    <p>{block.text}</p>
                    <strong className="text-label">{block.operation.toUpperCase()} · {block.table}</strong>
                    <SqlButton proposal={block} />
                </div>
                if (block.kind === "question" && !block.blocked && controls) {
                    return (
                        <div key={index} className="space-y-2">
                            <p className="whitespace-pre-wrap">{block.text}</p>
                            <div className="flex flex-wrap gap-1.5">
                                {block.options.map(({ label, ref }, i) => (
                                    <Button key={i} size="sm" variant="outline" disabled={controls.disabled}
                                        className="h-auto max-w-full py-1 text-left whitespace-normal"
                                        onClick={() => {
                                            controls.context.select(label, ref, true)
                                            controls.onFill(label, !!ref)
                                        }}>{label}</Button>
                                ))}
                            </div>
                        </div>
                    )
                }
                return <AssistantText key={index} conversation={conversation} text={block.text} withTable={visible.some((item) => item.kind === "evidence")} />
            })}
        </section>
    )
}

export function AssistantSelection({ context, disabled, conversation = false }: { context: AssistantContext; disabled: boolean; conversation?: boolean }) {
    const expired = context.warning?.expiredLabel
    if (expired) {
        return (
            <div role="alert" className="flex flex-wrap items-center gap-2 py-1.5 text-label text-warning">
                <span className="min-w-0 flex-1 wrap-anywhere">「{expired}」已失效。清除后将使用当前勾选的数据源，请重新指定目标表。</span>
                <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={context.clear}>清除选择</Button>
            </div>
        )
    }
    if (context.warning) return <p role="alert" className="text-label text-warning">{context.warning.message}</p>
    if (!context.next || (conversation && !context.selected && (context.reply || !context.next.goal))) return null
    const hint = !context.reply && context.next.goal ? `继续原需求「${context.next.goal}」` : "可继续补充需求，或另起问题"
    return (
        <div className="flex min-w-0 flex-wrap items-center gap-2 py-1.5 text-caption text-muted-foreground">
            <span className="min-w-0 flex-1 wrap-anywhere">
                <span>{context.selected ? `已选择 ${context.selected.label}` : hint}</span>
                {(!conversation || !context.reply) && context.next.clarification && <span className="block">已补充「{context.next.clarification}」</span>}
            </span>
            <Button type="button" size="xs" variant="ghost" disabled={disabled} onClick={context.selected ? context.clear : context.startOver}>
                {context.selected ? "清除选择" : "另起问题"}
            </Button>
        </div>
    )
}
