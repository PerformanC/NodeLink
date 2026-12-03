import type { Socket } from 'node:net'

const HEADER_BYTES = 6
export const MAX_SOURCE_PAYLOAD_BYTES = 16 * 1024 * 1024
export const MAX_SOURCE_METADATA_BYTES = 64 * 1024
const MAX_WRITE_BACKLOG = MAX_SOURCE_PAYLOAD_BYTES * 2
const CONTROL_RESERVE = 64 * 1024

export const SourceFrame = {
  data: 0,
  end: 1,
  error: 2,
  chat: 3,
  binary: 4,
  hello: 5,
  task: 6,
  credit: 7,
  health: 8,
  cancel: 9,
  drain: 10,
  availability: 11,
  runtime: 12,
  transportEnd: 13,
  cancelTransport: 14
} as const

export type SourceFrameType = (typeof SourceFrame)[keyof typeof SourceFrame]

export function parsePositiveInt(value: unknown, fallback = 0): number {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

export function readSourceFrames(
  socket: Socket,
  accept: (type: number, idBytes: number, payloadBytes: number) => boolean,
  receive: (type: number, id: string, payload: Buffer) => void
): void {
  const header = Buffer.allocUnsafe(HEADER_BYTES)
  let headerBytes = 0
  let body: Buffer | undefined
  let bodyBytes = 0
  let idBytes = 0
  let type = 0

  socket.on('data', (chunk: Buffer) => {
    let offset = 0
    while (offset < chunk.length && !socket.destroyed) {
      if (!body) {
        const copied = chunk.copy(
          header,
          headerBytes,
          offset,
          Math.min(offset + HEADER_BYTES - headerBytes, chunk.length)
        )
        headerBytes += copied
        offset += copied
        if (headerBytes < HEADER_BYTES) break

        idBytes = header.readUInt8(0)
        type = header.readUInt8(1)
        const payloadBytes = header.readUInt32BE(2)
        if (
          payloadBytes > MAX_SOURCE_PAYLOAD_BYTES ||
          !accept(type, idBytes, payloadBytes)
        ) {
          socket.destroy()
          return
        }
        body = Buffer.allocUnsafe(idBytes + payloadBytes)
        bodyBytes = 0
      }

      const copied = chunk.copy(
        body,
        bodyBytes,
        offset,
        Math.min(offset + body.length - bodyBytes, chunk.length)
      )
      bodyBytes += copied
      offset += copied
      if (bodyBytes < body.length) break

      const frame = body
      body = undefined
      headerBytes = 0
      receive(type, frame.toString('utf8', 0, idBytes), frame.subarray(idBytes))
    }
  })
}

export function writeSourceFrame(
  socket: Socket,
  id: string,
  type: number,
  payload: Buffer
): boolean {
  if (socket.destroyed || !socket.writable) return false
  const idBytes = Buffer.byteLength(id)
  const control =
    type === SourceFrame.credit ||
    type === SourceFrame.cancel ||
    type === SourceFrame.drain ||
    type === SourceFrame.cancelTransport
  const maxBacklog = MAX_WRITE_BACKLOG + (control ? CONTROL_RESERVE : 0)
  if (
    idBytes > 255 ||
    payload.length > MAX_SOURCE_PAYLOAD_BYTES ||
    socket.writableLength + HEADER_BYTES + idBytes + payload.length > maxBacklog
  ) {
    return false
  }

  const header = Buffer.allocUnsafe(HEADER_BYTES + idBytes)
  header.writeUInt8(idBytes, 0)
  header.writeUInt8(type, 1)
  header.writeUInt32BE(payload.length, 2)
  header.write(id, HEADER_BYTES)
  socket.cork()
  try {
    socket.write(header)
    if (payload.length) socket.write(payload)
    return true
  } catch {
    socket.destroy()
    return false
  } finally {
    socket.uncork()
  }
}
