import { createContext, useContext } from "react"

export type DraftLog = { id?: string; restart?: () => void; baseline?: { id: string; revision: number } }
export const DraftLogContext = createContext<DraftLog>({})
export const useDraftLog = () => useContext(DraftLogContext)
