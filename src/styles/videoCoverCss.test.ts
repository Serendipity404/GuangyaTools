import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const css = readFileSync('src/styles/videoCover.css', 'utf8')

describe('video cover full-width styles', () => {
  it('uses the 160px host and 144px gallery heights', () => {
    expect(css).toMatch(/:host\(\[data-layout="full"\]\)[\s\S]*?height:\s*160px/)
    expect(css).toMatch(/:host\(\[data-layout="full"\]\) \.gyvc[\s\S]*?height:\s*144px/)
  })

  it('centers a single sharp image that fills the entire cell', () => {
    const image = css.match(/\.gyvc__frame-image\s*\{([^}]*)\}/)?.[1]
    expect(image).toMatch(/object-fit:\s*cover/)
    expect(image).toMatch(/object-position:\s*center/)
    expect(image).toMatch(/width:\s*100%/)
    expect(image).toMatch(/height:\s*100%/)
    expect(css).not.toMatch(/\.gyvc__frame-background|filter:\s*blur\(/)
  })
})
