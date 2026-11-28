export const providers = ["claude", "chatgpt"] as const
export type Provider = (typeof providers)[number]
export type Window = {
  period: "5h" | "7d"
  used: number
  resetAt: number | null
  observedAt?: number
}
export type Snapshot = { observedAt: number; windows: Window[] }
export type Usage = Record<Provider, Snapshot | null>

const maxDate = 8_640_000_000_000_000
export const staleMs = 15 * 60_000

export function mergeSnapshots(previous: Snapshot | null, next: Snapshot | null): Snapshot | null {
  if (!next) return previous
  if (!previous) return next

  const windows = new Map<Window["period"], Window>()
  for (const snapshot of [previous, next]) {
    for (const window of snapshot.windows) {
      const observedAt = window.observedAt ?? snapshot.observedAt
      const existing = windows.get(window.period)
      if (!existing || observedAt >= (existing.observedAt ?? 0)) {
        windows.set(window.period, { ...window, observedAt })
      }
    }
  }
  return { observedAt: Math.max(previous.observedAt, next.observedAt), windows: [...windows.values()] }
}

const periodMs = { "5h": 5 * 3_600_000, "7d": 7 * 86_400_000 } as const
const minElapsedShare = 0.03

export type Pace = { expected: number; exhaustsInMs?: number }

export function paceOf(entry: Pick<Window, "period" | "used" | "resetAt">, now: number): Pace | undefined {
  if (entry.resetAt === null || entry.resetAt <= now) return undefined
  const length = periodMs[entry.period]
  const elapsed = now - (entry.resetAt - length)
  if (elapsed <= 0 || elapsed > length) return undefined
  const expected = Math.round((elapsed / length) * 1000) / 10
  if (elapsed < length * minElapsedShare || entry.used <= 0 || entry.used >= 100) return { expected }
  const exhaustsInMs = ((100 - entry.used) / entry.used) * elapsed
  return exhaustsInMs < entry.resetAt - now ? { expected, exhaustsInMs } : { expected }
}

export type Alert = { kind: "level"; level: 80 | 95 } | { kind: "reset" }

const sameWindowMs = 10 * 60_000

function levelOf(used: number): 0 | 80 | 95 {
  if (used >= 95) return 95
  return used >= 80 ? 80 : 0
}

export function evaluateAlert(
  previous: string | undefined,
  entry: { used: number; resetAt: number },
): { next: string; alert?: Alert | undefined } {
  const level = levelOf(entry.used)
  const [seenReset, seenLevel] = (previous ?? "").split("|").map(Number)
  const known = Number.isFinite(seenReset) && Number.isFinite(seenLevel)
  if (known && Math.abs(seenReset - entry.resetAt) < sameWindowMs) {
    const highest = Math.max(level, seenLevel) as 0 | 80 | 95
    return {
      next: `${entry.resetAt}|${highest}`,
      alert: level > seenLevel ? { kind: "level", level: level as 80 | 95 } : undefined,
    }
  }
  if (known && entry.resetAt < seenReset) return { next: previous! }
  const alert: Alert | undefined = level > 0
    ? { kind: "level", level: level as 80 | 95 }
    : known && seenLevel > 0
      ? { kind: "reset" }
      : undefined
  return { next: `${entry.resetAt}|${level}`, alert }
}

export function subscriptionForModel(
  providerID: string | undefined,
  anthropicOAuth: boolean,
  openaiOAuth: boolean,
): Provider | undefined {
  if (providerID === "claude-agent" || (providerID === "anthropic" && anthropicOAuth)) return "claude"
  if (providerID === "openai" && openaiOAuth) return "chatgpt"
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}
}

function number(value: unknown): number {
  if (typeof value === "number") return value
  return typeof value === "string" && value.trim() ? Number(value) : NaN
}

function fractionToPercent(value: unknown): number {
  return Math.round(number(value) * 10_000) / 100
}

function window(period: Window["period"], percent: unknown, resetSeconds: unknown): Window[] {
  const used = number(percent)
  if (!Number.isFinite(used) || used < 0) return []
  const resetAt = number(resetSeconds) * 1000
  return [{ period, used, resetAt: resetAt > 0 && resetAt <= maxDate ? resetAt : null }]
}

export function claudeHeaders(headers: Headers): Window[] {
  return (["5h", "7d"] as const).flatMap((period) => {
    const prefix = `anthropic-ratelimit-unified-${period}`
    return window(period, fractionToPercent(headers.get(`${prefix}-utilization`)), headers.get(`${prefix}-reset`))
  })
}

export function claudeAgentRateLimit(native: unknown): Window[] {
  const container = record(native)
  const rateLimit = record(container.rateLimit ?? record(container["claude-agent"]).rateLimit)
  const unified = record(rateLimit.unifiedWindows)
  const windows = (
    [
      ["five_hour", "5h"],
      ["seven_day", "7d"],
    ] as const
  ).flatMap(([key, period]) => {
    const entry = record(unified[key])
    return window(period, fractionToPercent(entry.utilization), entry.resetsAt)
  })
  if (windows.length) return windows
  const percent = fractionToPercent(rateLimit.utilization)
  if (rateLimit.rateLimitType === "five_hour") return window("5h", percent, rateLimit.resetsAt)
  if (rateLimit.rateLimitType === "seven_day") return window("7d", percent, rateLimit.resetsAt)
  return []
}

function codexWindow(minutes: unknown, percent: unknown, reset: unknown): Window[] {
  switch (number(minutes)) {
    case 299:
    case 300:
      return window("5h", percent, reset)
    case 10079:
    case 10080:
      return window("7d", percent, reset)
    default:
      return []
  }
}

export function codexHeaders(headers: Headers): Window[] {
  return ["primary", "secondary"].flatMap((slot) => {
    const prefix = `x-codex-${slot}`
    return codexWindow(
      headers.get(`${prefix}-window-minutes`),
      headers.get(`${prefix}-used-percent`),
      headers.get(`${prefix}-reset-at`),
    )
  })
}

export function codexFrame(frame: string): Window[] {
  if (!frame.includes('"codex.rate_limits"')) return []
  try {
    const event = record(JSON.parse(frame))
    const name = event.metered_limit_name ?? event.limit_name
    if (event.type !== "codex.rate_limits" || (name !== undefined && name !== null && name !== "codex")) return []
    const limits = record(event.rate_limits)
    return [limits.primary, limits.secondary].flatMap((slot) => {
      const value = record(slot)
      return codexWindow(value.window_minutes, value.used_percent, value.reset_at)
    })
  } catch {
    return []
  }
}

function validTime(value: unknown): value is number {
  return typeof value === "number" && value > 0 && value <= maxDate
}

export function parseSnapshot(value: unknown): Snapshot | null {
  const { observedAt, windows } = record(value)
  if (!validTime(observedAt) || !Array.isArray(windows)) return null

  const valid = windows.flatMap((item) => {
    const { period, used, resetAt, observedAt: sampledAt } = record(item)
    if (period !== "5h" && period !== "7d") return []
    return window(period, used, number(resetAt) / 1000).map((entry) =>
      validTime(sampledAt) ? { ...entry, observedAt: sampledAt } : entry,
    )
  })
  return valid.length ? { observedAt, windows: valid } : null
}
