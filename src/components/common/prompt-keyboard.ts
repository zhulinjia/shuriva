import type { KeyboardEvent } from "react"

export function handlePromptKey(event: KeyboardEvent<HTMLTextAreaElement>, send: () => void, collapse?: () => void) {
    // Some input methods clear isComposing before the key that commits a candidate.
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    if (event.key === "Escape" && collapse) {
        event.preventDefault()
        collapse()
        return
    }
    if (event.key !== "Enter" || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return
    event.preventDefault()
    if (!event.repeat) send()
}
