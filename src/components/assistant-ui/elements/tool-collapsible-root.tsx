"use client"

import { useState, type ComponentProps, type CSSProperties } from "react"
import { useCollapsibleScrollLock } from "../utils/use-collapsible-scroll-lock"
import { CollapsibleRoot } from "./collapsible-root"

const duration = 200

export type ToolCollapsibleRootProps = Omit<ComponentProps<typeof CollapsibleRoot>, "open" | "onOpenChange"> & {
    open?: boolean
    onOpenChange?: (open: boolean) => void
    defaultOpen?: boolean
}

export function ToolCollapsibleRoot({ ref, open, onOpenChange, defaultOpen = false, ...props }: ToolCollapsibleRootProps) {
    const { rootRef, lockScroll } = useCollapsibleScrollLock(ref, duration)
    const [localOpen, setLocalOpen] = useState(defaultOpen)

    function changeOpen(next: boolean) {
        lockScroll()
        if (open === undefined) setLocalOpen(next)
        onOpenChange?.(next)
    }

    return (
        <CollapsibleRoot
            ref={rootRef}
            open={open ?? localOpen}
            onOpenChange={changeOpen}
            style={{ "--animation-duration": `${duration}ms` } as CSSProperties}
            {...props}
        />
    )
}
