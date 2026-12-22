import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

// shell.ts reaches Electron only through shell-env.ts, for things these tests don't call.
vi.mock('electron', () => ({ app: {} }))

import { quoteFor, shellRunArgs } from '../../src/main/shell'

const real = process.platform
const on = (platform: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value: platform })
}
afterEach(() => on(real))

const SETTINGS = 'C:\\Users\\a b\\x.settings.json'

describe('on Windows', () => {
  it('PowerShell: single quotes, doubled inside', () => {
    on('win32')
    expect(quoteFor('pwsh.exe', "C:\\it's\\x")).toBe("'C:\\it''s\\x'")
    expect(shellRunArgs('C:\\Program Files\\PowerShell\\7\\pwsh.exe', 'claude')).toEqual(['-NoLogo', '-Command', 'claude'])
  })

  it('cmd.exe: double quotes, and its command line whole', () => {
    on('win32')
    expect(quoteFor('cmd.exe', SETTINGS)).toBe(`"${SETTINGS}"`)
    expect(quoteFor('cmd.exe', 'C:\\Users\\me\\x.json')).toBe('C:\\Users\\me\\x.json')
    expect(shellRunArgs('C:\\Windows\\System32\\cmd.exe', 'claude --x "a b"')).toBe('/d /s /c "claude --x "a b""')
  })

  it('Git Bash: a POSIX shell, wherever it runs', () => {
    on('win32')
    const bash = 'C:\\Program Files\\Git\\bin\\bash.exe'
    expect(quoteFor(bash, SETTINGS)).toBe(`'${SETTINGS}'`)
    expect(shellRunArgs(bash, 'claude', true)).toEqual(['-ic', 'claude'])
    expect(shellRunArgs(bash, 'notify')).toEqual(['-lc', 'notify'])
  })

  it.runIf(real === 'win32')('cmd.exe hands a path with a space to the program in one piece', () => {
    const dir = mkdtempSync(join(tmpdir(), 'terminator shell '))
    const script = join(dir, 'argv.js')
    writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))')
    const settings = join(dir, 'a b.settings.json')
    const command = [process.execPath, script, '--settings', settings].map((a) => quoteFor('cmd.exe', a)).join(' ')
    const run = shellRunArgs('cmd.exe', command)
    expect(typeof run).toBe('string')
    const r = spawnSync('cmd.exe', [run as string], { encoding: 'utf8', windowsVerbatimArguments: true })
    expect(JSON.parse(r.stdout)).toEqual(['--settings', settings])
  })
})

describe('elsewhere', () => {
  it('a POSIX shell: shquote, and -ic / -lc', () => {
    on('linux')
    expect(quoteFor('/bin/bash', "/home/me/it's here")).toBe("'/home/me/it'\\''s here'")
    expect(quoteFor('/bin/bash', '/home/me/x.json')).toBe('/home/me/x.json')
    expect(shellRunArgs('/bin/bash', 'claude', true)).toEqual(['-ic', 'claude'])
    expect(shellRunArgs('/bin/bash', 'notify')).toEqual(['-lc', 'notify'])
  })
})
