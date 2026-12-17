import type { VideoResource } from '../../types/guangya'

const tiers = new Map([
  [3840, '4K'], [2560, '2K'], [1920, '1080P'], [1280, '720P'],
  [854, '480P'], [852, '480P'], [848, '480P'], [640, '360P'], [426, '240P'],
])

export function qualityLabel({ width, height, isOrigin, mediaName }: VideoResource, index: number) {
  const size = width && height ? `${width}×${height}` : ''
  const tier = width && height && width / height >= 1.75 && width / height <= 2.5
    ? tiers.get(width) : undefined
  const label = isOrigin ? (tier ? `原画 · ${tier}` : '原画')
    : tier || size || (height ? `${height}P` : mediaName || `资源 ${index + 1}`)
  return { label, dimensions: label === size ? '' : size }
}
