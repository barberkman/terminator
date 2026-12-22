import { describe, expect, it } from 'vitest'
import { joinPath, toTreePath } from '../../src/renderer/editor/paths'

describe('toTreePath', () => {
  it("spells a Windows path the way the tree's click does", () => {
    const tree = joinPath(joinPath('C:\\proj', 'src'), 'a.ts')
    expect(toTreePath('C:\\proj', 'C:\\proj\\src\\a.ts')).toBe(tree)
    expect(tree).toBe('C:\\proj/src/a.ts')
  })

  it('leaves a path the tree built alone', () => {
    expect(toTreePath('C:\\proj', 'C:\\proj/src/a.ts')).toBe('C:\\proj/src/a.ts')
    expect(toTreePath('/home/me/proj', '/home/me/proj/src/a.ts')).toBe('/home/me/proj/src/a.ts')
  })

  it('handles a WSL share and a root with a trailing separator', () => {
    const root = '\\\\wsl.localhost\\Ubuntu\\home\\me\\proj'
    expect(toTreePath(root, `${root}\\src\\a.ts`)).toBe(`${root}/src/a.ts`)
    expect(toTreePath('D:\\', 'D:\\src\\a.ts')).toBe(joinPath(joinPath('D:\\', 'src'), 'a.ts'))
  })

  it('leaves a path outside the root as it was', () => {
    expect(toTreePath('C:\\proj', 'C:\\Temp\\prompt.md')).toBe('C:\\Temp\\prompt.md')
    expect(toTreePath('C:\\proj', 'C:\\project2\\a.ts')).toBe('C:\\project2\\a.ts')
  })
})
