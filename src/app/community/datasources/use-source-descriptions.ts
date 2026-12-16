import type { DescriptionTable } from "@shared/schemas/source-descriptions"
import { createContext, useContext } from "react"

export type Progress = { table?: string; message: string; busy?: boolean; error?: boolean }
type Jobs = {
    progress: ReadonlyMap<string, Progress>
    start: (id: string, table?: DescriptionTable) => void
    stop: (id: string) => void
}

export const DescriptionContext = createContext<Jobs | null>(null)
export function useSourceDescriptions() {
    const jobs = useContext(DescriptionContext)
    if (!jobs) throw new Error("Missing description jobs")
    return jobs
}
