#!/bin/sh
set -eu
if [ -e .env ]; then echo '.env уже существует'; exit 0; fi
umask 077
printf 'ADMIN_PASSWORD=%s\nJWT_SECRET=%s\nSERVICE_KEY=%s\nRAG_EMBED_MODEL=bge-m3\nRAG_LLM_MODEL=qwen2.5:3b\nRAG_SCORE_THRESHOLD=0.45\n' "$(openssl rand -hex 12)" "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" > .env
echo 'Создан .env. Пароль администратора указан в ADMIN_PASSWORD.'
