import { useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react"
import { SOURCE_REPAIR_CHOICE_LIMIT, type SourceImpact, type SourceRepair, type SourceRepairResult } from "@shared/schemas/source-repair"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { Input } from "@/components/ui/input"
import { ApiError, apiErrorMessage } from "@/services/api/http"
import { repairSource, sourceImpact } from "@/services/api/source-repair"
import { notifyWorkspaceChanges, workspaceDetailKey } from "../queries"

type Workspace = SourceImpact["items"][number]
type Issue = Workspace["issues"][number]
type Target = { key: string; table: string; from: string; choices: string[]; issues: Issue[] }

function repairTargets(issues: Issue[]) {
    const groups = new Map<string, Target>()
    const manual = []
    for (const issue of issues) {
        const { table, field, choices } = issue
        if (!field || !choices?.length) {
            manual.push(issue)
            continue
        }
        const key = JSON.stringify([table, field])
        const target = groups.get(key)
        if (target) {
            target.issues.push(issue)
            target.choices = target.choices.filter(choice => choices.includes(choice))
        } else groups.set(key, { key, table, from: field, choices, issues: [issue] })
    }
    const targets = []
    for (const item of groups.values()) {
        if (item.choices.length) targets.push(item)
        else manual.push(...item.issues)
    }
    return { manual, targets }
}

function useRepair(id: string) {
    const client = useQueryClient()
    const [selected, select] = useState<Workspace>()
    const [message, setMessage] = useState("")
    const [pages, setPages] = useState([0])
    const mutation = useMutation({
        mutationKey: ["source-repair", id], gcTime: 0, networkMode: "always", retry: false,
        mutationFn: (input: SourceRepair) => repairSource(id, input),
        onSuccess(result, request) {
            if (!request.confirm) return
            setMessage(`「${selected?.title}」已修复，工作台已保存为版本 ${result.revision}。`)
            client.removeQueries({ queryKey: workspaceDetailKey(request.workspaceId), type: "inactive" })
            void client.invalidateQueries({ queryKey: ["source-impact", id] })
            void notifyWorkspaceChanges(client)
            select(undefined)
        },
    })
    function choose(workspace?: Workspace) {
        if (mutation.isPending) return
        mutation.reset()
        setMessage("")
        select(workspace)
    }
    return { mutation, selected, choose, message, pages, setPages }
}

function Replacement({ target, value, update }: { target: Target; value: string; update: (value: string) => void }) {
    const { table, from, choices, issues } = target
    const [custom, setCustom] = useState(!!value && !choices.includes(value))
    const name = table + "." + from
    return <div className="grid min-w-0 gap-1.5">
        <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-medium">{name}</span>
            {choices.length >= SOURCE_REPAIR_CHOICE_LIMIT && <Button size="xs" variant="ghost" type="button"
                aria-label={name + (custom ? " 选择推荐字段" : " 输入其他字段名")}
                onClick={() => { setCustom(!custom); update("") }}>{custom ? "选择推荐字段" : "输入其他字段名"}</Button>}
        </div>
        <p className="text-xs text-muted-foreground">
            {[...new Set(issues.map(issue => issue.title))].join("、")} · {[...new Set(issues.map(issue => issue.reason))].join(" ")}
        </p>
        {custom ? <>
            <Input maxLength={255} aria-label={name + " 替换为"} placeholder="输入准确的字段名" autoComplete="off" value={value}
                onChange={event => update(event.target.value)} />
            <span className="text-xs text-muted-foreground">仅限同表已授权的可读字段，字段名需完全一致。</span>
        </> : <NativeSelect className="w-full" aria-label={name + " 替换为"} value={value} onChange={event => update(event.target.value)}>
            <option value="">选择替换字段</option>
            {choices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
        </NativeSelect>}
    </div>
}

function RepairPreview({ changes }: SourceRepairResult) {
    return <div className="grid gap-2">
        <p className="font-medium">核对受影响的组件</p>
        <ul className="divide-y">
            {changes.map(({ title, table, from, to, componentId }, index) =>
                <li key={componentId + "/" + index} className="py-2">
                    {title} · {table}<span className="block font-mono text-xs">{from} → {to}</span>
                </li>)}
        </ul>
        <p className="text-xs text-warning">确认后将更新此工作台并生成新版本。原数据库和其他工作台不会被修改。</p>
    </div>
}

function RepairEditor({ workspace, hasDraft, repair }: {
    workspace: Workspace; hasDraft: boolean; repair: ReturnType<typeof useRepair>
}) {
    const { workspaceId, revision, issues } = workspace
    const { targets, manual } = repairTargets(issues)
    const { mutation, choose } = repair
    const [selection, setSelection] = useState(new Map<string, string>())
    const mappings = targets.flatMap(({ key, table, from }) => {
        const to = selection.get(key)
        return to ? [{ table, from, to }] : []
    })
    const { isPending, error, data, variables } = mutation
    const failedConfirm = mutation.isError && !!variables?.confirm
    const message = failedConfirm && (!(error instanceof ApiError) || !error.status || error.status >= 500)
        ? "未确认保存结果，请返回重新检查，避免重复提交。" : apiErrorMessage(error, "请重新检查依赖后再试。")
    return <>
        <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain text-sm wrap-anywhere">
            <h3 className="font-semibold">{workspace.title} · 版本 {revision}</h3>
            {data?.confirm ? <RepairPreview {...data} /> : <fieldset disabled={hasDraft || isPending} className="grid min-w-0 gap-3">
                {targets.map(target => <Replacement key={target.key} target={target} value={selection.get(target.key) ?? ""}
                    update={value => {
                        mutation.reset()
                        setSelection(new Map(selection).set(target.key, value))
                    }} />)}
            </fieldset>}
            {!!manual.length && <div className="grid gap-1 rounded-md bg-muted p-3 text-xs">
                <strong>需手动处理</strong>
                {manual.map((issue, index) => <p key={index}>
                    {issue.title} · {issue.table}{issue.field && "." + issue.field} · {issue.reason}
                </p>)}
            </div>}
            {hasDraft && <p className="text-warning">请先保存或放弃数据源的修改，再修复工作台。</p>}
            {error && <p role="alert" className="text-destructive">{message}</p>}
        </div>
        <DialogFooter className="flex-row flex-wrap justify-end">
            <Button variant="ghost" disabled={isPending} onClick={() => choose()}>{data?.confirm ? "取消修复" : "返回列表"}</Button>
            {data?.confirm && variables ? <>
                <Button variant="outline" disabled={isPending} onClick={() => mutation.reset()}>返回调整</Button>
                <Button disabled={isPending || hasDraft} onClick={() => mutation.mutate({ ...variables, confirm: data.confirm })}>
                    确认修复
                </Button>
            </> : !!targets.length && <Button disabled={isPending || hasDraft || !mappings.length}
                onClick={() => mutation.mutate({ workspaceId, revision, mappings })}>
                {isPending ? variables?.confirm ? "正在保存…" : "正在检查…" : "预览修复"}
            </Button>}
        </DialogFooter>
    </>
}

function ImpactList({ id, repair }: { id: string; repair: ReturnType<typeof useRepair> }) {
    const { pages, setPages } = repair
    const cursor = pages.at(-1)!
    const query = useQuery({
        queryKey: ["source-impact", id, cursor],
        queryFn: ({ signal }) => sourceImpact(id, cursor, signal),
        retry: false, gcTime: 0, refetchOnMount: "always", refetchOnWindowFocus: false,
    })
    const { data, isPending, isError, isFetching } = query
    const next = data?.nextCursor
    return <>
        <div className="min-h-0 overflow-y-auto overscroll-contain text-sm">
            {repair.message && <p role="status" className="mb-2 text-success wrap-anywhere">{repair.message}</p>}
            {isPending ? <p role="status">正在检查工作台依赖…</p> : isError ?
                <p role="alert">{apiErrorMessage(query.error, "检查失败，请重试。")}</p> : data.items.length ?
                <ul className="divide-y">{data.items.map(item => {
                    const affected = item.issues.length > 0
                    return <li key={item.workspaceId} className="flex flex-wrap items-center gap-2 py-2">
                        <div className="min-w-0 flex-1 wrap-anywhere">
                            <p className="font-medium">{item.title} · 版本 {item.revision}</p>
                            <p className={affected ? "text-xs text-warning" : "text-xs text-muted-foreground"}>
                                {affected ? item.issues.length + " 项依赖需要核对" : "未发现依赖异常"}
                            </p>
                        </div>
                        {affected && <Button size="sm" variant="outline" disabled={isFetching} onClick={() => repair.choose(item)}>检查依赖</Button>}
                    </li>
                })}</ul> : <p>此页暂无关联的工作台。</p>}
        </div>
        <DialogFooter className="flex-row flex-wrap items-center justify-end">
            <Button variant="outline" size="sm" disabled={isFetching} className="mr-auto" onClick={() => void query.refetch()}>
                <RefreshCw />重新检查
            </Button>
            {(pages.length > 1 || next !== undefined) && <>
                <Button size="icon-sm" variant="outline" aria-label="上一页" disabled={isFetching || pages.length === 1}
                    onClick={() => setPages(pages.slice(0, -1))}><ChevronLeft /></Button>
                <span className="text-xs">第 {pages.length} 页</span>
                <Button size="icon-sm" variant="outline" aria-label="下一页" disabled={isFetching || next === undefined}
                    onClick={() => next !== undefined && setPages([...pages, next])}><ChevronRight /></Button>
            </>}
        </DialogFooter>
    </>
}

export default function SourceImpactDialog({ id, hasDraft, close }: { id: string; hasDraft: boolean; close: () => void }) {
    const repair = useRepair(id)
    const pending = repair.mutation.isPending
    return <Dialog open onOpenChange={open => { if (!open && !pending) close() }}>
        <DialogContent showCloseButton={!pending} className="max-h-[90dvh] grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto] sm:max-w-xl">
            <DialogHeader className="pr-6">
                <DialogTitle>工作台依赖</DialogTitle>
                <DialogDescription>{repair.selected ? "相同表和字段只需选择一次。请确认新字段含义一致。" :
                    "检查引用此数据源的工作台，不包括回收站。预览修复不会保存更改。"}</DialogDescription>
            </DialogHeader>
            {repair.selected ? <RepairEditor workspace={repair.selected} hasDraft={hasDraft} repair={repair} /> :
                <ImpactList id={id} repair={repair} />}
        </DialogContent>
    </Dialog>
}
