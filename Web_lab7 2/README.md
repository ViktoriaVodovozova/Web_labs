# RAG Search for Marketplace Listings

Командный учебный проект ИТМО (Е. П. Баранова, В. В. Водовозова). Поиск по объявлениям Telegram на естественном языке с локальной генерацией ответов и отображением источников.

## Architecture

```text
Next.js → Nginx → Node.js RAG → Ollama (BGE-M3, Qwen 2.5 3B)
                        ├── Qdrant (cosine search)
                        ├── Spring Boot / H2 (auth)
                        └── WebSocket (job progress)
```

Индексация выполняется в очереди; оригинальные метаданные сообщений сохраняются в payload. Генератор возвращает JSON с утверждениями и ID источников; сервер проверяет наличие ID, но не гарантирует фактологическую правильность каждого утверждения.

## Retrieval evaluation

3668 исходных записей, 2444 сохранённых сообщения. Пилотная выборка: 400 источников и 23 размеченных запроса (12 dev, 11 test). Параметры выбирались на dev.

| Метрика / параметр | Итог |
| --- | --- |
| Chunk size / overlap | 1400 символов / 0 |
| Top-K / threshold | 3 / 0.55 |
| Test Hit Rate / MRR | 1.00 / 1.00 (9 положительных запросов) |
| Test Negative Rejection | 2 из 2 отрицательных запросов |

Это небольшая пилотная оценка поиска, не оценка точности генерации на полном корпусе. Подробнее: [отчёт](REPORT.md), [summary](rag-results-lite/summary.json), [grid](rag-results-lite/grid.csv).

## Quick start

Требуются Docker с Compose и OpenSSL. Из каталога этой лабораторной:

```bash
sh setup-env.sh
cp -n examples/demo-telegram.json result.json
docker compose -p web_lab7 up -d --build
docker compose -p web_lab7 exec ollama ollama pull bge-m3
docker compose -p web_lab7 exec ollama ollama pull qwen2.5:3b
```

Откройте http://localhost:8080, авторизуйтесь, перейдите на /rag, проиндексируйте демонстрационный JSON и задайте вопрос. Пароль администратора хранится в локальном .env. Для тестов Node.js 20+:

```bash
cd node-realtime
npm ci
npm test
```

Тесты после последней версии следует запускать заново. Не публикуйте реальные выгрузки Telegram, секреты и сгенерированный кеш индексации.
