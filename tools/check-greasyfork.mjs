import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const code = readFileSync('dist/greasyfork/guangya-tools.user.js', 'utf8')
const limit = 2_097_152
assert.ok(code.length <= limit, `Greasy Fork script too long: ${code.length} > ${limit}`)
const header = code.split('// ==/UserScript==')[0]
const decoder = readFileSync('src/assets/video-decoder.wasm.gz')
const hash = createHash('sha256').update(decoder).digest('hex')
assert.match(header, /^\/\/ @resource\s+gyDecoder\s+https:\/\/raw\.githubusercontent\.com\/Serendipity404\/GuangyaTools\/[a-f0-9]{40}\/src\/assets\/video-decoder\.wasm\.gz#sha256=[a-f0-9]{64}$/m)
assert.ok(header.includes(`#sha256=${hash}`), 'Decoder integrity metadata mismatch')
assert.match(header, /^\/\/ @grant\s+GM_getResourceURL$/m)
assert.ok(!code.includes(decoder.toString('base64')), 'Decoder unexpectedly inlined')
console.log(`Greasy Fork size check passed (${code.length}/${limit} UTF-16 units)`)
