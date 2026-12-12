import { useEffect, useRef } from "react"
import { useBlocker, useNavigate, type NavigateOptions } from "react-router"
import { useWarnBeforeUnload } from "./use-warn-before-unload"

export function useDraftNavigation(dirty: boolean) {
    const navigate = useNavigate()
    const confirmedDestination = useRef<string | null>(null)
    const mounted = useRef(false)
    useEffect(() => {
        mounted.current = true
        return () => { mounted.current = false }
    }, [])
    const blocker = useBlocker(({ currentLocation, nextLocation }) => {
        const destination = nextLocation.pathname + nextLocation.search
        return dirty && destination !== confirmedDestination.current && destination !== currentLocation.pathname + currentLocation.search
    })
    useEffect(() => {
        if (blocker.state !== "blocked") return
        if (window.confirm("当前草稿尚未保存，确定离开吗？")) blocker.proceed()
        else blocker.reset()
    }, [blocker])
    useWarnBeforeUnload(dirty)
    return async function navigateConfirmed(destination: string, options?: NavigateOptions) {
        if (!mounted.current) return
        confirmedDestination.current = destination
        try {
            await navigate(destination, options)
        } finally {
            confirmedDestination.current = null
        }
    }
}
