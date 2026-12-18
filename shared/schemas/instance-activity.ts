import { z } from "zod"

export const eventNames = {
    login: "登录", logout: "退出登录", revoke: "撤销其他会话", access: "访问被拒绝",
    configuration: "模型配置", assistant: "助手请求", descriptions: "补全说明",
    datasource: "数据源操作", metadata: "权限与说明", import: "文件导入",
    workspace: "工作台变更", script: "显示脚本", export: "导出",
    grant: "写入授权", execute: "提交写入", reconcile: "写入核对", action: "业务操作",
    failure: "请求异常",
}
export type EventKind = keyof typeof eventNames
const count = z.int().nonnegative()
export const eventSchema = z.strictObject({
    id: z.int().positive(), kind: z.enum(Object.keys(eventNames) as EventKind[]),
    status: z.int().min(100).max(599), time: z.iso.datetime(),
})
export const activityQuerySchema = z.strictObject({ before: z.coerce.number().int().positive().optional() })
export const activitySchema = z.strictObject({
    releaseVersion: z.string().min(1).max(100), storageVersion: z.int().positive(),
    events: z.array(eventSchema).max(40), next: z.int().positive().optional(),
    sessions: count, databaseUnknown: count, apiUnresolved: count, production: z.boolean(),
    auditIncomplete: z.boolean(), restrictedOrigins: z.boolean(),
    usage: z.strictObject({
        day: z.iso.date(), requests: count, tokens: count, reserved: count, denied: count,
        dailyRequests: count.optional(), dailyTokens: count.optional(),
    }),
})
