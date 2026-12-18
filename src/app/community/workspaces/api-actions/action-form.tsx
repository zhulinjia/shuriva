import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import type { ApiActionDefinition, ApiPrepare, ApiReceipt, ApiReview } from "@shared/schemas/api-action"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ApiError, apiErrorMessage } from "@/services/api/http"
import { cancelAction, confirmAction, prepareAction } from "@/services/api/api-actions"
import { ApiInputFields } from "../runtime/api-inputs"
import { parseInputs, type ApiRawValues } from "../runtime/api-values"
import { onWorkspaceResultsReset } from "../../queries"
import type { RecordOption, Selection, Target } from "./transfer"

const RecordPicker = lazy(() => import("./record-picker"))
type Review = { input: ApiPrepare; summary: ApiReview; source?: string }

const messages: Record<ApiReceipt["state"], string> = {
    succeeded: "执行成功。", failed: "执行失败，请核对操作记录。",
    accepted: "目标服务已受理，请核对最终结果。", unknown: "操作结果未知，请到目标系统核对，避免重复提交。",
    dispatching: "正在发送，请刷新操作记录查看结果。",
}

type Props = {
    target: Target; operation: ApiActionDefinition; disabled: boolean; refresh: (changed: boolean) => void
    options: RecordOption[]; destination: string
}

function useActionSession(operation: ApiActionDefinition) {
    const client = useQueryClient()
    const [picker, open] = useState(false)
    const [selection, select] = useState<Selection>()
    const [allowed, allow] = useState(false)
    const [values, change] = useState<ApiRawValues>({})
    const [review, setReview] = useState<Review>()
    const [message, tell] = useState("")
    const [error, fail] = useState("")
    const [busy, setBusy] = useState(false)
    const running = useRef(false)
    const generation = useRef(0)
    const mapped = selection?.transfer.mappings ?? []
    const manual = operation.inputs.filter(item => !mapped.some(pair => pair.input === item.key))
    function apply(next?: Selection) {
        open(false)
        select(next)
        allow(false)
        fail("")
        tell("")
        if (next) change(Object.fromEntries(Object.entries(values).filter(([key]) =>
            !next.transfer.mappings.some(pair => pair.input === key))))
    }
    useLayoutEffect(() => onWorkspaceResultsReset((owner, id) => {
        if (!selection || owner !== client || id !== selection.datasourceId) return
        generation.current++
        select(undefined)
        allow(false)
        setReview(undefined)
        if (!running.current) fail("来源已变更，请重新选择记录。")
    }), [client, selection])
    const expiry = review?.summary.expiresAt
    useEffect(() => {
        if (!expiry || busy) return
        const timer = window.setTimeout(() => {
            setReview(undefined)
            fail("确认已过期，请重新核对。")
        }, Math.max(0, expiry - Date.now()))
        return () => window.clearTimeout(timer)
    }, [expiry, busy])

    function lock(next: boolean) {
        running.current = next
        setBusy(next)
    }
    function edit(next: ApiRawValues) {
        change(next)
        fail("")
        tell("")
        allow(false)
    }

    return {
        form: { picker, open, selection, allowed, allow, values, review, message, error, busy, mapped, manual, apply, edit },
        running, generation, lock, select, change, setReview, fail, tell,
    }
}

function useActionReview({ target, operation, disabled, refresh }: Props) {
    const { form, running, generation, lock, select, change, setReview, fail, tell } = useActionSession(operation)
    const { review, selection, manual, allowed, allow, values } = form

    async function prepare() {
        if (disabled || running.current || review || selection && !allowed) return
        fail("")
        tell("")
        let input: ApiPrepare
        try {
            input = { ...target, inputs: parseInputs(manual, values),
                transfer: selection ? { ...selection.transfer, allowed: true } : undefined }
        }
        catch { return fail("请检查必填参数及类型。") }
        lock(true)
        allow(false)
        const current = generation.current
        try {
            const summary = await prepareAction(input)
            if (generation.current !== current) {
                fail("来源已变更，请重新选择记录。")
                return
            }
            setReview({ input, summary, source: selection?.source })
        } catch (err) {
            fail(apiErrorMessage(err, "无法预检操作，请检查配置。"))
            refresh(false)
        } finally { lock(false) }
    }
    async function cancel() {
        if (!review || running.current) return
        lock(true)
        setReview(undefined)
        try { await cancelAction(review.summary.ticket) }
        catch { tell("没有提交操作，预检凭据将在到期后失效。") }
        finally { lock(false) }
    }
    async function confirm() {
        if (disabled || !review || running.current || Date.now() >= review.summary.expiresAt) return
        lock(true)
        try {
            const receipt = await confirmAction({ ...review.input, ticket: review.summary.ticket, confirmed: true })
            tell(messages[receipt.state])
        } catch (error) {
            fail(error instanceof ApiError && [400, 403, 409].includes(error.status)
                ? error.message + " 请先核对操作记录。"
                : "未能确认本次操作的结果。请检查操作记录和目标系统，避免重复提交。")
        } finally {
            setReview(undefined)
            select(undefined)
            change({})
            refresh(true)
            lock(false)
        }
    }
    return { ...form, prepare, cancel, confirm }
}

export function ActionForm(props: Props) {
    const { target, operation, disabled, options, destination } = props
    const { picker, open, selection, allowed, allow, values, review, message, error, busy, mapped, manual,
        apply, edit, prepare, cancel, confirm } = useActionReview(props)
    return <>
        {picker && !disabled && <Suspense fallback={<p role="status">正在打开…</p>}>
            <RecordPicker target={target} operation={operation} options={options} destination={destination}
                close={() => open(false)} apply={apply} />
        </Suspense>}
        <form onSubmit={event => { event.preventDefault(); void prepare() }} autoComplete="off">
            <fieldset disabled={busy || disabled || !!review} className="flex min-w-0 flex-wrap items-end gap-2">
                {!!options.length && operation.inputs.some(item => !item.list) && <div className="flex w-full flex-wrap gap-2">
                    <Button type="button" size="xs" variant="outline" onClick={() => open(true)}>从工作台记录填入</Button>
                    {selection && <Button type="button" size="xs" variant="ghost" onClick={() => apply()}>清除映射</Button>}
                </div>}
                <ApiInputFields inputs={manual} values={values} change={edit} />
                {selection && <div className="grid w-full min-w-0 gap-2 rounded-md bg-muted p-2 text-xs">
                    <p>来源 · {selection.source}</p>
                    {mapped.map(pair => <p key={pair.input}>
                        {pair.field} → {pair.input} · {JSON.stringify(selection.values[pair.field])}
                    </p>)}
                    <label className="flex items-start gap-2">
                        <input type="checkbox" checked={allowed} onChange={event => allow(event.target.checked)} />
                        同意本次将所选字段传给「{destination} · {operation.name}」
                    </label>
                </div>}
                <Button size="sm" type="submit" disabled={!!selection && !allowed}>核对操作</Button>
            </fieldset>
        </form>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        {message && <p role="status" className="text-xs">{message}</p>}
        {review && <Dialog open onOpenChange={open => { if (!open) void cancel() }}>
            <DialogContent showCloseButton={!busy} className="max-h-[92svh] grid-rows-[auto_minmax(0,1fr)_auto]">
                <DialogHeader>
                    <DialogTitle>确认执行接口操作</DialogTitle>
                    <DialogDescription>授权仅限本次。该操作会影响目标系统，恢复工作台版本无法撤回。</DialogDescription>
                </DialogHeader>
                <div className="grid min-w-0 gap-3 overflow-y-auto overscroll-contain text-sm wrap-anywhere">
                    <p>{review.summary.sourceName} · {review.summary.operationName}</p>
                    <p className="font-mono text-xs">{review.summary.method} {review.summary.target}</p>
                    {review.input.transfer && <div className="grid gap-1 text-xs">
                        <p>记录来源 · {review.source}</p>
                        {review.input.transfer.mappings.map(pair => <p key={pair.input}>{pair.field} → {pair.input}</p>)}
                        <p>确认时会重新读取来源记录，值已变化时需重新核对。</p>
                    </div>}
                    <dl className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-1 rounded-md bg-muted p-3 text-xs">
                        {Object.entries(review.summary.values).map(([key, value]) => <div className="contents" key={key}>
                            <dt>{key}</dt><dd className="font-mono whitespace-pre-wrap">{JSON.stringify(value)}</dd>
                        </div>)}
                        {!Object.keys(review.summary.values).length && <dd className="col-span-full">无输入参数</dd>}
                    </dl>
                    <p className="text-xs text-muted-foreground">本次确认有效至 {new Date(review.summary.expiresAt).toLocaleString()}</p>
                </div>
                <DialogFooter>
                    <Button type="button" variant="ghost" disabled={busy} onClick={cancel}>取消</Button>
                    <Button type="button" disabled={busy || disabled} onClick={confirm}>授权并执行一次</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>}
    </>
}
