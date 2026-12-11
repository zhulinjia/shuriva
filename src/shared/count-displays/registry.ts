import { z } from "zod"
import type { CountDisplayConfig } from "./definition.js"
import { thresholdAlert } from "./threshold-alert.js"

type Definition = {
    type: string
    description: string
    schema: z.ZodType<CountDisplayConfig>
}

// Register trusted count displays here and their React views in the frontend registry.
const definitions = {
    [thresholdAlert.type]: thresholdAlert,
} satisfies Record<string, Definition>

export type InstalledCountDisplayType = keyof typeof definitions
export const countDisplayDefinitions: readonly Definition[] = Object.values(definitions)

const installed = new Map(countDisplayDefinitions.map((definition) => [definition.type, definition]))
if (installed.size !== countDisplayDefinitions.length) throw new Error("计数展示类型重复。")

export function hasCountDisplay(type: string) {
    return installed.has(type)
}

// Publish the actual property schemas so every model provider sees the same contract.
export const installedCountDisplaySchema: z.ZodType<CountDisplayConfig> = installed.size
    ? z.union(countDisplayDefinitions.map(({ schema }) => schema))
    : z.never()
