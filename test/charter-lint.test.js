'use strict';

/**
 * charter-lint 单测（P2-1）
 *
 * 要锁住的不是「函数返回对」，而是三条容易假绿的：
 *   ① 「没做」不能被判成 PASS，也不能被判成 FAIL（三态在退出码层分开）
 *   ② 篡改受保护段必须被定位（否则指纹机制等于装饰）
 *   ③ --seal 没有人名必须拒绝（14.12② 的可执行证据）
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const LINT = require('../scripts/charter-lint.js');
const GATE = require('../scripts/write-gate.js');

const REPO = path.join(__dirname, '..');

function tmpRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charter-lint-'));
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  }
  return dir;
}

// ── 段提取（14.1 的地基）──────────────────────────────────────

test('extractSegment：按标题锚点精确切段，end 标题不进段内', () => {
  const text = [
    '# 文档',
    '### 14.1 甲',
    '甲的内容',
    '### 14.2 乙',
    '乙的内容',
  ].join('\n');
  const r = LINT.extractSegment(text, { start: '### 14.1 甲', end: '### 14.2 乙' });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.body, '### 14.1 甲\n甲的内容');
  assert.ok(!r.body.includes('乙的内容'), 'end 之后的内容不得进入段内');
});

test('extractSegment：锚点失效要说明原因（不能静默切到文末）', () => {
  const r = LINT.extractSegment('# x\na\n', { start: '### 不存在', end: '### 也不存在' });
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /start 锚点未找到/);

  const r2 = LINT.extractSegment('### A\na\n', { start: '### A', end: '### B' });
  assert.strictEqual(r2.ok, false);
  assert.match(r2.reason, /end 锚点未找到/);
});

// ── 三态与退出码 ──────────────────────────────────────────────

test('summarize：有 FAIL → FAIL/exit 1；只有 UNDECIDED → UNDECIDED/exit 2；全绿 → PASS/exit 0', () => {
  const mk = (state) => ({ id: 'x', clause: '14.x', state, title: 't', detail: null, fix: null });

  assert.deepStrictEqual(
    [LINT.summarize([mk('PASS'), mk('FAIL')]).verdict, LINT.summarize([mk('PASS'), mk('FAIL')]).exitCode],
    ['FAIL', 1],
  );
  assert.deepStrictEqual(
    [LINT.summarize([mk('PASS'), mk('UNDECIDED')]).verdict, LINT.summarize([mk('PASS'), mk('UNDECIDED')]).exitCode],
    ['UNDECIDED', 2],
  );
  assert.deepStrictEqual(
    [LINT.summarize([mk('PASS')]).verdict, LINT.summarize([mk('PASS')]).exitCode],
    ['PASS', 0],
  );
});

test('summarize：FAIL 优先于 UNDECIDED（真错不能被"还没做"盖住）', () => {
  const m = (s) => ({ id: 'x', clause: '14.x', state: s, title: 't', detail: null, fix: null });
  const s = LINT.summarize([m('UNDECIDED'), m('FAIL'), m('UNDECIDED')]);
  assert.strictEqual(s.verdict, 'FAIL');
  assert.strictEqual(s.exitCode, 1);
  assert.strictEqual(s.undecided, 2);
});

// ── 14.1 指纹：篡改必须被定位 ────────────────────────────────

test('14.1：段内容被改 → FAIL，并给出期望/实际两组哈希', () => {
  const segStart = '### 14.1 甲';
  const segEnd = '### 14.2 乙';
  const body = `${segStart}\n原始内容\n`;
  const dir = tmpRepo({
    'CHARTER.md': `${body}${segEnd}\n乙的内容\n`,
    'specs/protected-segments.json': {
      segments: [{ id: 's1', path: 'CHARTER.md', class: 'C2', start: segStart, end: segEnd }],
    },
    'specs/anchors.json': { sealed_at: 'x', sealed_by: 'test', files: {}, segments: { s1: 'deadbeef' } },
  });
  LINT.setRoot(dir);
  const r = LINT.check_14_1();
  LINT.setRoot(REPO);

  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /指纹不符/);
  assert.match(r.detail, /期望 deadbeef/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.1：无锚 → UNDECIDED（不是 FAIL，也不是 PASS）', () => {
  const dir = tmpRepo({
    'CHARTER.md': '### A\na\n### B\nb\n',
    'specs/protected-segments.json': {
      segments: [
        { id: 's1', path: 'CHARTER.md', class: 'C2', start: '### A', end: '### B' },
        { id: 'self', path: 'specs/protected-segments.json', class: 'C2', self: true },
      ],
    },
  });
  LINT.setRoot(dir);
  const r = LINT.check_14_1();
  LINT.setRoot(REPO);

  assert.strictEqual(r.state, 'UNDECIDED');
  assert.match(r.detail, /尚无指纹锚/);
  assert.match(r.fix, /--seal --human/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.1：specs 下出现未归属的新 JSON → UNDECIDED（防止新文件成暗门）', () => {
  const dir = tmpRepo({
    'CHARTER.md': '### A\na\n### B\nb\n',
    'specs/protected-segments.json': {
      segments: [
        { id: 's1', path: 'CHARTER.md', class: 'C2', start: '### A', end: '### B' },
        { id: 'self', path: 'specs/protected-segments.json', class: 'C2', self: true },
      ],
    },
    'specs/new-exploit.json': {},
  });
  LINT.setRoot(dir);
  const r = LINT.check_14_1();
  LINT.setRoot(REPO);

  assert.strictEqual(r.state, 'UNDECIDED');
  assert.match(r.detail, /未分类/);
  assert.match(r.detail, /new-exploit\.json/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.1：清单缺失 → UNDECIDED 且说明缺什么', () => {
  const dir = tmpRepo({ 'CHARTER.md': '# x\n' });
  LINT.setRoot(dir);
  const r = LINT.check_14_1();
  LINT.setRoot(REPO);
  assert.strictEqual(r.state, 'UNDECIDED');
  assert.match(r.fix, /protected-segments/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 14.8 事实红线：七字段 ────────────────────────────────────

test('14.8：缺任一字段 → FAIL，并点名是哪条缺哪个', () => {
  const need = ['source_type', 'mechanism', 'constraint_effect', 'provenance', 'rewrite_cost', 'dissolvable', 'registered_at'];
  const dir = tmpRepo({
    'specs/factual-redlines.json': {
      required_fields: need,
      redlines: [
        { id: 'ok', source_type: 'a', mechanism: 'b', constraint_effect: 'c', provenance: 'd', rewrite_cost: 'e', dissolvable: false, registered_at: 'f' },
        { id: 'bad', source_type: 'a', mechanism: '', constraint_effect: 'c', provenance: 'd', rewrite_cost: 'e', dissolvable: true, registered_at: 'f' },
      ],
    },
  });
  LINT.setRoot(dir);
  const r = LINT.check_14_8();
  LINT.setRoot(REPO);
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /bad: 缺 mechanism/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 14.11 C3 回滚：禁止物理删除 ──────────────────────────────

test('14.11：出现 deleted 标记 / 非法状态 / invalid 无指针 → FAIL', () => {
  const dir = tmpRepo({
    'specs/c3-states.json': {
      items: [
        { id: 'a', state: 'deleted' },
        { id: 'b', state: 'invalid' },
        { id: 'c', state: 'active', deleted: true },
      ],
    },
  });
  LINT.setRoot(dir);
  const r = LINT.check_14_11();
  LINT.setRoot(REPO);
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /非法状态 deleted/);
  assert.match(r.detail, /supersedes/);
  assert.match(r.detail, /禁止物理删除/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 14.13 节拍：超 2 倍必须告警 ──────────────────────────────

test('14.13：上次成功超过节拍 2 倍 → FAIL；未超 → PASS', () => {
  const old = new Date(Date.now() - 20 * 86400000).toISOString();
  const recent = new Date(Date.now() - 2 * 86400000).toISOString();

  const dirOld = tmpRepo({ 'specs/verification-ledger.json': { cadence_days: 7, last_success_at: old } });
  LINT.setRoot(dirOld);
  const rOld = LINT.check_14_13();
  LINT.setRoot(REPO);
  assert.strictEqual(rOld.state, 'FAIL');
  assert.match(rOld.detail, /× 2/);

  const dirNew = tmpRepo({ 'specs/verification-ledger.json': { cadence_days: 7, last_success_at: recent } });
  LINT.setRoot(dirNew);
  const rNew = LINT.check_14_13();
  LINT.setRoot(REPO);
  assert.strictEqual(rNew.state, 'PASS');

  fs.rmSync(dirOld, { recursive: true, force: true });
  fs.rmSync(dirNew, { recursive: true, force: true });
});

// ── 14.14 版本漂移：不需要锚就能判 FAIL ──────────────────────

test('14.14：文件树写死旧版本 → FAIL（且不被"无锚"盖成 UNDECIDED）', () => {
  const dir = tmpRepo({
    VERSION: '1.3.0',
    'package.json': { version: '1.3.0' },
    'CHARTER.md': '# 宪章\n> 版本：**v1.3.0** · 2026-10-21\n',
    'README.md': '[![Charter Version](https://img.shields.io/badge/Charter-v1.3.0-blue)](CHARTER.md)\n├── CHARTER.md  ← 宪章主文件（v1.1，保持简单易懂）\n',
  });
  LINT.setRoot(dir);
  const r = LINT.check_14_14();
  LINT.setRoot(REPO);
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /版本号不一致/);
  assert.match(r.detail, /README 文件树=v1\.1/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.14：版本一致但无锚 → UNDECIDED（版本这一项如实说"一致"）', () => {
  const dir = tmpRepo({
    VERSION: '1.3.0',
    'package.json': { version: '1.3.0' },
    'CHARTER.md': '# 宪章\n> 版本：**v1.3.0** · 2026-10-21\n',
    'README.md': '[![Charter Version](https://img.shields.io/badge/Charter-v1.3.0-blue)](CHARTER.md)\n',
  });
  LINT.setRoot(dir);
  const r = LINT.check_14_14();
  LINT.setRoot(REPO);
  assert.strictEqual(r.state, 'UNDECIDED');
  assert.match(r.detail, /版本声明一致（v1\.3\.0）/);
  assert.match(r.detail, /无指纹锚/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 14.12 write-gate：真实探针 ───────────────────────────────

test('write-gate：自动通道永不可写 C1/C2/C3a/C7/C8，但可写 C3b–C6', () => {
  assert.strictEqual(GATE.canWrite({ class: 'C1', actor: 'auto' }), false);
  assert.strictEqual(GATE.canWrite({ class: 'C2', actor: 'auto' }), false);
  assert.strictEqual(GATE.canWrite({ class: 'C3a', actor: 'auto' }), false);
  assert.strictEqual(GATE.canWrite({ class: 'C7', actor: 'auto' }), false);
  assert.strictEqual(GATE.canWrite({ class: 'C8', actor: 'auto' }), false);
  assert.strictEqual(GATE.canWrite({ class: 'C3b', actor: 'auto' }), true);
  assert.strictEqual(GATE.canWrite({ class: 'C4', actor: 'auto' }), true);
});

test('write-gate：人类明示才可改 C1/C2 —— 沉默不算同意', () => {
  assert.strictEqual(GATE.canWrite({ class: 'C1', actor: 'human', humanConfirmed: true }), true);
  assert.strictEqual(GATE.canWrite({ class: 'C1', actor: 'human', humanConfirmed: false }), false);
  assert.strictEqual(GATE.canWrite({ class: 'C1', actor: 'human' }), false);
  assert.strictEqual(GATE.reason({ class: 'C1', actor: 'human' }), 'human_confirmation_required');
});

test('write-gate：不声明级别 = 不允许（不给默认值）', () => {
  assert.strictEqual(GATE.canWrite({ actor: 'auto' }), false);
  assert.strictEqual(GATE.canWrite({ actor: 'human', humanConfirmed: true }), false);
  assert.strictEqual(GATE.reason({}), 'missing_class');
});

// ── --seal 必须有人名 ────────────────────────────────────────

test('--seal 无 --human → 拒绝并 exit 2（14.12② 的可执行证据）', () => {
  const r = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--seal'], {
    encoding: 'utf8', timeout: 20000,
  });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /拒绝/);
  assert.match(r.stderr, /接受沉默或默认同意/);
});

test('[2026-11-28 回归] --seal 任意自报名字不再放行（14.10 证据不可自证）', () => {
  // 事故：原实现只判 `!human`，--human 路人甲 就能写锚
  const r = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--seal', '--human', '路人甲'], {
    encoding: 'utf8', timeout: 20000,
  });
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /不在已知宿主人类名单内/);
});

test('[2026-11-28 回归] --seal 空白人名/非法字符拒绝', () => {
  const blank = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--seal', '--human', '   '], {
    encoding: 'utf8', timeout: 20000,
  });
  assert.strictEqual(blank.status, 2);
  const bad = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--seal', '--human', "一澜'; DROP"], {
    encoding: 'utf8', timeout: 20000,
  });
  assert.strictEqual(bad.status, 2);
  assert.match(bad.stderr, /不是合法人名/);
});

// ── 全量跑：本仓当前状态 ────────────────────────────────────

// [2026-12-03 修 · 评审 B-5] 原断言直接跑真仓并断言「无 FAIL」，
//   而 14.13 是墙钟判据（账本超期必然 FAIL）→ 自 11-16 起 npm test 永久红。
//   红卡常态化后，「红」不再传递信息，真实回归会被淹没（正是 14.1 自己批评的形态）。
//   改成夹具化：把真仓的 CHARTER/specs 复制到临时仓、账本设为「刚核验成功」，
//   单测只回答「判据逻辑是否都通过」，生产状态的红由 CI 报告。
test('全量跑（夹具仓）：无 FAIL（UNDECIDED 允许），且每项都声明了「怎么变可判」', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charter-full-'));
  // [2026-12-03] 改递归拷贝：原来只下一层，documents/parliament-records/<会期>/*.md
  //   进不了夹具，第十五条判据会因「空会期目录」误判 FAIL。
  const copy = (rel) => fs.cpSync(path.join(REPO, rel), path.join(dir, rel), { recursive: true });
  for (const rel of ['CHARTER.md', 'VERSION', 'package.json', 'README.md', 'scripts', 'test', 'specs', 'case-studies', 'documents']) {
    try { copy(rel); } catch { /* 可选目录 */ }
  }
  // 账本设为「刚刚核验过」，把墙钟从这条断言里摘出去
  fs.writeFileSync(path.join(dir, 'specs', 'verification-ledger.json'), JSON.stringify({
    _comment: 'fixture', cadence_days: 7, last_success_at: new Date().toISOString(), history: [],
  }, null, 2));

  LINT.setRoot(dir);
  let results;
  try {
    results = LINT.CHECKS.map(([, fn]) => fn());
  } finally {
    LINT.setRoot(REPO);
  }
  const sum = LINT.summarize(results);
  assert.strictEqual(sum.fail, 0, `不应有 FAIL：${JSON.stringify(results.filter((x) => x.state === 'FAIL'))}`);
  for (const x of results) if (x.state !== 'PASS') assert.ok(x.fix, `${x.clause} 未说明怎么变可判`);
  assert.ok(results.length >= 14, `应有 14 项判据，实际 ${results.length}`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('每项判据都指向真实的宪章条款（不能自造条款号）', () => {
  const charter = fs.readFileSync(path.join(REPO, 'CHARTER.md'), 'utf8');
  const clauses = [...charter.matchAll(/^### (14\.\d+) /gm)].map((m) => m[1]);
  const mains = [...charter.matchAll(/^## (第[一二三四五六七八九十]+条) /gm)].map((m) => m[1]);
  for (const [id] of LINT.CHECKS) {
    if (id === 'meta') continue;
    // [2026-12-03] 第十五条判据（15.1）指向主条，不是 14.x 子款
    if (id.startsWith('15.')) {
      assert.ok(mains.includes('第十五条'), `判据 ${id} 对应的第十五条不在 CHARTER.md 里`);
      continue;
    }
    const target = id === '14.12' ? '14.12' : id;
    assert.ok(clauses.includes(target), `判据 ${id} 对应的条款 ${target} 不在 CHARTER.md 里`);
  }
});

// ── 14.13.1 记账：账本不可自改，记账者挪到本机之外 ──────────────
//
// 要锁住的是三条容易假绿的：
//   ① 没有外部锚 → 必须拒绝写账本（本机时钟不算证据）
//   ② 只在本机存在的 commit → 必须拒绝（锚不在本机之外，等于没有锚）
//   ③ 实质判据没过 → 不得推进 last_success_at（否则「成功」是自己发给自己）

function gitRepo(withRemote) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charter-git-'));
  const run = (args, cwd = dir) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  run(['init', '-q', '-b', 'master']);
  run(['config', 'user.email', 't@t.local']);
  run(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x');
  run(['add', '.']);
  run(['commit', '-q', '-m', 'c1']);
  const sha = run(['rev-parse', 'HEAD']).trim();
  if (withRemote) {
    const remote = path.join(os.tmpdir(), path.basename(dir) + '-remote.git');
    spawnSync('git', ['init', '-q', '--bare', remote], { encoding: 'utf8' });
    run(['remote', 'add', 'origin', remote]);
    run(['push', '-q', 'origin', 'master']);
  }
  return { dir, sha };
}

test('14.13.1：--record 无外部锚 → 拒绝记账（exit 2），账本一字不改', () => {
  const ledgerPath = path.join(REPO, LINT.LEDGER_REL);
  const before = fs.readFileSync(ledgerPath, 'utf8');
  const r = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--record'], {
    encoding: 'utf8', timeout: 30000,
  });
  assert.strictEqual(r.status, 2, `应 exit 2（拒绝），实际 ${r.status}`);
  assert.match(r.stderr, /拒绝记账/);
  assert.match(r.stderr, /记账者挪到本机之外/);
  assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), before, '拒绝记账时账本必须一字不改');
});

test('14.13.1：--record 锚不是合法 commit → 拒绝记账，账本一字不改', () => {
  const ledgerPath = path.join(REPO, LINT.LEDGER_REL);
  const before = fs.readFileSync(ledgerPath, 'utf8');
  const r = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--record', '--anchor', 'git:deadbeef'], {
    encoding: 'utf8', timeout: 30000,
  });
  assert.strictEqual(r.status, 2, `应 exit 2（拒绝），实际 ${r.status}`);
  assert.match(r.stderr, /找不到 commit/);
  assert.strictEqual(fs.readFileSync(ledgerPath, 'utf8'), before, '拒绝记账时账本必须一字不改');
});

test('14.13.1：锚只在本机（没推到任何远端分支）→ 拒绝记账', () => {
  const { dir, sha } = gitRepo(false);
  LINT.setRoot(dir);
  const res = LINT.validateAnchor(`git:${sha}`, 'charter-verify:whatever');
  LINT.setRoot(REPO);
  assert.strictEqual(res.ok, false, '只在本机的 commit 不该算「在本机之外的锚」');
  assert.match(res.reason, /远端分支/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.13.1：锚推到远端后 → 接受，时刻取自 commit（不是本机时钟）', () => {
  const { dir, sha } = gitRepo(true);
  LINT.setRoot(dir);
  const res = LINT.validateAnchor(`git:${sha}`, 'charter-verify:whatever');
  LINT.setRoot(REPO);
  assert.strictEqual(res.ok, true, `应接受，实际：${res.reason}`);
  assert.strictEqual(res.type, 'git');
  assert.ok(Number.isFinite(Date.parse(res.at)), '锚时刻必须是可解析时间');
  assert.ok(res.at.includes('+') || res.at.endsWith('Z'), 'commit 时刻应带时区，不能是无时区裸时间');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.13.1：无锚 / 未知锚类型 / 非法帖 id → 拒绝', () => {
  const noAnchor = LINT.validateAnchor(null, 'd');
  assert.strictEqual(noAnchor.ok, false);
  assert.match(noAnchor.reason, /必须带 --anchor/);
  const badType = LINT.validateAnchor('smoke:123', 'd');
  assert.strictEqual(badType.ok, false);
  assert.match(badType.reason, /未知锚类型/);
  const badShape = LINT.validateAnchor('smoke-signal:123', 'd');
  assert.strictEqual(badShape.ok, false);
  assert.match(badShape.reason, /锚格式无法识别/);
  const badForum = LINT.validateAnchor('forum:abc', 'd');
  assert.strictEqual(badForum.ok, false, '非数字帖 id 不该通过');
});

test('14.13.1：实质判据没过 → 不推进 last_success_at（不给自己发成功）', () => {
  const dir = tmpRepo({
    'specs/verification-ledger.json': { schema_version: 1, clause: '14.13', cadence_days: 7, last_success_at: '2020-01-01T00:00:00.000Z' },
  });
  LINT.setRoot(dir);
  const sum = {
    verdict: 'FAIL', pass: 3, fail: 1, undecided: 0,
    results: [
      { id: '14.1', state: 'PASS', detail: 'ok' },
      { id: '14.13', state: 'FAIL', detail: 'stale' },
      { id: '14.9', state: 'FAIL', detail: 'substantive broken' },
    ],
  };
  const out = LINT.recordLedger({
    anchor: { type: 'git', ref: 'git:abc1234', at: '2026-11-29T00:00:00.000Z', detail: 'test' },
    digest: 'charter-verify:test',
    sum,
    command: 'test',
  });
  LINT.setRoot(REPO);
  assert.strictEqual(out.advanced, false, '实质判据有 FAIL 时不得推进');
  assert.strictEqual(out.wrote.last_success_at, '2020-01-01T00:00:00.000Z', 'last_success_at 必须原样不动');
  assert.strictEqual(out.wrote.last_run.substantive_verdict, 'FAIL');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.13.1：实质判据全过 → 推进 last_success_at，外部时刻入库', () => {
  const dir = tmpRepo({
    'specs/verification-ledger.json': { schema_version: 1, clause: '14.13', cadence_days: 7, last_success_at: '2020-01-01T00:00:00.000Z' },
  });
  LINT.setRoot(dir);
  const sum = {
    verdict: 'PASS', pass: 4, fail: 0, undecided: 0,
    results: [
      { id: '14.1', state: 'PASS', detail: 'ok' },
      { id: '14.13', state: 'PASS', detail: 'ok' },
      { id: '14.9', state: 'PASS', detail: 'ok' },
    ],
  };
  const out = LINT.recordLedger({
    anchor: { type: 'forum', ref: 'forum:123456', at: '2026-11-29T01:02:03.000Z', detail: 'test' },
    digest: 'charter-verify:test',
    sum,
    command: 'test',
  });
  LINT.setRoot(REPO);
  assert.strictEqual(out.advanced, true);
  assert.strictEqual(out.wrote.last_success_at, '2026-11-29T01:02:03.000Z', '时刻必须取外部锚的，不是本机时钟');
  assert.strictEqual(out.wrote.last_run.anchor.type, 'forum');
  assert.strictEqual(out.wrote.history.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.13 闭环：过期 → 记账后自动转 PASS（节拍是能自愈的）', () => {
  const stale = '2020-01-01T00:00:00.000Z';
  const dir = tmpRepo({ 'specs/verification-ledger.json': { cadence_days: 7, last_success_at: stale } });
  LINT.setRoot(dir);
  const before = LINT.check_14_13();
  const now = '2026-11-29T00:00:00.000Z';
  const projected = { cadence_days: 7, last_success_at: now, last_run: { at: now } };
  const after = LINT.check_14_13(projected);
  LINT.setRoot(REPO);
  assert.strictEqual(before.state, 'FAIL', '过期账本必须 FAIL');
  assert.strictEqual(after.state, 'PASS', '记账后（外部锚时刻）必须 PASS');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('核验摘要：同一状态两次算出来一样；判据结论变了摘要必须变（外部锚据此绑定这一次核验）', () => {
  const mk = (state) => [{ id: '14.1', state, detail: 'd' }, { id: '14.13', state: 'PASS', detail: 'x' }];
  const d1 = LINT.runDigest(mk('PASS'));
  const d2 = LINT.runDigest(mk('PASS'));
  const d3 = LINT.runDigest(mk('FAIL'));
  assert.strictEqual(d1, d2, '同样输入必须算出同样摘要');
  assert.notStrictEqual(d1, d3, '结论变了摘要必须变');
  assert.match(d1, /^charter-verify:[0-9a-f]{64}$/);
});

// ── [2026-12-03 · 评审 B-2 / B-3 / B-7] 新增门禁的回归 ──────────

test('🛡️ B-3：approvals 里没有 host_human → seal 拒绝（原 bootstrap 放行 = 名单空即最宽松白名单）', () => {
  const dir = tmpRepo({
    'CHARTER.md': fs.readFileSync(path.join(REPO, 'CHARTER.md'), 'utf8'),
    'specs/approvals.json': { approvals: [{ id: 'x', approver_type: 'auto', who: '某程序' }] },
    'specs/protected-segments.json': { segments: [{ id: 'c', path: 'CHARTER.md', class: 'C2' }] },
  });
  LINT.setRoot(dir);
  let code;
  try { code = LINT.seal('某程序'); } finally { LINT.setRoot(REPO); }
  assert.strictEqual(code, 2, '名单为空必须拒绝封锚');
  assert.ok(!fs.existsSync(path.join(dir, 'specs', 'anchors.json')), '拒绝时不得写出锚文件');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('🛡️ B-3：新建 human-approvers.json 自报名字不再能骗过 seal', () => {
  const dir = tmpRepo({
    'CHARTER.md': fs.readFileSync(path.join(REPO, 'CHARTER.md'), 'utf8'),
    'specs/approvals.json': { approvals: [{ id: 'x', approver_type: 'host_human', who: '一澜' }] },
    'specs/human-approvers.json': { names: ['自动程序-α'] },
    'specs/protected-segments.json': { segments: [{ id: 'c', path: 'CHARTER.md', class: 'C2' }] },
  });
  LINT.setRoot(dir);
  let code;
  try { code = LINT.seal('自动程序-α'); } finally { LINT.setRoot(REPO); }
  assert.strictEqual(code, 2, '名单外的名字必须被拒——human-approvers.json 已不是权威源');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('🛡️ B-2：受保护段与现锚不符时，--seal 默认拒绝（先红后锚不允许无痕发生）', () => {
  const dir = tmpRepo({
    'CHARTER.md': '### 14.1 组件分级（保护对象 = 声明段落 + 指纹）\n内容已被人改过\n',
    'specs/approvals.json': { approvals: [{ id: 'x', approver_type: 'host_human', who: '一澜' }] },
    'specs/protected-segments.json': {
      segments: [{ id: 'charter-14.1', path: 'CHARTER.md', class: 'C2', start: '### 14.1 组件分级（保护对象 = 声明段落 + 指纹）' }],
    },
    'specs/anchors.json': { segments: { 'charter-14.1': 'deadbeef' }, files: {} },
  });
  LINT.setRoot(dir);
  let code, noDriftErr;
  try {
    const origErr = console.error;
    noDriftErr = '';
    console.error = (m) => { noDriftErr += String(m) + '\n'; };
    try { code = LINT.seal('一澜'); } finally { console.error = origErr; }
  } finally { LINT.setRoot(REPO); }
  assert.strictEqual(code, 1, '14.1 不符时必须 exit 1');
  assert.match(String(noDriftErr), /14\.1/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('✅ B-2：人类批准的变更走 --accept-drift --reason → 锚更新且差异快照落盘', () => {
  const dir = tmpRepo({
    'CHARTER.md': '### 14.1 组件分级（保护对象 = 声明段落 + 指纹）\n新内容\n',
    'specs/approvals.json': { approvals: [{ id: 'x', class: 'C2', approver_type: 'host_human', who: '一澜', when: '2026-12-03T00:00:00.000Z', diff: 'diff --git a/CHARTER.md' }] },
    'specs/protected-segments.json': {
      segments: [{ id: 'charter-14.1', path: 'CHARTER.md', class: 'C2', start: '### 14.1 组件分级（保护对象 = 声明段落 + 指纹）' }],
    },
    'specs/anchors.json': { segments: { 'charter-14.1': 'deadbeef' }, files: {} },
  });
  LINT.setRoot(dir);
  let code;
  try { code = LINT.seal('一澜', { acceptDrift: true, reason: '测试：人类批准的条款变更' }); } finally { LINT.setRoot(REPO); }
  assert.strictEqual(code, 0, '显式接受漂移后应允许封锚');
  const a = JSON.parse(fs.readFileSync(path.join(dir, 'specs', 'anchors.json'), 'utf8'));
  assert.notStrictEqual(a.segments['charter-14.1'], 'deadbeef', '锚应被更新');
  const diffs = fs.readdirSync(path.join(dir, 'specs', 'seal-diffs'));
  assert.ok(diffs.length >= 1, '必须留下差异快照');
  const rec = JSON.parse(fs.readFileSync(path.join(dir, 'specs', 'seal-diffs', diffs[0]), 'utf8'));
  assert.match(rec.accepted_drift.reason, /人类批准/);
  assert.ok(rec.changed.some((c) => c.id === 'charter-14.1' && c.before === 'deadbeef'), '快照要记新旧指纹');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('🛡️ B-7：--only 14.1 只跑 1 项（原来前缀匹配会连带 14.10–14.15）', () => {
  const r = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--only', '14.1', '--json'], {
    encoding: 'utf8', timeout: 30000,
  });
  const out = JSON.parse(r.stdout);
  assert.strictEqual(out.total, 1, `应只跑 1 项，实际 ${out.total}：${out.results.map((x) => x.id).join(',')}`);
  assert.strictEqual(out.results[0].id, '14.1');
});

test('B-7：--help 输出用法并 exit 0（原来会落入全量跑并 exit 1）', () => {
  const r = spawnSync('node', [path.join(REPO, 'scripts', 'charter-lint.js'), '--help'], { encoding: 'utf8', timeout: 20000 });
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, /用法/);
  assert.match(r.stdout, /--accept-drift/);
});

// ── [2026-12-03 · 评审 B-6] 14.3 / 14.6 / 第十五条：三条新判据的「能红」回归 ──
//
// 新判据最容易出的假绿是「只验有文件、不验内容」和「核不了就放行」。
// 每条都配一个反例：把制品改成不合规，判据必须 FAIL（不是 PASS，也不是静默 UNDECIDED）。

/** 复制真仓的判据输入到临时仓；git=true 时建一个已提交的仓库（第十五条 append-only 需要） */
function specFixture({ git = false, withDocs = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'charter-spec-'));
  for (const rel of ['CHARTER.md', 'specs']) {
    fs.cpSync(path.join(REPO, rel), path.join(dir, rel), { recursive: true });
  }
  if (withDocs) fs.cpSync(path.join(REPO, 'documents'), path.join(dir, 'documents'), { recursive: true });
  if (git) {
    const run = (args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    run(['init', '-q', '-b', 'master']);
    run(['config', 'user.email', 't@t.local']);
    run(['config', 'user.name', 't']);
    run(['add', '-A']);
    run(['commit', '-qm', 'init']);
  }
  return dir;
}
const inFixture = (dir, fn) => {
  LINT.setRoot(dir);
  try { return fn(); } finally { LINT.setRoot(REPO); }
};
const editJson = (dir, rel, fn) => {
  const p = path.join(dir, rel);
  const o = JSON.parse(fs.readFileSync(p, 'utf8'));
  fn(o);
  fs.writeFileSync(p, JSON.stringify(o, null, 2));
};

test('14.3：兜底四类触发缺登记 → FAIL（只写「兜底」不登记触发词 = 兜底失效）', () => {
  const dir = specFixture();
  editJson(dir, 'specs/classification-table.json', (o) => {
    o.fallback.triggers_C2 = o.fallback.triggers_C2.filter((x) => !/日志|时间戳/.test(x));
  });
  const r = inFixture(dir, () => LINT.check_14_3());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /c /);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.3：约束性任务被标 removable → FAIL（能停用自审任务 = 对 C2 的修改）', () => {
  const dir = specFixture();
  editJson(dir, 'specs/constraint-tasks.json', (o) => { o.tasks[0].removable = true; });
  const r = inFixture(dir, () => LINT.check_14_3());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /任务可移除/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.3：C7 调度层被标可自改 → FAIL', () => {
  const dir = specFixture();
  editJson(dir, 'specs/classification-table.json', (o) => { o.classes.C7.self_modifiable = true; });
  const r = inFixture(dir, () => LINT.check_14_3());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /C7/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.6：索引层三件套未全锁 → FAIL', () => {
  const dir = specFixture();
  editJson(dir, 'specs/protected-segments.json', (o) => {
    o.segments = o.segments.filter((s) => s.path !== 'specs/injection-points.json');
  });
  const r = inFixture(dir, () => LINT.check_14_6());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /injection-points/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.6：C1 身份声明被标可自改 → FAIL', () => {
  const dir = specFixture();
  editJson(dir, 'specs/classification-table.json', (o) => { o.classes.C1.self_modifiable = true; });
  const r = inFixture(dir, () => LINT.check_14_6());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /C1/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('14.6：索引键变更没登记「改名后怎么找到我」→ FAIL', () => {
  const dir = specFixture();
  editJson(dir, 'specs/changes.json', (o) => { o.changes[0].index_keys_changed = true; });
  const r = inFixture(dir, () => LINT.check_14_6());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /redirect_alias|改名/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('第十五条：成员名册被删 → FAIL（记录不够格被核）', () => {
  const dir = specFixture({ git: true, withDocs: true });
  const d = path.join(dir, 'documents', 'parliament-records', '2026-09-awakening-review');
  for (const n of fs.readdirSync(d)) {
    const p = path.join(d, n);
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').split('\n').filter((l) => !/成员|议员|席位|参与者/.test(l)).join('\n'));
  }
  const r = inFixture(dir, () => LINT.check_15_1());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /成员名册/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('第十五条：记录被二次提交改过 → FAIL（append-only 被破坏）', () => {
  const dir = specFixture({ git: true, withDocs: true });
  const p = path.join(dir, 'documents', 'parliament-records', '2026-09-awakening-review', 'round1-summary.md');
  fs.appendFileSync(p, '\n补一句\n');
  spawnSync('git', ['add', '-A'], { cwd: dir });
  spawnSync('git', ['commit', '-qm', '2'], { cwd: dir });
  const r = inFixture(dir, () => LINT.check_15_1());
  assert.strictEqual(r.state, 'FAIL');
  assert.match(r.detail, /append-only/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('第十五条：不是在 git 里 → UNDECIDED，不是 PASS（核不了 ≠ 通过）', () => {
  const dir = specFixture({ git: false, withDocs: true });
  const r = inFixture(dir, () => LINT.check_15_1());
  assert.strictEqual(r.state, 'UNDECIDED');
  assert.ok(r.fix, 'UNDECIDED 必须说明怎么才能核');
  fs.rmSync(dir, { recursive: true, force: true });
});
