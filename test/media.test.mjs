import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { createMediaConverter, extractInlineImage, extractInlineMedia } from '../lib/media.mjs'

const execFileAsync = promisify(execFile)
const TINY_PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const TINY_PNG_URL = `data:image/png;base64,${TINY_PNG_BYTES.toString('base64')}`

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

test('invalid mode throws RangeError and mode off returns unchanged', async () => {
  assert.throws(() => createMediaConverter({ mode: 'bogus' }), RangeError)
  let called = 0
  const converter = createMediaConverter({
    mode: 'off',
    runOcr: async () => { called++; return { engine: 'fake', text: 'x' } },
  })
  const body = { input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: TINY_PNG_URL }] }] }
  const result = await converter.convertBody(body)
  assert.equal(result.changed, false)
  assert.equal(result.body, body)
  assert.equal(called, 0)
})

test('extractInlineImage validates MIME allowlist, base64 syntax, emptiness and maxBytes', () => {
  for (const [mime, ext] of [
    ['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/jpg', '.jpg'],
    ['image/webp', '.webp'], ['image/gif', '.gif'], ['image/bmp', '.bmp'], ['image/tiff', '.tiff'],
  ]) {
    const raw = Buffer.from('fake-bytes-123')
    const url = `data:${mime.toUpperCase()};BASE64,${raw.toString('base64').slice(0, 6)}\n ${raw.toString('base64').slice(6)}`
    const parsed = extractInlineImage(url, 64)
    assert.ok(parsed)
    assert.equal(parsed.mime, mime)
    assert.equal(parsed.ext, ext)
    assert.deepEqual(parsed.bytes, raw)
  }
  assert.equal(extractInlineImage('https://example.invalid/a.png'), null)
  assert.equal(extractInlineImage('data:image/svg+xml;base64,PHN2Zz48L3N2Zz4='), null)
  assert.equal(extractInlineImage('data:text/plain;base64,SGVsbG8='), null)
  assert.equal(extractInlineImage('data:image/png;base64,'), null)
  assert.equal(extractInlineImage('data:image/png;base64,%%%'), null)
  assert.equal(extractInlineImage('data:image/png;base64,YQ=A'), null)
  assert.equal(extractInlineImage(TINY_PNG_URL, 4), null)
})

test('cache mode persists inline user images with 0600 mode, deduplicates, prunes, and leaves tool outputs untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-media-cache-'))
  try {
    const converter = createMediaConverter({ mode: 'cache', mediaCacheDir: dir, mediaCacheMaxFiles: 2 })
    const secondPng = Buffer.concat([TINY_PNG_BYTES, Buffer.from('second')])
    const thirdPng = Buffer.concat([TINY_PNG_BYTES, Buffer.from('third')])
    const body = deepFreeze({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: '<pirten-continuation-checkpoint>' },
            { type: 'input_image', image_url: TINY_PNG_URL },
            { type: 'input_image', image_url: 'https://example.invalid/remote.png' },
            { type: 'input_image', file_id: 'file-123' },
          ],
        },
        {
          type: 'custom_tool_call_output',
          call_id: 'call_1',
          output: [
            { type: 'input_text', text: 'image result' },
            { type: 'input_image', image_url: TINY_PNG_URL },
          ],
        },
      ],
    })
    const first = await converter.convertBody(body)
    assert.equal(first.changed, true)
    assert.equal(first.converted, 1)
    assert.equal(first.cacheHits, 0)
    assert.equal(first.skipped, 2)
    assert.equal(first.body.input[0].content.length, 4)
    assert.equal(first.body.input[0].content[1].type, 'input_text')
    assert.match(first.body.input[0].content[1].text, /view_image/)
    assert.deepEqual(first.body.input[0].content[2], body.input[0].content[2])
    assert.deepEqual(first.body.input[0].content[3], body.input[0].content[3])
    assert.deepEqual(first.body.input[1], body.input[1], 'custom_tool_call_output must remain intact')

    const match = first.body.input[0].content[1].text.match(/：(\/[^（]+)（/)
    assert.ok(match, 'replacement text must include cached file path')
    const cachedPath = match[1]
    assert.deepEqual(await readFile(cachedPath), TINY_PNG_BYTES)
    assert.equal((await stat(cachedPath)).mode & 0o777, 0o600)
    assert.equal((await stat(dir)).mode & 0o777, 0o700)

    const repeat = await converter.convertBody(body)
    assert.equal(repeat.cacheHits, 1)
    assert.equal(repeat.body.input[0].content[1].text, first.body.input[0].content[1].text)

    await converter.convertBody({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${secondPng.toString('base64')}` }] }],
    })
    await converter.convertBody({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${thirdPng.toString('base64')}` }] }],
    })
    const remaining = (await readdir(dir)).filter(name => !name.startsWith('.'))
    assert.equal(remaining.length, 2, 'cache pruning must cap stored files')
    assert.equal(converter.stats.lastEngine, 'cache')
    assert.equal(JSON.stringify(converter.stats).includes(TINY_PNG_URL), false)

    // Single request with > maxFiles images must NOT self-evict its own earlier images.
    const multiImgs = [0, 1, 2].map(i => Buffer.concat([TINY_PNG_BYTES, Buffer.from(`batch-${i}`)]))
    const multiBody = {
      input: [{
        type: 'message', role: 'user',
        content: multiImgs.map(b => ({ type: 'input_image', image_url: `data:image/png;base64,${b.toString('base64')}` })),
      }],
    }
    const multiRes = await converter.convertBody(multiBody)
    assert.equal(multiRes.converted, 3)
    for (const block of multiRes.body.input[0].content) {
      const m = block.text.match(/：(\/[^（]+)（/)
      assert.ok(m && existsSync(m[1]), 'every image in the same request must remain on disk')
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ocr mode caches per image, handles empty text honestly, and preserves content slot count', async () => {
  let runs = 0
  const converter = createMediaConverter({
    mode: 'ocr',
    cacheSize: 1,
    runOcr: async (filePath) => {
      runs++
      const bytes = await readFile(filePath)
      assert.equal((await stat(filePath)).mode & 0o777, 0o600)
      return bytes.length === TINY_PNG_BYTES.length
        ? { engine: 'fake-ocr', text: 'CPU 100.0%' }
        : { engine: 'fake-ocr', text: '   ' }
    },
  })
  const other = `data:image/png;base64,${Buffer.concat([TINY_PNG_BYTES, Buffer.from('empty')]).toString('base64')}`
  const body = { input: [{ role: 'user', content: [{ type: 'input_image', image_url: TINY_PNG_URL }] }] }
  const r1 = await converter.convertBody(body)
  const r2 = await converter.convertBody(body)
  assert.equal(r1.converted, 1)
  assert.equal(r1.cacheHits, 0)
  assert.equal(r2.cacheHits, 1)
  assert.equal(runs, 1)
  assert.match(r1.body.input[0].content[0].text, /CPU 100\.0%/)
  assert.match(r1.body.input[0].content[0].text, /不包含版式\/颜色\/图形/)

  const r3 = await converter.convertBody({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: other }] }] })
  assert.match(r3.body.input[0].content[0].text, /未识别到可读文字/)
  // cacheSize is 1, so TINY_PNG_URL was evicted and must re-run
  const r4 = await converter.convertBody(body)
  assert.equal(r4.cacheHits, 0)
  assert.equal(runs, 3)
  assert.equal(JSON.stringify(converter.stats).includes('CPU 100.0%'), false)
})

test('recursion guard blocks pirten/* in magpie mode and falls back to OCR in auto mode', async () => {
  let visionCalls = 0
  let ocrCalls = 0
  const magpieOnly = createMediaConverter({
    mode: 'magpie',
    getMagpieVisionModel: async () => 'Pirten/gpt-6.3-astra',
    runMagpieVision: async () => { visionCalls++; return { model: 'Pirten/gpt-6.3-astra', text: 'nope' } },
  })
  const body = { input: [{ role: 'user', content: [{ type: 'input_image', image_url: TINY_PNG_URL }] }] }
  const blocked = await magpieOnly.convertBody(body)
  assert.equal(blocked.changed, false)
  assert.equal(blocked.failed, 1)
  assert.equal(visionCalls, 0)

  const auto = createMediaConverter({
    mode: 'auto',
    getMagpieVisionModel: async () => 'pirten/gpt-6.3-astra',
    runMagpieVision: async () => { visionCalls++; return { model: 'pirten/gpt-6.3-astra', text: 'nope' } },
    runOcr: async () => { ocrCalls++; return { engine: 'fake-ocr', text: 'fallback text' } },
  })
  const fellBack = await auto.convertBody(body)
  assert.equal(fellBack.changed, true)
  assert.equal(visionCalls, 0)
  assert.equal(ocrCalls, 1)
  assert.match(fellBack.body.input[0].content[0].text, /fallback text/)

  const groupBlocked = createMediaConverter({
    mode: 'magpie',
    getMagpieVisionModel: async () => 'group/mixed-models',
    runMagpieVision: async () => { visionCalls++; return { model: 'group/mixed-models', text: 'nope' } },
  })
  const g = await groupBlocked.convertBody(body)
  assert.equal(g.failed, 1)
  assert.equal(visionCalls, 0)
})

test('auto separates cache keys between magpie models and ocr, and magpie leaves failures intact', async () => {
  let currentModel = 'openai/gpt-vision-a'
  let visionCalls = 0
  const converter = createMediaConverter({
    mode: 'auto',
    getMagpieVisionModel: async () => currentModel,
    runMagpieVision: async (_file, { model }) => { visionCalls++; return { model, text: `desc from ${model}` } },
    runOcr: async () => ({ engine: 'fake-ocr', text: 'ocr fallback' }),
  })
  const body = { input: [{ role: 'user', content: [{ type: 'input_image', image_url: TINY_PNG_URL }] }] }
  const r1 = await converter.convertBody(body)
  assert.match(r1.body.input[0].content[0].text, /desc from openai\/gpt-vision-a/)
  currentModel = 'openai/gpt-vision-b'
  const r2 = await converter.convertBody(body)
  assert.equal(r2.cacheHits, 0)
  assert.equal(visionCalls, 2)
  assert.match(r2.body.input[0].content[0].text, /desc from openai\/gpt-vision-b/)

  const failing = createMediaConverter({
    mode: 'magpie',
    getMagpieVisionModel: async () => 'openai/gpt-vision-a',
    runMagpieVision: async () => { throw new Error('boom') },
  })
  const f = await failing.convertBody(body)
  assert.equal(f.changed, false)
  assert.equal(f.failed, 1)
  assert.equal(f.body, body)
})

test('abort signal propagates cleanly without swallowing', async () => {
  const controller = new AbortController()
  const converter = createMediaConverter({
    mode: 'ocr',
    runOcr: async () => {
      controller.abort()
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    },
  })
  const body = { input: [{ role: 'user', content: [{ type: 'input_image', image_url: TINY_PNG_URL }] }] }
  await assert.rejects(converter.convertBody(body, { signal: controller.signal }), { name: 'AbortError' })
})

test('real local Apple Vision OCR smoke test on rendered PNG', async (t) => {
  if (process.platform !== 'darwin' || !existsSync('/usr/bin/swiftc')) {
    t.skip('darwin swiftc not available')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'pirten-ocr-smoke-'))
  try {
    const pngPath = join(dir, 'hello.png')
    const cacheDir = join(dir, 'bin')
    const swiftGen = `
import AppKit
let size = NSSize(width: 480, height: 140)
let image = NSImage(size: size)
image.lockFocus()
NSColor.white.setFill()
NSRect(origin: .zero, size: size).fill()
let attrs: [NSAttributedString.Key: Any] = [
  .font: NSFont.boldSystemFont(ofSize: 64),
  .foregroundColor: NSColor.black
]
NSString(string: "PIRTEN42").draw(at: NSPoint(x: 40, y: 36), withAttributes: attrs)
image.unlockFocus()
guard let tiff = image.tiffRepresentation,
      let rep = NSBitmapImageRep(data: tiff),
      let png = rep.representation(using: .png, properties: [:]) else { exit(2) }
try png.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
`
    await execFileAsync('/usr/bin/swift', ['-e', swiftGen, pngPath], { timeout: 60000 })
    const bytes = await readFile(pngPath)
    const converter = createMediaConverter({ mode: 'ocr', cacheDir })
    const result = await converter.convertBody({
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: `data:image/png;base64,${bytes.toString('base64')}` }] }],
    })
    assert.equal(result.changed, true)
    assert.equal(result.converted, 1)
    assert.match(result.body.input[0].content[0].text, /PIRTEN42/)
    assert.equal(converter.stats.lastEngine, 'apple-vision')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cache mode persists inline audio, video, and files with strict allowlists and path-traversal safety', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-media-all-'))
  try {
    const audioBytes = Buffer.from('ID3-fake-mp3-bytes')
    const wavBytes = Buffer.from('RIFF-fake-wav-bytes')
    const videoBytes = Buffer.from('ftypmp4-fake-video')
    const pdfBytes = Buffer.from('%PDF-1.7-fake-doc')
    assert.equal(extractInlineMedia(`data:audio/mpeg;base64,${audioBytes.toString('base64')}`, 128, 'audio')?.ext, '.mp3')
    assert.equal(extractInlineMedia(`data:video/mp4;base64,${videoBytes.toString('base64')}`, 128, 'video')?.ext, '.mp4')
    assert.equal(extractInlineMedia(`data:application/pdf;base64,${pdfBytes.toString('base64')}`, 128, 'any')?.ext, '.pdf')
    assert.equal(extractInlineMedia('data:application/x-msdownload;base64,TVqQ', 128, 'any'), null)

    const converter = createMediaConverter({ mode: 'cache', mediaCacheDir: dir, maxMediaBytes: 1024 })
    const body = deepFreeze({
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_audio', input_audio: { data: wavBytes.toString('base64'), format: 'wav' } },
            { type: 'input_audio', input_audio: { data: `data:audio/mpeg;base64,${audioBytes.toString('base64')}`, format: 'mp3' } },
            { type: 'input_video', video_url: `data:video/mp4;base64,${videoBytes.toString('base64')}` },
            { type: 'input_video', video_url: 'https://example.invalid/remote.mp4' },
            { type: 'input_file', filename: '../../etc/passwd.pdf', file_data: pdfBytes.toString('base64') },
            { type: 'input_file', filename: 'evil.exe', file_data: Buffer.from('MZ').toString('base64') },
            { type: 'input_file', file_id: 'file-remote-only' },
          ],
        },
        {
          type: 'custom_tool_call_output',
          call_id: 'c_media',
          output: [{ type: 'input_file', filename: 'tool.pdf', file_data: `data:application/pdf;base64,${pdfBytes.toString('base64')}` }],
        },
      ],
    })
    const res = await converter.convertBody(body)
    assert.equal(res.changed, true)
    assert.equal(res.converted, 4)
    assert.equal(res.skipped, 2)
    assert.equal(res.failed, 1)
    const c = res.body.input[0].content
    assert.equal(c.length, 7)
    assert.match(c[0].text, /\.wav/)
    assert.match(c[0].text, /whisper|转写/)
    assert.match(c[1].text, /\.mp3/)
    assert.match(c[2].text, /\.mp4/)
    assert.match(c[2].text, /ffmpeg/)
    assert.deepEqual(c[3], body.input[0].content[3], 'remote video URL must be skipped')
    assert.match(c[4].text, /\.pdf/)
    assert.equal(c[4].text.includes('../../etc/passwd.pdf'), false, 'display name must sanitize path separators')
    assert.deepEqual(c[5], body.input[0].content[5], 'disallowed file extension must fail closed')
    assert.deepEqual(c[6], body.input[0].content[6], 'file_id only must be skipped')
    assert.deepEqual(res.body.input[1], body.input[1], 'custom_tool_call_output must remain untouched')

    const files = (await readdir(dir)).filter(n => !n.startsWith('.'))
    assert.equal(files.length, 4)
    for (const f of files) {
      assert.match(f, /^[a-f0-9]{64}\.(wav|mp3|mp4|pdf)$/)
      assert.equal((await stat(join(dir, f))).mode & 0o777, 0o600)
    }
    const pdfPath = c[4].text.match(/：(\/[^（]+)（/)[1]
    assert.deepEqual(await readFile(pdfPath), pdfBytes)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
