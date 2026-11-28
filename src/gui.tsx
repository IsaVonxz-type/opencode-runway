import { Plugin, Slot, Store, Style } from "@opencode/plugin/gui"
import type { MountedSession, SessionScreen } from "@opencode/plugin/gui"
import { Schema } from "effect"
import { batch, createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { UsageRpc } from "./rpc.ts"
import { parseSnapshot, record, staleMs, subscriptionForModel } from "./windows.ts"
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
  },
  i18n: {
    en: {
      title: "AI Pulse",
      session: "Session age",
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
      refresh: "Refresh",
    },
    es: {
      title: "Pulso IA",
      session: "Desde que se creó la sesión",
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
      refresh: "Actualizar",
    },
  },
  setup(ctx) {
    const [now, setNow] = createSignal(Date.now())
    const [usage, setUsage] = createSignal<Usage>(empty)
    const [connections, setConnections] = createSignal({ anthropicOAuth: false, openaiOAuth: false })
    const [status, setStatus] = createSignal<"loading" | "ready" | "offline">("loading")
    const [refreshing, setRefreshing] = createSignal(false)
    const time = createMemo(() => new Intl.DateTimeFormat(ctx.locale.locale(), { dateStyle: "medium", timeStyle: "short" }))
    const percent = createMemo(() => new Intl.NumberFormat(ctx.locale.locale(), { style: "percent", maximumFractionDigits: 1 }))

    const elapsed = (session: MountedSession) => {
      const created = session.server.data.session.get(session.id)?.time.created
      return created === undefined ? undefined : duration(now() - created)
    }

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
        setRefreshing(true)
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
          if (!signal.aborted) setRefreshing(false)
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
        setRefreshing(false)
      })
    })

    const summary = (input: { session: MountedSession; screen: SessionScreen }) => {
      const age = elapsed(input.session)
      const provider = selectedSubscription(input)
      const fresh = provider ? providerUsage(provider).filter((entry) => !entry.staleAt) : []
      const entry = fresh.find((entry) => entry.period === "7d") ?? fresh[0]
      const usageLabel = provider && entry ? `${shortNames[provider]} ${displayPercent(entry.used)}` : undefined
      return { age, usageLabel, tone: tone(Math.max(0, ...fresh.map((entry) => entry.used))) }
    }

    const panel = (input: { session: MountedSession; screen: SessionScreen }, close: () => void) => (
      <div class="ai-pulse">
        <header class="ai-pulse-header">
          <div class="ai-pulse-line">
            <h2>{ctx.t("title")}</h2>
            <Show when={selectedSubscription(input)}>
              <button type="button" disabled={refreshing()} onClick={() => refresh()}>{ctx.t("refresh")}</button>
            </Show>
          </div>
          <Show when={elapsed(input.session)}>
            {(age) => (
              <p class="ai-pulse-session">
                <span>{ctx.t("session")}</span>
                <strong>{age()}</strong>
              </p>
            )}
          </Show>
        </header>
        <Show
          when={selectedSubscription(input)}
          keyed
          fallback={<p class="ai-pulse-muted ai-pulse-empty" role="status">{unsupported(input)}</p>}
        >
          {(provider) => {
            const windows = createMemo(() => providerUsage(provider))
            return (
              <section class="ai-pulse-provider" aria-label={names[provider]}>
                <div class="ai-pulse-line">
                  <h3>{names[provider]}</h3>
                  <button type="button" onClick={() => {
                    ctx.system.openExternal(dashboards[provider])
                    close()
                  }}>{ctx.t("dashboard")}</button>
                </div>
                <Show when={windows().length > 0} fallback={<p class="ai-pulse-muted" role="status">{missing(provider)}</p>}>
                  <For each={["5h", "7d"] as const}>
                    {(period) => (
                      <Show when={windows().find((entry) => entry.period === period)}>
                        {(entry) => (
                          <div class="ai-pulse-window" data-tone={entry().staleAt ? undefined : tone(entry().used)}>
                            <div class="ai-pulse-line">
                              <span>{ctx.t(period === "5h" ? "short" : "weekly")}</span>
                              <strong>{displayPercent(entry().used)} {percentageLabel()}</strong>
                            </div>
                            <div class="ai-pulse-track" aria-hidden="true">
                              <span style={{ width: `${Math.min(displayedUsage(entry().used), 100)}%` }} />
                            </div>
                            <p class="ai-pulse-muted">
                              <Show when={entry().resetAt} fallback={ctx.t("noReset")}>
                                {(resetAt) => (
                                  <>{ctx.t("resetsIn")} {duration(resetAt() - now())} ·{" "}
                                    <time dateTime={new Date(resetAt()).toISOString()}>{time().format(resetAt())}</time>
                                  </>
                                )}
                              </Show>
                            </p>
                            <Show when={entry().staleAt}>
                              {(seen) => <p class="ai-pulse-muted">{ctx.t("stale")}: {time().format(seen())}</p>}
                            </Show>
                          </div>
                        )}
                      </Show>
                    )}
                  </For>
                  <label class="ai-pulse-preference">
                    <input type="checkbox" checked={remaining()} onChange={(event) =>
                      ctx.stores.display.set({ remaining: event.currentTarget.checked })
                    } />
                    {ctx.t("displayRemaining")}
                  </label>
                </Show>
              </section>
            )
          }}
        </Show>
      </div>
    )

    ctx.add(Style, styles)
    ctx.add(Slot, {
      at: "session.header",
      order: 9,
      render: (input) => {
        const id = `pulso-ia-${createUniqueId()}`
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
              class="ai-pulse-trigger"
              popovertarget={id}
              aria-label={[ctx.t("title"), view().age, view().usageLabel, view().usageLabel && percentageLabel()].filter(Boolean).join(" · ")}
              aria-expanded={open()}
              aria-haspopup="dialog"
              data-tone={view().tone}
            >
              <ctx.ui.Icon name={ctx.icons.pulse} size="small" />
              <Show when={!input.compact}>
                <span>{[view().age, view().usageLabel].filter(Boolean).join(" · ")}</span>
              </Show>
            </button>
            <div
              id={id}
              ref={popover}
              popover="auto"
              class="ai-pulse-popover"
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
    pulse: '<svg viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M1.5 8h3l2-4.5 3 9 2-4.5h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  },
})
