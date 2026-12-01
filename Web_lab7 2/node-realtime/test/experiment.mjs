import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { prepare, splitText } from './prepare.js';
import { providers, settings } from './providers.js';

const cases = [
 ['dev','Сколько стоил Айфон X на 256 ГБ в объявлении от 9 августа 2025?', ['16'], /12000/],
 ['dev','Какова ёмкость аккумулятора чёрного iPhone 14 Pro Max на 256 ГБ?', ['36'], /85%/],
 ['dev','Какая цена аренды однушки на Заслонова, 1?', ['11'], /18к/],
 ['dev','Сколько стоил двухметровый холодильник, которым пользовались год?', ['35'], /25000/],
 ['dev','Какова мощность бензинового генератора с баком 15 литров?', ['339'], /3\.5 кВт/],
 ['dev','Какой диаметр колёс у горного велосипеда с рамой 17 дюймов?', ['130'], /27\.5/],
 ['dev','Какая видеокарта у MSI Katana 17 B12VEK?', ['153'], /RTX4050/i],
 ['dev','Какая цена Лады Приоры 2011 года в комплектации Люкс?', ['2'], /299\s*000/],
 ['dev','Сколько стоит литр домашнего мёда свежего разлива?', ['64'], /750/],
 ['dev','Какова высота ручки коляски BabyJet One?', ['57'], /104\s*см/],
 ['dev','Есть ли объявление о продаже телепортатора модели ZX-999?', [], null],
 ['dev','Сколько стоит межпланетная станция Марс-Экспресс в этом чате?', [], null],
 ['test','За сколько отдавали исправный холодильник BOSCH с внешними дефектами?', ['249'], /30[.\s]?000/],
 ['test','Какой размер рамы у взрослого велосипеда с колёсами 29 дюймов?', ['299'], /19"/],
 ['test','Какова цена ноутбука Acer Extensa EX215-34-P92P?', ['180'], /22000/],
 ['test','Сколько стоит коляска Indigo mio f1 3 в 1?', ['195'], /8000/],
 ['test','Какая гарантия указана на iPhone 13 из ДНС, купленный две недели назад?', ['462'], /на год/],
 ['test','Какой процент аккумулятора у пурпурного iPhone 11 на 128 ГБ?', ['663'], /78%/],
 ['test','Сколько стоит титановый iPhone 15 Pro на 256 ГБ с eSIM?', ['3066'], /40к/],
 ['test','Сколько стоит айфон 12 в объявлении, где также продают айфон 11 без Face ID?', ['6257'], /6500/],
 ['test','За какую цену отдавали югославский диван с французской раскладушкой?', ['63'], /бесплатно/],
 ['test','Есть ли объявление о продаже действующего лунного ровера XR-900?', [], null],
 ['test','Сколько стоит машина времени модели Chronos-777?', [], null],
];

// Настройки эксперимента (стандартный пилотный запуск)
const input = 'result.json';
const out = process.env.RAG_EXPERIMENT_OUT || 'rag-results';

const models = (process.env.RAG_EXPERIMENT_MODELS || settings.embedding)
  .split(',').map(s => s.trim()).filter(Boolean);

const topKs = [3, 6];
const thresholds = [.35, .45, .55];

const configs = [
  {size:900, overlap:100},
  {size:1400, overlap:0}
];

// Вспомогательные функции
const unique = array => [...new Set(array)];

const hash = text =>
  crypto.createHash('sha256').update(text).digest('hex');

const clean = text => text
  .replace(/[\u200B-\u200D\uFEFF]/gu, '')
  .replace(/\s+/gu, ' ')
  .trim();

// Чтение и подготовка сообщений
const exported = JSON.parse(await fs.readFile(input, 'utf8'));
const {chunks:original, stats} = prepare(exported);

// Удаление повторяющихся исходных сообщений
const allSources = [
  ...new Map(original.map(c => [c.source.id, c.source])).values()
];

// ID сообщений с правильными ответами
const gold = new Set(cases.flatMap(c => c[2]));

// Отбор отвлекающих сообщений
const others = allSources
  .filter(s => !gold.has(s.id))
  .sort((a,b) =>
    hash('lite-42:' + a.id)
      .localeCompare(hash('lite-42:' + b.id))
  );

// Полная или сокращённая выборка
const sources = [
  ...allSources.filter(s => gold.has(s.id)),
  ...others.slice(0, Math.max(0, 400-gold.size))
];

const experimentScope = {
  mode: 'pilot',
  sourceCount: sources.length,
  totalSources: allSources.length,
  sampling: 'All gold sources plus deterministic hash-ranked distractors; pilot metrics are not full-corpus metrics'
};

// Проверка эталонных ответов
const byId = new Map(sources.map(s => [s.id,s]));

for(const [,q,ids,pattern] of cases){
  for(const id of ids){
    if(!byId.has(id) || !pattern.test(clean(byId.get(id).text)))
      throw new Error(`Invalid gold label: ${id} ${q}`);
  }
}

// Создание наборов чанков
const datasets = configs.map(c => ({
  ...c,
  chunks: sources.flatMap(s =>
    splitText(clean(s.text), c.size, c.overlap)
      .map(text => ({id:s.id,text}))
  )
}));

await fs.mkdir(out, {recursive:true});

// Уникальные тексты для векторизации
const allTexts = unique([
  ...datasets.flatMap(d => d.chunks.map(c => c.text)),
  ...cases.map(c => c[1])
]);

// Нормализация вектора
function normalized(v){
  const length = Math.sqrt(v.reduce((sum,x) => sum+x*x, 0));

  if(!length) throw Error('Zero embedding');

  return Float32Array.from(v, x => x/length);
}

// Косинусное сходство нормализованных векторов
function cosine(a,b){
  return a.reduce((sum,x,i) => sum+x*b[i], 0);
}

// Оценка качества поиска
function evaluate(ranks,split,k,threshold){
  let hits = 0;
  let mrr = 0;
  let precision = 0;
  let recall = 0;
  let pos = 0;
  let neg = 0;
  let rejected = 0;

  const per = [];

  for(let i=0; i<cases.length; i++){
    const [group,q,ids,pattern] = cases[i];

    if(group !== split) continue;

    const found = ranks[i]
      .slice(0,k)
      .filter(c => c.score >= threshold);

    // Проверка релевантности чанка
    const relevant = c =>
      ids.includes(c.id) && pattern.test(c.text);

    const correct = found.filter(relevant);
    const first = found.findIndex(relevant);

    if(ids.length){
      pos++;

      hits += Number(correct.length > 0);
      mrr += first >= 0 ? 1/(first+1) : 0;
      precision += correct.length/k;
      recall += unique(correct.map(c => c.id)).length/ids.length;
    } else {
      neg++;
      rejected += Number(found.length === 0);
    }

    per.push({
      question:q,
      goldIds:ids,
      retrieved:found.map(c => ({
        id:c.id,
        score:c.score,
        hit:relevant(c)
      })),
      hit:ids.length ? correct.length > 0 : null
    });
  }

  return {
    hitRate:hits/pos,
    mrr:mrr/pos,
    precision:precision/pos,
    recall:recall/pos,
    negativeRejection:rejected/neg,
    objective:(hits/pos+rejected/neg)/2,
    per
  };
}

// Получение эмбеддингов пакетами по 4 текста
async function getEmbeddings(model){
  const api = providers({...settings, embedding:model});
  const vectors = [];

  for(let i=0; i<allTexts.length; i+=4){
    vectors.push(...await api.embed(allTexts.slice(i,i+4)));
  }

  return new Map(
    allTexts.map((text,i) => [text,normalized(vectors[i])])
  );
}

// Результаты эксперимента
const details = [];

// Перебор моделей
for(const model of models){
  const embeddings = await getEmbeddings(model);

  // Перебор способов разбиения текста
  for(const d of datasets){

    // Векторный поиск для каждого вопроса
    const ranks = cases.map(([,q]) =>
      d.chunks.map(c => ({
        ...c,
        score:cosine(
          embeddings.get(q),
          embeddings.get(c.text)
        )
      }))
      .sort((a,b) => b.score-a.score)
      .slice(0,Math.max(...topKs))
    );

    // Перебор topK и порогов релевантности
    for(const k of topKs){
      for(const threshold of thresholds){

        const config = {
          model,
          size:d.size,
          overlap:d.overlap,
          k,
          threshold,
          chunks:d.chunks.length
        };

        details.push({
          config,
          dev:evaluate(ranks,'dev',k,threshold),
          test:evaluate(ranks,'test',k,threshold)
        });
      }
    }
  }
}

// Выбор лучшей конфигурации
details.sort((a,b) =>
  b.dev.objective-a.dev.objective ||
  b.dev.mrr-a.dev.mrr ||
  a.config.k-b.config.k ||
  a.config.chunks-b.config.chunks
);

const winner = details[0];

// Поиск базовой конфигурации
const baseline = details.find(({config:c}) =>
  c.model === models[0] &&
  c.size === 900 &&
  c.overlap === 100 &&
  c.k === 6 &&
  c.threshold === .45
);

// Формирование таблицы результатов
const rows = details.map(({config,dev}) => ({
  ...config,
  dev_hitRate:dev.hitRate,
  dev_mrr:dev.mrr,
  dev_precision:dev.precision,
  dev_recall:dev.recall,
  dev_negativeRejection:dev.negativeRejection,
  dev_objective:dev.objective
}));

// Сохранение CSV
const cols = Object.keys(rows[0]);

await fs.writeFile(
  path.join(out,'grid.csv'),
  cols.join(',') + '\n' +
  rows.map(r =>
    cols.map(c => JSON.stringify(r[c])).join(',')
  ).join('\n')
);

// Сохранение JSON
await fs.writeFile(
  path.join(out,'summary.json'),
  JSON.stringify({
    stats,
    experimentScope,
    selection:'dev only; test not used for ranking',
    winner,
    baseline
  },null,2)
);

// Вывод результатов
console.table(rows.slice(0,10));
console.log('Winner on held-out test:',winner.test);
console.log('Saved grid.csv and summary.json.');