/** Optional inline media preprocessor for pirten-relay.
 * Pirten rejects non-text content directly attached in user messages with HTTP 400.
 * Only inline base64 payloads are processed; remote URLs and local paths are never fetched.
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, unlinkSync, utimesSync } from 'node:fs'
import { chmod, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const MODES = new Set(['off', 'cache', 'ocr', 'magpie', 'auto'])
const IMAGE_MIME_TO_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
})
const AUDIO_MIME_TO_EXT = Object.freeze({
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/wave': '.wav',
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/flac': '.flac',
  'audio/aac': '.aac',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/m4a': '.m4a',
  'audio/webm': '.webm',
})
const VIDEO_MIME_TO_EXT = Object.freeze({
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/x-msvideo': '.avi',
  'video/mpeg': '.mpeg',
})
const FILE_MIME_TO_EXT = Object.freeze({
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
  'application/xml': '.xml',
  'text/xml': '.xml',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
})
const ALL_MIME_TO_EXT = Object.freeze({
  ...IMAGE_MIME_TO_EXT,
  ...AUDIO_MIME_TO_EXT,
  ...VIDEO_MIME_TO_EXT,
  ...FILE_MIME_TO_EXT,
})
const AUDIO_FORMAT_TO_MIME = Object.freeze({
  mp3: 'audio/mpeg',
  mpeg: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/opus',
  flac: 'audio/flac',
  aac: 'audio/aac',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  webm: 'audio/webm',
})
const EXT_TO_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tiff': 'image/tiff',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mpeg': 'video/mpeg',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
})
const EXT_ALT = 'png|jpg|webp|gif|bmp|tiff|mp3|wav|ogg|opus|flac|aac|m4a|webm|mp4|mov|mkv|avi|mpeg|pdf|txt|md|csv|json|xml|zip|docx|xlsx|pptx'
const DATA_URL_RE = /^data:([a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+);base64,([\s\S]*)$/i
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
const CACHED_MEDIA_RE = new RegExp(`^[a-f0-9]{64}\\.(${EXT_ALT})$`)
const STALE_TMP_RE = new RegExp(`^\\.[a-f0-9]{64}\\.(${EXT_ALT})\\.\\d+\\.[a-f0-9-]{36}\\.tmp$`)
const STALE_TMP_MAX_AGE_MS = 60 * 60 * 1000
const DEFAULT_MAX_IMAGE_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_MEDIA_BYTES = 48 * 1024 * 1024
const DEFAULT_CACHE_SIZE = 64
const DEFAULT_MEDIA_CACHE_MAX_FILES = 64
const DEFAULT_MEDIA_CACHE_MAX_BYTES = 256 * 1024 * 1024
const DEFAULT_OCR_TIMEOUT_MS = 30000
const DEFAULT_VISION_TIMEOUT_MS = 60000
const DEFAULT_MAGPIE_BIN = '/Applications/magpie.app/Contents/MacOS/magpie'
const VISION_PROMPT = '请完整转写图中的所有可见文字，并简洁准确地描述关键界面布局、图表数据或非文字视觉内容。'

const SWIFT_VISION_SOURCE = `import Foundation
import ImageIO
import Vision

guard CommandLine.arguments.count == 2 else {
  fputs("usage: vision-ocr <image-path>\\n", stderr)
  exit(2)
}
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
  fputs("failed to decode image\\n", stderr)
  exit(3)
}
let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
let rawOrientation = (props?[kCGImagePropertyOrientation] as? UInt32) ?? 1
let orientation = CGImagePropertyOrientation(rawValue: rawOrientation) ?? .up
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]
request.usesLanguageCorrection = true
let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation, options: [:])
do {
  try handler.perform([request])
} catch {
  fputs("ocr failed: \\(error.localizedDescription)\\n", stderr)
  exit(4)
}
let lines = (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
print(lines.joined(separator: "\\n"))
`

const SWIFT_SOURCE_HASH = createHash('sha256').update(SWIFT_VISION_SOURCE).digest('hex').slice(0, 12)
const compileInflight = new Map()

function assertSafeInt(name, value, fallback, min) {
  const n = value === undefined ? fallback : value
  if (!Number.isSafeInteger(n) || n < min) throw new RangeError(`${name} must be a safe integer >= ${min}`)
  return n
}

function isAbortError(error, signal) {
  return Boolean(signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR')
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) {
    if (signal.reason.name === 'AbortError') return signal.reason
    const err = new Error(signal.reason.message || 'operation aborted', { cause: signal.reason })
    err.name = 'AbortError'
    return err
  }
  const err = new Error('operation aborted')
  err.name = 'AbortError'
  return err
}

function isRecursiveVisionModel(model) {
  const trimmed = model.trim()
  // Reject pirten/* directly and routing groups (group/*) which may include pirten/*.
  return /^(pirten|group)\//i.test(trimmed)
}

function mediaKindFromMime(mime) {
  if (Object.hasOwn(IMAGE_MIME_TO_EXT, mime)) return 'image'
  if (Object.hasOwn(AUDIO_MIME_TO_EXT, mime)) return 'audio'
  if (Object.hasOwn(VIDEO_MIME_TO_EXT, mime)) return 'video'
  if (Object.hasOwn(FILE_MIME_TO_EXT, mime)) return 'file'
  return null
}

function sanitizeDisplayName(name) {
  if (typeof name !== 'string') return ''
  return name.replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ').replace(/[\\/]/g, '_').trim().slice(0, 80)
}

function formatCacheText(filePath, mime, byteLength, kind = 'image', displayName = '') {
  const safeName = sanitizeDisplayName(displayName)
  const label = safeName ? `「${safeName}」，` : ''
  if (kind === 'audio') {
    return `[消息附带的音频已缓存到本地文件（因 Pirten 拦截直接附带在 user 消息中的非文本内容）：${filePath}（${label}${mime}，${byteLength} 字节）。请勿猜测音频内容；音频无法直接回传给模型，如需理解内容，请调用本地转写工具（如 whisper / ffmpeg + 语音识别）转为文字后再读取。]`
  }
  if (kind === 'video') {
    return `[消息附带的视频已缓存到本地文件（因 Pirten 拦截直接附带在 user 消息中的非文本内容）：${filePath}（${label}${mime}，${byteLength} 字节）。请勿猜测视频内容；如需查看画面，请调用 ffmpeg 抽取关键帧后用 view_image 查看，并可按需抽取音轨转写文字。]`
  }
  if (kind === 'file') {
    return `[消息附带的文件已缓存到本地文件（因 Pirten 拦截直接附带在 user 消息中的非文本内容）：${filePath}（${label}${mime}，${byteLength} 字节）。请勿猜测文件内容；请使用本地工具（如 pdftotext / pdftoppm + view_image / 脚本）主动读取该路径。]`
  }
  return `[消息附带的图片已缓存到本地文件（因 Pirten 拦截直接附带在 user 消息中的图片）：${filePath}（${label}${mime}，${byteLength} 字节）。请勿猜测图片内容；如需查看，请调用 view_image 或本地图像/OCR 工具主动读取该路径。]`
}

function formatMagpieText(model, text) {
  return `[图片已通过 Magpie 视觉模型（${model}）转为文本描述；Pirten 仅接受文本，原图未发送]\n${text}`
}

function formatOcrText(engine, text) {
  if (!text) return `[图片已通过本地 OCR（${engine}）处理，未识别到可读文字；Pirten 仅接受文本，原图未发送]`
  return `[图片已通过本地 OCR（${engine}）转为文本；Pirten 仅接受文本，原图未发送。以下仅含识别文字，不包含版式/颜色/图形等非文本视觉细节]\n${text}`
}

function isMessageItem(item) {
  return Boolean(item && typeof item === 'object' && (item.type === 'message' || (!Object.hasOwn(item, 'type') && typeof item.role === 'string')))
}

function ensurePrivateDir(dir) {
  const absDir = resolve(dir)
  mkdirSync(absDir, { recursive: true, mode: 0o700 })
  const info = lstatSync(absDir)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`media cache directory must be a real directory: ${absDir}`)
  }
  if (typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o077) !== 0) {
    chmodSync(absDir, 0o700)
  }
  return absDir
}

function pruneMediaCache(dir, keepNames, maxFiles, maxBytes) {
  const entries = []
  let totalBytes = 0
  const now = Date.now()
  for (const name of readdirSync(dir)) {
    const fullPath = join(dir, name)
    let info
    try { info = lstatSync(fullPath) } catch { continue }
    if (!info.isFile() || info.isSymbolicLink()) continue
    if (STALE_TMP_RE.test(name)) {
      if (now - info.mtimeMs > STALE_TMP_MAX_AGE_MS) {
        try { unlinkSync(fullPath) } catch { /* best-effort cleanup */ }
      }
      continue
    }
    if (!CACHED_MEDIA_RE.test(name)) continue
    totalBytes += info.size
    entries.push({ name, fullPath, size: info.size, mtimeMs: info.mtimeMs })
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
  let remaining = entries.length
  for (const entry of entries) {
    if (remaining <= maxFiles && totalBytes <= maxBytes) break
    if (keepNames.has(entry.name)) continue
    try {
      unlinkSync(entry.fullPath)
      totalBytes -= entry.size
      remaining -= 1
    } catch { /* best-effort eviction */ }
  }
}

async function persistCachedImage(dir, imageHash, parsed) {
  const absDir = ensurePrivateDir(dir)
  const fileName = `${imageHash}${parsed.ext}`
  const destPath = join(absDir, fileName)
  let cacheHit = false
  let needsWrite = true
  try {
    const info = lstatSync(destPath)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`cached image path is not a regular file: ${destPath}`)
    }
    if (info.size === parsed.bytes.length) {
      cacheHit = true
      needsWrite = false
      const now = new Date()
      try { utimesSync(destPath, now, now) } catch { /* best-effort LRU touch */ }
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (needsWrite) {
    const tmpPath = join(absDir, `.${fileName}.${process.pid}.${randomUUID()}.tmp`)
    let handle
    try {
      handle = await open(tmpPath, 'wx', 0o600)
      await handle.writeFile(parsed.bytes)
      await handle.sync()
      await handle.close()
      handle = undefined
      renameSync(tmpPath, destPath)
    } finally {
      if (handle) await handle.close().catch(() => {})
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath) } catch {}
    }
  }
  return { filePath: destPath, fileName, cacheHit }
}

function decodeBase64Payload(raw, maxBytes) {
  if (typeof raw !== 'string') return null
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return null
  const compact = raw.replace(/\s+/g, '')
  if (!compact || compact.length % 4 !== 0 || !BASE64_RE.test(compact)) return null
  const eqIndex = compact.indexOf('=')
  if (eqIndex !== -1 && eqIndex < compact.length - 2) return null
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  const expectedBytes = (compact.length / 4) * 3 - padding
  if (expectedBytes <= 0 || expectedBytes > maxBytes) return null
  const bytes = Buffer.from(compact, 'base64')
  if (bytes.length !== expectedBytes || bytes.length === 0 || bytes.length > maxBytes) return null
  return bytes
}

/** Parse and strictly validate an inline base64 media data URL. */
export function extractInlineMedia(dataUrl, maxBytes = DEFAULT_MAX_MEDIA_BYTES, expectedKind = 'any') {
  if (typeof dataUrl !== 'string') return null
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) return null
  const match = DATA_URL_RE.exec(dataUrl)
  if (!match) return null
  const mime = match[1].toLowerCase()
  const ext = Object.hasOwn(ALL_MIME_TO_EXT, mime) ? ALL_MIME_TO_EXT[mime] : null
  if (!ext) return null
  const kind = mediaKindFromMime(mime)
  if (!kind || (expectedKind !== 'any' && kind !== expectedKind)) return null
  const bytes = decodeBase64Payload(match[2], maxBytes)
  if (!bytes) return null
  return { mime, ext, kind, bytes }
}

/** Parse and strictly validate an inline base64 image data URL. */
export function extractInlineImage(imageUrl, maxBytes = DEFAULT_MAX_IMAGE_BYTES) {
  const parsed = extractInlineMedia(imageUrl, maxBytes, 'image')
  if (!parsed) return null
  return { mime: parsed.mime, ext: parsed.ext, bytes: parsed.bytes }
}

function inferMimeFromFilename(filename) {
  if (typeof filename !== 'string') return null
  const base = filename.trim().toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null
  const ext = base.slice(dot)
  return Object.hasOwn(EXT_TO_MIME, ext) ? EXT_TO_MIME[ext] : null
}

async function withTempImageFile(parsed, fn) {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-media-'))
  try {
    await chmod(dir, 0o700)
    const filePath = join(dir, `image${parsed.ext}`)
    await writeFile(filePath, parsed.bytes, { mode: 0o600 })
    return await fn(filePath)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(makeAbortError(signal))
  return new Promise((resolvePromise, rejectPromise) => {
    const onAbort = () => rejectPromise(makeAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      val => { signal.removeEventListener('abort', onAbort); resolvePromise(val) },
      err => { signal.removeEventListener('abort', onAbort); rejectPromise(err) },
    )
  })
}

async function ensureSwiftVisionBinary(cacheDir, signal) {
  const absCacheDir = ensurePrivateDir(cacheDir)
  const binPath = join(absCacheDir, `vision-ocr-${SWIFT_SOURCE_HASH}`)
  try {
    const info = lstatSync(binPath)
    if (info.isFile() && !info.isSymbolicLink()) return binPath
    throw new Error(`vision OCR helper path is not a regular file: ${binPath}`)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  let promise = compileInflight.get(binPath)
  if (!promise) {
    promise = (async () => {
      const srcDir = await mkdtemp(join(tmpdir(), 'pirten-ocr-build-'))
      const tmpBin = `${binPath}.${process.pid}.${randomUUID()}.tmp`
      try {
        await chmod(srcDir, 0o700)
        const srcPath = join(srcDir, 'vision-ocr.swift')
        await writeFile(srcPath, SWIFT_VISION_SOURCE, { encoding: 'utf8', mode: 0o600 })
        const moduleCacheDir = join(srcDir, 'module-cache')
        await execFileAsync('/usr/bin/swiftc', ['-O', '-module-cache-path', moduleCacheDir, srcPath, '-o', tmpBin], {
          timeout: 60000,
          maxBuffer: 1024 * 1024,
        })
        chmodSync(tmpBin, 0o700)
        renameSync(tmpBin, binPath)
        return binPath
      } catch (error) {
        try { if (existsSync(tmpBin)) unlinkSync(tmpBin) } catch {}
        throw error
      } finally {
        await rm(srcDir, { recursive: true, force: true }).catch(() => {})
      }
    })()
    compileInflight.set(binPath, promise)
    promise.finally(() => compileInflight.delete(binPath)).catch(() => {})
  }
  return raceAbort(promise, signal)
}

async function defaultRunOcr(filePath, { signal, timeoutMs, cacheDir }) {
  if (signal?.aborted) throw makeAbortError(signal)
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  let swiftError
  if (process.platform === 'darwin' && existsSync('/usr/bin/swiftc')) {
    try {
      const binPath = await ensureSwiftVisionBinary(cacheDir, signal)
      if (signal?.aborted) throw makeAbortError(signal)
      const { stdout } = await execFileAsync(binPath, [filePath], {
        timeout: remaining(),
        signal,
        maxBuffer: 4 * 1024 * 1024,
      })
      return { engine: 'apple-vision', text: stdout }
    } catch (error) {
      if (isAbortError(error, signal)) throw makeAbortError(signal)
      swiftError = error
    }
  }
  const attempts = [['chi_sim+eng'], []]
  let lastError = swiftError
  for (const langArgs of attempts) {
    if (signal?.aborted) throw makeAbortError(signal)
    if (Date.now() >= deadline) break
    try {
      const args = langArgs.length ? [filePath, 'stdout', '-l', langArgs[0]] : [filePath, 'stdout']
      const { stdout } = await execFileAsync('tesseract', args, {
        timeout: remaining(),
        signal,
        maxBuffer: 4 * 1024 * 1024,
      })
      return { engine: langArgs.length ? `tesseract:${langArgs[0]}` : 'tesseract', text: stdout }
    } catch (error) {
      if (isAbortError(error, signal)) throw makeAbortError(signal)
      lastError = error
    }
  }
  throw lastError ?? new Error('no local OCR backend available')
}

async function defaultGetMagpieVisionModel({ signal, timeoutMs, magpieBin }) {
  if (signal?.aborted) throw makeAbortError(signal)
  const { stdout } = await execFileAsync(magpieBin, ['settings', 'get', 'vision', '--json'], {
    timeout: Math.min(timeoutMs, 10000),
    signal,
    maxBuffer: 64 * 1024,
  })
  const parsed = JSON.parse(stdout.trim() || '""')
  if (typeof parsed === 'string') return parsed.trim()
  if (parsed && typeof parsed === 'object' && typeof parsed.value === 'string') return parsed.value.trim()
  return ''
}

async function defaultRunMagpieVision(filePath, { model, signal, timeoutMs, magpieBin }) {
  if (signal?.aborted) throw makeAbortError(signal)
  const { stdout } = await execFileAsync(
    magpieBin,
    ['tool', 'analyze_image', '--image', filePath, '--prompt', VISION_PROMPT],
    { timeout: timeoutMs, signal, maxBuffer: 4 * 1024 * 1024 },
  )
  return { model, text: stdout }
}

/** Create an inline image-to-text converter with bounded in-memory LRU caching. */
export function createMediaConverter(rawOptions = {}) {
  const mode = rawOptions.mode === undefined ? 'off' : rawOptions.mode
  if (typeof mode !== 'string' || !MODES.has(mode)) {
    throw new RangeError(`unsupported vision mode: ${String(mode)}`)
  }
  const maxImageBytes = assertSafeInt('maxImageBytes', rawOptions.maxImageBytes, DEFAULT_MAX_IMAGE_BYTES, 1)
  const maxMediaBytes = assertSafeInt('maxMediaBytes', rawOptions.maxMediaBytes, DEFAULT_MAX_MEDIA_BYTES, 1)
  const cacheSize = assertSafeInt('cacheSize', rawOptions.cacheSize, DEFAULT_CACHE_SIZE, 0)
  const mediaCacheMaxFiles = assertSafeInt('mediaCacheMaxFiles', rawOptions.mediaCacheMaxFiles, DEFAULT_MEDIA_CACHE_MAX_FILES, 1)
  const mediaCacheMaxBytes = assertSafeInt('mediaCacheMaxBytes', rawOptions.mediaCacheMaxBytes, DEFAULT_MEDIA_CACHE_MAX_BYTES, 1)
  const ocrTimeoutMs = assertSafeInt('ocrTimeoutMs', rawOptions.ocrTimeoutMs, DEFAULT_OCR_TIMEOUT_MS, 1)
  const visionTimeoutMs = assertSafeInt('visionTimeoutMs', rawOptions.visionTimeoutMs, DEFAULT_VISION_TIMEOUT_MS, 1)
  const rawCacheDir = rawOptions.cacheDir ?? join(homedir(), '.config', 'magpie', 'pirten-continuation', 'bin')
  const rawMediaCacheDir = rawOptions.mediaCacheDir ?? join(homedir(), '.config', 'magpie', 'pirten-continuation', 'media')
  const magpieBin = rawOptions.magpieBin ?? DEFAULT_MAGPIE_BIN
  if (typeof rawCacheDir !== 'string' || !rawCacheDir.trim()) throw new RangeError('cacheDir must be a non-empty path')
  if (typeof rawMediaCacheDir !== 'string' || !rawMediaCacheDir.trim()) throw new RangeError('mediaCacheDir must be a non-empty path')
  if (typeof magpieBin !== 'string' || !magpieBin.trim()) throw new RangeError('magpieBin must be a non-empty path')
  const cacheDir = resolve(rawCacheDir)
  const mediaCacheDir = resolve(rawMediaCacheDir)
  const runOcr = rawOptions.runOcr ?? defaultRunOcr
  const runMagpieVision = rawOptions.runMagpieVision ?? defaultRunMagpieVision
  const getMagpieVisionModel = rawOptions.getMagpieVisionModel ?? defaultGetMagpieVisionModel

  const stats = { converted: 0, cacheHits: 0, failed: 0, skipped: 0, lastEngine: '' }
  const cache = new Map()

  function cacheGet(key) {
    if (cacheSize === 0 || !cache.has(key)) return undefined
    const value = cache.get(key)
    cache.delete(key)
    cache.set(key, value)
    return value
  }

  function cacheSet(key, value) {
    if (cacheSize === 0) return
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    while (cache.size > cacheSize) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
  }

  async function resolveVisionModel(signal) {
    // Never cache the vision model across requests: analyze_image reads live global settings.
    const raw = await getMagpieVisionModel({ signal, timeoutMs: visionTimeoutMs, magpieBin })
    return typeof raw === 'string' ? raw.trim() : ''
  }

  async function tryMagpie(parsed, imageHash, signal) {
    let model = ''
    try {
      model = await resolveVisionModel(signal)
    } catch (error) {
      if (isAbortError(error, signal)) throw makeAbortError(signal)
      return null
    }
    if (!model || isRecursiveVisionModel(model)) return null
    const key = `magpie:${model}:${imageHash}`
    const cached = cacheGet(key)
    if (cached) return { text: cached.text, engine: cached.engine, cacheHit: true }
    try {
      const result = await withTempImageFile(parsed, filePath => runMagpieVision(filePath, {
        model, signal, timeoutMs: visionTimeoutMs, magpieBin,
      }))
      const trimmed = typeof result?.text === 'string' ? result.text.trim() : ''
      if (!trimmed) return null
      const usedModel = typeof result?.model === 'string' && result.model.trim() ? result.model.trim() : model
      const entry = { text: formatMagpieText(usedModel, trimmed), engine: `magpie:${usedModel}` }
      cacheSet(key, entry)
      return { ...entry, cacheHit: false }
    } catch (error) {
      if (isAbortError(error, signal)) throw makeAbortError(signal)
      return null
    }
  }

  async function tryOcr(parsed, imageHash, signal) {
    const key = `ocr:${imageHash}`
    const cached = cacheGet(key)
    if (cached) return { text: cached.text, engine: cached.engine, cacheHit: true }
    try {
      const result = await withTempImageFile(parsed, filePath => runOcr(filePath, {
        signal, timeoutMs: ocrTimeoutMs, cacheDir,
      }))
      if (typeof result?.text !== 'string') return null
      const engine = typeof result.engine === 'string' && result.engine.trim() ? result.engine.trim() : 'ocr'
      const entry = { text: formatOcrText(engine, result.text.trim()), engine }
      cacheSet(key, entry)
      return { ...entry, cacheHit: false }
    } catch (error) {
      if (isAbortError(error, signal)) throw makeAbortError(signal)
      return null
    }
  }

  async function tryCache(parsed, imageHash, signal, keepNames, displayName = '') {
    if (signal?.aborted) throw makeAbortError(signal)
    try {
      const { filePath, fileName, cacheHit } = await persistCachedImage(mediaCacheDir, imageHash, parsed)
      keepNames.add(fileName)
      return {
        text: formatCacheText(filePath, parsed.mime, parsed.bytes.length, parsed.kind || 'image', displayName),
        engine: 'cache',
        cacheHit,
      }
    } catch (error) {
      if (isAbortError(error, signal)) throw makeAbortError(signal)
      return null
    }
  }

  function parseCacheableBlock(block) {
    if (block.type === 'input_image') {
      if (typeof block.image_url !== 'string' || !/^data:/i.test(block.image_url)) return { skip: true }
      const parsed = extractInlineMedia(block.image_url, maxImageBytes, 'image')
      return parsed ? { parsed, displayName: '' } : { fail: true }
    }
    if (block.type === 'input_audio') {
      const holder = block.input_audio && typeof block.input_audio === 'object' ? block.input_audio : block
      if (typeof holder.data !== 'string' || !holder.data.trim()) return { skip: true }
      if (/^data:/i.test(holder.data)) {
        const parsed = extractInlineMedia(holder.data, maxMediaBytes, 'audio')
        return parsed ? { parsed, displayName: '' } : { fail: true }
      }
      const fmt = typeof holder.format === 'string' ? holder.format.trim().toLowerCase().replace(/^\./, '') : ''
      const mime = Object.hasOwn(AUDIO_FORMAT_TO_MIME, fmt) ? AUDIO_FORMAT_TO_MIME[fmt] : null
      if (!mime) return { fail: true }
      const bytes = decodeBase64Payload(holder.data, maxMediaBytes)
      if (!bytes) return { fail: true }
      return { parsed: { mime, ext: AUDIO_MIME_TO_EXT[mime], kind: 'audio', bytes }, displayName: '' }
    }
    if (block.type === 'input_video') {
      if (typeof block.video_url === 'string') {
        if (!/^data:/i.test(block.video_url)) return { skip: true }
        const parsed = extractInlineMedia(block.video_url, maxMediaBytes, 'video')
        return parsed ? { parsed, displayName: '' } : { fail: true }
      }
      const holder = block.input_video && typeof block.input_video === 'object' ? block.input_video : null
      if (!holder || typeof holder.data !== 'string' || !holder.data.trim()) return { skip: true }
      if (/^data:/i.test(holder.data)) {
        const parsed = extractInlineMedia(holder.data, maxMediaBytes, 'video')
        return parsed ? { parsed, displayName: '' } : { fail: true }
      }
      const fmt = typeof holder.format === 'string' ? holder.format.trim().toLowerCase().replace(/^\./, '') : ''
      const mime = inferMimeFromFilename(`clip.${fmt}`)
      if (!mime || mediaKindFromMime(mime) !== 'video') return { fail: true }
      const bytes = decodeBase64Payload(holder.data, maxMediaBytes)
      if (!bytes) return { fail: true }
      return { parsed: { mime, ext: VIDEO_MIME_TO_EXT[mime], kind: 'video', bytes }, displayName: '' }
    }
    if (block.type === 'input_file') {
      if (typeof block.file_data !== 'string' || !block.file_data.trim()) return { skip: true }
      const displayName = typeof block.filename === 'string' ? block.filename : ''
      if (/^data:/i.test(block.file_data)) {
        const parsed = extractInlineMedia(block.file_data, maxMediaBytes, 'any')
        return parsed ? { parsed, displayName } : { fail: true }
      }
      const mime = inferMimeFromFilename(displayName)
      if (!mime) return { fail: true }
      const bytes = decodeBase64Payload(block.file_data, maxMediaBytes)
      if (!bytes) return { fail: true }
      return { parsed: { mime, ext: ALL_MIME_TO_EXT[mime], kind: mediaKindFromMime(mime), bytes }, displayName }
    }
    return null
  }

  async function convertBlock(block, signal, keepNames) {
    if (signal?.aborted) throw makeAbortError(signal)
    if (mode === 'cache') {
      const candidate = parseCacheableBlock(block)
      if (!candidate) return null
      if (candidate.skip) return { status: 'skipped' }
      if (candidate.fail) return { status: 'failed' }
      const digest = createHash('sha256').update(candidate.parsed.bytes).digest('hex')
      const outcome = await tryCache(candidate.parsed, digest, signal, keepNames, candidate.displayName)
      if (!outcome) return { status: 'failed' }
      return { status: 'converted', block: { type: 'input_text', text: outcome.text }, engine: outcome.engine, cacheHit: outcome.cacheHit }
    }
    if (block.type !== 'input_image') return null
    if (typeof block.image_url !== 'string' || !/^data:/i.test(block.image_url)) {
      return { status: 'skipped' }
    }
    const parsed = extractInlineImage(block.image_url, maxImageBytes)
    if (!parsed) return { status: 'failed' }
    const imageHash = createHash('sha256').update(parsed.bytes).digest('hex')
    let outcome = null
    if (mode === 'magpie') outcome = await tryMagpie(parsed, imageHash, signal)
    else if (mode === 'ocr') outcome = await tryOcr(parsed, imageHash, signal)
    else if (mode === 'auto') {
      outcome = await tryMagpie(parsed, imageHash, signal)
      if (!outcome) outcome = await tryOcr(parsed, imageHash, signal)
    }
    if (!outcome) return { status: 'failed' }
    return { status: 'converted', block: { type: 'input_text', text: outcome.text }, engine: outcome.engine, cacheHit: outcome.cacheHit }
  }

  async function convertBody(body, { signal } = {}) {
    const counts = { converted: 0, cacheHits: 0, failed: 0, skipped: 0 }
    if (mode === 'off' || !body || typeof body !== 'object' || !Array.isArray(body.input)) {
      return { body, changed: false, ...counts }
    }
    const keepNames = new Set()
    let nextInput = null
    try {
      for (let i = 0; i < body.input.length; i++) {
        const item = body.input[i]
        // Only rewrite message items (user/checkpoint attachments); leave tool output items intact.
        if (!isMessageItem(item) || !Array.isArray(item.content)) continue
        let nextContent = null
        for (let j = 0; j < item.content.length; j++) {
          const block = item.content[j]
          if (!block || typeof block !== 'object') continue
          if (block.type !== 'input_image' && block.type !== 'input_audio' && block.type !== 'input_video' && block.type !== 'input_file') continue
          const result = await convertBlock(block, signal, keepNames)
          if (!result) continue
          if (result.status === 'skipped') {
            counts.skipped++
            stats.skipped++
          } else if (result.status === 'failed') {
            counts.failed++
            stats.failed++
          } else {
            counts.converted++
            stats.converted++
            if (result.cacheHit) {
              counts.cacheHits++
              stats.cacheHits++
            }
            stats.lastEngine = result.engine
            if (!nextContent) nextContent = item.content.slice()
            nextContent[j] = result.block
          }
        }
        if (nextContent) {
          if (!nextInput) nextInput = body.input.slice()
          nextInput[i] = { ...item, content: nextContent }
        }
      }
    } finally {
      if (mode === 'cache' && keepNames.size > 0) {
        try { pruneMediaCache(mediaCacheDir, keepNames, mediaCacheMaxFiles, mediaCacheMaxBytes) } catch { /* best-effort eviction */ }
      }
    }
    if (!nextInput) return { body, changed: false, ...counts }
    return { body: { ...body, input: nextInput }, changed: true, ...counts }
  }

  return { convertBody, stats }
}
