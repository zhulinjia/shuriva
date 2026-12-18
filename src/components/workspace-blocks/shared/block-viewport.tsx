import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Maximize2, Minimize2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { CloseOnEdit } from "./edit-target"

// Expand in place so a resize preserves selection, column overrides and keyboard focus.
// Keep body-level portals available for the filter, detail and settings dialogs.
export function BlockViewport({ title, kind, children }: { title: string; kind: "表格" | "图表"; children: (toggle: ReactNode, expanded: boolean) => ReactNode }) {
    const [expanded, setExpanded] = useState(false)
    const region = useRef<HTMLElement>(null)
    const trigger = useRef<HTMLButtonElement>(null)
    useLayoutEffect(() => {
        if (!expanded || !region.current) return
        const element = region.current
        const siblings: HTMLElement[] = []
        for (let node: HTMLElement | null = element; node?.parentElement && node.parentElement !== document.body; node = node.parentElement) {
            for (const child of node.parentElement.children) {
                if (child instanceof HTMLElement && child !== node && !child.inert) {
                    child.inert = true
                    siblings.push(child)
                }
            }
        }
        function exitFromPage(event: KeyboardEvent) {
            if (event.key !== "Escape" || event.defaultPrevented || event.target !== document.body) return
            if (document.querySelector('[role="dialog"], [role="alertdialog"], [data-slot="popover-content"], [data-slot="dropdown-menu-content"]')) return
            trigger.current?.focus({ preventScroll: true })
            setExpanded(false)
        }
        document.addEventListener("keydown", exitFromPage)
        const overflow = document.body.style.overflow
        document.body.style.overflow = "hidden"
        return () => {
            document.removeEventListener("keydown", exitFromPage)
            for (const sibling of siblings) sibling.inert = false
            document.body.style.overflow = overflow
        }
    }, [expanded])

    function toggle() {
        if (expanded) trigger.current?.focus({ preventScroll: true })
        setExpanded(!expanded)
    }
    const label = (expanded ? "退出" : "") + kind + "全屏"
    return (
        <section
            ref={region}
            aria-label={title}
            data-expanded={expanded}
            onKeyDown={(event) => {
                if (event.key !== "Escape" || !expanded || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return
                event.stopPropagation()
                toggle()
            }}
            className={expanded
                ? "fixed inset-0 z-40 flex min-w-0 flex-col overflow-auto bg-card [&>.isolate]:min-h-48 [&>.isolate]:flex-1 [&>.isolate>[data-slot=table-container]]:h-full [&>.isolate>[data-slot=table-container]]:max-h-full"
                : "min-w-0 rounded-lg border bg-card"}
        >
            <CloseOnEdit close={() => setExpanded(false)}>{children(
                <Button ref={trigger} type="button" size="icon-sm" variant="ghost" title={label} aria-label={label}
                    aria-pressed={expanded} onClick={toggle}>
                    {expanded ? <Minimize2 /> : <Maximize2 />}
                </Button>, expanded,
            )}</CloseOnEdit>
        </section>
    )
}
