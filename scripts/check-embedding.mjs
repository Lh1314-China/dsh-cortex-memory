#!/usr/bin/env node
/**
 * 嵌入环境自检（一键包安装时可选调用，不接进主流程）
 *
 * 为什么单独一个脚本：
 *   插件本体**零 npm 依赖**，语义召回只靠「可选」的本地嵌入服务（Ollama + bge-m3）。
 *   所以安装器不该强制装它，而应该：检测 → 告诉用户有/没有 → 让他自己选。
 *
 * 用法：
 *   node scripts/check-embedding.mjs            # 人读的输出
 *   node scripts/check-embedding.mjs --json     # 机器读（给安装器用）
 *
 * 退出码：
 *   0 = 可以用（远程服务在、模型在）
 *   1 = 需要用户做点什么（没装/没拉模型）
 *   2 = 配置读不出来
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DATA_ROOT = process.env.CORTEX_DATA_ROOT || path.join(DSH_HOME, 'cortex-memory');
const CONFIG = path.join(DATA_ROOT, 'model-config.json');
const json = process.argv.includes('--json');

function out(payload, exitCode) {
  if (json) console.log(JSON.stringify(payload, null, 2));
  else {
    console.log(payload.title);
    for (const line of payload.lines) console.log('  ' + line);
    if (payload.hint) console.log('\n' + payload.hint);
  }
  process.exit(exitCode);
}

let cfg = null;
try {
  cfg = JSON.parse(readFileSync(CONFIG, 'utf8'));
} catch (error) {
  out({
    ok: false,
    state: 'no-config',
    title: '嵌入配置读不出来：' + CONFIG,
    lines: [
      '这不是错误 —— 插件会用默认的 hash 嵌入（纯词法），功能正常但语义召回弱。',
      '文件不存在或不是合法 JSON 时都会落到这个分支。',
    ],
    hint: '想启用语义召回：安装 Ollama，然后运行 `ollama pull bge-m3`，再把 ' +
      'model-config.json 的 embedding.mode 改成 "local"。',
  }, 2);
}

const emb = cfg?.embedding ?? {};
const mode = String(emb.mode ?? 'hash');
const baseUrl = String(emb.baseUrl ?? '').replace(/\/+$/, '');
const model = String(emb.model ?? '');

if (mode === 'hash' || !baseUrl) {
  out({
    ok: true,
    state: 'hash',
    title: '当前用的是 hash 嵌入（纯词法，零依赖）',
    lines: [
      '插件可以正常跑，不需要任何外部服务。',
      '区别：换个说法提问时，召回会弱一些（词对不上就找不到）。',
    ],
    hint: '想要语义召回：装 Ollama → `ollama pull bge-m3` → 把 embedding.mode 改成 "local"。',
  }, 0);
}

// 探测本地/远程嵌入服务。
// 注意：baseUrl 一般是 OpenAI 兼容路径（以 /v1 结尾），而 Ollama 的模型列表在
// 原生接口 /api/tags 上。所以要先用去掉 /v1 的 origin 试原生接口，再退回 /models。
const probe = async () => {
  const origin = baseUrl.replace(/\/v\d+$/, '');
  const attempts = [
    { url: origin + '/api/tags', parse: (b) => (b?.models ?? []).map((m) => String(m.name ?? '')) },
    { url: baseUrl + '/models', parse: (b) => (b?.data ?? []).map((m) => String(m.id ?? '')) },
    { url: origin + '/models', parse: (b) => (b?.data ?? []).map((m) => String(m.id ?? '')) },
  ];
  let lastError = null;
  for (const attempt of attempts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await fetch(attempt.url, { signal: controller.signal });
      if (!res.ok) { lastError = 'HTTP ' + res.status + ' @ ' + attempt.url; continue; }
      const body = await res.json();
      return { reachable: true, names: attempt.parse(body), via: attempt.url };
    } catch (error) {
      lastError = (error?.name === 'AbortError' ? 'timeout' : String(error?.message ?? error)) + ' @ ' + attempt.url;
    } finally {
      clearTimeout(timer);
    }
  }
  return { reachable: false, error: lastError };
};

const r = await probe();
if (!r.reachable) {
  out({
    ok: false,
    state: 'service-down',
    title: '配置要求语义嵌入，但服务连不上：' + baseUrl,
    lines: [
      '插件会退化成"查不到语义"（每次查询都会标记 semantic: unavailable，不会静默假装成功）。',
    ],
    hint: '先启动 Ollama（`ollama serve` 或桌面版），确认 ' + baseUrl + ' 能访问，再重跑本脚本。',
  }, 1);
}

const hasModel = r.names.some((n) => n === model || n.startsWith(model + ':'));
if (!hasModel) {
  out({
    ok: false,
    state: 'model-missing',
    title: '服务在，但没有模型：' + model,
    lines: ['已装模型：' + (r.names.length ? r.names.join(', ') : '(无)')],
    hint: '运行 `ollama pull ' + model + '`（约 446 MB）。',
  }, 1);
}

out({
  ok: true,
  state: 'ready',
  title: '语义嵌入可用',
  lines: ['服务：' + baseUrl, '模型：' + model],
}, 0);
