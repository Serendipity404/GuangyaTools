const TS_PACKET_SIZE = 188
const TS_SYNC_BYTE = 0x47
const HEVC_STREAM_TYPE = 0x24
const ANNEX_B_START_CODE = new Uint8Array([0, 0, 0, 1])

export class HevcTsDemuxError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HevcTsDemuxError'
  }
}

export interface HevcTsSample {
  pts: number
  duration: number | undefined
  keyframe: boolean
  data: Uint8Array
}

export interface HevcTsDemuxResult {
  codec: string
  width: number
  height: number
  samples: HevcTsSample[]
}

interface TsPacket {
  pid: number
  payloadUnitStart: boolean
  continuityCounter: number
  discontinuity: boolean
  payload?: Uint8Array
}

interface PesPacket {
  pts: number
  dts: number
  payload: Uint8Array
}

interface HevcNalu {
  type: number
  data: Uint8Array
  pts: number
  dts: number
}

interface HevcAccessUnit {
  pts: number
  dts: number
  keyframe: boolean
  nalus: HevcNalu[]
}

export interface HevcAccessUnitSummary {
  pts: number
  dts: number
  keyframe: boolean
  naluTypes: number[]
}

export class BitReader {
  private bitOffset = 0

  constructor(private readonly data: Uint8Array) {}

  get remainingBits(): number {
    return this.data.byteLength * 8 - this.bitOffset
  }

  readBit(): number {
    if (this.bitOffset >= this.data.byteLength * 8)
      throw new HevcTsDemuxError('HEVC 位流数据不完整')
    const value = (this.data[this.bitOffset >> 3]! >> (7 - (this.bitOffset & 7))) & 1
    this.bitOffset += 1
    return value
  }

  readBits(length: number): number {
    if (length < 0 || length > 32)
      throw new HevcTsDemuxError('HEVC 位流读取宽度无效')
    let value = 0
    for (let index = 0; index < length; index += 1)
      value = value * 2 + this.readBit()
    return value >>> 0
  }

  skipBits(length: number): void {
    if (length < 0 || length > this.remainingBits)
      throw new HevcTsDemuxError('HEVC 位流数据不完整')
    this.bitOffset += length
  }

  readUnsignedExpGolomb(): number {
    let leadingZeroBits = 0
    while (this.readBit() === 0) {
      leadingZeroBits += 1
      if (leadingZeroBits > 31)
        throw new HevcTsDemuxError('HEVC Exp-Golomb 数据无效')
    }
    if (!leadingZeroBits)
      return 0
    return (2 ** leadingZeroBits - 1) + this.readBits(leadingZeroBits)
  }
}

function findPacketOffset(data: Uint8Array): number {
  const searchLength = Math.min(TS_PACKET_SIZE, data.byteLength)
  for (let offset = 0; offset < searchLength; offset += 1) {
    if (data[offset] !== TS_SYNC_BYTE)
      continue
    if (offset + TS_PACKET_SIZE >= data.byteLength || data[offset + TS_PACKET_SIZE] === TS_SYNC_BYTE)
      return offset
  }
  throw new HevcTsDemuxError('MPEG-TS 同步字节无效')
}

function parseTsPackets(data: Uint8Array): TsPacket[] {
  const packets: TsPacket[] = []
  const packetOffset = findPacketOffset(data)
  for (let offset = packetOffset; offset + TS_PACKET_SIZE <= data.byteLength; offset += TS_PACKET_SIZE) {
    if (data[offset] !== TS_SYNC_BYTE)
      throw new HevcTsDemuxError('MPEG-TS 分片包长无效')
    if (data[offset + 1]! & 0x80)
      continue
    const payloadUnitStart = Boolean(data[offset + 1]! & 0x40)
    const pid = ((data[offset + 1]! & 0x1F) << 8) | data[offset + 2]!
    const adaptationFieldControl = (data[offset + 3]! >> 4) & 0x03
    const continuityCounter = data[offset + 3]! & 0x0F
    if (adaptationFieldControl === 0)
      continue
    let payloadOffset = offset + 4
    let discontinuity = false
    if (adaptationFieldControl === 2 || adaptationFieldControl === 3) {
      const adaptationLength = data[payloadOffset]!
      if (adaptationLength > TS_PACKET_SIZE - 5)
        throw new HevcTsDemuxError('MPEG-TS adaptation field 长度无效')
      if (adaptationLength > 0)
        discontinuity = Boolean(data[payloadOffset + 1]! & 0x80)
      payloadOffset += adaptationLength + 1
    }
    const packet: TsPacket = { pid, payloadUnitStart, continuityCounter, discontinuity }
    if ((adaptationFieldControl === 1 || adaptationFieldControl === 3)
      && payloadOffset < offset + TS_PACKET_SIZE) {
      packet.payload = data.subarray(payloadOffset, offset + TS_PACKET_SIZE)
    }
    packets.push(packet)
  }
  if (!packets.length)
    throw new HevcTsDemuxError('MPEG-TS 分片没有有效数据包')
  return packets
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const length = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const output = new Uint8Array(length)
  let offset = 0
  for (const part of parts) {
    output.set(part, offset)
    offset += part.byteLength
  }
  return output
}

function collectPsiSections(packets: TsPacket[], acceptedPids: ReadonlySet<number>): Uint8Array[] {
  const pending = new Map<number, Uint8Array>()
  const sections: Uint8Array[] = []
  const drain = (pid: number) => {
    let buffer = pending.get(pid)
    while (buffer && buffer.byteLength >= 3) {
      if (buffer[0] === 0xFF) {
        pending.delete(pid)
        return
      }
      const sectionLength = ((buffer[1]! & 0x0F) << 8) | buffer[2]!
      const totalLength = 3 + sectionLength
      if (sectionLength < 4 || totalLength > 4096)
        throw new HevcTsDemuxError('MPEG-TS PSI section 长度无效')
      if (buffer.byteLength < totalLength)
        break
      sections.push(buffer.slice(0, totalLength))
      buffer = buffer.slice(totalLength)
      pending.set(pid, buffer)
    }
  }

  for (const packet of packets) {
    if (!acceptedPids.has(packet.pid) || !packet.payload?.byteLength)
      continue
    if (packet.payloadUnitStart) {
      const pointer = packet.payload[0]!
      if (pointer + 1 > packet.payload.byteLength)
        throw new HevcTsDemuxError('MPEG-TS PSI pointer 无效')
      const existing = pending.get(packet.pid)
      if (existing && pointer > 0) {
        pending.set(packet.pid, concatBytes([existing, packet.payload.subarray(1, 1 + pointer)]))
        drain(packet.pid)
      }
      pending.set(packet.pid, packet.payload.slice(1 + pointer))
    }
    else if (pending.has(packet.pid)) {
      pending.set(packet.pid, concatBytes([pending.get(packet.pid)!, packet.payload]))
    }
    drain(packet.pid)
  }
  return sections
}

function descriptorRegistersHevc(data: Uint8Array): boolean {
  let offset = 0
  while (offset + 2 <= data.byteLength) {
    const tag = data[offset]!
    const length = data[offset + 1]!
    const end = offset + 2 + length
    if (end > data.byteLength)
      break
    if (tag === 0x05 && length >= 4) {
      const registration = String.fromCharCode(...data.subarray(offset + 2, offset + 6))
      if (registration === 'HEVC')
        return true
    }
    offset = end
  }
  return false
}

function findPmtPids(packets: TsPacket[]): Set<number> {
  const pids = new Set<number>()
  const patSections = collectPsiSections(packets, new Set([0])).filter(section => section[0] === 0x00)
  for (const section of patSections) {
    const sectionEnd = section.byteLength - 4
    for (let offset = 8; offset + 4 <= sectionEnd; offset += 4) {
      const programNumber = (section[offset]! << 8) | section[offset + 1]!
      if (!programNumber)
        continue
      pids.add(((section[offset + 2]! & 0x1F) << 8) | section[offset + 3]!)
    }
  }
  if (!pids.size)
    throw new HevcTsDemuxError('MPEG-TS PAT 没有 PMT program')
  return pids
}

function findHevcPid(packets: TsPacket[]): number {
  const pmtPids = findPmtPids(packets)
  const pmtSections = collectPsiSections(packets, pmtPids).filter(section => section[0] === 0x02)
  for (const section of pmtSections) {
    if (section.byteLength < 16)
      continue
    const sectionEnd = section.byteLength - 4
    const programInfoLength = ((section[10]! & 0x0F) << 8) | section[11]!
    let offset = 12 + programInfoLength
    while (offset + 5 <= sectionEnd) {
      const streamType = section[offset]!
      const pid = ((section[offset + 1]! & 0x1F) << 8) | section[offset + 2]!
      const infoLength = ((section[offset + 3]! & 0x0F) << 8) | section[offset + 4]!
      const infoEnd = offset + 5 + infoLength
      if (infoEnd > sectionEnd)
        throw new HevcTsDemuxError('MPEG-TS PMT stream info 长度无效')
      const descriptors = section.subarray(offset + 5, infoEnd)
      if (streamType === HEVC_STREAM_TYPE || (streamType === 0x06 && descriptorRegistersHevc(descriptors)))
        return pid
      offset = infoEnd
    }
  }
  throw new HevcTsDemuxError('MPEG-TS PMT 没有 HEVC 视频轨')
}

const PTS_TIMESCALE = 90_000
const PTS_WRAP = 2 ** 33
const PTS_HALF_WRAP = PTS_WRAP / 2

interface RawPesPacket {
  pts: number
  dts: number
  payload: Uint8Array
}

function parseTimestamp90k(data: Uint8Array, offset: number): number | undefined {
  if (offset + 5 > data.byteLength)
    return
  if (!(data[offset]! & 1) || !(data[offset + 2]! & 1) || !(data[offset + 4]! & 1))
    return
  return (data[offset]! & 0x0E) * 536_870_912
    + data[offset + 1]! * 4_194_304
    + (data[offset + 2]! & 0xFE) * 16_384
    + data[offset + 3]! * 128
    + ((data[offset + 4]! & 0xFE) >> 1)
}

function parsePesPacket(data: Uint8Array): RawPesPacket | undefined {
  if (data.byteLength < 9 || data[0] !== 0 || data[1] !== 0 || data[2] !== 1)
    return
  const packetLength = (data[4]! << 8) | data[5]!
  if (packetLength && data.byteLength < 6 + packetLength)
    return
  const packetEnd = packetLength ? 6 + packetLength : data.byteLength
  const flags = data[7]!
  const headerLength = data[8]!
  const payloadOffset = 9 + headerLength
  if (payloadOffset > packetEnd)
    return
  const ptsDtsFlags = (flags >> 6) & 0x03
  const pts = ptsDtsFlags >= 2 ? parseTimestamp90k(data, 9) : undefined
  const dts = ptsDtsFlags === 3 ? parseTimestamp90k(data, 14) : pts
  if (pts === undefined || dts === undefined)
    return
  return { pts, dts, payload: data.slice(payloadOffset, packetEnd) }
}

function unwrapTimestamp(value: number, reference: number | undefined): number {
  if (reference === undefined)
    return value
  let unwrapped = value
  while (unwrapped - reference > PTS_HALF_WRAP)
    unwrapped -= PTS_WRAP
  while (reference - unwrapped > PTS_HALF_WRAP)
    unwrapped += PTS_WRAP
  return unwrapped
}

function collectHevcPesPackets(packets: TsPacket[], videoPid: number): PesPacket[] {
  const rawPackets: RawPesPacket[] = []
  let current: Uint8Array[] = []
  let previousCounter: number | undefined
  const finish = () => {
    if (!current.length)
      return
    const parsed = parsePesPacket(concatBytes(current))
    if (parsed?.payload.byteLength)
      rawPackets.push(parsed)
    current = []
  }

  for (const packet of packets) {
    if (packet.pid !== videoPid || !packet.payload?.byteLength)
      continue
    if (packet.discontinuity) {
      current = []
      previousCounter = undefined
    }
    if (previousCounter !== undefined && packet.continuityCounter !== ((previousCounter + 1) & 0x0F))
      throw new HevcTsDemuxError('MPEG-TS 视频轨 continuity counter 不连续')
    previousCounter = packet.continuityCounter
    if (packet.payloadUnitStart)
      finish()
    current.push(packet.payload)
  }
  finish()

  let previousDts: number | undefined
  return rawPackets.map((packet) => {
    const dts = unwrapTimestamp(packet.dts, previousDts)
    const pts = unwrapTimestamp(packet.pts, dts)
    previousDts = dts
    return { pts: pts / PTS_TIMESCALE, dts: dts / PTS_TIMESCALE, payload: packet.payload }
  })
}

function removeEmulationPreventionBytes(data: Uint8Array): Uint8Array {
  const output: number[] = []
  let zeroCount = 0
  for (const byte of data) {
    if (zeroCount >= 2 && byte === 0x03) {
      zeroCount = 0
      continue
    }
    output.push(byte)
    zeroCount = byte === 0 ? zeroCount + 1 : 0
  }
  return Uint8Array.from(output)
}

function splitAnnexBNalus(pesPackets: PesPacket[]): HevcNalu[] {
  const payloadParts = pesPackets.map(packet => packet.payload)
  const payload = concatBytes(payloadParts)
  const ranges: Array<{ start: number, end: number, pes: PesPacket }> = []
  let rangeOffset = 0
  for (const pes of pesPackets) {
    ranges.push({ start: rangeOffset, end: rangeOffset + pes.payload.byteLength, pes })
    rangeOffset += pes.payload.byteLength
  }
  const starts: Array<{ offset: number, dataOffset: number }> = []
  for (let index = 0; index + 3 <= payload.byteLength;) {
    if (index + 4 <= payload.byteLength && payload[index] === 0 && payload[index + 1] === 0
      && payload[index + 2] === 0 && payload[index + 3] === 1) {
      starts.push({ offset: index, dataOffset: index + 4 })
      index += 4
      continue
    }
    if (payload[index] === 0 && payload[index + 1] === 0 && payload[index + 2] === 1) {
      starts.push({ offset: index, dataOffset: index + 3 })
      index += 3
      continue
    }
    index += 1
  }

  const nalus: HevcNalu[] = []
  let rangeIndex = 0
  for (const [index, start] of starts.entries()) {
    let end = starts[index + 1]?.offset ?? payload.byteLength
    while (end > start.dataOffset && payload[end - 1] === 0)
      end -= 1
    if (end - start.dataOffset < 2)
      continue
    while (ranges[rangeIndex] && start.dataOffset >= ranges[rangeIndex]!.end)
      rangeIndex += 1
    const pes = ranges[rangeIndex]?.pes ?? ranges[ranges.length - 1]?.pes
    if (!pes)
      continue
    const data = payload.slice(start.dataOffset, end)
    nalus.push({ type: (data[0]! >> 1) & 0x3F, data, pts: pes.pts, dts: pes.dts })
  }
  return nalus
}

function firstSliceSegmentInPicture(nalu: Uint8Array): boolean {
  if (nalu.byteLength < 3)
    throw new HevcTsDemuxError('HEVC slice NAL 数据不完整')
  return Boolean(removeEmulationPreventionBytes(nalu.subarray(2))[0]! & 0x80)
}

function groupAccessUnits(nalus: HevcNalu[]): HevcAccessUnit[] {
  const accessUnits: HevcAccessUnit[] = []
  let pendingPrefix: HevcNalu[] = []
  let current: HevcAccessUnit | undefined
  const flush = () => {
    if (current?.nalus.some(nalu => nalu.type <= 31))
      accessUnits.push(current)
    current = undefined
  }

  for (const nalu of nalus) {
    const isVcl = nalu.type <= 31
    if (nalu.type === 35) {
      flush()
      pendingPrefix.push(nalu)
      continue
    }
    if (isVcl) {
      if (firstSliceSegmentInPicture(nalu.data) && current)
        flush()
      if (!current) {
        current = {
          pts: nalu.pts,
          dts: nalu.dts,
          keyframe: false,
          nalus: pendingPrefix,
        }
        pendingPrefix = []
      }
      current.nalus.push(nalu)
      if (nalu.type >= 16 && nalu.type <= 21)
        current.keyframe = true
      continue
    }
    if (nalu.type === 36 || nalu.type === 37) {
      if (current)
        current.nalus.push(nalu)
      flush()
      continue
    }
    if (nalu.type === 40 && current) {
      current.nalus.push(nalu)
      continue
    }
    if (current)
      flush()
    pendingPrefix.push(nalu)
  }
  flush()
  return accessUnits
}

function reverseBits32(value: number): number {
  let reversed = 0
  for (let index = 0; index < 32; index += 1)
    reversed = (reversed * 2 + ((value >>> index) & 1)) >>> 0
  return reversed >>> 0
}

function parseProfileTierLevel(reader: BitReader, maxSubLayersMinus1: number): string {
  const profileSpace = reader.readBits(2)
  const tierFlag = reader.readBit()
  const profileIdc = reader.readBits(5)
  const compatibilityFlags = reader.readBits(32)
  const constraintBytes = Array.from({ length: 6 }, () => reader.readBits(8))
  const levelIdc = reader.readBits(8)
  const subLayerProfilePresent: number[] = []
  const subLayerLevelPresent: number[] = []
  for (let index = 0; index < maxSubLayersMinus1; index += 1) {
    subLayerProfilePresent.push(reader.readBit())
    subLayerLevelPresent.push(reader.readBit())
  }
  if (maxSubLayersMinus1 > 0)
    reader.skipBits((8 - maxSubLayersMinus1) * 2)
  for (let index = 0; index < maxSubLayersMinus1; index += 1) {
    if (subLayerProfilePresent[index])
      reader.skipBits(88)
    if (subLayerLevelPresent[index])
      reader.skipBits(8)
  }

  while (constraintBytes.length && constraintBytes[constraintBytes.length - 1] === 0)
    constraintBytes.pop()
  const profilePrefix = ['', 'A', 'B', 'C'][profileSpace] ?? ''
  const compatibility = reverseBits32(compatibilityFlags).toString(16).toUpperCase()
  const constraints = constraintBytes
    .map(byte => byte.toString(16).padStart(2, '0').toUpperCase())
    .join('')
  return `hev1.${profilePrefix}${profileIdc}.${compatibility}.${tierFlag ? 'H' : 'L'}${levelIdc}${constraints ? `.${constraints}` : ''}`
}

export function parseHevcSps(nalu: Uint8Array): { codec: string, width: number, height: number } {
  if (nalu.byteLength < 4 || ((nalu[0]! >> 1) & 0x3F) !== 33)
    throw new HevcTsDemuxError('HEVC SPS NAL 单元无效')
  const reader = new BitReader(removeEmulationPreventionBytes(nalu.subarray(2)))
  reader.skipBits(4)
  const maxSubLayersMinus1 = reader.readBits(3)
  reader.skipBits(1)
  const codec = parseProfileTierLevel(reader, maxSubLayersMinus1)
  reader.readUnsignedExpGolomb()
  let chromaFormatIdc = reader.readUnsignedExpGolomb()
  let separateColourPlaneFlag = 0
  if (chromaFormatIdc === 3)
    separateColourPlaneFlag = reader.readBit()
  const codedWidth = reader.readUnsignedExpGolomb()
  const codedHeight = reader.readUnsignedExpGolomb()
  let cropLeft = 0
  let cropRight = 0
  let cropTop = 0
  let cropBottom = 0
  if (reader.readBit()) {
    cropLeft = reader.readUnsignedExpGolomb()
    cropRight = reader.readUnsignedExpGolomb()
    cropTop = reader.readUnsignedExpGolomb()
    cropBottom = reader.readUnsignedExpGolomb()
  }
  if (separateColourPlaneFlag)
    chromaFormatIdc = 0
  const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1
  const subHeightC = chromaFormatIdc === 1 ? 2 : 1
  const width = codedWidth - subWidthC * (cropLeft + cropRight)
  const height = codedHeight - subHeightC * (cropTop + cropBottom)
  if (!width || !height)
    throw new HevcTsDemuxError('HEVC SPS 视频尺寸无效')
  return { codec, width, height }
}

function annexB(nalus: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = []
  for (const nalu of nalus)
    parts.push(ANNEX_B_START_CODE, nalu)
  return concatBytes(parts)
}

export function demuxHevcTsSegment(buffer: ArrayBuffer): HevcTsDemuxResult {
  const { accessUnits } = parseHevcAccessUnits(buffer)
  let vps: Uint8Array | undefined
  let sps: Uint8Array | undefined
  let pps: Uint8Array | undefined
  let config: { codec: string, width: number, height: number } | undefined
  const samples: Array<Omit<HevcTsSample, 'duration'> & { dts: number }> = []

  for (const accessUnit of accessUnits) {
    for (const nalu of accessUnit.nalus) {
      if (nalu.type === 32)
        vps = nalu.data
      else if (nalu.type === 33) {
        sps = nalu.data
        config = parseHevcSps(nalu.data)
      }
      else if (nalu.type === 34)
        pps = nalu.data
    }
    const originalNalus = accessUnit.nalus.map(nalu => nalu.data)
    if (accessUnit.keyframe) {
      const presentTypes = new Set(accessUnit.nalus.map(nalu => nalu.type))
      const prefixes: Uint8Array[] = []
      if (vps && !presentTypes.has(32))
        prefixes.push(vps)
      if (sps && !presentTypes.has(33))
        prefixes.push(sps)
      if (pps && !presentTypes.has(34))
        prefixes.push(pps)
      originalNalus.unshift(...prefixes)
    }
    samples.push({
      pts: accessUnit.pts,
      dts: accessUnit.dts,
      keyframe: accessUnit.keyframe,
      data: annexB(originalNalus),
    })
  }

  const firstKeyframe = samples.findIndex(sample => sample.keyframe)
  if (!config || !vps || !sps || !pps || firstKeyframe < 0)
    throw new HevcTsDemuxError('HEVC TS 分片没有完整参数集或安全关键帧')
  const decodable = samples.slice(firstKeyframe)
  return {
    ...config,
    samples: decodable.map((sample, index) => {
      const next = decodable[index + 1]
      return {
        pts: sample.pts,
        duration: next && next.dts > sample.dts ? next.dts - sample.dts : undefined,
        keyframe: sample.keyframe,
        data: sample.data,
      }
    }),
  }
}

function parseHevcAccessUnits(buffer: ArrayBuffer): {
  packets: TsPacket[]
  videoPid: number
  accessUnits: HevcAccessUnit[]
} {
  const packets = parseTsPackets(new Uint8Array(buffer))
  const videoPid = findHevcPid(packets)
  const pesPackets = collectHevcPesPackets(packets, videoPid)
  if (!pesPackets.length)
    throw new HevcTsDemuxError('MPEG-TS HEVC 视频轨没有有效 PES')
  const accessUnits = groupAccessUnits(splitAnnexBNalus(pesPackets))
  if (!accessUnits.length)
    throw new HevcTsDemuxError('MPEG-TS HEVC 视频轨没有完整 access unit')
  return { packets, videoPid, accessUnits }
}

export function inspectHevcTransportStream(buffer: ArrayBuffer): { packetCount: number, videoPid: number } {
  const packets = parseTsPackets(new Uint8Array(buffer))
  return { packetCount: packets.length, videoPid: findHevcPid(packets) }
}

export function inspectHevcAccessUnits(buffer: ArrayBuffer): HevcAccessUnitSummary[] {
  return parseHevcAccessUnits(buffer).accessUnits.map(accessUnit => ({
    pts: accessUnit.pts,
    dts: accessUnit.dts,
    keyframe: accessUnit.keyframe,
    naluTypes: accessUnit.nalus.map(nalu => nalu.type),
  }))
}
