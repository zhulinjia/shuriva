import type { ApiActionBinding } from "../../../shared/schemas/api-action.js"
import type { ApiValues } from "../../../shared/schemas/api-source.js"
import { ServiceError } from "../../errors.js"
import { graphqlRequest } from "./graphql.js"
import { parameters } from "./parameters.js"
import { restRequest } from "./rest.js"
import { checkResponse, graphqlData } from "./result.js"
import type { ApiStore } from "./store.js"
import { apiActionHash } from "../../api-action-hash.js"
import type { Storage } from "../../storage.js"
import { prepareRequest, RequestNotSent, type ApiTransport } from "./transport.js"

/** Purely local preparation. Neither schema discovery nor testing is permitted here. */
function planApiWrite(store: ApiStore, binding: ApiActionBinding, inputs: ApiValues) {
    const { source, revisions } = store.load(binding.datasourceId)
    const op = source.operations.find(candidate => candidate.id === binding.operationId)
    if (!op?.enabled || op.kind !== "write" || op.automatic) throw new ServiceError("forbidden", "接口操作未开放。")
    if (binding.revision !== revisions[op.id]) throw new ServiceError("conflict", "接口已变更，请重新绑定操作。")
    const values = parameters(op, { inputs })
    const request = source.engine === "graphql" ? graphqlRequest(source.schema!, op, values) : restRequest(op, values)
    const { url: endpoint } = prepareRequest(source.endpoint, source.auth, request)
    endpoint.search = ""
    const target = source.engine === "graphql" ? endpoint.href + " · " + op.root : endpoint.href
    return { source, op, request, values, target }
}

type ApiWritePlan = ReturnType<typeof planApiWrite>

/** A successful HTTP result only certifies the configured request. A 202 requires a later check. */
function writeOutcome({ source, op }: ApiWritePlan, status: number, body: unknown) {
    if (status === 202) return "accepted"
    const data = source.engine === "graphql" ? graphqlData(body, op).data : body
    checkResponse(op, status, data)
    if (source.engine === "graphql" && (data === null || data === false)) return "unknown"
    return "succeeded"
}

async function dispatch(transport: ApiTransport, datasourceId: string, plan: ApiWritePlan, id: string) {
    try {
        const { endpoint, auth } = plan.source
        const response = await transport.request(datasourceId, endpoint, auth, { ...plan.request, idempotencyKey: id })
        return writeOutcome(plan, response.status, response.body)
    } catch (error) {
        if (error instanceof RequestNotSent) return "failed" as const
        // A disconnect cannot prove that the provider did not apply the write.
        return "unknown" as const
    }
}

// Only application assembly supplies this capability to the approval workflow.
// Keep the wire request, credentials and protocol-specific response handling private.
export function createApiWriter(store: ApiStore, transport: ApiTransport, storage: Pick<Storage, "fingerprint">,
    invalidate?: (id: string) => void) {
    const hash = apiActionHash(storage)
    return (binding: ApiActionBinding, inputs: ApiValues, proof?: string) => {
        const plan = planApiWrite(store, binding, inputs)
        const { request, source, op, target, values } = plan
        const targetHash = hash("target", request.method, target, request.query?.toString(), request.headers, request.body)
        const approval = hash("approval", binding, source.name, source.auth, op, targetHash, proof)
        return {
            targetHash, approval,
            review: { sourceName: source.name, operationName: op.name, method: op.root ? "Mutation" : op.method, target, values },
            dispatch: (id: string) => dispatch(transport, binding.datasourceId, plan, id)
                .finally(() => invalidate?.(binding.datasourceId)),
        }
    }
}

export type ApiWriter = ReturnType<typeof createApiWriter>
