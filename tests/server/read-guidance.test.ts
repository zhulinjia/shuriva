import assert from "node:assert/strict"
import test from "node:test"
import { readFailure } from "../../src/app/community/workspaces/runtime/read-guidance.js"

test("read guidance gives a next step without exposing unknown errors or retaining denied data", () => {
    for (const [status, code, action] of [
        [401, undefined, /重新登录/],
        [403, undefined, /读取权限/],
        [404, undefined, /工作台列表/],
        [409, "unknown_conflict", /核对数据源绑定/],
        [409, "workspace_revision_conflict", /返回列表重新打开/],
        [409, "workspace_history_unavailable", /刷新版本历史/],
        [400, "workspace_invalid_filter_operand", /筛选值与字段类型/],
        [400, "workspace_source_unavailable", /检查连接并刷新结构/],
        [400, "workspace_field_unavailable", /核对模块绑定/],
    ] as const) {
        const result = readFailure({ status, code, message: "private-driver-error" })
        assert.match(result.guidance ?? result.message, action)
        assert.doesNotMatch(JSON.stringify(result), /private-driver-error/)
        assert.equal(result.retryable, false)
        assert.ok(!result.transient)
    }
})

test("specific filter and binding instructions remain visible with no blind retry", () => {
    const message = "范围的起始值不能大于结束值。"
    const filter = readFailure({ status: 400, code: "workspace_invalid_params", message })
    assert.equal(filter.message, message)
    assert.match(filter.guidance ?? "", /清空该条件/)
    assert.equal(filter.retryable, false)
    const binding = "关联列表的映射不可用，请检查并重新绑定。"
    assert.deepEqual(readFailure({ status: 400, code: "workspace_relation_unavailable", message: binding }),
        { message: binding, retryable: false })
})

test("only network and transient service interruptions allow the prior page to remain visible", () => {
    const zone = "MySQL 未识别服务端时区，请加载数据库时区表后重试。"
    assert.deepEqual(readFailure({ status: 503, code: "mysql_time_zone_unavailable", message: zone }),
        { message: zone, retryable: false })
    const offline = readFailure({ status: 0, message: "private-network-error" })
    assert.deepEqual(offline, { message: "无法连接 Shuriva 服务，请检查网络后重试。", retryable: true, transient: true })
    for (const code of [undefined, "query_interrupted", "invalid_response"]) {
        const result = readFailure({ status: 503, code, message: "private-driver-error" })
        assert.equal(result.retryable, true)
        assert.equal(result.transient, code !== "invalid_response")
        assert.doesNotMatch(result.message, /private-driver-error/)
    }
    const file = readFailure({ status: 409, code: "file_source_changed", message: "文件或表关系已更新，请刷新后重试。" })
    assert.equal(file.retryable, true)
    assert.ok(!file.transient)
})
