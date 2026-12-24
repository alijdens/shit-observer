// The plugin's server part against a fake opencode context. The tests live outside the plugin directory, so
// setup doesn't install them.
import assert from "node:assert/strict"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, beforeEach, test } from "node:test"

// The plugin directory as setup writes it for the default daemon, but for the version: the repo's index.js
// beside the shared skill.
const here = import.meta.dirname
const dir = mkdtempSync(path.join(tmpdir(), "shit-opencode-"))
const skillFile = path.join(dir, "skills", "review-loop", "SKILL.md")
mkdirSync(path.dirname(skillFile), { recursive: true })
copyFileSync(path.join(here, "../plugin/index.js"), path.join(dir, "index.js"))
copyFileSync(path.join(here, "../../../internal/integrations/skill/SKILL.md"), skillFile)
const { default: plugin } = await import(path.join(dir, "index.js"))
after(() => rmSync(dir, { recursive: true, force: true }))

// A fake shit, first on PATH, which the plugin's settings run: it logs each run's arguments, the JSON on its
// stdin and the environment the plugin sets, then prints FAKE_SHIT_OUT and exits with FAKE_SHIT_EXIT.
const bin = path.join(dir, "bin")
const log = path.join(dir, "shit.log")
mkdirSync(bin)
writeFileSync(
  path.join(bin, "shit"),
  `#!/usr/bin/env node
const fs = require("node:fs")
const { SHIT_DAEMON, SHIT_HARNESS } = process.env
const input = JSON.parse(fs.readFileSync(0, "utf8"))
fs.appendFileSync(process.env.FAKE_SHIT_LOG, JSON.stringify({ args: process.argv.slice(2), input, env: { SHIT_DAEMON, SHIT_HARNESS } }) + "\\n")
process.stdout.write(process.env.FAKE_SHIT_OUT)
process.exit(Number(process.env.FAKE_SHIT_EXIT))
`,
)
chmodSync(path.join(bin, "shit"), 0o755)
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
process.env.FAKE_SHIT_LOG = log

beforeEach(() => {
  rmSync(log, { force: true })
  process.env.FAKE_SHIT_OUT = ""
  process.env.FAKE_SHIT_EXIT = "0"
})

// runs are the fake shit's runs since the test began.
function runs() {
  try {
    return readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

// What opencode 2.5.1 gave the plugin: experimental.idle's input, and the events that archived and deleted a
// session.
const recorded = (name) => JSON.parse(readFileSync(path.join(here, "../testdata", name), "utf8"))
const idle = recorded("idle.json")
const archived = recorded("session-archived.json")
const deleted = recorded("session-deleted.json")

// events is a subscription the test feeds: send resolves once the plugin asks for the next event, done with
// the one sent.
function events() {
  let pull
  let handled
  const iterator = {
    next() {
      handled?.()
      return new Promise((resolve) => {
        pull = resolve
      })
    },
  }
  return {
    iterable: { [Symbol.asyncIterator]: () => iterator },
    send: (event) =>
      new Promise((resolve) => {
        handled = resolve
        pull({ value: event, done: false })
      }),
  }
}

// fakeContext records what each transform adds, applied to drafts that have nothing yet, the session hooks
// registered, the synthetic messages sent and the events subscribed to. hook replaces the session domain's
// hook registration, null for an opencode without one; refuse has opencode refuse synthetic messages.
function fakeContext(directory, { hook, refuse = false } = {}) {
  const servers = new Map()
  const skills = new Map()
  const hooks = new Map()
  if (hook === undefined) hook = (name, callback) => hooks.set(name, callback)
  const synthetic = []
  const subscribed = []
  const stream = events()
  const domain = (draft) => ({
    async transform(callback) {
      callback(draft)
      return { dispose() {} }
    },
  })
  const ctx = {
    location: { directory },
    mcp: domain({ set: (name, config) => servers.set(name, config) }),
    skill: domain({ add: (skill) => skills.set(skill.id, skill) }),
    session: {
      ...(hook && { hook: async (name, callback) => (hook(name, callback), { dispose() {} }) }),
      synthetic: async (input) => {
        synthetic.push(input)
        if (refuse) throw new Error("no such session")
      },
    },
    event: {
      subscribe(options) {
        subscribed.push(options)
        return stream.iterable
      },
    },
  }
  return { ctx, servers, skills, hooks, synthetic, subscribed, send: stream.send }
}

test("the plugin is named after the daemon's plugin name", () => {
  assert.equal(plugin.id, "shit")
  assert.equal(typeof plugin.setup, "function")
})

test("setup adds the MCP server for the directory opencode serves, labelled from _meta", async () => {
  const { ctx, servers } = fakeContext("/home/me/project")
  await plugin.setup(ctx)
  assert.deepEqual([...servers.keys()], ["shit"])
  assert.deepEqual(servers.get("shit"), {
    type: "local",
    command: [
      "shit", "mcp",
      "--harness", "opencode",
      "--agent-name", "OpenCode",
      "--session-meta", "ai.opencode/sessionID",
      "--plugin-version", "{{version}}",
      "--dir", "/home/me/project",
    ],
    environment: { SHIT_DAEMON: "", SHIT_HARNESS: "opencode" },
  })
})

test("setup adds the review-loop skill, named after the plugin, from its file", async () => {
  const { ctx, skills } = fakeContext("/home/me/project")
  await plugin.setup(ctx)
  assert.deepEqual([...skills.keys()], ["shit"])
  const skill = skills.get("shit")
  const text = readFileSync(skillFile, "utf8")
  assert.equal(skill.name, "shit")
  assert.equal(skill.path, skillFile)
  assert.match(skill.description, /^Use when the user wants to review/)
  assert.ok(text.endsWith(skill.content), "the content isn't the file's body")
  assert.ok(skill.content.startsWith("\n# Reviewing a doc"), "the content holds the frontmatter")
})

const reminder = "S.H.I.T.: nothing waits for the user's comments on your open review, so they won't reach you:\n- supper.md (review R1)\n"

test("a session going idle with reviews nobody waits on continues with the reminder, once per turn", async () => {
  const { ctx, hooks, synthetic } = fakeContext("/home/me/project")
  await plugin.setup(ctx)
  process.env.FAKE_SHIT_OUT = reminder
  await hooks.get("experimental.idle")(idle)
  assert.deepEqual(runs(), [
    { args: ["hook", "opencode", "idle"], input: idle, env: { SHIT_DAEMON: "", SHIT_HARNESS: "opencode" } },
  ])
  assert.deepEqual(synthetic, [
    {
      sessionID: idle.sessionID,
      text: reminder.trim(),
      description: "S.H.I.T.: reminded the agent to wait for comments",
      metadata: { source: "shit" },
    },
  ])

  // The reminded agent is done: the session goes idle.
  await hooks.get("experimental.idle")(idle)
  assert.equal(runs().length, 1, "asked shit again in the turn it reminded")
  assert.equal(synthetic.length, 1, "reminded twice in a turn")

  await hooks.get("experimental.idle")(idle)
  assert.equal(runs().length, 2, "didn't ask shit in the next turn")
  assert.equal(synthetic.length, 2, "didn't remind in the next turn")
})

test("a session going idle with no review nobody waits on goes idle", async () => {
  const { ctx, hooks, synthetic } = fakeContext("/home/me/project")
  await plugin.setup(ctx)
  await hooks.get("experimental.idle")(idle)
  await hooks.get("experimental.idle")(idle)
  assert.equal(runs().length, 2)
  assert.deepEqual(synthetic, [])
})

test("a session goes idle when shit fails", async () => {
  const { ctx, hooks, synthetic } = fakeContext("/home/me/project")
  await plugin.setup(ctx)
  process.env.FAKE_SHIT_OUT = reminder
  process.env.FAKE_SHIT_EXIT = "1"
  await hooks.get("experimental.idle")(idle)
  assert.equal(runs().length, 1)
  assert.deepEqual(synthetic, [])
})

test("a session opencode refuses the reminder for goes idle, and is reminded at its next idle", async () => {
  const { ctx, hooks, synthetic } = fakeContext("/home/me/project", { refuse: true })
  await plugin.setup(ctx)
  process.env.FAKE_SHIT_OUT = reminder
  await hooks.get("experimental.idle")(idle)
  await hooks.get("experimental.idle")(idle)
  assert.equal(runs().length, 2)
  assert.equal(synthetic.length, 2)
})

test("archiving or deleting a session ends its reviews", async () => {
  const { ctx, subscribed, send } = fakeContext("/home/me/project")
  await plugin.setup(ctx)
  assert.deepEqual(subscribed, [{ types: ["session.archived", "session.deleted"] }])
  await send(archived)
  await send(deleted)
  const env = { SHIT_DAEMON: "", SHIT_HARNESS: "opencode" }
  assert.deepEqual(runs(), [
    { args: ["hook", "opencode", "session-end"], input: archived, env },
    { args: ["hook", "opencode", "session-end"], input: deleted, env },
  ])
})

test("a session whose reviews shit fails to end doesn't stop the next one's", async () => {
  const { ctx, send } = fakeContext("/home/me/project")
  await plugin.setup(ctx)
  process.env.FAKE_SHIT_EXIT = "1"
  await send(archived)
  await send(deleted)
  assert.deepEqual(runs().map((run) => run.input), [archived, deleted])
})

test("without experimental.idle, the plugin sets up the rest and reminds of nothing", async () => {
  for (const [name, hook] of [
    ["an opencode with no session hooks", null],
    [
      "an opencode that refuses the hook",
      (name) => {
        throw new Error(`no session hook ${name}`)
      },
    ],
  ]) {
    const { ctx, servers, skills, subscribed } = fakeContext("/home/me/project", { hook })
    await plugin.setup(ctx)
    assert.deepEqual([...servers.keys()], ["shit"], name)
    assert.deepEqual([...skills.keys()], ["shit"], name)
    assert.equal(subscribed.length, 1, name)
  }
})
