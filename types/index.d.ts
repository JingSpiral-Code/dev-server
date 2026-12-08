/**
 * none: the project has no dev command (the band stays hidden).
 * idle: a command was found and nothing runs.
 * starting: the child runs, no URL seen yet.
 * running: the child runs and its URL is known.
 * exited: the child ended on its own (crash or finished).
 */
export type DevPhase = 'none' | 'idle' | 'starting' | 'running' | 'exited'

export type DevStatus = {
  phase: DevPhase
  /** The command as shown, e.g. `npm run dev`. */
  command: string | null
  url: string | null
  exitCode: number | null
  /** The last line the server wrote before it exited. */
  lastLine: string | null
  /** The pid of the process at the top of the server's tree, once known. */
  pid: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'dev-server': { status: Shaped<DevStatus> }
  }
}
