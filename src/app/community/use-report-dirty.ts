import { useEffect } from "react"

export function useReportDirty(dirty: boolean, onDirtyChange: (dirty: boolean) => void) {
    useEffect(() => {
        onDirtyChange(dirty)
    }, [dirty, onDirtyChange])

    useEffect(() => () => onDirtyChange(false), [onDirtyChange])
}
