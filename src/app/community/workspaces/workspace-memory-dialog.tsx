import { useLayoutEffect, useState, type Dispatch, type SetStateAction } from "react"
import { workspaceSourceIds } from "@shared/workspace-sources"
import { onSourceScopeReset } from "../queries"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { ListChecks } from "lucide-react"
import { isActiveTask } from "@shared/schemas/task-progress"
import type { AssistantTurn } from "@shared/schemas/assistant-turn"
import type { MemoryChange, RuleContent, RuleProposal, SavedRule, WorkspaceMemory } from "@shared/schemas/workspace-memory"
import type { StoredWorkspace } from "@shared/schemas/workspace-response"
import { containingSubview } from "@shared/workspace-subviews"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { workspaceMemory } from "@/services/api/workspaces"
import { TaskSummary } from "./task-progress"

type Props = {
    saved: StoredWorkspace
    disabled: boolean
    proposals?: RuleProposal[]
    setProposals: Dispatch<SetStateAction<RuleProposal[] | undefined>>
    onContinue?: (ref: NonNullable<AssistantTurn["resumeTask"]>) => void
}
type Edit = { rule: RuleContent; prior?: SavedRule; suggested?: RuleProposal }

function RuleForm({
    saved,
    edit,
    rules,
    save,
    cancel,
}: {
    saved: StoredWorkspace
    edit: Edit
    rules: SavedRule[]
    save: (rule: RuleContent) => void
    cancel: () => void
}) {
    const [rule, setRule] = useState(edit.rule)
    const { document } = saved
    const components = document.components.filter((c) => c.type !== "placeholder" && !containingSubview(document, c))
    const queries = new Set(components.flatMap((c) => (c.type === "placeholder" ? [] : [c.queryId])))
    const scope = rule.componentId ? "c" + rule.componentId : rule.queryId ? "q" + rule.queryId : ""
    const valid = !scope || components.some((c) => c.id === rule.componentId) || (!!rule.queryId && queries.has(rule.queryId))
    const parents = rules.filter((r) => r.id !== edit.prior?.id && r.status === "confirmed" && !r.componentId && !r.queryId)
    return (
        <form
            className="grid gap-3 text-label"
            onSubmit={(e) => {
                e.preventDefault()
                save(rule)
            }}
        >
            <label className="grid gap-1">
                规则标题
                <Input value={rule.title} required maxLength={64} onChange={(e) => setRule({ ...rule, title: e.target.value })} />
            </label>
            <label className="grid gap-1">
                业务规则
                <Textarea
                    value={rule.requirement}
                    required
                    maxLength={300}
                    onChange={(e) => setRule({ ...rule, requirement: e.target.value })}
                />
            </label>
            <label className="grid gap-1">
                适用范围
                <NativeSelect
                    value={valid ? scope : "missing"}
                    onChange={(e) => {
                        const s = e.target.value
                        setRule({
                            title: rule.title,
                            requirement: rule.requirement,
                            ...(s && (s[0] === "c" ? { componentId: s.slice(1) } : { queryId: s.slice(1) })),
                        })
                    }}
                >
                    {!valid && (
                        <NativeSelectOption value="missing" disabled>
                            原绑定已失效，请重新选择
                        </NativeSelectOption>
                    )}
                    <NativeSelectOption value="">整个工作台</NativeSelectOption>
                    {components.map((c) => (
                        <NativeSelectOption key={c.id} value={"c" + c.id}>
                            组件 · {c.title}
                        </NativeSelectOption>
                    ))}
                    {[...queries].map((id) => (
                        <NativeSelectOption key={id} value={"q" + id}>
                            查询 · {id}
                        </NativeSelectOption>
                    ))}
                </NativeSelect>
            </label>
            {scope && (parents.length > 0 || rule.overrides) && (
                <label className="grid gap-1">
                    局部覆盖
                    <NativeSelect
                        value={rule.overrides ?? ""}
                        onChange={(e) => setRule({ ...rule, overrides: e.target.value || undefined })}
                    >
                        <NativeSelectOption value="">保留所有工作台规则</NativeSelectOption>
                        {rule.overrides && !parents.some((r) => r.id === rule.overrides) && (
                            <NativeSelectOption value={rule.overrides} disabled>
                                原规则已失效，请重新选择
                            </NativeSelectOption>
                        )}
                        {parents.map((r) => (
                            <NativeSelectOption key={r.id} value={r.id}>
                                {r.title}
                            </NativeSelectOption>
                        ))}
                    </NativeSelect>
                </label>
            )}
            <p className="text-caption text-muted-foreground">
                确认后会提供给此工作台的 AI 助手。请仅填写业务约定，勿包含敏感信息、数据记录或代码。
            </p>
            <div className="flex justify-end gap-2">
                <Button size="sm" type="button" variant="ghost" onClick={cancel}>
                    取消
                </Button>
                <Button size="sm" disabled={!valid || !rule.title.trim() || !rule.requirement.trim()} type="submit">
                    确认保存规则
                </Button>
            </div>
        </form>
    )
}

type ListProps = { data: WorkspaceMemory; apply: (change: MemoryChange) => void; remove?: string; setRemove: (id?: string) => void }
function TaskList({ data, apply, remove, setRemove, onContinue, close }: ListProps & Pick<Props, "onContinue"> & { close: () => void }) {
    const { workspaceRevision, memoryRevision } = data
    const base = { workspaceRevision, memoryRevision }
    return (
        <section className="grid gap-2">
            <h3 className="font-medium">制作任务</h3>
            {!data.tasks.length && <p className="text-muted-foreground">暂无已保存的制作任务。</p>}
            {data.tasks.map((t) => {
                const change = (state: Extract<MemoryChange, { action: "task" }>["state"]) =>
                    apply({ ...base, action: "task", id: t.id, revision: t.revision, state })
                return (
                    <div className="grid min-w-0 gap-2 rounded-md border p-3" key={t.id}>
                        <p className="text-caption text-muted-foreground">
                            {t.goal === "create" ? "创建工作台" : "调整工作台"} · 版本 {t.workspaceRevision} ·{" "}
                            {{ active: "制作中", paused: "已暂停", cancelled: "已取消", completed: "已完成" }[t.status]}
                            {t.allOrNothing && " · 全部完成后交付"}
                        </p>
                        <TaskSummary
                            progress={t.progress}
                            onResume={
                                t.status === "active"
                                    ? (itemId) => apply({ ...base, action: "resumeItem", id: t.id, revision: t.revision, itemId })
                                    : undefined
                            }
                        />
                        {t.needsReview.length > 0 && (
                            <p className="text-warning">
                                待复核 ·{" "}
                                {t.progress.items
                                    .filter((i) => t.needsReview.includes(i.id))
                                    .map((i) => i.requirement)
                                    .join("、")}
                            </p>
                        )}
                        <div className="flex flex-wrap gap-2">
                            {t.status === "active" && (
                                <>
                                    <Button
                                        size="xs"
                                        disabled={!onContinue || (!t.progress.interrupted && !t.progress.items.some(isActiveTask))}
                                        onClick={() => {
                                            onContinue?.({ id: t.id, revision: t.revision, memoryRevision })
                                            close()
                                        }}
                                    >
                                        继续完善
                                    </Button>
                                    <Button size="xs" variant="outline" onClick={() => change("pause")}>
                                        暂停制作
                                    </Button>
                                </>
                            )}
                            {t.status === "paused" && (
                                <Button variant="outline" size="xs" onClick={() => change("resume")}>
                                    恢复制作
                                </Button>
                            )}
                            {t.status === "active" || t.status === "paused" ? (
                                <Button size="xs" variant="ghost" onClick={() => change("cancel")}>
                                    取消制作
                                </Button>
                            ) : (
                                <Button size="xs" variant="ghost" onClick={() => (remove === t.id ? change("remove") : setRemove(t.id))}>
                                    {remove === t.id ? "确认清除" : "清除记录"}
                                </Button>
                            )}
                        </div>
                        {!onContinue && t.status === "active" && (
                            <p className="text-caption text-muted-foreground">请先保存草稿并选择工作台完整范围。</p>
                        )}
                    </div>
                )
            })}
        </section>
    )
}

function RuleList({
    data,
    saved,
    apply,
    remove,
    setRemove,
    setEdit,
}: ListProps & Pick<Props, "saved"> & { setEdit: (edit: Edit) => void }) {
    const { workspaceRevision, memoryRevision } = data
    const base = { workspaceRevision, memoryRevision }
    return (
        <section className="grid gap-2">
            <div className="flex items-center justify-between">
                <h3 className="font-medium">业务规则</h3>
                <Button size="xs" variant="outline" onClick={() => setEdit({ rule: { title: "", requirement: "" } })}>
                    新增规则
                </Button>
            </div>
            {!data.rules.length && <p className="text-muted-foreground">暂无已确认的业务规则。</p>}
            {data.rules.map((r) => {
                const change = (state: Extract<MemoryChange, { action: "rule" }>["state"]) =>
                    apply({ ...base, action: "rule", id: r.id, revision: r.revision, state })
                const { title, requirement, componentId, queryId, overrides } = r
                return (
                    <div className="grid min-w-0 gap-1 border-t pt-2 wrap-anywhere" key={r.id}>
                        <p className="font-medium">{title}</p>
                        <p>{requirement}</p>
                        <p className="text-caption text-muted-foreground">
                            {componentId
                                ? "组件 · " + (saved.document.components.find((c) => c.id === componentId)?.title ?? "已移除")
                                : queryId
                                  ? "查询 · " + queryId
                                  : "整个工作台"}
                            {overrides && " · 覆盖 " + (data.rules.find((rule) => rule.id === overrides)?.title ?? "已移除的规则")} ·{" "}
                            {{ confirmed: "生效中", disabled: "已停用", needs_review: "待复核" }[r.status]}
                        </p>
                        <div className="flex gap-2">
                            <Button
                                size="xs"
                                variant="outline"
                                onClick={() => setEdit({ prior: r, rule: { title, requirement, componentId, queryId, overrides } })}
                            >
                                修改
                            </Button>
                            {r.status !== "needs_review" && (
                                <Button size="xs" variant="ghost" onClick={() => change(r.status === "confirmed" ? "disable" : "enable")}>
                                    {r.status === "confirmed" ? "停用" : "启用"}
                                </Button>
                            )}
                            <Button size="xs" variant="ghost" onClick={() => (remove === r.id ? change("remove") : setRemove(r.id))}>
                                {remove === r.id ? "确认删除" : "删除"}
                            </Button>
                            {remove === r.id && (
                                <Button size="xs" variant="ghost" onClick={() => setRemove(undefined)}>
                                    取消
                                </Button>
                            )}
                        </div>
                    </div>
                )
            })}
        </section>
    )
}

function PendingRules({ data, proposals, setProposals, setEdit }: Pick<Props, "proposals" | "setProposals"> & {
    data: WorkspaceMemory; setEdit: (edit: Edit) => void
}) {
    return proposals?.map(proposal => {
        const prior = data.rules.find(r => r.id === proposal.replaces)
        const expired = proposal.memoryRevision !== data.memoryRevision || proposal.workspaceRevision !== data.workspaceRevision ||
            (!!proposal.replaces && !prior)
        const recheck = expired && !proposal.replaces && !proposal.rule.overrides && !data.restrictedRules &&
            proposal.workspaceRevision + 1 === data.workspaceRevision
        return (
            <div key={JSON.stringify([proposal.rule.componentId, proposal.rule.queryId, proposal.rule.title])}
                className="flex min-w-0 flex-wrap items-center gap-2 rounded-md bg-muted p-2">
                <span className="mr-auto break-all">{expired ? "规则提案已过期，请重新核对。" : "AI 建议 · " + proposal.rule.title}</span>
                {(!expired || recheck) && (
                    <Button variant="outline" size="xs" onClick={() => setEdit({ rule: proposal.rule, prior, suggested: proposal })}>
                        {expired ? "重新核对" : "查看提案"}
                    </Button>
                )}
                <Button variant="ghost" size="xs" onClick={() => setProposals(items => items?.filter(p => p !== proposal))}>
                    忽略
                </Button>
            </div>
        )
    })
}

function MemoryPanel({ saved, proposals, setProposals, onContinue, close }: Props & { close: () => void }) {
    const client = useQueryClient()
    const key = ["assistant-memory", saved.id, saved.revision]
    const [edit, setEdit] = useState<Edit>()
    const [remove, setRemove] = useState<string>()
    const query = useQuery({
        queryKey: key,
        queryFn: () => workspaceMemory(saved.id),
        retry: false,
        gcTime: 0,
        refetchOnWindowFocus: false,
    })
    const mutation = useMutation({
        mutationFn: (change: MemoryChange) => workspaceMemory(saved.id, change),
        onMutate: () => client.getQueryCache().find({ queryKey: key, exact: true }),
        onSuccess(data, change, original) {
            if (!original || client.getQueryCache().find({ queryKey: key, exact: true }) !== original) return
            client.setQueryData<WorkspaceMemory>(key, data)
            const confirmed = edit?.suggested
            if (confirmed && change.action === "saveRule") {
                // Only this successful, version-checked confirmation advances
                // its independent siblings. A concurrent writer never does.
                setProposals(items => !items?.includes(confirmed) ? items : items.filter(p => p !== confirmed).map(p =>
                    p.workspaceRevision === data.workspaceRevision && p.memoryRevision === change.memoryRevision &&
                    data.memoryRevision === change.memoryRevision + 1
                        ? { ...p, memoryRevision: data.memoryRevision } : p))
            }
            setEdit(undefined)
            setRemove(undefined)
        },
        retry: false,
    })
    const data = query.data
    if (query.isPending) return <p className="text-label">正在核对保存版本和读取范围…</p>
    if (!data || data.workspaceRevision !== saved.revision)
        return <p role="alert">{query.error?.message ?? "工作台已更新，请读取当前版本后重试。"}</p>
    const { memoryRevision, workspaceRevision } = data
    const base = { memoryRevision, workspaceRevision }
    return (
        <fieldset disabled={mutation.isPending} className="grid min-w-0 gap-4 text-label">
            {mutation.error && (
                <p className="text-destructive" role="alert">
                    {mutation.error.message}
                </p>
            )}
            {(data.restrictedRules > 0 || data.restrictedTasks > 0) && (
                <p role="status" className="text-warning">
                    有 {data.restrictedTasks} 组任务、{data.restrictedRules} 条规则的结构或权限无法核实，已暂停使用。
                    <Button
                        disabled={!data.restrictedSet}
                        type="button"
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                            remove === "restricted"
                                ? mutation.mutate({
                                      ...base,
                                      action: "clearRestricted",
                                      restrictedSet: data.restrictedSet!,
                                      restrictedTasks: data.restrictedTasks,
                                      restrictedRules: data.restrictedRules,
                                  })
                                : setRemove("restricted")
                        }
                    >
                        {remove === "restricted" ? "确认永久清除受限记录" : "清除受限记录"}
                    </Button>
                    {remove === "restricted" && (
                        <Button variant="ghost" size="xs" onClick={() => setRemove(undefined)}>
                            取消
                        </Button>
                    )}
                </p>
            )}
            {edit ? (
                <RuleForm
                    edit={edit}
                    saved={saved}
                    rules={data.rules}
                    cancel={() => {
                        mutation.reset()
                        setEdit(undefined)
                    }}
                    save={(rule) =>
                        mutation.mutate({
                            ...base,
                            action: "saveRule",
                            rule,
                            replace: edit.prior && { id: edit.prior.id, revision: edit.prior.revision },
                        })
                    }
                />
            ) : (
                <>
                    <PendingRules data={data} proposals={proposals} setProposals={setProposals} setEdit={setEdit} />
                    <TaskList
                        data={data}
                        apply={mutation.mutate}
                        remove={remove}
                        setRemove={setRemove}
                        onContinue={onContinue}
                        close={close}
                    />
                    <RuleList data={data} apply={mutation.mutate} remove={remove} setRemove={setRemove} saved={saved} setEdit={setEdit} />
                </>
            )}
        </fieldset>
    )
}

export function WorkspaceMemoryDialog(props: Props) {
    const [open, setOpen] = useState(false)
    const client = useQueryClient()
    useLayoutEffect(
        () =>
            onSourceScopeReset((owner, id) => {
                if (owner !== client || !workspaceSourceIds(props.saved.document).includes(id)) return
                setOpen(false)
                props.setProposals(undefined)
                client.removeQueries({ queryKey: ["assistant-memory", props.saved.id] })
            }),
        [props, client],
    )
    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <div className="flex shrink-0 items-center gap-2 border-b px-2 py-1">
                <Button size="xs" variant="ghost" disabled={props.disabled} onClick={() => setOpen(true)}>
                    <ListChecks />
                    制作进度与规则
                </Button>
                {!!props.proposals?.length && <span className="text-caption text-muted-foreground">有规则待确认</span>}
            </div>
            <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
                <DialogHeader>
                    <DialogTitle>制作进度与规则</DialogTitle>
                    <DialogDescription>仅用于当前工作台。继续完善会打开新对话，由你确认发送。</DialogDescription>
                </DialogHeader>
                {open && <MemoryPanel {...props} close={() => setOpen(false)} />}
            </DialogContent>
        </Dialog>
    )
}
