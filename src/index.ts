import { Plugin } from "@opencode/plugin"
import { UsageRpc } from "./rpc.ts"
import {
  claudeAgentRateLimit,
  claudeHeaders,
  codexFrame,
  codexHeaders,
  mergeSnapshots,
  parseSnapshot,
  record,
} from "./windows.ts"
import type { Provider, Snapshot, Window } from "./windows.ts"

const snapshots: Record<Provider, Snapshot | null> = { claude: null, chatgpt: null }

export default Plugin.define({
  id: "opencode-runway",
  async setup(ctx) {
    const stored = record(await ctx.storage.get("snapshots").catch(() => undefined))
    snapshots.claude = mergeSnapshots(snapshots.claude, parseSnapshot(stored.claude))
    snapshots.chatgpt = mergeSnapshots(snapshots.chatgpt, parseSnapshot(stored.chatgpt))

    const registration = await ctx.rpc.register(UsageRpc, {
      snapshot: async () => {
        const [anthropic, openai] = await Promise.all([
          ctx.integration.connection.active("anthropic"),
          ctx.integration.connection.active("openai"),
        ])
        if (!snapshots.claude) void backfillClaude()
        return {
          claude: snapshots.claude,
          chatgpt: snapshots.chatgpt,
          anthropicOAuth: anthropic?.type === "credential" && anthropic.method === "oauth",
          openaiOAuth: openai?.type === "credential" && openai.method === "oauth",
        }
      },
    })

    let saveTimer: ReturnType<typeof setTimeout> | undefined
    const persist = () => {
      if (saveTimer) return
      saveTimer = setTimeout(() => {
        saveTimer = undefined
        void ctx.storage.set("snapshots", JSON.parse(JSON.stringify(snapshots))).catch(() => undefined)
      }, 2000)
    }

    const observe = (provider: Provider, windows: Window[], observedAt = Date.now()) => {
      if (!windows.length) return
      snapshots[provider] = mergeSnapshots(snapshots[provider], { observedAt, windows })
      persist()
      void registration.events.emit("observed", {}).catch(() => undefined)
    }

    let backfilledAt = 0
    const backfillClaude = async () => {
      if (Date.now() - backfilledAt < 10 * 60_000) return
      backfilledAt = Date.now()
      try {
        const page = record(await ctx.session.list({ limit: 8 }))
        const sessions = Array.isArray(page.data) ? page.data : []
        for (const session of sessions) {
          const id = record(session).id
          if (typeof id !== "string") continue
          const messages = await ctx.session.context({ sessionID: id })
          for (const message of [...messages].reverse()) {
            const item = record(message)
            if (item.type !== "assistant") continue
            const windows = claudeAgentRateLimit(item.native)
            if (!windows.length) continue
            const time = record(item.time)
            observe("claude", windows, Number(time.completed ?? time.created) || Date.now())
            return
          }
        }
      } catch {}
    }

    await ctx.session.hook(
      "http.response",
      ({ response }) => observe("claude", claudeHeaders(response.headers)),
      { providerID: "anthropic" },
    )
    await ctx.session.hook(
      "http.response",
      ({ response }) => observe("chatgpt", codexHeaders(response.headers)),
      { providerID: "openai" },
    )
    await ctx.session.hook(
      "experimental.ws.receive",
      ({ frame }) => observe("chatgpt", codexFrame(frame)),
      { providerID: "openai" },
    )

    const controller = new AbortController()
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.step.ended"], signal: controller.signal })) {
        observe("claude", claudeAgentRateLimit(event.data.native), event.created)
      }
    })().catch((error: unknown) => {
      if (!controller.signal.aborted) console.warn("opencode-runway: could not observe session events", error)
    })
    return () => {
      controller.abort()
      if (!saveTimer) return
      clearTimeout(saveTimer)
      void ctx.storage.set("snapshots", JSON.parse(JSON.stringify(snapshots))).catch(() => undefined)
    }
  },
})
