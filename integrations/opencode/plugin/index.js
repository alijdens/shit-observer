// The S.H.I.T. plugin's server part: it adds the MCP server and the review-loop skill to opencode, so the
// plugin directory is the whole integration and the user's opencode.json is never edited, and runs the
// hooks that remind an idle session to wait and end an archived or deleted session's reviews.
import { execFile } from "node:child_process"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"

// shit setup writes this line with the daemon's settings, and the repo keeps the default daemon's.
const settings = {"command":"shit","env":{"SHIT_DAEMON":"","SHIT_HARNESS":"opencode"},"plugin":"shit","version":"{{version}}"}

// opencode sends the session's id under this key of each tool call's _meta, which labels a share with its
// session.
const sessionMeta = "ai.opencode/sessionID"

// server is the MCP server's config for the directory opencode runs it for, one process shared by every
// session there.
export function server(directory) {
  return {
    type: "local",
    command: [
      settings.command, "mcp",
      "--harness", "opencode",
      "--agent-name", "OpenCode",
      "--session-meta", sessionMeta,
      "--plugin-version", settings.version,
      "--dir", directory,
    ],
    environment: { ...settings.env },
  }
}

// skillPath is the review-loop skill's file. opencode doesn't read skills from a plugin directory (2.5.1),
// so the plugin adds it.
export const skillPath = fileURLToPath(new URL("./skills/review-loop/SKILL.md", import.meta.url))

// skill is the review-loop skill as opencode takes it, from its SKILL.md: the frontmatter's description,
// and the body as its content.
export function skill(text) {
  const [, frontmatter, content] = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/) ?? []
  if (frontmatter === undefined) throw new Error(`${skillPath} has no frontmatter`)
  const description = frontmatter.match(/^description: (.*)$/m)?.[1]
  return { id: settings.plugin, name: settings.plugin, description, path: skillPath, content }
}

// hookTimeout bounds each hook, in milliseconds, so a daemon that doesn't answer doesn't hold the session up.
const hookTimeout = 10_000

// hook runs `shit hook opencode <name>` with input, what opencode gave the plugin, as JSON on its stdin, and
// resolves to what it printed.
export function hook(name, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      settings.command,
      ["hook", "opencode", name],
      { env: { ...process.env, ...settings.env }, timeout: hookTimeout },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    )
    child.stdin.end(JSON.stringify(input))
  })
}

// The events that end a session: opencode sessions never close otherwise. The service stopping needs no hook,
// as the MCP process's exit ends what it shared.
const sessionEnds = ["session.archived", "session.deleted"]

// The plugin, its server and its skill are named after the daemon's plugin name, as opencode doesn't
// namespace them by plugin, so the default and the dev daemons' plugins don't clash.
export default {
  id: settings.plugin,
  async setup(ctx) {
    await ctx.mcp.transform((draft) => {
      draft.set(settings.plugin, server(ctx.location.directory))
    })
    const review = skill(await readFile(skillPath, "utf8"))
    await ctx.skill.transform((draft) => {
      draft.add(review)
    })
    await remindWhenIdle(ctx)
    endSessions(ctx)
  },
}

// remindWhenIdle continues a session about to go idle with a reminder of its reviews nothing waits on, once
// per turn: the idle hook runs again when the reminded agent is done, and then lets the session go idle. The
// reminder reads as the user's voice, so it names the reviews and carries no comment text.
// experimental.idle may go in a later opencode, and without it
// nothing reminds.
async function remindWhenIdle(ctx) {
  const reminded = new Set()
  try {
    await ctx.session.hook("experimental.idle", async (input) => {
      if (reminded.delete(input.sessionID)) return
      const reminder = (await hook("idle", input).catch(() => "")).trim()
      if (reminder === "") return
      // A session opencode refuses the message for, such as one deleted meanwhile, goes idle unreminded.
      const sent = await ctx.session
        .synthetic({
          sessionID: input.sessionID,
          text: reminder,
          description: "S.H.I.T.: reminded the agent to wait for comments",
          metadata: { source: settings.plugin },
        })
        .then(() => true, () => false)
      if (sent) reminded.add(input.sessionID)
    })
  } catch {
    // An opencode without the hook lacks session.hook or refuses the name.
  }
}

// endSessions ends the reviews of each session archived or deleted while the plugin runs.
async function endSessions(ctx) {
  try {
    for await (const event of ctx.event.subscribe({ types: sessionEnds })) {
      await hook("session-end", event).catch(() => {})
    }
  } catch {
    // The subscription closes when the plugin unloads.
  }
}
