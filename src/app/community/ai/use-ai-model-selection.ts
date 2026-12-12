import { providerListQuery } from "../queries"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import type { AiModelSelection } from "@shared/schemas/ai-settings"

export function useAiModelSelection(initial?: AiModelSelection, enabled = true) {
    const providers = useQuery({ ...providerListQuery, enabled })
    const [selection, setSelection] = useState<AiModelSelection | undefined>(initial)
    return { providers, selection, setSelection }
}
