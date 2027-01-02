import { createContext, useContext, useLayoutEffect } from "react"

export type BlockStatus = "loading" | "ready" | "failed" | "stale" | "unread"
type Register = (status: BlockStatus) => () => void
export const BlockStatusContext = createContext<Register | null>(null)

// Each mounted query and rendering fallback owns one registration. Unmounting a detail, page or version releases it.
export function useBlockStatus(status: BlockStatus | undefined) {
    const register = useContext(BlockStatusContext)
    useLayoutEffect(() => {
        if (register && status) return register(status)
    }, [register, status])
}

export function BlockIssue({ status }: { status: "loading" | "failed" }) {
    useBlockStatus(status)
    return null
}
