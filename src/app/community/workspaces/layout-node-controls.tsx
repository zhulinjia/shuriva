import { ArrowDown, ArrowUp, SlidersHorizontal } from "lucide-react"
import type { LayoutContainer, LayoutNode, LayoutOperation, LayoutPanel, LayoutPatch } from "@shared/schemas/workspace-blocks/layout"
import { layoutNodes, nodeId } from "@shared/workspace-layout"
import { createClientId } from "@shared/client-id"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { NativeSelect } from "@/components/ui/native-select"

type Parent = LayoutContainer | LayoutPanel
type Patch = (changes: LayoutPatch) => void
export type LayoutControls = {
    root: LayoutContainer
    disabled: boolean
    showFilters: boolean
    label: (node: LayoutNode) => string
    change: (action: LayoutOperation, notice?: string, trigger?: HTMLButtonElement) => void
}

function NumberInput({ label, name, value, placeholder, onChange }: {
    label: string
    name: string
    value?: number
    placeholder: string
    onChange: (next: number | null) => void
}) {
    return <label className="inline-flex items-center gap-1.5 text-caption text-muted-foreground">{name}
        <Input type="number" step="any" aria-label={label + name} className="h-7 w-16 px-1 text-foreground"
            placeholder={placeholder} value={value ?? ""}
            onChange={event => onChange(event.target.value ? event.target.valueAsNumber : null)} />
    </label>
}

export function FlowControls({ node, controls }: { node: LayoutContainer; controls: LayoutControls }) {
    const { root, label, change } = controls
    const title = label(node)
    const patch: Patch = changes => change({ type: "layout.patch", nodeId: node.id, changes })
    const filterIndex = node.filtersBeforeId === null ? node.children.length :
        Math.max(0, node.children.findIndex(child => nodeId(child) === node.filtersBeforeId))
    return <>
        <NativeSelect size="sm" aria-label={title + "排列方向"} value={node.direction}
            onChange={event => patch({ direction: event.target.value === "horizontal" ? "horizontal" : "vertical" })}>
            <option value="vertical">纵向排列</option>
            <option value="horizontal">横向排列</option>
        </NativeSelect>
        <NumberInput label={title} name="间距" value={node.gap} placeholder="16" onChange={gap => patch({ gap })} />
        <NativeSelect size="sm" aria-label={title + "对齐"} value={node.align ?? "stretch"} onChange={event => {
            const align = event.target.value
            if (align === "start" || align === "end" || align === "center" || align === "stretch") patch({ align })
        }}>
            <option value="stretch">拉伸</option>
            <option value="start">起始对齐</option>
            <option value="center">居中对齐</option>
            <option value="end">末端对齐</option>
        </NativeSelect>
        {node.direction === "horizontal" && <label className="flex items-center gap-2 text-label">
            <Checkbox aria-label={title + "允许换行"} checked={node.wrap !== false}
                onCheckedChange={wrap => patch({ wrap })} />允许换行
        </label>}
        {root === node && controls.showFilters && <NativeSelect size="sm" className="max-w-full" aria-label="页面筛选位置"
            value={filterIndex} onChange={event => {
                const child = node.children[Number(event.target.value)]
                patch({ filtersBeforeId: child ? nodeId(child) : null })
            }}>
            {node.children.map((child, index) => <option key={nodeId(child)} value={index}>
                {index === 0 ? "筛选在开头" : "筛选在「" + label(child) + "」前"}
            </option>)}
            <option value={node.children.length}>筛选在末尾</option>
        </NativeSelect>}
    </>
}

type Entry = { node: LayoutNode; parent: Parent; controls: LayoutControls }

// Crossing the boundary moves the whole tab. Within it, move just the selected node.
function moved(parent: Parent, index: number, to: number): LayoutOperation {
    const items = parent.children
    const node = items[index]!
    const neighbor = items[to]!
    if (node.tab !== neighbor.tab) {
        const a = items.filter(item => item.tab === node.tab)
        const b = items.filter(item => item.tab === neighbor.tab)
        const children = items.slice()
        const start = Math.min(items.indexOf(a[0]!), items.indexOf(b[0]!))
        children.splice(start, a.length + b.length, ...(index < to ? [...b, ...a] : [...a, ...b]))
        return { type: "layout.replace", nodeId: parent.id, layout: { ...parent, children } }
    }
    const next = index < to ? items[to + 1] : neighbor
    return { type: "layout.move", nodeId: nodeId(node), parentId: parent.id, beforeId: next && nodeId(next) }
}

export function NodeActions({ node, parent, controls, expanded, toggle }: Entry & { expanded: boolean; toggle: () => void }) {
    const { change, label, disabled } = controls
    const title = label(node)
    const index = parent.children.indexOf(node)
    return <>
        <NumberInput label={title} name="权重" value={node.weight} placeholder="1"
            onChange={weight => change({ type: "layout.patch", nodeId: nodeId(node), changes: { weight } })} />
        <Button type="button" variant="ghost" size="icon-sm" aria-expanded={expanded}
            aria-label={"设置" + title + "布局"} title="设置布局" disabled={disabled} onClick={toggle}>
            <SlidersHorizontal aria-hidden />
        </Button>
        {([-1, 1] as const).map(step => {
            const name = step === -1 ? "上移" : "下移"
            return <Button type="button" key={step} variant="ghost" size="icon-sm" className="aria-disabled:opacity-40"
                aria-label={name + title} title={name} disabled={disabled || !parent.children[index + step]} focusableWhenDisabled
                onClick={event => change(moved(parent, index, index + step), title + "已" + name, event.currentTarget)}>
                {step < 0 ? <ArrowUp aria-hidden /> : <ArrowDown aria-hidden />}
            </Button>
        })}
    </>
}

function Destinations({ node, parent, controls }: Entry) {
    const { root, label, change } = controls
    const excluded = new Set(layoutNodes(node))
    const options = layoutNodes(root).flatMap(target => {
        if (target.type === "component" || excluded.has(target)) return []
        const entries = [...new Set(target.children.map(child => child.tab))]
        return entries.map(tab => {
            const end = target.children.findLastIndex(child => child.tab === tab)
            const sibling = target.children.slice(end + 1).find(child => child !== node)
            return { target, tab, beforeId: sibling ? nodeId(sibling) : undefined }
        })
    })
    if (options.length < 2) return null
    return <NativeSelect size="sm" aria-label={label(node) + "所属区域"} className="max-w-full"
        value={options.findIndex(option => option.target === parent && option.tab === node.tab)}
        onChange={event => {
            const option = options[Number(event.target.value)]
            if (option) change({ type: "layout.move", nodeId: nodeId(node), parentId: option.target.id,
                ...(option.tab && { tab: option.tab }), ...(option.beforeId && { beforeId: option.beforeId }) })
        }}>
        {options.map(({ target, tab }, index) => <option key={index} value={index}>
            位于{label(target)}{tab && " · " + tab}
        </option>)}
    </NativeSelect>
}

export function NodeSettings({ node, parent, controls }: Entry) {
    const { change, label } = controls
    const title = label(node)
    const id = nodeId(node)
    const patch: Patch = changes => change({ type: "layout.patch", nodeId: id, changes })
    function group() {
        const { weight, basis, tab, ...child } = node
        const wrapper: LayoutContainer = { type: "container", id: createClientId(), direction: "horizontal",
            ...(weight && { weight }), ...(basis && { basis }), ...(tab && { tab }), children: [child] }
        const children = parent.children.map(item => item === node ? wrapper : item)
        const anchor = parent.type === "container" && parent.filtersBeforeId === id ? { filtersBeforeId: wrapper.id } : {}
        change({ type: "layout.replace", nodeId: parent.id, layout: { ...parent, ...anchor, children } },
            "已创建横向分区，可在其他组件的布局设置中移入此分区。")
    }
    function dissolve() {
        if (node.type !== "container") return
        const items = node.children.map(child => ({
            ...child, ...(node.tab && { tab: node.tab }),
            ...(node.children.length === 1 && node.weight && { weight: node.weight }),
            ...(node.children.length === 1 && node.basis && { basis: node.basis }),
        }))
        const children = parent.children.flatMap(item => item === node ? items : [item])
        const anchor = parent.type === "container" && parent.filtersBeforeId === id ? { filtersBeforeId: nodeId(items[0]!) } : {}
        change({ type: "layout.replace", nodeId: parent.id, layout: { ...parent, ...anchor, children } }, "已将分区内容放回上一级。")
    }
    return <fieldset disabled={controls.disabled} className="mb-2 flex min-w-0 flex-wrap items-center gap-3 rounded-md bg-muted/60 p-2">
        {node.type === "container" && <FlowControls node={node} controls={controls} />}
        <NumberInput label={title} name="期望宽度" value={node.basis} placeholder="不限" onChange={basis => patch({ basis })} />
        <NumberInput label={title} name="高度" value={node.height} placeholder="自动" onChange={height => patch({ height })} />
        <Destinations node={node} parent={parent} controls={controls} />
        <Button type="button" variant="outline" size="sm" onClick={group}>新建分区并移入</Button>
        {node.type === "container" && <Button type="button" variant="outline" size="sm" onClick={dissolve}>解散分区</Button>}
    </fieldset>
}
