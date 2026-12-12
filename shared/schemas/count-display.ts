import { z } from "zod"
import type { CountDisplayConfig } from "../count-displays/definition.js"
import { countDisplayDefinitions } from "../count-displays/registry.js"

export const storedDisplayEnvelopeSchema = z.strictObject({
    type: z.string().min(1).max(255),
    props: z.record(z.string(), z.unknown()),
})

// Expose the installed extensions' property constraints in the schema sent to the model.
export const installedCountDisplaySchema: z.ZodType<CountDisplayConfig> = countDisplayDefinitions.length
    ? z.union(countDisplayDefinitions.map(({ schema }) => schema))
    : z.never()
