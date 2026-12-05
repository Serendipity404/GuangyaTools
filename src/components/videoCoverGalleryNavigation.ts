export function cycleFrameIndex(current: number, delta: number, total: number): number {
  if (!Number.isSafeInteger(total) || total <= 0)
    return -1
  const start = Number.isSafeInteger(current) && current >= 0 ? current : 0
  return ((start + delta) % total + total) % total
}
