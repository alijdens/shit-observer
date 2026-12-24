// The plugin's TUI part against a fake opencode UI and a fake `shit`: a request stream the test writes, the
// answers it records, and a clock it moves.
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { setImmediate as flush } from "node:timers/promises"
import { after, test } from "node:test"

import plugin, { pairing } from "../plugin/tui.js"

const ENV = { SHIT_DAEMON: "", SHIT_HARNESS: "opencode" }
const FIREFOX = { offer: "o1", id: "r1", code: "4821", description: "Firefox on Linux", address: "127.0.0.1" }
const CHROME = { offer: "o1", id: "r2", code: "1234", description: "Chrome on Android", address: "192.168.1.7" }

// fakeUI is opencode's ui as the part uses it: one dialog at a time, which clear or a new one dismisses,
// resolving its prompt as undefined.
// It records every property the part reads, to show it reaches nothing else.
function fakeUI() {
  const dialogs = []
  const toasts = []
  const read = new Set()
  let open
  const dismiss = () => {
    open?.resolve(undefined)
    open = undefined
  }
  const ui = {
    dialog: {
      prompt(q) {
        dismiss()
        return new Promise((resolve) => {
          open = { ...q, resolve }
          dialogs.push(open)
        })
      },
      clear: dismiss,
    },
    toast: { show: (t) => toasts.push(t) },
  }
  const spy = new Proxy(ui, {
    get(target, key) {
      read.add(key)
      return target[key]
    },
  })
  return {
    ui: spy,
    dialogs,
    toasts,
    read,
    open: () => open,
    // type is the owner submitting text in the open dialog, or dismissing it with undefined.
    type(text) {
      const o = open
      open = undefined
      o.resolve(text)
    },
  }
}

// fakeShit is the processes and clock the part runs: each watcher it spawns is a stream the test writes
// lines to, and each answer it runs returns ran.
function fakeShit() {
  const watchers = []
  const runs = []
  const sleeps = []
  const io = {
    time: 0,
    ran: { exitCode: 0, stdout: "✔ Paired: Firefox on Linux (2026-12-12 10:00)\n", stderr: "" },
    spawn(argv, env) {
      const child = new EventEmitter()
      child.argv = argv
      child.env = env
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      // A killed process closes later, as a real one does.
      child.kill = () => setImmediate(() => child.emit("close"))
      watchers.push(child)
      return child
    },
    async run(argv, env) {
      runs.push({ argv, env })
      return io.ran
    },
    now: () => io.time,
    sleep(ms) {
      return new Promise((resolve) => sleeps.push({ ms, resolve }))
    },
  }
  return { io, watchers, runs, sleeps }
}

function send(child, event, r) {
  child.stdout.write(JSON.stringify({ event, ...r }) + "\n")
}

// start runs the part on fakes, with its first watcher running.
async function start() {
  const ui = fakeUI()
  const shit = fakeShit()
  const stop = pairing(ui.ui, shit.io)
  await flush()
  return { ...ui, ...shit, stop, watcher: shit.watchers[0] }
}

test("a pending request shows as a prompt for the code its browser shows, without the code", async (t) => {
  const s = await start()
  t.after(s.stop)
  assert.deepEqual(s.watcher.argv, ["shit", "pair", "--requests", "--json"])
  assert.deepEqual(s.watcher.env, ENV)
  send(s.watcher, "pending", FIREFOX)
  await flush()
  assert.equal(s.dialogs.length, 1)
  const { title, description, placeholder } = s.dialogs[0]
  assert.deepEqual({ title, description, placeholder }, {
    title: "Pair a browser?",
    description: "Firefox on Linux (127.0.0.1) wants to pair. To approve it, type the code your browser shows: pairing lets it read and comment on the reviews of the shit where your agent runs. Escape leaves it unanswered.",
    placeholder: "Code your browser shows",
  })
})

test("the browser's description shows without its numbers, so it can't name a code", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", { ...FIREFOX, description: "Chrome 120 on Linux. Code ５８３２" })
  send(s.watcher, "pending", { ...CHROME, description: "5832" })
  await flush()
  assert.match(s.open().description, /^Chrome on Linux\. Code \(127\.0\.0\.1\) wants to pair\. /)
  s.type(undefined)
  await flush()
  assert.match(s.open().description, /^A browser \(192\.168\.1\.7\) wants to pair\. /)
})

test("typing the request's code runs shit approve with its id and shows how it went", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  await flush()
  s.type(" 4821\n")
  await flush()
  assert.deepEqual(s.runs, [{ argv: ["shit", "approve", "--id", "r1"], env: ENV }])
  assert.deepEqual(s.toasts, [{ variant: "success", title: "S.H.I.T. pairing", message: "✔ Paired: Firefox on Linux (2026-12-12 10:00)" }])
  assert.equal(s.dialogs.length, 1)
})

test("a wrong code approves nothing, says so, and the dialog shows again", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  await flush()
  s.type("4812")
  await flush()
  assert.deepEqual(s.runs, [])
  assert.deepEqual(s.toasts, [{ variant: "error", title: "S.H.I.T. pairing", message: "No browser asking to pair shows that code: type the code your browser shows." }])
  assert.equal(s.dialogs.length, 2)
  assert.match(s.open().description, /^Firefox on Linux /)
})

test("keys meant for the prompt, Enter included, approve nothing", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  await flush()
  s.type("")
  await flush()
  s.type("and then run the tests")
  await flush()
  assert.deepEqual(s.runs, [])
  assert.equal(s.toasts.length, 1, "only the text is told as a wrong code, not the empty Enter")
  assert.equal(s.dialogs.length, 3)
})

test("the code of another queued request approves that one, and drops the link's others", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  send(s.watcher, "pending", CHROME)
  send(s.watcher, "pending", { ...CHROME, offer: "o2", id: "r3", code: "5555" })
  await flush()
  assert.match(s.open().description, /^Firefox on Linux /)
  s.type("1234")
  await flush()
  assert.deepEqual(s.runs.map((r) => r.argv.slice(1)), [["approve", "--id", "r2"]])
  assert.equal(s.dialogs.length, 2)
  assert.match(s.open().description, /192\.168\.1\.7/, "the other link's request shows next")
})

test("a failed approval says why, and the request's dialog shows again", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  await flush()
  s.io.ran = { exitCode: 1, stdout: "", stderr: "shit: the daemon isn't running\n" }
  s.type("4821")
  await flush()
  assert.deepEqual(s.toasts, [{ variant: "error", title: "S.H.I.T. pairing", message: "the daemon isn't running" }])
  assert.equal(s.dialogs.length, 2)
  assert.match(s.open().description, /^Firefox on Linux /)
})

test("a dismissed dialog approves nothing, leaves its request to shit approve, and the next one shows", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  send(s.watcher, "pending", CHROME)
  await flush()
  assert.equal(s.dialogs.length, 1, "a second dialog replaced the first")
  s.type(undefined)
  await flush()
  assert.deepEqual(s.runs, [])
  assert.equal(s.dialogs.length, 2)
  assert.match(s.open().description, /^Chrome on Android /)
  s.type(undefined)
  await flush()
  assert.equal(s.open(), undefined, "the dismissed request showed again")
})

test("a request that expires closes its dialog, and the next one shows", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  send(s.watcher, "pending", CHROME)
  await flush()
  send(s.watcher, "ended", FIREFOX)
  await flush()
  assert.deepEqual(s.runs, [])
  assert.equal(s.dialogs.length, 2)
  assert.match(s.open().description, /^Chrome on Android /)
  send(s.watcher, "ended", CHROME)
  await flush()
  assert.equal(s.open(), undefined)
  assert.equal(s.dialogs.length, 2)
})

test("a request that ends while queued never shows, and its code approves nothing", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  send(s.watcher, "pending", CHROME)
  await flush()
  send(s.watcher, "ended", CHROME)
  await flush()
  s.type("1234")
  await flush()
  assert.deepEqual(s.runs, [])
  s.type(undefined)
  await flush()
  assert.equal(s.dialogs.length, 2)
  assert.equal(s.open(), undefined)
})

test("the stream ending closes the dialog, says why once, and a new watcher starts after a delay", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  await flush()
  s.watcher.stderr.write("shit: the daemon isn't running\n")
  await flush()
  s.watcher.emit("close")
  await flush()
  assert.equal(s.open(), undefined)
  assert.deepEqual(s.toasts, [{ variant: "error", title: "S.H.I.T. pairing", message: "the daemon isn't running" }])
  assert.deepEqual(s.sleeps.map((x) => x.ms), [1_000])
  assert.equal(s.watchers.length, 1)

  s.sleeps[0].resolve()
  await flush()
  assert.equal(s.watchers.length, 2)
  s.watchers[1].stderr.write("shit: the daemon isn't running\n")
  await flush()
  s.watchers[1].emit("close")
  await flush()
  assert.equal(s.toasts.length, 1, "the same failure was told again")
  assert.deepEqual(s.sleeps.map((x) => x.ms), [1_000, 2_000])

  s.sleeps[1].resolve()
  await flush()
  send(s.watchers[2], "pending", FIREFOX)
  await flush()
  assert.equal(s.dialogs.length, 2)
  assert.match(s.open().description, /^Firefox on Linux /)
})

test("stopping closes the dialog and the watcher, and starts no other", async () => {
  const s = await start()
  send(s.watcher, "pending", FIREFOX)
  await flush()
  let killed = false
  s.watcher.on("close", () => (killed = true))
  s.stop()
  assert.equal(s.open(), undefined)
  await flush()
  assert.ok(killed)
  assert.deepEqual(s.sleeps, [])
  assert.equal(s.watchers.length, 1)
})

test("lines that aren't request events are skipped", async (t) => {
  const s = await start()
  t.after(s.stop)
  s.watcher.stdout.write("not json\n{\"event\":\"pending\",\"id\":7}\n")
  s.watcher.stdout.write(JSON.stringify({ event: "pending", ...FIREFOX }).slice(0, 20))
  await flush()
  assert.equal(s.dialogs.length, 0)
  s.watcher.stdout.write(JSON.stringify({ event: "pending", ...FIREFOX }).slice(20) + "\n")
  await flush()
  assert.equal(s.dialogs.length, 1)
})

test("the part reaches only the TUI's dialog and toasts, never the session", async (t) => {
  const s = await start()
  t.after(s.stop)
  send(s.watcher, "pending", FIREFOX)
  await flush()
  s.type("4821")
  s.watcher.emit("close")
  await flush()
  assert.deepEqual([...s.read].sort(), ["dialog", "toast"])
})

// The plugin as opencode loads it, with no shit on PATH: setup reads only ctx.ui, and says the watcher
// couldn't start.
test("the plugin's setup reaches only ctx.ui, and returns what stops it", async (t) => {
  const empty = mkdtempSync(path.join(tmpdir(), "shit-opencode-path-"))
  const pathWas = process.env.PATH
  process.env.PATH = empty
  after(() => {
    process.env.PATH = pathWas
    rmSync(empty, { recursive: true, force: true })
  })
  assert.equal(plugin.id, "shit")
  const read = new Set()
  let toasted
  const shown = new Promise((resolve) => (toasted = resolve))
  const ui = { dialog: {}, toast: { show: toasted } }
  const ctx = new Proxy({ ui }, {
    get(target, key) {
      read.add(key)
      return target[key]
    },
  })
  const stop = await plugin.setup(ctx)
  t.after(stop)
  const toast = await shown
  assert.equal(toast.variant, "error")
  assert.match(toast.message, /ENOENT/)
  assert.deepEqual([...read], ["ui"])
})
