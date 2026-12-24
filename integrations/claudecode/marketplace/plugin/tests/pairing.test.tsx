import { describe, expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { Lines, answerArgv, parseEvent, watchArgv } from '../hooks/pairing'

const FIREFOX = '{"event":"pending","offer":"o1","id":"r1","code":"4821","description":"Firefox on Linux","address":"127.0.0.1","requested_at":"2026-12-06T18:02:00Z"}\n'
const FIREFOX_ENDED = FIREFOX.replace('"pending"', '"ended"')
const ROW = 'Firefox on Linux (127.0.0.1) wants to pair, code 4821'

const BAND = {
  plugin: 'shit',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const SURFACES = ['terminal', 'desktop'] as const

// Each act on a drawing takes the kit a good part of a second.
const SLOW = { timeoutMs: 30_000 }

describe('the watcher lines', () => {
  test('a line cut across pieces is read once whole', async () => {
    const lines = new Lines()
    expect(lines.push(FIREFOX.slice(0, 30))).toEqual([])
    expect(lines.push(FIREFOX.slice(30) + FIREFOX_ENDED)).toEqual([FIREFOX.trim(), FIREFOX_ENDED.trim()])
  })

  test('a request event keeps what the row shows', async () => {
    expect(parseEvent(FIREFOX)).toEqual({ event: 'pending', id: 'r1', code: '4821', description: 'Firefox on Linux', address: '127.0.0.1' })
  })

  test('the watcher and the answers run the shit setup configured', async () => {
    expect(watchArgv('/home/me/shit/bin/shit')).toEqual(['/home/me/shit/bin/shit', 'pair', '--requests', '--json'])
    expect(answerArgv('/home/me/shit/bin/shit', 'deny', 'r1')).toEqual(['/home/me/shit/bin/shit', 'deny', '--id', 'r1'])
  })

  test('a line that is no request event is left out', async () => {
    for (const line of ['not json', 'null', '{"event":"gone","id":"r1","code":"1","description":"d","address":"a"}', '{"event":"pending","id":1,"code":"1","description":"d","address":"a"}']) {
      expect(parseEvent(line)).toBe(null)
    }
  })
})

// fakeShit stands for `shit` beneath the mod: the watcher prints what the test writes, and a command
// answers as the test says.
function fakeShit(on: On, answers: Record<string, { exitCode: number; stdout?: string; stderr?: string }> = {}) {
  const spawned: string[][] = []
  const ran: string[][] = []
  // The environment each spawned or run command got over the host's, in the order they started.
  const envs: (Record<string, string> | undefined)[] = []
  const notified: string[] = []
  const cancelled: string[] = []
  let pieces: { stream: 'stdout' | 'stderr'; text: string }[] = []
  let isExited = false
  let wake = () => {}
  on('process.spawn', async function* (_, e, next) {
    spawned.push([...e.argv])
    envs.push(e.env)
    isExited = false
    // The mod unloads at the test's end, which kills its watcher.
    next.signal.addEventListener('abort', () => wake())
    for (;;) {
      const piece = pieces.shift()
      if (piece !== undefined) {
        yield piece
        continue
      }
      if (isExited) return { value: { code: 1, signal: null } }
      if (next.signal.aborted) return { value: { code: null, signal: 'SIGTERM' } }
      await new Promise<void>(resolve => (wake = resolve))
    }
  })
  on('process.run', (_, e) => {
    ran.push([...e.argv])
    envs.push(e.init?.env)
    const a = answers[e.argv.join(' ')] ?? { exitCode: 127, stderr: 'not faked' }
    return { value: { exitCode: a.exitCode, stdout: a.stdout ?? '', stderr: a.stderr ?? '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('ui.notify', (_, e) => {
    notified.push(e.text)
    return { value: { isSent: true, channel: 'terminal_bell' } }
  })
  on('ui.cancelNotify', (_, e) => {
    cancelled.push(e.key)
    return { value: { isSent: false } }
  })
  on('ui.log', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  return {
    spawned,
    ran,
    envs,
    notified,
    cancelled,
    print(text: string) {
      pieces.push({ stream: 'stdout', text })
      wake()
    },
    printErr(text: string) {
      pieces.push({ stream: 'stderr', text })
      wake()
    },
    exit() {
      isExited = true
      wake()
    },
  }
}

const interactive = { cwd: '/', surface: 'terminal', isInteractive: true } as const

test('a pending request shows a row and a notification, and goes when it ends', SLOW, async ($, on) => {
  const clock = mock.clock(on)
  const shit = fakeShit(on)
  await $.session.start(interactive)
  await clock.settle()
  expect(shit.spawned).toEqual([['shit', 'pair', '--requests', '--json']])

  shit.print(FIREFOX.slice(0, 20))
  shit.print(FIREFOX.slice(20))
  await clock.settle()
  expect(shit.notified).toEqual([ROW])
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: ROW }))?.text).toBe(ROW)
    expect((await ui.find({ key: 'approve:r1' }))?.props.label).toBe('Approve')
    expect((await ui.find({ key: 'deny:r1' }))?.props.label).toBe('Deny')
    await ui.unmount()
  }

  shit.print(FIREFOX_ENDED)
  await clock.settle()
  expect(shit.cancelled).toEqual(['r1'])
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: ROW })).toBe(undefined)
  await ui.unmount()
})

test("Approve runs shit approve with the request's id and shows the result on every surface, and nothing reaches the conversation", SLOW, async ($, on) => {
  const clock = mock.clock(on)
  const session = mock.session(on)
  const shit = fakeShit(on, { 'shit approve --id r1': { exitCode: 0, stdout: '✔ Paired: Firefox on Linux (2026-12-06 18:02)\n' } })
  await $.session.start(interactive)
  await clock.settle()
  shit.print(FIREFOX)
  await clock.settle()

  const desktop = await $.ui.mount({ ...BAND, surface: 'desktop' })
  const terminal = await $.ui.mount({ ...BAND, requestId: 'band-terminal', surface: 'terminal' })
  // The press is done once its row has shown the result for a while, on the mocked clock.
  const pressed = desktop.press({ key: 'approve:r1' })
  await clock.settle()
  expect(shit.ran).toEqual([['shit', 'approve', '--id', 'r1']])
  // Both the watcher and the answer reach the default daemon whatever SHIT_DAEMON the session has, and say
  // the plugin runs them.
  const env = { SHIT_DAEMON: '', SHIT_HARNESS: 'claude-code' }
  expect(shit.envs).toEqual([env, env])
  expect((await terminal.find({ type: 'Text', text: /Paired/ }))?.text).toBe('✔ Paired: Firefox on Linux (2026-12-06 18:02)')
  expect(await terminal.find({ key: 'approve:r1' })).toBe(undefined)

  // The approval ends the request, and the row stays a moment to show it.
  shit.print(FIREFOX_ENDED)
  await clock.settle()
  expect((await terminal.find({ type: 'Text', text: ROW }))?.text).toBe(ROW)
  await clock.advance(5_000)
  await pressed
  expect(await terminal.find({ type: 'Text', text: ROW })).toBe(undefined)
  expect(session.appended()).toEqual([])
  await desktop.unmount()
  await terminal.unmount()
})

test("Deny runs shit deny with the request's id, and a failure gives the buttons back", SLOW, async ($, on) => {
  const clock = mock.clock(on)
  const shit = fakeShit(on, { 'shit deny --id r1': { exitCode: 1, stderr: 'shit: the daemon answered 500\n' } })
  await $.session.start(interactive)
  await clock.settle()
  shit.print(FIREFOX)
  await clock.settle()

  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'deny:r1' })
  expect(shit.ran).toEqual([['shit', 'deny', '--id', 'r1']])
  expect((await ui.find({ type: 'Text', text: /daemon/ }))?.text).toBe('the daemon answered 500')
  expect((await ui.find({ key: 'deny:r1' }))?.props.label).toBe('Deny')
  await ui.unmount()
})

test('the watcher is started again once it exits, and its stale rows go', SLOW, async ($, on) => {
  const clock = mock.clock(on)
  const shit = fakeShit(on)
  await $.session.start(interactive)
  await clock.settle()
  shit.print(FIREFOX)
  shit.exit()
  await clock.settle()
  expect(shit.spawned.length).toBe(1)

  await clock.advance(1_000)
  expect(shit.spawned.length).toBe(2)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: ROW })).toBe(undefined)
  await ui.unmount()
})

test('what a failed watcher says reaches the owner, once across its restarts', SLOW, async ($, on) => {
  const clock = mock.clock(on)
  const shit = fakeShit(on)
  const warning = 'the S.H.I.T. plugin in this session is from another version than `shit`, v2: restart the session'
  await $.session.start(interactive)
  await clock.settle()
  for (const spawns of [1, 2]) {
    shit.printErr(`shit: ${warning}\n`)
    shit.exit()
    await clock.settle()
    expect(shit.spawned.length).toBe(spawns)
    expect(shit.notified).toEqual([warning])
    await clock.advance(1_000)
  }
})

test('the watcher waits twice as long before each restart, and 1 s again after a run that lasted', SLOW, async ($, on) => {
  const clock = mock.clock(on)
  const shit = fakeShit(on)
  await $.session.start(interactive)
  await clock.settle()
  for (const [i, wait] of [1_000, 2_000, 4_000].entries()) {
    shit.exit()
    await clock.settle()
    await clock.advance(wait - 1)
    expect(shit.spawned.length).toBe(i + 1)
    await clock.advance(1)
    expect(shit.spawned.length).toBe(i + 2)
  }

  await clock.advance(60_000)
  shit.exit()
  await clock.settle()
  await clock.advance(1_000)
  expect(shit.spawned.length).toBe(5)
})

test('a session that draws nowhere runs no watcher', async ($, on) => {
  const clock = mock.clock(on)
  const shit = fakeShit(on)
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await clock.settle()
  expect(shit.spawned).toEqual([])
})

test('a surface that attaches later starts the watcher, once', async ($, on) => {
  const clock = mock.clock(on)
  const shit = fakeShit(on)
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:a' })
  await $.session.attach({ surface: 'mobile', clientId: 'mobile:b' })
  await clock.settle()
  expect(shit.spawned).toEqual([['shit', 'pair', '--requests', '--json']])
})
