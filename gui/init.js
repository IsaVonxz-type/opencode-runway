const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")

const dashboards = {
  claude: "https://claude.ai/settings/usage",
  chatgpt: "https://chatgpt.com/codex/settings/usage",
}
const names = { claude: "Claude", chatgpt: "ChatGPT" }
const shortNames = { claude: "Claude", chatgpt: "GPT" }
const periods = ["5h", "7d"]
const empty = { claude: null, chatgpt: null }
const staleMs = 15 * 60_000

function record(value) {
  return value !== null && typeof value === "object" ? value : {}
}

function parseSnapshot(value) {
  const snapshot = record(value)
  if (!Number.isFinite(snapshot.observedAt) || !Array.isArray(snapshot.windows)) return null
  const windows = snapshot.windows.flatMap((item) => {
    const entry = record(item)
    if (entry.period !== "5h" && entry.period !== "7d") return []
    if (!Number.isFinite(entry.used) || entry.used < 0) return []
    return [{
      period: entry.period,
      used: entry.used,
      resetAt: Number.isFinite(entry.resetAt) ? entry.resetAt : null,
      observedAt: Number.isFinite(entry.observedAt) ? entry.observedAt : snapshot.observedAt,
    }]
  })
  return windows.length ? { observedAt: snapshot.observedAt, windows } : null
}

function duration(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days) return `${days}d ${hours % 24}h`
  if (hours) return `${hours}h ${minutes % 60}m`
  return minutes ? `${minutes}m` : "<1m"
}

function tone(percent, [warning, danger]) {
  if (percent >= danger) return "status-danger"
  if (percent >= warning) return "status-warning"
  return "icon-base"
}

function paceOf(entry, now) {
  if (entry.resetAt === null || entry.resetAt <= now) return undefined
  const length = entry.period === "5h" ? 5 * 3_600_000 : 7 * 86_400_000
  const elapsed = now - (entry.resetAt - length)
  if (elapsed <= 0 || elapsed > length) return undefined
  const expected = Math.round((elapsed / length) * 1000) / 10
  if (elapsed < length * 0.03 || entry.used <= 0 || entry.used >= 100) return { expected }
  const exhaustsInMs = ((100 - entry.used) / entry.used) * elapsed
  return exhaustsInMs < entry.resetAt - now ? { expected, exhaustsInMs } : { expected }
}

function evaluateAlert(previous, entry, [warning, danger]) {
  const level = entry.used >= danger ? danger : entry.used >= warning ? warning : 0
  const [seenReset, seenLevel] = (previous ?? "").split("|").map(Number)
  const known = Number.isFinite(seenReset) && Number.isFinite(seenLevel)
  if (known && Math.abs(seenReset - entry.resetAt) < 10 * 60_000) {
    const highest = Math.max(level, seenLevel)
    return {
      next: `${entry.resetAt}|${highest}`,
      alert: level > seenLevel ? { kind: "level", level } : undefined,
    }
  }
  if (known && entry.resetAt < seenReset) return { next: previous }
  const alert = level > 0
    ? { kind: "level", level }
    : known && seenLevel > 0
      ? { kind: "reset" }
      : undefined
  return { next: `${entry.resetAt}|${level}`, alert }
}

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n")
  const Store = ctx.GetService("Store")
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const Sessions = ctx.GetService("Sessions")
  const Dialog = ctx.GetService("Dialog")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const Notifications = ctx.GetService("Notifications")
  const display = Store.Value("display", { remaining: false })
  const alerts = Store.Value("alerts", { enabled: true })
  const alertState = Store.Value("alertState", { windows: {} })
  const history = Store.Value("history", { enabled: false, days: [] })
  const thresholds = () => [alerts.Get().warning ?? 80, alerts.Get().danger ?? 95]
  const setDisplay = (patch) => display.Set({ ...display.Get(), ...patch })
  const changed = ctx.CreateSignal()
  let usage = empty
  let connections = { anthropicOAuth: false, openaiOAuth: false }
  let status = "unavailable"
  let now = Date.now()
  let activeDirectory
  let pending = false
  let queued = false
  let disposed = false

  const t = (key, params) => I18n.T(key, params)
  const remaining = () => display.Get().remaining === true
  const displayedUsage = (used) => remaining() ? Math.max(0, 100 - used) : used
  const displayPercent = (used) => `${Math.round(displayedUsage(used) * 10) / 10}%`
  const localTime = (ms) => ms + System.UtcOffset(ms) * 1000
  function dateTime(ms) {
    const local = localTime(ms)
    const days = Math.floor(local / 86_400_000) - Math.floor(localTime(now) / 86_400_000)
    const iso = new Date(local).toISOString()
    const time = iso.slice(11, 16)
    if (days === 0) return `${t("today")}, ${time}`
    if (days === 1) return `${t("tomorrow")}, ${time}`
    if (days === -1) return `${t("yesterday")}, ${time}`
    const month = t("months").split(" ")[Number(iso.slice(5, 7)) - 1]
    return `${Number(iso.slice(8, 10))} ${month}, ${time}`
  }
  const percentageLabel = () => t(remaining() ? "remaining" : "used")
  const providerForModel = () => {
    const id = Composer.Model()?.providerId
    if (id === "claude-agent" && activeDirectory !== undefined) return "claude"
    if (id === "anthropic" && connections.anthropicOAuth) return "claude"
    if (id === "openai" && connections.openaiOAuth) return "chatgpt"
  }
  const providerUsage = (provider) => {
    const snapshot = usage[provider]
    return snapshot?.windows
      .filter((entry) => entry.resetAt === null || entry.resetAt > now)
      .map((entry) => ({
        ...entry,
        stale: status === "offline" || now - entry.observedAt >= staleMs,
      })) ?? []
  }
  const summaryWindow = (provider) => {
    const windows = providerUsage(provider)
    const fresh = windows.filter((entry) => !entry.stale)
    const pool = fresh.length ? fresh : windows
    return pool.find((item) => item.period === (display.Get().period ?? "7d")) ?? pool[0]
  }

  function saveHistory() {
    if (!history.Get().enabled || status !== "ready") return
    const today = Math.floor(localTime(now) / 86_400_000)
    const previous = history.Get().days
    const days = previous.filter((item) => item.day > today - 7)
    let modified = days.length !== previous.length
    for (const provider of ["claude", "chatgpt"]) {
      if (provider !== providerForModel() && !(provider === "claude" ? connections.anthropicOAuth : connections.openaiOAuth)) continue
      for (const entry of providerUsage(provider)) {
        if (entry.stale) continue
        const day = Math.floor(localTime(entry.observedAt) / 86_400_000)
        const index = days.findIndex((item) => item.provider === provider && item.day === day && item.period === entry.period)
        if (index >= 0 && days[index].observedAt >= entry.observedAt) continue
        days[index < 0 ? days.length : index] = { provider, day, period: entry.period, used: entry.used, observedAt: entry.observedAt }
        modified = true
      }
    }
    if (modified) history.Set({ enabled: true, days })
  }

  function applyAlerts() {
    if (!alerts.Get().enabled || status !== "ready") return
    const known = record(alertState.Get()).windows ?? {}
    const windows = { ...known }
    let modified = false
    for (const provider of ["claude", "chatgpt"]) {
      for (const entry of providerUsage(provider)) {
        if (entry.stale || entry.resetAt === null) continue
        const key = `${provider}:${entry.period}`
        const result = evaluateAlert(windows[key], entry, thresholds())
        if (result.next !== windows[key]) {
          windows[key] = result.next
          modified = true
        }
        if (!result.alert) continue
        const level = result.alert.kind === "level"
        const values = {
          name: names[provider],
          window: t(entry.period === "5h" ? "short" : "weekly"),
          level: level ? result.alert.level : "",
          time: duration(entry.resetAt - now),
        }
        const title = t(level ? "level" : "resetTitle", values)
        const message = t(level ? "levelBody" : "resetBody", values)
        Toast.Show({ title, description: message, duration: 10 })
        const session = Sessions.Routed()
        Notifications.Notify({
          id: `runway:${key}:${entry.resetAt}:${level ? result.alert.level : "reset"}`,
          title,
          body: message,
          sessionId: session?.id,
          server: session?.serverId,
          variant: level && result.alert.level === thresholds()[1] ? "error" : "default",
        })
      }
    }
    if (modified) alertState.Set({ windows })
  }

  function refresh(directory) {
    if (directory === undefined || disposed) return
    if (pending) {
      queued = true
      return
    }
    pending = true
    changed.Fire()
    task.spawn(async () => {
      try {
        const response = await Server.RequestAsync(
          "POST",
          "/api/rpc/opencode-runway/snapshot",
          { input: {} },
          { server: "local", ...(directory ? { directory } : {}), timeout: 5 },
        )
        if (disposed || directory !== activeDirectory) return
        if (!response.ok) throw new Error("RPC request failed")
        const data = record(response.json)
        const value = record(data.output ?? data)
        usage = {
          claude: parseSnapshot(value.claude),
          chatgpt: parseSnapshot(value.chatgpt),
        }
        connections = {
          anthropicOAuth: value.anthropicOAuth === true,
          openaiOAuth: value.openaiOAuth === true,
        }
        status = "ready"
        now = Date.now()
      } catch {
        if (directory === activeDirectory) status = "offline"
      } finally {
        pending = false
        if (disposed) return
        now = Date.now()
        changed.Fire()
        if (queued) {
          queued = false
          refresh(activeDirectory)
        }
      }
      saveHistory()
      applyAlerts()
    })
  }

  function windowNodes(entry) {
    const stale = entry.stale
    const color = stale ? "text-weak" : tone(entry.used, thresholds())
    const progress = Math.min(displayedUsage(entry.used), 100)
    const pace = stale ? undefined : paceOf(entry, now)
    const reset = entry.resetAt === null ? t("noReset") : `${t("resetsIn")} ${duration(entry.resetAt - now)}`
    return ui.col({ w: "full", gap: 7 }, [
      ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
        ui.text(t(entry.period === "5h" ? "short" : "weekly"), { size: 14, weight: "medium" }),
        ui.text(`${displayPercent(entry.used)} ${percentageLabel()}`, { size: 15, weight: "semibold", color: stale || entry.used >= thresholds()[0] ? color : "text-base" }),
      ]),
      ui.row({ w: "full", h: 7, radius: 3, clip: true, fill: "surface-4" }, [
        ...(progress > 0 ? [ui.box({ h: 7, grow: progress, radius: 3, fill: color })] : []),
        ...(progress < 100 ? [ui.box({ h: 7, grow: 100 - progress })] : []),
      ]),
      ui.row({ w: "full", justify: "between", wrap: true, gap: 4 }, [
        ui.text(reset, { size: 12 }),
        ...(entry.resetAt ? [ui.text(dateTime(entry.resetAt), { size: 12, color: "text-weak" })] : []),
      ]),
      ...(pace?.exhaustsInMs
        ? [ui.text(t("projection", { time: duration(pace.exhaustsInMs) }), { size: 12, color: "status-warning" })]
        : []),
      ...(stale
        ? [ui.text(`${t("outdated")} · ${t("stale")}: ${dateTime(entry.observedAt)}`, { size: 12, color: "text-weak" })]
        : []),
    ])
  }

  function missing(provider) {
    if (status === "loading") return t("loading")
    if (status === "offline") return t("offline")
    return t(provider === "claude" ? "claudeMissing" : "chatgptMissing")
  }

  function refreshButton(view) {
    return ui.button({
      text: t("refresh"), help: t("refreshHint"), size: "small", variant: "ghost",
      loading: pending, disabled: pending,
      onPress: view.Handler(() => { if (!pending) route(Sessions.Routed()) }),
    })
  }

  function summary(provider) {
    return periods.flatMap((period) => {
      const entry = providerUsage(provider).find((item) => item.period === period)
      return entry ? [`${t(period === "5h" ? "short" : "weekly")}: ${displayPercent(entry.used)} ${percentageLabel()}${entry.stale ? ` (${t("outdated")})` : ""}`] : []
    })
  }

  function message(text, color = "text-weak") {
    return ui.text(text, { w: "full", wrap: true, size: 13, lineHeight: 19, color })
  }

  function notice(view, text) {
    return ui.col({ w: "full", gap: 12, align: "start" }, [message(text), refreshButton(view)])
  }

  function dialogContent(view) {
    const selectedProvider = providerForModel()
    const created = Sessions.Routed()?.created
    return view.Memo("runway-dialog", `${changed.Version()}:${display.Version()}:${alerts.Version()}:${selectedProvider}:${created}`, () => {
      const header = ui.dialogHeader({
        title: selectedProvider ? `${t("title")} · ${names[selectedProvider]}` : t("title"),
        description: created ? t("sessionAge", { time: duration(now - created) }) : undefined,
      })
      if (!selectedProvider) {
        return ui.col({ w: "full" }, [
          header,
          ui.col({ w: "full", pad: 16 }, [notice(view, t(status === "ready" ? "unsupported" : status))]),
        ])
      }
      const windows = providerUsage(selectedProvider)
      const children = []
      if (!windows.length) {
        children.push(notice(view, missing(selectedProvider)))
      } else {
        for (const period of periods) {
          const entry = windows.find((item) => item.period === period)
          if (entry) children.push(windowNodes(entry))
        }
      }
      const other = selectedProvider === "claude" ? "chatgpt" : "claude"
      if (display.Get().compare && (other === "claude" ? connections.anthropicOAuth : connections.openaiOAuth)) {
        const lines = summary(other)
        if (lines.length) children.push(message(`${names[other]} · ${lines.join(" · ")}`, "text-base"))
      }
      if (windows.length) {
        const age = now - Math.max(...windows.map((entry) => entry.observedAt))
        const lastRead = age < 60_000 ? t("justNow") : t("lastRead", { time: duration(age) })
        children.push(ui.row({ w: "full", align: "center", justify: "between", wrap: true, gap: 8 }, [
          ui.text(status === "offline" ? t("offline") : lastRead, { size: 12, color: "text-weak" }),
          refreshButton(view),
        ]))
      }
      children.push(ui.row({ w: "full", justify: "between", align: "center", wrap: true, gap: 8 }, [
        ui.row({ align: "center", gap: 8 }, [
          ui.switch({
            checked: remaining(),
            label: t("displayRemaining"),
            onChange: view.Handler(({ checked }) => setDisplay({ remaining: checked })),
          }),
          ui.text(t("displayRemaining"), { size: 13 }),
        ]),
        ui.button({
          text: t("dashboard"),
          icon: "arrow-up-right",
          size: "small",
          variant: "ghost",
          onPress: view.Handler(() => System.OpenExternal(dashboards[selectedProvider])),
        }),
      ]))
      return ui.col({ w: "full" }, [header, ui.col({ w: "full", pad: 16, gap: 22 }, children)])
    })
  }

  ctx.AddDialog({
    id: "usage",
    title: t("title"),
    render: dialogContent,
  })

  ctx.AddSlot({
    id: "runway-header",
    at: "session.header",
    order: 9,
    render: (view, props) => {
      if (!props.sessionId || props.active === false) return null
      const dataVersion = changed.Version()
      const provider = providerForModel()
      const key = `runway-trigger-${props.sessionId}`
      const version = `${dataVersion}:${display.Version()}:${alerts.Version()}:${provider}:${props.compact}:${props.directory}`
      return view.Memo(`runway-slot-${props.sessionId}`, version, () => {
        const entry = provider && summaryWindow(provider)
        const label = entry ? `${shortNames[provider]} ${displayPercent(entry.used)}` : t("title")
        const help = entry ? [names[provider], ...summary(provider)].join("\n") : t("title")
        const onPress = view.Handler(() => {
          Dialog.Open("usage")
          const session = Sessions.Routed() ?? Sessions.Get?.(props.sessionId)
          route(session, props.directory)
        })
        if (!entry) return ui.button({
          key, icon: "clock", text: props.compact ? undefined : label, label: help, help,
          size: "small", variant: "ghost", onPress,
        })
        return ui.row({
          key, role: "button", focusable: true, onPress, label: help, help,
          align: "center", gap: 6, pad: 5, radius: 6, hover: "surface-4",
        }, [
          ui.progressCircle({ size: 16, percentage: Math.min(100, displayedUsage(entry.used)), progress: entry.stale ? "text-weak" : tone(entry.used, thresholds()) }),
          ...(props.compact || display.Get().ringOnly ? [] : [ui.text(label, { size: 12, color: entry.stale ? "text-weak" : "text-base" })]),
        ])
      })
    },
  })

  function toggle(view, id, store) {
    return ui.settingsRow({ id, title: t(id), description: t(`${id}Hint`) }, ui.switch({
      checked: store.Get()[id] === true, label: t(id),
      onChange: view.Handler(({ checked }) => store.Set({ ...store.Get(), [id]: checked })),
    }))
  }

  function choice(view, id, value, options, update) {
    return ui.settingsRow({ id, title: t(id) }, ui.select({
      label: t(id), value: String(value), options,
      onChange: view.Handler((event) => update(event.value)),
    }))
  }

  function thresholdChoice(view, id, value, values) {
    return choice(view, id, value, values.map((n) => ({ value: String(n), label: `${n}%` })), (next) => {
      alerts.Set({ ...alerts.Get(), [id]: Number(next) })
    })
  }

  function historyRows() {
    const today = Math.floor(localTime(now) / 86_400_000)
    const days = history.Get().days.filter((item) => item.day > today - 7)
    const rows = []
    for (const provider of ["claude", "chatgpt"]) {
      const samples = days.filter((item) => item.provider === provider)
      if (!samples.length) continue
      rows.push(ui.text(names[provider], { weight: "semibold", size: 13 }))
      for (const day of [...new Set(samples.map((item) => item.day))].sort((a, b) => b - a)) {
        const readings = samples.filter((item) => item.day === day)
        const values = periods.map((period) => {
          const entry = readings.find((item) => item.period === period)
          return `${t(period === "5h" ? "short" : "weekly")}: ${entry ? `${Math.round(entry.used * 10) / 10}%` : "—"}`
        })
        rows.push(ui.row({ w: "full", justify: "between", wrap: true, gap: 8 }, [
          ui.text(dateTime(readings[0].observedAt).split(",")[0], { size: 12 }),
          ui.text(values.join(" · "), { size: 12 }),
        ]))
      }
    }
    return rows.length ? rows : [ui.text(t("noHistory"), { size: 12, color: "text-weak" })]
  }

  ctx.AddSettingsPage({
    id: "runway",
    title: t("title"),
    icon: "settings-gear",
    entries: [
      { id: "runway-remaining", title: t("displayRemaining"), description: t("displayRemainingHint") },
      { id: "runway-alerts", title: t("alertsLabel"), description: t("alertsHint") },
    ],
    render: (view) => view.Memo("runway-settings", `${display.Version()}:${alerts.Version()}:${history.Version()}:${Math.floor(localTime(now) / 86_400_000)}`, () =>
      ui.col({ w: "full", pad: 16, gap: 12 }, [
        ui.text(t("title"), { size: 20, weight: "semibold" }),
        ui.text(t("settingsDescription"), { size: 13, color: "text-weak" }),
        ui.settingsList({ title: t("displaySection") }, [
          ui.settingsRow({
            id: "runway-remaining",
            title: t("displayRemaining"),
            description: t("displayRemainingHint"),
          }, ui.switch({
            checked: remaining(),
            label: t("displayRemaining"),
            onChange: view.Handler(({ checked }) => {
              setDisplay({ remaining: checked })
              changed.Fire()
            }),
          })),
          choice(view, "period", display.Get().period ?? "7d", [
            { value: "5h", label: t("short") }, { value: "7d", label: t("weekly") },
          ], (period) => setDisplay({ period })),
          toggle(view, "ringOnly", display),
          toggle(view, "compare", display),
        ]),
        ui.settingsList({ title: t("alertsSection") }, [
          ui.settingsRow({
            id: "runway-alerts",
            title: t("alertsLabel"),
            description: t("alertsHint"),
          }, ui.switch({
            checked: alerts.Get().enabled,
            label: t("alertsLabel"),
            onChange: view.Handler(({ checked }) => alerts.Set({ ...alerts.Get(), enabled: checked })),
          })),
          thresholdChoice(view, "warning", thresholds()[0], [50, 60, 70, 75, 80, 85]),
          thresholdChoice(view, "danger", thresholds()[1], [90, 95, 98, 100]),
        ]),
        ui.settingsList({ title: t("history") }, [toggle(view, "enabled", history)]),
        ...(history.Get().enabled ? historyRows() : []),
      ]),
    ),
  })

  function route(session, fallbackDirectory) {
    const local = session?.serverId ? session.serverId === "local" : Server.IsLocal()
    const directory = local ? session?.directory || fallbackDirectory || "" : undefined
    const switched = directory !== activeDirectory
    if (switched) {
      activeDirectory = directory
      usage = empty
      connections = {}
      status = local ? "loading" : "unavailable"
      changed.Fire()
    }
    if (switched || !pending) refresh(directory)
  }

  Sessions.RoutedChanged.Connect((session) => route(session))
  route(Sessions.Routed())
  Server.OnEvent("session.step.ended").Connect(() => {
    refresh(activeDirectory)
  })

  ctx.Disposing.Connect(() => {
    disposed = true
  })

  task.spawn(async () => {
    while (!disposed) {
      await task.wait(60)
      if (disposed) return
      now = Date.now()
      route(Sessions.Routed())
      changed.Fire()
    }
  })
})
