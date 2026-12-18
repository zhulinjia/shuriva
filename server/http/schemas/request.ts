import { z } from "zod"
import { uuidSchema } from "../../../shared/schemas/identifiers.js"

export const idParamsSchema = z.object({ id: uuidSchema })
