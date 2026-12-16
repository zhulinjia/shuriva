import assert from "node:assert/strict"
import test from "node:test"
import { parseStatement } from "../../server/datasources/sql/syntax.js"
import { planMutation } from "../../server/datasources/sql/mutation.js"

test("SQL input grammar preserves select capabilities for the binding visitor", () => {
    for (const text of [
        'SELECT "id" FROM "user"',
        "WITH c AS (SELECT id, SUM(amount) AS total FROM t GROUP BY id) SELECT id, DENSE_RANK() OVER (ORDER BY total DESC) AS r FROM c",
        "SELECT a.id, CASE WHEN b.n > 0 THEN 1 ELSE 0 END AS paid FROM a LEFT JOIN b ON a.id = b.id",
        "SELECT id FROM (SELECT id FROM a) AS t UNION ALL SELECT id FROM b",
    ]) {
        assert.equal(parseStatement(text).type, "select")
        assert.throws(() => planMutation(text))
    }
})

test("mutation plans retain exact literals, single-table targets and all conditions", () => {
    assert.deepEqual(planMutation('INSERT INTO "user"(id, label) VALUES (1,\'it\'\'s; fine\'),(2,NULL);'), {
        operation: "insert", table: "user", columns: ["id", "label"], rows: [[1, "it's; fine"], [2, null]], conditions: [],
    })
    assert.deepEqual(planMutation("UPDATE t SET x='test' WHERE id IN (1,2) AND y IS NULL").conditions,
        [{ field: "id", operator: "IN", values: [1, 2] }, { field: "y", operator: "IS", values: [null] }])
    assert.equal(planMutation("DELETE FROM t WHERE id=4").operation, "delete")
    assert.deepEqual(planMutation("UPDATE t SET amount=1.50 WHERE id=2").rows, [[1.5]])
})

test("unsupported statements and ambiguous mutation clauses cannot become broader plans", () => {
    for (const sql of [
        "INSERT IGNORE INTO t (id) VALUES (1)", "INSERT INTO t (a) SELECT id FROM u", "DELETE FROM db.t WHERE id=1",
        "UPDATE t SET x=1 LIMIT 1", "UPDATE t SET x=1, x=2", "DELETE FROM t WHERE id=1 OR id=2",
        "DELETE FROM t WHERE id=1; DELETE FROM t", "DELETE FROM t /*test*/", "DELETE FROM t WHERE 1=1",
        "DROP TABLE t", "TRUNCATE t", "UPDATE t SET x=NOW()", "UPDATE t SET x=(SELECT id FROM a)",
        "UPDATE t SET x=1 WHERE id=1234567890123456789",
        "UPDATE t SET x=1234567890123456.7 WHERE id=1", "DELETE FROM t WHERE id=1.23456789012345678",
    ]) assert.throws(() => planMutation(sql), sql)
})
