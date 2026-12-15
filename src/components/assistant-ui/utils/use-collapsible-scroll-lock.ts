import { useScrollLock } from "@assistant-ui/react"
import { useImperativeHandle, useRef, type Ref } from "react"

// Keep the scroll lock attached even when a caller also needs the collapsible root.
export function useCollapsibleScrollLock(ref: Ref<HTMLDivElement> | undefined, duration: number) {
    const rootRef = useRef<HTMLDivElement>(null)
    const lockScroll = useScrollLock(rootRef, duration)
    useImperativeHandle<HTMLDivElement | null, HTMLDivElement | null>(ref, () => rootRef.current, [])
    return { rootRef, lockScroll }
}
