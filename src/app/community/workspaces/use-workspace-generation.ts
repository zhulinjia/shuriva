import { useEffect, useRef } from "react"
import { useMutation } from "@tanstack/react-query"
import type { GenerateWorkspaceRequest } from "@shared/schemas/generation"
import { generateWorkspace } from "@/services/api/ai"

export function useWorkspaceGeneration() {
    const lifetime = useRef<AbortSignal | null>(null)
    useEffect(() => {
        const controller = new AbortController()
        lifetime.current = controller.signal
        return () => controller.abort()
    }, [])

    return useMutation({
        mutationFn: (input: GenerateWorkspaceRequest) => {
            const signal = lifetime.current
            if (!signal || signal.aborted) throw new DOMException("Generation cancelled", "AbortError")
            return generateWorkspace(input, signal)
        },
    })
}
