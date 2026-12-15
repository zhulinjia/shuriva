import { useEffect } from "react"

function useReportFlag(value: boolean, report?: (value: boolean) => void) {
    useEffect(() => {
        report?.(value)
    }, [value, report])

    useEffect(() => () => report?.(false), [report])
}

export function useReportDirty(dirty: boolean, onDirtyChange: (dirty: boolean) => void) {
    useReportFlag(dirty, onDirtyChange)
}

export function useReportPending(pending: boolean, onPendingChange?: (pending: boolean) => void) {
    useReportFlag(pending, onPendingChange)
}
