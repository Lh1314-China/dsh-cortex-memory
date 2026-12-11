// 2026-12-11（⑥ 前缀缓存友好 · 测量，不改行为）：
// 问题：cortex 的注入块是按段拼的；如果「易变段」排在前面，后面所有段每轮都变，
// LLM 的 kv-cache 前缀就废了。这个脚本量两件事：
//   1. 只改情绪（valence/arousal）时，两次装配的公共前缀有多长；
//   2. 公共前缀覆盖到第几段（说明哪几段是稳定的）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../src/service/cortex.js';
import { assembleSystemPrompt } from '../src/prompt/assemble.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-prefix-'));
const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });

cortex.write({ text: '用户最喜欢白米饭。', explicit: true });
cortex.working.add({ text: '把桌面收拾一下。', lane: 'life', pinned: true });
cortex.goals.add({ title: '让记忆体系跑稳', progress: 0.65 });
// 稳定段要有内容才量得准：准则、关系这些几乎不变，应该被缓存覆盖。
cortex.playbook.add({ title: '护栏', body: '自己处理；四类先问。', tags: ['护栏'] });
cortex.playbook.add({ title: '证据强度', body: '只报撑得到的，撑不到就明写。', tags: ['证据'] });
cortex.playbook.add({ title: '改文件', body: '改中文/JSON 前先想 mojibake。', tags: ['文件'] });

const before = assembleSystemPrompt(cortex, { budgetTokens: 2400, recall: '' }).text;
// 只动情绪：模拟「每轮都在变的那一段」
cortex.db.prepare("UPDATE self_state SET mood_json = ? WHERE scope_id = 'global'")
  .run(JSON.stringify({ valence: 0.8, arousal: 0.2, energy: 0.9 }));
const after = assembleSystemPrompt(cortex, { budgetTokens: 2400, recall: '' }).text;

let prefix = 0;
const limit = Math.min(before.length, after.length);
while (prefix < limit && before[prefix] === after[prefix]) prefix += 1;

const sections = ['自我叙事（长期）', '工作准则（L1.5，可过期）', '关系模型', '技能（可复用做法）', '当前自我状态', '工作记忆（自己）', '工作记忆（生活）', '当前目标', '召回块'];
const covered = sections.filter((name) => before.indexOf(`## ${name}`) >= 0 && before.indexOf(`## ${name}`) < prefix);
const firstChanged = sections.find((name) => before.indexOf(`## ${name}`) >= 0 && before.indexOf(`## ${name}`) >= prefix);

console.log(JSON.stringify({
  beforeChars: before.length,
  afterChars: after.length,
  commonPrefixChars: prefix,
  stableShare: Math.round((prefix / before.length) * 1000) / 10 + '%',
  coveredSections: covered,
  firstChangedSection: firstChanged ?? null,
}, null, 2));

cortex.close();
fs.rmSync(dir, { recursive: true, force: true });
