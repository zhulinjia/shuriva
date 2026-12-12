import type { PublicSession } from "../../../shared/schemas/session.js"
import type { SessionService } from "../../auth/session.js"
import { ServiceError } from "../../errors.js"

export async function getSession(sessions: SessionService) {
    const username = sessions.username()
    if (!username) throw new ServiceError("unauthorized", "Authentication required")
    return { username } satisfies PublicSession
}
