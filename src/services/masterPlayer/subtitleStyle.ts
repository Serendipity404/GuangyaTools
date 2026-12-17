import { GM_getValue, GM_setValue } from '$'

export const defaults = {
  x: 50,
  y: 82,
  size: 30,
  color: '#ffffff',
  bold: false,
  edge: '#000000',
  stroke: 2,
  background: '#000000',
  shade: 0,
  opacity: 100,
}
export type SubtitleStyle = typeof defaults
export const clamp = (n: number, min = 0, max = 100) => Math.max(min, Math.min(max, n))
export function normalizeStyle(value: Partial<SubtitleStyle> = {}): SubtitleStyle {
  const style = { ...defaults }
  for (const key of ['x', 'y', 'size', 'stroke', 'shade', 'opacity'] as const) {
    const v = value[key]
    if (typeof v !== 'number' || !Number.isFinite(v)) continue
    style[key] = key === 'size' ? clamp(v, 12, 80) : clamp(v, 0, key === 'stroke' ? 8 : 100)
  }
  for (const key of ['color', 'edge', 'background'] as const) {
    const v = value[key]
    if (typeof v === 'string' && /^#[a-f0-9]{6}$/i.test(v)) style[key] = v
  }
  style.bold = value.bold === true
  return style
}
export function subtitlePreferences(account?: string) {
  const key = `gya.master.subtitle.${account}`
  type Record = { style: SubtitleStyle; delays: [string, number][] }
  let memory: Record = { style: { ...defaults }, delays: [] }
  function read() {
    if (account)
      try {
        const data = GM_getValue<Record>(key, memory)
        memory = {
          style: normalizeStyle(data.style),
          delays: data.delays.filter((row) => Array.isArray(row) && Number.isFinite(row[1])).slice(0, 150),
        }
      } catch {
        /* Use session preferences if storage is unavailable. */
      }
    return memory
  }
  return {
    style: () => read().style,
    delay: (id: string) => clamp(read().delays.find((row) => row[0] === id)?.[1] ?? 0, -60, 60),
    save(style: SubtitleStyle, id: string, seconds: number) {
      const delays = read().delays.filter((row) => row[0] !== id)
      if (id && seconds && Number.isFinite(seconds)) delays.unshift([id, clamp(seconds, -60, 60)])
      memory = { style: normalizeStyle(style), delays: delays.slice(0, 150) }
      if (account)
        try {
          GM_setValue(key, memory)
        } catch {
          /* Storage is optional. */
        }
    },
  }
}
