import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { useBlocker } from "react-router"
import { useWarnBeforeUnload } from "@/hooks/use-warn-before-unload"
import { ApiError } from "@/services/api/http"
import { workspaceEditorKey } from "./navigation"

export function useCommunityLeave(onLogout: () => Promise<void>, safeDestination: RefObject<string | null>, onDiscard: () => void) {
    const [dirty, setDirty] = useState(false)
    const [saving, setSaving] = useState(false)
    const [confirmLogout, setConfirmLogout] = useState(false)
    const [loggingOut, setLoggingOut] = useState(false)
    const [logoutError, setLogoutError] = useState(false)
    const pending = saving || loggingOut
    // React Router replaces its blocker in a passive effect. Even the previous
    // callback must read the leave state of the currently visible editor.
    const protectedNavigation = useRef(false)
    useLayoutEffect(() => {
        protectedNavigation.current = dirty || pending
    }, [dirty, pending])
    const blocker = useBlocker(({ currentLocation, nextLocation }) => {
        if (!protectedNavigation.current) return false
        const destination = nextLocation.pathname + nextLocation.search
        if (destination === safeDestination.current) return false
        return (
            destination !== currentLocation.pathname + currentLocation.search ||
            workspaceEditorKey(currentLocation) !== workspaceEditorKey(nextLocation)
        )
    })
    // Ignore attempts made during a write. Never replay a navigation after saving.
    useEffect(() => {
        if (blocker.state === "blocked" && (pending || !dirty)) blocker.reset()
    }, [blocker, pending, dirty])
    useWarnBeforeUnload(dirty || saving)

    async function logout() {
        if (pending) return
        setConfirmLogout(false)
        setLogoutError(false)
        setLoggingOut(true)
        try {
            await onLogout()
        } catch (error) {
            if (!(error instanceof ApiError && error.status === 401)) setLogoutError(true)
        } finally {
            setLoggingOut(false)
        }
    }

    return {
        setDirty,
        setSaving,
        logoutError,
        handleLogout() {
            if (pending) return
            if (dirty) setConfirmLogout(true)
            else void logout()
        },
        dialog: {
            open: dirty && !pending && (confirmLogout || blocker.state === "blocked"),
            title: confirmLogout ? "放弃未保存的修改并退出登录？" : "放弃未保存的修改并离开？",
            description: "未保存的修改将被丢弃，已保存的内容不会受到影响。",
            cancelLabel: "继续编辑",
            confirmLabel: confirmLogout ? "放弃并退出" : "放弃并离开",
            onOpenChange(open: boolean) {
                if (open) return
                setConfirmLogout(false)
                blocker.reset?.()
            },
            onConfirm() {
                if (pending) return
                if (confirmLogout) void logout()
                else if (blocker.state === "blocked") {
                    onDiscard()
                    blocker.proceed()
                }
            },
        },
    }
}
