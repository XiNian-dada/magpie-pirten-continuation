import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import http from 'node:http'
import { createRelay } from '../lib/relay.mjs'

const execFileAsync = promisify(execFile)
const CLI_PATH = fileURLToPath(new URL('../bin/pirten-relay.mjs', import.meta.url))

async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  return server.address().port
}

async function close(server) {
  if (server.listening) await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.() })
}

async function fixture(handler, options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-relay-'))
  const upstream = http.createServer(handler)
  const upstreamPort = await listen(upstream)
  const relay = createRelay({ upstreamBase: 'http://127.0.0.1:' + upstreamPort + '/v1', stateFile: join(dir, 'state.json'), port: 0, ...options })
  const address = await relay.start()
  return { dir, relay, upstream, base: 'http://127.0.0.1:' + address.port, async dispose() { await relay.close(); await close(upstream); await rm(dir, { recursive: true, force: true }) } }
}

function response(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(value))
}

test('binds only loopback and serves a redacted health snapshot', async () => {
  const f = await fixture((_req, res) => response(res, 200, { ok: true }))
  try {
    assert.equal(f.relay.server.address().address, '127.0.0.1')
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.ready, true)
    assert.equal(health.port, f.relay.status.port)
    assert.equal(JSON.stringify(health).includes('sessions.json'), false)
    assert.equal((await fetch(f.base + '/v1/other').then(r => r.status)), 404)
  } finally { await f.dispose() }
})

test('rejects browser origins, missing authorization and incomplete chained history before upstream', async () => {
  let calls = 0
  const f = await fixture((_req, res) => { calls++; response(res, 200, { ok: true }) })
  const body = JSON.stringify({ model: 'pirten/gpt-6.3-astra', input: [{ role: 'user', content: 'hi' }] })
  try {
    assert.equal((await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', origin: 'https://page.invalid' }, body })).status, 403)
    assert.equal((await fetch(f.base + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json', 'x-session-id': 'sid' }, body })).status, 401)
    const chain = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' }, body: JSON.stringify({ ...JSON.parse(body), previous_response_id: 'resp_1' }) })
    assert.equal(chain.status, 409)
    assert.match((await chain.json()).error.message, /complete input history/)
    assert.equal(calls, 0)
  } finally { await f.dispose() }
})

test('proxies streamed response, authorization and non-hop headers with a rewritten alias', async () => {
  let seen
  const f = await fixture((req, res) => {
    seen = { auth: req.headers.authorization, custom: req.headers['x-org-id'], session: req.headers['x-session-id'], body: '' }
    req.setEncoding('utf8'); req.on('data', c => { seen.body += c }); req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-upstream': 'ok', connection: 'close' })
      res.write('data: {"part":1}\n\n'); res.end('data: [DONE]\n\n')
    })
  })
  try {
    const original = { model: 'gpt-6.3-astra', input: [{ role: 'user', content: 'hello' }], prompt_cache_key: 'private-session' }
    const r = await fetch(f.base + '/v1/responses?stream=true', { method: 'POST', headers: { authorization: 'Bearer secret', 'x-org-id': 'team-a', 'x-client-request-id': 'request-1', 'content-type': 'application/json' }, body: JSON.stringify(original) })
    const reply = await r.text()
    assert.equal(r.status, 200)
    assert.match(reply, /\[DONE\]/)
    assert.equal(r.headers.get('x-upstream'), 'ok')
    assert.equal(seen.auth, 'Bearer secret')
    assert.equal(seen.custom, 'team-a')
    const forwarded = JSON.parse(seen.body)
    assert.equal(forwarded.prompt_cache_key, seen.session)
    assert.notEqual(forwarded.prompt_cache_key, original.prompt_cache_key)
  } finally { await f.dispose() }
})

test('reserves counts and rotates before request rotateEvery+1', async () => {
  const seen = []
  const f = await fixture((req, res) => { seen.push(req.headers['x-session-id']); response(res, 200, { ok: true }) }, { rotateEvery: 2 })
  try {
    for (let i = 0; i < 3; i++) {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'same-conversation', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: [] }) })
      assert.equal(r.status, 200)
    }
    assert.equal(seen.length, 3)
    assert.equal(seen[0], seen[1])
    assert.notEqual(seen[1], seen[2])
    const raw = await readFile(f.relay.stateFile, 'utf8')
    assert.equal(raw.includes('same-conversation'), false)
    const state = JSON.parse(raw)
    assert.deepEqual(Object.keys(Object.values(state.sessions)[0]).sort(), ['alias', 'count'])
    assert.equal(Object.values(state.sessions)[0].count, 1)
    assert.equal((await stat(f.relay.stateFile)).mode & 0o777, 0o600)
    assert.equal(f.relay.status.rotations, 1)
  } finally { await f.dispose() }
})

test('retries only Pirten accumulated 100-call rejection with a fresh alias', async () => {
  const seen = []
  const f = await fixture((req, res) => {
    seen.push(req.headers['x-session-id'])
    if (seen.length === 1) response(res, 400, { error: { message: 'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）' } })
    else response(res, 200, { ok: true })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'old-upstream-session', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'full history' }] }) })
    assert.equal(r.status, 200)
    assert.deepEqual(await r.json(), { ok: true })
    assert.equal(seen.length, 2)
    assert.notEqual(seen[0], seen[1])
    assert.equal(f.relay.status.retries, 1)
  } finally { await f.dispose() }
})

test('does not retry unrelated errors, including 429', async () => {
  for (const status of [400, 403, 429]) {
    let calls = 0
    const f = await fixture((_req, res) => { calls++; response(res, status, { error: { message: 'other upstream rejection' } }) })
    try {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' }, body: JSON.stringify({ input: [{ role: 'user', content: 'x' }] }) })
      assert.equal(r.status, status)
      assert.equal(calls, 1)
    } finally { await f.dispose() }
  }
})

test('corrupt persistent state fails closed without replacing the original', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-state-'))
  const stateFile = join(dir, 'state.json')
  const original = '{broken-json'
  await writeFile(stateFile, original, { mode: 0o600 })
  const upstream = http.createServer((_req, res) => response(res, 200, { ok: true }))
  const port = await listen(upstream)
  const relay = createRelay({ upstreamBase: 'http://127.0.0.1:' + port + '/v1', stateFile, port: 0 })
  try {
    await assert.rejects(relay.start(), /JSON|property|parse/i)
    assert.equal(await readFile(stateFile, 'utf8'), original)
  } finally { await relay.close(); await close(upstream); await rm(dir, { recursive: true, force: true }) }
})

test('mediaConverter runs once before retry, preserves alias rewrite, and reports redacted counts', async () => {
  let convertCalls = 0
  let upstreamCalls = 0
  const seenBodies = []
  const seenSessions = []
  const mediaConverter = {
    async convertBody(body) {
      convertCalls++
      return {
        body: { ...body, input: [{ role: 'user', content: [{ type: 'input_text', text: 'cached path' }] }] },
        changed: true,
        converted: 1,
        cacheHits: 0,
        failed: 0,
        skipped: 1,
      }
    },
  }
  const f = await fixture((req, res) => {
    upstreamCalls++
    seenSessions.push(req.headers['x-session-id'])
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seenBodies.push(JSON.parse(raw))
      if (upstreamCalls === 1) response(res, 400, { error: { message: 'Pirten: 本会话累计调用已达 100 次上限，请新开会话继续' } })
      else response(res, 200, { ok: true })
    })
  }, { mediaConverter })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', prompt_cache_key: 'orig', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }] }] }),
    })
    assert.equal(r.status, 200)
    assert.equal(convertCalls, 1)
    assert.equal(upstreamCalls, 2)
    assert.notEqual(seenSessions[0], seenSessions[1])
    assert.equal(seenBodies[0].prompt_cache_key, seenSessions[0])
    assert.equal(seenBodies[1].prompt_cache_key, seenSessions[1])
    assert.equal(seenBodies[0].input[0].content[0].text, 'cached path')
    const health = await fetch(f.base + '/health').then(res => res.json())
    assert.equal(health.imagesConverted, 1)
    assert.equal(health.imagesSkipped, 1)
    assert.equal(JSON.stringify(health).includes('cached path'), false)
  } finally { await f.dispose() }
})

test('does not overwrite null or empty prompt_cache_key and rejects 409 before mediaConverter', async () => {
  let convertCalls = 0
  const seen = []
  const mediaConverter = {
    async convertBody(body) {
      convertCalls++
      return { body, changed: false, converted: 0, cacheHits: 0, failed: 0, skipped: 0 }
    },
  }
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => { seen.push(JSON.parse(raw)); response(res, 200, { ok: true }) })
  }, { mediaConverter })
  try {
    const chain = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', previous_response_id: 'prev', input: [] }),
    })
    assert.equal(chain.status, 409)
    assert.equal(convertCalls, 0)

    for (const val of [null, '']) {
      const r = await fetch(f.base + '/v1/responses', {
        method: 'POST',
        headers: { authorization: 'Bearer test', 'x-session-id': 's1', 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'm', prompt_cache_key: val, input: [] }),
      })
      assert.equal(r.status, 200)
    }
    assert.equal(seen[0].prompt_cache_key, null)
    assert.equal(seen[1].prompt_cache_key, '')
  } finally { await f.dispose() }
})

test('CLI supports --help and rejects unknown flags', async () => {
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, '--help'])
  assert.match(stdout, /pirten-relay start/)
  assert.match(stdout, /--vision/)
  await assert.rejects(execFileAsync(process.execPath, [CLI_PATH, 'start', '--bogus']), /unknown argument/)
})

test('does not retry non-limit 400 echoing the limit string and preserves x-client-request-id when x-session-id is set', async () => {
  let calls = 0
  let seenClientReqId
  const f = await fixture((req, res) => {
    calls++
    seenClientReqId = req.headers['x-client-request-id']
    response(res, 400, { error: { message: 'invalid field' }, echoed_prompt: '本会话累计调用已达 100 次上限' })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: {
        authorization: 'Bearer test',
        'x-session-id': 'real-session',
        'x-client-request-id': 'req-unique-1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: '本会话累计调用已达 100 次上限' }] }),
    })
    assert.equal(r.status, 400)
    assert.equal(calls, 1)
    assert.equal(seenClientReqId, 'req-unique-1')
  } finally { await f.dispose() }
})

test('client abort increments cancelled (499) without counting as failed', async () => {
  let upstreamStarted
  const startedPromise = new Promise(resolve => { upstreamStarted = resolve })
  const f = await fixture((_req, res) => {
    upstreamStarted()
    const timer = setTimeout(() => response(res, 200, { ok: true }), 5000)
    res.on('close', () => clearTimeout(timer))
  })
  try {
    const controller = new AbortController()
    const reqPromise = fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'cancel-sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [] }),
      signal: controller.signal,
    }).catch(() => null)
    await startedPromise
    controller.abort()
    await reqPromise
    await new Promise(resolve => setTimeout(resolve, 60))
    const health = await fetch(f.base + '/health').then(r => r.json())
    assert.equal(health.cancelled, 1)
    assert.equal(health.failed, 0)
    assert.equal(health.recentEvents[0].status, 499)
    assert.equal(health.recentEvents[0].category, 'cancelled')
  } finally { await f.dispose() }
})

test('rotates Codex thread, matching client-request-id, window-id, turn-metadata, and client_metadata while preserving installation_id', async () => {
  const seen = []
  const orig = '01a2b104-64ad-79f0-9f27-90d5a5fb1ec4'
  const origTurn = '01a2b104-1111-7000-8000-000000000001'
  const origRootTurn = '01a2b104-2222-7000-8000-000000000002'
  const installId = '90c12379-d93f-4173-8000-111111111111'
  const f = await fixture((req, res) => {
    let raw = ''
    req.setEncoding('utf8')
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(raw) })
      response(res, 200, { ok: true })
    })
  }, { rotateEvery: 1 })
  try {
    const turnMeta = JSON.stringify({
      installation_id: installId,
      session_id: orig,
      thread_id: orig,
      window_id: `${orig}:0`,
      context_window_id: `${orig}:0`,
      turn_id: origTurn,
      root_turn_id: origRootTurn,
      model: 'gpt-6.3-astra',
    })
    const payload = {
      model: 'gpt-6.3-astra',
      input: [{ role: 'user', content: 'hello' }],
      prompt_cache_key: orig,
      metadata: { session_id: orig, keep_tag: 'alpha' },
      client_metadata: {
        originator: 'codex_exec',
        session_id: orig,
        thread_id: orig,
        turn_id: origTurn,
        root_turn_id: origRootTurn,
        'x-codex-installation-id': installId,
        'x-codex-window-id': `${orig}:0`,
        'x-codex-turn-metadata': turnMeta,
      },
    }
    const headers = {
      authorization: 'Bearer test',
      'content-type': 'application/json',
      'session-id': orig,
      'thread-id': orig,
      'x-client-request-id': orig,
      'x-codex-window-id': `${orig}:0`,
      'x-codex-turn-metadata': turnMeta,
    }
    for (let i = 0; i < 2; i++) {
      const r = await fetch(f.base + '/v1/responses', { method: 'POST', headers, body: JSON.stringify(payload) })
      assert.equal(r.status, 200)
    }
    assert.equal(seen.length, 2)
    const [first, second] = seen
    const a1 = first.headers['x-session-id']
    const a2 = second.headers['x-session-id']
    assert.notEqual(a1, orig)
    assert.notEqual(a2, orig)
    assert.notEqual(a1, a2)
    for (const [reqSeen, alias] of [[first, a1], [second, a2]]) {
      assert.equal(reqSeen.headers['session-id'], alias)
      assert.equal(reqSeen.headers['thread-id'], alias)
      assert.equal(reqSeen.headers['x-client-request-id'], alias)
      assert.equal(reqSeen.headers['x-codex-window-id'], `${alias}:0`)
      assert.equal(reqSeen.body.prompt_cache_key, alias)
      assert.equal(reqSeen.body.metadata.session_id, alias)
      assert.equal(reqSeen.body.metadata.keep_tag, 'alpha')
      const hMeta = JSON.parse(reqSeen.headers['x-codex-turn-metadata'])
      assert.equal(hMeta.session_id, alias)
      assert.equal(hMeta.thread_id, alias)
      assert.equal(hMeta.window_id, `${alias}:0`)
      assert.equal(hMeta.context_window_id, `${alias}:0`)
      assert.equal(hMeta.installation_id, installId)
      assert.notEqual(hMeta.turn_id, origTurn)
      assert.notEqual(hMeta.root_turn_id, origRootTurn)
      const cMeta = reqSeen.body.client_metadata
      assert.equal(cMeta.originator, 'codex_exec')
      assert.equal(cMeta.session_id, alias)
      assert.equal(cMeta.thread_id, alias)
      assert.equal(cMeta['x-codex-installation-id'], installId)
      assert.equal(cMeta['x-codex-window-id'], `${alias}:0`)
      assert.equal(cMeta.turn_id, hMeta.turn_id)
      assert.equal(cMeta.root_turn_id, hMeta.root_turn_id)
      assert.deepEqual(JSON.parse(cMeta['x-codex-turn-metadata']), hMeta)
      assert.equal(JSON.stringify(reqSeen).includes(orig), false)
    }
    const h1 = JSON.parse(first.headers['x-codex-turn-metadata'])
    const h2 = JSON.parse(second.headers['x-codex-turn-metadata'])
    assert.notEqual(h1.turn_id, h2.turn_id)
    assert.notEqual(h1.root_turn_id, h2.root_turn_id)
  } finally { await f.dispose() }
})

test('retries new 100-turn and 250K context-limit rejections once with rotated session carriers', async () => {
  const cases = [
    { msg: 'Pirten: 当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）', category: 'session_100', succeedOnRetry: true },
    { msg: 'Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）', category: 'context_250k', succeedOnRetry: true },
    { msg: 'Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）', category: 'context_250k', succeedOnRetry: false },
  ]
  for (const tc of cases) {
    const seen = []
    const orig = '01a2ad62-64ad-79f0-9f27-90d5a5fb1ec4'
    const f = await fixture((req, res) => {
      seen.push({ session: req.headers['x-session-id'], thread: req.headers['thread-id'], clientReq: req.headers['x-client-request-id'] })
      if (seen.length === 1 || !tc.succeedOnRetry) response(res, 400, { error: { message: tc.msg, type: 'invalid_request_error' } })
      else response(res, 200, { ok: true })
    })
    try {
      const r = await fetch(f.base + '/v1/responses', {
        method: 'POST',
        headers: {
          authorization: 'Bearer test',
          'content-type': 'application/json',
          'session-id': orig,
          'thread-id': orig,
          'x-client-request-id': orig,
        },
        body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'full history' }] }),
      })
      assert.equal(seen.length, 2)
      assert.notEqual(seen[0].session, seen[1].session)
      assert.equal(seen[1].thread, seen[1].session)
      assert.equal(seen[1].clientReq, seen[1].session)
      assert.equal(f.relay.status.retries, 1)
      if (tc.succeedOnRetry) {
        assert.equal(r.status, 200)
      } else {
        assert.equal(r.status, 400)
        const health = await fetch(f.base + '/health').then(res => res.json())
        assert.equal(health.recentEvents[0].category, tc.category)
      }
    } finally { await f.dispose() }
  }
})

test('does not retry sensitive-content 400 and records category as sensitive_blocked', async () => {
  let calls = 0
  const f = await fixture((_req, res) => {
    calls++
    response(res, 400, { error: { message: 'Pirten: 本会话已检测到疑似真实密钥或敏感违规内容，后续请求已自动中止' } })
  })
  try {
    const r = await fetch(f.base + '/v1/responses', {
      method: 'POST',
      headers: { authorization: 'Bearer test', 'x-session-id': 'sid', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(r.status, 400)
    assert.equal(calls, 1)
    const health = await fetch(f.base + '/health').then(res => res.json())
    assert.equal(health.retries, 0)
    assert.equal(health.recentEvents[0].category, 'sensitive_blocked')
  } finally { await f.dispose() }
})
