import { Readable } from 'node:stream'

// The generic opener estimates MPEG audio at 192 kbps. A 128 kbps file
// would seek 50% too far and run out of bytes two thirds of the way in.
async function range(url: string, start: number, end: number, size?: number) {
  const controller = new AbortController()
  const timer =
    size === undefined ? undefined : setTimeout(() => controller.abort(), 4000)
  try {
    const response = await fetch(url, {
      headers: {
        Range: `bytes=${start}-${end}`,
        'Accept-Encoding': 'identity'
      },
      redirect: 'error',
      signal: size === undefined ? AbortSignal.timeout(4000) : controller.signal
    })
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
      response.headers.get('content-range') ?? ''
    )
    const total = Number(match?.[3])
    if (
      response.status !== 206 ||
      !response.body ||
      !Number.isSafeInteger(total) ||
      (size !== undefined && total !== size) ||
      total <= start ||
      Number(match?.[1]) !== start ||
      Number(match?.[2]) !== Math.min(end, total - 1)
    ) {
      await response.body?.cancel()
      throw new Error('Invalid MP3 range response')
    }
    return { stream: Readable.fromWeb(response.body as never), total }
  } finally {
    // Only bound the open. Playback can take minutes.
    clearTimeout(timer)
  }
}

function audioStart(header: Buffer) {
  if (header.toString('ascii', 0, 3) !== 'ID3' || header.length < 10) return 0
  let length = 0
  for (const byte of header.subarray(6, 10)) {
    if (byte > 127) return 0
    length = length * 128 + byte
  }
  return 10 + length + (header[3] === 4 && (header[5] ?? 0) & 16 ? 10 : 0)
}

// Variable bitrate files may carry a 100-entry seek table in the first frame.
function seekTable(header: Buffer, start: number) {
  const frame = header.subarray(start, start + 160)
  const index = frame.indexOf('Xing')
  if (index < 0 || index > 40 || frame.length < index + 8) return
  const flags = frame.readUInt32BE(index + 4)
  const offset = index + 8 + (flags & 1 ? 4 : 0) + (flags & 2 ? 4 : 0)
  if (flags & 4 && frame.length >= offset + 100)
    return frame.subarray(offset, offset + 100)
}

export async function openMp3Range(
  url: string,
  duration: number,
  startMs: number,
  endMs?: number
) {
  const { stream, total } = await range(url, 0, 4095)
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of stream) {
    bytes += chunk.length
    if (bytes > 4096) throw new Error('Oversized MP3 probe')
    chunks.push(chunk)
  }
  if (bytes !== Math.min(total, 4096)) throw new Error('Incomplete MP3 probe')
  const header = Buffer.concat(chunks)
  const first = audioStart(header)
  const table = seekTable(header, first)
  const offset = (ms: number) => {
    const fraction = Math.max(0, Math.min(1, ms / duration))
    if (!table || fraction === 1)
      return first + Math.floor((total - first) * fraction)
    const percent = fraction * 100
    const index = Math.floor(percent)
    const a = table[index] ?? 0
    const b = table[index + 1] ?? 256
    return (
      first +
      Math.floor(((total - first) * (a + (b - a) * (percent - index))) / 256)
    )
  }
  const start = offset(startMs)
  const end = endMs && endMs > 0 ? offset(endMs) - 1 : total - 1
  if (first >= total || start > end) throw new Error('Empty MP3 seek range')
  return (await range(url, start, end, total)).stream
}
