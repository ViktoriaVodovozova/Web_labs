import crypto from 'node:crypto';

export const CHUNK_SIZE = 900;
export const OVERLAP = 100;

export function flattenText(text) {
  if (typeof text === 'string') return text;
  if (Array.isArray(text)) return text.map(part => typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '').join('');
  return '';
}

export function splitText(text, size = CHUNK_SIZE, overlap = OVERLAP) {
  if (!Number.isInteger(size) || size <= 0 || !Number.isInteger(overlap) || overlap < 0 || overlap >= size / 2) throw new Error('Некорректный размер чанка');
  const chars = Array.from(text);
  const parts = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + size, chars.length);
    if (end < chars.length) {
      const min = start + Math.floor(size * .65);
      while (end > min && !/\s/u.test(chars[end - 1])) end--;
      if (end <= min) end = Math.min(start + size, chars.length);
    }
    const part = chars.slice(start, end).join('').trim();
    if (part) parts.push(part);
    if (end === chars.length) break;
    start = end - overlap;
    // Не начинать новый фрагмент посередине слова, если рядом есть пробел.
    const boundary = start + Math.floor(overlap / 2);
    let candidate = start;
    while (candidate < boundary && candidate > 0 && !/\s/u.test(chars[candidate - 1])) candidate++;
    if (candidate < boundary) start = candidate;
  }
  return parts;
}

export function prepare(exported) {
  if (!exported || typeof exported.name !== 'string' || !Array.isArray(exported.messages)) throw new Error('Нужен JSON-экспорт одного чата Telegram (result.json)');
  const chat = exported.name.trim();
  if (!chat) throw new Error('Не указано название чата');
  const seen = new Set(), chunks = [], dates = [];
  let messages = 0;
  for (const raw of exported.messages) {
    if (!raw || raw.type !== 'message' || !['number', 'string'].includes(typeof raw.id)) continue;
    const id = String(raw.id);
    if (!/^\d+$/.test(id) || seen.has(id)) continue;
    const original = flattenText(raw.text);
    const date = typeof raw.date === 'string' ? raw.date : '';
    if (!date || !Number.isFinite(Date.parse(date))) continue;
    const clean = original.replace(/[\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(clean)) continue;
    seen.add(id);
    dates.push(date);
    messages++;
    const source = { id, author: String(raw.from || raw.actor || raw.from_id || 'Не указан'), date, text: original };
    splitText(clean).forEach((text, part) => chunks.push({ id: crypto.randomUUID(), text, part, source }));
  }
  dates.sort((a, b) => Date.parse(a) - Date.parse(b));
  return { chunks, stats: { chat, rawMessages: exported.messages.length, messages, excluded: exported.messages.length - messages, chunks: chunks.length, from: dates[0] || null, to: dates.at(-1) || null } };
}
