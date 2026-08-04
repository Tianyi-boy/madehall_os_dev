#!/usr/bin/env node
/**
 * check-req-coverage.mjs — PRD 覆盖矩阵校验（SOP-1 §6.4 / AGENTS.md 附录）
 *
 * 用法：node scripts/check-req-coverage.mjs --phase=p3|p4|p5
 *   判据＝退出码 0。阶段规则写死在本脚本里，不由 Agent 临场判断。
 *
 * 检查项与启用阶段：
 *   1 schema 校验          p3 ✅  p4 ✅  p5 ✅
 *   2 反向全覆盖           p3 ✅  p4 ✅  p5 ✅
 *   3 正向可回指·seed      p3 ✅  p4 ✅  p5 ✅
 *   4 废止一致             p3 ✅  p4 ✅  p5 ✅
 *   5 正向可回指·六件套    p3 跳过 p4 ✅  p5 ✅
 *   6 pending 一致         p3 跳过 p4 ✅  p5 ✅
 *
 * 未生成的交付物一律「跳过而非放行」，跳过项必须打印在输出里，不得表述为通过。
 * 每次运行（含 p3）必须打印三数：已覆盖 X / 未验收 Y / 总 N。
 * Y 恒取自《未落值与待验证清单》；台账文件缺失时直接失败，不得按 Y=0 处理。
 *
 * 零依赖：内置面向本矩阵结构的严格 YAML 子集解析器（解析即 schema 校验的一部分）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const P = {
  prd: path.join(ROOT, 'docs/0.1种子文件(传统+AI)/传统种子文件/0.Madehall_PRD.md'),
  matrix: path.join(ROOT, 'docs/0.1种子文件(传统+AI)/PRD覆盖矩阵.yaml'),
  seed: path.join(ROOT, 'docs/0.1种子文件(传统+AI)/AI种子文件/Madehall-AI需求种子文档.md'),
  ledger: path.join(ROOT, 'docs/0.1种子文件(传统+AI)/未落值与待验证清单.md'),
};

const PHASES = ['p3', 'p4', 'p5'];
const DISPOSITIONS = ['seed', 'ui', 'type', 'rule', 'adr', 'api', 'spec', 'dropped'];
const REF_FIELDS = {
  ui: 'ui_refs',
  type: 'type_refs',
  rule: 'rule_ids',
  adr: 'adr_refs',
  api: 'api_refs',
  spec: 'spec_ids',
};
const ALLOWED_KEYS = new Set([
  'req_id', 'prd_anchor', 'disposition', 'seed_section',
  'ui_refs', 'type_refs', 'rule_ids', 'adr_refs', 'api_refs', 'spec_ids', 'drop_reason',
]);

// ── 参数 ───────────────────────────────────────────────────────────────────
const phaseArg = process.argv.slice(2).find((a) => a.startsWith('--phase='));
if (!phaseArg) {
  console.error('错误：必须提供 --phase 参数。用法：node scripts/check-req-coverage.mjs --phase=p3|p4|p5');
  process.exit(2);
}
const phase = phaseArg.slice('--phase='.length);
if (!PHASES.includes(phase)) {
  console.error(`错误：--phase 取值非法「${phase}」，只接受 ${PHASES.join(' | ')}`);
  process.exit(2);
}
const ENABLED = {
  check5: phase !== 'p3',
  check6: phase !== 'p3',
};

// ── 工具 ───────────────────────────────────────────────────────────────────
const failures = [];
const skipped = [];
function fail(check, msg) { failures.push({ check, msg }); }
function readOrDie(key, why) {
  if (!fs.existsSync(P[key])) {
    console.error(`致命：${why}\n  缺失文件：${path.relative(ROOT, P[key])}`);
    process.exit(1);
  }
  return fs.readFileSync(P[key], 'utf8');
}

// ── 输入（台账缺失＝直接失败，不得按 Y=0 处理）────────────────────────────
const prdText = readOrDie('prd', 'PRD vFinal 缺失，无法执行反向全覆盖检查。');
const matrixText = readOrDie('matrix', 'PRD 覆盖矩阵缺失。');
const seedText = readOrDie('seed', 'AI 需求种子文档缺失，无法执行正向可回指与废止一致检查。');
const ledgerText = readOrDie('ledger', '《未落值与待验证清单》缺失；Y 恒取自该台账，不得按 Y=0 处理。');

// ── 解析：PRD REQ-ID 全集 ─────────────────────────────────────────────────
const prdAnchors = [...prdText.matchAll(/<a id="(req-[a-z0-9-]+)"><\/a>/g)].map((m) => m[1]);
const prdIds = prdAnchors.map((a) => 'REQ-' + a.slice(4));
const prdAnchorOf = new Map(prdIds.map((id, i) => [id, prdAnchors[i]]));
const prdDup = prdIds.filter((id, i) => prdIds.indexOf(id) !== i);
if (prdDup.length) fail(2, `PRD 自身锚点重复：${[...new Set(prdDup)].join(', ')}`);
const N = new Set(prdIds).size;

// ── 解析：覆盖矩阵（严格子集解析器）────────────────────────────────────────
function parseMatrix(text) {
  const rows = [];
  const lines = text.split(/\r?\n/);
  let started = false;
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const lineNo = i + 1;
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    if (!started) {
      if (/^reqs:\s*$/.test(raw)) { started = true; continue; }
      fail(1, `第 ${lineNo} 行：顶层只允许 "reqs:" 与注释，实得「${raw.trim()}」`);
      continue;
    }
    const item = raw.match(/^ {2}- (\w+):\s*(.*)$/);
    if (item) {
      if (cur) rows.push(cur);
      cur = { __line: lineNo };
      assign(cur, item[1], item[2], lineNo);
      continue;
    }
    const kv = raw.match(/^ {4}(\w+):\s*(.*)$/);
    if (kv) {
      if (!cur) { fail(1, `第 ${lineNo} 行：字段出现在任何条目之前`); continue; }
      assign(cur, kv[1], kv[2], lineNo);
      continue;
    }
    fail(1, `第 ${lineNo} 行：缩进或格式非法「${raw}」（条目须为 "  - key: v"，字段须为 "    key: v"）`);
  }
  if (cur) rows.push(cur);
  return rows;

  function assign(obj, key, rawVal, lineNo) {
    if (!ALLOWED_KEYS.has(key)) { fail(1, `第 ${lineNo} 行：未知字段「${key}」（取值域＝${[...ALLOWED_KEYS].join('|')}）`); return; }
    if (key in obj) { fail(1, `第 ${lineNo} 行：字段「${key}」在同一条目内重复`); return; }
    obj[key] = parseVal(rawVal, lineNo, key);
  }
  function parseVal(v, lineNo, key) {
    const s = v.trim();
    if (s.startsWith('[')) {
      if (!s.endsWith(']')) { fail(1, `第 ${lineNo} 行：字段「${key}」的数组未闭合`); return []; }
      const inner = s.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map((x) => x.trim().replace(/^"(.*)"$/, '$1')).filter((x) => x !== '');
    }
    if (/^-?\d+$/.test(s)) return Number(s);
    return s.replace(/^"(.*)"$/, '$1');
  }
}
const rows = parseMatrix(matrixText);

// ── 解析：种子文档五节 + 附录 A 废止清单 ──────────────────────────────────
function splitSeed(text) {
  const secs = new Map();
  const dropEntries = new Map();
  const blocks = [];
  const lines = text.split(/\r?\n/);
  let cur = null;
  for (const line of lines) {
    const h2 = line.match(/^## (.+?)\s*$/);
    if (h2) { cur = { title: h2[1], body: [] }; blocks.push(cur); continue; }
    if (cur) cur.body.push(line);
  }
  for (const b of blocks) {
    const m = b.title.match(/^([1-5])\.\s/);
    if (m) secs.set(Number(m[1]), b.body.join('\n'));
    if (/^附录 A\b/.test(b.title)) {
      for (const line of b.body) {
        const h3 = line.match(/^### (D-[A-Z]) · (.+?)\s*$/);
        if (h3) dropEntries.set(h3[1], h3[2]);
      }
    }
  }
  return { secs, dropEntries };
}
const { secs: seedSections, dropEntries } = splitSeed(seedText);
for (const n of [1, 2, 3, 4, 5]) {
  if (!seedSections.has(n)) fail(3, `种子文档缺少第 ${n} 节（期望二级标题 "## ${n}. …"）`);
}

// ── 解析：未落值台账（Y 的唯一来源）────────────────────────────────────────
const ledgerIds = [];
for (const line of ledgerText.split(/\r?\n/)) {
  const m = line.match(/^\|\s*(🟡\d+|SPIKE-\d+)\s*\|/);
  if (m) ledgerIds.push(m[1]);
}
const ledgerSet = new Set(ledgerIds);
const ledgerDup = ledgerIds.filter((x, i) => ledgerIds.indexOf(x) !== i);
if (ledgerDup.length) fail(0, `台账编号重复：${[...new Set(ledgerDup)].join(', ')}`);
if (ledgerSet.size === 0) {
  console.error('致命：《未落值与待验证清单》未解析出任何条目（期望表行形如 "| 🟡1 | …" 或 "| SPIKE-1 | …"）；不得按 Y=0 处理。');
  process.exit(1);
}
const Y = ledgerSet.size;

// ── 检查 1 · schema ───────────────────────────────────────────────────────
const seen = new Map();
const okRows = new Set();
for (const r of rows) {
  const at = `矩阵第 ${r.__line} 行`;
  let rowOk = true;
  const bad = (m) => { fail(1, `${at}：${m}`); rowOk = false; };

  if (typeof r.req_id !== 'string' || !/^REQ-[0-9]+-[0-9]+$/.test(r.req_id || '')) { bad(`req_id 缺失或格式非法「${r.req_id}」`); }
  if (typeof r.prd_anchor !== 'string' || !r.prd_anchor) { bad('prd_anchor 恒必填'); }
  else if (r.req_id && prdAnchorOf.has(r.req_id) && r.prd_anchor !== `#${prdAnchorOf.get(r.req_id)}`) {
    bad(`prd_anchor「${r.prd_anchor}」与 PRD 实际锚点「#${prdAnchorOf.get(r.req_id)}」不一致`);
  }

  const disp = r.disposition;
  if (!Array.isArray(disp) || disp.length === 0) { bad('disposition 恒必填且非空'); }
  else {
    const illegal = disp.filter((d) => !DISPOSITIONS.includes(d));
    if (illegal.length) bad(`disposition 取值非法：${illegal.join(', ')}`);
    if (new Set(disp).size !== disp.length) bad('disposition 存在重复取值');
    const isDropped = disp.includes('dropped');
    if (isDropped && disp.length > 1) bad(`dropped 与其余取值互斥，实得 [${disp.join(', ')}]`);

    if (isDropped) {
      if (!r.drop_reason) bad('dropped 行必填 drop_reason');
      for (const f of ['seed_section', ...Object.values(REF_FIELDS)]) {
        if (f in r) bad(`dropped 行不得出现字段「${f}」`);
      }
    } else {
      if ('drop_reason' in r) bad('非 dropped 行不得出现 drop_reason');
      if (disp.includes('seed')) {
        if (!Number.isInteger(r.seed_section) || r.seed_section < 1 || r.seed_section > 5) {
          bad(`含 seed 必填 seed_section 且取值为 1–5，实得「${r.seed_section}」`);
        }
      } else if ('seed_section' in r) {
        bad('不含 seed 的行不得出现 seed_section');
      }
      // 条件必填的 *_refs/*_ids 属 P4 回填项（SOP-1 §一 产出表「P3 建，P4 回填」；
      // 检查 5 在 p3 跳过）。p3 不强制其非空，p4/p5 强制。
      if (phase !== 'p3') {
        for (const d of disp) {
          const f = REF_FIELDS[d];
          if (!f) continue;
          if (!Array.isArray(r[f]) || r[f].length === 0) bad(`disposition 含「${d}」时必填非空「${f}」`);
        }
      }
      for (const [d, f] of Object.entries(REF_FIELDS)) {
        if (f in r && !disp.includes(d)) bad(`出现「${f}」但 disposition 不含「${d}」`);
      }
    }
  }

  if (r.req_id) {
    if (seen.has(r.req_id)) { fail(2, `矩阵中 ${r.req_id} 重复出现（第 ${seen.get(r.req_id)} 行与第 ${r.__line} 行）`); rowOk = false; }
    else seen.set(r.req_id, r.__line);
  }
  if (rowOk) okRows.add(r);
}

// ── 检查 2 · 反向全覆盖 ───────────────────────────────────────────────────
const orphans = prdIds.filter((id) => !seen.has(id));
if (orphans.length) fail(2, `PRD 中存在孤儿 REQ-ID（矩阵未收录）共 ${orphans.length} 条：${orphans.join(', ')}`);
const extras = [...seen.keys()].filter((id) => !prdAnchorOf.has(id));
if (extras.length) fail(2, `矩阵中存在 PRD 不存在的 REQ-ID 共 ${extras.length} 条：${extras.join(', ')}`);

// ── 检查 3 · 正向可回指·seed ──────────────────────────────────────────────
for (const r of rows) {
  const disp = Array.isArray(r.disposition) ? r.disposition : [];
  if (!disp.includes('seed')) continue;
  const sec = r.seed_section;
  if (!seedSections.has(sec)) continue; // 缺节已在上面报错
  const body = seedSections.get(sec);
  if (!body.includes(r.req_id)) {
    fail(3, `${r.req_id} 声明 seed_section=${sec}，但种子文档第 ${sec} 节内查无该 REQ-ID 标注`);
  }
}

// ── 检查 4 · 废止一致 ─────────────────────────────────────────────────────
const DROP_RE = /^种子附录 A · 废止能力清单 · (D-[A-Z]) · (.+)$/;
const usedDropCodes = new Set();
for (const r of rows) {
  const disp = Array.isArray(r.disposition) ? r.disposition : [];
  if (!disp.includes('dropped')) continue;
  const reason = typeof r.drop_reason === 'string' ? r.drop_reason : '';
  const m = reason.match(DROP_RE);
  if (!m) {
    fail(4, `${r.req_id} 的 drop_reason 未按「种子附录 A · 废止能力清单 · D-x · <条目名>」格式书写：「${reason}」`);
    continue;
  }
  const [, code, title] = m;
  if (!dropEntries.has(code)) {
    fail(4, `${r.req_id} 的 drop_reason 指向「${code}」，但种子附录 A 查无该废止清单条目`);
  } else if (dropEntries.get(code) !== title) {
    fail(4, `${r.req_id} 的 drop_reason 条目名「${title}」与种子附录 A 中「${code}」的条目名「${dropEntries.get(code)}」不一致`);
  } else {
    usedDropCodes.add(code);
  }
}
const unreferencedDrops = [...dropEntries.keys()].filter((c) => !usedDropCodes.has(c));

// ── 检查 5 / 6 · 阶段化 ───────────────────────────────────────────────────
if (phase === 'p3') {
  skipped.push('检查 1 的子项「条件必填项 *_refs / *_ids 非空」——③②①④⑥ 在 P3 尚未生成，填入即为假值（AGENTS.md 规则 12）。'
    + '本阶段只强制 req_id / prd_anchor / disposition / seed_section / drop_reason；p4、p5 恢复强制。');
}
if (!ENABLED.check5) {
  skipped.push('检查 5 · 正向可回指·六件套（ui_refs→① / type_refs→② / rule_ids→③ / api_refs→④ / adr_refs→⑤ / spec_ids→⑥ 逐个真实存在）');
} else {
  fail(5, '检查 5 在本阶段应启用，但六件套回指校验尚未实现——P4 生成六件套时必须补齐，不得放行。');
}
if (!ENABLED.check6) {
  skipped.push('检查 6 · pending 标记一致性（②@pending / ③status: pending_param / ④x-status: pending-spike / ⑥test.skip 与台账逐条对应）');
} else {
  fail(6, '检查 6 在本阶段应启用，但 pending 标记一致性校验尚未实现——P4 生成六件套时必须补齐，不得放行。');
}

// ── 统计 ──────────────────────────────────────────────────────────────────
const droppedRows = rows.filter((r) => Array.isArray(r.disposition) && r.disposition.includes('dropped'));
const positiveRows = rows.filter((r) => Array.isArray(r.disposition) && r.disposition.length && !r.disposition.includes('dropped'));
const X = positiveRows.filter((r) => okRows.has(r)).length;
const seedProven = positiveRows.filter((r) => okRows.has(r) && r.disposition.includes('seed')).length;
const declaredOnly = X - seedProven;
const sectionCount = {};
for (const r of rows) {
  if (Array.isArray(r.disposition) && r.disposition.includes('seed')) {
    sectionCount[r.seed_section] = (sectionCount[r.seed_section] || 0) + 1;
  }
}
const dispCount = {};
for (const r of rows) for (const d of (Array.isArray(r.disposition) ? r.disposition : [])) dispCount[d] = (dispCount[d] || 0) + 1;

// ── 输出 ──────────────────────────────────────────────────────────────────
const rel = (p) => path.relative(ROOT, p).replace(/\\/g, '/');
console.log('════════════════════════════════════════════════════════════════');
console.log(`check-req-coverage · --phase=${phase}`);
console.log('════════════════════════════════════════════════════════════════');
console.log(`工作目录 : ${ROOT.replace(/\\/g, '/')}`);
console.log(`矩阵     : ${rel(P.matrix)}`);
console.log(`种子      : ${rel(P.seed)}`);
console.log(`台账      : ${rel(P.ledger)}`);
console.log(`PRD       : ${rel(P.prd)}`);
console.log('');
console.log('── 检查项 ──');
const status = (n) => (failures.some((f) => f.check === n) ? '✗ 不通过' : '✓ 通过');
console.log(`  1 schema 校验                 ${status(1)}${phase === 'p3' ? '（子项「条件必填项非空」本阶段豁免，见下方跳过清单）' : ''}`);
console.log(`  2 反向全覆盖（恰好一次）      ${status(2)}`);
console.log(`  3 正向可回指·seed             ${status(3)}`);
console.log(`  4 废止一致                    ${status(4)}`);
console.log(`  5 正向可回指·六件套           ${ENABLED.check5 ? status(5) : '— 本阶段跳过'}`);
console.log(`  6 pending 标记一致性          ${ENABLED.check6 ? status(6) : '— 本阶段跳过'}`);
if (skipped.length) {
  console.log('');
  console.log('── 本阶段跳过（跳过而非放行，不得表述为通过）──');
  for (const s of skipped) console.log(`  · ${s}`);
}
console.log('');
console.log('── 分布 ──');
console.log(`  种子五节  : §1=${sectionCount[1] || 0} §2=${sectionCount[2] || 0} §3=${sectionCount[3] || 0} §4=${sectionCount[4] || 0} §5=${sectionCount[5] || 0}（合计 ${dispCount.seed || 0}）`);
console.log(`  disposition: ${DISPOSITIONS.map((d) => `${d}=${dispCount[d] || 0}`).join('  ')}`);
console.log(`  废止行     : ${droppedRows.length}（${droppedRows.map((r) => r.req_id).join(', ') || '无'}）`);
if (unreferencedDrops.length) {
  console.log(`  提示       : 种子附录 A 中 ${unreferencedDrops.join(', ')} 未被任何 dropped 行引用（不判失败；该条目的来源 REQ 另有正向归宿）`);
}
console.log('');
console.log('── 覆盖三数 ──');
console.log(`  已覆盖 ${X} / 未验收 ${Y} / 总 ${N}`);
if (!ENABLED.check5) {
  console.log(`  ⚠ X 的实证强度（本阶段务必连读，防「接近满覆盖」的误读）：`);
  console.log(`     · ${seedProven} 条经本阶段实证回指（检查 3 已逐条核对种子对应节内确有该 REQ-ID 标注）；`);
  console.log(`     · ${declaredOnly} 条仅为 disposition 归宿声明——六件套尚未生成，其真实可查性由检查 5 在 P4/P5 才产生。`);
}
console.log(`  口径：X＝矩阵中通过本阶段全部启用检查、且 disposition 含正向归宿（非 dropped）的 REQ-ID 条数；`);
console.log(`        N＝PRD vFinal 的 REQ-ID 全集（分母恒为全集，不因 pending 缩小）；`);
console.log(`        Y＝《未落值与待验证清单》条目数（🟡 ${[...ledgerSet].filter((x) => x.startsWith('🟡')).length} ＋ SPIKE ${[...ledgerSet].filter((x) => x.startsWith('SPIKE')).length}），恒取自台账。`);
console.log(`  禁止使用 X/(N−Y)=100% 口径；Y>0 时结论须写「含 ${Y} 项未验收」。`);
console.log('');

if (failures.length) {
  console.log('── 失败清单 ──');
  for (const f of failures) console.log(`  [检查 ${f.check}] ${f.msg}`);
  console.log('');
  console.log(`结果：不通过（${failures.length} 项）。退出码 1。`);
  process.exit(1);
}
const skipNote = phase === 'p3'
  ? '检查 1 的子项「条件必填项非空」豁免、检查 5／6 本阶段跳过（三者均未验证，不得表述为通过）'
  : '无跳过项';
const passNote = phase === 'p3' ? '本阶段启用检查（检查 1 含 1 项子项豁免）均通过' : '本阶段全部启用检查通过';
console.log(`结果：${passNote} · 含 ${Y} 项未验收 · ${skipNote}。退出码 0。`);
process.exit(0);
