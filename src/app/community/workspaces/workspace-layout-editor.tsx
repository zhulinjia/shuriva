import { useLayoutEffect, useRef, useState, type ComponentProps } from "react"
import { ArrowDown, ArrowUp, PanelsTopLeft } from "lucide-react"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { viewLabels } from "@shared/schemas/workspace-blocks/record-view"
import { blockOwner, subviewOf } from "@shared/workspace-subviews"
import {
    moveCell, panelOrder, occupiesCell, orderVisibleComponents, setComponentWidth, workspaceWidthLabels, type WorkspaceWidth,
} from "@shared/workspace-layout"
import type { EditTarget } from "@/components/workspace-blocks/container/panel-context"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { ComponentMenu } from "./component-menu"
import { hiddenComponentIds, manageComponent } from "./component-management"

type Component = WorkspaceDocument["components"][number]
type Props = {
    document: WorkspaceDocument; onApply?: (document: WorkspaceDocument) => void; target: EditTarget
}

function isWidth(value: string): value is WorkspaceWidth {
    return Object.hasOwn(workspaceWidthLabels, value)
}

export function WorkspaceLayoutEditor({ document, onApply, target }: Props) {
    const [baseline, setBaseline] = useState<WorkspaceDocument | null>(null)
    const open = baseline === document
    return <Dialog open={open} onOpenChange={next => setBaseline(next ? document : null)}>
        <DialogTrigger render={(
            <Button type="button" variant="ghost" size="sm" className="gap-1 aria-disabled:opacity-40 @max-4xl:size-8 @max-4xl:px-0"
                disabled={!onApply} focusableWhenDisabled aria-label="调整布局" title="调整布局与管理组件" />
        )}>
            <PanelsTopLeft aria-hidden />
            <span className="@max-4xl:hidden">调整布局</span>
        </DialogTrigger>
        {open && <LayoutDialog document={document} onApply={onApply} target={target} close={() => setBaseline(null)} />}
    </Dialog>
}

function useLayoutDraft({ document, onApply, close, target }: Props & { close: () => void }) {
    const [draft, setDraft] = useState(document)
    const [notice, setNotice] = useState("")
    const [error, setError] = useState("")
    const [renaming, rename] = useState<{ id: string; name: string }>()
    const movedButton = useRef<HTMLButtonElement | null>(null)
    useLayoutEffect(() => {
        // Restore focus lost during the DOM move before the next keyboard action.
        const trigger = movedButton.current
        movedButton.current = null
        if (trigger?.isConnected && trigger.ownerDocument.activeElement === trigger.ownerDocument.body) trigger.focus()
    }, [draft])
    const rows = panelOrder(draft.components.filter(occupiesCell))
    const hidden = hiddenComponentIds(draft)
    const changed = JSON.stringify(document) !== JSON.stringify(draft)
    function reorder(ordered: Component[]) {
        if (!onApply) return
        setDraft({ ...draft, components: orderVisibleComponents(draft.components, ordered) })
        setError("")
    }
    function move(index: number, to: number, trigger: HTMLButtonElement) {
        if (!onApply || !rows[to]) return
        movedButton.current = trigger.ownerDocument.activeElement === trigger ? trigger : null
        const next = moveCell(rows, index, to)
        reorder(next)
        const row = rows[index]!
        setNotice(row.title + "已移到第 " + (next.indexOf(row) + 1) + " 位")
    }
    function resize(index: number, value: string) {
        if (value !== "auto" && !isWidth(value)) return
        const next = rows.slice()
        const item = { ...next[index]! }
        setComponentWidth(item, value)
        next[index] = item
        reorder(next)
    }
    function apply(id?: string) {
        if (!onApply || renaming) return
        if (changed) onApply(draft)
        close()
        if (id) target.select(id)
    }
    const controls: ComponentProps<typeof ComponentMenu>["controls"] = {
        renaming, rename,
        changed, disabled: !onApply, onSelect: target.disabled ? undefined : apply,
        onChange(id, change) {
            if (!onApply) return false
            try {
                setDraft(manageComponent(draft, id, change))
                setError("")
                setNotice(change.action === "duplicate" ? "已添加副本。副本不复制显示脚本或操作授权，写入仍需逐次授权。" :
                    change.action === "recordActions" ? "已调整记录操作。应用布局只保存设置，不会写入业务数据或修改授权。" :
                    change.action === "borrowLayout" ? "已借用展示。应用布局后保存，两个组件可独立调整。" :
                    change.action === "recordLayout" ? "已调整记录展示。应用布局后保存，原表格的列设置和操作保持不变。" :
                    change.action === "remove" ? "已从布局中移除该组件及其子组件。取消可放弃本次更改。" : "")
                return true
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : "无法完成本次修改。")
                return false
            }
        },
    }
    return { draft, rows, hidden, resize, move, controls, notice, error, apply }
}

function ComponentRow({ item, layout, index, depth = 0 }: {
    item: Component; layout: ReturnType<typeof useLayoutDraft>; index: number; depth?: number
}) {
    const { title, id } = item
    const { hidden, controls, move, resize, rows } = layout
    const children = layout.draft.components.filter(child => blockOwner(child) === id)
    const panel = "panel" in item && item.panel
    const form = item.type === "table" && !item.form?.standalone ? item.form : undefined
    const operations = form?.operations.map(operation => {
        if (operation !== "update") return operation === "insert" ? "新增" : "删除"
        return form.updateEntry === "row" ? "单条编辑" : form.updateEntry === "both" ? "行内及工具栏编辑" : "工具栏编辑"
    })
    const childType = subviewOf(item) ? "组件明细" : item.type === "detail" ? "行详情" : "关联记录"
    return <li>
        <div className="flex min-w-0 flex-wrap items-center gap-1 py-2" style={{ paddingLeft: depth * 16 }}>
            <span className="w-5 shrink-0 text-caption text-muted-foreground tabular-nums">{depth ? "↳" : index + 1}</span>
            <span className="min-w-0 flex-1 pr-1 text-label wrap-anywhere">
                {title}
                {hidden.has(id) && <span className="ml-1 text-xs text-muted-foreground">{item.layout?.hidden ? "已隐藏" : "随上级隐藏"}</span>}
                {!!depth && <span className="ml-1 text-xs text-muted-foreground">{childType}</span>}
                {panel && <span className="block text-caption text-muted-foreground">{[panel.title, panel.tab].filter(Boolean).join(" · ")}</span>}
                {"recordView" in item && item.recordView && <span className="text-caption text-muted-foreground"> {viewLabels[item.recordView.kind]}</span>}
                {operations && <span className="block text-caption text-muted-foreground">{operations.join(" · ")}</span>}
            </span>
            {!depth && <>
                <NativeSelect size="sm" aria-label={title + "宽度"} value={item.layout?.width ?? "auto"} disabled={controls.disabled}
                    onChange={event => resize(index, event.target.value)}>
                    <option value="auto">自动</option>
                    {Object.entries(workspaceWidthLabels).map(([width, label]) => <option key={width} value={width}>{label}</option>)}
                </NativeSelect>
                <Button type="button" variant="ghost" size="icon-sm" className="aria-disabled:opacity-40"
                    aria-label={"上移" + title} title="上移" disabled={controls.disabled || index === 0} focusableWhenDisabled
                    onClick={event => move(index, index - 1, event.currentTarget)}><ArrowUp aria-hidden /></Button>
                <Button type="button" variant="ghost" size="icon-sm" className="aria-disabled:opacity-40"
                    aria-label={"下移" + title} title="下移" disabled={controls.disabled || index === rows.length - 1} focusableWhenDisabled
                    onClick={event => move(index, index + 1, event.currentTarget)}><ArrowDown aria-hidden /></Button>
            </>}
            <ComponentMenu item={item} document={layout.draft} controls={controls} nested={!!depth}
                hasDetail={children.some(child => child.type === "detail" && child.rowFrom)}
                query={item.type !== "placeholder" ? layout.draft.queries.find(q => q.id === item.queryId) : undefined} />
        </div>
        {!!children.length && <ol>{children.map(child => <ComponentRow key={child.id} item={child} layout={layout}
            index={index} depth={depth + 1} />)}</ol>}
    </li>
}

function LayoutDialog(props: Props & { close: () => void }) {
    const layout = useLayoutDraft(props)
    return <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 sm:max-w-xl">
        <DialogHeader className="gap-1 pr-8">
            <DialogTitle>调整布局与管理组件</DialogTitle>
            <DialogDescription>应用后自动保存。复制或删除主组件会包含其子组件。
                {layout.rows.some(item => "panel" in item && item.panel) && "跨分组或标签页移动时，将一起移动整组或整页。"}</DialogDescription>
        </DialogHeader>
        <ol className="min-h-0 divide-y overflow-y-auto overscroll-contain">
            {layout.rows.map((item, index) => <ComponentRow key={item.id} item={item} layout={layout} index={index} />)}
        </ol>
        <DialogFooter className="flex-row flex-wrap items-center justify-end">
            {layout.error ? <p role="alert" className="basis-full text-xs wrap-anywhere text-destructive">{layout.error}</p> :
                layout.notice && <p role="status" className="basis-full text-xs wrap-anywhere text-muted-foreground">{layout.notice}</p>}
            <Button type="button" variant="outline" onClick={props.close}>取消</Button>
            <Button type="button" disabled={!layout.controls.changed || !!layout.controls.renaming || !props.onApply}
                onClick={() => layout.apply()}>应用布局</Button>
        </DialogFooter>
    </DialogContent>
}
