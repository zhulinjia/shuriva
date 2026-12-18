import { useId, useState } from "react"
import { Copy, Ellipsis, FolderInput, RotateCcw, Trash2 } from "lucide-react"
import type { WorkspaceSummary } from "@shared/schemas/workspace-summary"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
    DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { ChooseAction, Prompt, useWorkspaceManagement } from "./use-workspace-management"

export function WorkspaceMenu({ workspace, choose, disabled }: {
    workspace: WorkspaceSummary; choose: ChooseAction; disabled: boolean
}) {
    return <DropdownMenu>
        <DropdownMenuTrigger disabled={disabled} aria-label={"管理工作台 " + workspace.title}
            render={<Button size="icon" variant="ghost" title="更多操作" />}>
            <Ellipsis aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
            {workspace.trashedAt ? <>
                <DropdownMenuItem onClick={() => choose(workspace, "restore")}><RotateCcw />恢复工作台</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => choose(workspace, "delete")}><Trash2 />永久删除</DropdownMenuItem>
            </> : <>
                <DropdownMenuItem onClick={() => choose(workspace, "group")}><FolderInput />设置分组</DropdownMenuItem>
                <DropdownMenuItem disabled={workspace.unavailable} onClick={() => choose(workspace, "duplicate")}>
                    <Copy />创建副本
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => choose(workspace, "trash")}><Trash2 />移至回收站</DropdownMenuItem>
            </>}
        </DropdownMenuContent>
    </DropdownMenu>
}

const prompts = {
    group: { title: "设置分组", submit: "保存分组", description: "选择已有分组或输入新名称。留空可移出分组。" },
    duplicate: { title: "创建工作台副本", submit: "创建副本", description: "副本使用原数据源，版本历史独立。复制的显示脚本默认暂停。" },
    trash: { title: "移至回收站？", submit: "移至回收站", description: "工作台将停止使用，可以在回收站恢复。数据源中的记录不受影响。" },
    delete: { title: "永久删除工作台？", submit: "确认永久删除", description: "工作台和全部历史版本将被永久删除，无法恢复。数据源中的记录不受影响。" },
}

export function ManagementDialog({ prompt, groups, state }: {
    prompt: Prompt; groups: string[]; state: ReturnType<typeof useWorkspaceManagement>
}) {
    const { workspace, action } = prompt
    const copy = action === "duplicate"
    const { title, submit, description } = prompts[action]
    const [value, setValue] = useState(copy ? workspace.title.slice(0, 117) + " 副本" : workspace.group ?? "")
    const groupList = useId()
    return <Dialog open onOpenChange={open => { if (!open) state.close() }}>
        <DialogContent showCloseButton={!state.pending} className="max-h-[90dvh] overflow-y-auto">
            <DialogHeader>
                <DialogTitle>{title}</DialogTitle>
                <DialogDescription className="wrap-anywhere">「{workspace.title}」{description}</DialogDescription>
            </DialogHeader>
            <form className="grid min-w-0 gap-4" onSubmit={event => { event.preventDefault(); state.submit(value) }}>
                {(copy || action === "group") && <label className="grid gap-1.5">
                    {copy ? "副本名称" : "分组名称"}
                    <Input value={value} onChange={e => setValue(e.target.value)} disabled={state.pending} required={copy}
                        maxLength={copy ? 120 : 60} placeholder={copy ? "输入副本名称" : "例如 运营分析"}
                        list={copy ? undefined : groupList} />
                </label>}
                {action === "group" && <datalist id={groupList}>{groups.map(group => <option key={group} value={group} />)}</datalist>}
                {state.error && <p className="text-sm text-destructive" role="alert">{state.error}</p>}
                <DialogFooter>
                    <Button type="button" variant="outline" disabled={state.pending} onClick={state.close}>取消</Button>
                    <Button type="submit" variant={action === "delete" ? "destructive" : "default"}
                        disabled={state.pending || (copy && !value.trim())}>{state.pending ? "处理中…" : submit}</Button>
                </DialogFooter>
            </form>
        </DialogContent>
    </Dialog>
}
