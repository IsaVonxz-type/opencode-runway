import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { Script } from "node:vm"

const entry = new Script(await readFile(new URL("../gui/init.js", import.meta.url), "utf8"))
const messages = JSON.parse(await readFile(new URL("../gui/locales/es.json", import.meta.url), "utf8"))

function setup(initialSession, local = true) {
  const signal = { Connect() {}, Fire() {}, Version: () => 0 }
  const view = { Memo: (_, version, build) => build(), Handler: (fn) => fn }
  const now = Date.parse("2026-12-18T04:45:00Z")
  const session = initialSession === undefined ? { id: "one", serverId: "local", directory: "/project", created: now - 3600000 } : initialSession
  let slot, dialog, opened, resolve, settings
  const response = new Promise((done) => { resolve = done })
  const requests = []
  const notifications = []
  const services = {
    Toast: { Show() {} },
    Notifications: { Notify: (data) => notifications.push(data) },
    System: { UtcOffset: () => -5 * 3600 },
    Sessions: { Routed: () => session, RoutedChanged: signal },
    Composer: { Model: () => ({ providerId: "openai", modelId: "gpt-6.3-astra" }) },
    Dialog: { Open: (id) => { opened = id } },
    I18n: { T: (key, args) => messages[key].replace("{{time}}", args?.time) },
    Store: { Value: (_, value) => ({ Get: () => value, Set: (next) => { value = next }, Version: () => 0 }) },
    Server: {
      IsLocal: () => local,
      OnEvent: () => signal,
      RequestAsync: (...args) => { requests.push(args); return response },
    },
  }
  const module = {}
  const tasks = []
  const ui = new Proxy({}, { get: (_, type) => (props, children) => ({ type, props, children }) })
  entry.runInNewContext({
    Date: class extends Date { static now() { return now } },
    module,
    require: (name) => name === "@opencode/ui" ? ui : { defineWindow: (setup) => setup },
    task: { spawn: (fn) => tasks.push(fn()), wait: () => new Promise(() => {}) },
  })
  module.exports({
    GetService: (name) => services[name],
    CreateSignal: () => signal,
    Disposing: signal,
    AddDialog: (spec) => { dialog = spec },
    AddSlot: (spec) => { slot = spec },
    AddSettingsPage: (spec) => { settings = spec },
  })
  const button = (directory = session?.directory) => slot.render(view, { sessionId: session?.id ?? "one", directory, active: true })
  assert.equal(slot.at, "session.header")
  return { button, dialog, view, settings, services, requests, notifications, tasks, resolve, now, get opened() { return opened } }
}

test("Astra reads local quotas without a workspace directory at startup", async () => {
  const { button, dialog, view, requests, resolve, tasks, now } = setup(null)
  assert.equal(requests.length, 1)
  assert.equal(requests[0][3].server, "local")
  assert.equal("directory" in requests[0][3], false)
  button().props.onPress()
  const chatgpt = { observedAt: now, windows: [{ period: "7d", used: 2 }] }
  resolve({ ok: true, json: { output: { openaiOAuth: true, chatgpt } } })
  await tasks[0]
  assert.match(JSON.stringify(dialog.render(view)), /2% usado/)
  assert.match(button().props.help, /ChatGPT/)
})

test("opening the header recovers a late session without a routing event", async () => {
  const { button, dialog, services, requests, view, resolve, tasks } = setup(null, false)
  assert.doesNotMatch(JSON.stringify(dialog.render(view)), /Cargando cuotas/)
  services.Sessions.Routed = () => ({ id: "one", serverId: "local" })
  button("/project").props.onPress()
  assert.equal(requests[0][3].directory, "/project")
  resolve({ ok: false })
  await tasks.at(-1)
  assert.match(JSON.stringify(dialog.render(view)), /Actualizar/)
  assert.match(JSON.stringify(dialog.render(view)), /No se pudo cargar/)
})

test("remote sessions never query the local subscription or stay in loading", () => {
  const { button, dialog, view, requests } = setup({ id: "one", serverId: "remote", directory: "/project" })
  button().props.onPress()
  assert.equal(requests.length, 0)
  assert.match(JSON.stringify(dialog.render(view)), /servidor local/)
})

test("the header opens Runway while usage is pending and renders ChatGPT quota without polling on render", async () => {
  const app = setup()
  const { button, dialog, view, settings, services, requests, notifications, tasks, resolve, now } = app
  button().props.onPress()
  assert.equal(app.opened, dialog.id)
  assert.match(JSON.stringify(dialog.render(view)), /Cargando cuotas/)
  assert.equal(requests.length, 1)
  assert.equal(JSON.stringify(requests[0].slice(0, 3)), '["POST","/api/rpc/opencode-runway/snapshot",{"input":{}}]')
  const chatgpt = { observedAt: now, windows: [
    { period: "5h", used: 23, resetAt: Date.parse("2026-12-18T08:22:08Z") },
    { period: "7d", used: 42, resetAt: Date.parse("2026-12-23T19:45:20Z") },
  ] }
  const claude = { observedAt: now, windows: [{ period: "7d", used: 36, resetAt: now + 86400000 }] }
  resolve({ ok: true, json: { output: { openaiOAuth: true, chatgpt, anthropicOAuth: true, claude } } })
  await tasks[0]
  const count = requests.length
  assert.equal(button().children[1].props, "GPT 42%")
  assert.equal(button().children[0].props.percentage, 42)
  assert.match(button().props.help, /5 horas: 23% usado\nLímite semanal: 42% usado/)
  button()
  assert.equal(requests.length, count)
  const panel = JSON.stringify(dialog.render(view))
  assert.match(panel, /42% usado/)
  assert.match(panel, /Mañana, 03:22/)
  assert.match(panel, /23 dic, 14:45/)
  assert.doesNotMatch(panel, /2026-/)
  assert.match(panel, /Duración de la sesión: 1h/)
  assert.match(panel, /Actualizado hace un momento/)
  assert.doesNotMatch(panel, /Claude/)
  function nodes(node) {
    return [node, ...[node.children ?? []].flat().filter((child) => child?.type).flatMap(nodes)]
  }
  const setting = (label) => nodes(settings.render(view)).find((node) => node.props?.label === label)
  setting("Comparar proveedores").props.onChange({ checked: true })
  assert.match(JSON.stringify(dialog.render(view)), /Claude · Límite semanal: 36% usado/)
  setting("Primer aviso").props.onChange({ value: "50" })
  setting("Cuota en la cabecera").props.onChange({ value: "5h" })
  setting("Mostrar cuota restante").props.onChange({ checked: true })
  assert.equal(button().children[1].props, "GPT 77%")
  setting("Mostrar solo el círculo").props.onChange({ checked: true })
  assert.equal(button().children.length, 1)
  assert.equal(button().children[0].props.percentage, 77)
  setting("Guardar lecturas diarias").props.onChange({ checked: true })
  const refresh = nodes(dialog.render(view)).find((node) => node.props?.text === "Actualizar")
  refresh.props.onPress()
  refresh.props.onPress()
  assert.equal(requests.length, count + 1)
  await tasks.at(-1)
  assert.match(JSON.stringify(settings.render(view)), /Límite de 5 horas: 23% · Límite semanal: 42%/)
  chatgpt.windows[0].used = 51
  for (let i = 0; i < 2; i++) {
    button().props.onPress()
    await tasks.at(-1)
  }
  assert.equal(notifications.length, 1)
  assert.match(notifications[0].id, /:50$/)
  assert.equal(button().children[0].props.progress, "status-warning")
  services.Server.RequestAsync = async () => ({ ok: false })
  button().props.onPress()
  await tasks.at(-1)
  assert.match(JSON.stringify(dialog.render(view)), /No se pudo cargar la cuota/)
  assert.match(button().props.help, /Datos sin actualizar/)
})
