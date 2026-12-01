export const NO_EVIDENCE =
  'В загруженной переписке не найдено подтверждение ответа.';

const normalize = text => text
  .toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ')
  .trim();

export function evidenceFrom(points) {
  return points.map(({ payload }) => ({
    id: payload.source.id,
    author: payload.source.author,
    date: payload.source.date,
    text: payload.text
  }));
}

export function validateAnswer(result, points, question = '') {
  const sources = new Map(
    points.map(({ payload, score }) => [
      payload.source.id,
      { ...payload.source, score }
    ])
  );

  const normalizedQuestion = normalize(question);

  const claims = Array.isArray(result?.claims)
    ? result.claims.filter(c =>
        typeof c?.text === 'string' &&
        c.text.trim() &&
        !c.text.trim().endsWith('?') &&
        normalize(c.text) !== normalizedQuestion &&
        Array.isArray(c.ids) &&
        c.ids.length &&
        c.ids.every(id =>
          typeof id === 'string' && sources.has(id)
        )
      ).map(c => ({
        text: c.text.trim(),
        ids: [...new Set(c.ids)]
      }))
    : [];

  const ids = [...new Set(claims.flatMap(c => c.ids))];

  const missing = typeof result?.missing === 'string'
    ? result.missing.trim()
    : '';

  return {
    answer: claims.length
      ? claims.map(c =>
          `${c.text} ${c.ids.map(id => `[${id}]`).join(' ')}`
        ).join('\n')
      : NO_EVIDENCE,

    claims,

    missing: claims.length
      ? missing
      : missing || 'Нет достаточных сведений для ответа на вопрос.',

    sources: ids.map(id => sources.get(id))
  };
}