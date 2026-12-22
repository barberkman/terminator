import { describe, expect, it } from 'vitest'
import { closesFence, fenceLine, inlineRe, openFence } from '../../src/renderer/markdown-syntax'

const KINDS = ['code', 'strong', 'strike', 'link', 'em', 'url'] as const

/** Each inline token in `text`, as [kind, matched text]. */
function tokens(text: string): [string, string][] {
  return [...text.matchAll(inlineRe())].map((m) => [KINDS.find((k) => m.groups?.[k] !== undefined) ?? '?', m[0]])
}

describe('inline tokens', () => {
  it('finds emphasis that hugs its text', () => {
    expect(tokens('*one* and _two_')).toEqual([
      ['em', '*one*'],
      ['em', '_two_'],
    ])
    expect(tokens('**one** and __two__')).toEqual([
      ['strong', '**one**'],
      ['strong', '__two__'],
    ])
  })

  it('leaves underscores inside words alone', () => {
    expect(tokens('foo_bar_baz and snake_case_name')).toEqual([])
    expect(tokens('değer_adı_bir')).toEqual([])
  })

  it('leaves arithmetic alone', () => {
    expect(tokens('2 * 3 * 4')).toEqual([])
    expect(tokens('2 ** 3 ** 4')).toEqual([])
  })

  it('does not start emphasis in one word and end it inside a URL', () => {
    expect(tokens('see my_var at https://ex.com/a_b')).toEqual([['url', 'https://ex.com/a_b']])
  })

  it('keeps a bracketed URL whole, and drops a title', () => {
    const wiki = [...'[Mercury](https://en.wikipedia.org/wiki/Mercury_(planet))'.matchAll(inlineRe())]
    expect(wiki[0].groups?.href).toBe('https://en.wikipedia.org/wiki/Mercury_(planet)')
    const titled = [...'[t](https://e.com/x "a title")'.matchAll(inlineRe())]
    expect(titled[0].groups?.href).toBe('https://e.com/x')
  })

  it('marks an image apart from a link', () => {
    const [img] = [...'![alt](https://e.com/p.png)'.matchAll(inlineRe())]
    expect(img.groups).toMatchObject({ bang: '!', label: 'alt', href: 'https://e.com/p.png' })
    const [link] = [...'[text](https://e.com)'.matchAll(inlineRe())]
    expect(link.groups?.bang).toBe('')
  })

  it('reads code before anything inside it', () => {
    expect(tokens('`a_b_c` and `*x*`')).toEqual([
      ['code', '`a_b_c`'],
      ['code', '`*x*`'],
    ])
  })
})

describe('fences', () => {
  it('opens at the margin with a language', () => {
    expect(openFence('```cpp')).toEqual({ indent: 0, ticks: 3, tag: 'cpp' })
    expect(openFence('```py title="x"')).toEqual({ indent: 0, ticks: 3, tag: 'py' })
    expect(openFence('```')).toEqual({ indent: 0, ticks: 3, tag: '' })
  })

  it('opens indented under a list item, and gives its lines back unindented', () => {
    const f = openFence('   ```bash')!
    expect(f).toEqual({ indent: 3, ticks: 3, tag: 'bash' })
    expect(fenceLine('   npm install', f)).toBe('npm install')
    expect(fenceLine('     indented more', f)).toBe('  indented more')
    expect(fenceLine('short', f)).toBe('short')
    expect(closesFence('   ```', f)).toBe(true)
  })

  it('is closed only by a fence at least as long', () => {
    const f = openFence('````md')!
    expect(closesFence('```', f)).toBe(false)
    expect(closesFence('```js', f)).toBe(false)
    expect(closesFence('````', f)).toBe(true)
  })

  it('is not a line that merely contains backticks', () => {
    expect(openFence('```inline``` text')).toBeNull()
    expect(openFence('some `code`')).toBeNull()
  })
})
