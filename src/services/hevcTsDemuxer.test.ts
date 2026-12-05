import { describe, expect, it } from 'vitest'
import {
  demuxHevcTsSegment,
  HevcTsDemuxError,
  inspectHevcAccessUnits,
  inspectHevcTransportStream,
  parseHevcSps,
} from './hevcTsDemuxer'

const VIDEO_PID = 0x101
const PMT_PID = 0x100
const PTS_WRAP = 2 ** 33

class BitWriter {
  private readonly bits: number[] = []

  writeBit(value: number): void {
    this.bits.push(value ? 1 : 0)
  }

  writeBits(value: number, length: number): void {
    for (let index = length - 1; index >= 0; index -= 1)
      this.writeBit(Math.floor(value / 2 ** index) & 1)
  }

  writeUnsignedExpGolomb(value: number): void {
    const codeNum = value + 1
    const length = Math.floor(Math.log2(codeNum)) + 1
    for (let index = 1; index < length; index += 1)
      this.writeBit(0)
    this.writeBits(codeNum, length)
  }

  finish(): Uint8Array {
    this.writeBit(1)
    while (this.bits.length % 8)
      this.writeBit(0)
    const bytes = new Uint8Array(this.bits.length / 8)
    this.bits.forEach((bit, index) => {
      const byteIndex = index >> 3
      bytes[byteIndex] = (bytes[byteIndex] ?? 0) | (bit << (7 - (index & 7)))
    })
    return bytes
  }
}

function hevcNalu(type: number, payload: Uint8Array): Uint8Array {
  return Uint8Array.of(type << 1, 1, ...payload)
}

function createSps(): Uint8Array {
  const writer = new BitWriter()
  writer.writeBits(0, 4)
  writer.writeBits(0, 3)
  writer.writeBit(1)
  writer.writeBits(0, 2)
  writer.writeBit(0)
  writer.writeBits(1, 5)
  writer.writeBits(0x60000000, 32)
  writer.writeBits(0xB0, 8)
  for (let index = 1; index < 6; index += 1)
    writer.writeBits(0, 8)
  writer.writeBits(93, 8)
  writer.writeUnsignedExpGolomb(0)
  writer.writeUnsignedExpGolomb(1)
  writer.writeUnsignedExpGolomb(864)
  writer.writeUnsignedExpGolomb(480)
  writer.writeBit(1)
  writer.writeUnsignedExpGolomb(0)
  writer.writeUnsignedExpGolomb(6)
  writer.writeUnsignedExpGolomb(0)
  writer.writeUnsignedExpGolomb(0)
  return hevcNalu(33, writer.finish())
}

function annexB(...nalus: Uint8Array[]): Uint8Array {
  const parts: number[] = []
  for (const nalu of nalus)
    parts.push(0, 0, 0, 1, ...nalu)
  return Uint8Array.from(parts)
}

function encodeTimestamp(value: number, prefix: number): Uint8Array {
  const normalized = ((value % PTS_WRAP) + PTS_WRAP) % PTS_WRAP
  return Uint8Array.of(
    (prefix << 4) | (Math.floor(normalized / 2 ** 29) & 0x0E) | 1,
    Math.floor(normalized / 2 ** 22) & 0xFF,
    (Math.floor(normalized / 2 ** 14) & 0xFE) | 1,
    Math.floor(normalized / 2 ** 7) & 0xFF,
    ((normalized * 2) & 0xFE) | 1,
  )
}

function createPes(payload: Uint8Array, pts: number, dts = pts): Uint8Array {
  const optionalHeader = Uint8Array.of(...encodeTimestamp(pts, 3), ...encodeTimestamp(dts, 1))
  const packetLength = 3 + optionalHeader.byteLength + payload.byteLength
  return Uint8Array.of(
    0, 0, 1, 0xE0,
    (packetLength >> 8) & 0xFF,
    packetLength & 0xFF,
    0x80,
    0xC0,
    optionalHeader.byteLength,
    ...optionalHeader,
    ...payload,
  )
}

function createPat(): Uint8Array {
  return Uint8Array.of(
    0x00, 0xB0, 0x0D,
    0x00, 0x01, 0xC1, 0x00, 0x00,
    0x00, 0x01,
    0xE0 | ((PMT_PID >> 8) & 0x1F), PMT_PID & 0xFF,
    0, 0, 0, 0,
  )
}

function createPmt(streamType = 0x24): Uint8Array {
  const programInfoLength = 170
  const sectionLength = 18 + programInfoLength
  const section = new Uint8Array(3 + sectionLength)
  section[0] = 0x02
  section[1] = 0xB0 | ((sectionLength >> 8) & 0x0F)
  section[2] = sectionLength & 0xFF
  section[3] = 0
  section[4] = 1
  section[5] = 0xC1
  section[6] = 0
  section[7] = 0
  section[8] = 0xE0 | ((VIDEO_PID >> 8) & 0x1F)
  section[9] = VIDEO_PID & 0xFF
  section[10] = 0xF0 | ((programInfoLength >> 8) & 0x0F)
  section[11] = programInfoLength & 0xFF
  const streamOffset = 12 + programInfoLength
  section[streamOffset] = streamType
  section[streamOffset + 1] = 0xE0 | ((VIDEO_PID >> 8) & 0x1F)
  section[streamOffset + 2] = VIDEO_PID & 0xFF
  section[streamOffset + 3] = 0xF0
  section[streamOffset + 4] = 0
  return section
}

function packetize(pid: number, payload: Uint8Array, initialContinuity = 0, psi = false): Uint8Array[] {
  const input = psi ? Uint8Array.of(0, ...payload) : payload
  const packets: Uint8Array[] = []
  for (let offset = 0, index = 0; offset < input.byteLength; offset += 184, index += 1) {
    const packet = new Uint8Array(188).fill(0xFF)
    packet[0] = 0x47
    packet[1] = ((index === 0 ? 0x40 : 0) | ((pid >> 8) & 0x1F))
    packet[2] = pid & 0xFF
    packet[3] = 0x10 | ((initialContinuity + index) & 0x0F)
    packet.set(input.subarray(offset, offset + 184), 4)
    packets.push(packet)
  }
  return packets
}

function createFixture(options: {
  keyType?: number
  streamType?: number
  wrappedTimestamps?: boolean
} = {}): Uint8Array {
  const vps = hevcNalu(32, Uint8Array.of(0x11, 0x22, 0x33))
  const sps = createSps()
  const pps = hevcNalu(34, Uint8Array.of(0x44, 0x55))
  const keyType = options.keyType ?? 19
  const key = hevcNalu(keyType, Uint8Array.of(0x80, ...new Uint8Array(220).fill(0x66)))
  const firstSlice = hevcNalu(1, Uint8Array.of(0x80, 0x71, 0x72))
  const secondSlice = hevcNalu(1, Uint8Array.of(0x00, 0x73, 0x74))
  const nextPicture = hevcNalu(1, Uint8Array.of(0x80, 0x75, 0x76))
  const base = options.wrappedTimestamps ? PTS_WRAP - 45_000 : 90_000
  const pesPackets = [
    createPes(annexB(vps, sps, pps, key), base, base),
    createPes(annexB(firstSlice, secondSlice), (base + 90_000) % PTS_WRAP, (base + 45_000) % PTS_WRAP),
    createPes(annexB(nextPicture), (base + 180_000) % PTS_WRAP, (base + 135_000) % PTS_WRAP),
  ]
  const packets = [
    ...packetize(0, createPat(), 0, true),
    ...packetize(PMT_PID, createPmt(options.streamType), 0, true),
  ]
  let continuity = 0
  for (const pes of pesPackets) {
    const next = packetize(VIDEO_PID, pes, continuity)
    packets.push(...next)
    continuity = (continuity + next.length) & 0x0F
  }
  const output = new Uint8Array(packets.length * 188)
  packets.forEach((packet, index) => output.set(packet, index * 188))
  return output
}

function asArrayBuffer(data: Uint8Array): ArrayBuffer {
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer
}

function annexBNaluTypes(data: Uint8Array): number[] {
  const types: number[] = []
  for (let index = 0; index + 5 < data.byteLength; index += 1) {
    if (data[index] === 0 && data[index + 1] === 0 && data[index + 2] === 0 && data[index + 3] === 1)
      types.push((data[index + 4]! >> 1) & 0x3F)
  }
  return types
}

describe('HEVC MPEG-TS demuxing', () => {
  it('parses a PMT split across packets and selects the HEVC PID', () => {
    const fixture = createFixture()
    expect(inspectHevcTransportStream(asArrayBuffer(fixture))).toEqual({
      packetCount: fixture.byteLength / 188,
      videoPid: VIDEO_PID,
    })
  })

  it('reassembles PES, preserves PTS/DTS order, and groups multi-slice pictures without AUD', () => {
    const units = inspectHevcAccessUnits(asArrayBuffer(createFixture()))
    expect(units).toHaveLength(3)
    expect(units[0]).toMatchObject({ pts: 1, dts: 1, keyframe: true })
    expect(units[1]).toMatchObject({ pts: 2, dts: 1.5, keyframe: false, naluTypes: [1, 1] })
    expect(units[2]).toMatchObject({ pts: 3, dts: 2.5, keyframe: false, naluTypes: [1] })
  })

  it('parses SPS dimensions/codec and prepends parameter sets to the first key chunk', () => {
    const sps = parseHevcSps(createSps())
    expect(sps).toEqual({ codec: 'hev1.1.6.L93.B0', width: 852, height: 480 })

    const result = demuxHevcTsSegment(asArrayBuffer(createFixture()))
    expect(result).toMatchObject({ codec: 'hev1.1.6.L93.B0', width: 852, height: 480 })
    expect(result.samples).toHaveLength(3)
    expect(result.samples[0]?.keyframe).toBe(true)
    expect(annexBNaluTypes(result.samples[0]!.data)).toEqual([32, 33, 34, 19])
    expect(result.samples[0]?.duration).toBeCloseTo(0.5)
  })

  it('accepts CRA as a random-access picture and unwraps 33-bit timestamps', () => {
    const result = demuxHevcTsSegment(asArrayBuffer(createFixture({ keyType: 21, wrappedTimestamps: true })))
    expect(result.samples[0]?.keyframe).toBe(true)
    expect(result.samples[1]!.pts).toBeGreaterThan(result.samples[0]!.pts)
    expect(result.samples[0]?.duration).toBeCloseTo(0.5)
  })

  it('rejects continuity loss, truncated PES, and a PMT without HEVC', () => {
    const brokenContinuity = createFixture()
    const videoPacketOffsets: number[] = []
    for (let offset = 0; offset < brokenContinuity.byteLength; offset += 188) {
      const pid = ((brokenContinuity[offset + 1]! & 0x1F) << 8) | brokenContinuity[offset + 2]!
      if (pid === VIDEO_PID)
        videoPacketOffsets.push(offset)
    }
    const continuityOffset = videoPacketOffsets[1]! + 3
    brokenContinuity[continuityOffset] = (brokenContinuity[continuityOffset] ?? 0) ^ 1
    expect(() => demuxHevcTsSegment(asArrayBuffer(brokenContinuity))).toThrow('continuity counter 不连续')

    const fixture = createFixture()
    expect(() => demuxHevcTsSegment(asArrayBuffer(fixture.slice(0, 188 * 3)))).toThrow(HevcTsDemuxError)
    expect(() => demuxHevcTsSegment(asArrayBuffer(createFixture({ streamType: 0x1B })))).toThrow('PMT 没有 HEVC')
  })
})
