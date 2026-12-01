// Place in node-realtime/src/rag/; requires Node.js 22 and running Ollama.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { prepare, splitText } from './prepare.js';
import { providers, settings } from './providers.js';

// Targeted evidence questions manually derived from the supplied export.
// A hit requires both the original message ID and the relevant fact in the chunk.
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
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const input = args.find(a => !a.startsWith('--')) || 'result.json';
const out = process.env.RAG_EXPERIMENT_OUT || 'rag-results';
const models = (process.env.RAG_EXPERIMENT_MODELS || settings.embedding).split(',').map(s=>s.trim()).filter(Boolean);
const topKs = [3, 6];
const thresholds = [.35, .45, .55];
const configs = [{size:900,overlap:100},{size:1400,overlap:0}];
const exported = JSON.parse(await fs.readFile(input,'utf8'));
const {chunks: original, stats} = prepare(exported);
const allSources = [...new Map(original.map(c=>[c.source.id,c.source])).values()];
const gold = new Set(cases.flatMap(c=>c[2]));
const others = allSources.filter(s=>!gold.has(s.id)).sort((a,b)=>crypto.createHash("sha256").update("lite-42:"+a.id).digest("hex").localeCompare(crypto.createHash("sha256").update("lite-42:"+b.id).digest("hex")));
const sources = args.includes("--full") ? allSources : [...allSources.filter(s=>gold.has(s.id)), ...others.slice(0, Math.max(0,400-gold.size))];
const experimentScope = {mode:args.includes("--full")?"full":"pilot", sourceCount:sources.length, totalSources:allSources.length, sampling:"All gold sources plus deterministic hash-ranked distractors; pilot metrics are not full-corpus metrics"};
const clean = s => s.replace(/[\u200B-\u200D\uFEFF]/gu,'').replace(/\s+/gu,' ').trim();
const byId = new Map(sources.map(s=>[s.id,s]));
for(const [,q,ids,pattern] of cases) for(const id of ids) {
 if(!byId.has(id)||!pattern.test(clean(byId.get(id).text))) throw new Error(`Invalid gold label: ${id} ${q}`);
}
const datasets = configs.map(c=>({...c,chunks:sources.flatMap(s=>splitText(clean(s.text),c.size,c.overlap).map(text=>({id:s.id,text})))}));
console.log('Dataset:',stats, experimentScope);
console.table(datasets.map(({size,overlap,chunks})=>({size,overlap,chunks:chunks.length,uniqueTexts:new Set(chunks.map(c=>c.text)).size})));
if(dry) process.exit(0);
await fs.mkdir(out,{recursive:true});
const allTexts = [...new Set([...datasets.flatMap(d=>d.chunks.map(c=>c.text)),...cases.map(c=>c[1])])];
const normalized = v=>{const n=Math.sqrt(v.reduce((a,x)=>a+x*x,0)); if(!n)throw Error('Zero embedding');return Float32Array.from(v,x=>x/n)};
function cosine(a,b){let sum=0;for(let i=0;i<a.length;i++)sum+=a[i]*b[i];return sum;}
const rows=[]; const details=[];
function evaluate(ranks,split,k,threshold){
 let hits=0,mrr=0,precision=0,recall=0,pos=0,neg=0,rejected=0;
 const per=[];
 for(let i=0;i<cases.length;i++){
  const [group,q,ids,pattern]=cases[i]; if(group!==split)continue;
  const found=ranks[i].slice(0,k).filter(c=>c.score>=threshold);
  const relevant=c=>ids.includes(c.id)&&pattern.test(c.text);
  if(ids.length){pos++; const first=found.findIndex(relevant); hits+=Number(first>=0);mrr+=first>=0?1/(first+1):0;precision+=found.filter(relevant).length/k;recall+=new Set(found.filter(relevant).map(c=>c.id)).size/ids.length;}
  else {neg++;rejected+=Number(!found.length);}
  per.push({question:q,goldIds:ids,retrieved:found.map(c=>({id:c.id,score:c.score,hit:ids.length?relevant(c):false})),hit:ids.length?found.some(relevant):null});
 }
 return {hitRate:hits/pos,mrr:mrr/pos,precision:precision/pos,recall:recall/pos,negativeRejection:rejected/neg,objective:(hits/pos+rejected/neg)/2,per};
}
for(const model of models){
 const api=providers({...settings,embedding:model});
 // Cache keyed by model name, text set, and model digest when available.
 const tags=await fetch(`${settings.ollama}/api/tags`).then(r=>{if(!r.ok)throw Error(`Ollama HTTP ${r.status}`);return r.json()});
 const tag=tags.models.find(m=>m.name===model||m.name===`${model}:latest`);if(!tag)throw Error(`Pull model first: ${model}`);
 const key=crypto.createHash('sha256').update(JSON.stringify([model,tag.digest,allTexts])).digest('hex');
 const file=path.join(out,`cache-${key}.json`);
 let vectors;try{vectors=JSON.parse(await fs.readFile(file,'utf8'));}catch(e){if(e.code!=='ENOENT')throw e;vectors=[];}
 if(vectors.length>allTexts.length)throw Error('Invalid cache');
 for(let i=vectors.length;i<allTexts.length;i+=4){vectors.push(...await api.embed(allTexts.slice(i,i+4)));if(vectors.length%32===0||vectors.length===allTexts.length){await fs.writeFile(file+'.tmp',JSON.stringify(vectors));await fs.rename(file+'.tmp',file);} console.log(`${model}: ${vectors.length}/${allTexts.length}`);}
 const map=new Map(allTexts.map((t,i)=>[t,normalized(vectors[i])]));
 for(const d of datasets){
  // Exact cosine search, equivalent to Qdrant cosine without ANN approximation.
  const ranks=cases.map(([,q])=>d.chunks.map(c=>({...c,score:cosine(map.get(q),map.get(c.text))})).sort((a,b)=>b.score-a.score).slice(0,Math.max(...topKs)));
  for(const k of topKs)for(const threshold of thresholds){const dev=evaluate(ranks,'dev',k,threshold);const test=evaluate(ranks,'test',k,threshold);const config={model,size:d.size,overlap:d.overlap,k,threshold,chunks:d.chunks.length};rows.push({...config,...Object.fromEntries(Object.entries(dev).filter(([a])=>a!=='per').map(([a,b])=>['dev_'+a,b]))});details.push({config,dev,test});}
 }
}
rows.sort((a,b)=>b.dev_objective-a.dev_objective||b.dev_mrr-a.dev_mrr||a.k-b.k||a.chunks-b.chunks);
const best=rows[0]; const winner=details.find(d=>['model','size','overlap','k','threshold'].every(k=>d.config[k]===best[k]));
const baseline=details.find(d=>d.config.model===models[0]&&d.config.size===900&&d.config.overlap===100&&d.config.k===6&&d.config.threshold===.45);
const cols=Object.keys(rows[0]);await fs.writeFile(path.join(out,'grid.csv'),cols.join(',')+'\n'+rows.map(r=>cols.map(c=>JSON.stringify(r[c])).join(',')).join('\n'));
await fs.writeFile(path.join(out,'summary.json'),JSON.stringify({stats,experimentScope,selection:'dev only; test not used for ranking',winner,baseline},null,2));
console.table(rows.slice(0,10));console.log('Winner on held-out test:',winner.test);console.log('Saved grid.csv and summary.json.');
