import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { SHIT, SHIT_ENV } from './daemon'
import { Lines, answerArgv, answered, answering, drop, ended, parseEvent, pending, rowText, watchArgv } from './pairing'
import type { Answer, RequestEvent } from './pairing'

// The owner answers pairing requests from a row above the prompt.
// Nothing here reaches the model: a click runs `shit` itself, and no hook adds to the
// conversation.

const rows = atom({ plugin: 'shit', key: 'pairingRequests' } as const, [])

// The watcher is started again after it exits, sooner after a run that lasted.
const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 60_000
const LASTED_MS = 60_000
// How long a row shows how its request was answered before it goes.
const ANSWER_SHOWN_MS = 5_000

// A reload starts the module over, and the unload of the old one kills its watcher.
let isWatching = false
// What the last watcher that failed said, told to the owner once rather than on every restart: a shit
// newer than this mod that can't parse its watcher says to restart the session.
let lastFailure = ''

function sleep($: EngineInterface, ms: number): Promise<void> {
  return new Promise(resolve => $.clock.after(ms, resolve))
}

async function take($: EngineInterface, e: RequestEvent): Promise<void> {
  if (e.event === 'pending') {
    await update($, rows, rs => pending(rs, e))
    await $.ui.notify(rowText(e), { key: e.id }).catch(() => undefined)
    return
  }
  await update($, rows, rs => ended(rs, e.id))
  await $.ui.cancelNotify(e.id).catch(() => undefined)
}

async function runWatcher($: EngineInterface): Promise<void> {
  const lines = new Lines()
  const argv = watchArgv(SHIT)
  let stderr = ''
  try {
    for await (const { stream, text } of $.process.spawn({ argv, env: SHIT_ENV })) {
      if (stream === 'stderr') {
        $.ui.log(text, { to: 'debug' })
        stderr += text
        continue
      }
      for (const line of lines.push(text)) {
        const e = parseEvent(line)
        if (e === null) {
          $.ui.log(`not a pairing request: ${line}`, { to: 'debug' })
          continue
        }
        await take($, e)
      }
    }
  } catch (err) {
    $.ui.log(`${argv.join(' ')}: ${String(err)}`, { to: 'debug' })
  }
  const failure = stderr.trim().replace(/^shit: /, '')
  if (failure !== '' && failure !== lastFailure) {
    lastFailure = failure
    await $.ui.notify(failure, { key: 'watcher' }).catch(() => undefined)
  }
}

// watch keeps the watcher running for the module's life. Rows from a run that ended may be stale, so each
// run starts with none: it prints every request still pending first.
async function watch($: EngineInterface): Promise<void> {
  let retry = RETRY_FIRST_MS
  for (;;) {
    await update($, rows, () => [])
    const started = await $.clock.now()
    await runWatcher($)
    if ((await $.clock.now()) - started >= LASTED_MS) retry = RETRY_FIRST_MS
    await sleep($, retry)
    retry = Math.min(retry * 2, RETRY_MAX_MS)
  }
}

function start($: EngineInterface): void {
  if (isWatching) return
  isWatching = true
  void watch($).catch(() => undefined)
}

async function answer($: EngineInterface, id: string, a: Answer): Promise<void> {
  await update($, rows, rs => answering(rs, id, a))
  let ran
  try {
    ran = await $.process.run(answerArgv(SHIT, a, id), { env: SHIT_ENV })
  } catch (err) {
    ran = { exitCode: 1, stdout: '', stderr: String(err) }
  }
  let isDropped = false
  await update($, rows, rs => {
    const res = answered(rs, id, ran)
    isDropped = res.drop
    return res.rows
  })
  if (isDropped) {
    await sleep($, ANSWER_SHOWN_MS)
    await update($, rows, rs => drop(rs, id))
  }
}

export const register: Register = on => {
  // Only a session something draws in watches: a `-p` run or the SDK shows no row to answer from.
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    if (e.isInteractive || e.surface !== null) start($)
    return started
  })

  on('session.attach', async ($, e, next) => {
    const attached = await next(e)
    start($)
    return attached
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const rs = await read($, rows)
    if (e.props.hasSurvey || rs.length === 0) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {rs.map(r => (
          <Box key={r.id} flexDirection="row" gap={1}>
            <Text>{rowText(r)}</Text>
            {!r.isBusy && !r.isDone && (
              <Button key={`approve:${r.id}`} label="Approve" onPress={() => answer($, r.id, 'approve')} />
            )}
            {!r.isBusy && !r.isDone && (
              <Button key={`deny:${r.id}`} label="Deny" onPress={() => answer($, r.id, 'deny')} />
            )}
            {r.note !== undefined && <Text dimColor>{r.note}</Text>}
          </Box>
        ))}
      </Box>
    )
  })
}
