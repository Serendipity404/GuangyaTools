// Linux, Node 24+, Chrome. Run against a local directory created by samples.sh.
import { spawn, execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { readFileSync, mkdtempSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
const [
  ,
  ,
  dir,
  modes = 'split,media,default',
  files = 'head.mp4,tail.mp4,long.mp4,large.mp4,sample.mov,sample.mkv,vp9.webm,av1.webm,hevc.mp4,sample.avi,sample.flv,sample.wmv,sample.m3u8,mixed',
  rounds = '3',
] = process.argv
let code = readFileSync('dist/guangya-tools.user.js', 'utf8')
// Force the actual Worker down the non-JSPI branch even in modern Chrome.
if (process.env.GYA_NO_JSPI === '1') {
  const marker = 'function createReaderBridge(read) {'
  if (!code.includes(marker)) throw Error('Missing decoder bridge in build')
  code = code.replace(marker, marker + 'WebAssembly.Suspending = WebAssembly.promising = undefined;')
}
const cut = code.lastIndexOf('var bridge = installAuthCapture();')
if (cut < 0) throw Error('Build unminified userscript first')
const script =
  'const GM_getValue=(_,v)=>v, GM_addStyle=()=>{},unsafeWindow=window;' +
  code.slice(0, cut) +
  'window.api={extractWithMediaElement,extractIndexedFrames,extractHlsSegmentFrames,extractVideoFrames,calculateCoverTimes,VideoCoverLoader,createApp,VideoCoverGallery_default};})();'
let bytes = 0,
  requests = 0
const server = createServer((req, res) => {
  const name = req.url.slice(1).split('?')[0]
  if (!name) return res.end('<!doctype html><body><script src="/app.js"></script>')
  if (name === 'app.js') {
    res.setHeader('Content-Type', 'text/javascript')
    return res.end(script)
  }
  if (!/^[\w-]+\.\w+$/.test(name) || !existsSync(join(dir, name))) {
    res.writeHead(404)
    return res.end()
  }
  const buf = readFileSync(join(dir, name)),
    m = req.headers.range?.match(/bytes=(\d+)-(\d*)/)
  const start = Number(m?.[1] || 0),
    end = Math.min(Number(m?.[2] || buf.length - 1), buf.length - 1)
  if (start > end) {
    res.writeHead(416)
    return res.end()
  }
  const part = buf.subarray(start, end + 1)
  requests++
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Accept-Ranges', 'bytes')
  res.setHeader('Content-Length', part.length)
  if (m) {
    res.statusCode = 206
    res.setHeader('Content-Range', `bytes ${start}-${end}/${buf.length}`)
  }
  if (req.method === 'HEAD') return res.end()
  // Bound the local server to 8 MiB/s per connection, count payload until cancellation.
  let pos = 0
  function pump() {
    if (res.destroyed) return
    const chunk = part.subarray(pos, pos + 32768)
    bytes += chunk.length
    pos += chunk.length
    if (pos >= part.length) return res.end(chunk)
    res.write(chunk)
    setTimeout(pump, 4)
  }
  pump()
}).listen(0, '127.0.0.1')
await once(server, 'listening')
const profile = mkdtempSync(join(tmpdir(), 'gy-video-'))
const chrome = spawn(
  'google-chrome',
  [
    '--headless',
    '--no-first-run',
    '--disable-background-networking',
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    'about:blank',
  ],
  { stdio: 'ignore', detached: true },
)
const portFile = join(profile, 'DevToolsActivePort')
async function run(name, mode) {
  if (name === 'mixed')
    return Promise.all(
      ['head.mp4', 'tail.mp4', 'sample.mov', 'sample.mkv', 'vp9.webm', 'av1.webm'].map((file) =>
        run(file, mode),
      ),
    ).then((rows) => ({
      first: Math.min(...rows.map((r) => r.first)),
      ms: Math.max(...rows.map((r) => r.ms)),
      count: rows.reduce((a, r) => a + r.count, 0),
    }))
  const duration = name === 'large.mp4' ? 60 : 12
  const start = performance.now(),
    times = api.calculateCoverTimes(duration),
    out = { count: 0 },
    pending = [],
    hashes = new Set(),
    abort = new AbortController()
  const ext = name.split('.').pop(),
    kind = ext === 'm3u8' ? 'hls' : 'mp4'
  const source = {
    kind,
    url: location.origin + '/' + name + '?run=' + crypto.randomUUID(),
    duration,
    resource: {
      info: {
        container: ext,
        videoCodec: { vp9: 'vp9', av1: 'av1', hevc: 'hevc' }[name.split('.')[0]] || 'h264',
      },
    },
  }
  const opt = {
    source,
    durationHint: duration,
    requestedTimes: times,
    signal: AbortSignal.any([AbortSignal.timeout(4000), abort.signal]),
    trace: (k, d) => {
      if (k === 'legacy-frame') out.method = d.mode
    },
    onFrame: async (f) => {
      if (mode.startsWith('abort')) abort.abort()
      out.first ??= Math.round(performance.now() - start)
      out.count++
      pending.push(
        f.blob
          .arrayBuffer()
          .then((buf) => crypto.subtle.digest('SHA-256', buf))
          .then((buf) => hashes.add(new Uint8Array(buf).join())),
      )
    },
  }
  try {
    if (['default', 'abortDefault', 'retry', 'cache', 'scroll'].includes(mode)) {
      const fileId = crypto.randomUUID(),
        file = { fileId, fileName: name, gcid: fileId, modifiedAt: 'm', duration }
      source.contentIdentity = `${fileId}:m:${duration}`
      source.resource.gcid = fileId
      source.extraction = { mpg: 'mpegps', mpeg: 'mpegps', wmv: 'asf', rmvb: 'rm', avi: 'avi', flv: 'flv' }[ext]
      const loader = new api.VideoCoverLoader({
        getPlaybackCandidates: async () => [source],
        getPlaybackSourceForCandidate: async () => source,
      })
      if (mode === 'scroll') {
        const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
        const pane = document.body.appendChild(document.createElement('div'))
        pane.style.cssText = 'height:200px;overflow:auto;width:640px'
        const host = pane.appendChild(document.createElement('div'))
        host.style.height = '2400px'
        document.head.appendChild(document.createElement('style')).textContent = '.gyvc {height:120px;overflow:hidden}'
        const mount = () => api.createApp(api.VideoCoverGallery_default, { file, loader, scrollTarget: pane }).mount(host)
        let starts = 0, cancelled = 0
        const load = loader.load.bind(loader)
        loader.load = async (...args) => {
          starts++
          try { return await load(...args) }
          catch (e) { if (e.name === 'AbortError') cancelled++; throw e }
        }
        mount()
        await wait(220)
        for (const top of [1600, 0, 1900]) { pane.scrollTop = top; await wait(20) }
        await wait(220)
        pane.scrollTop = 0
        await wait(185)
        host.__vue_app__.unmount()
        mount()
        await wait(1500)
        const count = host.querySelectorAll('.gyvc__frame').length
        host.__vue_app__.unmount()
        pane.remove()
        await wait(100)
        return { starts, cancelled, count, videos: document.querySelectorAll('video').length }
      }
      let frames = []
      try {
        frames = await loader.load(file, opt.signal, (frame) => {
          frames.push(frame)
          if (mode === 'retry') abort.abort()
          return opt.onFrame(frame)
        })
      } catch (e) {
        if (mode !== 'retry' || frames.length !== 1) throw e
      }
      if (mode === 'retry' || mode === 'cache') {
        await new Promise((r) => setTimeout(r, 150))
        const old = source.url
        source.url = old + '&second'
        let warm = 0
        const second = performance.now()
        const again = await loader.load(
          file,
          AbortSignal.timeout(4000),
          () => warm++,
          undefined,
          mode === 'retry' ? { frames: frames.slice(0, 1) } : undefined,
        )
        out.warm = {
          frames: again.length,
          ms: Math.round(performance.now() - second),
          published: warm,
          requests: performance.getEntriesByType('resource').filter((r) => r.startTime >= second).length,
        }
      }
    } else if (mode === 'split') {
      for (const slots of [times.slice(0, 1), times.slice(1)])
        await api.extractWithMediaElement({ ...opt, requestedTimes: slots })
    } else if (mode === 'media' || mode === 'abortMedia') await api.extractWithMediaElement(opt)
    else if (kind === 'hls') await api.extractHlsSegmentFrames(opt)
    else if (!['avi', 'flv', 'wmv', 'rmvb', 'mpg', 'mpeg'].includes(ext)) throw Error('Requires experimental decoder')
    else {
      source.extraction = { mpg: 'mpegps', mpeg: 'mpegps', wmv: 'asf', rmvb: 'rm' }[ext] || ext
      await api.extractIndexedFrames(opt)
    }
  } catch (e) {
    out.error = e.reason || e.name
  }
  await Promise.all(pending)
  return {
    ...out,
    unique: hashes.size,
    ms: Math.round(performance.now() - start),
    videos: document.querySelectorAll('video').length,
  }
}
try {
  for (let n = 0; !existsSync(portFile) && n < 100; n++) await sleep(100)
  const port = readFileSync(portFile, 'utf8').split('\n')[0]
  const page = (await (await fetch(`http://localhost:${port}/json`)).json()).find((p) => p.type === 'page')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await once(ws, 'open')
  let id = 0
  const send = async (method, params = {}) => {
    ws.send(JSON.stringify({ id: ++id, method, params }))
    for (;;) {
      const [e] = await once(ws, 'message')
      const d = JSON.parse(e.data)
      if (d.id === id) return d.result
    }
  }
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception.description)
    return r.result.value
  }
  let received = 0
  ws.addEventListener('message', ({ data }) => {
    const event = JSON.parse(data)
    if (event.method === 'Network.dataReceived') received += event.params.encodedDataLength
  })
  await send('Network.enable')
  const tick = 1000 / Number(execFileSync('getconf', ['CLK_TCK']))
  for (const name of files.split(','))
    for (const mode of modes.split(',')) {
      await send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/?${name}-${mode}` })
      await sleep(200)
      if (
        !(await evaluate(
          `window.jobs=0;window.peakJobs=0;window.Worker=class extends Worker {constructor(...args){super(...args);peakJobs=Math.max(++jobs,peakJobs)}terminate(){jobs--;super.terminate()}};!!window.api`,
        ))
      )
        throw Error('script unavailable')
      const pids = execFileSync('ps', ['-o', 'pid=', '--sid', String(chrome.pid)])
        .toString()
        .trim()
        .split(/\s+/)
      const usage = () => {
        let cpu = 0,
          rss = 0
        for (const pid of pids)
          try {
            const cols = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')
            cpu += (+cols[11] + +cols[12]) * tick
            rss += Number(cols[21]) / 256
          } catch {}
        return { cpu, rss }
      }
      for (let i = 0; i < Number(rounds); i++) {
        const base = usage()
        let peak = base.rss
        bytes = requests = received = 0
        const timer = setInterval(() => (peak = Math.max(peak, usage().rss)), 10)
        const result = await evaluate(`(${run})('${name}','${mode}')`)
        clearInterval(timer)
        const end = usage()
        Object.assign(result, await evaluate('({jobs,peakJobs})'))
        console.log(
          JSON.stringify({
            name,
            mode,
            i,
            ...result,
            requests,
            bytes,
            received,
            cpu: end.cpu - base.cpu,
            mem: Math.round(Math.max(peak, end.rss) - base.rss),
          }),
        )
        if (result.error) break
      }
    }
  ws.close()
} finally {
  server.close()
  if (chrome.exitCode === null && !chrome.signalCode) {
    const done = once(chrome, 'exit')
    chrome.kill()
    await done
  }
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
}
