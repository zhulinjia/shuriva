import { useLayoutEffect, useRef, useState, type ComponentProps } from "react"
import { PanelsTopLeft } from "lucide-react"
import type { WorkspaceDocument } from "@shared/schemas/workspace"
import { viewLabels } from "@shared/schemas/workspace-blocks/record-view"
import { blockOwner, subviewOf } from "@shared/workspace-subviews"
import { applyLayout, layoutNodes, layoutRoot, nodeId } from "@shared/workspace-layout"
import { workspaceDocumentSchema } from "@shared/schemas/workspace"
import type { LayoutContainer, LayoutNode, LayoutPanel } from "@shared/schemas/workspace-blocks/layout"
import { layoutOperationSchema } from "@shared/schemas/workspace-blocks/layout"
import { FlowControls, NodeActions, NodeSettings, type LayoutControls } from "./layout-node-controls"
import type { EditTarget } from "@/components/workspace-blocks/container/panel-context"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { ComponentMenu } from "./component-menu"
import { hiddenComponentIds, manageComponent } from "./component-management"

type Component = WorkspaceDocument["components"][number]
type Props = {
    document: WorkspaceDocument; onApply?: (document: WorkspaceDocument) => void; target: EditTarget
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
    const root = layoutRoot(draft)
    const hidden = hiddenComponentIds(draft)
    const changed = JSON.stringify(document) !== JSON.stringify(draft)
    const components = new Map(draft.components.map(item => [item.id, item]))
    const sections = layoutNodes(root).filter(node => node.type === "container")
    const settings: LayoutControls = {
        root,
        disabled: !onApply || !!renaming,
        showFilters: draft.components.some(item => item.type !== "placeholder" && item.pageFilters?.length),
        label(node) {
            if (node.type === "panel") return node.title
            if (node.type === "component") return components.get(node.componentId)!.title
            return node === root ? "页面" : "分区 " + sections.indexOf(node)
        },
        change(action, message = "", trigger) {
            if (!onApply || renaming) return
            try {
                const parsed = layoutOperationSchema.safeParse(action)
                if (!parsed.success) throw new Error("权重和尺寸须为正数，间距可以为零。请核对布局设置。")
                const result = workspaceDocumentSchema.safeParse({ ...draft, layout: applyLayout(root, parsed.data) })
                if (!result.success) throw new Error(result.error.issues[0]?.message ?? "请检查布局。")
                movedButton.current = trigger?.ownerDocument.activeElement === trigger ? trigger ?? null : null
                setDraft(result.data)
                setError("")
                setNotice(message)
            } catch (reason) {
                setError(reason instanceof Error ? reason.message : "无法应用布局，请检查分组和位置。")
            }
        },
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
    return { draft, settings, components, hidden, controls, notice, error, apply }
}

type LayoutDraft = ReturnType<typeof useLayoutDraft>

function ComponentLabel({ item, layout, nested }: { item: Component; layout: LayoutDraft; nested: boolean }) {
    const form = item.type === "table" && !item.form?.standalone ? item.form : undefined
    const operations = form?.operations.map(operation => {
        if (operation !== "update") return operation === "insert" ? "新增" : "删除"
        return form.updateEntry === "row" ? "单条编辑" : form.updateEntry === "both" ? "行内及工具栏编辑" : "工具栏编辑"
    })
    const childType = subviewOf(item) ? "组件明细" : item.type === "detail" ? "行详情" : "关联记录"
    return <>
        {item.title}
        {layout.hidden.has(item.id) &&
            <span className="ml-1 text-xs text-muted-foreground">{item.layout?.hidden ? "已隐藏" : "随上级隐藏"}</span>}
        {nested && <span className="ml-1 text-xs text-muted-foreground">{childType}</span>}
        {"recordView" in item && item.recordView && <span className="text-caption text-muted-foreground"> {viewLabels[item.recordView.kind]}</span>}
        {operations && <span className="block text-caption text-muted-foreground">{operations.join(" · ")}</span>}
    </>
}

function LayoutRow({ layout, entry, owned, index }: {
    layout: LayoutDraft
    entry?: { parent: LayoutContainer | LayoutPanel; node: LayoutNode }
    owned?: Component
    index: number
}) {
    const [expanded, setExpanded] = useState(false)
    const { settings, draft, controls } = layout
    const node = entry?.node
    const item = node?.type === "component" ? layout.components.get(node.componentId) : owned
    const children = item ? draft.components.filter(child => blockOwner(child) === item.id) : []
    return <li>
        <div className="flex min-w-0 flex-wrap items-center gap-1 py-2">
            <span className="w-5 shrink-0 text-caption text-muted-foreground tabular-nums">{owned ? "↳" : index + 1}</span>
            <span className="min-w-12 flex-1 text-label wrap-anywhere">
                {node?.tab && <span className="mr-1 text-caption text-muted-foreground">{node.tab} ·</span>}
                {item ? <ComponentLabel item={item} layout={layout} nested={!!owned} /> : node && <strong>{settings.label(node)}</strong>}
                {node?.type === "container" &&
                    <span className="ml-1 text-caption text-muted-foreground">{node.direction === "horizontal" ? "横排" : "纵排"}</span>}
            </span>
            {entry && <NodeActions {...entry} controls={settings} expanded={expanded} toggle={() => setExpanded(!expanded)} />}
            {item && <ComponentMenu item={item} document={draft} controls={controls} nested={!!owned}
                hasDetail={children.some(child => child.type === "detail" && child.rowFrom)}
                query={item.type !== "placeholder" ? draft.queries.find(q => q.id === item.queryId) : undefined} />}
        </div>
        {entry && expanded && <NodeSettings {...entry} controls={settings} />}
        {node && node.type !== "component" && <ol className="ml-1 border-l pl-2">
            {node.children.map((child, position) => <LayoutRow key={nodeId(child)} layout={layout}
                entry={{ parent: node, node: child }} index={position} />)}
        </ol>}
        {!!children.length && <ol className="ml-1 border-l pl-2">
            {children.map((child, position) => <LayoutRow key={child.id} layout={layout} owned={child} index={position} />)}
        </ol>}
    </li>
}

function LayoutDialog(props: Props & { close: () => void }) {
    const layout = useLayoutDraft(props)
    const { root } = layout.settings
    return <DialogContent className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)_auto] gap-3 sm:max-w-2xl">
        <DialogHeader className="gap-1 pr-8">
            <DialogTitle>调整布局与管理组件</DialogTitle>
            <DialogDescription>应用后自动保存。复制或删除主组件会包含其子组件。
                横排时按权重分配空间，期望宽度决定换行。尺寸和间距以像素计。</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 min-w-0 overflow-y-auto overscroll-contain">
            <fieldset disabled={layout.settings.disabled} className="flex min-w-0 flex-wrap items-center gap-3 border-b pb-3">
                <FlowControls node={root} controls={layout.settings} />
            </fieldset>
            <ol className="divide-y">
                {root.children.map((node, index) => <LayoutRow key={nodeId(node)} layout={layout} entry={{ node, parent: root }} index={index} />)}
            </ol>
        </div>
        <DialogFooter className="flex-row flex-wrap items-center justify-end">
            {layout.error ? <p role="alert" className="basis-full text-xs wrap-anywhere text-destructive">{layout.error}</p> :
                layout.notice && <p role="status" className="basis-full text-xs wrap-anywhere text-muted-foreground">{layout.notice}</p>}
            <Button type="button" variant="outline" onClick={props.close}>取消</Button>
            <Button type="button" disabled={!layout.controls.changed || !!layout.controls.renaming || !props.onApply}
                onClick={() => layout.apply()}>应用布局</Button>
        </DialogFooter>
    </DialogContent>
}
