import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { prepare, splitText } from '../src/rag/prepare.js';
import { validateAnswer, NO_EVIDENCE } from '../src/rag/answer.js';
import { RagService } from '../src/rag/service.js';

const fixture = JSON.parse(fs.readFileSync(new URL('../../examples/demo-telegram.json', import.meta.url), 'utf8'));
const user = { id: 'alice' }, other = { id: 'bob' };
const models = { embedding: 'mock', llm: 'mock', threshold: .45, topK: 6 };

function setup(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = [], collections = new Map();
  const hub = { toUser(id, type, job) { events.push({ id, type, job }); } };
  const api = {
    async embed(input) { return input.map(() => [1, 0]); },
    async create(c) { collections.set(c, []); },
    async upsert(c, points) { collections.get(c).push(...points); },
    async remove(c) { collections.delete(c); },
    async search(c) { return collections.get(c).filter(p => p.payload.source.id === '101').map(p => ({ ...p, score: .88 })); },
    async generate() { return { claims: [{ text: 'Велосипед стоит 8500 рублей.', ids: ['101'] }], missing: 'Состояние не указано.' }; },
    ...overrides,
  };
  const service = new RagService({ hub, dataDir: dir, api, models });
  return { service, dir, api, hub, events, collections };
}

async function finish(service, owner = user) {
  for (let i = 0; i < 150; i++) {
    const { job } = service.status(owner);
    if (['done', 'failed'].includes(job?.state)) return job;
    await sleep(10);
  }
  throw new Error('Таймаут теста');
}

test('Telegram JSON: очистка, форматированный текст, статистика, ID и метаданные', () => {
  const { chunks, stats } = prepare(fixture);
  assert.equal(stats.rawMessages, 6);
  assert.equal(stats.messages, 3);
  assert.equal(stats.excluded, 3);
  assert.equal(stats.chunks, 3);
  assert.equal(stats.from, '2026-01-15T10:00:00');
  assert.equal(stats.to, '2026-01-17T12:00:00');
  assert.equal(chunks[0].source.id, '101');
  assert.match(chunks[0].source.text, /горный велосипед/);
  assert.equal(chunks[0].source.author, 'Демо Автор 1');
  assert.throws(() => prepare({ messages: [] }));
});

test('Длинные объявления: ограничение длины, перекрытие, сохранение исходного ID', () => {
  const text = 'А'.repeat(2500);
  const parts = splitText(text, 900, 100);
  assert.equal(parts.length, 3);
  assert.ok(parts.every(s => s.length <= 900));
  assert.equal(parts.reduce((n, s) => n + s.length, 0) - 200, text.length);
  const input = { name: 'test', messages: [{ id: 8, type: 'message', from: 'A', date: '2026-01-01', text }] };
  const { chunks } = prepare(input);
  assert.ok(chunks.every(c => c.source.id === '8' && c.source.text === text));
});

test('Очередь, стадии, адресные WS-события, изоляция, восстановление индекса, частичный ответ', async t => {
  const { service, dir, api, hub, events, collections } = setup(t);
  const job = service.start(user, fixture);
  assert.equal(job.state, 'queued');
  assert.throws(() => service.start(user, fixture), { status: 409 });
  assert.throws(() => service.get(other, job.id), { status: 404 });
  await assert.rejects(() => service.ask(other, 'велосипед'), { status: 409 });
  assert.equal((await finish(service)).state, 'done');
  assert.equal(service.get(user, job.id).processed, 3);
  assert.deepEqual([...new Set(events.map(e => e.job.stage))], ['queued', 'preparing', 'embedding', 'storing', 'done']);
  assert.ok(events.every(e => e.id === user.id && e.type === 'rag.job.update' && e.job.id === job.id));
  assert.equal(collections.size, 1);
  const restarted = new RagService({ hub, dataDir: dir, api, models });
  assert.equal(restarted.status(user).index.chunks, 3);
  const result = await restarted.ask(user, 'Сколько стоит двухколёсный транспорт и в каком он состоянии?');
  assert.match(result.answer, /8500 рублей.*\[101\]/);
  assert.equal(result.sources[0].id, '101');
  assert.match(result.missing, /не указано/);
});

test('Нулевой результат поиска и ссылки на несуществующий ID', async t => {
  const { service } = setup(t, { async search() { return []; }, async generate() { assert.fail('LLM не должна вызываться'); } });
  service.start(user, fixture);
  await finish(service);
  const result = await service.ask(user, 'Есть ли пианино?');
  assert.equal(result.answer, NO_EVIDENCE);
  assert.deepEqual(result.sources, []);
  const invalid = validateAnswer({ claims: [{ text: 'Выдумка', ids: ['999'] }] }, []);
  assert.equal(invalid.answer, NO_EVIDENCE);
});

test('Ошибка индексации не уничтожает предыдущий готовый индекс', async t => {
  const { service, api, collections } = setup(t);
  service.start(user, fixture);
  await finish(service);
  api.embed = async () => { throw new Error('Ollama недоступна'); };
  service.start(user, fixture, true);
  const job = await finish(service);
  assert.equal(job.state, 'failed');
  assert.match(job.error, /недоступна/);
  assert.equal(service.status(user).index.chunks, 3);
  assert.equal(collections.size, 1);
});

test('Прерванная задача после перезапуска отмечается ошибкой', async t => {
  const { service, dir, api, hub } = setup(t);
  const job = service.start(user, fixture);
  // Сымитировать рестарт до начала фонового обработчика.
  const restarted = new RagService({ hub, dataDir: dir, api, models });
  assert.equal(restarted.get(user, job.id).state, 'failed');
  assert.match(restarted.get(user, job.id).error, /перезапуском/);
  await finish(service);
});


test('Чат по умолчанию, повторное использование после рестарта и обновление', async t => {
  const { dir, api, hub, collections } = setup(t);
  const defaultFile = path.join(dir, 'default.json');
  fs.writeFileSync(defaultFile, JSON.stringify(fixture));
  let calls = 0;
  const embed = api.embed;
  api.embed = async input => { calls++; return embed(input); };
  const service = new RagService({ hub, dataDir: dir, api, models, defaultFile });
  assert.equal(service.status(user).defaultAvailable, true);
  service.startDefault(user);
  assert.equal((await finish(service)).state, 'done');
  const before = calls;
  const restarted = new RagService({ hub, dataDir: dir, api, models, defaultFile });
  assert.equal(restarted.startDefault(user).reused, true);
  assert.equal(calls, before);
  assert.equal(collections.size, 1);
  const changed = { ...fixture, name: 'Другой чат' };
  restarted.start(user, changed);
  assert.equal((await finish(restarted)).state, 'done');
  assert.equal(restarted.status(user).index.chat, 'Другой чат');
  assert.equal(collections.size, 1);
  assert.ok(calls > before);
});
