import { afterEach, describe, expect, it, vi } from 'vitest'
import { MkvSubtitleTap, type SubtitlePacket } from './mkvSubtitleTap'
import { encodePgsSegment } from './pgsDecoder'
import { PgsRenderer, type PgsFrameScheduler } from './pgsRenderer'

const PRESENTATION = 0x16
const PALETTE = 0x14
const OBJECT = 0x15
const END = 0x80

function bytes(...parts: Array<number[] | Uint8Array>) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}
const u16 = (value: number) => [(value >> 8) & 0xff, value & 0xff]
const u24 = (value: number) => [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff]

function pcs(objects: Array<{ id: number; x: number; y: number }>) {
  const payload: number[] = [
    ...u16(10),
    ...u16(10),
    0x10,
    0,
    0,
    0x80,
    0,
    0,
    objects.length,
  ]
  for (const object of objects) payload.push(...u16(object.id), 0, 0, ...u16(object.x), ...u16(object.y))
  return encodePgsSegment(PRESENTATION, new Uint8Array(payload))
}

function pgsPacket(withText: boolean) {
  if (!withText) {
    return bytes(
      encodePgsSegment(PRESENTATION, new Uint8Array([
        ...u16(10), ...u16(10), 0x10, 0, 0, 0x80, 0, 0, 0,
      ])),
      encodePgsSegment(END, new Uint8Array()),
    )
  }
  const palette = encodePgsSegment(PALETTE, new Uint8Array([0, 0, 1, 235, 128, 128, 255]))
  const object = encodePgsSegment(
    OBJECT,
    new Uint8Array([...u16(1), 0, 0x80 | 0x40, ...u24(12), ...u16(4), ...u16(2), 1, 1, 1, 1, 1, 1, 1, 1]),
  )
  return bytes(pcs([{ id: 1, x: 2, y: 3 }]), palette, object, encodePgsSegment(END, new Uint8Array()))
}

class FakeTap extends MkvSubtitleTap {
  buffered: SubtitlePacket[] = []
  close = vi.fn()
  packets() {
    return this.buffered
  }
}

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('PgsRenderer', () => {
  it('renders only when PGS is attached, positions the bitmap, applies delay and clears/hides on END', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const putImageData = vi.fn()
    const context = {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData,
    }
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => context),
    })
    let clock = 0
    let delay = 0
    const jobs = new Map<number, () => void>()
    let nextId = 1
    const scheduler: PgsFrameScheduler = {
      request(callback) {
        const id = nextId++
        jobs.set(id, callback)
        return id
      },
      cancel(id) {
        jobs.delete(id)
      },
    }
    const tick = () => {
      const callbacks = [...jobs.values()]
      jobs.clear()
      for (const callback of callbacks) callback()
    }
    const tap = new FakeTap()
    tap.buffered = [{ time: 1, data: pgsPacket(true) }]
    const renderer = new PgsRenderer({ host: () => host, time: () => clock, delay: () => delay, scheduler })
    expect(host.querySelector('canvas')).toBeNull()

    renderer.attach(tap, 2)
    const canvas = host.querySelector('canvas')!
    expect(canvas.className).toBe('gya-pgs')
    expect(canvas.hidden).toBe(true)
    expect(tap.onPacket).toBeTypeOf('function')

    clock = 1.1
    tick()
    expect(canvas.hidden).toBe(false)
    expect(canvas.width).toBe(4)
    expect(canvas.height).toBe(2)
    expect(canvas.style.left).toBe('20%')
    expect(canvas.style.top).toBe('30%')
    expect(canvas.style.width).toBe('40%')
    expect(canvas.style.height).toBe('20%')
    expect(putImageData).toHaveBeenCalled()

    delay = 1
    tick()
    expect(canvas.hidden).toBe(true)
    delay = 0
    tick()
    expect(canvas.hidden).toBe(false)

    // A packet arriving while selected is consumed immediately.
    tap.onPacket?.(2, { time: 2, data: pgsPacket(false) })
    clock = 2.1
    tick()
    expect(canvas.hidden).toBe(true)

    // Other tracks are ignored.
    const calls = putImageData.mock.calls.length
    tap.onPacket?.(3, { time: 3, data: pgsPacket(true) })
    clock = 3.1
    tick()
    expect(putImageData).toHaveBeenCalledTimes(calls)
    expect(canvas.hidden).toBe(true)

    renderer.detach()
    expect(host.querySelector('canvas')).toBeNull()
    expect(tap.onPacket).toBeUndefined()
    expect(jobs.size).toBe(0)
  })

  it('reuses a single ImageData across consecutive compositions with the same size', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const putImageData = vi.fn()
    const createImageData = vi.fn((width: number, height: number) => ({
      width,
      height,
      data: new Uint8ClampedArray(width * height * 4),
    }))
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => ({ createImageData, putImageData })),
    })
    let clock = 1.1
    const jobs = new Map<number, () => void>()
    let nextId = 1
    const scheduler: PgsFrameScheduler = {
      request(callback) {
        const id = nextId++
        jobs.set(id, callback)
        return id
      },
      cancel(id) {
        jobs.delete(id)
      },
    }
    const tick = () => {
      const callbacks = [...jobs.values()]
      jobs.clear()
      for (const callback of callbacks) callback()
    }
    const tap = new FakeTap()
    tap.buffered = [
      { time: 1, data: pgsPacket(true) },
      { time: 2, data: pgsPacket(true) },
    ]
    const renderer = new PgsRenderer({ host: () => host, time: () => clock, delay: () => 0, scheduler })
    renderer.attach(tap, 2)
    tick()
    clock = 2.1
    tick()
    expect(putImageData).toHaveBeenCalledTimes(2)
    expect(createImageData).toHaveBeenCalledTimes(1)
    expect(putImageData.mock.calls[1][0]).toBe(putImageData.mock.calls[0][0])
    renderer.detach()
  })

  it('keeps the active composition when more than four events are preloaded', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const putImageData = vi.fn()
    const context = {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData,
    }
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => context),
    })
    const scheduler: PgsFrameScheduler = { request: () => 1, cancel: vi.fn() }
    const tap = new FakeTap()
    tap.buffered = Array.from({ length: 12 }, (_, i) => ({ time: i, data: pgsPacket(true) }))
    let clock = 5.5
    const renderer = new PgsRenderer({ host: () => host, time: () => clock, delay: () => 0, scheduler })
    renderer.attach(tap, 2)
    const canvas = host.querySelector('canvas')!
    expect(canvas.hidden).toBe(false)
    expect(putImageData).toHaveBeenCalled()
    // Advance through several later preloaded events: every one must still draw.
    for (const time of [6.5, 7.5, 8.5, 9.5]) {
      clock = time
      renderer.refresh()
      expect(canvas.hidden).toBe(false)
    }
    renderer.detach()
  })

  it('resets on seek without removing the canvas and redraws replayed packets after reattach', () => {
    const host = document.createElement('div')
    document.body.append(host)
    const context = {
      createImageData: (width: number, height: number) => ({ data: new Uint8ClampedArray(width * height * 4) }),
      putImageData: vi.fn(),
    }
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      value: vi.fn(() => context),
    })
    const scheduler: PgsFrameScheduler = { request: () => 1, cancel: vi.fn() }
    const tap = new FakeTap()
    tap.buffered = [{ time: 1, data: pgsPacket(true) }]
    const renderer = new PgsRenderer({ host: () => host, time: () => 2, delay: () => 0, scheduler })
    renderer.attach(tap, 2)
    const canvas = host.querySelector('canvas')!
    expect(canvas.hidden).toBe(false)

    renderer.reset()
    expect(canvas.hidden).toBe(true)
    expect(host.querySelector('canvas')).toBe(canvas)

    renderer.detach()
    renderer.attach(tap, 2)
    expect(host.querySelector('canvas')).not.toBeNull()
    expect(host.querySelector('canvas')!.hidden).toBe(false)
  })
})
