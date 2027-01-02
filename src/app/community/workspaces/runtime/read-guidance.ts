import type { BlockResult } from "../../../../components/workspace-blocks/shared/types.js"

type ReadError = { status: number; code?: string; message: string }

export function readFailure(error?: ReadError): NonNullable<BlockResult["failure"]> {
    const failed = { message: "此模块的数据读取失败，请检查数据源连接后重试。", retryable: true }
    if (!error) return failed

    return bindingFailure(error) ?? transportFailure(error, failed)
}

function bindingFailure(error: ReadError) {
    // Keep the specific validation and binding instructions supplied by the workspace service.
    switch (error.code) {
        case "api_display_cancelled":
        case "api_snapshot_incomplete":
            return { message: error.message, retryable: true, transient: true }
        case "rate_limited":
        case "unavailable":
            return { message: error.message || "数据源暂时不可用，请稍后重试。", retryable: true, transient: true }
        case "upstream_failure":
            return { message: "接口读取失败，请核对请求条件或稍后重试。", retryable: true, transient: true }
        case "file_relation_unavailable":
        case "mysql_time_zone_unavailable":
        case "workspace_relation_unavailable":
        case "workspace_invalid_rows_binding":
        case "workspace_action_unavailable":
            return { message: error.message, retryable: false }
        case "workspace_invalid_params":
            return { message: error.message, guidance: "如果刚改过筛选，请清空该条件后重新设置。", retryable: false }
        case "workspace_invalid_filter_operand":
        case "workspace_invalid_count_filter":
            return { message: "固定筛选条件不可用。", guidance: "请编辑工作台，核对筛选值与字段类型是否匹配。", retryable: false }
        case "workspace_field_unavailable":
            return { message: "查询使用的表或字段不可用。", guidance: "请在「数据源」中刷新结构，核对模块绑定的表和字段。", retryable: false }
        case "workspace_source_unavailable":
            return { message: "数据源不可用或结构不完整。", guidance: "请在「数据源」中检查连接并刷新结构。", retryable: false }
        case "file_source_changed":
        case "invalid_query_result":
            return { message: error.message, retryable: true }
        case "workspace_source_changed":
            return { message: error.message, retryable: false }
        case "workspace_revision_conflict":
            return { message: "工作台版本已更新，请返回列表重新打开。", retryable: false }
        case "workspace_history_unavailable":
            return { message: "此历史版本不可用。", guidance: "请刷新版本历史，选择可用版本。", retryable: false }
    }
}

function transportFailure(error: ReadError, failed: NonNullable<BlockResult["failure"]>) {
    switch (error.status) {
        case 0:
            return { message: "无法连接 Shuriva 服务，请检查网络后重试。", retryable: true, transient: true }
        case 502:
        case 503:
        case 504:
            return { ...failed, transient: !error.code || error.code === "query_interrupted" }
        case 400:
            return { message: "当前查询配置或筛选值不可用，请检查条件后再试。", retryable: false }
        case 401:
            return { message: "登录已过期，请重新登录。", retryable: false }
        case 403:
            return { message: "没有权限读取此模块的数据。", guidance: "请在「数据源」中核对所用表和字段的读取权限。", retryable: false }
        case 404:
            return { message: "此模块绑定的数据源或工作台已不存在。", guidance: "请返回工作台列表，核对工作台和绑定的数据源。", retryable: false }
        case 409:
            return { message: "当前查询与最新配置不一致。", guidance: "请重新打开工作台并核对数据源绑定。", retryable: false }
        default:
            return failed
    }
}
