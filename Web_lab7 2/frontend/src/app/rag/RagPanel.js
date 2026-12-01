'use client';

import { useEffect, useRef, useState } from 'react';

const stages = {
  queued: 'В очереди', preparing: 'Очистка и разбиение сообщений',
  embedding: 'Построение эмбеддингов', storing: 'Сохранение в Qdrant',
  done: 'Индексация завершена', failed: 'Ошибка индексации',
};
const active = job => job && ['queued', 'running'].includes(job.state);

async function request(path, options = {}) {
  const response = await fetch('/rt/rag' + path, { cache: 'no-store', ...options });
  let data;
  try { data = await response.json(); } catch { throw new Error(`Ошибка сервиса: HTTP ${response.status}`); }
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export default function RagPanel() {
  const autoStarted = useRef(false);
  const [defaultAvailable, setDefaultAvailable] = useState(false);
  const [force, setForce] = useState(false);
  const [job, setJob] = useState(null);
  const [index, setIndex] = useState(null);
  const [models, setModels] = useState(null);
  const [file, setFile] = useState(null);
  const [question, setQuestion] = useState('');
  const [result, setResult] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [asking, setAsking] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState('');
  const [syncError, setSyncError] = useState('');
  const jobId = job?.id;
  const indexing = active(job);

  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    async function sync() {
      if (running) return;
      running = true;
      try {
        const state = await request('/status', { signal: controller.signal });
        if (controller.signal.aborted) return;
        setJob(current => !state.job ? current : current?.id === state.job.id && current.revision > state.job.revision ? current : state.job);
        setIndex(state.index);
        setModels(state.models);
        setDefaultAvailable(state.defaultAvailable);
        setLoaded(true);
        if (!autoStarted.current && state.defaultAvailable && !state.index && !state.job) {
          autoStarted.current = true;
          setUploading(true);
          try {
            const data = await request('/default', { method: 'POST' });
            setJob(data.job);
          } catch (e) { setError(e.message); }
          finally { setUploading(false); }
        }
        setSyncError('');
      } catch (e) { if (!controller.signal.aborted) setSyncError(e.message); }
      finally { running = false; }
    }
    function onUpdate(event) {
      const next = event.detail;
      if (next.id !== jobId) return;
      setJob(current => current?.id === next.id && current.revision <= next.revision ? next : current);
      if (next.state === 'done') setIndex(next.stats);
      if (['done', 'failed'].includes(next.state)) void sync();
    }
    window.addEventListener('rag-job-update', onUpdate);
    void sync();
    // Восстановление статуса при пропущенном WS-событии или перезагрузке страницы.
    const timer = setInterval(sync, 3000);
    return () => { controller.abort(); clearInterval(timer); window.removeEventListener('rag-job-update', onUpdate); };
  }, [jobId]);

  async function upload(event) {
    event.preventDefault();
    if (!file) return;
    setError(''); setUploading(true); setResult(null);
    try {
      if (file.size > 50 * 1024 * 1024) throw new Error('Максимальный размер файла — 50 МБ');
      const data = await request('/index' + (force ? '?force=true' : ''), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: file });
      setJob(data.job);
    } catch (e) { setError(e.message); }
    finally { setUploading(false); }
  }

  async function useDefault() {
    setError(''); setUploading(true); setResult(null);
    try {
      const data = await request('/default' + (force ? '?force=true' : ''), { method: 'POST' });
      setJob(data.job);
    } catch (e) { setError(e.message); }
    finally { setUploading(false); }
  }

  async function ask(event) {
    event.preventDefault();
    setError(''); setAsking(true); setResult(null);
    try { setResult(await request('/ask', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }) })); }
    catch (e) { setError(e.message); }
    finally { setAsking(false); }
  }

  return (
    <div className="rag-page">
      <section className="card rag-card">
        <p className="rag-eyebrow">Лабораторная работа №7</p>
        <h2>Поиск по объявлениям Telegram</h2>
        <p>Готовый индекс сохраняется между запусками. При первом открытии используется чат «ВЯЗЬМА БАРАХОЛКА», если он доступен. Можно загрузить другой чат или обновить историю.</p>
        {models && <p className="rag-meta">Эмбеддинги: {models.embedding} · LLM: {models.llm} · Qdrant</p>}
        {defaultAvailable && <button type="button" className="primary" disabled={!loaded || uploading || indexing || asking} onClick={useDefault}>Использовать чат по умолчанию</button>}
        <p><label><input type="checkbox" checked={force} onChange={e => setForce(e.target.checked)} disabled={uploading || indexing || asking} /> Принудительно переиндексировать даже неизменённый файл</label></p>
        <form onSubmit={upload}>
          <div className="field"><label htmlFor="telegram-file">Файл result.json</label><input id="telegram-file" type="file" accept=".json,application/json" onChange={e => setFile(e.target.files?.[0] || null)} required /></div>
          <button className="primary" disabled={!loaded || !file || uploading || indexing || asking}>{uploading ? 'Загрузка…' : 'Загрузить / обновить чат'}</button>
        </form>
        {syncError && <p className="alert error" role="alert">Синхронизация: {syncError}</p>}
        {job && <div className="rag-progress" role="status">
          <strong>{job.reused ? 'Использован сохранённый индекс — повторная индексация не нужна' : stages[job.stage] || job.stage}</strong>
          <p>Задача: <code>{job.id}</code></p>
          <progress value={job.processed} max={Math.max(job.total, 1)} />
          <p>Обработано фрагментов: {job.processed} / {job.total || '—'}</p>
          {job.error && <p className="alert error" role="alert">{job.error}</p>}
        </div>}
        {index && <div className="rag-index"><strong>Готовый индекс: {index.chat}</strong><p>Сообщений: {index.messages} из {index.rawMessages}; исключено: {index.excluded}; фрагментов: {index.chunks}.</p><p>Период: {index.from} — {index.to}</p></div>}
      </section>
      <section className="card rag-card">
        <h2>Задать вопрос</h2>
        <form onSubmit={ask}>
          <div className="field"><label htmlFor="rag-question">Ваш вопрос по объявлениям</label><textarea id="rag-question" rows={3} value={question} onChange={e => setQuestion(e.target.value)} maxLength={2000} placeholder="Например: продаётся ли велосипед и сколько он стоит?" required /></div>
          <button className="primary" disabled={!index || !question.trim() || asking || indexing || uploading}>{asking ? 'Поиск и генерация…' : 'Найти ответ'}</button>
        </form>
        {error && <p className="alert error" role="alert">{error}</p>}
        {result && <div className="rag-result" aria-live="polite">
          <h3>Ответ</h3><p className="rag-answer">{result.answer}</p>
          {result.missing && <p className="rag-missing"><strong>Недостающие сведения:</strong> {result.missing}</p>}
          <h3>Сообщения-источники ({result.sources.length})</h3>
          {!result.sources.length && <p>Подтверждающих источников нет.</p>}
          {result.sources.map(source => <article className="rag-source" key={source.id}>
            <div className="rag-source-head"><strong>{source.author}</strong><span>ID {source.id} · {source.date}</span></div>
            <blockquote>{source.text}</blockquote>
          </article>)}
        </div>}
      </section>
    </div>
  );
}
