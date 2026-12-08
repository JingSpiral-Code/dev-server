import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { DevStatus } from '../types'

type Api = EngineInterface
type Plan = { argv: string[]; label: string; cwd: string; port: number | null }

const TOOL_START = 'mcp__dev-server__start'
const TOOL_STOP = 'mcp__dev-server__stop'
const TOOL_LOGS = 'mcp__dev-server__logs'

const BLANK: DevStatus = {
  phase: 'none',
  command: null,
  url: null,
  exitCode: null,
  lastLine: null,
  pid: null,
}
// Change the tag when DevStatus changes: a reload keeps what an older copy stored.
const status = atom({ plugin: 'dev-server', key: 'status' } as const, BLANK, {
  shape: 'status-1',
})

const MAX_LINES = 400
const PID_LINE = /^__devsrv_pid (\d+)$/
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const URL_RE =
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|[\w.-]+\.localhost)(?::\d{2,5})?(?:\/[^\s'"`<>)\]]*)?/i
const PORT_RE = /\b(?:listening|running|started|ready|serving)\b.*?\bport\s*:?\s*(\d{2,5})\b/i
const ENV = { BROWSER: 'none', FORCE_COLOR: '0', NO_COLOR: '1' }

type Pending = { plan: Plan; my: number; finish: () => void }

// The child lives and dies with this copy of the module, and so do these.
let isWindows = false
let pending: Pending | null = null // a start the session's timer has yet to spawn
let lines: string[] = []
let partial = ''
let gen = 0 // which run owns the child; a stop or a new start moves it on
let marker = ''
let urlSeen = false
let endLoop: (() => void) | null = null
let runDone: Promise<void> = Promise.resolve()

// `live` is what the logic reads: a hook's own reads of $.state do not see what
// other dispatches write while it runs. The atom is for the band, which redraws on it.
let live: DevStatus = BLANK
const set = async ($: Api, fn: (s: DevStatus) => DevStatus): Promise<DevStatus> => {
  live = fn(live)
  const next = live
  await update($, status, () => next)
  return next
}

// ---------------------------------------------------------------- the command

async function readText($: Api, path: string): Promise<string | null> {
  try {
    return String(await $.fs.read(path))
  } catch {
    return null
  }
}

// launch.json may carry comments and trailing commas.
function parseJson(text: string | null): any {
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {}
  try {
    return JSON.parse(
      text
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '')
        .replace(/,(\s*[}\]])/g, '$1'),
    )
  } catch {
    return null
  }
}

// .claude/launch.json first (the app's own preview config), else package.json's dev script.
async function detect($: Api): Promise<Plan | null> {
  const cwd = await $.session.cwd()
  const launch = parseJson(await readText($, `${cwd}/.claude/launch.json`))
  const configs: any[] = Array.isArray(launch?.configurations) ? launch.configurations : []
  const c = configs.find(x => typeof x?.runtimeExecutable === 'string' && x.runtimeExecutable)
  if (c) {
    const argv: string[] = [
      c.runtimeExecutable,
      ...(Array.isArray(c.runtimeArgs) ? c.runtimeArgs.map(String) : []),
    ]
    const dir =
      typeof c.cwd === 'string' && c.cwd
        ? /^([a-z]:)?[\\/]/i.test(c.cwd)
          ? c.cwd
          : `${cwd}/${c.cwd}`
        : cwd
    const port = Number.isInteger(c.port) ? (c.port as number) : null
    return { argv, label: argv.join(' '), cwd: dir, port }
  }
  const pkg = parseJson(await readText($, `${cwd}/package.json`))
  if (typeof pkg?.scripts?.dev !== 'string') return null
  const has = (f: string) => $.fs.exists(`${cwd}/${f}`).catch(() => false)
  const pm = (await has('pnpm-lock.yaml'))
    ? 'pnpm'
    : (await has('bun.lock')) || (await has('bun.lockb'))
      ? 'bun'
      : (await has('yarn.lock'))
        ? 'yarn'
        : 'npm'
  const argv = [pm, 'run', 'dev']
  return { argv, label: argv.join(' '), cwd, port: null }
}

// ------------------------------------------------------------- the process tree

const winQuote = (a: string) => (/[\s&|<>^"]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a)

// Windows: cmd.exe finds npm.cmd and carries a tag to find its pid by.
// Elsewhere: sh prints its pid, then becomes the command.
function wrap(plan: Plan): string[] {
  if (isWindows) {
    return ['cmd.exe', '/d', '/s', '/c', `title ${marker}&${plan.argv.map(winQuote).join(' ')}`]
  }
  return ['sh', '-c', 'echo "__devsrv_pid $$"; exec "$@"', 'sh', ...plan.argv]
}

async function findWinPid($: Api, tag: string): Promise<number | null> {
  const ps =
    `(Get-CimInstance Win32_Process -Filter 'Name=''cmd.exe''' | ` +
    `Where-Object { $_.CommandLine -like '*${tag}*' } | Select-Object -First 1).ProcessId`
  try {
    const { stdout } = await $.process.run(
      ['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', ps],
      { timeoutMs: 20_000 },
    )
    const pid = parseInt(stdout.trim(), 10)
    return Number.isFinite(pid) ? pid : null
  } catch {
    return null
  }
}

// cmd.exe may not be up at once: ask again a few times.
async function rememberWinPid($: Api, tag: string, my: number) {
  for (let i = 0; i < 3 && my === gen; i++) {
    await $.clock.sleep(1000)
    const pid = await findWinPid($, tag)
    if (pid) {
      if (my === gen) await set($, s => ({ ...s, pid }))
      return
    }
  }
}

// Ending the loop kills only the top process: a dev server's node runs below it.
async function killTree($: Api, pid: number): Promise<void> {
  const argv = isWindows
    ? ['taskkill.exe', '/PID', String(pid), '/T', '/F']
    : [
        'sh',
        '-c',
        'k() { for c in $(pgrep -P "$1"); do k "$c"; done; kill -TERM "$1" 2>/dev/null; }; k "$0"',
        String(pid),
      ]
  try {
    await $.process.run(argv, { timeoutMs: 20_000 })
  } catch {}
}

// ------------------------------------------------------------------ output

function push(line: string) {
  if (!line.trim()) return
  lines.push(line.length > 2000 ? line.slice(0, 2000) + '…' : line)
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES)
}

function findUrl(line: string): string | null {
  const m = URL_RE.exec(line)
  if (m) return m[0].replace(/[.,;:]+$/, '').replace(/\/\/(?:0\.0\.0\.0|\[::\])/, '//localhost')
  const p = PORT_RE.exec(line)
  return p ? `http://localhost:${p[1]}` : null
}

const lastLine = () => {
  const l = lines[lines.length - 1]
  return l ? (l.length > 200 ? l.slice(0, 200) + '…' : l.trim()) : null
}

const markRunning = ($: Api, my: number, url: string) => {
  if (urlSeen || my !== gen) return
  urlSeen = true
  return set($, s => (s.phase === 'starting' ? { ...s, phase: 'running', url } : s))
}

async function feed($: Api, text: string, my: number) {
  const parts = (partial + text.replace(ANSI, '')).split(/\r\n|\r|\n/)
  partial = parts.pop() ?? ''
  let url: string | null = null
  for (const line of parts) {
    const pid = PID_LINE.exec(line.trim())
    if (pid) {
      if (my === gen) await set($, s => ({ ...s, pid: Number(pid[1]) }))
      continue
    }
    push(line)
    if (!urlSeen && !url) url = findUrl(line)
  }
  if (url) await markRunning($, my, url)
}

// A launch.json port is known up front: the server is up once it answers there.
async function probe($: Api, port: number, my: number) {
  for (let i = 0; i < 120 && my === gen && !urlSeen; i++) {
    await $.clock.sleep(1000)
    if (my !== gen || urlSeen) return
    const res = await $.http.fetch(`http://localhost:${port}/`, { timeoutMs: 3000 }).catch(() => null)
    if (res) await markRunning($, my, `http://localhost:${port}`)
  }
}

// ------------------------------------------------------------------ lifecycle

async function run($: Api, plan: Plan, my: number) {
  let code: number | null = null
  let failure: string | null = null
  try {
    const proc = $.process.spawn({ argv: wrap(plan), cwd: plan.cwd, env: ENV })
    endLoop = () => void proc.return({ code: null, signal: null }).catch(() => {})
    // Each ends quietly when the module unloads under it.
    if (isWindows) void rememberWinPid($, marker, my).catch(() => {})
    if (plan.port) void probe($, plan.port, my).catch(() => {})
    for await (const { text } of proc) await feed($, text, my)
    code = (await proc.result).code
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err)
  }
  if (my !== gen) return // a stop or a new start owns the status now
  endLoop = null
  push(partial)
  partial = ''
  await set($, s => ({
    ...s,
    phase: 'exited',
    url: null,
    pid: null,
    exitCode: code,
    lastLine: failure ?? lastLine(),
  }))
}

async function start($: Api): Promise<DevStatus> {
  const now = live
  if (now.phase === 'starting' || now.phase === 'running') return now
  const plan = await detect($)
  if (!plan) return set($, () => BLANK)
  const my = ++gen
  marker = `devsrv-${my}-${Math.random().toString(36).slice(2, 10)}`
  lines = []
  partial = ''
  urlSeen = false
  const s = await set($, () => ({
    phase: 'starting',
    command: plan.label,
    url: null,
    exitCode: null,
    lastLine: null,
    pid: null,
  }))
  let finish = () => {}
  runDone = new Promise<void>(r => (finish = r))
  // The session's timer spawns it: the press or tool call that asked may end long before the server.
  pending = { plan, my, finish }
  return s
}

async function stop($: Api): Promise<DevStatus> {
  const s = live
  if (s.phase !== 'starting' && s.phase !== 'running') return s
  gen++ // what ends now is a stop, not a crash
  const end = endLoop
  endLoop = null
  const next = await set($, p => ({ ...p, phase: 'idle', url: null, pid: null }))
  const pid = s.pid ?? (isWindows && marker ? await findWinPid($, marker) : null)
  if (pid) await killTree($, pid)
  end?.()
  // Let the old loop close, so a restart finds the port free.
  await Promise.race([runDone, $.clock.sleep(5000).catch(() => {})])
  return next
}

async function restart($: Api): Promise<DevStatus> {
  await stop($)
  return start($)
}

async function waitReady($: Api, ms: number): Promise<DevStatus> {
  const until = (await $.clock.now()) + ms
  for (;;) {
    const s = live
    if (s.phase !== 'starting' || (await $.clock.now()) >= until) return s
    await $.clock.sleep(400)
  }
}

// Keep the band's command in step with the project, unless a server is up or just died.
async function refresh($: Api) {
  const s = live
  if (s.phase !== 'none' && s.phase !== 'idle') return
  const plan = await detect($)
  const phase = plan ? 'idle' : 'none'
  const command = plan?.label ?? null
  if (s.phase !== phase || s.command !== command) {
    await set($, () => ({ ...BLANK, phase, command }))
  }
}

// ------------------------------------------------------------------ words

function describe(s: DevStatus): string {
  switch (s.phase) {
    case 'none':
      return 'No dev command found: add .claude/launch.json or a "dev" script to package.json.'
    case 'idle':
      return `Dev server is stopped (${s.command}).`
    case 'starting':
      return `Dev server is starting (${s.command}); no URL yet.`
    case 'running':
      return `Dev server is running at ${s.url} (${s.command}).`
    case 'exited': {
      const code = s.exitCode === null ? '' : ` with code ${s.exitCode}`
      return `Dev server exited${code} (${s.command})${s.lastLine ? `: ${s.lastLine}` : '.'}`
    }
  }
}

async function report($: Api, n: number): Promise<string> {
  const head = describe(live)
  const tail = lines.slice(-Math.min(Math.max(1, Math.round(n) || 40), MAX_LINES))
  return tail.length ? `${head}\n\nLast ${tail.length} lines:\n${tail.join('\n')}` : head
}

// ------------------------------------------------------------------ hooks

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    isWindows = (await $.session.machine()).sysname === 'Windows_NT'
    // Children start here, under the session's own $, never a press's or a tool call's,
    // whose dispatch ends (or is interrupted) long before the server does.
    $.clock.every(300, () => {
      const p = pending
      if (!p) return
      pending = null
      void run($, p.plan, p.my)
        .catch(() => {})
        .finally(p.finish)
    })
    // A reload ended the old copy's child; what it showed is stale.
    await set($, () => BLANK)
    await refresh($)
    await $.command.register({
      name: 'dev',
      description: 'Dev server: start it or show its URL; /dev stop, /dev restart, /dev logs',
    })
    await $.tool.register({
      name: 'start',
      description:
        "Start the project's dev server in the background and wait until it prints its URL. " +
        'The command comes from .claude/launch.json, else the "dev" script in package.json. ' +
        'Use this instead of running the dev server with Bash: the person sees it and can stop it from the band above the prompt. ' +
        'Returns the status, the URL and the last output lines. Already running: returns its URL.',
      inputSchema: {
        type: 'object',
        properties: {
          restart: { type: 'boolean', description: 'Stop a running server first.' },
          waitSeconds: {
            type: 'integer',
            minimum: 0,
            maximum: 120,
            description: 'How long to wait for the URL; default 30.',
          },
        },
      },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'stop',
      description: 'Stop the dev server the dev-server mod started, with every process below it.',
      inputSchema: { type: 'object', properties: {} },
      isDeferred: false,
    })
    await $.tool.register({
      name: 'logs',
      description:
        "The dev server's status, URL and last output lines: read them after a change to check for build errors.",
      inputSchema: {
        type: 'object',
        properties: {
          lines: { type: 'integer', minimum: 1, maximum: MAX_LINES, description: 'How many; default 40.' },
        },
      },
      isReadOnly: true,
      isConcurrencySafe: true,
      isDeferred: false,
    })
    return started
  })

  on('session.end', async ($, e, next) => {
    // A /clear goes on in the same process: the server stays.
    if (e.reason !== 'clear') await stop($).catch(() => {})
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const done = await next(e)
    await refresh($).catch(() => {})
    return done
  })

  on('command.run', { command: 'dev' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    if (arg === 'stop') return { text: describe(await stop($)) }
    if (arg === 'logs') return { text: await report($, 40) }
    if (arg === 'restart') return { text: describe(await restart($)) }
    if (arg && arg !== 'start') return { text: 'Usage: /dev [start|stop|restart|logs]' }
    const s = await start($)
    return { text: s.phase === 'starting' ? `Starting ${s.command}…` : describe(s) }
  })

  // Sleeps count against the hook's budget (10 s here), so the wait stops short of it;
  // a slower server is still starting, and the logs tool tells when it is up.
  on('tool.run', { tool: TOOL_START }, async ($, e, next) => {
    const input = e as unknown as { restart?: boolean; waitSeconds?: number }
    const s = input.restart ? await restart($) : await start($)
    const asked = Math.min(Math.max(0, input.waitSeconds ?? 30), 120) * 1000
    const wait = Math.min(asked, Math.max(0, next.budget.remainingMs - 1500))
    const now = s.phase === 'starting' && wait ? await waitReady($, wait) : s
    const text = await report($, 15)
    return {
      result:
        now.phase === 'starting'
          ? `${text}\n\nStill starting: call ${TOOL_LOGS} in a few seconds for its URL.`
          : text,
    }
  })

  on('tool.run', { tool: TOOL_STOP }, async $ => ({ result: describe(await stop($)) }))

  on('tool.run', { tool: TOOL_LOGS }, async ($, e) => {
    const input = e as unknown as { lines?: number }
    return { result: await report($, input.lines ?? 40) }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const s = await read($, status)
    if (e.props.hasSurvey || s.phase === 'none') return next(e)
    const { Box, Button, Link, Text } = $.ui.resolve(e)
    const startBtn = <Button key="start" label="Start" onPress={() => start($)} />
    const stopBtn = <Button key="stop" label="Stop" dimColor onPress={() => stop($)} />

    if (s.phase === 'running' && s.url) {
      return (
        <Box flexDirection="row" gap={1}>
          <Text color="success">● dev</Text>
          <Link href={s.url} />
          <Button key="restart" label="Restart" dimColor onPress={() => restart($)} />
          {stopBtn}
        </Box>
      )
    }
    if (s.phase === 'starting' || s.phase === 'running') {
      return (
        <Box flexDirection="row" gap={1}>
          <Text color="warning">◌ dev</Text>
          <Text dimColor>starting {s.command}…</Text>
          {stopBtn}
        </Box>
      )
    }
    if (s.phase === 'exited') {
      const code = s.exitCode === null ? '' : ` (${s.exitCode})`
      return (
        <Box flexDirection="row" gap={1}>
          <Text color="error">✕ dev</Text>
          <Text dimColor wrap="truncate-end">
            exited{code}
            {s.lastLine ? `: ${s.lastLine}` : ''}
          </Text>
          {startBtn}
        </Box>
      )
    }
    return (
      <Box flexDirection="row" gap={1}>
        <Text dimColor>○ dev</Text>
        <Text dimColor>{s.command}</Text>
        {startBtn}
      </Box>
    )
  })
}
