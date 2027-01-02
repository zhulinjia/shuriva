import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type Dispatch, type SetStateAction } from "react"
import { createPortal } from "react-dom"

type Slots = Map<string, HTMLElement>
const SlotContext = createContext<Dispatch<SetStateAction<Slots>> | null>(null)

// A leaf only exists while its panel/tab is actually open.
export function LayoutSlot({ id }: { id: string }) {
    const change = useContext(SlotContext)!
    const slot = useRef<HTMLDivElement>(null)
    useLayoutEffect(() => {
        const target = slot.current!
        change(previous => new Map(previous).set(id, target))
        return () => change(previous => {
            if (previous.get(id) !== target) return previous
            const next = new Map(previous)
            next.delete(id)
            return next
        })
    }, [change, id])
    return <div ref={slot} className="contents" />
}

// React keys are normally scoped to one parent. Keep the portal and its host
// keyed by the leaf on the canvas so wrapping or moving it doesn't re-run reads.
function MountedBlock({ target, children }: { target: HTMLElement; children: ReactNode }) {
    const [host] = useState(() => {
        const element = document.createElement("div")
        element.className = "contents"
        return element
    })
    useLayoutEffect(() => {
        target.append(host)
        return () => host.remove()
    }, [host, target])
    return createPortal(children, host)
}

export function LayoutSlots({ children, render }: { children: ReactNode; render: (id: string) => ReactNode }) {
    const [slots, change] = useState<Slots>(() => new Map())
    return <SlotContext value={change}>
        {children}
        {Array.from(slots, ([id, target]) => <MountedBlock key={id} target={target}>{render(id)}</MountedBlock>)}
    </SlotContext>
}
