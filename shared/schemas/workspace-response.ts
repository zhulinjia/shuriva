import { z } from "zod"
import { hasCountDisplay } from "../count-displays/registry.js"
import { installedCountDisplaySchema, storedDisplayEnvelopeSchema } from "./count-display.js"
import { makeInteractiveDocument, validateReferences, workspaceV1DocumentSchema } from "./workspace.js"

// A saved document can describe an extension that is no longer installed.
// Known extensions still have to satisfy the renderer's own property contract.
const unavailableDisplay = storedDisplayEnvelopeSchema
    .refine((display) => !hasCountDisplay(display.type))
const readableDocument = z.discriminatedUnion("version", [
    workspaceV1DocumentSchema,
    makeInteractiveDocument(z.union([installedCountDisplaySchema, unavailableDisplay])).superRefine(validateReferences),
])

export const workspaceResponseSchema = z.object({
    // A current server hint for rendering, never part of the stored document or an authorization.
    history: z.strictObject({ undo: z.boolean(), redo: z.boolean() }).optional(),
    enabledActionIds: z.array(z.string()).max(20).optional(),
    id: z.string().min(1), revision: z.number().int().positive(), updatedAt: z.string(), document: readableDocument,
})

export type StoredWorkspace = z.infer<typeof workspaceResponseSchema>
