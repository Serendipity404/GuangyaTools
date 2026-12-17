export const MAX_SUBTITLE = 2 * 1024 * 1024
export interface Cue {
  start: number
  end: number
  text: string
}
function seconds(raw: string) {
  return raw
    .trim()
    .replace(',', '.')
    .split(':')
    .reduce((t, s) => t * 60 + Number(s), 0)
}
export function parseSubtitles(text: string): Cue[] {
  if (text.length > MAX_SUBTITLE) throw Error('size')
  const cues: Cue[] = []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    let start: number, end: number, value: string
    if (/^Dialogue:/i.test(lines[i])) {
      const parts = lines[i].split(',')
      if (parts.length < 10) continue
      start = seconds(parts[1])
      end = seconds(parts[2])
      value = parts
        .slice(9)
        .join(',')
        .replace(/\{[^{}\n]{0,512}\}/g, '')
        .replace(/\\[nN]/g, '\n')
    } else {
      const match = /^(\d[\d:.,]+)\s+-->\s+([\d:.,]+)/.exec(lines[i].trim())
      if (!match) continue
      start = seconds(match[1])
      end = seconds(match[2])
      value = ''
      while (lines[i + 1]?.trim()) value += `${lines[++i]}\n`
    }
    if (end > start && Number.isFinite(end))
      cues.push({
        start,
        end,
        text: value
          .replace(/<[^<>\n]{1,256}>/g, '')
          .trim()
          .slice(0, 1500),
      })
  }
  if (!cues.length) throw Error('format')
  return cues.sort((a, b) => a.start - b.start)
}
export function caption(cues: Cue[], time: number) {
  let lo = 0,
    hi = cues.length
  while (lo < hi) {
    const m = Math.floor((lo + hi) / 2)
    if (cues[m].start > time) hi = m
    else lo = m + 1
  }
  return cues
    .slice(Math.max(0, lo - 4), lo)
    .filter((c) => time < c.end)
    .map((c) => c.text)
    .join('\n')
}
export async function fetchSubtitle(url: string, signal: AbortSignal) {
  const result = await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal })
  if (!result.ok || !result.body || Number(result.headers.get('content-length')) > MAX_SUBTITLE) {
    await result.body?.cancel()
    throw Error('size')
  }
  const reader = result.body.getReader()
  const data = new Uint8Array(MAX_SUBTITLE)
  let pos = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return new TextDecoder().decode(data.subarray(0, pos))
      if (value.length + pos > MAX_SUBTITLE) throw Error('size')
      data.set(value, pos)
      pos += value.length
    }
  } finally {
    await reader.cancel()
  }
}
