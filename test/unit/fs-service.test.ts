import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, lstatSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

// fs-service reaches Electron only through modules that import it for other things.
vi.mock('electron', () => ({ app: {} }))

import { readFile, writeFile } from '../../src/main/fs-service'

const posix = process.platform !== 'win32'
const root = (): string => mkdtempSync(join(tmpdir(), 'terminator-fs-'))

describe('readFile', () => {
  it('refuses a file that is not UTF-8', async () => {
    const dir = root()
    // "ş" in Windows-1254 is the single byte 0xFE, which no UTF-8 sequence contains.
    writeFileSync(join(dir, 'legacy.txt'), Buffer.from([0x69, 0xfe, 0x0a]))
    expect(await readFile(dir, 'legacy.txt')).toEqual({ ok: false, reason: 'encoding' })
  })

  it('reads UTF-8, and keeps a byte-order mark through a save', async () => {
    const dir = root()
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('ışık\n', 'utf8')])
    writeFileSync(join(dir, 'bom.txt'), bytes)
    const res = await readFile(dir, 'bom.txt')
    expect(res).toEqual({ ok: true, content: '\uFEFFışık\n' })
    if (res.ok) await writeFile(dir, 'bom.txt', res.content)
    expect(readFileSync(join(dir, 'bom.txt')).equals(bytes)).toBe(true)
  })
})

describe('writeFile', () => {
  it('leaves no temp file behind when the write is refused', async () => {
    const dir = root()
    mkdirSync(join(dir, 'folder'))
    // A file can't be renamed over a folder, on any platform.
    await expect(writeFile(dir, 'folder', 'x')).rejects.toThrow()
    expect(readdirSync(dir)).toEqual(['folder'])
  })

  it.runIf(posix)('keeps a file executable', async () => {
    const dir = root()
    writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\n')
    chmodSync(join(dir, 'run.sh'), 0o755)
    await writeFile(dir, 'run.sh', '#!/bin/sh\necho hi\n')
    expect(statSync(join(dir, 'run.sh')).mode & 0o777).toBe(0o755)
  })

  it.runIf(posix)('writes through a symlink rather than replacing it', async () => {
    const dir = root()
    writeFileSync(join(dir, 'real.txt'), 'old')
    symlinkSync(join(dir, 'real.txt'), join(dir, 'link.txt'))
    await writeFile(dir, 'link.txt', 'new')
    expect(lstatSync(join(dir, 'link.txt')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(dir, 'real.txt'), 'utf8')).toBe('new')
  })
})
