import { useCallback, useLayoutEffect, useRef } from "react"

// For UI events only. Children keep a stable handler and always act on the last committed state.
export function useEventCallback<Args extends unknown[], Result>(handler: (...args: Args) => Result) {
    const current = useRef(handler)
    useLayoutEffect(() => { current.current = handler }, [handler])
    return useCallback((...args: Args) => current.current(...args), [])
}
