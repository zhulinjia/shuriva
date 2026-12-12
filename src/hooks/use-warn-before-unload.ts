import { useEffect } from "react"

export function useWarnBeforeUnload(enabled: boolean) {
    useEffect(() => {
        if (!enabled) return

        function warn(event: BeforeUnloadEvent) {
            event.preventDefault()
            event.returnValue = ""
        }
        window.addEventListener("beforeunload", warn)
        return () => window.removeEventListener("beforeunload", warn)
    }, [enabled])
}
