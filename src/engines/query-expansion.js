// 查询扩展词表（2026-12-06 · 路线 A 手写版）
//
// 只写「人话 → 库里真出现过的说法」，每条规则都必须能指回一条真实记忆，
// 不是通用同义词库。命中规则后，每个 variant 单独做一次 FTS（不是拼成长查询）：
// 拼长查询会被 24 个 bigram 的 OR 稀释，实测 key-vault 从第 5 掉到第 18。
//
// 维护约定：
// - 新增一条，先看审计\lab 里那次实验的漏召回原文（触发词必须真的在原文里出现过）
// - variant 越具体越好；通用词（模板/人设/上线）会被检索层的特异性闸门挡掉
// - 规则按序匹配，同一查询命中多条规则时合并去重，最多取前 MAX_VARIANTS 个

const MAX_VARIANTS = 8;

export const QUERY_EXPANSIONS = Object.freeze([
  {
    re: /密钥|凭据|key.?vault/i,
    variants: ['key-vault', 'keyvault', '密钥库', '凭据', 'credential', 'isTrusted'],
    note: '「密钥保管」那条实际记在 key-vault 名下（trace_ref）',
  },
  {
    re: /内部状态|驱力|驱动力|激素|多巴胺|皮质醇|状态描述/,
    variants: ['驱动力', '激素', '多巴胺', '皮质醇', '状态描述', '喂给模型', '提示词'],
    note: '「内部状态有没有影响输出」原文写成 驱动力/激素/多巴胺/喂给模型（trace_ref）',
  },
  {
    re: /渠道|发包|发布|npm|github|一键包/i,
    variants: ['npm', 'GitHub', '一键包', 'oneclick', 'release', 'zip', '三渠道'],
    note: '发版三渠道 = npm / GitHub release / 一键包 zip（trace_ref）',
  },
  {
    re: /体检|审计|僵尸|过期/,
    variants: ['cortex_audit', 'healthcheck'],
    note: '「全面体检」在工具名里是 cortex_audit / healthcheck；僵尸/过期 这类词查询里通常自带，不再作为变体（trace_ref）',
  },
  {
    re: /经验库|破妄|powang|经验桥|工程经验/,
    variants: ['powang', '破妄', '经验桥', 'cortex_import_powang', '导入'],
    note: '「两边的经验库」= powang 破妄 ↔ cortex，桥工具叫 cortex_import_powang（trace_ref）',
  },
  {
    re: /人格模板|人设|货架|给外人/,
    variants: ['货架', '外人', '产品', '人设', '模板', '商品'],
    note: '「人格模板是商品」原文写 产品/货架/给外人看（trace_ref；该痕迹已归档，本规则未被探针验证）',
  },
  {
    re: /重启|装完/,
    variants: ['重启', '验证', '上线', '生效', 'cortex_audit', 'cortex_intention'],
    note: '「重启后两个工具能用了」原文写 上线/生效/cortex_audit/cortex_intention（trace_ref）',
  },
]);

export function expansionVariants(query) {
  const value = String(query ?? '');
  if (!value) return [];
  const out = [];
  for (const rule of QUERY_EXPANSIONS) {
    if (!rule.re.test(value)) continue;
    for (const variant of rule.variants) out.push(variant);
  }
  return [...new Set(out)].filter(Boolean).slice(0, MAX_VARIANTS);
}
