import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const local = process.env.GYA_LOCAL_DECODER === '1'
const code = readFileSync(`dist/greasyfork${local ? '-local' : ''}/guangya-tools.user.js`, 'utf8')
const limit = 2_097_152
assert.ok(code.length <= limit, `Greasy Fork script too long: ${code.length} > ${limit}`)
const header = code.split('// ==/UserScript==')[0]
const decoder = readFileSync('src/assets/video-decoder.wasm.gz')
const hash = createHash('sha256').update(decoder).digest('hex')
const url = header.match(/^\/\/ @resource\s+gyDecoder\s+(\S+)/m)?.[1]
assert.ok(url)
if (local) assert.equal(url, `http://127.0.0.1:5291/video-decoder.wasm.gz#sha256=${hash}`)
else assert.match(header, /^\/\/ @resource\s+gyDecoder\s+https:\/\/raw\.githubusercontent\.com\/Serendipity404\/GuangyaTools\/[a-f0-9]{40}\/src\/assets\/video-decoder\.wasm\.gz#sha256=[a-f0-9]{64}$/m)
assert.ok(header.includes(`#sha256=${hash}`), 'Decoder integrity metadata mismatch')
assert.doesNotMatch(code, /__gyaNativeImport|System\.register\(/)
assert.match(code, /import\(moduleUrl\)/, 'Master needs native ESM import for the verified blob')
assert.ok(header.includes('LGPL-3.0-or-later'))
assert.match(header, /^\/\/ @grant\s+GM_getResourceURL$/m)
assert.ok(!code.includes(decoder.toString('base64')), 'Decoder unexpectedly inlined')
const response = await fetch(url, { signal: AbortSignal.timeout(30000) })
assert.ok(response.ok && decoder.equals(Buffer.from(await response.arrayBuffer())), 'Decoder resource bytes mismatch')
if (local) console.log('Local decoder check only. Do not publish this build.')
console.log(`Greasy Fork size check passed (${code.length}/${limit} UTF-16 units)`)
