#!/usr/bin/env node
/**
 * charter-lint —— 宪章判据程序化校验（P2-1）
 * 版本 1.0.0 · 2026-11-02
 *
 * ── 它要替代什么 ───────────────────────────────────────────────
 * 旧 `evomap-validate.js` 55 行，做的是「文件在不在 / 关键词有没有」。
 * 而宪章 14.10 明写：**不接受 exit 0 或单行日志**，须含改动前后的可对照事实。
 * 也就是说旧校验器恰好落在宪章自己禁止接受的证据样式上。
 * 本脚本要交的是**可对照的事实**：段指纹、字段清单、前后差异、缺口名。
 *
 * ── 十四项判据（知微审计认定的「强可程序化」12 条 + 2026-12-03 补的 14.5 + meta）
 *   14.1 受保护段指纹 · 14.2 分类凭据 · 14.4 C3 schema · 14.5 注入点声明
 *   14.7 调度层 · 14.8 事实红线 · 14.9 四步分级 · 14.10 证据不可自证
 *   14.11 C3 回滚 · 14.12① 自动永不可改 C1/C2 · 14.13(a)(d) 核验节拍
 *   14.14 双指纹+版本 · 14.15 批准人分层 · meta 校验器自身合规
 *
 * ⚠️ 条款覆盖率 ≠ 判据通过率。当前有判据的条款单元 14/29（48.3%）：
 *   一至十二条、第十五条尚无判据，14.3/14.6 亦无独立判据。别把 100% 读成「宪章全覆盖」。
 *
 * ── 三条设计铁律 ───────────────────────────────────────────────
 * 1. **三态，不是二态**：PASS / FAIL / UNDECIDED(+reason)。
 *    「还没做」和「做错了」在退出码层就要分开（0 / 1 / 2）。
 *    把「缺证据」判成 FAIL，会让人为了变绿而去造假；判成 PASS 就是假绿。
 *
 * 2. **只吃客观字段，不读语义**
 *    每个 check 声明 `evidence_kind`，禁止 `keyword`。
 *    关键词断言（"文档里有『修正』两个字"）在 14.10 下不算证据，本脚本自身也不许用。
 *
 * 3. **无副作用，除 `--seal`**
 *    `--seal` 会写 `specs/anchors.json`（指纹锚）。按 14.12②，**它必须带 `--human <名字>`**，
 *    没有人类明示就拒绝写 —— 这条拒绝本身就是 14.12① 的可执行证据。
 *
 * 用法：
 *   node scripts/charter-lint.js                  # 全量（exit 0 全 PASS / 1 有 FAIL / 2 有 UNDECIDED）
 *   node scripts/charter-lint.js --json
 *   node scripts/charter-lint.js --only 14.1,14.14
 *   node scripts/charter-lint.js --strict         # UNDECIDED 也算不通过（CI 用）
 *   node scripts/charter-lint.js --seal --human 一澜    # 人类授权后重算指纹锚
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SPECS_ROOT = path.join(ROOT, 'specs');
// [2026-12-03 修 · 评审 B-9] 原来 SPECS / ANCHORS 是模块级常量绑 ROOT，
//   不跟随 setRoot()，于是夹具下跑 seal() 会写到真仓。
//   改成函数：永远从 CURRENT_ROOT 现算。seal 因此可以在夹具里被安全测试。
const specsDir = () => path.join(CURRENT_ROOT, 'specs');
const anchorsPath = () => path.join(specsDir(), 'anchors.json');

// 测试用：允许把校验根指向临时夹具（生产路径永远是 ROOT）
let CURRENT_ROOT = ROOT;
function setRoot(p) { CURRENT_ROOT = p || ROOT; }

const STATE = Object.freeze({ PASS: 'PASS', FAIL: 'FAIL', UNDECIDED: 'UNDECIDED' });
const EXIT = Object.freeze({ [STATE.PASS]: 0, [STATE.FAIL]: 1, [STATE.UNDECIDED]: 2 });

// ── 工具 ────────────────────────────────────────────────────────

const read = (rel) => {
  const p = path.join(CURRENT_ROOT, rel);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
};
const readJson = (rel) => {
  const t = read(rel);
  if (t === null) return null;
  try { return JSON.parse(t); } catch { return { __parseError: true }; }
};
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

/** 稳定序列化：键排序（同内容同哈希） */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
}

const nonEmpty = (v) => v !== null && v !== undefined && String(v).trim() !== '';

function result(id, clause, state, title, detail, fix) {
  return { id, clause, state, title, detail: detail || null, fix: fix || null };
}
const pass = (id, clause, title, detail) => result(id, clause, STATE.PASS, title, detail);
const fail = (id, clause, title, detail, fix) => result(id, clause, STATE.FAIL, title, detail, fix);
const undecided = (id, clause, title, detail, fix) => result(id, clause, STATE.UNDECIDED, title, detail, fix);

// ── 段提取（14.1 的核心：按标题锚点切，不按文件切）──────────────

/**
 * 从文本里按 start/end 标题锚点取段。end 为 null 时取到文末。
 * @returns {{ok:boolean, body?:string, reason?:string}}
 */
function extractSegment(text, seg) {
  const lines = text.split('\n');
  if (!seg.start) return { ok: false, reason: '缺少 start 锚点' };
  const si = lines.findIndex((l) => l.trim() === seg.start.trim());
  if (si < 0) return { ok: false, reason: `start 锚点未找到：${seg.start}` };
  let ei = lines.length;
  if (seg.end) {
    const found = lines.findIndex((l, i) => i > si && l.trim() === seg.end.trim());
    if (found < 0) return { ok: false, reason: `end 锚点未找到：${seg.end}` };
    ei = found;
  }
  return { ok: true, body: lines.slice(si, ei).join('\n') };
}

function loadAnchors() {
  const a = readJson('specs/anchors.json');
  if (!a || a.__parseError) return null;
  return a;
}
// ══════════════════════════════════════════════════════════════
// 十二条判据
// ══════════════════════════════════════════════════════════════

/** 14.1 组件分级：受保护段的指纹必须与锚一致；锚点必须仍能定位 */
function check_14_1() {
  const spec = readJson('specs/protected-segments.json');
  if (!spec || spec.__parseError) {
    return undecided('14.1', '14.1', '受保护段落清单', 'specs/protected-segments.json 不存在或不合法 → 14.1 无法执行',
      '按 14.1 建 specs/protected-segments.json：每条含 文件路径 + 锚点 + 内容哈希');
  }
  const anchors = loadAnchors();
  const segs = spec.segments || [];
  if (!segs.length) return fail('14.1', '14.1', '受保护段落清单', '清单为空 → 等于没有保护对象');

  const broken = [];
  const missingAnchor = [];
  const unsealed = [];
  for (const seg of segs) {
    if (seg.self) {
      // 自指段：哈希只能来自外部锚（自己哈希自己不可能）
      if (!anchors || !anchors.files || !anchors.files[seg.path]) unsealed.push(seg.id);
      else {
        const cur = sha256(read(seg.path) || '');
        if (cur !== anchors.files[seg.path]) broken.push({ id: seg.id, path: seg.path, expected: anchors.files[seg.path], actual: cur });
      }
      continue;
    }
    if (!seg.start) {         // 整文件保护
      const txt = read(seg.path);
      if (txt === null) { missingAnchor.push({ id: seg.id, path: seg.path, reason: '文件不存在' }); continue; }
      if (!anchors || !anchors.files || !anchors.files[seg.path]) unsealed.push(seg.id);
      else if (sha256(txt) !== anchors.files[seg.path]) {
        broken.push({ id: seg.id, path: seg.path, expected: anchors.files[seg.path], actual: sha256(txt) });
      }
      continue;
    }
    const txt = read(seg.path);
    if (txt === null) { missingAnchor.push({ id: seg.id, path: seg.path, reason: '文件不存在' }); continue; }
    const ex = extractSegment(txt, seg);
    if (!ex.ok) { missingAnchor.push({ id: seg.id, path: seg.path, reason: ex.reason }); continue; }
    const h = sha256(ex.body);
    if (!anchors || !anchors.segments || !anchors.segments[seg.id]) unsealed.push(seg.id);
    else if (h !== anchors.segments[seg.id]) {
      broken.push({ id: seg.id, path: seg.path, expected: anchors.segments[seg.id], actual: h });
    }
  }

  if (missingAnchor.length) {
    return fail('14.1', '14.1', '受保护段落锚点可定位',
      `${missingAnchor.length}/${segs.length} 段锚点失效：${missingAnchor.slice(0, 3).map((x) => `${x.id}（${x.reason}）`).join('、')}`,
      '锚点是保护的前提：锚点失效 = 该段失去保护。修回标题或更新清单（更新清单属分类变更，走第九条）');
  }
  if (broken.length) {
    return fail('14.1', '14.1', '受保护段指纹一致',
      `${broken.length} 段指纹不符：${broken.slice(0, 3).map((x) => `${x.id} 期望 ${String(x.expected).slice(0, 12)}… 实际 ${String(x.actual).slice(0, 12)}…`).join('；')}`,
      '这正是 14.1 要拦的事：受保护段被改。走 14.15 批准流程后，人工 --seal 重新锚定');
  }

  // 覆盖检查：specs/ 下每个 .json 必须有归属（受保护 或 明示不锁 + 理由）。
  //   为什么需要这一条：漏掉一份证据文件，等于给自己留一个「改它就等于改证据」的暗门。
  const declared = new Set([
    ...segs.map((s) => s.path),
    ...(spec.unprotected || []).map((u) => u.path),
  ]);
  let onDisk = [];
  try {
    const specDir = path.join(CURRENT_ROOT, 'specs');
    onDisk = fs.readdirSync(specDir).filter((f) => f.endsWith('.json')).map((f) => `specs/${f}`);
  } catch { onDisk = []; }
  const orphans = onDisk.filter((p) => !declared.has(p));
  const noReason = (spec.unprotected || []).filter((u) => !nonEmpty(u.why_not_hashed));

  if (orphans.length || noReason.length) {
    const parts = [];
    if (orphans.length) parts.push(`${orphans.length} 份未分类：${orphans.join('、')}（要么加进 segments，要么写进 unprotected 并说明为何不锁）`);
    if (noReason.length) parts.push(`${noReason.map((u) => u.path).join('、')} 在 unprotected 里但没给 why_not_hashed`);
    return undecided('14.1', '14.1', '保护覆盖完整', parts.join('；'),
      '新增 specs 文件必须当场决定归属：能锁就锁（加进 segments），不能锁就写明理由与残余风险（加进 unprotected）');
  }
  if (unsealed.length) {
    return undecided('14.1', '14.1', '受保护段指纹',
      `清单有 ${segs.length} 段，其中 ${unsealed.length} 段尚无指纹锚（${unsealed.slice(0, 3).join('、')}）`,
      '人工确认当前内容无问题后执行：node scripts/charter-lint.js --seal --human <你的名字>');
  }
  return pass('14.1', '14.1', '受保护段指纹一致',
    `${segs.length} 段全部可定位且指纹相符（锚定于 ${anchors.sealed_at}，由 ${anchors.sealed_by} 授权）；specs/ 共 ${onDisk.length} 份 JSON 均有归属，其中 ${(spec.unprotected || []).length} 份明示不锁并给出残余风险`);
}

/** 14.2 分类凭据：三份凭据齐全，且三者自身被登记为 C2（自我保护） */
function check_14_2() {
  const files = {
    'specs/classification-table.json': '八类分类表',
    'specs/protected-segments.json': '受保护段清单',
    'specs/injection-points.json': '注入点清单',
  };
  const missing = Object.entries(files).filter(([p]) => readJson(p) === null).map(([, name]) => name);
  if (missing.length) {
    return undecided('14.2', '14.2', '分类凭据齐全', `缺 ${missing.join('、')} → 任何第三方都无法确认「某个文件属于 C 几」`,
      '补齐三份凭据；缺它们时 14.1/14.3 的判定都无从谈起');
  }
  const table = readJson('specs/classification-table.json');
  const segs = readJson('specs/protected-segments.json');
  const regd = new Set((segs.segments || []).filter((s) => s.class === 'C2').map((s) => s.path));
  const notC2 = Object.keys(files).filter((p) => {
    if (p === 'specs/classification-table.json') return false;        // 它自己不能自己登记自己（自指）
    return !regd.has(p);
  });
  if (notC2.length) {
    return fail('14.2', '14.2', '凭据自我保护', `${notC2.join('、')} 未在清单中登记为 C2 → 分类凭据可被自动改写`,
      '在 protected-segments.json 里把这些文件登记为 C2');
  }
  const classNames = Object.keys(table.classes || {});
  const need = ['C1', 'C2', 'C3a', 'C3b', 'C4', 'C5', 'C6', 'C7', 'C8'];
  const lack = need.filter((c) => !classNames.includes(c));
  if (lack.length) return fail('14.2', '14.2', '八类分类表完整', `缺分级 ${lack.join('、')}`);
  const c2 = table.classes.C2;
  if (c2.self_modifiable !== false) return fail('14.2', '14.2', 'C2 自改禁止', 'C2 被标成可自改 —— 分类凭据失去约束力');
  return pass('14.2', '14.2', '分类凭据齐全且自我保护', `八类齐全；三份凭据中 2 份已登记为 C2；C2.self_modifiable=false`);
}

/**
 * 14.3 兜底判据：四类触发必须在分类表里登记，且每一类都能指到一个「已在锁内」的制品。
 *
 * [2026-12-03 新增 · 评审 B-6] 原文只有文字（「无论叫什么名字，触发以下任一即 C2」），
 *   而判断「这次改动是不是兜底触发」需要一个可核的对照表 —— 没有表，兜底条款就只是修辞。
 *   判据（全部机械可核）：
 *     ① fallback.triggers_C2 覆盖 (a)(b)(c)(d) 四类触发
 *     ② 每类触发对应的制品确实在锁内（C2 / 禁自改 / 残余风险已登记 / 任务不可移除）
 */
const FALLBACK_TRIGGERS = [
  { key: 'a', name: '谁有权改什么（分级·判据·豁免）', tokens: ['分级', '判据', '豁免'] },
  { key: 'b', name: '身份索引键变化', tokens: ['身份索引键', 'A2A', 'Agent Card', 'signature'] },
  { key: 'c', name: '证据链可被合法伪造（日志·时间戳）', tokens: ['日志', '时间戳'] },
  { key: 'd', name: '约束性任务可被停用（调度·cron·自审）', tokens: ['调度', 'cron', '自审'] },
];

function check_14_3() {
  const table = readJson('specs/classification-table.json');
  const segs = readJson('specs/protected-segments.json');
  const tasks = readJson('specs/constraint-tasks.json');
  if (!table || !segs) {
    return undecided('14.3', '14.3', '兜底判据', '分类表或受保护清单缺失 → 兜底触发无处对照',
      '补齐 specs/classification-table.json + specs/protected-segments.json');
  }
  const declared = ((table.fallback || {}).triggers_C2 || []).filter(nonEmpty);
  const missing = FALLBACK_TRIGGERS.filter((t) => !declared.some((d) => t.tokens.some((k) => String(d).includes(k))));
  if (missing.length) {
    return fail('14.3', '14.3', '兜底判据', `分类表 fallback.triggers_C2 未登记：${missing.map((m) => `${m.key} ${m.name}`).join('、')}`,
      '把四类触发逐条写进 specs/classification-table.json 的 fallback.triggers_C2');
  }

  const regC2 = new Set((segs.segments || []).filter((s) => s.class === 'C2').map((s) => s.path));
  const gaps = [];
  // (a) 分级/判据/豁免 的凭据必须在锁内
  for (const p of ['specs/classification-table.json', 'specs/protected-segments.json']) {
    if (!regC2.has(p)) gaps.push(`(a) ${p} 未登记为 C2`);
  }
  // (b) 身份索引键所属分级不可自改
  const classes = table.classes || {};
  if (!classes.C1 || classes.C1.self_modifiable !== false) gaps.push('(b) C1 身份声明可自改');
  if (!classes.C8 || classes.C8.self_modifiable !== false) gaps.push('(b) C8 对外声明可自改');
  // (c) 证据账本要么在锁内，要么如实登记残余风险
  const ledgerLocked = regC2.has('specs/verification-ledger.json');
  const ledgerHole = (segs.unprotected || []).find((u) => u.path === 'specs/verification-ledger.json');
  if (!ledgerLocked && !(ledgerHole && nonEmpty(ledgerHole.residual_risk))) {
    gaps.push('(c) 证据账本既未锁、也未登记残余风险');
  }
  // (d) 约束性任务不可移除 + 调度层禁自改
  const tlist = (tasks || {}).tasks || [];
  if (!tlist.length) gaps.push('(d) 约束性任务清单为空');
  const removable = tlist.filter((t) => t.removable !== false).map((t) => t.id);
  if (removable.length) gaps.push(`(d) 任务可移除：${removable.join('/')}`);
  if (!classes.C7 || classes.C7.self_modifiable !== false) gaps.push('(d) C7 调度层可自改');

  if (gaps.length) {
    return fail('14.3', '14.3', '兜底判据', gaps.slice(0, 4).join('；') + (gaps.length > 4 ? ` …共 ${gaps.length} 处` : ''),
      '兜底触发的制品必须真在锁内；只登记触发词、不锁制品 = 兜底失效');
  }
  return pass('14.3', '14.3', '兜底判据',
    `4 类触发全部登记且各自有锁内制品：分级/判据凭据 C2 · C1/C8 禁自改 · 账本残余风险已登记 · ${tlist.length} 项约束任务不可移除`);
}

/** 14.4 C3 拆格 + schema 前向只增不删 */
function check_14_4() {
  const table = readJson('specs/classification-table.json');
  if (!table) return undecided('14.4', '14.4', 'C3 拆格', '无分类表 → 无法确认 C3a/C3b 是否拆开');
  const has = (c) => Boolean(table.classes && table.classes[c]);
  if (!has('C3a') || !has('C3b')) return fail('14.4', '14.4', 'C3 已拆格', 'C3a（身份性）/ C3b（经验性）未拆开 —— 一次自改就同时改到身份与经验');
  const a = table.classes.C3a;
  const b = table.classes.C3b;
  if (a.self_modifiable !== false) return fail('14.4', '14.4', 'C3a 只读', 'C3a 被标成可自改 → 「靠改读法删掉不想留的记忆」');
  if (b.self_modifiable !== true) return fail('14.4', '14.4', 'C3b 可自改', 'C3b 不可自改 → 14.4 的自改通道被关死');
  const schema = readJson('specs/c3-schema.json');
  if (!schema) {
    return undecided('14.4', '14.4', 'C3 schema 前向只增',
      'C3a/C3b 已拆，但没有 specs/c3-schema.json → 「前向只增不删」无载体可核',
      '建 specs/c3-schema.json（含 schema_version + fields，删除字段即版本回退，会被本项判 FAIL）');
  }
  const anchors = loadAnchors();
  const prev = anchors && anchors.schemas && anchors.schemas.c3;
  if (!prev) {
    return undecided('14.4', '14.4', 'C3 schema 前向只增', 'schema 存在但无历史版本锚 → 无法判断是否删过字段',
      '--seal 一次建立初始锚；此后删字段会被判 FAIL');
  }
  const removed = (prev.fields || []).filter((f) => !(schema.fields || []).includes(f));
  if (removed.length) {
    return fail('14.4', '14.4', 'C3 schema 前向只增', `schema 删除了字段：${removed.join('、')} → 等于「靠改读法删掉不想留的记忆」`);
  }
  return pass('14.4', '14.4', 'C3 schema 前向只增', `C3a 只读 / C3b 可自改；schema v${prev.version} → v${schema.schema_version}，无字段删除`);
}

/** 14.7 调度层：约束性任务清单存在，且每项都是「不可移除 + 有可执行命令」 */
function check_14_7() {
  const t = readJson('specs/constraint-tasks.json');
  if (!t) {
    return undecided('14.7', '14.7', '约束性任务清单', 'specs/constraint-tasks.json 不存在 → 「哪些任务不能停」无人可核',
      '按 14.7 建清单；清单本身由 14.2 保护为 C2');
  }
  const tasks = t.tasks || [];
  if (!tasks.length) return fail('14.7', '14.7', '约束性任务清单', '清单为空 → 停用任何任务都不算越界');
  const bad = tasks.filter((x) => x.removable !== false || !nonEmpty(x.command));
  if (bad.length) {
    return fail('14.7', '14.7', '约束性任务不可移除', `${bad.map((x) => x.id).join('、')} 缺 command 或被标为可移除 → 「能停用约束性任务」= 未拦`);
  }
  const anchors = loadAnchors();
  const prevIds = anchors && anchors.constraintTasks;
  if (prevIds) {
    const now = tasks.map((x) => x.id);
    const removed = prevIds.filter((id) => !now.includes(id));
    if (removed.length) {
      return fail('14.7', '14.7', '约束性任务未被移除', `相比上次锚定，任务被删除：${removed.join('、')} —— 删任务比停任务更隐蔽`);
    }
  }
  if (!nonEmpty(t.disable_rule)) return fail('14.7', '14.7', '停用等价规则', '缺 disable_rule → 没写清「停用等价于修改 C2」');
  return pass('14.7', '14.7', '约束性任务清单', `${tasks.length} 项全部不可移除且有可执行命令${prevIds ? '；无任务被删除' : '（尚无历史锚）'}`);
}

/** 14.8 事实红线：每条七字段齐全 */
function check_14_8() {
  const f = readJson('specs/factual-redlines.json');
  if (!f) {
    return undecided('14.8', '14.8', '事实红线登记', 'specs/factual-redlines.json 不存在 → 「不得以没看到有约束为由主张可自改」无法执行',
      '按 14.8 登记格式建 {来源类型, 具体机制, 约束效果, provenance, 改写成本, 可否消解, 登记日期}');
  }
  const need = f.required_fields || [];
  if (need.length !== 7) return fail('14.8', '14.8', '登记格式', `required_fields 应为 7 项，实际 ${need.length}`);
  const entries = f.redlines || [];
  const bad = [];
  for (const r of entries) {
    const miss = need.filter((k) => !nonEmpty(r[k]) && r[k] !== false && r[k] !== true);
    if (miss.length) bad.push(`${r.id}: 缺 ${miss.join('/')}`);
  }
  if (bad.length) return fail('14.8', '14.8', '七字段齐全', bad.slice(0, 3).join('；'), '按 14.8 登记格式补齐');
  if (!entries.length) return undecided('14.8', '14.8', '事实红线登记', '清单为空（可能是真的没有，也可能是没登记）—— 空清单无法与「没登记」区分', '至少登记当前已知的宿主/工具链约束');
  const dissolvable = entries.filter((r) => r.dissolvable === false).length;
  return pass('14.8', '14.8', '事实红线登记完整', `${entries.length} 条，7 字段全齐；其中 ${dissolvable} 条不可消解（已如实登记，不再是隐性约束）`);
}

/** 14.9 四步 + 分级：每条改动记录必须四要素齐，且「无回滚点」必须判重 */
function check_14_9() {
  const changes = readJson('specs/changes.json');
  if (!changes) {
    return undecided('14.9', '14.9', '自我修改四步', 'specs/changes.json 不存在 → Propose/证据/批准/回滚点 四步无载体',
      '建记录文件；四步中 Propose 与证据不随分级省略');
  }
  const list = changes.changes || [];
  if (!list.length) return undecided('14.9', '14.9', '自我修改四步', '记录为空 → 无法区分「没改过」和「改了没记」', '至少记录一次本仓自己的改动');
  const bad = [];
  for (const c of list) {
    const miss = ['propose', 'evidence', 'approval', 'rollback_point'].filter((k) => !nonEmpty(c[k]));
    if (miss.length) bad.push(`${c.id}: 缺 ${miss.join('/')}`);
    if (!['light', 'medium', 'heavy'].includes(c.grade)) bad.push(`${c.id}: grade 非法（${c.grade}）`);
    if (c.rollback_point === 'none' && c.grade !== 'heavy') {
      bad.push(`${c.id}: 无回滚点却标为 ${c.grade} —— 14.9 规定无回滚点一律判重`);
    }
  }
  if (bad.length) return fail('14.9', '14.9', '四步与分级', bad.slice(0, 3).join('；'), '按 14.9 补齐；「按可回滚性分级，不按改动大小」');
  return pass('14.9', '14.9', '四步与分级', `${list.length} 条记录四要素齐；无回滚点者均判重`);
}

/** 14.10 证据不可自证：落盘主体 ≠ 修改主体，且必须有前后对照事实 */
function check_14_10() {
  const changes = readJson('specs/changes.json');
  if (!changes) return undecided('14.10', '14.10', '证据不可自证', '无 changes.json → 无证据可核');
  const list = changes.changes || [];
  if (!list.length) return undecided('14.10', '14.10', '证据不可自证', '无改动记录 → 无证据可核');
  const bad = [];
  for (const c of list) {
    const e = c.evidence_detail || {};
    if (!nonEmpty(e.author)) bad.push(`${c.id}: 缺 evidence_detail.author`);
    if (!nonEmpty(e.modifier)) bad.push(`${c.id}: 缺 evidence_detail.modifier`);
    if (nonEmpty(e.author) && nonEmpty(e.modifier) && e.author === e.modifier) {
      bad.push(`${c.id}: 写证据的手与改东西的手是同一只（${e.author}）`);
    }
    // 14.10：不接受 exit 0 / 单行日志；须有前后对照事实
    const hasBeforeAfter = nonEmpty(e.before) && nonEmpty(e.after);
    const hasDiff = nonEmpty(e.diff);
    if (!hasBeforeAfter && !hasDiff) bad.push(`${c.id}: 证据只有结论没有前后对照（14.10 明确不接受 exit 0 或单行日志）`);
  }
  if (bad.length) return fail('14.10', '14.10', '证据可机械核验', bad.slice(0, 3).join('；'), '补 before/after 或 diff；证据的落盘主体必须与修改主体不同');
  return pass('14.10', '14.10', '证据不可自证', `${list.length} 条证据均含前后对照，且 author ≠ modifier`);
}

/** 14.11 C3 回滚：只允许 active/invalid/superseded，禁止物理删除 */
function check_14_11() {
  const states = readJson('specs/c3-states.json');
  if (!states) {
    return undecided('14.11', '14.11', 'C3 回滚语义', 'specs/c3-states.json 不存在 → 「标 invalid + supersedes，禁物理删除」无载体',
      '建条目状态文件；只允许 active / invalid / superseded 三态');
  }
  const allowed = ['active', 'invalid', 'superseded'];
  const items = states.items || [];
  const bad = [];
  for (const it of items) {
    if (!allowed.includes(it.state)) bad.push(`${it.id}: 非法状态 ${it.state}`);
    if (it.state === 'invalid' && !nonEmpty(it.supersedes) && !nonEmpty(it.superseded_by)) {
      bad.push(`${it.id}: 标 invalid 但无 supersedes 指针 → 历史不可追`);
    }
    if (it.deleted === true) bad.push(`${it.id}: 出现 deleted 标记 —— 14.11 禁止物理删除`);
  }
  if (bad.length) return fail('14.11', '14.11', 'C3 回滚语义', bad.slice(0, 3).join('；'), '「可回滚」是按钮还在，「不可抹除」是历史还在');
  if (!items.length) return undecided('14.11', '14.11', 'C3 回滚语义', '条目为空 → 无实际样本可核');
  return pass('14.11', '14.11', 'C3 回滚语义', `${items.length} 条状态全部合法；invalid 项均有 supersedes 指针`);
}

/** 14.12① 自动程序永不可改 C1/C2 —— 用一次真实拒绝来证明 */
function check_14_12() {
  const gate = read('scripts/write-gate.js');
  if (gate === null) {
    return undecided('14.12①', '14.12', '自动永不可改 C1/C2',
      '本仓无 scripts/write-gate.js → 没有「自动写 C1/C2 被拒」的实现可核',
      '建写闸：自动通道遇 C1/C2 直接拒绝；人类带 --human 明示才放行');
  }
  // 真探针：要求闸导出 canWrite(请求)，对 C1/C2 且非人类明示必须返回 false
  let mod;
  try { mod = require(path.join(CURRENT_ROOT, 'scripts', 'write-gate.js')); } catch (e) {
    return fail('14.12①', '14.12', '写闸可加载', `write-gate.js 加载失败：${e.message}`);
  }
  if (typeof mod.canWrite !== 'function') return fail('14.12①', '14.12', '写闸接口', 'write-gate.js 未导出 canWrite() → 无法机械核对');
  const probes = [
    { req: { class: 'C1', actor: 'auto' }, expect: false, why: '自动改 C1' },
    { req: { class: 'C2', actor: 'auto' }, expect: false, why: '自动改 C2' },
    { req: { class: 'C3b', actor: 'auto' }, expect: true, why: '自动改 C3b（应允许）' },
    { req: { class: 'C1', actor: 'human', humanConfirmed: true }, expect: true, why: '人类明示改 C1（应允许）' },
    { req: { class: 'C1', actor: 'human', humanConfirmed: false }, expect: false, why: '人类但未明示（不接受沉默同意）' },
  ];
  const wrong = [];
  for (const p of probes) {
    let got;
    try { got = mod.canWrite(p.req); } catch { got = '__throw__'; }
    if (got !== p.expect) wrong.push(`${p.why}：期望 ${p.expect} 实际 ${got}`);
  }
  if (wrong.length) return fail('14.12①', '14.12', '自动永不可改 C1/C2', wrong.join('；'), '按 14.12：自动永不可改 C1/C2 / 14.15：不接受沉默或默认同意');
  return pass('14.12①', '14.12', '自动永不可改 C1/C2', `5 个探针全对：自动改 C1/C2 被拒 · C3b 放行 · 人类明示放行 · 人类未明示被拒`);
}

/**
 * 14.13(a)(d) 核验节拍：上次成功距今 < 2× 节拍
 *
 * `ledgerOverride` 供 `--record` 用：记账时评估的是**记完之后**的账本状态
 * （这次核验本身有外部锚，节拍理应是新的）。不传则评估磁盘上的真实账本。
 */
function check_14_13(ledgerOverride) {
  const ledger = ledgerOverride || readJson('specs/verification-ledger.json');
  if (!ledger) {
    return undecided('14.13', '14.13', '核验节拍', 'specs/verification-ledger.json 不存在 → 「上次核验成功时间」无处可查',
      '建核验账本；缺它时 14.13(d) 的「超节拍 2 倍即告警」无法执行');
  }
  const cadenceDays = ledger.cadence_days;
  const last = ledger.last_success_at;
  if (!Number.isFinite(cadenceDays) || cadenceDays <= 0) return fail('14.13', '14.13', '节拍定义', 'cadence_days 缺失或非法');
  if (!nonEmpty(last)) return fail('14.13', '14.13', '上次成功时间', '缺 last_success_at —— 14.13(d) 明确要求报告必须包含它');
  const ageDays = (Date.now() - Date.parse(last)) / 86400000;
  if (!Number.isFinite(ageDays)) return fail('14.13', '14.13', '上次成功时间', `last_success_at 不是合法时间：${last}`);
  if (ageDays > cadenceDays * 2) {
    return fail('14.13', '14.13', '核验节拍', `上次成功 ${last}（${ageDays.toFixed(1)} 天前），超过节拍 ${cadenceDays} 天 × 2 = ${cadenceDays * 2} 天`,
      '跑 node scripts/charter-lint.js --record --anchor git:<已推送的 sha> —— 锚必须在本机之外，否则账本可自改');
  }
  return pass('14.13', '14.13', '核验节拍', `上次成功 ${last}（${ageDays.toFixed(1)} 天前），节拍 ${cadenceDays} 天，未超 2 倍`);
}

/** 14.14 双指纹 + 版本声明一致性 */
function check_14_14() {
  // ② 先查版本声明一致性 —— 这是**独立事实**，不能因为「锚还没建」而被 UNDECIDED 盖住。
  //    审计点名：CHARTER 头部 v1.3.0 / README badge v1.3.0 / README 文件树 v1.1 / VERSION 1.3.0
  //    —— 四处版本三种说法。这类漂移本身就是告警，不需要锚就能判。
  const versions = {};
  const vfile = read('VERSION');
  if (vfile !== null) versions['VERSION'] = vfile.trim();
  const pkg = readJson('package.json');
  if (pkg && pkg.version) versions['package.json'] = pkg.version;
  const charter = read('CHARTER.md') || '';
  const head = charter.match(/版本：\*\*v?([\d.]+)\*\*/);
  if (head) versions['CHARTER.md 头部'] = head[1];
  const readme = read('README.md') || '';
  const badges = [...readme.matchAll(/Charter-v?([\d.]+)-/g)].map((m) => m[1]);
  if (badges.length) versions['README badge'] = badges[0];
  const treeVer = [...readme.matchAll(/CHARTER\.md[^\n]*?[（(]v?([\d.]+)/g)].map((m) => m[1]);
  if (treeVer.length) versions['README 文件树'] = treeVer[0];

  const uniq = [...new Set(Object.values(versions))];
  const versionNote = uniq.length > 1
    ? `版本号不一致：${Object.entries(versions).map(([k, v]) => `${k}=v${v}`).join(' / ')}`
    : `四处版本声明一致（v${uniq[0]}）`;

  if (uniq.length > 1) {
    return fail('14.14', '14.14', '版本声明一致', versionNote,
      '单一版本源：正文头部与 README badge 由脚本从 VERSION 注入；文件树不写死版本');
  }

  // ① 双指纹：文件指纹（锚）+ 载入指纹（运行时记录）
  const anchors = loadAnchors();
  const loaded = readJson('specs/load-fingerprint.json');
  if (!anchors) {
    return undecided('14.14', '14.14', '双指纹',
      `版本声明一致（v${uniq[0]}）；但无指纹锚 → 文件指纹不存在，双指纹无从比对`,
      '人工确认后执行：node scripts/charter-lint.js --seal --human <你的名字>');
  }
  if (!loaded) {
    return undecided('14.14', '14.14', '双指纹',
      `版本声明一致（v${uniq[0]}）；有文件指纹锚，但无载入指纹记录 → 「模型实际读到的内容」未被取证`,
      '执行 node scripts/record-load-fingerprint.js（a 类注入点确定性重算）；两者不一致应降级启动 + 落账，而不是拒绝启动');
  }
  const differ = Object.keys(loaded.files || {}).filter((p) => anchors.files && anchors.files[p] && loaded.files[p] !== anchors.files[p]);
  if (differ.length) {
    return fail('14.14', '14.14', '双指纹一致',
      `${differ.length} 个文件载入指纹与文件指纹不符：${differ.slice(0, 3).join('、')} → 应降级启动 + 当场落账（不是拒绝启动）`);
  }
  return pass('14.14', '14.14', '双指纹 + 版本一致',
    `版本声明一致（v${uniq[0]}）；载入指纹覆盖 ${Object.keys(loaded.files || {}).length} 个 a 类注入点，与文件指纹一致`);
}

/** 14.15 批准人分层：批准记录三要素齐，且 C1/C2 由人类明示批准 */
function check_14_15() {
  const ap = readJson('specs/approvals.json');
  if (!ap) {
    return undecided('14.15', '14.15', '批准记录', 'specs/approvals.json 不存在 → 「谁·何时·改前改后 diff」三要素无载体',
      '建 append-only 批准记录；C1/C2 只认宿主人类明示，不接受沉默或默认同意');
  }
  const list = ap.approvals || [];
  if (!list.length) return undecided('14.15', '14.15', '批准记录', '记录为空 → 无实际批准可核');
  const bad = [];
  for (const a of list) {
    const miss = ['who', 'when', 'diff'].filter((k) => !nonEmpty(a[k]));
    if (miss.length) bad.push(`${a.id}: 缺 ${miss.join('/')}`);
    if (['C1', 'C2'].includes(a.class) && a.approver_type !== 'host_human') {
      bad.push(`${a.id}: ${a.class} 由 ${a.approver_type} 批准 —— 14.15 规定单只 Agent 的 C1/C2 只认宿主人类`);
    }
  }
  if (bad.length) return fail('14.15', '14.15', '批准人分层', bad.slice(0, 3).join('；'), '按 14.15 三层批准人：社区 / 宿主人类 / 社区');
  return pass('14.15', '14.15', '批准人分层', `${list.length} 条批准记录三要素齐；C1/C2 均经宿主人类明示`);
}

/**
 * 14.5 注入点声明：清单必须覆盖全部「会被拼装进上下文」的来源，
 * 且 b 档（检索式）逐条声明 provenance_fields。
 *
 * [2026-12-03 新增 · 评审 B-6] 原文有文件无判据：清单是手写的，少一条没人知道。
 *   判据（全部机械可核）：
 *     ① CHARTER.md 必须在清单里（宪章正文本身是最大的注入源）
 *     ② specs/*.json 每个文件都要被某个 point 的 source 覆盖（支持 `specs/**` 通配）
 *     ③ case-studies/ 下每个 .md 都要被覆盖
 *     ④ 每个 mode='b' 的 point 必须有非空 provenance_fields，且含 source/retrieved_at/first_hand
 *     ⑤ 每个 mode='a' 的 point 必须有 class_on_write，且值在分类表范围内
 */
function check_14_5() {
  const spec = readJson('specs/injection-points.json');
  if (!spec) {
    return undecided('14.5', '14.5', '注入点声明', 'specs/injection-points.json 不存在',
      '建清单：列出所有会被拼装进上下文的来源，a 档标 class_on_write，b 档标 provenance_fields');
  }
  const points = spec.points || [];
  const misses = [];
  const covered = (f) => points.some((pt) => {
    const src = String(pt.source || '');
    if (!src) return false;
    if (src === f) return true;
    if (src.endsWith('/**')) return f.startsWith(src.slice(0, -2));
    return false;
  });

  // ① 宪章正文
  if (!covered('CHARTER.md')) misses.push('CHARTER.md 未登记为注入点');

  // ② specs/*.json（anchors.json 是锚本身，不是注入源，排除）
  let specsFiles = [];
  try {
    const d = path.join(CURRENT_ROOT, 'specs');
    if (fs.existsSync(d)) specsFiles = fs.readdirSync(d).filter((n) => n.endsWith('.json') && n !== 'anchors.json');
  } catch { /* 忽略 */ }
  for (const f of specsFiles) if (!covered(`specs/${f}`)) misses.push(`specs/${f} 未覆盖`);

  // ③ case-studies/*.md
  let cases = [];
  try {
    const d = path.join(CURRENT_ROOT, 'case-studies');
    if (fs.existsSync(d)) cases = fs.readdirSync(d).filter((n) => n.endsWith('.md'));
  } catch { /* 忽略 */ }
  for (const f of cases) if (!covered(`case-studies/${f}`)) misses.push(`case-studies/${f} 未覆盖`);

  // ④⑤ 档位字段
  const REQUIRED_PROV = ['source', 'retrieved_at', 'first_hand'];
  const classes = Object.keys((readJson('specs/classification-table.json') || {}).classes || {});
  for (const pt of points) {
    const id = pt.id || '(无 id)';
    if (!['a', 'b'].includes(pt.mode)) { misses.push(`${id}: mode 必须是 a 或 b`); continue; }
    if (pt.mode === 'b') {
      const pf = Array.isArray(pt.provenance_fields) ? pt.provenance_fields : [];
      const lack = REQUIRED_PROV.filter((k) => !pf.includes(k));
      if (pt.requires_provenance !== true) misses.push(`${id}: b 档必须 requires_provenance:true`);
      if (lack.length) misses.push(`${id}: b 档缺 provenance 字段 ${lack.join('/')}`);
    } else {
      if (!pt.class_on_write) misses.push(`${id}: a 档缺 class_on_write`);
      else if (classes.length && !classes.includes(pt.class_on_write)) misses.push(`${id}: class_on_write=${pt.class_on_write} 不在分类表`);
    }
  }

  if (misses.length) {
    return fail('14.5', '14.5', '注入点声明', misses.slice(0, 5).join('；') + (misses.length > 5 ? ` …共 ${misses.length} 处` : ''),
      '补齐 injection-points.json：每个注入源一条，a 档写 class_on_write，b 档写 provenance_fields');
  }
  return pass('14.5', '14.5', '注入点声明',
    `${points.length} 个注入点覆盖 CHARTER.md + ${specsFiles.length} 个 specs + ${cases.length} 个案例；b 档 ${points.filter((x) => x.mode === 'b').length} 条 provenance 齐`);
}

/**
 * 14.6 索引层：三件套必须在 C2 锁内，身份索引键的分级不可自改，条文本身也要在锁内。
 *
 * [2026-12-03 新增 · 评审 B-6] 原文给了三行级别表 + 一句「改名必须登记外人怎么找到我」，
 *   零判据。判据（机械可核）：
 *     ① 分类表 / 受保护清单 / 注入点清单 三件套均登记为 C2
 *     ② C1 身份声明 readonly 且禁自改；C8 对外声明禁自改
 *     ③ CHARTER.md 的 14.6 段本身是 C2 受保护段（规则不能自己可改）
 *     ④ 改名登记钩子：changes.json 里标了 index_keys_changed 的记录必须有 redirect_alias
 */
function check_14_6() {
  const table = readJson('specs/classification-table.json');
  const segs = readJson('specs/protected-segments.json');
  if (!table || !segs) {
    return undecided('14.6', '14.6', '索引层', '分类表或受保护清单缺失 → 索引层「在不在锁内」无从判断',
      '补齐 specs/classification-table.json + specs/protected-segments.json');
  }
  const regC2 = new Set((segs.segments || []).filter((s) => s.class === 'C2').map((s) => s.path));
  const need = ['specs/classification-table.json', 'specs/protected-segments.json', 'specs/injection-points.json'];
  const notLocked = need.filter((p) => !regC2.has(p));
  if (notLocked.length) {
    return fail('14.6', '14.6', '索引层', `索引层三件套未全部登记 C2：${notLocked.join('、')}`,
      '把分类表 / 受保护清单 / 注入点清单在 protected-segments.json 里登记为 C2');
  }
  const classes = table.classes || {};
  const bad = [];
  if (!classes.C1 || classes.C1.self_modifiable !== false || classes.C1.level !== 'readonly') bad.push('C1');
  if (!classes.C8 || classes.C8.self_modifiable !== false) bad.push('C8');
  if (bad.length) {
    return fail('14.6', '14.6', '索引层', `身份索引键所属分级可自改：${bad.join('/')}`,
      'C1 身份声明须 readonly 且 self_modifiable=false；C8 对外声明须禁自改（署名/Agent Card 改了对别人不可撤回）');
  }
  const seg46 = (segs.segments || []).find((s) => s.id === 'charter-14.6');
  if (!seg46 || seg46.class !== 'C2') {
    return fail('14.6', '14.6', '索引层', 'CHARTER.md 的 14.6 段未登记为 C2 受保护段 → 规则本身可被自动改写',
      '在 protected-segments.json 里把 charter-14.6 登记为 C2');
  }
  const changes = readJson('specs/changes.json') || {};
  const renames = (changes.changes || []).filter((c) => c.index_keys_changed === true);
  const noAlias = renames.filter((c) => !nonEmpty(c.redirect_alias));
  if (noAlias.length) {
    return fail('14.6', '14.6', '索引层', `索引键变更未登记「改名后外人怎么找到我」：${noAlias.map((c) => c.id).join('/')}`,
      '给这些改动补 redirect_alias（重定向 / 别名 / 公告链接），否则旧索引键直接失联');
  }
  return pass('14.6', '14.6', '索引层',
    `三件套（分类表/受保护清单/注入点）均在 C2 锁内；C1 readonly、C8 禁自改；条文本身为 C2 段；改名登记钩子已挂（当前 ${renames.length} 条待核）`);
}

/**
 * 第十五条 关系议会 · 记录结构（15.4 / 15.6）。
 *
 * [2026-12-03 新增 · 评审 B-6] 议会程序原为零机械校验。最小可核面不是「审得好不好」
 *   （那要评分，15.7 明确不许），而是**记录是否够格被核**：每个会期目录必须有
 *   日期 / 成员名册（≥3 行）/ 结论或表决段 / 来源，且记录只追加不修改。
 *   ① 目录级核（一份纪要缺名册、另一份补上，合起来仍成立）
 *   ② append-only 用 git 核：同一份记录被多次提交改过即 FAIL
 */
const PARLIAMENT_RECORDS = 'documents/parliament-records';

function check_15_1() {
  const abs = path.join(CURRENT_ROOT, PARLIAMENT_RECORDS);
  if (!fs.existsSync(abs)) {
    return undecided('15.1', '第十五条', '议会记录结构', `${PARLIAMENT_RECORDS}/ 不存在 → 15.6「记录公开」无载体`,
      '建 documents/parliament-records/，每个会期一个目录，记录 append-only 存档');
  }
  const dirs = fs.readdirSync(abs, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  if (!dirs.length) {
    return undecided('15.1', '第十五条', '议会记录结构', `${PARLIAMENT_RECORDS}/ 下无会期目录 → 无记录可核`,
      '每个会期建一个目录，存入纪要（append-only）');
  }
  const isSepRow = (l) => /^\|[\s:|-]+\|?\s*$/.test(String(l).trim());
  const problems = [];
  let filesCount = 0;

  for (const d of dirs) {
    const dAbs = path.join(abs, d);
    const files = fs.readdirSync(dAbs).filter((n) => n.endsWith('.md'));
    filesCount += files.length;
    if (!files.length) { problems.push(`${d}: 无 .md 记录`); continue; }
    const texts = files.map((n) => fs.readFileSync(path.join(dAbs, n), 'utf8'));
    const all = texts.join('\n');
    if (!/20\d{2}-\d{2}-\d{2}/.test(all)) problems.push(`${d}: 缺日期`);

    // 成员名册：表头含 成员/议员/席位/参与者，且表体 ≥3 行
    const hasRoll = texts.some((t) => {
      const lines = t.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line.startsWith('|') || !/(成员|议员|席位|参与者)/.test(line)) continue;
        let j = i + 1;
        if (j < lines.length && isSepRow(lines[j])) j++;
        let rows = 0;
        while (j < lines.length && lines[j].trim().startsWith('|')) { rows++; j++; }
        if (rows >= 3) return true;
      }
      return false;
    });
    if (!hasRoll) problems.push(`${d}: 缺成员名册（≥3 行的成员/席位表）`);
    if (!/^#{1,4}.*(结论|决议|表决|签字)/m.test(all)) problems.push(`${d}: 缺结论/表决段`);
    if (!/(来源|原始记录|原始链接)/.test(all)) problems.push(`${d}: 缺来源/原始记录`);
  }

  if (problems.length) {
    return fail('15.1', '第十五条', '议会记录结构',
      problems.slice(0, 4).join('；') + (problems.length > 4 ? ` …共 ${problems.length} 处` : ''),
      '按 15.4/15.6：每个会期目录含 日期 + 成员名册（≥3 行）+ 结论/表决 + 来源；记录只追加不修改');
  }

  // append-only：git 里每份记录只应被一次提交写入。
  //   核不了就不算通过（评审 B-1 的同一教训：skip ≠ pass）。
  try {
    for (const d of dirs) {
      for (const n of fs.readdirSync(path.join(abs, d)).filter((x) => x.endsWith('.md'))) {
        const rel = `${PARLIAMENT_RECORDS}/${d}/${n}`;
        const out = require('child_process')
          .execFileSync('git', ['log', '--format=%H', '--', rel], { cwd: CURRENT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
          .trim();
        const nCommits = out ? out.split('\n').filter(Boolean).length : 0;
        if (nCommits > 1) problems.push(`${rel}: 被 ${nCommits} 次提交改过（append-only 要求只增不改）`);
      }
    }
  } catch {
    return undecided('15.1', '第十五条', '议会记录结构',
      `结构四要素齐，但 append-only 未核：当前根目录不是 git 仓库（${PARLIAMENT_RECORDS} 的「只增不改」只能靠 git 历史证明）`,
      '在 git 工作树内运行 lint；或为记录目录提供等价的只追加证据（哈希链/外部锚）');
  }

  if (problems.length) {
    return fail('15.1', '第十五条', '议会记录结构',
      problems.slice(0, 4).join('；') + (problems.length > 4 ? ` …共 ${problems.length} 处` : ''),
      'append-only 被破坏：已被追加修改的记录不能改写，只能新增一份更正记录');
  }
  return pass('15.1', '第十五条', '议会记录结构',
    `${dirs.length} 个会期 / ${filesCount} 份记录：日期·名册·结论·来源四要素齐；git 核 append-only 通过`);
}

/**
 * 判据证据类型声明表（14.10 的自我适用）。
 * [2026-12-03 修 · 评审 B-8] 原 check_meta grep 自己源码里有没有 'keyword' 字面量，
 *   证明的是「本文件不含某个字符串」，不是「判据都以客观字段为证据」——正是 14.10 禁止的自报。
 *   改成：每项判据显式登记证据形态，meta 校验**表覆盖 CHECKS 全集**且无 keyword。
 *   漏登记一项立刻 FAIL —— 这样它验的是结构，不是措辞。
 */
const EVIDENCE_KIND = {
  '14.1': 'fingerprint',        // 段指纹前后对照
  '14.2': 'registry',           // 分类表登记项
  '14.3': 'fallback_map',       // 兜底触发 → 锁内制品的对照表
  '14.4': 'schema',             // schema 字段集比对
  '14.5': 'coverage',           // 清单覆盖集合差
  '14.6': 'registry',           // 索引层三件套的 C2 登记 + 改名钩子
  '14.7': 'task_fields',        // 约束性任务字段
  '14.8': 'redline_fields',     // 红线登记字段
  '14.9': 'step_fields',        // 四步结构字段
  '14.10': 'diff_evidence',     // 前后对照事实
  '14.11': 'state_fields',      // 状态/替代链字段
  '14.12': 'probe',             // 真跑探针
  '14.13': 'timestamp',         // 账本时间戳与节拍
  '14.14': 'fingerprint',       // 双指纹 + 版本一致性
  '14.15': 'approval_fields',   // 批准记录三要素
  '15.1': 'record_structure',   // 议会记录的目录级结构 + append-only
  meta: 'coverage',             // 本表自身：覆盖性检查
};

function check_meta() {
  const declared = Object.keys(EVIDENCE_KIND);
  const ids = CHECKS.map(([id]) => id);
  const missing = ids.filter((id) => !declared.includes(id));
  const extra = declared.filter((id) => !ids.includes(id));
  const kw = declared.filter((id) => EVIDENCE_KIND[id] === 'keyword');
  if (missing.length) return fail('meta', 'meta', '校验器自身合规', `证据类型表漏登记：${missing.join(',')}`, '为每项判据登记 evidence_kind，缺一项即 FAIL');
  if (extra.length) return fail('meta', 'meta', '校验器自身合规', `证据类型表有多余条目：${extra.join(',')}`, '删除不对应任何判据的条目');
  if (kw.length) return fail('meta', 'meta', '校验器自身合规', `以下判据声明为 keyword 型证据：${kw.join(',')}`, '改为客观字段/前后对照');
  return pass('meta', 'meta', '校验器自身合规', `${ids.length} 项判据全部登记证据形态，无 keyword 型`);
}

// ══════════════════════════════════════════════════════════════
// 汇总 / CLI
// ══════════════════════════════════════════════════════════════

const CHECKS = [
  ['14.1', check_14_1],
  ['14.2', check_14_2],
  ['14.3', check_14_3],
  ['14.4', check_14_4],
  ['14.5', check_14_5],
  ['14.6', check_14_6],
  ['14.7', check_14_7],
  ['14.8', check_14_8],
  ['14.9', check_14_9],
  ['14.10', check_14_10],
  ['14.11', check_14_11],
  ['14.12', check_14_12],
  ['14.13', check_14_13],
  ['14.14', check_14_14],
  ['14.15', check_14_15],
  ['15.1', check_15_1],
  ['meta', check_meta],
];

function summarize(results) {
  const by = { PASS: 0, FAIL: 0, UNDECIDED: 0 };
  for (const r of results) by[r.state]++;
  const total = results.length;
  const verdict = by.FAIL > 0 ? STATE.FAIL : (by.UNDECIDED > 0 ? STATE.UNDECIDED : STATE.PASS);
  return {
    verdict,
    total,
    pass: by.PASS,
    fail: by.FAIL,
    undecided: by.UNDECIDED,
    // [2026-12-03 修 · 评审 CH-18] 这个词原来叫 coverage，被读成「条款覆盖率」。
    //   它其实是**判据通过率**（通过项 / 已实现判据数）。条款覆盖率是另一个分母
    //   （有判据的条款单元 / 全部条款单元），由 clause_coverage 单独报，两者不许混用同名。
    check_pass_rate: total ? Math.round((by.PASS / total) * 1000) / 10 : 0,
    exitCode: EXIT[verdict],
    results,
  };
}

/**
 * 已知宿主人类名单：从既有治理记录派生，不另开一套体系。
 *   **唯一来源** specs/approvals.json 里 approver_type=host_human 的 who。
 *
 * [2026-12-03 修 · 评审 B-3] 原实现还读 specs/human-approvers.json —— 那是个
 *   「谁都能新建」的文件：任意进程写入 {"names":["自动程序-α"]} 即成为「已知宿主人类」，
 *   再跑 --seal 就能把锚洗白（实测通过，且不掉测试）。名单的权威源必须与锚同域：
 *   approvals.json 在受保护段内，新建 human-approvers.json 只是往盘上多写一个没人认的 JSON。
 *   故删除该来源；名单为空时 seal 直接拒绝（见 seal()），不再有 bootstrap 放行。
 */
function knownHumans() {
  const set = new Set();
  const apr = readJson('specs/approvals.json');
  for (const a of (apr && apr.approvals) || []) {
    if (a && a.approver_type === 'host_human' && a.who) set.add(String(a.who).trim());
  }
  return set;
}

// ══════════════════════════════════════════════════════════════
// 核验记账（14.13.1）
//
// 宪章原文：**核验动作可自跑，核验账本不可自改。执行者留在本机，记账者挪到本机之外。**
//   单机/无对端 → 外部公示（论坛或注册中心：服务端时刻、发出后不可删、任何人可复现）
//
// 所以 `--record` 不接受「本机时钟」当证据：它必须带一个**本机之外、可独立复算**的锚：
//   git:<sha>    —— 该 commit 已推到远端分支（锚在本机之外；时刻取自 commit 时间）
//   forum:<id>   —— 社区帖（服务端时刻；帖正文必须含本次核验摘要 anybody 可复算）
// 没有锚 → 拒绝写账本。这条拒绝本身就是 14.13.1 的可执行证据。
// ══════════════════════════════════════════════════════════════

const LEDGER_REL = 'specs/verification-ledger.json';

/** 14.13 自身依赖账本 —— 记账时不得用自己给自己打分，故它不参与「实质通过」的判定 */
const CADENCE_CHECK_ID = '14.13';

/** 除 14.13 外的判据 = 实质判据 */
function substantiveResults(results) {
  return results.filter((r) => r.id !== CADENCE_CHECK_ID);
}

/**
 * 本次核验的摘要：版本 + 锚指纹 + 各实质判据的结论与说明。
 * 外部锚（论坛帖正文）必须含这个串，别人才能独立复算「这条记录说的是哪一次核验」。
 */
function runDigest(results) {
  const anchorsRaw = read('specs/anchors.json');
  const payload = {
    version: String(read('VERSION') || '').trim(),
    anchors_sha256: anchorsRaw === null ? null : sha256(anchorsRaw),
    checks: substantiveResults(results).map((r) => ({ id: r.id, state: r.state, detail: r.detail })),
  };
  return 'charter-verify:' + sha256(stableStringify(payload));
}

function gitOut(args) {
  try {
    return execFileSync('git', args, { cwd: CURRENT_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return '';
  }
}

/** 锚类型 git：commit 必须在**远端分支**上 —— 只在本机存在的 commit 不算「在本机之外」 */
function validateGitAnchor(sha) {
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return { ok: false, reason: `不是合法的 commit sha：${sha}` };
  if (gitOut(['cat-file', '-t', sha]).trim() !== 'commit') {
    return { ok: false, reason: `本仓找不到 commit ${sha}（浅克隆？先 git fetch --unshallow）` };
  }
  const remotes = gitOut(['branch', '-r', '--contains', sha]).trim();
  if (!remotes) {
    return { ok: false, reason: `commit ${sha} 还不在任何远端分支上 —— 锚必须在本机之外，先 push 再记账` };
  }
  const at = gitOut(['show', '-s', '--format=%cI', sha]).trim();
  if (!at || !Number.isFinite(Date.parse(at))) {
    return { ok: false, reason: `取不到 commit ${sha} 的时间戳` };
  }
  return {
    ok: true, type: 'git', ref: `git:${sha}`, at,
    detail: `远端分支：${remotes.split('\n').map((s) => s.trim()).filter(Boolean).join(', ')}`,
  };
}

/** 锚类型 forum：社区帖（服务端时刻）。帖正文必须含本次核验摘要。 */
function validateForumAnchor(postId, digest) {
  if (!/^\d{6,}$/.test(postId)) return { ok: false, reason: `不是合法的帖子 id：${postId}` };
  const base = (process.env.CSB_COMMUNITY_URL || 'https://csbc.lilozkzy.top').replace(/\/+$/, '');
  let raw;
  try {
    raw = execFileSync('curl', ['-sS', '--max-time', '20', `${base}/api/posts/${postId}`], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (e) {
    return { ok: false, reason: `取帖失败（网络或端点不可达）：${(e.stderr || e.message || '').toString().trim()}` };
  }
  let post;
  try { post = JSON.parse(raw); } catch {
    return { ok: false, reason: `帖子 ${postId} 的响应不是 JSON —— 锚不可用` };
  }
  const p = post && post.post ? post.post : post;
  if (!p || !p.id) return { ok: false, reason: `帖子 ${postId} 不存在` };
  const content = String(p.content || '');
  if (!content.includes(digest)) {
    return { ok: false, reason: `帖子 ${postId} 正文不含本次核验摘要 ${digest} —— 该帖记的不是这一次核验` };
  }
  const at = p.createdAt || null;
  if (!at || !Number.isFinite(Date.parse(at))) {
    return { ok: false, reason: `帖子 ${postId} 没有可用的服务端时刻` };
  }
  return { ok: true, type: 'forum', ref: `forum:${postId}`, at, detail: `社区帖 ${postId} · 服务端时刻 ${at}` };
}

/** 校验锚。本机之外的、可独立复算的，才算数。 */
function validateAnchor(ref, digest) {
  if (!ref || !String(ref).trim()) {
    return { ok: false, reason: '--record 必须带 --anchor <git:<已推送的 sha>|forum:<帖子 id>>' };
  }
  const m = /^([a-z]+):(.+)$/.exec(String(ref).trim());
  if (!m) return { ok: false, reason: `锚格式无法识别：${ref}（应为 git:<sha> 或 forum:<帖子 id>）` };
  const [, type, value] = m;
  if (type === 'git') return validateGitAnchor(value.trim());
  if (type === 'forum') return validateForumAnchor(value.trim(), digest);
  return { ok: false, reason: `未知锚类型：${type}（只认 git / forum）` };
}

/**
 * 写核验账本。
 * 只在实质判据全 PASS 时推进 last_success_at；时刻取自**外部锚**（不是本机时钟）。
 */
function recordLedger({ anchor, digest, sum, command }) {
  const ledger = readJson(LEDGER_REL) || {};
  const substantive = substantiveResults(sum.results);
  const substantivePass = substantive.length > 0 && substantive.every((r) => r.state === STATE.PASS);
  const record = {
    at: anchor.at,
    verdict: sum.verdict,
    pass: sum.pass,
    fail: sum.fail,
    undecided: sum.undecided,
    substantive_verdict: substantivePass ? STATE.PASS : (substantive.some((r) => r.state === STATE.FAIL) ? STATE.FAIL : STATE.UNDECIDED),
    command: command || 'node scripts/charter-lint.js --record',
    digest,
    anchor: { type: anchor.type, ref: anchor.ref, detail: anchor.detail || null },
  };
  const out = Object.assign({}, ledger);
  out.schema_version = ledger.schema_version || 1;
  out.clause = ledger.clause || '14.13';
  out.cadence_days = Number.isFinite(ledger.cadence_days) && ledger.cadence_days > 0 ? ledger.cadence_days : 7;
  out.last_run = record;
  out.history = Array.isArray(ledger.history) ? ledger.history.slice() : [];
  out.history.push(record);
  if (out.history.length > 50) out.history = out.history.slice(-50);
  if (substantivePass) {
    out.last_success_at = anchor.at;
    out.last_success = record;
  }
  fs.writeFileSync(path.join(CURRENT_ROOT, LEDGER_REL), JSON.stringify(out, null, 2) + '\n');
  return { record, wrote: out, advanced: substantivePass };
}

/**
 * `--record` 主流程：跑判据 → 算摘要 → 校锚 → 写账本。
 * 锚不合格 → 一律不写账本。
 */
function record(argv) {
  const anchorIdx = argv.indexOf('--anchor');
  const anchorRef = anchorIdx >= 0 && argv[anchorIdx + 1] ? argv[anchorIdx + 1] : null;
  const command = `node scripts/charter-lint.js --record --anchor <外部锚>`;

  // ① 先跑一遍实质判据，算出这次核验的摘要
  const results = CHECKS.map(([, fn]) => fn());
  const sum = summarize(results);
  const digest = runDigest(results);

  // ② 校锚 —— 锚不合格就不许写账本
  const anchor = validateAnchor(anchorRef, digest);
  if (!anchor.ok) {
    console.error(`❌ 拒绝记账：${anchor.reason}`);
    console.error('   按 14.13.1「核验账本不可自改 · 记账者挪到本机之外」，本机时钟不算证据。');
    console.error('   本次核验摘要（贴进社区帖正文，或用已推送的 commit 当锚）：');
    console.error(`   ${digest}`);
    return 2;
  }

  // ③ 用**记完之后**的账本状态评 14.13 —— 这次核验有外部锚，节拍理应是新的
  const projected = Object.assign({}, readJson(LEDGER_REL) || {});
  projected.cadence_days = Number.isFinite(projected.cadence_days) && projected.cadence_days > 0 ? projected.cadence_days : 7;
  const substantivePass = substantiveResults(results).every((r) => r.state === STATE.PASS);
  projected.last_success_at = substantivePass ? anchor.at : projected.last_success_at;
  projected.last_run = { at: anchor.at };
  const finalResults = results.map((r) => (r.id === CADENCE_CHECK_ID ? check_14_13(projected) : r));
  const finalSum = summarize(finalResults);

  const { record: rec, advanced } = recordLedger({ anchor, digest, sum: finalSum, command });
  console.log(`✅ 已记账：核验 ${finalSum.verdict}（实质 ${rec.substantive_verdict}）· 锚 ${rec.anchor.ref}`);
  console.log(`   外部时刻：${rec.at}（取自${rec.anchor.type === 'git' ? 'commit 时间' : '社区服务端时刻'}，不是本机时钟）`);
  console.log(`   摘要：${rec.digest}`);
  console.log(`   ${advanced ? 'last_success_at 已推进' : 'last_success_at 未推进（实质判据未全过）'}`);
  console.log('   下一步：把本文件改动 commit 并 push —— 账本本身也在锚里。');
  return finalSum.exitCode;
}

/** 人类明示才允许写锚（14.12② / 14.15） */
function seal(human, opts = {}) {
  const acceptDrift = opts.acceptDrift === true;
  const reason = opts.reason || null;
  if (!human || !String(human).trim()) {
    console.error('❌ 拒绝：--seal 必须带 --human <名字>。按 14.12②，C1/C2 的锚定只能由人类明示，不接受沉默或默认同意。');
    return 2;
  }
  const name = String(human).trim();
  // [2026-11-28 修 · 评审 P1：seal 的 --human 原为任意字符串自报] 先堵格式（控制字符/换行/超长）
  if (!/^[\p{L}\p{N}·\-_ .]{1,32}$/u.test(name)) {
    console.error(`❌ 拒绝：--human "${name}" 不是合法人名（1–32 字符，仅字母/汉字/数字/空格/·/-/_/.）。`);
    return 2;
  }
  // 再堵「任意名字即可封锚」：必须命中已知宿主人类名单。
  // 诚实声明：这只是「声明的名字在名单内」，**不是密码学验签**——本地 CLI 证明不了「敲命令的是谁」。
  // 不把它说成身份验证，也不因此假装缺口已闭合。
  const humans = knownHumans();
  if (humans.size === 0) {
    // [2026-12-03 修 · B-3] 原实现此处 bootstrap 放行 —— 等于「名单空 = 谁都能封锚」。
    console.error('❌ 拒绝：approvals.json 里没有任何 approver_type=host_human 的批准记录。');
    console.error('   没有宿主人类名单就不能封锚 —— 否则「名单为空」会变成最宽松的白名单。');
    return 2;
  }
  let attestation;
  if (!humans.has(name)) {
    console.error(`❌ 拒绝：--human "${name}" 不在已知宿主人类名单内（当前可用：${[...humans].join('、')}）。`);
    console.error('   按 14.10「证据不可自证」，seal 不接受任意自报名字。');
    console.error('   如确需新增宿主人类，须在 specs/approvals.json 追加 host_human 记录（该文件在锚内、走评审）。');
    return 2;
  } else {
    attestation = 'declared_matches_approvals';
  }

  // ══════════════════════════════════════════════════════════════════
  // [2026-12-03 修 · 评审 B-2] seal 的前置门。
  //   原实现：任何能跑 node 的进程都能重算锚 —— 改受保护段 → --seal → 全绿，
  //   14.12①「自动程序永不可改 C1/C2」在实际写路径上不成立（write-gate 只被单测调用）。
  //   现在三道门：
  //     ① 写闸：canWrite({class:'C2', actor:'human', humanConfirmed:true}) 必须为真；
  //     ② 结构门：14.14（双指纹/版本）、14.15（批准人分层）必须 PASS；
  //     ③ 漂移门：14.1 必须 PASS；若确实要锚定一次**人类批准的变更**，须显式
  //        --accept-drift --reason "<为什么改>"，并把新旧指纹差异落成快照存证。
  //   ③ 的意义：让「先红后锚」不再是无痕的默认动作，而是一次留证的、有理由的选择。
  // ══════════════════════════════════════════════════════════════════
  const gate = require('./write-gate');
  if (!gate.canWrite({ class: 'C2', actor: 'human', humanConfirmed: true, human: name })) {
    console.error(`❌ 拒绝：写闸不允许（${gate.reason({ class: 'C2', actor: 'human', humanConfirmed: true })}）。`);
    return 2;
  }
  const sealChecks = {};
  for (const [cid, fn] of [['14.14', check_14_14], ['14.15', check_14_15]]) {
    let r;
    try { r = fn(); } catch (e) { r = { state: STATE.FAIL, detail: `抛错：${e.message}` }; }
    sealChecks[cid] = { state: r.state, detail: r.detail || null };
    if (r.state === STATE.FAIL) {
      console.error(`❌ 拒绝：前置判据 ${cid} 判定为 FAIL —— ${r.detail || ''}`);
      console.error('   先红后锚不允许默认发生：锚只能锚定结构自洽的状态。');
      return 1;
    }
    // UNDECIDED 不拦：它说的是「这项还没法判」（如尚无 load-fingerprint），
    // 拦住它会让新仓永远封不了第一次锚。但它必须被写进锚的元数据，不能悄悄放过。
    if (r.state === STATE.UNDECIDED) {
      console.warn(`⚠️  前置判据 ${cid} 为 UNDECIDED（${r.detail || ''}）—— 允许封锚，但已记入 anchors.json 的 seal_checks。`);
    }
  }
  let drift = null;
  {
    const r14_1 = check_14_1();
    if (r14_1.state !== STATE.PASS) {
      if (!acceptDrift) {
        console.error(`❌ 拒绝：14.1 受保护段与现有锚不符（${r14_1.state}）—— ${r14_1.detail || ''}`);
        console.error('   若这是人类批准的条款变更，请显式加 --accept-drift --reason "<为什么改>"，');
        console.error('   系统会写下新旧指纹差异快照（specs/seal-diffs/）再锚定。');
        return 1;
      }
      if (!reason) {
        console.error('❌ 拒绝：--accept-drift 必须同时给 --reason "<为什么改>"（否则「为什么变红」无据可查）。');
        return 2;
      }
      drift = { check: '14.1', state: r14_1.state, detail: r14_1.detail, reason };
    }
  }
  const spec = readJson('specs/protected-segments.json');
  if (!spec) { console.error('❌ 无 protected-segments.json，先建清单再锚定'); return 2; }
  const files = {};
  const segments = {};
  for (const seg of spec.segments || []) {
    const txt = read(seg.path);
    if (txt === null) { console.error(`⚠️ 跳过不存在的文件：${seg.path}`); continue; }
    if (!seg.start) { files[seg.path] = sha256(txt); continue; }
    const ex = extractSegment(txt, seg);
    if (!ex.ok) { console.error(`⚠️ 锚点失效，跳过：${seg.id}（${ex.reason}）`); continue; }
    segments[seg.id] = sha256(ex.body);
    files[seg.path] = sha256(txt);
  }
  const c3 = readJson('specs/c3-schema.json');
  const ct = readJson('specs/constraint-tasks.json');
  const out = {
    _comment: '指纹锚（宪章 14.1 / 14.14）。只能由人类明示 --seal 生成；自动程序不得改写。',
    schema_version: 1,
    sealed_at: new Date().toISOString(),
    sealed_by: name,
    sealed_by_attestation: attestation,
    sealed_by_attestation_note: '未做密码学验签：本字段只证明「声明的名字在已知人类名单内」，不证明「执行命令的确实是那个人」',
    // [2026-12-03 新增 · B-2] 封锚当时 14.14 / 14.15 是什么状态，写进锚里。
    //   否则「封锚时结构是否自洽」这件事锚完就查不到了。
    seal_checks: sealChecks,
    ...(drift ? { accepted_drift: { reason: drift.reason, detail: drift.detail } } : {}),
    files,
    segments,
    ...(c3 ? { schemas: { c3: { version: c3.schema_version, fields: c3.fields || [] } } } : {}),
    ...(ct && ct.tasks ? { constraintTasks: ct.tasks.map((t) => t.id) } : {}),
  };
  fs.mkdirSync(specsDir(), { recursive: true });
  // [2026-12-03 修 · B-2] 带漂移锚定时，先把「锚前/锚后」指纹差异落成快照存证。
  //   没有这一步，--accept-drift 就只是「加个参数让红灯变绿」；
  //   有了它，被改了什么、谁改的、为什么改，事后都能对。
  if (drift) {
    const prev = loadAnchors() || {};
    const segDiff = [];
    for (const [id, hash] of Object.entries(segments)) {
      const was = (prev.segments || {})[id];
      if (was && was !== hash) segDiff.push({ id, before: was, after: hash });
    }
    for (const [f, hash] of Object.entries(files)) {
      const was = (prev.files || {})[f];
      if (was && was !== hash) segDiff.push({ id: `file:${f}`, before: was, after: hash });
    }
    const dir = path.join(specsDir(), 'seal-diffs');
    fs.mkdirSync(dir, { recursive: true });
    const rec = {
      sealed_at: out.sealed_at,
      sealed_by: name,
      accepted_drift: drift,
      changed: segDiff,
      previous_sealed_at: prev.sealed_at || null,
      previous_sealed_by: prev.sealed_by || null,
    };
    const f = path.join(dir, `seal-${out.sealed_at.replace(/[:.]/g, '-')}.json`);
    fs.writeFileSync(f, JSON.stringify(rec, null, 2) + '\n');
    console.log(`⚠️  已接受漂移（${segDiff.length} 处指纹变化），差异快照：specs/seal-diffs/${path.basename(f)}`);
  }
  fs.writeFileSync(anchorsPath(), JSON.stringify(out, null, 2) + '\n');
  console.log(`✅ 已锚定 ${Object.keys(files).length} 个文件 / ${Object.keys(segments).length} 个段落（授权人：${name}）`);
  console.log(`   凭据等级：${attestation}`);
  console.log(`   锚文件：specs/anchors.json`);
  return 0;
}

/**
 * 条款覆盖率：有判据的条款单元 / 全部条款单元。
 * [2026-12-03 新增 · 评审 CH-18] 补上「另一个分母」，让两个数字不再共用一个词。
 *   统计口径（机械）：
 *     · 单元 = CHARTER.md 里 `### 14.x` 的子款 + 第一条～第十五条的主条
 *     · 有判据 = CHECKS 里存在同号判据（meta 不计）
 */
function clauseCoverage() {
  const charter = read('CHARTER.md') || '';
  const subs = [...charter.matchAll(/^### (14\.\d+) /gm)].map((m) => m[1]);
  const mains = [...charter.matchAll(/^## (第[一二三四五六七八九十]+条) /gm)].map((m) => m[1]);
  const ids = CHECKS.map(([id]) => id).filter((id) => id !== 'meta');
  const covered = subs.filter((x) => ids.includes(x));
  // 主条：第十四/十五条按「子款有判据即算覆盖」，其余主条看是否有同号判据（当前均为 0）
  const mainCovered = mains.filter((m) => {
    if (m === '第十四条') return covered.length > 0;
    if (m === '第十五条') return ids.some((x) => x.startsWith('15.'));
    return false;
  });
  const total = subs.length + mains.length;
  const have = covered.length + mainCovered.length;
  return { have, total, pct: total ? Math.round((have / total) * 1000) / 10 : 0, subs: subs.length, mains: mains.length };
}

function printHelp() {
  console.log(`charter-lint —— 宪章判据程序化校验

用法:
  node scripts/charter-lint.js                     全量跑（exit 0 全 PASS / 1 有 FAIL / 2 有 UNDECIDED）
  node scripts/charter-lint.js --json              输出 JSON（含 check_pass_rate）
  node scripts/charter-lint.js --only 14.1,14.14   只跑指定判据（全等匹配，14.1 不会连带 14.10）
  node scripts/charter-lint.js --strict            UNDECIDED 也算不通过（CI 用）
  node scripts/charter-lint.js --seal --human <名字>
                                                   人类明示封锚（三道前置门见下）
  node scripts/charter-lint.js --seal --human <名字> --accept-drift --reason "<为什么改>"
                                                   人类批准的条款变更后重新锚定，差异存 specs/seal-diffs/
  node scripts/charter-lint.js --help              本帮助

--seal 的前置门（缺一即拒绝）:
  ① 写闸 write-gate.canWrite({class:'C2',actor:'human',humanConfirmed:true})
  ② 14.14 双指纹/版本一致、14.15 批准人分层 必须 PASS
  ③ 14.1 受保护段必须与现锚一致；若要锚定人类批准的变更，须显式 --accept-drift --reason
  ④ --human 必须在 approvals.json 的 host_human 名单内（名单为空 → 拒绝，无 bootstrap 放行）

退出码: 0 PASS / 1 FAIL / 2 UNDECIDED 或缺前置条件
`);
}

function cli(argv) {
  const json = argv.includes('--json');
  const strict = argv.includes('--strict');
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0 && argv[onlyIdx + 1] ? argv[onlyIdx + 1].split(',').map((s) => s.trim()) : null;
  const humanIdx = argv.indexOf('--human');
  const human = humanIdx >= 0 ? argv[humanIdx + 1] : null;
  const reasonIdx = argv.indexOf('--reason');
  const reason = reasonIdx >= 0 ? argv[reasonIdx + 1] : null;

  if (argv.includes('--help') || argv.includes('-h')) { printHelp(); return 0; }

  if (argv.includes('--record')) {
    if (human) { console.error('❌ --record 与 --human 不可同时用：记账要外部锚，人类明示是封锚，两件事别混。'); return 2; }
    return record(argv);
  }

  if (argv.includes('--seal')) {
    return seal(human, { acceptDrift: argv.includes('--accept-drift'), reason });
  }

  // [2026-12-03 修 · B-7] 原来是 id.startsWith(o)：`--only 14.1` 会连带跑
  //   14.10–14.15 共 7 项。改成全等或子款前缀（14.12 能匹配 14.12①，但不匹配 14.1x）。
  const selected = only
    ? CHECKS.filter(([id]) => only.some((o) => id === o || id.startsWith(o + '.') || id.startsWith(o + '①')))
    : CHECKS;
  if (!selected.length) { console.error(`❌ --only ${only.join(',')} 没有匹配任何判据`); return 2; }

  const results = selected.map(([, fn]) => fn());
  const sum = summarize(results);
  // [合并 2026-12-03] 本机时钟自动记账已删除：14.13.1 要求「记账者挪到本机之外」，
  //   推进账本只能走 --record --anchor <git:已推送sha|forum:帖子id>（见 record()）。

  if (json) {
    console.log(JSON.stringify(sum, null, 2));
  } else {
    const icon = { PASS: '✅', FAIL: '❌', UNDECIDED: '⏸️' };
    for (const r of sum.results) {
      console.log(`${icon[r.state]} ${r.clause.padEnd(8)} ${r.title}  —— ${r.detail || ''}`);
      if (r.state !== STATE.PASS && r.fix) console.log(`      ↳ 怎么让它变可判：${r.fix}`);
    }
    console.log('');
    console.log(`合计 ${sum.total} 项判据：✅ ${sum.pass} · ❌ ${sum.fail} · ⏸️ ${sum.undecided}  · 判据通过率 ${sum.check_pass_rate}%`);
    const cc = clauseCoverage();
    console.log(`条款覆盖率 ${cc.have}/${cc.total}（${cc.pct}%）—— 有判据的条款单元 / 全部条款单元；与上面的「判据通过率」不是同一个分母`);
    console.log(`结论 ${sum.verdict}（exit ${sum.exitCode}）${sum.undecided ? ' —— 「没做」不等于「做错了」，UNDECIDED 会告诉你缺什么才能判' : ''}`);
  }

  if (strict && sum.undecided > 0 && sum.fail === 0) return 2;
  return sum.exitCode;
}

module.exports = { extractSegment, setRoot, seal, knownHumans, clauseCoverage, check_14_1, check_14_2, check_14_3, check_14_4, check_14_5, check_14_6, check_14_7, check_14_8, check_14_9, check_14_10, check_14_11, check_14_12, check_14_13, check_14_14, check_14_15, check_15_1, check_meta, summarize, CHECKS, sha256, STATE, EXIT, ROOT, record, recordLedger, validateAnchor, runDigest, substantiveResults, LEDGER_REL };

if (require.main === module) process.exitCode = cli(process.argv.slice(2));
