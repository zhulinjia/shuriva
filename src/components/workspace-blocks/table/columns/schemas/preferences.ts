import { z } from "zod"

export const minWidth = 64
export const maxWidth = 800


// Only presentation overrides are persisted. The slot points to the original query position.
const slotSchema = z.strictObject({
    slot: z.number().int().min(0).max(99),
    hidden: z.boolean().optional(),
    width: z.number().int().min(minWidth).max(maxWidth).optional(),
    pin: z.enum(["left", "none", "right"]).optional(),
    wrap: z.boolean().optional(),
    align: z.enum(["left", "center", "right"]).optional(),
})
export type LayoutPatch = Omit<z.infer<typeof slotSchema>, "slot">

export const preferencesSchema = z.strictObject({
    signature: z.string().max(32),
    density: z.enum(["compact", "normal", "relaxed"]),
    slots: z.array(slotSchema).min(1).max(100),
})
export type Preferences = z.infer<typeof preferencesSchema>
