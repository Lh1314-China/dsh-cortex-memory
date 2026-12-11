import { createCortex } from './src/service/cortex.js';
import { createToolDefinitions } from './src/tools/definitions.js';
import { createHostRuntime } from './src/host/runtime.js';
import { mountApi } from './src/api/routes.js';
import { assembleSystemPrompt } from './src/prompt/assemble.js';
import { createLlmAdapter } from './src/llm/adapter.js';
import { createScheduler } from './src/host/scheduler.js';
import { effectiveFeatures } from './src/core/feature-overrides.js';
import { createWebSearch } from './src/web/search.js';

export const name = 'cortex';
export const inject = ['tools', 'systemPrompt'];

let Schema = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  Schema = mod.default ?? mod;
} catch {
  Schema = null;
}

export const Config = Schema ? Schema.object({
  dataRoot: Schema.string().description('Cortex 数据目录（默认 DSH_HOME/cortex-memory；旧库由迁移脚本复制）'),
  dbFile: Schema.string().description('SQLite 文件；默认 dataRoot/cortex.sqlite'),
  scope: Schema.string().default('global').description('默认 scope'),
  persona: Schema.object({
    selfName: Schema.string().default('助手').description('助手自称；默认中性'),
    userAddress: Schema.string().default('你').description('用户称呼；默认中性'),
    userAliases: Schema.array(Schema.string()).default([]).description('用户的其他叫法（如 用户），统一归到 userAddress 名下'),
  }).description('人格称呼配置'),
  readOnlyScopes: Schema.array(Schema.string()).default([]).description('只读共享 scope 列表'),
  // 2026-12-11（A 组，淬审查 P1）：附件检查/提取的目录白名单；空数组 = 不限制（默认）
  attachmentRoots: Schema.array(Schema.string()).default([]).description('附件检查允许读取的目录白名单；空数组=不限制'),
  scopeWriteGrants: Schema.array(Schema.any()).default([]).description('显式写授权：scope:agent 或 {grant, until}'),
  contextBudget: Schema.natural().default(2600).description('检索注入的 token 预算'),
  promptBudget: Schema.natural().default(2400).description('常驻自我/工作记忆提示词预算'),
  // 2026-12-04：工作记忆分道预算（与 src/core/config.js 的 DEFAULT_CONFIG 同源）。
  // Schema 默认值会被 profile cordis.patch.yml 的同名键覆盖，改这里只是兜底。
  workingBudgetSelf: Schema.natural().default(400).description('工作记忆 self 道预算（身份/情感/关系）'),
  workingBudgetLife: Schema.natural().default(250).description('工作记忆 life 道预算（生活日常）'),
  workingBudgetWork: Schema.natural().default(800).description('工作记忆 work 道预算（仅工程模式生效）'),
  goalsBudget: Schema.natural().default(300).description('当前目标段预算'),
  skillsBudget: Schema.natural().default(200).description('技能段预算'),
  relationsBudget: Schema.natural().default(150).description('关系模型段预算'),
  intentionsBudget: Schema.natural().default(100).description('待处理意图段预算'),
  // 2026-11-29：护栏白名单（准则 id）——排在最前，不被同票的手艺条按创建时间顶掉
  playbookPinned: Schema.array(Schema.string()).default([]).description('永远排最前的准则 id（护栏）；投票表达「有用」，表达不了「重要」'),
  playbookBudget: Schema.natural().default(400).description('工作准则段的 token 预算；白名单护栏全文，其余超 80 字截断并给全文指针'),
  recallTimeoutMs: Schema.natural().default(1200).description('前台召回硬截止'),
  asyncJobs: Schema.boolean().default(true).description('允许后台任务'),
  captureSubagents: Schema.boolean().default(false).description('是否把子代理会话也写入记忆'),
  captureMaxChars: Schema.natural().default(4000).description('单轮捕获正文上限；超出截断'),
  maxContentChars: Schema.natural().default(8000).description('单条记忆正文硬上限；超出截断'),
  touchOnRecall: Schema.boolean().default(true).description('召回时回写 access_count / last_access_at（DSR 复习信号）'),
  touchMinIntervalMs: Schema.natural().default(300000).description('同一条记忆两次 access 回写的最小间隔；防每步召回灌水'),
  touchMaxIntervalMs: Schema.natural().default(21600000).description('间隔随访问次数翻倍后的上限（默认 6 小时）'),
  workingTtlDays: Schema.natural().default(7).description('工作记忆里未置顶且多久没更新就清掉（天）'),
  vectorBackfillBatch: Schema.natural().default(200).description('每次心跳最多排队的缺失向量条数'),
  vectorDrainBatch: Schema.natural().default(50).description('每次心跳最多真正嵌入的条数'),
  vectorDrainBudgetMs: Schema.natural().default(45000).description('一次向量回填最多占用的毫秒数；到点就停，下一轮继续'),
  vectorEnabled: Schema.boolean().default(false).description('启用向量检索（默认用离线 hash embedder 兜底）'),
  vectorAnnMin: Schema.natural().default(20000).description('向量 ANN 生效的最小条数'),
  vectorAnnEngine: Schema.string().default('hnsw').description('ANN 引擎：hnsw（默认）或 nsw（旧实现）'),
  vectorAnnEndpoint: Schema.string().default('').description('外置 ANN HTTP endpoint；空则不用外置'),
  vectorAnnTimeoutMs: Schema.natural().default(800).description('外置 ANN 超时毫秒'),
  scheduler: Schema.boolean().default(true).description('启用宿主心跳（安全自主 tick/作业/保留计划）'),
  schedulerIntervalMs: Schema.natural().default(60000).description('心跳间隔毫秒'),
  injectionGate: Schema.boolean().default(true).description('只过滤注入 prompt 的弱相关候选；cortex_search 仍返回全量'),  recentMinMatch: Schema.number().default(0.12).description('注入层近期候选最低匹配度'),
  recentImportanceFloor: Schema.number().default(0.8).description('注入层允许重要度豁免的最低重要度；默认保持 0.4.11 行为'),
  recallSharing: Schema.boolean().default(false).description('允许所有会话共享同一份召回块；默认按 session 隔离'),
  evolution: Schema.object({
    autoActivate: Schema.boolean().default(true).description('允许自我进化在护栏内自动激活候选策略'),
    maxPerDay: Schema.natural().default(4).description('每天自动激活上限'),
    minIntervalMs: Schema.natural().default(3600000).description('两次自动激活的最小间隔毫秒'),
    canaryTicks: Schema.natural().default(3).description('候选策略观察多少个健康心跳后才算稳定'),
    rollbackOnError: Schema.boolean().default(true).description('观察期内自检失败则自动回滚'),
  }).description('自我进化的护栏（保留自主性，只限制爆炸半径）'),
  allowRestoreOutsideRoot: Schema.boolean().default(false).description('允许 guard 恢复到 dataRoot 外；默认禁止'),
  webSearchProvider: Schema.string().default('wikipedia').description('无宿主 web 服务时的兜底：wikipedia | searxng | none'),
  webSearchEndpoint: Schema.string().default('http://127.0.0.1:8080').description('SearXNG endpoint（provider=searxng 时使用）'),
  webSearchLanguage: Schema.string().default('zh').description('联网检索语言'),
  webSearchMaxResults: Schema.natural().default(3).description('每次联网检索返回条数上限'),
  maxCallsPerHour: Schema.natural().default(120).description('检索调用预算（宿主 prefetch 不计入）'),
  rerankEnabled: Schema.boolean().default(false).description('QA 可选 HTTP rerank（默认关）'),
  rerankBaseUrl: Schema.string().default('').description('rerank 服务根地址，例如 http://127.0.0.1:9000/v1'),
  rerankModel: Schema.string().default('bge-reranker-base').description('rerank 模型名'),
  rerankApiKey: Schema.string().default('').description('rerank Bearer key（可选，注意本机配置安全）'),
  rerankTimeoutMs: Schema.natural().default(15000).description('rerank 超时毫秒'),
  embeddingProvider: Schema.string().default('hash').description('hash | openai（远程 embedder，默认关）'),
  embeddingBaseUrl: Schema.string().default('').description('远程 embedder 根地址，例如 http://127.0.0.1:9000/v1'),
  embeddingModel: Schema.string().default('text-embedding-3-small').description('远程 embedder 模型名'),
  embeddingDim: Schema.natural().default(1536).description('远程 embedder 维度'),
  embeddingApiKey: Schema.string().default('').description('远程 embedder key（可选）'),
  embeddingTimeoutMs: Schema.natural().default(15000).description('远程 embedder 超时毫秒'),
  cost: Schema.object({
    enabled: Schema.boolean().default(true).description('记录 LLM 调用成本台账；关闭即调用点直接跳过（零 INSERT）'),
    retainDays: Schema.natural().default(365).description('滚动清理天数（每天首次记账时清一次）'),
    estimatePerMillion: Schema.number().default(0).description('每百万 token 估价；0 = 只记 tokens，不折算金额'),
  }).description('LLM 成本看板'),
  features: Schema.object({
    recall: Schema.boolean().default(true),
    capture: Schema.boolean().default(true),
    reflect: Schema.boolean().default(true),
    growth: Schema.boolean().default(true),
    vector: Schema.boolean().default(false),
    vectorAnn: Schema.boolean().default(false),
    vectorAnnExternal: Schema.boolean().default(false),
    attachmentReader: Schema.boolean().default(false),
    graph: Schema.boolean().default(true),
    llm: Schema.boolean().default(false),
    api: Schema.boolean().default(true),
    autoFacts: Schema.boolean().default(false),
    autoDiary: Schema.boolean().default(false),
    autoDream: Schema.boolean().default(false),
    autoSleep: Schema.boolean().default(false),
    autoFeeling: Schema.boolean().default(false),
    autoEvolve: Schema.boolean().default(false),
    aiOnlyLife: Schema.boolean().default(false),
    autoGraphCandidates: Schema.boolean().default(false),
    aiEdgeReview: Schema.boolean().default(false),
    webSearch: Schema.boolean().default(false),
    llmFacts: Schema.boolean().default(false),
    tieredRecall: Schema.boolean().default(true),
    consolidateOnSleep: Schema.boolean().default(true),
    consolidateOnTick: Schema.boolean().default(false),
    consolidateOnTraceDelta: Schema.boolean().default(false),
    consolidateTraceDelta: Schema.number().default(20).description('新增活跃痕迹达到多少条才自动巩固'),
    consolidateTraceGapMinutes: Schema.number().default(30).description('两次自动巩固的最小间隔（分钟）'),
    inhibition: Schema.boolean().default(false),
  }).description('功能开关'),
  inhibitionStrength: Schema.number().default(0.35).description('抑制对排序的最大削弱比例'),
  inhibitionHalfLifeDays: Schema.number().default(14).description('抑制的半衰期（天）'),
  inhibitionStep: Schema.number().default(0.15).description('每次被相似竞争者挤掉时抑制的增量'),
  inhibitionCompetitorSim: Schema.number().default(0.5).description('判定「竞争者」的相似度下限'),
}) : undefined;

function selfText(cortex) {
  try {
    const snapshot = cortex.self();
    const { self, identity, relationships, intentions } = snapshot;
    const drives = Object.entries(self.drives).map(([key, value]) => `${key} ${Math.round(value * 100)}`).join(' / ');
    const lines = [
      '## 自我状态（参考，不是 shiori 记忆）',
      `- 阶段：${self.stage} · 驱力：${drives}`,
      `- 情绪：valence ${self.mood.valence.toFixed(2)} / arousal ${self.mood.arousal.toFixed(2)} / energy ${self.mood.energy.toFixed(2)}`,
    ];
    if (identity) lines.push(`- 身份 v${identity.version}：${identity.content.narrative}`);
    if (relationships.length) {
      lines.push(`- 关系：${relationships.map((item) => `${item.target} 信任 ${Math.round(item.trust * 100)}% / 在乎 ${Math.round(item.care * 100)}%`).join('；')}`);
    }
    if (intentions.length) lines.push(`- 主动意图：${intentions.map((item) => item.kind).join('、')}`);
    return lines.join('\n').slice(0, 1200);
  } catch {
    return '';
  }
}


export async function apply(ctx, config = {}) {
  let cortex = null;
  try {
    const effective = effectiveFeatures(config);
    config = { ...config, features: effective.features };
    const llm = config.features?.llm === true ? createLlmAdapter({ ctx, logger: ctx.logger, persona: config.persona }) : null;
    let webSearch = null;
    try {
      const web = ctx.get?.('web') ?? null;
      if (web && typeof web.search === 'function') webSearch = (request) => web.search(request);
      else if (config.features?.webSearch === true && config.webSearchProvider !== 'none') {
        const fallback = createWebSearch({
          provider: config.webSearchProvider ?? 'wikipedia',
          endpoint: config.webSearchEndpoint ?? 'http://127.0.0.1:8080',
          language: config.webSearchLanguage ?? 'zh',
          maxResults: config.webSearchMaxResults ?? 3,
        });
        webSearch = (request) => fallback.search(request);
      }
    } catch {
      webSearch = null;
    }
    cortex = createCortex({ config, logger: ctx.logger, llm, webSearch });
  } catch (error) {
    try {
      ctx.logger?.error?.(`cortex: init failed: ${error instanceof Error ? error.message : String(error)}`);
    } catch {
      /* logging must not break the profile */
    }
    // 2026-12-10 audit fix N-1b: fail loudly. Returning here let the host believe
    // the plugin had loaded while cortex ran with zero tools and zero prompt section.
    throw error;
  }

  ctx.effect(() => {
    const disposers = [];
    const runtime = (config.features?.capture !== false || config.features?.recall !== false)
      ? createHostRuntime({ cortex, config, logger: ctx.logger })
      : null;
    const scheduler = config.scheduler !== false
      ? createScheduler({ cortex, intervalMs: config.schedulerIntervalMs ?? 60000, logger: ctx.logger, consolidateOnTick: config.features?.llm === true && config.features?.consolidateOnTick === true, isIdle: () => runtime?.isIdle?.() ?? true })
      : null;
    try {
      for (const tool of createToolDefinitions(cortex)) disposers.push(ctx.tools.register(tool));
      if (runtime) disposers.push(runtime.attach(ctx));
      if (scheduler) scheduler.start();
      if (config.features?.api !== false) disposers.push(mountApi(ctx, {
        cortex,
        logger: ctx.logger,
        getExtractor: () => ctx.get?.('cortexExtractor') ?? null,
      }));
      if (typeof ctx.systemPrompt?.section === 'function') {
        disposers.push(ctx.systemPrompt.section({
          name: 'cortex-self',
          order: 1.05,
          text: (context) => assembleSystemPrompt(cortex, {
            budgetTokens: config.promptBudget ?? 2400,
            recall: runtime?.recallText(context) ?? '',
          }).text,
        }));
      }
      if (typeof ctx.provide === 'function') {
        const disposeService = ctx.provide('cortex', {
          search: cortex.search,
          get: cortex.get,
          write: cortex.write,
          ingestExtractedText: cortex.ingestExtractedText,
          self: cortex.self,
          health: cortex.health,
          // Companion plugins (dsh-cortex-agency) ride the host heartbeat and
          // write through the public write() path.
          // 2026-12-05 夜（允复核指出）：这里原来写「they never reach into the DB」，是假的 ——
          // 下面把完整 repos 递了出去（repos: cortex.repos），拿到它的伴生插件可以直接
          // traces.update / traces.remove，绕过工具层、也不进 audit。目前只有 agency 用它
          // 做只读（engine.js:103 只调 list/listSince，且有 ?? null 兜底）。
          // 收窄留到安全体系那一轮再做，现在只把注释改成实话。
          onTick: cortex.onTick,
          // 2026-12-09 助手：scheduler.js:501 无条件调 cortex.emitTick(report)，
          // 但门面此前只暴露 onTick、没暴露 emitTick —— 于是 if (cortex.emitTick) 恒为假，
          // companion 注册的 listener 永不触发，心跳静默死（agency 停了 3.86 天）。
          emitTick: cortex.emitTick,
          llm: cortex.llm,
          config: cortex.config,
          // 2026-12-05 助手：伴生插件的结构化通道。
          // 之前这里只有 9 个字段，导致 dsh-cortex-agency 的 submitGoal / listActiveGoals
          // 全是 undefined —— 12-03 那轮手工补丁写进去的目标一条都没落到库里，
          // 159 条沉思也永远进不了 prompt。以下 shim 只转发到已有的 store / alignment，
          // 不新增写路径，不绕过 scope 约束。
          working: cortex.working,
          goals: cortex.goals,
          repos: cortex.repos,
          submitGoal: (input = {}) => cortex.goals.add({
            ...input,
            scopeId: input.scopeId ?? cortex.config?.scope ?? 'global',
          }),
          listActiveGoals: (options = {}) => cortex.goals.list({
            status: 'active',
            limit: 100,
            ...options,
            scopeId: options.scopeId ?? cortex.config?.scope ?? 'global',
          }),
          updateGoal: (id, patch = {}) => cortex.goals.update(id, patch),
          claimIntent: (options = {}) => cortex.alignment.claim({
            ...options,
            scopeId: options.scopeId ?? cortex.config?.scope ?? 'global',
          }),
          observeIntent: (options = {}) => cortex.alignment.observe(options),
        });
        if (typeof disposeService === 'function') disposers.push(disposeService);
      }
    } catch (error) {
      // 2026-12-10 audit fix D-1: stop the scheduler and close the DB before rethrowing,
      // so a failed assembly cannot leave a ghost heartbeat + an open SQLite handle.
      try { scheduler?.stop(); } catch { /* keep original */ }
      for (const dispose of disposers.reverse()) {
        try { dispose?.(); } catch { /* keep original */ }
      }
      try { cortex.close(); } catch { /* keep original */ }
      throw error;
    }
    return () => {
      if (scheduler) scheduler.stop();
      for (const dispose of disposers.reverse()) {
        try { dispose?.(); } catch { /* unloading is quiet */ }
      }
      try { cortex.close(); } catch { /* closing is best-effort */ }
    };
  }, 'cortex: tools + prompt');

  ctx.logger?.info?.(`cortex: ready（db=${cortex.config.dbFile}，scope=${cortex.config.scope}）`);
}

