import { describe, expect, it } from 'vitest'
import { VideoCoverScheduler, videoCoverScheduler } from './videoCoverScheduler'

function deferred(): { promise: Promise<void>, resolve: () => void } {
  let resolve!: () => void
  return { promise: new Promise<void>(next => { resolve = next }), resolve }
}

describe('VideoCoverScheduler', () => {
  it('uses six concurrent jobs for the shared thumbnail queue', () => {
    expect(videoCoverScheduler.maxConcurrent).toBe(6)
  })

  it('enforces the concurrent-job hard limit', async () => {
    const scheduler = new VideoCoverScheduler(3)
    let active = 0
    let maximum = 0
    const releases: Array<() => void> = []
    const jobs = Array.from({ length: 6 }, (_, index) => scheduler.run(undefined, async () => {
      active += 1
      maximum = Math.max(maximum, active)
      await new Promise<void>(resolve => releases.push(resolve))
      active -= 1
      return index
    }))

    await Promise.resolve()
    expect(maximum).toBe(3)
    while (releases.length) {
      releases.shift()?.()
      await Promise.resolve()
      await Promise.resolve()
    }
    await expect(Promise.all(jobs)).resolves.toEqual([0, 1, 2, 3, 4, 5])
    expect(maximum).toBe(3)
  })

  it('starts visible first-frame work before queued preload and fill work', async () => {
    const scheduler = new VideoCoverScheduler(1)
    const blocker = deferred()
    const order: string[] = []
    const running = scheduler.run(undefined, () => blocker.promise)
    await Promise.resolve()

    const preload = scheduler.run(undefined, async () => { order.push('preload') }, 0)
    const fill = scheduler.run(undefined, async () => { order.push('fill') }, 2)
    const first = scheduler.run(undefined, async () => { order.push('first') }, 3)
    blocker.resolve()
    await running
    await Promise.all([preload, fill, first])

    expect(order).toEqual(['first', 'fill', 'preload'])
  })

  it('reads dynamic visibility priority when a queued task is dispatched', async () => {
    const scheduler = new VideoCoverScheduler(1)
    const blocker = deferred()
    const order: string[] = []
    let promoted = 0
    const running = scheduler.run(undefined, () => blocker.promise)
    await Promise.resolve()

    const first = scheduler.run(undefined, async () => { order.push('first') }, 1)
    const second = scheduler.run(undefined, async () => { order.push('promoted') }, () => promoted)
    promoted = 2
    blocker.resolve()
    await running
    await Promise.all([first, second])

    expect(order).toEqual(['promoted', 'first'])
  })

  it('runs fill work after the finite first-frame wave without starvation', async () => {
    const scheduler = new VideoCoverScheduler(2)
    const order: string[] = []
    const jobs = [
      ...Array.from({ length: 5 }, (_, index) => scheduler.run(undefined, async () => { order.push(`first-${index}`) }, 3)),
      scheduler.run(undefined, async () => { order.push('fill') }, 2),
    ]
    await Promise.all(jobs)

    expect(order.slice(0, 5)).toEqual(['first-0', 'first-1', 'first-2', 'first-3', 'first-4'])
    expect(order[5]).toBe('fill')
  })

  it('cancels queued work', async () => {
    const scheduler = new VideoCoverScheduler(1)
    const blocker = deferred()
    const first = scheduler.run(undefined, () => blocker.promise)
    const controller = new AbortController()
    const second = scheduler.run(controller.signal, async () => undefined)
    await Promise.resolve()
    controller.abort()
    await expect(second).rejects.toMatchObject({ name: 'AbortError' })
    blocker.resolve()
    await first
  })

  it('allows a cancelled active owner to remount independently', async () => {
    const scheduler = new VideoCoverScheduler(1)
    const controller = new AbortController()
    const first = scheduler.run(controller.signal, () => new Promise<string>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')), { once: true })
    }))
    await Promise.resolve()
    controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })

    await expect(scheduler.run(undefined, async () => 'remounted')).resolves.toBe('remounted')
  })
})
