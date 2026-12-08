import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const base = 'https://social-book-hunt.vercel.app';

async function request(path, { data, token } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (data) headers['Content-Type'] = 'application/json';
  const response = await fetch(new URL(path, base), {
    method: data ? 'POST' : 'GET',
    headers,
    body: data ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(path.split('?')[0] + ' returned HTTP ' + response.status);
  return response;
}

async function json(path, options) {
  return (await request(path, options)).json();
}

async function check() {
  assert.equal((await json('/api/info')).online, true, 'Live mode is unavailable');
  const teacher = randomUUID();
  const created = await json('/api/create', { data: {
    teacher,
    name: '자동 점검',
    questions: [{ word: '점검', pages: [24], seconds: 60, max: 1000, explanation: '' }],
    settings: { minimum: 200, cooldown: 3, retry: true },
  } });
  const room = created.code;
  assert.match(room, /^\d{6}$/);
  try {
    const qr = await request('/api/qr?room=' + room);
    assert.match(qr.headers.get('content-type') ?? '', /^image\/png/);
    const png = new Uint8Array(await qr.arrayBuffer());
    assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    await (await request('/join?room=' + room)).arrayBuffer();
    const player = await json('/api/join', { data: { room, name: '점검 참가자' } });
    const start = await json('/api/action', { data: { room, teacher, action: 'start' } });
    await sleep(Math.max(0, start.start - start.serverNow) + 300);
    const state = await json('/api/state?' + new URLSearchParams({ room, role: 'student', id: player.id }), { token: player.token });
    assert.equal(state.phase, 'running');
    assert.equal(state.me.id, player.id);
    const result = await json('/api/submit', { data: { room, id: player.id, token: player.token, index: state.index, page: 24 } });
    assert.equal(result.me.answer.correct, true);
    assert.equal(result.ranking.length, 1);
  } finally {
    await json('/api/action', { data: { room, teacher, action: 'delete' } });
  }
}

for (let attempt = 1; attempt <= 2; attempt++) {
  try {
    await check();
    console.log('Room creation, QR, join, reconnect, and answer submission passed.');
    break;
  } catch (error) {
    if (attempt === 2) throw error;
    console.warn('First live check failed:', error.message);
    await sleep(5000);
  }
}
