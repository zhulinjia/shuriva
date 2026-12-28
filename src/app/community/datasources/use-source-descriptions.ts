import type { DescriptionBatchRequest } from "@shared/schemas/source-descriptions"
import { createContext, useContext } from "react"

export type Progress = { table?: string; message: string; busy?: boolean; dictionaries?: boolean; error?: boolean; resume?: () => void }
export type DescriptionOptions = Omit<DescriptionBatchRequest, "cursor" | "dictionaries">
export function analyzingFields(state?: Progress) {
    return !!state?.busy && !state.dictionaries
}
type Jobs = {
    progress: ReadonlyMap<string, Progress>
    start: (id: string, options?: DescriptionOptions) => void
    stop: (id: string) => void
}

export const DescriptionContext = createContext<Jobs | null>(null)
export function useSourceDescriptions() {
    const jobs = useContext(DescriptionContext)
    if (!jobs) throw new Error("Missing description jobs")
    return jobs
}
