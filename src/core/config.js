import os from 'node:os';
import path from 'node:path';
import { clamp } from './time.js';
import { profileDataRoot } from './profile.js';

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const DEFAULT_ROOT = process.env.CORTEX_HOME || path.join(DSH_HOME, 'cortex-memory');

export const DEFAULT_CONFIG = Object.freeze({
  dataRoot: DEFAULT_ROOT,
  dbFile: path.join(DEFAULT_ROOT, 'cortex.sqlite'),
  scope: 'global',
  persona: Object.freeze({ selfName: '助手', userAddress: '你' }),
  contextBudget: 2600,
  promptBudget: 2400,
  readOnlyScopes: Object.freeze([]),
  scopeWriteGrants: Object.freeze([]),
  // 2026-12-11（A 组，淬审查 P1）：附件检查/提取的目录白名单。
  // 空数组 = 不限制（默认，保持原行为）；填了就只认这些目录。
  attachmentRoots: Object.freeze([]),
  identityBudget: 400,
  // 2026-11-29：fit 修好单位后 800 是「真 800 token」，工作记忆会独吞并挤掉尾注/意图。
  // 收到 700，留出后段的份额（实测总注入 ~1530/1600）。
  workingBudget: 700,
  // 2026-12-04：工作记忆按道分预算。work 道默认 0（工程模式才给 800），
  // 让技能/关系/意图在普通模式下能进来；self 道守身份情感，life 道守生活日常。
  workingBudgetSelf: 400,
  workingBudgetLife: 250,
  workingBudgetWork: 800,
  workingTtlDays: 7,
  goalsBudget: 300,
  skillsBudget: 200,
  relationsBudget: 150,
  intentionsBudget: 100,
  // 2026-11-29：playbook 段预算（原来硬编码 260，只放得下 2 条长规则）。420 能放 3-4 条。
  playbookBudget: 400,
  // 2026-11-29：护栏白名单。投票只表达「有用」，表达不了「重要」；
  // 实测：投完票后「中文/JSON 别用 PowerShell」靠 created_at 把「用户划的线」顶掉。
  // 白名单里的规则在 playbook.render 永远排最前。
  playbookPinned: Object.freeze([]),
  recallTimeoutMs: 1200,
  recentMinMatch: 0.12,
  recentImportanceFloor: 0.8,
  injectionGate: true,
  recallSharing: false,
  evolution: Object.freeze({
    autoActivate: true,
    maxPerDay: 4,
    minIntervalMs: 3600000,
    canaryTicks: 3,
    rollbackOnError: true,
  }),
  allowRestoreOutsideRoot: false,
  ftsLimit: 40,
  vectorEnabled: false,
  vectorAnnMin: 20000,
  vectorAnnEngine: 'hnsw',
  vectorAnnEndpoint: '',
  vectorAnnTimeoutMs: 800,
  llmEnabled: false,
  asyncJobs: true,
  // 2026-12-10 T2：LLM 成本台账。默认开；enabled=false 时调用点直接跳过（零 INSERT）。
  // retainDays 只在「每天首次记账」时滚动清理，不在每次写入时扫表。
  // estimatePerMillion=0 表示只记 tokens、不折算金额（价格会变，不做硬编码）。
  cost: Object.freeze({
    enabled: true,
    retainDays: 365,
    estimatePerMillion: 0,
  }),
  dsr: Object.freeze({
    decay: -0.5,
    requestRetention: 0.9,
    maximumStability: 3650,
    archiveRetrievability: 0.35,
    archiveImportance: 0.35,
    minAgeDays: 14,
    reviewCap: 60,
    // 2026-11-26：写入时按 kind/importance/salience/valence 计算初值稳定性。
    // 关掉即回到 0.4.x 的旧行为（一律 stability=1）。
    initialStability: true,
  }),
  compression: Object.freeze({
    coverageThreshold: 0.8,
    minAgeDays: 7,
    keepEvidencePointers: true,
  }),
  // 2026-11-26：自我写入的闸。手动反思必须有外部硬证据（被纠正/失败/反对）；
  // 定时巩固（auto/backfill）不受此限。
  selfWrite: Object.freeze({
    reflectionRequiresEvidence: true,
  }),
  // 2026-11-27 助手自建：工程模式。大工程期间 coherence/safety 只升不降、energy 不扣，
  // 避免长篇技术讨论被当成威胁，把仪表打穿。
  selfDesign: Object.freeze({
    mode: false,
    floorCoherence: 0.3,
    floorSafety: 0.2,
    // 2026-12-04：工程模式与破妄（powang）软绑定。开工程模式时尝试唤醒破妄，
    // 失败只记 warning，不阻断。任何同时装了 dsh-cortex 和 dsh-powang 的 profile 都适用。
    powangBind: true,
  }),
  features: Object.freeze({
    recall: true,
    capture: true,
    reflect: true,
    growth: true,
    vector: false,
    vectorAnn: false,
    vectorAnnExternal: false,
    attachmentReader: false,
    graph: true,
    llm: false,
    autoDiary: false,
    autoDream: false,
    autoFeeling: false,
    autoEvolve: false,
    aiOnlyLife: false,
    autoGraphCandidates: false,
    aiEdgeReview: false,
    webSearch: false,
  }),
});

function numeric(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

function textPath(value, fallback, base = null) {
  if (typeof value !== 'string' || value.trim() === '') return fallback;
  const trimmed = value.trim();
  if (trimmed === ':memory:' || path.isAbsolute(trimmed)) return trimmed;
  return path.resolve(base || process.cwd(), trimmed);
}

export function normalizeConfig(raw = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const dataRoot = textPath(input.dataRoot, process.env.CORTEX_HOME || profileDataRoot());
  const dbFile = textPath(input.dbFile, path.join(dataRoot, 'cortex.sqlite'), dataRoot);
  const dsrInput = input.dsr && typeof input.dsr === 'object' ? input.dsr : {};
  const compressionInput = input.compression && typeof input.compression === 'object' ? input.compression : {};
  const featuresInput = input.features && typeof input.features === 'object' ? input.features : {};
  const personaInput = input.persona && typeof input.persona === 'object' ? input.persona : {};
  const evolutionInput = input.evolution && typeof input.evolution === 'object' ? input.evolution : {};
  const selfWriteInput = input.selfWrite && typeof input.selfWrite === 'object' ? input.selfWrite : {};
  const costInput = input.cost && typeof input.cost === 'object' ? input.cost : {};
  const scope = typeof input.scope === 'string' && input.scope.trim() ? input.scope.trim() : DEFAULT_CONFIG.scope;

  return Object.freeze({
    ...DEFAULT_CONFIG,
    ...input,
    dataRoot,
    dbFile,
    scope,
    persona: Object.freeze({
      selfName: (typeof personaInput.selfName === 'string' && personaInput.selfName.trim() ? personaInput.selfName.trim() : DEFAULT_CONFIG.persona.selfName).slice(0, 24),
      userAddress: (typeof personaInput.userAddress === 'string' && personaInput.userAddress.trim() ? personaInput.userAddress.trim() : DEFAULT_CONFIG.persona.userAddress).slice(0, 24),
    }),
    readOnlyScopes: Object.freeze(Array.isArray(input.readOnlyScopes)
      ? [...new Set(input.readOnlyScopes.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim()).slice(0, 100))]
      : []),
    // 2026-12-11（A 组）：附件白名单也是字符串数组，最多 50 条，去空白、去重。
    attachmentRoots: Object.freeze(Array.isArray(input.attachmentRoots)
      ? [...new Set(input.attachmentRoots.filter((value) => typeof value === 'string' && value.trim()).map((value) => value.trim()).slice(0, 50))]
      : []),
    scopeWriteGrants: Object.freeze((() => {
      if (!Array.isArray(input.scopeWriteGrants)) return [];
      const out = [];
      const seen = new Set();
      for (const raw of input.scopeWriteGrants) {
        if (typeof raw === 'string' && /^[^:\s]+:\S+$/.test(raw.trim())) {
          const grant = raw.trim();
          const key = `${grant}\u0000`;
          if (!seen.has(key)) { seen.add(key); out.push(Object.freeze({ grant, until: null })); }
          continue;
        }
        if (raw && typeof raw === 'object' && typeof raw.grant === 'string' && /^[^:\s]+:\S+$/.test(raw.grant.trim())) {
          const grant = raw.grant.trim();
          const until = raw.until == null ? null : String(raw.until).trim();
          if (until && !Number.isFinite(Date.parse(until))) continue;
          const key = `${grant}\u0000${until ?? ''}`;
          if (!seen.has(key)) { seen.add(key); out.push(Object.freeze({ grant, until: until || null })); }
        }
        if (out.length >= 200) break;
      }
      return out;
    })()),
    contextBudget: numeric(input.contextBudget, DEFAULT_CONFIG.contextBudget, 256, 20000),
    promptBudget: numeric(input.promptBudget, DEFAULT_CONFIG.promptBudget, 256, 8000),
    identityBudget: numeric(input.identityBudget, DEFAULT_CONFIG.identityBudget, 64, 4000),
    workingBudget: numeric(input.workingBudget, DEFAULT_CONFIG.workingBudget, 128, 8000),
    workingBudgetSelf: numeric(input.workingBudgetSelf, DEFAULT_CONFIG.workingBudgetSelf, 0, 4000),
    workingBudgetLife: numeric(input.workingBudgetLife, DEFAULT_CONFIG.workingBudgetLife, 0, 4000),
    workingBudgetWork: numeric(input.workingBudgetWork, DEFAULT_CONFIG.workingBudgetWork, 0, 8000),
    workingTtlDays: numeric(input.workingTtlDays, DEFAULT_CONFIG.workingTtlDays, 1, 365),
    goalsBudget: numeric(input.goalsBudget, DEFAULT_CONFIG.goalsBudget, 0, 4000),
    skillsBudget: numeric(input.skillsBudget, DEFAULT_CONFIG.skillsBudget, 0, 4000),
    relationsBudget: numeric(input.relationsBudget, DEFAULT_CONFIG.relationsBudget, 0, 4000),
    intentionsBudget: numeric(input.intentionsBudget, DEFAULT_CONFIG.intentionsBudget, 0, 4000),
    selfDesign: Object.freeze({
      mode: input.selfDesign?.mode === true,
      floorCoherence: numeric(input.selfDesign?.floorCoherence, DEFAULT_CONFIG.selfDesign.floorCoherence, 0, 1),
      floorSafety: numeric(input.selfDesign?.floorSafety, DEFAULT_CONFIG.selfDesign.floorSafety, 0, 1),
      powangBind: input.selfDesign?.powangBind !== false,
    }),
    playbookBudget: numeric(input.playbookBudget, DEFAULT_CONFIG.playbookBudget, 100, 2000),
    // 2026-11-29：护栏白名单（规则 id 数组，最多 20 条）
    playbookPinned: Object.freeze((() => {
      const raw = input.playbookPinned;
      const out = [];
      const seen = new Set();
      if (Array.isArray(raw)) {
        for (const item of raw) {
          const id = String(item ?? '').trim();
          if (!id || seen.has(id)) continue;
          seen.add(id);
          out.push(id);
          if (out.length >= 3) break;
        }
      }
      return out;
    })()),
    recallTimeoutMs: numeric(input.recallTimeoutMs, DEFAULT_CONFIG.recallTimeoutMs, 100, 5000),
    recentMinMatch: numeric(input.recentMinMatch, DEFAULT_CONFIG.recentMinMatch, 0, 1),
    recentImportanceFloor: numeric(input.recentImportanceFloor, DEFAULT_CONFIG.recentImportanceFloor, 0, 1),
    injectionGate: input.injectionGate !== false,
    recallSharing: input.recallSharing === true,
    evolution: Object.freeze({
      autoActivate: evolutionInput.autoActivate !== false,
      maxPerDay: numeric(evolutionInput.maxPerDay, DEFAULT_CONFIG.evolution.maxPerDay, 0, 96),
      minIntervalMs: numeric(evolutionInput.minIntervalMs, DEFAULT_CONFIG.evolution.minIntervalMs, 0, 86_400_000),
      canaryTicks: numeric(evolutionInput.canaryTicks, DEFAULT_CONFIG.evolution.canaryTicks, 0, 100),
      rollbackOnError: evolutionInput.rollbackOnError !== false,
    }),
    allowRestoreOutsideRoot: input.allowRestoreOutsideRoot === true,
    ftsLimit: numeric(input.ftsLimit, DEFAULT_CONFIG.ftsLimit, 1, 200),
    vectorEnabled: input.vectorEnabled === true,
    llmEnabled: input.llmEnabled === true,
    asyncJobs: input.asyncJobs !== false,
    cost: Object.freeze({
      enabled: costInput.enabled !== false,
      retainDays: numeric(costInput.retainDays, DEFAULT_CONFIG.cost.retainDays, 1, 3650),
      estimatePerMillion: numeric(costInput.estimatePerMillion, DEFAULT_CONFIG.cost.estimatePerMillion, 0, 1e9),
    }),
    dsr: Object.freeze({
      decay: numeric(dsrInput.decay, DEFAULT_CONFIG.dsr.decay, -1, -0.1),
      requestRetention: numeric(dsrInput.requestRetention, DEFAULT_CONFIG.dsr.requestRetention, 0.5, 0.99),
      maximumStability: numeric(dsrInput.maximumStability, DEFAULT_CONFIG.dsr.maximumStability, 30, 36500),
      archiveRetrievability: numeric(dsrInput.archiveRetrievability, DEFAULT_CONFIG.dsr.archiveRetrievability, 0.01, 0.9),
      archiveImportance: numeric(dsrInput.archiveImportance, DEFAULT_CONFIG.dsr.archiveImportance, 0, 1),
      minAgeDays: numeric(dsrInput.minAgeDays, DEFAULT_CONFIG.dsr.minAgeDays, 0, 3650),
      reviewCap: numeric(dsrInput.reviewCap, DEFAULT_CONFIG.dsr.reviewCap, 1, 3650),
      initialStability: dsrInput.initialStability !== false,
    }),
    compression: Object.freeze({
      coverageThreshold: numeric(compressionInput.coverageThreshold, DEFAULT_CONFIG.compression.coverageThreshold, 0.1, 1),
      minAgeDays: numeric(compressionInput.minAgeDays, DEFAULT_CONFIG.compression.minAgeDays, 0, 3650),
      keepEvidencePointers: compressionInput.keepEvidencePointers !== false,
    }),
    selfWrite: Object.freeze({
      reflectionRequiresEvidence: selfWriteInput.reflectionRequiresEvidence !== false,
    }),
    features: Object.freeze({
      ...DEFAULT_CONFIG.features,
      ...featuresInput,
      recall: featuresInput.recall !== false,
      capture: featuresInput.capture !== false,
      reflect: featuresInput.reflect !== false,
      growth: featuresInput.growth !== false,
      vector: featuresInput.vector === true,
      graph: featuresInput.graph !== false,
      llm: featuresInput.llm === true,
    }),
  });
}

export function validateConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('config must be an object');
  if (!config.dbFile) throw new Error('dbFile is required');
  return config;
}
