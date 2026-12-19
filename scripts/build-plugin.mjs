import { readFile, writeFile } from "node:fs/promises"
import { Script } from "node:vm"

const packageFile = new URL("../package.json", import.meta.url)
const manifestFile = new URL("../gui/plugin.toml", import.meta.url)
const entryFile = new URL("../gui/init.js", import.meta.url)
const packageJson = JSON.parse(await readFile(packageFile, "utf8"))
const manifest = await readFile(manifestFile, "utf8")
const version = manifest.match(/^version\s*=\s*"([^"]+)"/m)?.[1]

if (!version) throw new Error("gui/plugin.toml is missing its version")
if (version !== packageJson.version) {
  await writeFile(manifestFile, manifest.replace(/^version\s*=\s*"[^"]*"/m, `version = "${packageJson.version}"`))
}

const entry = await readFile(entryFile, "utf8")
new Script(entry, { filename: "gui/init.js" })
for (const locale of ["en", "es"]) {
  JSON.parse(await readFile(new URL(`../gui/locales/${locale}.json`, import.meta.url), "utf8"))
}
console.log(`Prepared Runway GUI plugin ${packageJson.version}.`)
