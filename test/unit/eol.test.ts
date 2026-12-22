import { describe, expect, it } from 'vitest'
import { detectEol, toLf, withEol } from '../../src/renderer/editor/eol'

describe('line endings', () => {
  it('detects the ending most lines use', () => {
    expect(detectEol('a\r\nb\r\n')).toBe('\r\n')
    expect(detectEol('a\nb\n')).toBe('\n')
    expect(detectEol('no newline')).toBe('\n')
    expect(detectEol('a\r\nb\r\nc\n')).toBe('\r\n')
    expect(detectEol('a\nb\nc\r\n')).toBe('\n')
  })

  it('gives the editor \\n only', () => {
    expect(toLf('a\r\nb\rc\n')).toBe('a\nb\nc\n')
  })

  it('writes a CRLF file back as CRLF', () => {
    const disk = 'one\r\ntwo\r\nthree\r\n'
    const edited = toLf(disk).replace('two', 'TWO')
    expect(withEol(edited, detectEol(disk))).toBe('one\r\nTWO\r\nthree\r\n')
  })

  it('leaves an LF file alone', () => {
    expect(withEol('a\nb\n', '\n')).toBe('a\nb\n')
  })
})
