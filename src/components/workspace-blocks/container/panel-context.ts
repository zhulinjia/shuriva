import { createContext } from "react"

export const PanelContext = createContext<{ current?: string; open: (id?: string) => void } | null>(null)
export const InspectContext = createContext<(() => void) | undefined>(undefined)
