import type { FastifyRequest } from "fastify"
import type { SessionService } from "../../auth/session.js"
import { assertSessionCurrent } from "../../http/request-access.js"

// Uploads can outlive the session checked by onRequest. Check before even replaying
// a receipt, inside each write transaction, and before returning asynchronous reads.
export async function withDatasourceSession<T>(
    request: FastifyRequest, sessions: SessionService, run: (assertCurrent: () => void) => Promise<T>,
) {
    const assertCurrent = () => assertSessionCurrent(request, sessions)
    assertCurrent()
    try {
        return await run(assertCurrent)
    } finally {
        // Validation failures can also contain table names or relation statistics.
        assertCurrent()
    }
}
