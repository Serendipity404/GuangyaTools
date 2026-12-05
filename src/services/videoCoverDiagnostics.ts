// Opt-in, tab-scoped diagnostics. Never include file names or signed URLs.
export const VIDEO_COVER_DIAGNOSTICS_KEY = 'guangya-tools.cover-diagnostics'

export interface CoverDiagnosticDetails {
  frames?: number
  width?: number
  height?: number
  bytes?: number
  retainedBytes?: number
  reason?: string
  mode?: string
  cacheHit?: boolean
  elapsedMs?: number
}
export type CoverDiagnostic = (stage: string, details?: CoverDiagnosticDetails) => void

let sequence = 0
export function createCoverDiagnostics(): { trace: CoverDiagnostic, bypassCache: boolean } {
  let enabled = false
  let bypassCache = false
  try {
    const settings = JSON.parse(sessionStorage.getItem(VIDEO_COVER_DIAGNOSTICS_KEY) ?? 'null')
    enabled = settings?.enabled === true
    bypassCache = enabled && settings?.bypassCache === true
  }
  catch { /* Storage and diagnostics must never block extraction. */ }
  if (!enabled) return { trace: () => undefined, bypassCache: false }
  const task = ++sequence
  const startedAt = performance.now()
  return {
    bypassCache,
    trace(stage, details = {}) {
      console.debug('[光鸭视频缩略图:诊断]', {
        task, stage, ms: Math.round(performance.now() - startedAt), ...details,
      })
    },
  }
}
