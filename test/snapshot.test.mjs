import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSnapshot, writeDataScriptAtomic } from '../lib/status-snapshot.mjs'

test('buildSnapshot redacts secrets, full hashes, aliases, and raw session IDs', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pirten-snap-'))
  try {
    const stateFile = join(dir, 'sessions.json')
    const mediaDir = join(dir, 'media')
    const usageFile = join(dir, 'usage.jsonl')
    const providersFile = join(dir, 'providers.json')
    const fullHash = 'a'.repeat(64)
    const alias = '11111111-2222-3333-4444-555555555555'
    await writeFile(stateFile, JSON.stringify({
      version: 1,
      sessions: { [fullHash]: { alias, count: 85 } },
    }))
    const { mkdir } = await import('node:fs/promises')
    await mkdir(mediaDir, { recursive: true })
    await writeFile(join(mediaDir, `${'b'.repeat(64)}.mp4`), Buffer.alloc(2048))
    await writeFile(join(mediaDir, `${'c'.repeat(64)}.mp3`), Buffer.alloc(1024))
    await writeFile(usageFile, [
      JSON.stringify({ provider: 'pirten', t: '2026-12-25T12:44:20+08:00', status: 400, err: 'Pirten: 本站只收文本', session: 'raw-session-secret', up_parts: { images: 407124 }, ms: 120 }),
      JSON.stringify({ provider: 'pirten', t: '2026-12-25T20:39:01+08:00', status: 400, err: 'Pirten: 当前会话已达 100 轮上限，请新开会话继续', session: 'raw-session-3', ms: 90 }),
      JSON.stringify({ provider: 'pirten', t: '2026-12-26T05:48:23+08:00', status: 400, err: 'Pirten: 当前会话上下文已接近 250K 上限，请直接新开一个会话继续', session: 'raw-session-4', ms: 80 }),
      JSON.stringify({ provider: 'pirten-2', t: '2026-12-26T10:00:00+08:00', status: 400, err: 'Pirten: 本会话已检测到疑似真实密钥或敏感违规内容，后续请求已自动中止', session: 'raw-session-5', ms: 70 }),
      JSON.stringify({ provider: 'pirten', t: '2026-12-25T12:55:46+08:00', status: 200, session: 'raw-session-2', up_parts: { images: 1308327 }, ms: 2500 }),
      JSON.stringify({ provider: 'other', t: '2026-12-25T12:56:00+08:00', status: 500, err: 'should ignore' }),
    ].join('\n'))
    await writeFile(providersFile, JSON.stringify({
      providers: [{ id: 'pirten', key: 'sk-SUPERSECRETKEY', responses: 'http://127.0.0.1:18886/v1' }],
    }))
    const snap = buildSnapshot({
      relayStatus: { ready: true, port: 18886, requests: 12, rotations: 1, retries: 0 },
      recentEvents: [{ time: '2026-12-25T12:55:46Z', status: 200, category: 'ok', rotated: false, retried: false, imagesConverted: 1, imagesFailed: 0, ms: 50 }],
      config: { triggerTurns: 90, maxRetainedTurns: 14, rotateEvery: 90, port: 18886, visionMode: 'cache' },
      stateFile, mediaCacheDir: mediaDir, usageFile, providersFile,
    })
    const serialized = JSON.stringify(snap)
    assert.equal(serialized.includes(fullHash), false)
    assert.equal(serialized.includes(alias), false)
    assert.equal(serialized.includes('sk-SUPERSECRETKEY'), false)
    assert.equal(serialized.includes('raw-session-secret'), false)
    assert.equal(snap.routing.routedToRelay, true)
    assert.equal(snap.sessions.maxCount, 85)
    assert.equal(snap.sessions.items[0].idShort, 'aaaaaaaa')
    assert.equal(snap.sessions.items[0].state, 'near')
    assert.equal(snap.usage.counts.total, 5)
    assert.equal(snap.usage.counts.imageBlocked, 1)
    assert.equal(snap.usage.counts.session100, 1)
    assert.equal(snap.usage.counts.context250k, 1)
    assert.equal(snap.usage.counts.sensitiveBlocked, 1)
    assert.equal(snap.usage.counts.ok, 1)
    assert.equal(snap.mediaCache.count, 2)
    assert.equal(snap.mediaCache.totalKB, 3)
    assert.equal(snap.relay.cancelled, 0)

    const dataPath = join(dir, 'page', 'data.js')
    writeDataScriptAtomic(dataPath, { ...snap, note: '</script><script>alert(1)</script>' })
    const raw = await readFile(dataPath, 'utf8')
    assert.equal(raw.includes('</script>'), false)
    assert.match(raw, /\\u003c\/script>/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
