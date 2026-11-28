import { Plugin, SettingsPage, Slot, Store, Style } from "@opencode/plugin/gui"
import type { MountedSession, SessionScreen } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { batch, createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { UsageRpc } from "./rpc.ts"
import { evaluateAlert, paceOf, parseSnapshot, providers, record, staleMs, subscriptionForModel } from "./windows.ts"
import type { Provider, Usage } from "./windows.ts"
import styles from "./gui.css?raw"

const dashboards = {
  claude: "https://claude.ai/settings/usage",
  chatgpt: "https://chatgpt.com/codex/settings/usage",
}
const names = { claude: "Claude", chatgpt: "ChatGPT" }
const shortNames = { claude: "Claude", chatgpt: "GPT" }
const empty: Usage = { claude: null, chatgpt: null }
const refreshMs = 60_000
const clockMs = 15_000

function duration(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days) return `${days}d ${hours % 24}h`
  if (hours) return `${hours}h ${minutes % 60}m`
  return minutes ? `${minutes}m` : "<1m"
}

function tone(percent: number) {
  if (percent >= 95) return "danger"
  if (percent >= 80) return "warning"
}

export default Plugin.define({
  stores: {
    display: Store.global(Schema.Struct({ remaining: Schema.Boolean }), { remaining: false }),
    alerts: Store.global(Schema.Struct({ enabled: Schema.Boolean }), { enabled: true }),
    alertState: Store.global(Schema.Struct({ windows: Schema.Record(Schema.String, Schema.String) }), { windows: {} }),
  },
  i18n: {
    en: {
      title: "Runway",
      resetsIn: "Resets in",
      noReset: "Reset time unavailable",
      claudeMissing: "Usage appears after the next reply from a Claude model.",
      chatgptMissing: "Waiting for usage data from ChatGPT.",
      stale: "Last reading",
      offline: "Could not load usage.",
      loading: "Reading usage…",
      used: "used",
      short: "5-hour window",
      weekly: "Weekly limit",
      dashboard: "View usage",
      remaining: "remaining",
      displayRemaining: "Show remaining",
      unsupported: "No subscription quota for this model.",
      outdated: "Outdated reading",
      settingsDescription: "How subscription quota is shown and when Runway warns you.",
      displaySection: "Display",
      alertsSection: "Alerts",
      displayRemainingHint: "Show the percentage left instead of the percentage used.",
      alertsLabel: "Usage alerts",
      alertsHint: "Warn when a window passes 80 % or 95 %, and when a used window resets.",
      level: "{name} {window} at {level} %",
      levelBody: "Resets in {time}.",
      resetTitle: "{name} {window} reset",
      resetBody: "Your quota is available again.",
    },
    es: {
      title: "Runway",
      resetsIn: "Reinicio en",
      noReset: "Reinicio no disponible",
      claudeMissing: "La cuota aparece tras la próxima respuesta de un modelo de Claude.",
      chatgptMissing: "A la espera de datos de uso de ChatGPT.",
      stale: "Última lectura",
      offline: "No se pudo cargar la cuota.",
      loading: "Cargando cuotas…",
      used: "usado",
      short: "Ventana de 5 h",
      weekly: "Límite semanal",
      dashboard: "Ver uso",
      remaining: "restante",
      displayRemaining: "Ver restante",
      unsupported: "Este modelo no tiene una cuota de suscripción disponible.",
      outdated: "Lectura antigua",
      settingsDescription: "Cómo se muestra la cuota de suscripción y cuándo te avisa Runway.",
      displaySection: "Visualización",
      alertsSection: "Avisos",
      displayRemainingHint: "Muestra el porcentaje que queda en lugar del usado.",
      alertsLabel: "Avisos de uso",
      alertsHint: "Avisa al pasar del 80 % o del 95 %, y cuando se reinicia una ventana que habías gastado.",
      level: "{name}: {window} al {level} %",
      levelBody: "Se reinicia en {time}.",
      resetTitle: "{name}: {window} reiniciada",
      resetBody: "Tu cuota vuelve a estar disponible.",
    },
  },
  setup(ctx) {
    const [now, setNow] = createSignal(Date.now())
    const [usage, setUsage] = createSignal<Usage>(empty)
    const [connections, setConnections] = createSignal({ anthropicOAuth: false, openaiOAuth: false })
    const [status, setStatus] = createSignal<"loading" | "ready" | "offline">("loading")
    const time = createMemo(() => new Intl.DateTimeFormat(ctx.locale.locale(), { dateStyle: "medium", timeStyle: "short" }))
    const percent = createMemo(() => new Intl.NumberFormat(ctx.locale.locale(), { style: "percent", maximumFractionDigits: 1 }))

    const remaining = () => ctx.stores.display.value.remaining
    const displayedUsage = (used: number) => remaining() ? Math.max(0, 100 - used) : used
    const displayPercent = (used: number) => percent().format(displayedUsage(used) / 100)
    const percentageLabel = () => ctx.t(remaining() ? "remaining" : "used")
    const canShowSubscription = (screen: SessionScreen | undefined) =>
      !!subscriptionForModel(screen?.composer.model()?.providerID, true, true)
    const selectedSubscription = (input: { session: MountedSession; screen: SessionScreen }) => {
      if (!input.session.server.builtin) return undefined
      const { anthropicOAuth, openaiOAuth } = connections()
      return subscriptionForModel(input.screen.composer.model()?.providerID, anthropicOAuth, openaiOAuth)
    }

    const providerUsage = (provider: Provider) => {
      const timestamp = now()
      const snapshot = usage()[provider]
      const windows = snapshot?.windows
        .filter((entry) => entry.resetAt === null || entry.resetAt > timestamp)
        .map((entry) => {
          const observedAt = entry.observedAt ?? snapshot.observedAt
          const stale = status() === "offline" || timestamp - observedAt >= staleMs
          return { ...entry, staleAt: stale ? observedAt : undefined }
        }) ?? []
      return windows
    }

    const missing = (provider: Provider) => {
      if (status() === "loading") return ctx.t("loading")
      if (status() === "offline") return ctx.t("offline")
      return ctx.t(provider === "claude" ? "claudeMissing" : "chatgptMissing")
    }

    const unsupported = (input: { session: MountedSession; screen: SessionScreen }) => {
      if (input.session.server.builtin && canShowSubscription(input.screen)) {
        if (status() === "loading") return ctx.t("loading")
        if (status() === "offline") return ctx.t("offline")
      }
      return ctx.t("unsupported")
    }

    const location = createMemo(() => {
      const session = ctx.sessions.current()
      return session?.server.builtin && canShowSubscription(ctx.screen.current()) ? session.location?.directory : undefined
    })
    const hasSession = createMemo(() => !!ctx.sessions.current())
    createEffect(() => {
      if (!hasSession()) return
      setNow(Date.now())
      const timer = setInterval(() => {
        if (!document.hidden) setNow(Date.now())
      }, clockMs)
      onCleanup(() => clearInterval(timer))
    })

    let refresh = () => {}
    createEffect(() => {
      const directory = location()
      if (!directory) return
      const client = ctx.client
      const controller = new AbortController()
      const { signal } = controller
      let pending = false
      let queued = false
      let eventTimer: ReturnType<typeof setTimeout> | undefined

      const update = async (followUp = false) => {
        if (signal.aborted || document.hidden) return
        setNow(Date.now())
        if (pending) {
          queued ||= followUp
          return
        }
        pending = true
        try {
          const value = record(await client.rpc(UsageRpc).snapshot({}, {
            location: { directory },
            signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          }))
          if (signal.aborted) return
          batch(() => {
            setUsage({ claude: parseSnapshot(value.claude), chatgpt: parseSnapshot(value.chatgpt) })
            setConnections({ anthropicOAuth: value.anthropicOAuth === true, openaiOAuth: value.openaiOAuth === true })
            setStatus("ready")
          })
        } catch {
          if (!signal.aborted) setStatus("offline")
        } finally {
          pending = false
          if (queued) {
            queued = false
            void update()
          }
        }
      }

      const tick = () => void update()
      const changed = () => {
        if (eventTimer !== undefined) return
        eventTimer = setTimeout(() => {
          eventTimer = undefined
          void update(true)
        }, 150)
      }
      const stop = client.rpc(UsageRpc).events.on("observed", changed, { signal })
      const credentials = ctx.servers.get("sidecar")?.data
      const stopCredentials = credentials?.on("credential.switched", changed)
      refresh = tick
      tick()
      document.addEventListener("visibilitychange", tick)
      const timer = setInterval(tick, refreshMs)
      onCleanup(() => {
        controller.abort()
        stop()
        stopCredentials?.()
        document.removeEventListener("visibilitychange", tick)
        clearInterval(timer)
        clearTimeout(eventTimer)
        refresh = () => {}
      })
    })

    const fill = (text: string, values: Record<string, string>) =>
      text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "")

    createEffect(() => {
      if (!ctx.stores.alerts.value.enabled || status() !== "ready") return
      const timestamp = now()
      const known = ctx.stores.alertState.value.windows
      const windows = { ...known }
      let changed = false
      for (const provider of providers) {
        for (const entry of providerUsage(provider)) {
          if (entry.staleAt || entry.resetAt === null) continue
          const key = `${provider}:${entry.period}`
          const result = evaluateAlert(windows[key], { used: entry.used, resetAt: entry.resetAt })
          if (result.next !== windows[key]) {
            windows[key] = result.next
            changed = true
          }
          const alert = result.alert
          if (!alert) continue
          const level = alert.kind === "level"
          const values = {
            name: names[provider],
            window: ctx.t(entry.period === "5h" ? "short" : "weekly"),
            level: alert.kind === "level" ? String(alert.level) : "",
            time: duration(entry.resetAt - timestamp),
          }
          const title = fill(ctx.t(level ? "level" : "resetTitle"), values)
          const message = fill(ctx.t(level ? "levelBody" : "resetBody"), values)
          ctx.toast.show({ title, description: message, duration: 10_000 })
          void ctx.attention.notify({
            title,
            message,
            variant: alert.kind === "level" && alert.level === 95 ? "error" : "default",
            id: `runway:${key}:${entry.resetAt}:${alert.kind === "level" ? alert.level : "reset"}`,
          })
        }
      }
      if (changed) ctx.stores.alertState.set({ windows })
    })

    const summary = (input: { session: MountedSession; screen: SessionScreen }) => {
      const provider = selectedSubscription(input)
      const all = provider ? providerUsage(provider) : []
      const fresh = all.filter((entry) => !entry.staleAt)
      const pool = fresh.length ? fresh : all
      const entry = pool.find((entry) => entry.period === "7d") ?? pool[0]
      const usageLabel = provider && entry ? `${shortNames[provider]} ${displayPercent(entry.used)}` : undefined
      return {
        usageLabel,
        stale: !!entry && fresh.length === 0,
        tone: tone(Math.max(0, ...fresh.map((entry) => entry.used))),
      }
    }

    const panel = (input: { session: MountedSession; screen: SessionScreen }, close: () => void) => (
      <div class="runway">
        <Show
          when={selectedSubscription(input)}
          keyed
          fallback={<p class="runway-muted runway-empty" role="status">{unsupported(input)}</p>}
        >
          {(provider) => {
            const windows = createMemo(() => providerUsage(provider))
            return (
              <section class="runway-provider" aria-label={names[provider]}>
                <div class="runway-line">
                  <h3>{names[provider]}</h3>
                  <button type="button" onClick={() => {
                    ctx.system.openExternal(dashboards[provider])
                    close()
                  }}>{ctx.t("dashboard")}</button>
                </div>
                <Show when={windows().length > 0} fallback={<p class="runway-muted" role="status">{missing(provider)}</p>}>
                  <For each={["5h", "7d"] as const}>
                    {(period) => (
                      <Show when={windows().find((entry) => entry.period === period)}>
                        {(entry) => (
                          <div class="runway-window" data-tone={entry().staleAt ? undefined : tone(entry().used)}>
                            <div class="runway-line">
                              <span>{ctx.t(period === "5h" ? "short" : "weekly")}</span>
                              <strong>{displayPercent(entry().used)} {percentageLabel()}</strong>
                            </div>
                            <div class="runway-track" aria-hidden="true">
                              <span style={{ width: `${Math.min(displayedUsage(entry().used), 100)}%` }} />
                              <Show when={paceOf(entry(), now())}>
                                {(pace) => <i style={{ "inset-inline-start": `${Math.min(displayedUsage(pace().expected), 100)}%` }} />}
                              </Show>
                            </div>

                            <p class="runway-muted">
                              <Show when={entry().resetAt} fallback={ctx.t("noReset")}>
                                {(resetAt) => (
                                  <>{ctx.t("resetsIn")} {duration(resetAt() - now())} ·{" "}
                                    <time dateTime={new Date(resetAt()).toISOString()}>{time().format(resetAt())}</time>
                                  </>
                                )}
                              </Show>
                            </p>
                            <Show when={entry().staleAt}>
                              {(seen) => <p class="runway-muted">{ctx.t("stale")}: {time().format(seen())}</p>}
                            </Show>
                          </div>
                        )}
                      </Show>
                    )}
                  </For>
                </Show>
              </section>
            )
          }}
        </Show>
      </div>
    )

    ctx.add(SettingsPage, {
      id: "runway",
      title: ctx.t("title"),
      icon: "settings-gear",
      entries: [
        { id: "runway-remaining", title: ctx.t("displayRemaining"), description: ctx.t("displayRemainingHint") },
        { id: "runway-alerts", title: ctx.t("alertsLabel"), description: ctx.t("alertsHint") },
      ],
      render: () => (
        <ctx.ui.SettingsLayout title={ctx.t("title")} description={ctx.t("settingsDescription")}>
          <ctx.ui.SettingsSection title={ctx.t("displaySection")}>
            <ctx.ui.SettingsRow id="runway-remaining" title={ctx.t("displayRemaining")} description={ctx.t("displayRemainingHint")}>
              <ctx.ui.Switch
                checked={remaining()}
                label={ctx.t("displayRemaining")}
                hideLabel
                onChange={(checked) => ctx.stores.display.set({ remaining: checked })}
              />
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>
          <ctx.ui.SettingsSection title={ctx.t("alertsSection")}>
            <ctx.ui.SettingsRow id="runway-alerts" title={ctx.t("alertsLabel")} description={ctx.t("alertsHint")}>
              <ctx.ui.Switch
                checked={ctx.stores.alerts.value.enabled}
                label={ctx.t("alertsLabel")}
                hideLabel
                onChange={(checked) => ctx.stores.alerts.set({ enabled: checked })}
              />
            </ctx.ui.SettingsRow>
          </ctx.ui.SettingsSection>
        </ctx.ui.SettingsLayout>
      ),
    })
    ctx.add(Style, styles)
    ctx.add(Slot, {
      at: "session.header",
      order: 9,
      render: (input) => {
        const id = `runway-${createUniqueId()}`
        const view = createMemo(() => summary(input))
        const [open, setOpen] = createSignal(false)
        let popover!: HTMLDivElement
        const close = () => popover.hidePopover()
        createEffect(() => {
          if (!input.active) setOpen(false)
        })
        return (
          <Show when={input.active}>
            <button
              type="button"
              class="runway-trigger"
              popovertarget={id}
              aria-label={[ctx.t("title"), view().usageLabel, view().usageLabel && percentageLabel(), view().stale && ctx.t("outdated")].filter(Boolean).join(" · ")}
              title={view().stale ? ctx.t("outdated") : undefined}
              aria-expanded={open()}
              aria-haspopup="dialog"
              data-tone={view().tone}
              data-stale={view().stale ? "" : undefined}
            >
              <ctx.ui.Icon name={ctx.icons.gauge} size="small" />
              <Show when={!input.compact && view().usageLabel}>
                <span>{view().usageLabel}{view().stale ? " ·" : ""}</span>
              </Show>
            </button>
            <div
              id={id}
              ref={popover}
              popover="auto"
              class="runway-popover"
              role="dialog"
              aria-label={ctx.t("title")}
              on:toggle={() => {
                const shown = popover.matches(":popover-open")
                setOpen(shown)
                if (shown && selectedSubscription(input)) refresh()
              }}
            >
              <Show when={open()}>{panel(input, close)}</Show>
            </div>
          </Show>
        )
      },
    })
  },
  icons: {
    gauge: '<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M2 11.5a6 6 0 0 1 12 0M8 11.5l2.8-3.6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
})
