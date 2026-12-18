import { activitySchema } from "@shared/schemas/instance-activity"
import { revokedSessionsSchema } from "@shared/schemas/session"
import { api } from "./http"

export const getInstanceActivity = (before?: number, signal?: AbortSignal) =>
    api("/instance/activity" + (before ? "?before=" + before : ""), {
        signal, response: { schema: activitySchema, message: "无法读取实例活动。" },
    })

export const revokeOtherSessions = () => api("/auth/revoke-others", {
    method: "POST", response: { schema: revokedSessionsSchema, message: "无法确认其他会话是否退出。" },
})
