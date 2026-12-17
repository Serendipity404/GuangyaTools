import { PgsDecoder, rasterizePgsEvent, type PgsEvent, type PgsRgbaFrame } from './pgsDecoder'
import type { MkvSubtitleTap, SubtitlePacket } from './mkvSubtitleTap'

const MAX_EVENTS = 64

export interface PgsFrameScheduler {
  request(callback: () => void): number
  cancel(id: number): void
}

export interface PgsRendererOptions {
  host: () => HTMLElement | undefined
  time: () => number
  delay: () => number
  scheduler?: PgsFrameScheduler
  onError?: () => void
}

const defaultScheduler: PgsFrameScheduler = {
  request(callback) {
    if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(() => callback())
    return setTimeout(callback, 16) as unknown as number
  },
  cancel(id) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    else clearTimeout(id)
  },
}

export class PgsRenderer {
  private decoder?: PgsDecoder
  private events: PgsEvent[] = []
  private tap?: MkvSubtitleTap
  private track?: number
  private canvas?: HTMLCanvasElement
  private image?: ImageData
  private lastActive?: PgsEvent
  private frameId?: number
  private active = false
  private packetHandler?: (track: number, packet: SubtitlePacket) => void
  private scheduler: PgsFrameScheduler

  constructor(private options: PgsRendererOptions) {
    this.scheduler = options.scheduler ?? defaultScheduler
  }

  attach(tap: MkvSubtitleTap, trackNumber: number) {
    this.detach()
    this.tap = tap
    this.track = trackNumber
    this.decoder = new PgsDecoder()
    this.active = true
    this.ensureCanvas()
    this.packetHandler = (track, packet) => {
      if (this.active && track === this.track) this.accept(packet)
    }
    tap.onPacket = this.packetHandler
    for (const packet of tap.packets(trackNumber)) this.accept(packet)
    this.prune()
    this.renderNow()
    this.schedule()
  }

  detach() {
    this.active = false
    if (this.frameId !== undefined) {
      this.scheduler.cancel(this.frameId)
      this.frameId = undefined
    }
    if (this.tap && this.tap.onPacket === this.packetHandler) this.tap.onPacket = undefined
    this.packetHandler = undefined
    this.tap = undefined
    this.track = undefined
    this.decoder?.reset()
    this.decoder = undefined
    this.events = []
    this.lastActive = undefined
    this.image = undefined
    this.canvas?.remove()
    this.canvas = undefined
  }

  reset() {
    this.decoder?.reset()
    this.events = []
    this.lastActive = undefined
    this.hide()
    this.renderNow()
  }

  refresh() {
    this.prune()
    this.renderNow()
  }

  private accept(packet: SubtitlePacket) {
    if (!this.decoder) return
    try {
      for (const event of this.decoder.feed(packet.data, packet.time)) {
        this.events.push(event)
        this.prune()
      }
    } catch {
      this.options.onError?.()
    }
  }

  /**
   * Keep the latest composition at or before now (it remains on screen until
   * the next clear/event) and a bounded set of upcoming compositions. Slow or
   * heavily layered streams can emit more than four palette/object updates for
   * one timestamp, so dropping the oldest blindly used to remove the active
   * frame right before it was drawn.
   */
  private prune(now = this.options.time() - this.options.delay()) {
    if (!this.events.length) return
    let active = -1
    for (let i = 0; i < this.events.length; i++) {
      if (this.events[i].start <= now + 1e-3) active = i
      else break
    }
    if (active > 0) this.events.splice(0, active)
    if (this.events.length > MAX_EVENTS) this.events.splice(MAX_EVENTS)
  }

  private renderNow() {
    if (!this.active) return
    this.renderAt(this.options.time() - this.options.delay())
  }

  private renderAt(time: number) {
    let active: PgsEvent | undefined
    for (const event of this.events) {
      if (event.start <= time + 1e-3) active = event
    }
    if (!active) {
      if (this.lastActive !== undefined || !this.canvas?.hidden) {
        this.lastActive = undefined
        this.hide()
      }
      return
    }
    if (active === this.lastActive) return
    this.lastActive = active
    if (!active.objects.length) {
      this.hide()
      return
    }
    const frame = rasterizePgsEvent(active, { output: this.image?.data })
    if (!frame) {
      this.hide()
      return
    }
    try {
      this.draw(frame)
    } catch {
      this.lastActive = undefined
      this.hide()
      this.options.onError?.()
    }
  }

  private ensureCanvas() {
    const host = this.options.host()
    if (!host) return undefined
    if (!this.canvas) {
      const canvas = host.ownerDocument.createElement('canvas')
      canvas.className = 'gya-pgs'
      canvas.hidden = true
      canvas.setAttribute('aria-hidden', 'true')
      this.canvas = canvas
    }
    if (this.canvas.parentElement !== host) host.append(this.canvas)
    return this.canvas
  }

  private draw(frame: PgsRgbaFrame) {
    const canvas = this.ensureCanvas()
    if (!canvas) throw new Error('missing pgs host')
    if (canvas.width !== frame.width) canvas.width = frame.width
    if (canvas.height !== frame.height) canvas.height = frame.height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('missing 2d context')
    if (!this.image || this.image.width !== frame.width || this.image.height !== frame.height) {
      this.image = context.createImageData(frame.width, frame.height)
    }
    if (this.image.data !== frame.data) this.image.data.set(frame.data)
    context.putImageData(this.image, 0, 0)
    canvas.style.left = `${(frame.x / frame.canvasWidth) * 100}%`
    canvas.style.top = `${(frame.y / frame.canvasHeight) * 100}%`
    canvas.style.width = `${(frame.boxWidth / frame.canvasWidth) * 100}%`
    canvas.style.height = `${(frame.boxHeight / frame.canvasHeight) * 100}%`
    canvas.hidden = false
  }

  private hide() {
    if (this.canvas) this.canvas.hidden = true
  }

  private tick = () => {
    this.frameId = undefined
    if (!this.active) return
    this.renderNow()
    this.schedule()
  }

  private schedule() {
    if (this.frameId === undefined && this.active) {
      this.frameId = this.scheduler.request(this.tick)
    }
  }
}
