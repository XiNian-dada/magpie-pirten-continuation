#!/usr/bin/env node
/** Standalone loopback relay CLI for continuing Pirten Responses conversations past 100 calls. */
import { createRelay } from '../lib/relay.mjs'
import { createMediaConverter } from '../lib/media.mjs'

const VISION_MODES = new Set(['off', 'cache', 'ocr', 'magpie', 'auto'])

function usage() {
  return `Usage:
  pirten-relay start [options]
  pirten-relay status [--port <n>]
  pirten-relay --help

Start options:
  --upstream <url>          Upstream base URL (env PIRTEN_UPSTREAM_BASE, default https://free.pirten.com/v1)
  --port <n>                Loopback port to listen on (env PIRTEN_RELAY_PORT, default 18886)
  --rotate-every <n>        Rotate session alias before request N+1 (env PIRTEN_ROTATE_EVERY, default 90)
  --state <path>            Session state JSON path (env PIRTEN_STATE_FILE)
  --vision <mode>           off | cache | ocr | magpie | auto (env PIRTEN_VISION_MODE, default cache)
  --timeout-ms <n>          Upstream request timeout in ms
  --max-body-bytes <n>      Max incoming request body size in bytes
  --max-image-bytes <n>     Max decoded inline image size in bytes
  --max-media-bytes <n>     Max decoded inline audio/video/file size in bytes
  --media-cache-dir <path>  Directory for cached media files in cache mode
  --magpie-bin <path>       Path to magpie CLI binary (env PIRTEN_MAGPIE_BIN)
  --ocr-cache-dir <path>    Directory for cached local OCR helper binary
`
}

function parseIntFlag(name, raw, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`)
  }
  return n
}

function parseFlags(argv, allowed) {
  const result = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!allowed.has(arg)) throw new Error(`unknown argument: ${arg}`)
    if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`)
    const value = argv[i + 1]
    if (value === '' || value.startsWith('--')) throw new Error(`missing value for ${arg}`)
    result[arg] = value
    i++
  }
  return result
}

const nonemptyEnv = (name) => {
  const val = process.env[name]
  return typeof val === 'string' && val.trim() ? val.trim() : undefined
}

async function runStatus(args) {
  const flags = parseFlags(args, new Set(['--port']))
  const rawPort = flags['--port'] ?? nonemptyEnv('PIRTEN_RELAY_PORT') ?? '18886'
  const port = parseIntFlag('--port', String(rawPort), 1, 65535)
  const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5000) })
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`relay health check failed (${response.status}): ${text}`)
  }
  process.stdout.write(`${JSON.stringify(JSON.parse(text), null, 2)}\n`)
}

async function runStart(args) {
  const flags = parseFlags(args, new Set([
    '--upstream', '--port', '--rotate-every', '--state', '--vision',
    '--timeout-ms', '--max-body-bytes', '--max-image-bytes', '--max-media-bytes', '--media-cache-dir', '--magpie-bin', '--ocr-cache-dir',
  ]))
  const upstreamBase = flags['--upstream'] ?? nonemptyEnv('PIRTEN_UPSTREAM_BASE') ?? 'https://free.pirten.com/v1'
  const port = parseIntFlag('--port', String(flags['--port'] ?? nonemptyEnv('PIRTEN_RELAY_PORT') ?? '18886'), 1, 65535)
  const rotateEvery = parseIntFlag('--rotate-every', String(flags['--rotate-every'] ?? nonemptyEnv('PIRTEN_ROTATE_EVERY') ?? '90'), 1, 99)
  const visionMode = flags['--vision'] ?? nonemptyEnv('PIRTEN_VISION_MODE') ?? 'cache'
  if (!VISION_MODES.has(visionMode)) {
    throw new Error(`--vision must be one of: ${Array.from(VISION_MODES).join(', ')}`)
  }
  const relayOptions = {
    upstreamBase,
    port,
    rotateEvery,
  }
  const stateFile = flags['--state'] ?? nonemptyEnv('PIRTEN_STATE_FILE')
  if (stateFile !== undefined) relayOptions.stateFile = stateFile
  if (flags['--timeout-ms'] !== undefined) relayOptions.timeoutMs = parseIntFlag('--timeout-ms', flags['--timeout-ms'], 1)
  if (flags['--max-body-bytes'] !== undefined) relayOptions.maxBodyBytes = parseIntFlag('--max-body-bytes', flags['--max-body-bytes'], 1)

  const mediaOptions = { mode: visionMode }
  if (flags['--max-image-bytes'] !== undefined) mediaOptions.maxImageBytes = parseIntFlag('--max-image-bytes', flags['--max-image-bytes'], 1)
  if (flags['--max-media-bytes'] !== undefined) mediaOptions.maxMediaBytes = parseIntFlag('--max-media-bytes', flags['--max-media-bytes'], 1)
  if (flags['--media-cache-dir'] !== undefined) mediaOptions.mediaCacheDir = flags['--media-cache-dir']
  const magpieBin = flags['--magpie-bin'] ?? nonemptyEnv('PIRTEN_MAGPIE_BIN')
  if (magpieBin !== undefined) mediaOptions.magpieBin = magpieBin
  if (flags['--ocr-cache-dir'] !== undefined) mediaOptions.cacheDir = flags['--ocr-cache-dir']

  const mediaConverter = createMediaConverter(mediaOptions)
  const relay = createRelay({ ...relayOptions, mediaConverter })
  const address = await relay.start()
  const upstreamUrl = new URL(upstreamBase)
  let logPath = upstreamUrl.pathname.replace(/\/+$/, '')
  if (logPath.endsWith('/responses')) logPath = logPath.slice(0, -'/responses'.length)
  process.stdout.write(`pirten-relay listening on http://127.0.0.1:${address.port} -> ${upstreamUrl.origin}${logPath || '/v1'}/responses (rotateEvery=${rotateEvery}, vision=${visionMode})\n`)

  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    try { await relay.close() } finally { process.exit(0) }
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

async function main() {
  const argv = process.argv.slice(2)
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    process.stdout.write(usage())
    return
  }
  const command = argv.length === 0 || argv[0].startsWith('--') ? 'start' : argv[0]
  const rest = argv.length === 0 || argv[0].startsWith('--') ? argv : argv.slice(1)
  if (rest.includes('--help') || rest.includes('-h')) {
    process.stdout.write(usage())
    return
  }
  if (command === 'start') await runStart(rest)
  else if (command === 'status') await runStatus(rest)
  else throw new Error(`unknown command: ${command}`)
}

main().catch(error => {
  process.stderr.write(`pirten-relay error: ${error.message}\n`)
  process.exitCode = 1
})
