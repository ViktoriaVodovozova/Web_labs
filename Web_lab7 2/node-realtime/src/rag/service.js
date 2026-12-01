import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HttpError } from '../java.js';
import { prepare, CHUNK_SIZE, OVERLAP } from './prepare.js';
import { providers, settings } from './providers.js';
import { evidenceFrom, validateAnswer } from './answer.js';

const active = job => job && ['queued', 'running'].includes(job.state);
const keyFor = id => crypto.createHash('sha256').update(String(id)).digest('hex');
const batchSize = 4;

export class RagService {
    constructor({ hub, dataDir, api = providers(), models = settings, defaultFile = process.env.RAG_DEFAULT_FILE }) {
        this.hub = hub;
        this.dir = path.join(dataDir, 'rag');
        this.api = api;
        this.models = models;
        this.defaultFile = defaultFile;
        this.states = new Map();
        this.queue = [];
        this.running = false;
        this.asking = new Set();

        fs.mkdirSync(this.dir, { recursive: true });

        for (const file of fs.readdirSync(this.dir).filter(f => /^[a-f0-9]{64}\.json$/.test(f))) {
            const key = file.slice(0, -5);
            const state = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8'));

            this.states.set(key, state);

            if (active(state.job)) {
                state.job = {
                    ...state.job,
                    state: 'failed',
                    stage: 'failed',
                    error: 'Индексация прервана перезапуском сервиса. Загрузите файл повторно.'
                };

                this.save(key, state);
            }
        }
    }

    save(key, state) {
        const dest = path.join(this.dir, key + '.json');
        fs.writeFileSync(dest + '.tmp', JSON.stringify(state));
        fs.renameSync(dest + '.tmp', dest);
    }

    status(user) {
        const state = this.states.get(keyFor(user.id));

        return {
            defaultAvailable: Boolean(this.defaultFile && fs.existsSync(this.defaultFile)),
            job: state?.job || null,
            index: state?.index?.stats || null,
            models: {
                embedding: this.models.embedding,
                llm: this.models.llm,
                threshold: this.models.threshold,
                topK: this.models.topK
            }
        };
    }

    get(user, id) {
        const job = this.status(user).job;

        if (!job || job.id !== id) throw new HttpError(404, 'Задание не найдено');

        return job;
    }

    startDefault(user, force = false) {
        if (!this.defaultFile || !fs.existsSync(this.defaultFile))
            throw new HttpError(404, 'Чат по умолчанию недоступен');

        let exported;

        try {
            exported = JSON.parse(fs.readFileSync(this.defaultFile, 'utf8'));
        } catch {
            throw new HttpError(400, 'Не удалось прочитать чат по умолчанию');
        }

        return this.start(user, exported, force);
    }

    start(user, exported, force = false) {
        if (!exported || !Array.isArray(exported.messages) || typeof exported.name !== 'string')
            throw new HttpError(400, 'Выберите result.json одного чата Telegram');

        const key = keyFor(user.id);
        const state = this.states.get(key) || { index: null, job: null };

        if (active(state.job) || this.asking.has(key))
            throw new HttpError(409, 'Дождитесь завершения текущей операции');

        const fingerprint = crypto.createHash('sha256')
            .update(JSON.stringify([this.models.embedding, CHUNK_SIZE, OVERLAP, exported]))
            .digest('hex');

        if (!force && state.index?.fingerprint === fingerprint) {
            const job = {
                id: crypto.randomUUID(),
                state: 'done',
                stage: 'done',
                processed: state.index.stats.chunks,
                total: state.index.stats.chunks,
                stats: state.index.stats,
                reused: true,
                error: null,
                updatedAt: new Date().toISOString(),
                revision: 0
            };

            state.job = job;

            this.states.set(key, state);
            this.save(key, state);
            this.hub.toUser(user.id, 'rag.job.update', job);

            return job;
        }

        if (this.queue.length >= 5)
            throw new HttpError(429, 'Очередь заполнена, повторите позже');

        const job = {
            id: crypto.randomUUID(),
            state: 'queued',
            stage: 'queued',
            processed: 0,
            total: 0,
            stats: null,
            error: null,
            updatedAt: new Date().toISOString(),
            revision: 0
        };

        state.job = job;

        this.states.set(key, state);
        this.save(key, state);

        this.queue.push({ key, userId: user.id, exported, state, fingerprint });
        this.hub.toUser(user.id, 'rag.job.update', job);

        setImmediate(() => void this.drain());

        return job;
    }

    update(task, patch) {
        const { state, key, userId } = task;

        state.job = {
            ...state.job,
            ...patch,
            revision: state.job.revision + 1,
            updatedAt: new Date().toISOString()
        };

        this.save(key, state);
        this.hub.toUser(userId, 'rag.job.update', state.job);
    }

    async drain() {
        if (this.running) return;

        this.running = true;

        try {
            while (this.queue.length) await this.run(this.queue.shift());
        } finally {
            this.running = false;
        }
    }

    async run(task) {
        const collection = `rag_${task.state.job.id.replaceAll('-', '')}`;
        let created = false;
        const old = task.state.index;

        try {
            this.update(task, { state: 'running', stage: 'preparing' });

            const { chunks, stats } = prepare(task.exported);
            task.exported = null;

            if (!chunks.length)
                throw new Error('В выгрузке нет текстовых сообщений для индексации');

            this.update(task, { stage: 'embedding', total: chunks.length, stats });

            for (let i = 0; i < chunks.length; i += batchSize) {
                const batch = chunks.slice(i, i + batchSize);

                this.update(task, { stage: 'embedding' });

                const vectors = await this.api.embed(batch.map(c => c.text));

                this.update(task, { stage: 'storing' });

                if (!created) {
                    await this.api.create(collection, vectors[0].length);
                    created = true;
                }

                await this.api.upsert(collection, batch.map((chunk, j) => ({
                    id: chunk.id,
                    vector: vectors[j],
                    payload: {
                        text: chunk.text,
                        part: chunk.part,
                        source: chunk.source
                    }
                })));

                this.update(task, { processed: i + batch.length });
            }

            task.state.index = {
                collection,
                stats,
                embedding: this.models.embedding,
                fingerprint: task.fingerprint
            };

            this.update(task, { state: 'done', stage: 'done' });

        } catch (error) {
            task.state.index = old;

            if (created) await this.api.remove(collection).catch(() => {});

            this.update(task, {
                state: 'failed',
                stage: 'failed',
                error: error.message || 'Ошибка индексации'
            });

            return;
        }

        if (old) await this.api.remove(old.collection).catch(() => {});
    }

    async ask(user, question) {
        if (typeof question !== 'string' || !question.trim() || question.length > 2000)
            throw new HttpError(400, 'Введите вопрос (до 2000 символов)');

        const key = keyFor(user.id);
        const state = this.states.get(key);

        if (active(state?.job) || this.asking.has(key))
            throw new HttpError(409, 'Дождитесь завершения текущей операции');

        if (!state?.index)
            throw new HttpError(409, 'Сначала проиндексируйте выгрузку');

        if (state.index.embedding !== this.models.embedding)
            throw new HttpError(409, 'Модель эмбеддингов изменилась: переиндексируйте выгрузку');

        this.asking.add(key);

        try {
            const [vector] = await this.api.embed([question.trim()]);
            let points = await this.api.search(state.index.collection, vector);

            const months = [
                'января', 'февраля', 'марта', 'апреля',
                'мая', 'июня', 'июля', 'августа',
                'сентября', 'октября', 'ноября', 'декабря'
            ];

            const match = question.toLowerCase().match(/от\s+(\d{1,2})\s+([а-яё]+)\s+(\d{4})/u);
            let date = null;

            if (match) {
                const month = months.indexOf(match[2]) + 1;

                if (month > 0) {
                    const day = match[1].padStart(2, '0');
                    const monthStr = String(month).padStart(2, '0');

                    date = `${match[3]}-${monthStr}-${day}`;
                }
            }

            console.log('Вопрос:', question);
            console.log('Найденная дата:', date);

            console.log('Источники до фильтрации:', points.map(p => ({
                id: p.payload.source.id,
                date: p.payload.source.date
            })));

            if (date) {
                points = points.filter(p => String(p.payload.source.date).startsWith(date));
            }

            console.log('Источники после фильтрации:', points.map(p => ({
                id: p.payload.source.id,
                date: p.payload.source.date
            })));

            if (!points.length) return validateAnswer(null, [], question);

            const result = await this.api.generate(question.trim(), evidenceFrom(points));

            console.log('Ответ LLM:', JSON.stringify(result));

            return validateAnswer(result, points, question);

        } catch (e) {
            throw new HttpError(502, `RAG: ${e.message}`);
        } finally {
            this.asking.delete(key);
        }
    }
}