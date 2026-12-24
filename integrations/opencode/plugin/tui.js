// The S.H.I.T. plugin's TUI part: it asks the owner to type the code their browser shows for each pairing
// request, as Claude Code's mod shows a row. Nothing here reaches the
// model: the dialog and its answer stay in the TUI, and `shit` runs from here, outside any session.
import { execFile, spawn } from "node:child_process"

// shit setup writes this line with the daemon's settings, and the repo keeps the default daemon's.
const settings = {"command":"shit","env":{"SHIT_DAEMON":"","SHIT_HARNESS":"opencode"},"plugin":"shit","version":"{{version}}"}

// The watcher is started again after it exits, sooner after a run that lasted.
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 60_000
const LASTED_MS = 60_000

// parseEvent reads a line of `shit pair --requests --json`, or returns null for one that isn't a request
// event.
export function parseEvent(line) {
  let v
  try {
    v = JSON.parse(line)
  } catch {
    return null
  }
  if (typeof v !== "object" || v === null) return null
  const { event, offer, id, code, description, address } = v
  if (event !== "pending" && event !== "ended") return null
  if ([offer, id, code, description, address].some((s) => typeof s !== "string")) return null
  return { event, offer, id, code, description, address }
}

// The description is the browser's own words; the daemon cleaned it, and the dialog shows it as text. The
// code isn't shown: the owner reads it on their own browser, so a request from someone else's browser never
// gets it typed. Nor are the description's numbers, since a browser knows its code before it asks and could
// name it there. The dialog takes the keyboard as it shows, while the owner may be typing a prompt: what
// they type approves only if it is a code a pending request's browser shows, so a stray Enter pairs no one.
export function question(r) {
  const browser = r.description.replace(/\p{N}/gu, "").replace(/\s+/g, " ").trim() || "A browser"
  return {
    title: "Pair a browser?",
    description: `${browser} (${r.address}) wants to pair. To approve it, type the code your browser shows: pairing lets it read and comment on the reviews of the shit where your agent runs. Escape leaves it unanswered.`,
    placeholder: "Code your browser shows",
  }
}

function failure(ran) {
  const msg = ran.stderr.trim().replace(/^shit: /, "")
  return msg === "" ? `shit exited with ${ran.exitCode}` : msg
}

// The processes and the clock the TUI part uses; tests pass fakes.
export const system = {
  spawn(argv, env) {
    return spawn(argv[0], argv.slice(1), { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
  },
  run(argv, env) {
    return new Promise((resolve) => {
      execFile(argv[0], argv.slice(1), { env: { ...process.env, ...env } }, (err, stdout, stderr) => {
        const exitCode = err === null ? 0 : typeof err.code === "number" ? err.code : 1
        resolve({ exitCode, stdout, stderr: err !== null && stderr === "" ? String(err.message) : stderr })
      })
    })
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
}

// pairing keeps a watcher of the pending requests running and asks them one at a time in ui's dialog,
// until the stop it returns is called. Only one dialog shows at a time in opencode, and showing one
// replaces the one before, so the requests queue in the order they came.
export function pairing(ui, io = system) {
  let isStopped = false
  let child
  // The pending requests not answered yet, in the order they came.
  let queue = []
  // The request whose dialog shows, or which is being answered; isOpen while its dialog shows.
  let current
  // What the last watcher that failed said, told to the owner once rather than on every restart.
  let lastFailure = ""

  function toast(variant, message) {
    ui.toast.show({ variant, title: "S.H.I.T. pairing", message })
  }

  // close ends the current request's dialog, if it shows: a cleared dialog resolves as dismissed, which
  // ask ignores once current isn't it any more.
  function close() {
    const was = current
    current = undefined
    if (was?.isOpen) ui.dialog.clear()
  }

  function next() {
    if (isStopped || current !== undefined || queue.length === 0) return
    void ask(queue[0])
  }

  async function ask(r) {
    const shown = { id: r.id, isOpen: true }
    current = shown
    const typed = await ui.dialog.prompt(question(r))
    shown.isOpen = false
    if (current !== shown) return
    if (typed === undefined) {
      // Dismissed, or replaced by another dialog: the owner can still answer with `shit approve <code>`.
      queue = queue.filter((q) => q.id !== r.id)
      current = undefined
      next()
      return
    }
    // Codes pending at once differ, so the one typed names a single request. It may be another queued one
    // than the dialog's, as when someone else's browser asked first: `shit approve <code>` approves it too.
    const code = typed.trim()
    const match = queue.find((q) => q.code === code)
    if (match === undefined) {
      // The request stays queued, so its dialog shows again.
      if (code !== "") toast("error", "No browser asking to pair shows that code: type the code your browser shows.")
    } else {
      await approve(match)
    }
    if (current === shown) current = undefined
    next()
  }

  async function approve(r) {
    let ran
    try {
      ran = await io.run([settings.command, "approve", "--id", r.id], settings.env)
    } catch (err) {
      ran = { exitCode: 1, stdout: "", stderr: String(err) }
    }
    if (ran.exitCode !== 0) {
      // The request stays queued while it is pending, so its dialog shows again.
      toast("error", failure(ran))
      return
    }
    toast("success", ran.stdout.trim())
    // Approving refuses the link's other requests, which the watcher reports as ended a moment later.
    queue = queue.filter((q) => q.offer !== r.offer)
  }

  function take(e) {
    if (e.event === "pending") {
      if (!queue.some((q) => q.id === e.id)) queue.push(e)
      next()
      return
    }
    queue = queue.filter((q) => q.id !== e.id)
    if (current?.id === e.id) {
      close()
      next()
    }
  }

  // runWatcher runs one watcher until it exits. Its first lines are every request still pending.
  function runWatcher() {
    return new Promise((resolve) => {
      let rest = ""
      let stderr = ""
      try {
        child = io.spawn([settings.command, "pair", "--requests", "--json"], settings.env)
      } catch (err) {
        resolve(String(err))
        return
      }
      child.stdout.setEncoding("utf8")
      child.stderr.setEncoding("utf8")
      child.stdout.on("data", (text) => {
        const lines = (rest + text).split("\n")
        rest = lines.pop()
        for (const line of lines) {
          const e = parseEvent(line)
          if (e !== null && !isStopped) take(e)
        }
      })
      child.stderr.on("data", (text) => {
        stderr += text
      })
      // A shit that can't start may fail without a close.
      child.on("error", (err) => {
        stderr += String(err)
        resolve(stderr)
      })
      child.on("close", () => resolve(stderr))
    })
  }

  // Requests from a run that ended may be stale, and their ends would go unseen, so each run starts with
  // none and closes the dialog of the last.
  async function watch() {
    let retry = RETRY_FIRST_MS
    while (!isStopped) {
      const started = io.now()
      const stderr = await runWatcher()
      queue = []
      close()
      if (isStopped) return
      const failed = stderr.trim().replace(/^shit: /, "")
      if (failed !== "" && failed !== lastFailure) {
        lastFailure = failed
        toast("error", failed)
      }
      if (io.now() - started >= LASTED_MS) retry = RETRY_FIRST_MS
      await io.sleep(retry)
      retry = Math.min(retry * 2, RETRY_MAX_MS)
    }
  }

  void watch()
  return () => {
    isStopped = true
    queue = []
    close()
    child?.kill()
  }
}

// Only a TUI loads this part: the desktop app and `opencode run` don't, and there the owner types
// `shit approve <code>` in the conversation instead. setup's return is called when the plugin unloads.
export default {
  id: settings.plugin,
  async setup(ctx) {
    return pairing(ctx.ui)
  },
}
