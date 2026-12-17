import { PGS_CODEC_ID } from './pgsDecoder'

// Bitmap/text subtitle codecs that libmedia 1.3.4 does not render. PGS has its
// own independent path; the remaining graphical codecs are reported clearly.
export const UNSUPPORTED_GRAPHIC_SUBTITLE_CODECS = new Set([
  94208, // DVD/VobSub
  94209, // DVB
  94211, // XSUB
  94215, // HDMV_TEXT
  94216, // DVB teletext
])

export function isUnsupportedGraphicSubtitle(codecId: number) {
  return UNSUPPORTED_GRAPHIC_SUBTITLE_CODECS.has(codecId)
}

export function isSupportedTextSubtitle(codecId: number) {
  return codecId !== PGS_CODEC_ID && !isUnsupportedGraphicSubtitle(codecId)
}
