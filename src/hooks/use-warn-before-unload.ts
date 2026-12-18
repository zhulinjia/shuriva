import { useLayoutEffect } from "react"

export function useWarnBeforeUnload(enabled: boolean | (() => boolean)) {
    useLayoutEffect(() => {
        if (!enabled) return

        function warn(event: BeforeUnloadEvent) {
            if (typeof enabled === "function" && !enabled()) return
            event.preventDefault()
            event.returnValue = ""
        }
        window.addEventListener("beforeunload", warn)
        return () => window.removeEventListener("beforeunload", warn)
    }, [enabled])
}
