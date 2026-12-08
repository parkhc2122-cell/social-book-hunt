import { createHash, randomInt, randomUUID } from 'node:crypto';
import QRCode from 'qrcode';

const MAX_PLAYERS = 30;
const MAX_AGE = 24 * 60 * 60 * 1000;
const storageUrl = process.env.ROOM_STORAGE_URL;
const storageToken = process.env.ROOM_STORAGE_TOKEN;
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const hash = token => createHash('sha256').update(token).digest('hex');
const validToken = token => typeof token === 'string' && /^[a-zA-Z0-9-]{24,80}$/.test(token);
const pathFor = (code, file = 'room') => `social-book-hunt/${code}/${file}.json`;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function storage(body) {
  if (!storageUrl || !storageToken) throw new Error('Room storage is not configured');
  const response = await fetch(storageUrl, {
    method: 'POST',
    headers: { Authorization: `Bearer ${storageToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`Room storage request failed (${response.status})`);
  return response.json();
}

function read(path) {
  return storage({ action: 'read', path });
}

async function write(path, value, revision) {
  return (await storage({ action: 'update', path, value, revision })).saved;
}

function questionSet(body) {
  const { questions, settings } = body;
  if (!Array.isArray(questions) || !questions.length || questions.length > 200 || !settings) {
    fail(400, '문제와 게임 설정을 확인하세요.');
  }
  const { minimum, cooldown } = settings;
  if (!Number.isInteger(minimum) || minimum < 0 || !Number.isInteger(cooldown) || cooldown < 0 || cooldown > 30) {
    fail(400, '최소 점수와 재제출 시간을 확인하세요.');
  }
  const bank = questions.map(q => {
    if (typeof q?.word !== 'string' || !q.word.trim() || q.word.length > 80
      || !Array.isArray(q.pages) || !q.pages.length || q.pages.length > 100
      || q.pages.some(page => !Number.isInteger(page) || page < 1 || page > 9999)
      || !Number.isInteger(q.seconds) || q.seconds < 5 || q.seconds > 600
      || !Number.isInteger(q.max) || q.max < Math.max(1, minimum) || q.max > 100000
      || typeof q.explanation !== 'string' || q.explanation.length > 2000) {
      fail(400, '단어, 정답 페이지, 제한 시간, 점수를 확인하세요.');
    }
    return { word: q.word.trim(), pages: q.pages, seconds: q.seconds, max: q.max, explanation: q.explanation };
  });
  return {
    bank,
    settings: { minimum, cooldown, retry: settings.retry === true, lateJoin: settings.lateJoin === true, doubleLast: settings.doubleLast === true },
  };
}

function advance(room, now) {
  if (room.phase === 'countdown' && now >= room.start) room.phase = 'running';
  if (room.phase === 'running' && now >= room.end) room.phase = 'result';
}

function ranking(room) {
  const rows = room.players.map(p => ({
    id: p.id, name: p.name, score: p.score, correct: p.correct,
    avg: p.correct ? p.elapsedTotal / p.correct : null, fastest: p.fastest,
    last: p.answer?.points || 0,
  })).sort((a, b) => b.score - a.score || b.correct - a.correct
    || (a.avg ?? Infinity) - (b.avg ?? Infinity) || a.name.localeCompare(b.name, 'ko'));
  rows.forEach((p, index) => {
    const prior = rows[index - 1];
    p.rank = prior && p.score === prior.score && p.correct === prior.correct && p.avg === prior.avg ? prior.rank : index + 1;
    p.change = room.previous[p.id] == null ? null : room.previous[p.id] - p.rank;
  });
  return rows;
}

function view(room, now, player) {
  const q = room.question;
  const reveal = ['result', 'finished'].includes(room.phase);
  const answers = room.players.filter(p => p.answer);
  const correct = answers.filter(p => p.answer.correct);
  const rows = reveal ? ranking(room) : [];
  return {
    code: room.code, name: room.name, phase: room.phase, index: room.index,
    total: room.total, start: room.start, end: room.end, pausedAt: room.pausedAt,
    serverNow: now, settings: room.settings, count: room.players.length,
    submittedCount: answers.length, correctCount: correct.length,
    question: q && room.phase !== 'countdown' ? { word: q.word, seconds: q.seconds, max: q.max } : null,
    pages: reveal ? q?.pages || [] : [], explanation: reveal ? q?.explanation || '' : '',
    ranking: rows,
    first: reveal ? correct.sort((a, b) => a.answer.elapsed - b.answer.elapsed)[0]?.name : null,
    ...(player
      ? { me: { id: player.id, name: player.name, score: player.score, answer: player.answer, rank: rows.find(p => p.id === player.id)?.rank } }
      : { players: room.players.map(({ id, name }) => ({ id, name })) }),
  };
}

function authenticateHost(room, token) {
  if (!validToken(token) || hash(token) !== room.host) fail(403, '진행 권한을 확인하세요.');
}

function authenticatePlayer(room, id, token) {
  const player = room.players.find(p => p.id === id);
  if (!player || !validToken(token) || hash(token) !== player.token) fail(403, '참가 정보가 없습니다.');
  return player;
}

async function start(room, now) {
  if (!['lobby', 'result'].includes(room.phase) || !room.players.length) fail(409, '지금은 문제를 시작할 수 없습니다.');
  if (room.index + 1 >= room.total) {
    room.phase = 'finished';
    return;
  }
  const bank = await read(pathFor(room.code, 'questions'));
  if (!bank) fail(503, '문제를 불러오지 못했습니다.');
  room.previous = room.index < 0 ? {} : Object.fromEntries(ranking(room).map(p => [p.id, p.rank]));
  room.question = bank.value[++room.index];
  room.start = Math.max(now, Date.now()) + 3000;
  room.end = room.start + room.question.seconds * 1000;
  room.pausedTotal = 0;
  room.phase = 'countdown';
  for (const player of room.players) player.answer = null;
}

async function action(room, body, now) {
  authenticateHost(room, body.teacher);
  const active = ['countdown', 'running', 'paused'].includes(room.phase);
  switch (body.action) {
    case 'start': await start(room, now); break;
    case 'pause':
      if (room.phase !== 'running') fail(409, '진행 중인 문제만 일시정지할 수 있습니다.');
      room.pausedAt = now;
      room.phase = 'paused';
      break;
    case 'resume':
      if (room.phase !== 'paused') fail(409, '일시정지 중인 문제가 없습니다.');
      room.pausedTotal += now - room.pausedAt;
      room.end += now - room.pausedAt;
      room.pausedAt = null;
      room.phase = 'running';
      break;
    case 'endRound':
      if (!active) fail(409, '진행 중인 문제가 없습니다.');
      room.phase = 'result';
      room.pausedAt = null;
      break;
    case 'finish':
      room.phase = 'finished';
      room.pausedAt = null;
      break;
    case 'kick':
      if (room.phase !== 'lobby') fail(409, '대기실에서 참가자를 관리하세요.');
      room.players = room.players.filter(p => p.id !== body.id);
      break;
    case 'delete': return { deleted: true };
    default: fail(400, '알 수 없는 진행 요청입니다.');
  }
  return view(room, Date.now());
}

function join(room, name, token, now) {
  if (room.phase !== 'lobby' && (!room.settings.lateJoin || room.phase === 'finished')) {
    fail(409, '입장이 마감되었습니다.');
  }
  if (!name || name.length > 16) fail(400, '닉네임은 1~16자로 입력하세요.');
  if (room.players.length >= MAX_PLAYERS) fail(409, '학생 30명이 모두 입장했습니다.');
  if (room.players.some(p => p.name.toLowerCase() === name.toLowerCase())) fail(409, '이미 사용 중인 닉네임입니다.');
  const player = { id: randomUUID(), name, token: hash(token), score: 0, correct: 0, elapsedTotal: 0, fastest: null, answer: null };
  room.players.push(player);
  return { id: player.id, token, state: view(room, now, player) };
}

function submit(room, body, now) {
  const player = authenticatePlayer(room, body.id, body.token);
  if (room.phase !== 'running' || body.index !== room.index) fail(409, '현재 제출할 수 있는 문제가 없습니다.');
  if (!Number.isInteger(body.page) || body.page < 1 || body.page > 9999) fail(400, '페이지 번호를 확인하세요.');
  if (player.answer?.correct || (player.answer && !room.settings.retry)) return view(room, Date.now(), player);
  if (player.answer && now < player.answer.nextAt) fail(409, '잠시 뒤 다시 제출하세요.');
  const q = room.question;
  const elapsed = Math.max(0, now - room.start - room.pausedTotal);
  const correct = q.pages.includes(body.page);
  const { minimum, cooldown, doubleLast } = room.settings;
  const multiplier = doubleLast && room.index === room.total - 1 ? 2 : 1;
  const points = correct ? Math.round((minimum + (q.max - minimum) * (1 - elapsed / (q.seconds * 1000))) * multiplier) : 0;
  player.answer = { correct, points, elapsed, nextAt: now + cooldown * 1000 };
  if (correct) {
    player.score += points;
    player.correct++;
    player.elapsedTotal += elapsed;
    player.fastest = Math.min(player.fastest ?? elapsed, elapsed);
  }
  if (room.players.every(p => p.answer?.correct)) room.phase = 'result';
  return view(room, Date.now(), player);
}

async function create(body, now) {
  if (!validToken(body.teacher)) fail(400, '브라우저에서 새로고침한 뒤 다시 시도하세요.');
  const { bank, settings } = questionSet(body);
  for (let attempt = 0; attempt < 6; attempt++) {
    const code = String(randomInt(100000, 1000000));
    const room = {
      code, host: hash(body.teacher), createdAt: now,
      name: String(body.name || '사회책 탐험').trim().slice(0, 80) || '사회책 탐험',
      settings, total: bank.length, index: -1, phase: 'lobby', start: 0, end: 0,
      pausedAt: null, previous: {}, players: [], question: null,
    };
    const { saved } = await storage({
      action: 'create', roomPath: pathFor(code), room, questionsPath: pathFor(code, 'questions'), questions: bank,
    });
    if (saved) return view(room, Date.now());
  }
  fail(503, '게임방을 만들 수 없습니다. 잠시 후 다시 시도하세요.');
}

export default async function handler(req, res) {
  const receivedAt = Date.now();
  res.setHeader('Cache-Control', 'no-store');
  try {
    const { operation } = req.query;
    if (operation === 'info' && req.method === 'GET') return res.json({ online: Boolean(storageUrl && storageToken), qr: true });
    const isRead = ['state', 'qr'].includes(operation);
    if (req.method !== (isRead ? 'GET' : 'POST')) fail(405, '지원하지 않는 요청입니다.');
    const body = req.body ?? {};
    if (operation === 'create') return res.json(await create(body, receivedAt));
    const code = isRead ? req.query.room : body.room;
    if (!(operation === 'qr' && code == null) && (typeof code !== 'string' || !/^\d{6}$/.test(code))) {
      fail(400, '6자리 게임방 코드를 확인하세요.');
    }
    if (operation === 'qr') {
      const host = req.headers.host;
      if (!host || !/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(host)) fail(400, '사이트 주소를 확인하세요.');
      const scheme = req.headers['x-forwarded-proto'] === 'http' ? 'http' : 'https';
      const joinUrl = `${scheme}://${host}/join${code ? `?room=${code}` : ''}`;
      const png = await QRCode.toBuffer(joinUrl, { width: 320, margin: 4 });
      res.setHeader('Content-Type', 'image/png');
      return res.end(png);
    }
    const path = pathFor(code);
    const joinToken = operation === 'join' ? randomUUID() : null;
    for (let attempt = 0; attempt < 42; attempt++) {
      const entry = await read(path);
      if (!entry || entry.value.deleted || receivedAt - entry.value.createdAt >= MAX_AGE) fail(404, '게임방을 찾을 수 없습니다.');
      const room = entry.value;
      advance(room, receivedAt);
      if (operation === 'state') {
        const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
        if (req.query.role === 'teacher') {
          authenticateHost(room, token);
          return res.json(view(room, Date.now()));
        }
        return res.json(view(room, Date.now(), authenticatePlayer(room, req.query.id, token)));
      }
      let result;
      if (operation === 'join') result = join(room, typeof body.name === 'string' ? body.name.trim() : '', joinToken, receivedAt);
      else if (operation === 'submit') result = submit(room, body, receivedAt);
      else if (operation === 'action') result = await action(room, body, receivedAt);
      else fail(404, '지원하지 않는 주소입니다.');
      if (await write(path, result.deleted ? { deleted: true } : room, entry.revision)) return res.json(result);
      await delay(20 + Math.random() * Math.min(180, 20 * (attempt + 1)));
    }
    fail(503, '접속이 몰렸습니다. 잠시 후 다시 시도하세요.');
  } catch (error) {
    if (!error.status) console.error(error.name, error.message);
    return res.status(error.status || 500).json({ error: error.status ? error.message : '서버에서 요청을 처리하지 못했습니다.' });
  }
}
