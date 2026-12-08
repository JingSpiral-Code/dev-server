import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const BAND = {
  plugin: 'dev-server',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 80,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

// What /dev typed in the prompt box carries.
const typed = (args: string) =>
  ({
    command: 'dev',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 80 },
  }) as const

const PKG = JSON.stringify({ scripts: { dev: 'vite' } })

// The engine beneath the mod: a project folder, a machine, and a dev server
// that prints its URL and runs until something kills it.
function engine(on: On, files: Record<string, string>, sysname = 'Linux') {
  const killed: string[][] = []
  const spawned: string[][] = []
  let die = () => {}
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.cwd', () => ({ value: '/proj' }))
  on('session.machine', () => ({
    value: { sysname, release: '', machine: 'x86_64', packageManagers: ['npm'], runtimes: ['node'] },
  }))
  const at = (path: string) => Object.keys(files).find(f => path.replace(/\\/g, '/').endsWith(f))
  on('fs.read', (_, e) => {
    const name = at(e.path)
    return name ? { value: files[name]! } : { deny: 'ENOENT' }
  })
  on('fs.exists', (_, e) => ({ value: at(e.path) !== undefined }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.register', (_, e) => ({ value: { tool: `mcp__dev-server__${e.name}` } }))
  on('process.spawn', async function* (_, e) {
    spawned.push([...e.argv])
    yield { stream: 'stdout' as const, text: '__devsrv_pid 4242\n' }
    yield { stream: 'stdout' as const, text: '\x1b[32m  VITE v6 ready\x1b[0m\n  ➜  Local:   http://localhost:5173/\n' }
    await new Promise<void>(r => (die = r))
    return { value: { code: null, signal: 'SIGTERM' } }
  })
  on('process.run', (_, e) => {
    killed.push([...e.argv])
    die()
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return { killed, spawned }
}

test('no dev command: the band stays hidden', async ($, on) => {
  engine(on, {})
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await ui.find({ key: 'start' })).toBeUndefined()
  await ui.unmount()
})

test('start, see the URL, stop the whole tree', async ($, on) => {
  const clock = mock.clock(on)
  const { killed, spawned } = engine(on, { 'package.json': PKG })
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /npm run dev/ }))?.text).toBe('npm run dev')
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.press({ key: 'start' })
  await clock.advance(300)
  expect(spawned[0]).toEqual(['sh', '-c', 'echo "__devsrv_pid $$"; exec "$@"', 'sh', 'npm', 'run', 'dev'])
  expect(await ui.find({ type: 'Link' })).toBeDefined()
  expect((await ui.find({ type: 'Link' }))?.text).toContain('http://localhost:5173')

  await ui.press({ key: 'stop' })
  await clock.advance(10)
  expect(killed[0]?.[killed[0].length - 1]).toBe('4242')
  expect(await ui.find({ key: 'start' })).toBeDefined()
  await ui.unmount()
})

test('launch.json wins, and Windows goes through cmd.exe', async ($, on) => {
  const clock = mock.clock(on)
  const launch = `{
    // the app's preview config
    "version": "0.0.1",
    "configurations": [{ "name": "web", "runtimeExecutable": "pnpm", "runtimeArgs": ["dev"], "port": 5173, }]
  }`
  const { spawned } = engine(on, { '.claude/launch.json': launch, 'package.json': PKG }, 'Windows_NT')
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.command.run(typed('start'))
  await clock.advance(300)
  const argv = spawned[0] ?? []
  expect(argv.slice(0, 4)).toEqual(['cmd.exe', '/d', '/s', '/c'])
  expect(argv[4]).toMatch(/^title devsrv-\S+&pnpm dev$/)
})

test('the logs tool reports the status and the output', async ($, on) => {
  const clock = mock.clock(on)
  engine(on, { 'package.json': PKG })
  await $.session.start({ cwd: '/proj', surface: 'desktop', isInteractive: true })
  await $.command.run(typed(''))
  await clock.advance(300)
  const out = await $.command.run(typed('logs'))
  expect(out.text).toContain('running at http://localhost:5173')
  expect(out.text).toContain('VITE v6 ready')
  expect(out.text).not.toContain('__devsrv_pid')
})
