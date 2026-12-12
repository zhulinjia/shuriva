import { z } from "zod"
import { storedDisplayEnvelopeSchema } from "../../../shared/schemas/count-display.js"
import { makeInteractiveDocument, validateReferences, workspaceV1DocumentSchema } from "../../../shared/schemas/workspace.js"

// Historical documents can contain now-uninstalled display extensions and unused queries.
export const storedWorkspaceDocumentSchema = z.discriminatedUnion("version", [
    workspaceV1DocumentSchema, makeInteractiveDocument(storedDisplayEnvelopeSchema).superRefine(validateReferences),
])
