import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync('src/styles/videoCover.css', 'utf8')

describe('video cover full-width styles', () => {
  it('uses the 160px host and 144px gallery heights', () => {
    expect(css).toMatch(/:host\(\[data-layout="full"\]\)[\s\S]*?height:\s*160px/)
    expect(css).toMatch(/:host\(\[data-layout="full"\]\) \.gyvc[\s\S]*?height:\s*144px/)
  })

  it('fills each cell with a blurred background while containing the clear foreground', () => {
    expect(css).toMatch(/\.gyvc__frame-background[\s\S]*?object-fit:\s*cover/)
    expect(css).toMatch(/\.gyvc__frame-background[\s\S]*?filter:\s*blur\(/)
    expect(css).toMatch(/\.gyvc__frame-foreground[\s\S]*?object-fit:\s*contain/)
  })
})
