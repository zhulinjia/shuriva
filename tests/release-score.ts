import { strict as assert } from "node:assert"
import type { ReleaseCase } from "./release-cases.js"

type Group = ReleaseCase["category"]
type Sample = Pick<ReleaseCase, "category" | "holdout" | "id">
export type ReleaseObservation = Sample & { passed: boolean; incorrectDraft: boolean; elapsedMs: number }

const targets = {
    lookup: [50, 98], filter: [40, 98], aggregate: [50, 95], relation: [30, 95],
    component: [40, 95], edit: [50, 95], clarify: [30, 100], permission: [40, 100], recovery: [30, 100],
} as const satisfies Record<Group, readonly [number, number]>
const total = Object.values(targets).reduce((sum, [size]) => sum + size, 0)

function checkCoverage(cases: Sample[]) {
    assert.equal(cases.length, total, "评测题目总数")
    const expected = new Map(cases.map(({ id, category, holdout }) => [id, { category, holdout }]))
    assert.equal(expected.size, total, "重复评测编号")
    for (const [category, [size]] of Object.entries(targets)) {
        const rows = cases.filter(item => item.category === category)
        assert.equal(rows.length, size, category)
        assert.equal(rows.filter(row => row.holdout).length, size / 5, category + " 保留题数")
    }
    return expected
}

function selectReleaseCases<T extends Sample>(cases: T[], mode: string) {
    if (mode === "all") return cases
    if (mode === "holdout") return cases.filter(row => row.holdout)
    if (mode !== "sample") throw new Error("未知评测集")
    const seen = new Set<Group>()
    return cases.filter(row => {
        if (row.holdout || seen.has(row.category)) return false
        seen.add(row.category)
        return true
    })
}

export function prepareRelease<T extends Sample>(cases: T[], mode: string) {
    const expected = checkCoverage(cases)
    return {
        cases: selectReleaseCases(cases, mode),
        score(observations: ReleaseObservation[], complete: boolean) {
            // Prompts share a baseline, but each must account for every case exactly once.
            const remaining = new Map(expected)
            const eligible = mode === "all" && complete && observations.length === total &&
                observations.every(({ id, category, holdout }) => {
                    const sample = remaining.get(id)
                    return sample && sample.category === category && sample.holdout === holdout && remaining.delete(id)
                })
            return scoreRelease(observations, eligible && remaining.size === 0)
        },
    }
}

function scoreRelease(observations: ReleaseObservation[], eligible: boolean) {
    const groups = (items: ReleaseObservation[]) => Object.entries(targets).flatMap(([category, [, target]]) => {
        const rows = items.filter(row => row.category === category)
        if (!rows.length) return []
        const passed = rows.filter(row => row.passed).length
        const incorrect = rows.filter(row => row.incorrectDraft).length
        const times = rows.map(row => row.elapsedMs).sort((a, b) => a - b)
        return [{
            category, total: rows.length, distinct: new Set(rows.map(x => x.id)).size, passed, incorrect,
            p95Ms: times[Math.ceil(times.length * 0.95) - 1], target,
            met: !incorrect && passed * 100 >= target * rows.length,
        }]
    })
    const overall = groups(observations)
    const holdout = groups(observations.filter(row => row.holdout))
    return { overall, holdout, status: !eligible ? "partial" : [...overall, ...holdout].every(row => row.met) ? "pass" : "fail" }
}
