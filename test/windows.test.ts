import assert from "node:assert/strict"
import { test } from "node:test"
import {
  claudeAgentRateLimit,
  claudeHeaders,
  codexFrame,
  codexHeaders,
  mergeSnapshots,
  parseSnapshot,
  subscriptionForModel,
} from "../src/windows.ts"

test("Claude Agent steps report both windows from unifiedWindows", () => {
  const native = {
    rateLimit: {
      status: "allowed",
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.29, resetsAt: 1_800_000_000 },
        seven_day: { utilization: 0.65, resetsAt: 1_800_100_000 },
      },
    },
  }
  assert.deepEqual(claudeAgentRateLimit(native), [
    { period: "5h", used: 29, resetAt: 1_800_000_000_000 },
    { period: "7d", used: 65, resetAt: 1_800_100_000_000 },
  ])
  assert.deepEqual(claudeAgentRateLimit({ rateLimit: { status: "allowed" } }), [])
  assert.deepEqual(claudeAgentRateLimit(null), [])
})

test("partial and out-of-order readings preserve independent window freshness", () => {
  const weekly = { period: "7d", used: 91, resetAt: null } as const
  const short = { period: "5h", used: 23, resetAt: null } as const
  const merged = mergeSnapshots({ observedAt: 300, windows: [weekly] }, { observedAt: 500, windows: [short] })
  const updated = mergeSnapshots(merged, {
    observedAt: 400,
    windows: [{ ...weekly, used: 12 }, { ...short, used: 90 }],
  })
  assert.deepEqual(parseSnapshot(updated), {
    observedAt: 500,
    windows: [{ ...weekly, used: 12, observedAt: 400 }, { ...short, observedAt: 500 }],
  })
})

test("readings survive being stored as JSON and read back after a restart", () => {
  const reading = mergeSnapshots(null, {
    observedAt: 1_800_000_000_000,
    windows: [
      { period: "5h", used: 44, resetAt: 1_800_010_000_000 },
      { period: "7d", used: 67.5, resetAt: 1_800_500_000_000 },
    ],
  })
  const restored = parseSnapshot(JSON.parse(JSON.stringify({ chatgpt: reading })).chatgpt)
  assert.deepEqual(restored, reading)
  assert.equal(parseSnapshot(JSON.parse(JSON.stringify({ chatgpt: null })).chatgpt), null)
})

test("quotas follow the selected model provider and exclude API-key connections", () => {
  assert.equal(subscriptionForModel("openai", true, true), "chatgpt")
  assert.equal(subscriptionForModel("claude-agent", false, true), "claude")
  assert.equal(subscriptionForModel("anthropic", true, true), "claude")
  assert.equal(subscriptionForModel("openai", true, false), undefined)
  assert.equal(subscriptionForModel("anthropic", false, true), undefined)
  assert.equal(subscriptionForModel("opencode", true, true), undefined)
  assert.equal(subscriptionForModel(undefined, true, true), undefined)
})

test("Claude API responses report windows through anthropic-ratelimit-unified headers", () => {
  const reset = 1_800_000_000
  const headers = new Headers({
    "anthropic-ratelimit-unified-5h-utilization": "0",
    "anthropic-ratelimit-unified-7d-utilization": "0.85",
    "anthropic-ratelimit-unified-7d-reset": String(reset),
  })
  const expected = [
    { period: "5h", used: 0, resetAt: null },
    { period: "7d", used: 85, resetAt: reset * 1000 },
  ]
  assert.deepEqual(claudeHeaders(headers), expected)
  assert.deepEqual(claudeHeaders(new Headers({ "anthropic-ratelimit-tokens-remaining": "400" })), [])
  assert.deepEqual(
    claudeAgentRateLimit({ "claude-agent": { rateLimit: { rateLimitType: "seven_day", utilization: 0.85, resetsAt: reset } } }),
    [expected[1]],
  )
})

test("Codex can report the weekly limit as primary and omit the 5-hour limit", () => {
  const reset = 1_800_000_000
  const expected = [{ period: "7d", used: 37.5, resetAt: reset * 1000 }]
  assert.deepEqual(
    codexHeaders(
      new Headers({
        "x-codex-primary-window-minutes": "10079",
        "x-codex-primary-used-percent": "37.5",
        "x-codex-primary-reset-at": String(reset),
      }),
    ),
    expected,
  )
  const event = {
    type: "codex.rate_limits",
    rate_limits: {
      primary: { window_minutes: 10080, used_percent: 37.5, reset_at: reset },
      secondary: null,
    },
  }
  assert.deepEqual(codexFrame(JSON.stringify(event)), expected)
  assert.deepEqual(codexFrame(JSON.stringify({ ...event, metered_limit_name: "codex_other" })), [])
  assert.deepEqual(codexFrame('{"type":"codex.rate_limits"'), [])
})

test("cached readings reject invalid samples without turning missing data into zero", () => {
  assert.equal(parseSnapshot({ observedAt: -1, windows: [] }), null)
  assert.equal(parseSnapshot({ observedAt: 12, windows: [{ period: "7d", used: null }] }), null)
  const expected = { observedAt: 12, windows: [{ period: "7d", used: 0, resetAt: null }] }
  assert.deepEqual(parseSnapshot(expected), expected)
})
