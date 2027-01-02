import { createContext } from "react"

export const PanelContext = createContext<{ current?: string; open: (id?: string) => void } | null>(null)
export const InspectContext = createContext<(() => void) | undefined>(undefined)
export type EditTarget = { targetId: string | null; disabled: boolean; select: (id: string, field?: string) => void }
export const EditTargetContext = createContext<EditTarget | undefined>(undefined)
export const WorkspaceDayContext = createContext<() => string | undefined>(() => undefined)
