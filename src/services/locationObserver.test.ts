import { afterEach, describe, expect, it, vi } from 'vitest'
import { observeLocationChanges } from './pageAdapter'

const originalUrl = window.location.href
const originalPushState = history.pushState
const originalReplaceState = history.replaceState
const bridgeSymbol = Symbol.for('guangya-tools.location-history-bridge.v1')
const cleanups: Array<() => void> = []

async function flushObservation(): Promise<void> {
  await Promise.resolve()
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  await Promise.resolve()
}

function observe(callback: (href: string, previousHref: string) => void): () => void {
  const stop = observeLocationChanges(callback, window)
  cleanups.push(stop)
  return stop
}

function setUrlWithoutNotification(url: string): void {
  Reflect.apply(originalReplaceState, history, [null, '', url])
}

afterEach(() => {
  while (cleanups.length) cleanups.pop()?.()
  history.pushState = originalPushState
  history.replaceState = originalReplaceState
  delete (window as unknown as Record<symbol, unknown>)[bridgeSymbol]
  setUrlWithoutNotification(originalUrl)
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('production location observer', () => {
  it('notifies once for pushState and replaceState and deduplicates identical hrefs', async () => {
    const callback = vi.fn()
    observe(callback)

    history.pushState({ source: 'push' }, '', '/#/observer/push')
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback.mock.calls[0]?.[0]).toContain('#/observer/push')
    expect(callback.mock.calls[0]?.[1]).toBe(originalUrl)

    history.pushState({ source: 'same-push' }, '', '/#/observer/push')
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(1)

    history.replaceState({ source: 'replace' }, '', '/#/observer/replace')
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(2)
    expect(callback.mock.calls[1]?.[0]).toContain('#/observer/replace')
    expect(callback.mock.calls[1]?.[1]).toContain('#/observer/push')

    history.replaceState({ source: 'same-replace' }, '', '/#/observer/replace')
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(2)
  })

  it('observes hashchange and popstate when history wrappers are bypassed', async () => {
    const callback = vi.fn()
    observe(callback)

    setUrlWithoutNotification('/#/observer/hash')
    window.dispatchEvent(new HashChangeEvent('hashchange'))
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback.mock.calls[0]?.[0]).toContain('#/observer/hash')

    setUrlWithoutNotification('/#/observer/pop')
    window.dispatchEvent(new PopStateEvent('popstate', { state: { source: 'pop' } }))
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(2)
    expect(callback.mock.calls[1]?.[0]).toContain('#/observer/pop')
  })

  it('shares one history wrapper and lets subscribers unsubscribe independently', async () => {
    const first = vi.fn()
    const second = vi.fn()
    const stopFirst = observe(first)
    const ownedPushState = history.pushState
    const ownedReplaceState = history.replaceState
    const stopSecond = observe(second)

    expect(history.pushState).toBe(ownedPushState)
    expect(history.replaceState).toBe(ownedReplaceState)
    expect(history.pushState).not.toBe(originalPushState)

    history.pushState(null, '', '/#/observer/shared-one')
    await flushObservation()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)

    stopFirst()
    expect(history.pushState).toBe(ownedPushState)
    history.pushState(null, '', '/#/observer/shared-two')
    await flushObservation()
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(2)

    stopSecond()
    expect(history.pushState).toBe(originalPushState)
    expect(history.replaceState).toBe(originalReplaceState)
  })

  it('preserves third-party wrappers installed later instead of overwriting them on cleanup', async () => {
    const callback = vi.fn()
    const stop = observe(callback)
    const ownedPushState = history.pushState
    const ownedReplaceState = history.replaceState
    const thirdPartyPush: History['pushState'] = function (this: History, ...args): void {
      Reflect.apply(ownedPushState, this, args)
    }
    const thirdPartyReplace: History['replaceState'] = function (this: History, ...args): void {
      Reflect.apply(ownedReplaceState, this, args)
    }
    history.pushState = thirdPartyPush
    history.replaceState = thirdPartyReplace

    stop()
    expect(history.pushState).toBe(thirdPartyPush)
    expect(history.replaceState).toBe(thirdPartyReplace)

    history.pushState(null, '', '/#/observer/third-party')
    await flushObservation()
    expect(callback).not.toHaveBeenCalled()
  })

  it('uses DOM mutation as an href fallback but ignores same-href thumbnail churn', async () => {
    const callback = vi.fn()
    observe(callback)

    setUrlWithoutNotification('/#/observer/dom-fallback')
    const thumbnailHost = document.createElement('div')
    thumbnailHost.dataset.guangyaVideoCovers = 'mounted'
    document.body.append(thumbnailHost)
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(1)
    expect(callback.mock.calls[0]?.[0]).toContain('#/observer/dom-fallback')

    thumbnailHost.append(document.createElement('span'))
    document.body.append(document.createElement('div'))
    await flushObservation()
    expect(callback).toHaveBeenCalledTimes(1)
  })
})
