import { connectionCheckSchema, connectionDetailsSchema, type ConnectionChange } from "@shared/schemas/datasource-maintenance"
import { api } from "./http"

const path = (id: string) => `/datasources/${encodeURIComponent(id)}/connection`

export const readConnection = (id: string, signal: AbortSignal) => api(path(id), {
    signal, response: { schema: connectionDetailsSchema, message: "连接配置无法读取，请重试。" },
})

export const checkConnection = (id: string, body: ConnectionChange, save: boolean) => api(path(id), {
    method: save ? "PUT" : "POST", body,
    response: { schema: connectionCheckSchema, message: "连接检查结果无法读取，请重新打开核对。" },
})
