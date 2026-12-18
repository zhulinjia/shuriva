import { useLayoutEffect } from "react"

function useReportFlag(value: boolean, report?: (value: boolean) => void) {
    // The shell must see the same leave state as the controls in the first painted frame.
    useLayoutEffect(() => {
        report?.(value)
    }, [value, report])

    useLayoutEffect(() => () => report?.(false), [report])
}

export function useReportDirty(dirty: boolean, onDirtyChange: (dirty: boolean) => void) {
    useReportFlag(dirty, onDirtyChange)
}

export function useReportPending(pending: boolean, onPendingChange?: (pending: boolean) => void) {
    useReportFlag(pending, onPendingChange)
}
