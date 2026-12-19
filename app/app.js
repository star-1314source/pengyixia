/* 碰一下 · 念头池 —— 零依赖前端
 * 物理层：Canvas 2D 圆形粒子，慢速漂移、弹性碰撞（每帧本地计算）
 * 语义层：碰撞后进入串行慢速队列，一次只看一对（/api/judge，演示模式下本地判断）
 * 合并留桥 / 父母 / 时间戳；炸开 = 拆链回收；溶掉 = 真的不要了（可撤回）
 */

const STORAGE_KEY = 'pengyixia.v1';
const TAU = Math.PI * 2;
const $ = (s, el = document) => el.querySelector(s);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const short = (s, n) => { const t = strip(s); return t.length > n ? t.slice(0, n) + '…' : t; };
const wrapCoord = (v, len) => { if (!Number.isFinite(v)) return Math.random() * len; const m = v % len; return m < 0 ? m + len : m; };
function wrappedDelta(ax, ay, bx, by) {
  let dx = bx - ax, dy = by - ay;
  if (dx > W / 2) dx -= W; else if (dx < -W / 2) dx += W;
  if (dy > H / 2) dy -= H; else if (dy < -H / 2) dy += H;
  return { dx, dy };
}
// 环形边界上的连线内分点：从 a 出发、按权重 t 沿最短位移走到 b，再折回世界坐标
function wrappedMid(ax, ay, bx, by, t = 0.5) {
  const d = wrappedDelta(ax, ay, bx, by);
  return { x: wrapCoord(ax + d.dx * t, W), y: wrapCoord(ay + d.dy * t, H) };
}
// 需要补画的整数圈平移（粒子或光圈跨过边界时，在对侧画出它的副本）
function wrapOffsetsFor(x, y, reach) {
  const xs = [0], ys = [0];
  if (x < reach) xs.push(W); else if (x > W - reach) xs.push(-W);
  if (y < reach) ys.push(H); else if (y > H - reach) ys.push(-H);
  const out = [];
  for (const ox of xs) for (const oy of ys) out.push([ox, oy]);
  return out;
}
const FONT_STACK = '"Noto Sans SC","PingFang SC","Microsoft YaHei","Segoe UI",system-ui,sans-serif';

const css = getComputedStyle(document.documentElement);
const C = {
  ink: css.getPropertyValue('--ink').trim() || '#f3ede1',
  ink2: css.getPropertyValue('--ink-2').trim() || '#b9af9e',
  muted: css.getPropertyValue('--muted').trim() || '#908675',
  accent: css.getPropertyValue('--accent').trim() || '#ff6246',
  accentInk: css.getPropertyValue('--accent-ink').trim() || '#ff9b83',
  ideaFill: css.getPropertyValue('--idea-fill').trim() || '#101010',
  ideaLine: css.getPropertyValue('--idea-line').trim() || 'rgba(243,237,225,.42)',
  fragFill: css.getPropertyValue('--frag-fill').trim() || 'rgba(255,255,255,.05)',
  fragLine: css.getPropertyValue('--frag-line').trim() || 'rgba(185,175,158,.62)',
  mergedFill: css.getPropertyValue('--merged-fill').trim() || '#2a140f',
};

// 五类碎片各自的颜色（与 style.css 的 --cat-* 同源）
const CAT_COLORS = {
  method: css.getPropertyValue('--cat-method').trim() || '#58a77a',
  creative: css.getPropertyValue('--cat-creative').trim() || '#e8b34b',
  guess: css.getPropertyValue('--cat-guess').trim() || '#7f9cf5',
  reason: css.getPropertyValue('--cat-reason').trim() || '#5ec8c0',
  req: css.getPropertyValue('--cat-req').trim() || '#ff6246',
};
const CAT_RGB = {};
for (const k of Object.keys(CAT_COLORS)) {
  const h = CAT_COLORS[k].replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h.padEnd(6, '0').slice(0, 6);
  const n = parseInt(full, 16) || 0;
  CAT_RGB[k] = { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
const catKey = (k) => (FRAG_CATS && FRAG_CATS[k] ? k : 'creative');
const catColor = (k) => CAT_COLORS[catKey(k)];
const catFill = (k) => { const c = CAT_RGB[catKey(k)]; return `rgba(${c.r},${c.g},${c.b},0.12)`; };
const catLine = (k) => { const c = CAT_RGB[catKey(k)]; return `rgba(${c.r},${c.g},${c.b},0.86)`; };

const canvas = $('#pool');
const ctx = canvas.getContext('2d');
const stage = $('#stage');
const detailEl = $('#detail');
const toastEl = $('#toast');
const inputEl = $('#input');
const kindSel = $('#kind-select');
const catSel = $('#cat-select');
const fragTip = $('#frag-tip');
const clarifyEl = $('#clarify');
const statsEl = $('#stats');
const modePill = $('#mode-pill');
const modeText = $('#mode-text');
const pauseBtn = $('#btn-pause');
const hintEl = $('#stage-hint');
const tempCtl = $('#temp-ctl');
const tempRange = $('#temp-range');
const tempVal = $('#temp-val');
const diffCtl = $('#diff-ctl');
const diffRange = $('#diff-range');
const diffVal = $('#diff-val');
const sizeCtl = $('#size-ctl');
const sizeRange = $('#size-range');
const sizeVal = $('#size-val');
const saveFlag = $('#save-flag');
const poolBtn = $('#btn-pools');
const poolDot = $('#pool-dot');
const poolNameEl = $('#pool-name');
const poolsPop = $('#pools-pop');
const stopBtn = $('#btn-stop');
const splitBtn = $('#btn-split');
const splitBackdrop = $('#split-backdrop');
const splitForm = $('#split-form');
const splitClose = $('#split-close');
const splitInput = $('#split-text');
const splitExample = $('#split-example');
const splitSubmit = $('#split-submit');
const splitNote = $('#split-note');
const splitErr = $('#split-err');

let W = 0, H = 0, RSCALE = 1, VSCALE = 1;
let S = { particles: [], pairs: {}, bumps: 0, merges: 0, seq: 1 };
let openId = null;
let paused = false;
let needsDraw = true;
let mode = 'demo';            // 'live' | 'demo'
let fallbackFlag = false;      // live 调用失败后降级到本地判断
let fallbackToasted = false;
let splitBusy = false;         // 拆项目请求进行中
let catManual = false;         // 当前草稿的类别是不是用户手动选的（手动选过就不再被自动改写）
let clarifyPid = null;         // 正在追问的那颗粒子
let clarifyData = null;        // {q, opts, local}
let previewTimer = 0;

const TEMP_DEFAULT = 55;
let temperature = TEMP_DEFAULT;  // 池子温度 0–100：越高速度越大、碰撞越多
const DIFF_DEFAULT = 68;
let joinDifficulty = DIFF_DEFAULT; // 结合难度 0–100：模型给的结合分 ≥ 这个数才合上
const SIZE_DEFAULT = 1;
let sizeScale = SIZE_DEFAULT;      // 整体大小 0.4–2.0：所有粒子等比缩放（手动）
let POOLS = [];                   // 所有池子：{ id, name, color, origin, data: { particles, pairs, bumps, merges, seq } }
let activePoolId = null;          // 当前池子 id
let poolsOpen = false;            // 池子面板是否展开
let stopped = false;              // 「停止」：物理停住 + 在途 / 待判的语义判断全部作废
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
let flashAlpha = 0;            // 闪白强度（0–0.5），逐帧衰减
let hitStopUntil = 0;          // 帧顿截止时间（performance.now）

let queue = [];
let busy = false;
let judging = null;
let lastJudgeDone = 0;
let sessionGen = 0;
const rings = [];

/* ---------------- 基础数据 ---------------- */

function nid() { return 'p' + (S.seq++).toString(36) + Math.random().toString(36).slice(2, 5); }

function firstClause(text, n) {
  const t = strip(text);
  const first = t.split(/[，。；;、：:,！？!?\n]/).map((x) => x.trim()).filter(Boolean)[0] || t;
  return Array.from(first).slice(0, n).join('');
}

function guessKind(text) {
  const s = strip(text);
  if (/^(每次|每当|如果|要是|也许|或许|有点|突然|忽然|为什么|怎么|能不能|是不是|要不要|记得|想到|想起)/.test(s)) return 'fragment';
  if (/[?？…]$/.test(s) && s.length < 32) return 'fragment';
  if (s.length < 14) return 'fragment';
  return 'idea';
}

function guessMaturity(text) {
  const s = strip(text);
  let m = s.length >= 90 ? 4 : s.length >= 50 ? 3 : s.length >= 24 ? 2 : 1;
  if (/[→：:]|比如|因为|所以|步骤|先.+再/.test(s) && m < 4) m += 1;
  return clamp(m, 1, 4);
}

/* ---------------- 碎片：类别与标准写法 ---------------- */

const FRAG_CATS = {
  method: {
    name: '实现方法', hint: '怎么做：具体的做法、机制或步骤',
    tpl: '用 [什么办法]，把 [什么] 做成 [什么]',
    eg: '把每道错题按遗忘曲线排进复习队列，每次只推一道给你',
    steps: ['写清具体怎么做（办法 / 机制 / 步骤）', '写清它作用在哪一步', '补一句：为什么它比现在这样好'],
  },
  creative: {
    name: '创意', hint: '想做的新东西、新玩法、新方向',
    tpl: '想做一个 [什么样的东西]，让人可以 [做到什么]',
    eg: '一个把念头丢进去、就会自己碰撞的小池子',
    steps: ['写清想做的那个东西', '写清它给人带来的新体验', '补一句：它和现在的东西差在哪'],
  },
  guess: {
    name: '猜想', hint: '一个还没验证的猜测',
    tpl: '要是 [条件成立]，会不会就能 [结果]',
    eg: '要是每次学完都先合上书讲一遍，也许就真记住了',
    steps: ['写清猜的前提', '写清猜的结果', '补一句：怎么验证它对不对'],
  },
  reason: {
    name: '想到这个的原因', hint: '为什么冒出这个念头：看到的现象，或被什么卡住',
    tpl: '因为 [看到什么 / 卡在哪一步]，所以想到它',
    eg: '每次复习都从头翻讲义，却不知道自己哪里不会，所以才想「讲回去」',
    steps: ['写清导火索：看到了什么现象，或卡在哪一步', '写清它让你在意什么', '补一句：为什么偏偏是现在想到'],
  },
  req: {
    name: '要求', hint: '一条必须 / 不能 / 至少的硬规矩',
    tpl: '做 [某件事] 时，必须 / 不能 / 至少 [一条硬规矩]',
    eg: '做复习工具时绝不能直接给答案，只能追问',
    steps: ['写清针对哪件事', '写清那条硬规矩（必须 / 不能 / 至少）', '补一句：破了它会怎样'],
  },
};
const CAT_KEYS = ['method', 'creative', 'guess', 'reason', 'req'];
const catName = (k) => (FRAG_CATS[k] || FRAG_CATS.creative).name;
// 旧版六类（观察/卡点/要是/约束/直觉/半句）→ 五类，读旧存档时自动改归
const OLD_CAT_MAP = { observe: 'reason', block: 'reason', whatif: 'guess', bound: 'req', like: 'creative', offhand: 'creative' };
function normCat(cat, text) {
  const raw = String(cat || '').trim();
  const k = FRAG_CATS[raw] ? raw : OLD_CAT_MAP[raw];
  if (k) return k;
  return text != null ? guessFragCat(text) : 'creative';
}

function guessFragCat(text) {
  const s = strip(text);
  if (/必须|不能|不要|只能|一定|至少|最多|绝不|底线|约束|原则|非得|得先|就该|应该|要求|禁止|严禁/.test(s)) return 'req';
  if (/要是|如果|假如|万一|也许|或许|说不定|会不会|是不是就能|能不能|猜想|可能|估计/.test(s)) return 'guess';
  if (/办法|方法|步骤|流程|机制|实现|做法|用[^，。；]{0,10}(来|去|把)|先[^，。；]{0,12}再|通过|借助|按[^，。；]{0,8}(排|分|记|走|推|放)|算法|策略/.test(s)) return 'method';
  if (/每次|每当|总是|都会|发现|注意|看到|现象|规律|通常|因为|所以|之所以|源于|想到|卡在|卡住|堵|纠结|难在|却|但是|可惜|问题|不知道|不会|没法|拖延|麻烦/.test(s)) return 'reason';
  return 'creative';
}

/* ---------------- 温度 / 尺寸 / 速度 ---------------- */

function baseForKind(kind) {
  if (kind === 'fragment') return 37 * VSCALE;
  if (kind === 'merged') return 23.5 * VSCALE;
  return 29 * VSCALE;
}

// 温度 0–100 → 速度倍率 0.12× ~ 4.52×（55° 约 2.5×）
function tempMult() {
  return 0.12 + clamp(temperature, 0, 100) / 100 * 4.4;
}

// 整体大小滑块：所有粒子等比放大 / 缩小（0.4×–2×）
function sizeMult() {
  return clamp(Number(sizeScale) || 1, 0.4, 2);
}

// 完善程度档位：没有上限，最低 1 档
function normMaturity(v, fallback = 1) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n >= 1 ? n : fallback;
}

// 想法越多，粒子整体等比缩小（面积开方衰减），自然撞得更少
function densityScale() {
  return clamp(Math.sqrt(10 / Math.max(10, S.particles.length)), 0.65, 1);
}

// 完善程度没有上限：越完整越大、越容易被撞上（再乘整体大小滑块与数量密度系数）
function radiusOf(p) {
  const m = Math.max(1, Number(p.maturity) || 1);
  let base;
  if (p.kind === 'fragment') base = 14 + m * 4;
  else if (p.kind === 'merged') base = 18 + m * 5.2;
  else base = 14 + m * 5;
  return base * RSCALE * densityScale() * sizeMult();
}

function setDrift(p, angle) {
  const a = angle ?? Math.random() * TAU;
  p.baseV = p.baseV || baseForKind(p.kind);
  const v = p.baseV * tempMult();
  p.vx = Math.cos(a) * v;
  p.vy = Math.sin(a) * v;
}

function kick(p, angle, speed) {
  p.vx = Math.cos(angle) * speed;
  p.vy = Math.sin(angle) * speed;
}

function createParticle({ kind, text, title, maturity, x, y, silent, cat }) {
  const t = strip(text);
  let k = kind;
  if (!k) k = guessKind(t);
  const p = {
    id: nid(), kind: k,
    title: strip(title || '') || (k === 'fragment' ? Array.from(t).slice(0, 2).join('') : firstClause(t, 10)) || '未命名',
    text: t,
    maturity: normMaturity(maturity, k === 'fragment' ? 1 : guessMaturity(t)),
    x: x ?? 0, y: y ?? 0, vx: 0, vy: 0,
    baseV: baseForKind(k), bornAt: Date.now(),
  };
  if (k === 'fragment') p.cat = (cat && FRAG_CATS[cat]) ? cat : guessFragCat(t);
  setDrift(p);
  if (!silent) p.popAt = performance.now();
  return p;
}

function fragTitleOf(text) {
  return Array.from(strip(text)).slice(0, 2).join('') || '未命名';
}

// 自动分类改判 / 追问后的补全：把已经入池的一颗粒子换成另一类，可以顺带换一种写法
function retypeParticle(p, kind, cat, newText) {
  if (!p || p.kind === 'merged') return false;
  const k = kind === 'idea' ? 'idea' : 'fragment';
  const oldText = p.text || '';
  const t = strip(newText || '');
  const textChanged = !!t && t !== oldText;
  if (textChanged) p.text = t;
  const c = k === 'fragment' ? (FRAG_CATS[cat] ? cat : guessFragCat(p.text)) : undefined;
  const kindChanged = p.kind !== k;
  const catChanged = k === 'fragment' && p.cat !== c;
  if (!kindChanged && !catChanged && !textChanged) return false;
  if (textChanged || kindChanged) {
    p.title = k === 'fragment' ? fragTitleOf(p.text) : (firstClause(p.text, 10) || '未命名');
  }
  if (kindChanged) {
    p.kind = k;
    p.maturity = k === 'fragment' ? 1 : guessMaturity(p.text);
    p.baseV = baseForKind(k);
    const sp = Math.hypot(p.vx, p.vy) || 1;
    const nv = p.baseV * tempMult();
    p.vx = p.vx / sp * nv;
    p.vy = p.vy / sp * nv;
  }
  if (k === 'fragment') p.cat = c;
  else delete p.cat;
  p.popAt = performance.now();
  saveDebounced();
  renderStats();
  if (openId === p.id) renderDetail();
  needsDraw = true;
  return true;
}

function describe(p) {
  if (p.kind === 'merged') {
    const ps = (p.parents || []).map((q) => `「${q.title}」`).join(' 和 ');
    return `「${p.title}」（由 ${ps} 合上：${p.bridge || ''}）`;
  }
  if (p.kind === 'fragment') return `「${p.title}」（碎片·${catName(p.cat)}）：${p.text}`;
  return `「${p.title}」：${p.text}`;
}

function particleById(id) { return S.particles.find((p) => p.id === id) || null; }

/* ---------------- 存档 ---------------- */

function serializeP(p) {
  const o = {
    id: p.id, kind: p.kind, title: p.title, text: p.text || '', maturity: p.maturity,
    x: +Number(p.x).toFixed(1), y: +Number(p.y).toFixed(1),
    vx: +Number(p.vx || 0).toFixed(1), vy: +Number(p.vy || 0).toFixed(1),
    baseV: p.baseV ? +Number(p.baseV).toFixed(1) : 0, bornAt: p.bornAt || Date.now(),
  };
  if (p.kind === 'merged') { o.relation = p.relation || ''; o.bridge = p.bridge || ''; o.parents = p.parents || []; }
  if (p.kind === 'fragment') o.cat = p.cat || 'creative';
  return o;
}

function normalizeLoaded(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = ['fragment', 'idea', 'merged'].includes(raw.kind) ? raw.kind : 'idea';
  const text = strip(raw.text || '');
  const title = strip(raw.title || '') || (kind === 'merged' ? '合上的想法' : kind === 'fragment' ? Array.from(text).slice(0, 2).join('') : firstClause(text, 10)) || '未命名';
  const p = {
    id: typeof raw.id === 'string' && raw.id ? raw.id : nid(),
    kind, title, text: kind === 'merged' ? '' : text,
    maturity: normMaturity(raw.maturity, 1),
    x: Number(raw.x) || 0, y: Number(raw.y) || 0,
    vx: Number(raw.vx) || 0, vy: Number(raw.vy) || 0,
    baseV: Number(raw.baseV) || 0,
    bornAt: Number(raw.bornAt) || Date.now(),
  };
  if (kind === 'merged') {
    p.relation = strip(raw.relation || '');
    p.bridge = strip(raw.bridge || '');
    p.parents = Array.isArray(raw.parents) ? JSON.parse(JSON.stringify(raw.parents)) : [];
  }
  if (kind === 'fragment') p.cat = normCat(raw.cat, text);
  return p;
}

let saveTimer = null;
// 自动保存的状态小字：保存中… / 已保存 HH:MM / 保存失败
function setSaveFlag(state) {
  if (!saveFlag) return;
  if (state === 'saving') {
    saveFlag.textContent = '保存中…';
    saveFlag.className = 'save-flag saving';
    return;
  }
  if (state === 'err') {
    saveFlag.textContent = '保存失败';
    saveFlag.className = 'save-flag err';
    saveFlag.title = '浏览器本地存储写不进去（空间满了或开了无痕模式），这次改动可能没存上';
    return;
  }
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const hm = `${p2(d.getHours())}:${p2(d.getMinutes())}`;
  saveFlag.textContent = `已保存 ${hm}`;
  saveFlag.className = 'save-flag';
  saveFlag.title = `改动自动存在这台电脑的浏览器里（localStorage）· 最近保存 ${hm}:${p2(d.getSeconds())}`;
}
function serializePool(pool) {
  return {
    id: pool.id, name: pool.name, color: pool.color, origin: pool.origin || null,
    data: {
      seq: pool.data.seq, bumps: pool.data.bumps, merges: pool.data.merges,
      pairs: pool.data.pairs || {}, particles: pool.data.particles.map(serializeP),
    },
  };
}

function saveNow() {
  if (!POOLS.length) return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      version: 2, activePool: activePoolId, pools: POOLS.map(serializePool),
      temp: temperature, diff: joinDifficulty, size: sizeScale,
    }));
    setSaveFlag('saved');
  } catch (e) {
    setSaveFlag('err');
  }
}
function saveDebounced() { clearTimeout(saveTimer); setSaveFlag('saving'); saveTimer = setTimeout(saveNow, 350); }

function fitAll() {
  for (const p of S.particles) {
    p.x = wrapCoord(Number.isFinite(p.x) ? p.x : Math.random() * W, W);
    p.y = wrapCoord(Number.isFinite(p.y) ? p.y : Math.random() * H, H);
    if (!p.baseV) p.baseV = baseForKind(p.kind);
    if (!p.vx && !p.vy) setDrift(p);
  }
}

function makeSeeds() {
  const seeds = [
    { kind: 'idea', title: '讲回去', maturity: 4, fx: .24, fy: .34, text: '讲回去 TalkBack：上课 → 写题 → 讲回去 → 复习，让 AI 逼我把课讲一遍，讲得出才算真懂。' },
    { kind: 'idea', title: '个人导师', maturity: 3, fx: .74, fy: .26, text: 'AI 个人导师四件套：破局法、真实错误模拟器、个人学习路线、隐藏漏洞检测器，带我学一门课。' },
    { kind: 'idea', title: '碰一下', maturity: 3, fx: .52, fy: .68, text: '碰一下：随手丢进来的半句、碎片和点子放进一个池子，让它们慢慢漂、偶然撞上，撞出能用的新方向。' },
    { kind: 'fragment', fx: .12, fy: .76, text: '每次想记点东西，都卡在「这算不算一个点子」' },
    { kind: 'fragment', fx: .88, fy: .64, text: '判词写不出最便宜的一步验证，就该自动降级成先等等' },
    { kind: 'fragment', fx: .36, fy: .12, text: '碰撞要中等距离：太近是重复，太远是胡扯' },
    { kind: 'fragment', fx: .68, fy: .88, text: '碎片、半成品、一句约束都该收进来' },
  ];
  return seeds.map((s) => createParticle({ ...s, x: s.fx * W, y: s.fy * H, silent: true }));
}

function normalizePool(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw.data && typeof raw.data === 'object' ? raw.data : raw;
  const parts = (Array.isArray(d.particles) ? d.particles : []).map(normalizeLoaded).filter(Boolean);
  const o = raw.origin && typeof raw.origin === 'object' && raw.origin.a ? raw.origin : null;
  return makePool({
    id: typeof raw.id === 'string' && raw.id ? raw.id : undefined,
    name: strip(raw.name || '').slice(0, 16) || `池子 ${i + 1}`,
    color: /^#[0-9a-fA-F]{6}$/.test(String(raw.color || '')) ? raw.color : undefined,
    origin: o ? { a: String(o.a), b: String(o.b || ''), aName: strip(o.aName || '').slice(0, 16) || '原池', bName: strip(o.bName || '').slice(0, 16) || '另一个池' } : null,
    particles: parts,
    pairs: d.pairs && typeof d.pairs === 'object' ? d.pairs : {},
    bumps: Number(d.bumps) || 0, merges: Number(d.merges) || 0, seq: Number(d.seq) || 500,
  });
}

function loadState() {
  POOLS = []; activePoolId = null;
  let loaded = false, migrated = false;
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (raw && Number(raw.version) >= 2 && Array.isArray(raw.pools) && raw.pools.length) {
      POOLS = raw.pools.map(normalizePool).filter(Boolean);
      if (POOLS.length) {
        activePoolId = POOLS.some((p) => p.id === raw.activePool) ? raw.activePool : POOLS[0].id;
        loaded = true;
      }
    } else if (raw && Array.isArray(raw.particles) && raw.particles.length) {
      // 旧版单池存档 → 完整迁进「默认池」，类别也顺手改成新的五类
      const parts = raw.particles.map(normalizeLoaded).filter(Boolean);
      if (parts.length) {
        const pool = makePool({
          id: 'main', name: '默认池', color: POOL_COLORS[0], particles: parts,
          pairs: raw.pairs && typeof raw.pairs === 'object' ? raw.pairs : {},
          bumps: Number(raw.bumps) || 0, merges: Number(raw.merges) || 0, seq: Number(raw.seq) || 500,
        });
        POOLS = [pool]; activePoolId = pool.id; loaded = true; migrated = true;
      }
    }
    if (loaded) {
      temperature = clamp(Number.isFinite(Number(raw.temp)) ? Math.round(Number(raw.temp)) : TEMP_DEFAULT, 0, 100);
      joinDifficulty = clamp(Number.isFinite(Number(raw.diff)) ? Math.round(Number(raw.diff)) : DIFF_DEFAULT, 0, 100);
      sizeScale = clamp(Number.isFinite(Number(raw.size)) ? Number(raw.size) : SIZE_DEFAULT, 0.4, 2);
    }
  } catch (e) { /* fall through to a fresh pool */ }
  if (!loaded || !POOLS.length) {
    const pool = makePool({ id: 'main', name: '默认池', color: POOL_COLORS[0], particles: [] });
    POOLS = [pool]; activePoolId = pool.id;
    sizeScale = SIZE_DEFAULT;
  }
  const act = activePool();
  S = act.data;
  // 第一次打开（完全没存档）才放一把种子念头；新建的空池子保持空
  if (!loaded && !S.particles.length && POOLS.length === 1 && act.id === 'main') {
    S.particles = makeSeeds();
  }
  fitAll();
  if (migrated) saveNow(); // 旧单池存档迁移成多池格式后立刻落盘
}

/* ---------------- 池子：多池 / 切换 / 删除 / 混合 / 还原 ---------------- */

const POOL_COLORS = ['#ff6246', '#5ec8c0', '#e8b34b', '#7f9cf5', '#c08bf0', '#58a77a', '#f28ab2', '#d9d2c3'];
const poolById = (id) => POOLS.find((p) => p.id === id) || null;
const activePool = () => poolById(activePoolId) || POOLS[0] || null;
function newPoolId() { return 'pool' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5); }
function nextPoolColor() {
  const used = new Set(POOLS.map((p) => p.color));
  return POOL_COLORS.find((c) => !used.has(c)) || POOL_COLORS[POOLS.length % POOL_COLORS.length];
}
function makePool({ id, name, color, origin, particles, pairs, bumps, merges, seq }) {
  return {
    id: id || newPoolId(), name: name || '新池子', color: color || nextPoolColor(),
    origin: origin || null,
    data: { particles: particles || [], pairs: pairs || {}, bumps: bumps || 0, merges: merges || 0, seq: seq || 500 },
  };
}

// 每个池子有自己的颜色光标：在画布上鼠标就变成一支那个池子颜色的箭头（悬到粒子上变成同色手型）
const cursorCache = new Map();
function poolCursor(color, pointer) {
  const real = /^#[0-9a-fA-F]{6}$/.test(String(color || '')) ? color : '#ff6246';
  const key = real + (pointer ? 'p' : 'n');
  if (cursorCache.has(key)) return cursorCache.get(key);
  const P = pointer
    ? { w: 24, h: 24, hx: 9, hy: 3, d: 'M9 2.5v11.6l3.1-2.9 2.2 5.1 2.7-1.1-2.2-5h4.6z' }
    : { w: 20, h: 20, hx: 2, hy: 2, d: 'M2.5 1.8l13.4 7.8-5.8 1.3 3.2 6.5-2.7 1.2-3.1-6.5-5 3.8z' };
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${P.w}" height="${P.h}" viewBox="0 0 ${P.w} ${P.h}"><path d="${P.d}" fill="${real}" stroke="#000000" stroke-width="1" stroke-linejoin="round"/></svg>`;
  const url = `url("data:image/svg+xml,${encodeURIComponent(svg)}") ${P.hx} ${P.hy}, auto`;
  cursorCache.set(key, url);
  return url;
}

function paintPoolCursor(hover) {
  const pool = activePool();
  canvas.style.cursor = poolCursor(pool ? pool.color : '#ff6246', !!hover);
}

function updatePoolUI() {
  const pool = activePool();
  if (!pool) return;
  if (poolDot) poolDot.style.background = pool.color;
  if (poolNameEl) poolNameEl.textContent = pool.name;
  if (poolBtn) poolBtn.title = `当前池子：「${pool.name}」· 点一下：新建 / 切换 / 删除 / 混合池子（每个池子有自己的颜色光标）`;
  paintPoolCursor(false);
  if (poolsOpen) renderPoolsPanel();
}

function updateStageHint() {
  if (!hintEl) return;
  const pool = activePool();
  if (pool && S.particles.length === 0) {
    hintEl.textContent = `池子「${pool.name}」还是空的 · 在下面丢一句进来，或点左上角「拆一个项目」`;
    hintEl.classList.remove('hide');
  } else {
    hintEl.textContent = '点一下粒子看内容 · 点空白收起 · 越大越完善';
  }
}

// 清空待判队列：排队中的粒子解除 pending（否则以后永远不再参与判断），在途判断靠 sessionGen 作废
function clearJudgeQueue() {
  for (const job of queue) {
    if (job.a) job.a.pending = false;
    if (job.b) job.b.pending = false;
  }
  queue = [];
  judging = null;
  sessionGen += 1;
  updateModePill();
}

function resetActiveView() {
  clearJudgeQueue();
  closeDetail(); closeClarify();
  S = activePool().data;
  fitAll();
  updatePoolUI(); renderStats();
  last = performance.now(); needsDraw = true;
}

function switchPool(id) {
  if (!poolById(id) || id === activePoolId) return false;
  saveNow();
  activePoolId = id;
  resetActiveView();
  return true;
}

function createPool(name) {
  saveNow();
  const nm = strip(name || '').slice(0, 14) || `池子 ${POOLS.length + 1}`;
  const pool = makePool({ name: nm });
  POOLS.push(pool);
  activePoolId = pool.id;
  resetActiveView();
  saveNow();
  toast(`新建了池子「${nm}」· 丢一句进来吧`);
  return pool;
}

function deletePool(id) {
  if (POOLS.length <= 1) { toast('至少留一个池子'); return; }
  const idx = POOLS.findIndex((p) => p.id === id);
  if (idx < 0) return;
  const [gone] = POOLS.splice(idx, 1);
  const n = gone.data.particles.length;
  if (activePoolId === gone.id) {
    activePoolId = POOLS[Math.min(idx, POOLS.length - 1)].id;
    resetActiveView();
  } else if (poolsOpen) {
    renderPoolsPanel();
  }
  saveNow();
  toast(`删掉了池子「${gone.name}」（${n} 个念头）`, {
    label: '撤回',
    fn: () => {
      if (poolById(gone.id)) return;
      POOLS.splice(Math.min(idx, POOLS.length), 0, gone);
      updatePoolUI(); renderStats(); saveNow();
      toast(`「${gone.name}」回来了`);
    },
  });
}

function cloneParticle(p) {
  const q = normalizeLoaded(JSON.parse(JSON.stringify(serializeP(p))));
  if (q) {
    q.x = 24 + Math.random() * Math.max(1, W - 48);
    q.y = 24 + Math.random() * Math.max(1, H - 48);
    q.vx = 0; q.vy = 0; q.baseV = baseForKind(q.kind);
    setDrift(q);
    q.popAt = performance.now();
  }
  return q;
}

// 混合两个池子：两个原池原封不动，另生一个「A × B」合池并切过去；可以还原
function mixPools(aId, bId) {
  const a = poolById(aId), b = poolById(bId);
  if (!a || !b) { toast('先选两个池子'); return; }
  if (a.id === b.id) { toast('要选两个不同的池子来混合'); return; }
  saveNow();
  const parts = [];
  for (const src of [a, b]) for (const p of src.data.particles) {
    const q = cloneParticle(p);
    if (q) parts.push(q);
  }
  const nm = `${short(a.name, 6)} × ${short(b.name, 6)}`.slice(0, 20);
  const pool = makePool({
    name: nm, origin: { a: a.id, b: b.id, aName: a.name, bName: b.name },
    particles: parts, pairs: {}, bumps: a.data.bumps + b.data.bumps, merges: a.data.merges + b.data.merges,
  });
  POOLS.push(pool);
  activePoolId = pool.id;
  resetActiveView();
  saveNow();
  closePoolsPanel();
  toast(`混合好了：「${a.name}」×「${b.name}」· ${parts.length} 个念头（两个原池没动）`, {
    label: '撤回',
    fn: () => { if (poolById(pool.id)) unmixPool(pool.id); },
  });
}

// 还原：撤掉混合池，回到原来的池子（原池一直都在，没被改过）
function unmixPool(id) {
  const pool = poolById(id);
  if (!pool || !pool.origin) return;
  const idx = POOLS.indexOf(pool);
  const wasActive = activePoolId === pool.id;
  POOLS.splice(idx, 1);
  let back = poolById(pool.origin.a);
  if (!POOLS.length) {
    // 原来的池子已经先被删掉了 → 还你一个同名的空池子
    back = makePool({ id: pool.origin.a || undefined, name: pool.origin.aName || '默认池', color: POOL_COLORS[0] });
    POOLS.push(back);
  }
  if (wasActive) {
    activePoolId = back.id;
    resetActiveView();
  } else {
    closeDetail(); closeClarify();
    S = activePool().data;
    updatePoolUI(); renderStats(); needsDraw = true;
  }
  saveNow();
  if (poolsOpen) renderPoolsPanel();
  toast(`已还原到「${back.name}」，混合池「${pool.name}」撤掉了`);
}

function renderPoolsPanel() {
  if (!poolsPop) return;
  const act = activePool();
  const rows = POOLS.map((p) => {
    const n = p.data.particles.length;
    const mix = p.origin ? ` · 混合自「${esc(p.origin.aName)}」×「${esc(p.origin.bName)}」` : '';
    return `<div class="pool-row ${p.id === activePoolId ? 'active' : ''}">
      <i class="pool-dot" style="background:${esc(p.color)}"></i>
      <button type="button" class="pool-pick" data-act="pick" data-id="${esc(p.id)}" title="切到这个池子">
        <b>${esc(p.name)}${p.id === activePoolId ? ' · 当前' : ''}</b><span class="pool-meta">${n} 个念头${mix}</span>
      </button>
      ${p.origin ? `<button type="button" class="pool-act" data-act="unmix" data-id="${esc(p.id)}" title="撤掉这个混合池，回到原来的池子">还原</button>` : ''}
      <button type="button" class="pool-act del" data-act="del" data-id="${esc(p.id)}" title="删除池子" ${POOLS.length <= 1 ? 'disabled' : ''}>×</button>
    </div>`;
  }).join('');
  const optHtml = (sel) => POOLS.map((p) => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(short(p.name, 9))}</option>`).join('');
  const aSel = act ? act.id : (POOLS[0] && POOLS[0].id);
  const other = POOLS.find((p) => p.id !== aSel);
  const bSel = other ? other.id : aSel;
  poolsPop.innerHTML = `
    <div class="pools-head"><b>池子</b><span class="pools-count">${POOLS.length} 个 · 各有自己的颜色光标</span></div>
    <div class="pools-list">${rows}</div>
    <form class="pools-new" id="pools-new-form" autocomplete="off">
      <input id="pool-new-name" maxlength="14" placeholder="新池子的名字（可不填）" aria-label="新池子的名字">
      <button type="submit">新建池子</button>
    </form>
    <div class="pools-mix">
      <div class="pools-sub">混合两个池子：两边原封不动，另生一个合池；不满意点「还原」回到原点</div>
      <div class="pools-mix-row">
        <select id="mix-a" aria-label="混合的第一个池子">${optHtml(aSel)}</select>
        <span>×</span>
        <select id="mix-b" aria-label="混合的第二个池子">${optHtml(bSel)}</select>
        <button type="button" data-act="mix" ${POOLS.length < 2 ? 'disabled' : ''}>混合</button>
      </div>
    </div>`;
}

function openPoolsPanel() {
  if (!poolsPop || !poolBtn) return;
  poolsOpen = true;
  renderPoolsPanel();
  poolsPop.hidden = false;
  poolBtn.setAttribute('aria-expanded', 'true');
  const r = poolBtn.getBoundingClientRect();
  const w = Math.min(340, window.innerWidth - 24);
  poolsPop.style.width = w + 'px';
  poolsPop.style.left = clamp(r.right - w, 12, Math.max(12, window.innerWidth - w - 12)) + 'px';
  poolsPop.style.top = Math.max(8, Math.min(window.innerHeight - 160, r.bottom + 8)) + 'px';
}

function closePoolsPanel() {
  if (!poolsOpen) { if (poolsPop) poolsPop.hidden = true; return; }
  poolsOpen = false;
  if (poolsPop) poolsPop.hidden = true;
  if (poolBtn) poolBtn.setAttribute('aria-expanded', 'false');
}

/* ---------------- 画布尺寸 ---------------- */

function resizeCanvas() {
  const rect = stage.getBoundingClientRect();
  W = Math.max(1, rect.width); H = Math.max(1, rect.height);
  const dpr = clamp(window.devicePixelRatio || 1, 1, 2);
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  RSCALE = clamp(Math.min(W, H) / 760, 0.78, 1);
  VSCALE = clamp(RSCALE, 0.82, 1);
  for (const p of S.particles) {
    p.x = wrapCoord(p.x, W);
    p.y = wrapCoord(p.y, H);
  }
  needsDraw = true;
}

/* ---------------- 物理 ---------------- */

function step(dt) {
  const ps = S.particles;
  const now = performance.now();

  for (const p of ps) {
    p.r = radiusOf(p);
    const sp = Math.hypot(p.vx, p.vy);
    const base = (p.baseV || baseForKind(p.kind)) * tempMult();
    if (sp > 1e-4) {
      const k = sp > base ? 1.3 : 0.4;
      const ns = base + (sp - base) * Math.exp(-k * dt);
      p.vx *= ns / sp; p.vy *= ns / sp;
    } else {
      setDrift(p);
    }
    p.x = wrapCoord(p.x + p.vx * dt, W);
    p.y = wrapCoord(p.y + p.vy * dt, H);
  }

  // 环形边界（左出右进、上出下进）：碰撞按跨边界的最近映像算
  for (let i = 0; i < ps.length; i++) {
    const a = ps[i];
    for (let j = i + 1; j < ps.length; j++) {
      const b = ps[j];
      const delta = wrappedDelta(a.x, a.y, b.x, b.y);
      let dx = delta.dx, dy = delta.dy;
      let d = Math.hypot(dx, dy);
      const minD = a.r + b.r;
      if (d >= minD) continue;
      if (d < 1e-4) { dx = 1; dy = 0; d = 1; }
      const nx = dx / d, ny = dy / d;
      const ma = a.r * a.r, mb = b.r * b.r;
      const invA = 1 / ma, invB = 1 / mb, invSum = invA + invB;

      const overlap = minD - d;
      a.x -= nx * overlap * (invA / invSum); a.y -= ny * overlap * (invA / invSum);
      b.x += nx * overlap * (invB / invSum); b.y += ny * overlap * (invB / invSum);
      a.x = wrapCoord(a.x, W); a.y = wrapCoord(a.y, H);
      b.x = wrapCoord(b.x, W); b.y = wrapCoord(b.y, H);

      const relN = (b.vx - a.vx) * nx + (b.vy - a.vy) * ny;
      if (relN < 0) {
        const e = 0.92;
        const jimp = -(1 + e) * relN / invSum;
        a.vx -= jimp * nx * invA; a.vy -= jimp * ny * invA;
        b.vx += jimp * nx * invB; b.vy += jimp * ny * invB;
        const approach = -relN;
        if (approach >= 2.4) onContact(a, b, approach, now);
      }
    }
  }
}

function pairKey(a, b) { return a.id < b.id ? a.id + '|' + b.id : b.id + '|' + a.id; }

function shockwave(x, y, strength) {
  if (REDUCED) return;
  pushRing(x, y, { r0: 3, r1: 16 + 36 * strength, dur: 380, color: '#ffffff', width: 1.5 + 0.8 * strength, alpha: 0.5 + 0.35 * strength });
  pushRing(x, y, { r0: 2, r1: 8 + 20 * strength, dur: 250, color: C.accent, width: 1.2, alpha: 0.5 });
}

function impactFx(x, y, strength, big) {
  shockwave(x, y, strength);
  if (REDUCED) return;
  const s = clamp(strength, 0.15, 1.4);
  if (big) {
    flashAlpha = Math.max(flashAlpha, 0.46);
    hitStopUntil = Math.max(hitStopUntil, performance.now() + 150);
  } else {
    flashAlpha = Math.max(flashAlpha, 0.09 + 0.2 * Math.min(1.2, s));
    hitStopUntil = Math.max(hitStopUntil, performance.now() + 38 + 66 * Math.min(1, s));
  }
}

function onContact(a, b, approach, now) {
  S.bumps += 1;
  const ma = a.r * a.r, mb = b.r * b.r;
  const mid = wrappedMid(a.x, a.y, b.x, b.y, mb / (ma + mb));
  impactFx(mid.x, mid.y, approach / 24, false);
  renderStats();
  if (queue.length >= 2) return;
  if (a.pending || b.pending) return;
  if (now < (a.coolUntil || 0) || now < (b.coolUntil || 0)) return;
  const key = pairKey(a, b);
  if (pairJudged(key)) return;
  a.pending = true; b.pending = true;
  a.coolUntil = b.coolUntil = now + 6000;
  queue.push({ a, b, key, gen: sessionGen });
  processQueue();
}

/* ---------------- 语义判断（演示 / 真模型） ---------------- */

const STOP_BG = new Set(['一个', '这个', '那个', '可以', '就是', '不是', '什么', '如果', '然后', '因为', '所以', '自己', '我们', '他们', '没有', '已经', '还是', '或者', '一下', '有点', '每次', '时候', '东西', '这样', '那样', '这些', '那些', '比较', '其实', '可能', '应该', '需要', '不要', '不能', '不会', '只是', '但是', '而且', '不过', '的话', '它们', '两边', '一边', '另一边']);

function tokensOf(text) {
  const set = new Set();
  const t = String(text || '').toLowerCase();
  for (const m of t.matchAll(/[\u4e00-\u9fff]+/g)) {
    const w = m[0];
    if (w.length === 1) { set.add(w); continue; }
    for (let i = 0; i < w.length - 1; i++) {
      const bg = w.slice(i, i + 2);
      if (!STOP_BG.has(bg)) set.add(bg);
    }
  }
  for (const m of t.matchAll(/[a-z][a-z0-9-]{1,}/g)) set.add(m[0]);
  return set;
}

function demoJudge(a, b) {
  const ta = tokensOf(describe(a));
  const tb = tokensOf(describe(b));
  const shared = [];
  for (const x of ta) if (tb.has(x)) shared.push(x);
  if (!shared.length) return { link: false, score: 18, relation: '无', bridge: '', label: '' };
  const jac = shared.length / Math.max(1, ta.size + tb.size - shared.length);
  if (jac > 0.55) return { link: false, score: 28, relation: '无', bridge: '', label: '' };
  const rels = ['互补', '同构', '冲突', '替代', '量变'];
  const rel = rels[(shared[0].charCodeAt(0) + shared.length) % rels.length];
  const s = /^[a-z0-9-]+$/.test(shared[0]) ? shared[0].toUpperCase() : shared[0];
  const label = `${a.title.replace(/…$/, '').slice(0, 4)}×${b.title.replace(/…$/, '').slice(0, 4)}`.slice(0, 10);
  const score = Math.round(clamp(58 + shared.length * 4 + (0.55 - jac) * 46, 50, 92));
  return {
    link: true, score, relation: rel,
    bridge: `它们都绕不开「${s}」：一边是「${short(a.title, 10)}」，另一边是「${short(b.title, 10)}」——把这两半并起来，也许能补出一个新的方向。`,
    label,
  };
}

async function judgePair(a, b) {
  if (mode !== 'live') { await sleep(680); return demoJudge(a, b); }
  const resp = await fetch('/api/judge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      a: { kind: a.kind, maturity: a.maturity, desc: describe(a) },
      b: { kind: b.kind, maturity: b.maturity, desc: describe(b) },
    }),
  });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const d = await resp.json();
  if (d.demo) return demoJudge(a, b);
  let link = !!d.link;
  let bridge = link ? String(d.bridge || '') : '';
  if (link && !bridge) link = false;
  const score = clamp(Math.round(Number(d.score) || (link ? 70 : 30)), 0, 100);
  return {
    link, score,
    relation: link ? String(d.relation || '互补') : '无',
    bridge: link ? bridge : '',
    label: link ? String(d.label || '') : '',
  };
}

/* ---------------- 结合难度 ----------------
 * 模型在判断 A × B 时给一个 0–100 的「结合分」（桥有多具体、合上能长出多少），
 * 客户端拿它和「结合难度」这个门槛比：结合分 ≥ 难度才真的合上。
 * 没合上的配对记下时间，90 秒后再撞可以重新判（避免一次错过就永远错过）。
 */
const PAIR_RETRY_MS = 90 * 1000;
function pairJudged(key) {
  const v = S.pairs[key];
  if (v === 1) return true;
  if (v == null || v === 0) return false;              // 0 是旧版「没连上」缓存：视作过期，允许重试
  const at = typeof v === 'object' ? Number(v.at) || 0 : (typeof v === 'number' && v < 0 ? -v : 0);
  return at > 0 && Date.now() - at < PAIR_RETRY_MS;
}

async function processQueue() {
  if (busy || !queue.length) return;
  busy = true;
  try {
    while (queue.length) {
      const job = queue.shift();
      if (job.gen !== sessionGen) continue;
      const gap = mode === 'live' ? 1500 : 800;
      const wait = lastJudgeDone + gap - performance.now();
      if (wait > 0) await sleep(wait);
      if (job.gen !== sessionGen) continue;
      if (!S.particles.includes(job.a) || !S.particles.includes(job.b)) {
        job.a.pending = false; job.b.pending = false;
        continue;
      }
      judging = job; updateModePill(); needsDraw = true;

      let res = null;
      let fellBack = false;
      try {
        res = await judgePair(job.a, job.b);
        if (mode === 'live') fallbackFlag = false;
      } catch (err) {
        fellBack = true; fallbackFlag = true;
        res = demoJudge(job.a, job.b);
      }
      job.a.pending = false; job.b.pending = false;
      if (judging === job) judging = null;
      if (job.gen !== sessionGen) { updateModePill(); continue; }

      // 结合分达到「结合难度」门槛才真的合上
      const pass = !!(res.link && res.score >= joinDifficulty);
      S.pairs[job.key] = pass ? 1 : -Date.now();
      const aliveA = S.particles.includes(job.a);
      const aliveB = S.particles.includes(job.b);
      if (pass && aliveA && aliveB) {
        mergeParticles(job.a, job.b, res);
      } else if (aliveA && aliveB) {
        const ra = radiusOf(job.a), rb = radiusOf(job.b);
        const mid = wrappedMid(job.a.x, job.a.y, job.b.x, job.b.y, (rb * rb) / (ra * ra + rb * rb));
        pushRing(mid.x, mid.y, { r0: 6, r1: 30, dur: 520, color: C.muted, width: 1.2, alpha: 0.45 });
      }
      lastJudgeDone = performance.now();
      if (fellBack && !fallbackToasted) { fallbackToasted = true; toast('模型没应，这次先用本地判断'); }
      saveDebounced();
      renderStats();
      updateModePill();
      if (openId) renderDetail();
      needsDraw = true;
    }
  } finally {
    busy = false;
    if (queue.length) setTimeout(processQueue, 60);
  }
}

/* ---------------- 合并 / 炸开 / 溶掉 ---------------- */

function snapOf(p) {
  const o = { kind: p.kind, title: p.title, text: p.text || '', maturity: p.maturity };
  if (p.kind === 'fragment') o.cat = p.cat || guessFragCat(p.text);
  if (p.kind === 'merged') { o.relation = p.relation || ''; o.bridge = p.bridge || ''; o.parents = p.parents || []; }
  return JSON.parse(JSON.stringify(o));
}

function revive(snap, x, y) {
  const p = normalizeLoaded({ ...snap, id: nid(), x, y, vx: 0, vy: 0, bornAt: Date.now() });
  p.baseV = baseForKind(p.kind);
  p.popAt = performance.now();
  return p;
}

function mergeParticles(a, b, res) {
  if (S.particles.indexOf(a) < 0 || S.particles.indexOf(b) < 0) return;
  a.r = radiusOf(a); b.r = radiusOf(b);
  const ma = a.r * a.r, mb = b.r * b.r;
  // 跨边界相撞时，合上的位置取环形连线上的质量重心（不是屏幕正中的平均）
  const mid = wrappedMid(a.x, a.y, b.x, b.y, mb / (ma + mb));
  const mx = mid.x, my = mid.y;
  const maturity = Math.max(1, normMaturity(Math.max(Number(a.maturity) || 1, Number(b.maturity) || 1) + 1, 1));
  const label = strip(res.label || '').slice(0, 10);
  const fallback = `${a.title.replace(/…$/, '').slice(0, 3)}×${b.title.replace(/…$/, '').slice(0, 3)}`.slice(0, 10);
  const pvx = a.vx * ma + b.vx * mb, pvy = a.vy * ma + b.vy * mb;
  const ang = Math.hypot(pvx, pvy) > 0.01 ? Math.atan2(pvy, pvx) : Math.random() * TAU;
  const merged = {
    id: nid(), kind: 'merged', title: label || fallback, text: '', maturity,
    relation: res.relation || '', bridge: res.bridge || '',
    parents: [snapOf(a), snapOf(b)],
    x: mx, y: my, vx: 0, vy: 0, baseV: baseForKind('merged'),
    bornAt: Date.now(), popAt: performance.now(),
  };
  merged.vx = Math.cos(ang) * merged.baseV;
  merged.vy = Math.sin(ang) * merged.baseV;
  S.particles = S.particles.filter((p) => p !== a && p !== b);
  S.particles.push(merged);
  if (clarifyPid === a.id || clarifyPid === b.id) closeClarify();
  const r = radiusOf(merged);

  S.merges += 1;
  impactFx(mx, my, 1.3, true);
  pushRing(mx, my, { r0: Math.min(r, 30), r1: r + 46, dur: 620, color: C.accent, width: 1.6, alpha: 0.55 });
  toast(`合上了：「${short(a.title, 8)}」× 「${short(b.title, 8)}」`);
  if (openId === a.id || openId === b.id) openDetail(merged.id);
  applyDensityChange(); renderStats(); needsDraw = true;
}

function splitText(text) {
  const raw = strip(text);
  if (!raw) return ['（空）'];
  const parts = raw.split(/[，。；;、！？!?,.：:\n]+/).map((s) => s.trim()).filter(Boolean);
  const merged = [];
  for (const piece of parts) {
    if (merged.length && piece.length < 5) merged[merged.length - 1] += '，' + piece;
    else merged.push(piece);
  }
  if (merged.length <= 1) {
    const s = merged[0] || raw;
    if (Array.from(s).length > 10) {
      const arr = Array.from(s);
      const mid = Math.ceil(arr.length / 2);
      return [arr.slice(0, mid).join('').trim(), arr.slice(mid).join('').trim()].filter(Boolean);
    }
    return [s];
  }
  let out = merged.slice(0, 4);
  if (merged.length > 4) out[3] = merged.slice(3).join('，');
  return out.map((s) => s.slice(0, 120)).filter(Boolean);
}

function explodeParticle(p) {
  const idx = S.particles.indexOf(p);
  if (idx < 0) return;
  S.particles.splice(idx, 1);
  if (clarifyPid === p.id) closeClarify();
  const baseAng = Math.random() * TAU;
  const pr = p.r || radiusOf(p);
  pushRing(p.x, p.y, { r0: Math.max(6, pr * 0.6), r1: pr + 74, dur: 620, color: C.accent, width: 1.7, alpha: 0.6 });
  pushRing(p.x, p.y, { r0: 2, r1: pr + 34, dur: 460, color: C.accent, width: 1, alpha: 0.35 });
  const pieces = [];
  if (p.kind === 'merged' && Array.isArray(p.parents) && p.parents.length) {
    p.parents.forEach((par, k) => {
      const ang = baseAng + (k / p.parents.length) * TAU;
      const q = revive(par, p.x, p.y);
      const rr = radiusOf(q);
      q.x = wrapCoord(p.x + Math.cos(ang) * (rr + 4), W);
      q.y = wrapCoord(p.y + Math.sin(ang) * (rr + 4), H);
      kick(q, ang, (78 + Math.random() * 36) * tempMult());
      pieces.push(q);
    });
    toast(`炸开了「${short(p.title, 8)}」· ${pieces.length} 半弹回池子`);
  } else {
    const parts = splitText(p.text || p.title);
    parts.forEach((piece, k) => {
      const ang = baseAng + (k / parts.length) * TAU + (Math.random() - 0.5) * 0.5;
      const q = createParticle({ kind: 'fragment', text: piece, x: p.x, y: p.y, silent: true });
      const rr = radiusOf(q);
      q.x = wrapCoord(p.x + Math.cos(ang) * (rr + 3 + k * 2), W);
      q.y = wrapCoord(p.y + Math.sin(ang) * (rr + 3 + k * 2), H);
      kick(q, ang, (66 + Math.random() * 44) * tempMult());
      pieces.push(q);
    });
    toast(`炸开了「${short(p.title, 8)}」· ${pieces.length} 块碎片弹出去`);
  }
  S.particles.push(...pieces);
  closeDetail(); applyDensityChange(); renderStats(); needsDraw = true;
}

function dissolveParticle(p) {
  const idx = S.particles.indexOf(p);
  if (idx < 0) return;
  const snap = serializeP(p);
  S.particles.splice(idx, 1);
  if (clarifyPid === p.id) closeClarify();
  pushRing(p.x, p.y, { r0: 6, r1: (p.r || radiusOf(p)) + 22, dur: 480, color: C.muted, width: 1.2, alpha: 0.38 });
  closeDetail(); applyDensityChange(); renderStats(); needsDraw = true;
  showToast(`溶掉了「${short(p.title, 10)}」`, {
    label: '撤回',
    fn: () => {
      if (S.particles.some((q) => q.id === p.id)) return;
      const back = normalizeLoaded(snap);
      if (!back) return;
      back.baseV = baseForKind(back.kind);
      back.vx = 0; back.vy = 0; setDrift(back);
      back.popAt = performance.now();
      S.particles.push(back);
      applyDensityChange(); renderStats(); needsDraw = true;
      toast('放回池子了');
    },
  });
}

function adjustMaturity(p, d) {
  if (p.kind === 'merged') return;
  p.maturity = Math.max(1, normMaturity((Number(p.maturity) || 1) + d, 1));
  p.x = wrapCoord(p.x, W);
  p.y = wrapCoord(p.y, H);
  p.popAt = performance.now();
  saveDebounced(); renderStats(); renderDetail(); needsDraw = true;
}

/* ---------------- 界面 ---------------- */

function updateTempUI() {
  const t = Math.round(clamp(temperature, 0, 100));
  tempRange.value = String(t);
  tempVal.textContent = `${t}°`;
  tempCtl.classList.toggle('hot', t >= 70);
  tempCtl.title = `温度 ${t}°：粒子速度 ×${tempMult().toFixed(1)}。越高漂得越快、撞得越多；卡顿就调小一点`;
}

function setTemperature(v) {
  const next = clamp(Math.round(Number(v) || 0), 0, 100);
  const nextMult = 0.12 + next / 100 * 4.4;
  const ratio = nextMult / tempMult();
  temperature = next;
  // 拖滑块时让现有速度立刻按比例跟上（之后照常衰减回新的基准速度）
  for (const p of S.particles) {
    if (Math.hypot(p.vx, p.vy) > 0.01) { p.vx *= ratio; p.vy *= ratio; }
  }
  updateTempUI();
  saveDebounced();
  needsDraw = true;
}

function diffWord(d) {
  return d <= 25 ? '很松' : d <= 45 ? '偏松' : d <= 65 ? '适中' : d <= 80 ? '偏严' : '很严';
}

function updateDiffUI() {
  const d = Math.round(clamp(joinDifficulty, 0, 100));
  diffRange.value = String(d);
  diffVal.textContent = `${d}`;
  diffCtl.title = `结合难度 ${d}（${diffWord(d)}）：两颗粒子撞上后，模型给一个 0–100 的结合分，达到 ${d} 才合上。越低越容易合上，越高越挑剔`;
}

function setDifficulty(v) {
  joinDifficulty = clamp(Math.round(Number(v) || 0), 0, 100);
  updateDiffUI();
  saveDebounced();
}

function updateSizeUI() {
  const pct = Math.round(sizeMult() * 100);
  sizeRange.value = String(pct);
  sizeVal.textContent = `${pct}%`;
  sizeCtl.title = `整体大小 ${pct}%：所有粒子等比放大或缩小。越大越容易相撞、链接产生越快；想法变多时还会自动等比缩小一点`;
}

function setSizeScale(v) {
  sizeScale = clamp((Number(v) || 100) / 100, 0.4, 2);
  updateSizeUI();
  applyDensityChange();
}

function applyDensityChange() {
  for (const p of S.particles) {
    p.x = wrapCoord(p.x, W);
    p.y = wrapCoord(p.y, H);
  }
  saveDebounced();
  needsDraw = true;
}

function autoKindOf(s) {
  return kindSel.value === 'auto' ? guessKind(s) : kindSel.value;
}

// 输入时的即时预分类（本地关键词，零延迟）：类别下拉直接跟着跳到预测的那一类，上方给出这一类该怎么写
function previewInput() {
  const s = strip(inputEl.value);
  if (!s) {
    if (!catManual) catSel.value = 'auto';
    if (kindSel.value === 'fragment') {
      fragTip.textContent = '碎片会自动分成 实现方法 / 创意 / 猜想 / 想到这个的原因 / 要求 五类；边打边认，入池后模型还会再看一眼，太模糊会问你一句。';
      fragTip.hidden = false;
    } else {
      fragTip.hidden = true;
      fragTip.innerHTML = '';
    }
    return;
  }
  const kind = autoKindOf(s);
  if (kind === 'fragment') {
    const g = catManual && FRAG_CATS[catSel.value] ? catSel.value : guessFragCat(s);
    if (!catManual) catSel.value = g;
    const c = FRAG_CATS[g] || FRAG_CATS.creative;
    const col = catColor(g);
    fragTip.innerHTML = `${catManual ? '你选了' : '自动归到'} · <i class="ft-dot" style="background:${col}"></i><b class="ft-tag" style="color:${col}">${esc(c.name)}</b>（${esc(c.hint)}）· 标准写法：<span>「${esc(c.tpl)}」</span>`;
    fragTip.hidden = false;
  } else {
    if (!catManual) catSel.value = 'auto';
    fragTip.innerHTML = `自动认出 · <b class="ft-tag">点子</b>（起步约 ${guessMaturity(s)} 档，越合越完善）· 写成一句能单独成立的话，就不用挑类别`;
    fragTip.hidden = false;
  }
}

function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(previewInput, 120);
}

/* ---------------- 入池后：模型自动分类 + 表意不清时追问 ---------------- */

const LOCAL_CLARIFY_OPTS = CAT_KEYS.map((k) => ({ label: FRAG_CATS[k].name, hint: FRAG_CATS[k].hint, text: '', cat: k }));

function isVagueLocally(s) {
  const len = Array.from(strip(s)).length;
  if (len <= 6) return true;
  return guessFragCat(s) === 'creative' && len < 12;
}

function localClarifyFor(s) {
  return { q: `「${short(s, 12)}」想说的是哪一种？`, opts: LOCAL_CLARIFY_OPTS, local: true };
}

function closeClarify() {
  clarifyPid = null;
  clarifyData = null;
  clarifyEl.hidden = true;
  clarifyEl.innerHTML = '';
}

function openClarify(p, data) {
  if (!p || !data || !data.opts || !data.opts.length) return;
  clarifyPid = p.id;
  clarifyData = data;
  renderClarify();
}

function renderClarify() {
  const p = particleById(clarifyPid);
  if (!p || !clarifyData) { closeClarify(); return; }
  const d = clarifyData;
  const curCat = p.kind === 'fragment' ? p.cat : '';
  const optsHtml = d.opts.map((o, i) => {
    const on = d.local && o.cat && o.cat === curCat;
    const catAttr = d.local && o.cat ? ` data-cat="${o.cat}"` : '';
    return `<button type="button" class="clarify-opt ${on ? 'on' : ''}" data-opt="${i}"${catAttr} title="${esc(o.text || o.hint || '')}">${esc(o.label)}</button>`;
  }).join('');
  const kicker = d.local
    ? `再确认一下 ·「${esc(short(p.text, 12))}」`
    : '模型觉得有点模糊 · 勾一下你想说的意思';
  clarifyEl.innerHTML = `
    <div class="clarify-top">
      <span class="clarify-kicker">${kicker}</span>
      <button type="button" class="clarify-skip" data-act="skip">就这样入池</button>
    </div>
    <div class="clarify-q">${esc(d.q)}</div>
    <div class="clarify-opts">${optsHtml}</div>`;
  clarifyEl.hidden = false;
}

function pickClarify(i) {
  const p = particleById(clarifyPid);
  const d = clarifyData;
  if (!p || !d) { closeClarify(); return; }
  const o = d.opts[i];
  if (!o) return;
  if (d.local) {
    retypeParticle(p, 'fragment', o.cat);
    closeClarify();
    toast(`已归到 · ${catName(p.cat)}「${short(p.text, 10)}」`);
    return;
  }
  const kind = o.cat === 'idea' ? 'idea' : 'fragment';
  retypeParticle(p, kind, o.cat && FRAG_CATS[o.cat] ? o.cat : (p.cat || guessFragCat(o.text || p.text)), o.text || '');
  closeClarify();
  const tag = p.kind === 'idea' ? '点子' : `碎片·${catName(p.cat)}`;
  toast(`明白了 · 归到 ${tag}「${short(p.text, 12)}」`);
}

// 入池之后请模型再看一眼：改判类别，或者觉得表意不清就出选择题问用户
async function autoClassify(p, manualKind, manualCat) {
  if (!p || p.kind === 'merged') return;
  if (mode !== 'live') {
    if (!manualCat && p.kind === 'fragment' && isVagueLocally(p.text)) openClarify(p, localClarifyFor(p.text));
    return;
  }
  const gen = sessionGen;
  const kindAt = p.kind, catAt = p.cat, textAt = p.text;
  let d = null;
  try {
    const resp = await fetch('/api/classify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: textAt }),
    });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    d = await resp.json();
    if (!d || d.demo || !d.kind) throw new Error('demo');
  } catch (err) {
    // 模型没应：短而含糊的碎片退回本地追问，让用户自己点一个类别
    if (gen === sessionGen && S.particles.includes(p) && p.text === textAt && p.kind === kindAt
      && !manualCat && p.kind === 'fragment' && isVagueLocally(p.text)) {
      openClarify(p, localClarifyFor(p.text));
    }
    return;
  }
  if (gen !== sessionGen || !S.particles.includes(p) || p.text !== textAt) return;
  // 等待期间用户在详情里手动换过类别，或者本来就手动选了 → 尊重用户，不再改判
  if (manualCat || p.kind !== kindAt || (p.kind === 'fragment' && p.cat !== catAt)) return;

  const newKind = d.kind === 'idea' ? 'idea' : 'fragment';
  const newCat = FRAG_CATS[d.cat] ? d.cat : 'creative';
  const changed = !manualKind && (newKind !== p.kind || (newKind === 'fragment' && newCat !== p.cat));
  if (changed) {
    const oldTag = p.kind === 'idea' ? '点子' : `碎片·${catName(p.cat)}`;
    retypeParticle(p, newKind, newCat);
    const newTag = p.kind === 'idea' ? '点子' : `碎片·${catName(p.cat)}`;
    toast(`模型再看一眼：「${short(textAt, 10)}」归到 ${newTag}（原判 ${oldTag}）`);
  }
  if (d.clear === false && Array.isArray(d.questions) && d.questions.length && d.questions[0].opts && d.questions[0].opts.length >= 2) {
    const q = d.questions[0];
    if (!clarifyPid || !particleById(clarifyPid)) openClarify(p, { q: q.q, opts: q.opts, local: false });
  }
}

function renderStats() {
  const ideas = S.particles.filter((p) => p.kind === 'idea').length;
  const frags = S.particles.filter((p) => p.kind === 'fragment').length;
  statsEl.innerHTML = `<b>${ideas}</b> 点子<span class="sep">·</span><b>${frags}</b> 碎片<span class="sep">·</span>撞上 <b>${S.bumps}</b><span class="sep">·</span>合上 <b>${S.merges}</b>`;
  updateStageHint();
}

function updateModePill() {
  modePill.classList.toggle('busy', !!judging);
  modePill.classList.toggle('demo', mode !== 'live' || fallbackFlag);
  let text;
  if (judging) {
    text = `慢速判断中 · ${short(judging.a.title, 4)} × ${short(judging.b.title, 4)}`;
  } else if (mode === 'live' && !fallbackFlag) {
    text = '模型在线 · 一次只看一对';
  } else if (fallbackFlag) {
    text = '本地判断（模型没应）';
  } else {
    text = '演示模式 · 本地判断';
  }
  modeText.textContent = text;
  modePill.title = text + '（粒子慢慢漂，语义判断在后台排队）';
}

let toastTimer = null;
function toast(text, opts = {}) {
  clearTimeout(toastTimer);
  toastEl.innerHTML = esc(text) + (opts.label ? ` <button type="button" class="toast-act">${esc(opts.label)}</button>` : '');
  if (opts.label && opts.fn) {
    const btn = toastEl.querySelector('.toast-act');
    if (btn) btn.addEventListener('click', () => {
      toastEl.classList.remove('show');
      clearTimeout(toastTimer);
      opts.fn();
    }, { once: true });
  }
  // 底部输入区变高（追问卡片弹出）时，提示条跟着往上让一让，不压住选项
  positionToast();
  toastEl.classList.add('show');
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), opts.label ? 6500 : 3200);
}
const showToast = toast;

function positionToast() {
  const wrapEl = $('.composer-wrap');
  if (wrapEl) toastEl.style.bottom = (wrapEl.offsetHeight + 14) + 'px';
}

function fmtTime(ts) {
  const d = new Date(ts || Date.now());
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const KIND_CN = { fragment: '碎片', idea: '点子', merged: '合上' };

function parentTagOf(q) {
  if (q.kind === 'fragment') return `碎片·${catName(q.cat)}`;
  return KIND_CN[q.kind] || '想法';
}

function detailHTML(p) {
  const kindLabel = p.kind === 'merged'
    ? '合上的新方向'
    : (p.kind === 'fragment' ? `碎片 · ${catName(p.cat || guessFragCat(p.text))}` : (KIND_CN[p.kind] || '念头'));
  const kindStyle = p.kind === 'fragment' ? ` style="color:${catColor(p.cat)};border-color:${catColor(p.cat)}"` : '';
  let body = '';
  if (p.kind === 'merged') {
    const rel = p.relation ? ` · ${esc(p.relation)}` : '';
    const parents = (p.parents || []).map((q) => `
      <div class="dp-parent">
        <span class="dp-parent-tag">${esc(parentTagOf(q))}</span>
        <div class="dp-parent-body"><b>${esc(q.title || '来路')}</b><p>${esc(q.text || q.bridge || '')}</p></div>
      </div>`).join('');
    body = `
      <div class="dp-bridge">
        <div class="dp-bridge-label">桥${rel}</div>
        <p>${esc(p.bridge || '（没写桥）')}</p>
      </div>
      <div class="dp-section-label">来路（合上的两半）</div>
      ${parents || '<p class="dp-action-hint">没有记录来路。</p>'}
      <div class="dp-time">${fmtTime(p.bornAt)} 合上</div>`;
  } else {
    body = `
      <p class="dp-text">${esc(p.text || '')}</p>
      <div class="dp-time">${p.kind === 'fragment' ? '碎片' : '点子'} · ${fmtTime(p.bornAt)} 入池</div>`;
  }

  let fragBox = '';
  if (p.kind === 'fragment') {
    const cur = FRAG_CATS[p.cat] ? p.cat : normCat(p.cat, p.text);
    const c = FRAG_CATS[cur];
    fragBox = `
      <div class="dp-frag">
        <div class="dp-frag-head">碎片类别 · 点一下换一类试试</div>
        <div class="dp-cats">${CAT_KEYS.map((k) => `<button type="button" class="dp-cat ${k === cur ? 'on' : ''}" data-act="cat" data-cat="${k}">${FRAG_CATS[k].name}</button>`).join('')}</div>
        <div class="dp-frag-tpl"><em>标准写法</em><b>「${esc(c.tpl)}」</b></div>
        <ol class="dp-frag-steps">${c.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
        <p class="dp-frag-hint">${esc(c.hint)} · 例：${esc(c.eg)}</p>
      </div>`;
  }

  let maturity = '';
  if (p.kind === 'merged') {
    maturity = `
      <div class="dp-maturity">
        <span>完善程度</span>
        <span class="mat-num">${p.maturity}</span><span class="mat-unit">档</span>
      </div>
      <p class="dp-maturity-hint">没有上限：每合上一次长一档，越完善，粒子越大，越容易被撞上。</p>`;
  } else {
    maturity = `
      <div class="dp-maturity">
        <span>完善程度</span>
        <span class="mat-num">${p.maturity}</span><span class="mat-unit">档</span>
        <span class="adj">
          <button type="button" data-adj="-1" aria-label="降低一档" ${p.maturity <= 1 ? 'disabled' : ''}>−</button>
          <button type="button" data-adj="1" aria-label="提高一档">＋</button>
        </span>
      </div>
      <p class="dp-maturity-hint">没有上限：档位越高越完善，粒子越大，越容易被撞上。</p>`;
  }

  const explodeHint = p.kind === 'merged' ? '炸开：拆回两半，弹回池子继续撞。' : '炸开：把这句话拆成碎片，弹回池子。';
  return `
    <div class="dp-top">
      <span class="dp-kind ${p.kind}"${kindStyle}>${esc(kindLabel)}</span>
      <button class="dp-close" type="button" aria-label="收起">×</button>
    </div>
    <h2 class="dp-title">${esc(p.title)}</h2>
    ${body}
    ${fragBox}
    ${maturity}
    <div class="dp-actions">
      <button class="dp-btn dp-explode" type="button" data-act="explode">炸开</button>
      <button class="dp-btn dp-dissolve" type="button" data-act="dissolve">溶掉</button>
    </div>
    <p class="dp-action-hint">${explodeHint}溶掉：真的不要了。</p>`;
}

function renderDetail() {
  if (!openId) return;
  const p = particleById(openId);
  if (!p) { closeDetail(); return; }
  detailEl.innerHTML = detailHTML(p);
}

function openDetail(id) {
  const p = particleById(id);
  if (!p) return;
  openId = id;
  detailEl.hidden = false;
  renderDetail();
  hintEl.classList.add('hide');
  needsDraw = true;
}

function closeDetail() {
  openId = null;
  detailEl.hidden = true;
  detailEl.innerHTML = '';
}

/* ---------------- 绘制 ---------------- */

function pushRing(x, y, opt = {}) {
  rings.push({
    x, y, at: performance.now(),
    dur: opt.dur || 560,
    r0: opt.r0 ?? 6, r1: opt.r1 ?? 40,
    color: opt.color || C.muted, width: opt.width || 1.2, alpha: opt.alpha ?? 0.5,
  });
}

function wrapLines(text, maxW, maxLines) {
  const chars = Array.from(String(text || ''));
  const full = ctx.measureText(chars.join('')).width;
  if (full <= maxW || chars.length < 2) return [chars.join('')];

  // 先试均衡分行（短标题不出现「个人导/师」这种 3+1）
  const n = chars.length;
  const k = Math.min(maxLines, Math.max(2, Math.ceil(full / maxW)));
  if (k >= 2 && k <= n) {
    const base = Math.floor(n / k), extra = n % k;
    const out = []; let pos = 0; let ok = true;
    for (let i = 0; i < k; i++) {
      const take = base + (i < extra ? 1 : 0);
      const ln = chars.slice(pos, pos + take).join('');
      pos += take;
      out.push(ln);
      if (ctx.measureText(ln).width > maxW + 0.5) { ok = false; break; }
    }
    if (ok && pos >= n) return out;
  }

  // 放不下就贪心折行并省略
  const lines = [];
  let line = '';
  let truncated = false;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const test = line + ch;
    if (ctx.measureText(test).width > maxW && line) {
      lines.push(line);
      if (lines.length === maxLines) { truncated = true; break; }
      line = ch;
    } else {
      line = test;
    }
  }
  if (line) {
    if (lines.length < maxLines) lines.push(line);
    else truncated = true;
  }
  if (truncated && lines.length) {
    let last = lines[lines.length - 1];
    while (last && ctx.measureText(last + '…').width > maxW) last = last.slice(0, -1);
    lines[lines.length - 1] = last + '…';
  }
  return lines;
}

function labelSpec(p, r) {
  // 完善程度没有上限，粒子可以很大：字号跟着半径一起长（有封顶但很高）
  if (p.kind === 'fragment') return { fs: clamp(Math.round(10 + Math.max(0, r - 15) * 0.12), 10, 24), maxW: Math.max(16, r * 2 - 5), maxLines: 1 };
  const fs = clamp(Math.round(10 + Math.max(0, r - 16) * 0.17), 10, 34);
  const maxW = Math.max(22, (r - 3) * 2 * 0.96);
  const maxLines = r >= 36 ? 3 : 2;
  return { fs, maxW, maxLines };
}

function draw(now) {
  if (!W || !H) return;
  ctx.clearRect(0, 0, W, H);

  for (const p of S.particles) {
    const r = radiusOf(p);
    let scale = 1;
    if (p.popAt) {
      const t = (now - p.popAt) / 280;
      if (t < 1) scale = 0.62 + 0.38 * (1 - Math.pow(1 - Math.max(0, t), 3));
      else delete p.popAt;
    }
    const rr = Math.max(1, r * scale);
    // 环形边界：跨过左边界的部分同时从右边画出来，反之亦然；上下同理
    for (const [ox, oy] of wrapOffsetsFor(p.x, p.y, r + 6)) {
    ctx.save(); ctx.translate(p.x + ox, p.y + oy);

    if (p.pending) {
      const ph = (Math.sin(now / 300) + 1) / 2;
      ctx.beginPath(); ctx.arc(0, 0, rr + 5 + 2 * ph, 0, TAU);
      ctx.setLineDash([3, 3]); ctx.lineWidth = 1.4; ctx.strokeStyle = C.accent;
      ctx.globalAlpha = 0.22 + 0.3 * ph; ctx.stroke();
      ctx.setLineDash([]); ctx.globalAlpha = 1;
    }

    if (p.kind === 'merged') {
      ctx.beginPath(); ctx.arc(0, 0, rr, 0, TAU); ctx.fillStyle = C.mergedFill; ctx.fill();
      ctx.lineWidth = 1.8; ctx.strokeStyle = C.accent; ctx.stroke();
      ctx.beginPath(); ctx.arc(0, 0, Math.max(2, rr - 4.5), 0, TAU);
      ctx.lineWidth = 0.8; ctx.globalAlpha = 0.35; ctx.stroke(); ctx.globalAlpha = 1;
    } else if (p.kind === 'idea') {
      ctx.beginPath(); ctx.arc(0, 0, rr, 0, TAU); ctx.fillStyle = C.ideaFill; ctx.fill();
      ctx.lineWidth = 1.4; ctx.strokeStyle = C.ideaLine; ctx.stroke();
    } else {
      // 碎片：按五类各用一种颜色（实现方法绿 / 创意琥珀 / 猜想靛蓝 / 原因青 / 要求朱砂）
      ctx.beginPath(); ctx.arc(0, 0, rr, 0, TAU); ctx.fillStyle = catFill(p.cat); ctx.fill();
      ctx.lineWidth = 1.35; ctx.strokeStyle = catLine(p.cat);
      ctx.setLineDash([3, 3]); ctx.stroke(); ctx.setLineDash([]);
    }

    const showText = p.kind === 'fragment' ? r >= 10.5 : r >= 13.5;
    if (showText) {
      const { fs, maxW, maxLines } = labelSpec(p, r);
      ctx.font = `${p.kind === 'fragment' ? 400 : 600} ${fs}px ${FONT_STACK}`;
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      let label = p.title || '';
      if (p.kind === 'fragment') label = Array.from(label).slice(0, 2).join('');
      const lines = wrapLines(label, maxW, maxLines);
      const lh = fs + 2;
      const y0 = -((lines.length - 1) * lh) / 2;
      ctx.fillStyle = p.kind === 'merged' ? C.accentInk : C.ink;
      lines.forEach((ln, i) => ctx.fillText(ln, 0, y0 + i * lh + 0.5));
    }

    ctx.restore();
    }
  }

  // 冲击波 / 合上光圈画在粒子之上
  for (let i = rings.length - 1; i >= 0; i--) {
    const rg = rings[i];
    // rAF 时间戳可能比刚 push 的 performance.now() 略早，夹到 0–1 免得半径算成负数
    const t = clamp((now - rg.at) / rg.dur, 0, 1);
    if (t >= 1) { rings.splice(i, 1); continue; }
    const e = 1 - Math.pow(1 - t, 3);
    const rad = Math.max(0.5, rg.r0 + (rg.r1 - rg.r0) * e);
    ctx.globalAlpha = Math.max(0, 1 - t) * rg.alpha;
    ctx.strokeStyle = rg.color; ctx.lineWidth = rg.width;
    for (const [ox, oy] of wrapOffsetsFor(rg.x, rg.y, rad + 4)) {
      ctx.beginPath(); ctx.arc(rg.x + ox, rg.y + oy, rad, 0, TAU); ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;

  // 碰撞闪白
  if (flashAlpha > 0.004) {
    ctx.save();
    ctx.globalAlpha = Math.min(0.55, flashAlpha);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
  last = now;
  if (flashAlpha > 0) flashAlpha = Math.max(0, flashAlpha - dt * 2.4);

  if (paused) {
    if (needsDraw || rings.length || flashAlpha > 0) {
      draw(now);
      needsDraw = rings.length > 0 || flashAlpha > 0;
    }
  } else if (now < hitStopUntil) {
    // 帧顿：不动物理，只把闪白与冲击波画完
    draw(now);
  } else {
    step(dt);
    draw(now);
    needsDraw = false;
  }
  requestAnimationFrame(frame);
}

/* ---------------- 交互 ---------------- */

function hitParticle(x, y) {
  for (let i = S.particles.length - 1; i >= 0; i--) {
    const p = S.particles[i];
    const r = radiusOf(p) + 2;
    const d = wrappedDelta(p.x, p.y, x, y);
    if (d.dx * d.dx + d.dy * d.dy <= r * r) return p;
  }
  return null;
}

function placeRandom(p) {
  const r = radiusOf(p);
  let best = null;
  for (let k = 0; k < 40; k++) {
    const x = r + 16 + Math.random() * Math.max(1, W - 2 * r - 32);
    const y = r + 16 + Math.random() * Math.max(1, H - 2 * r - 32);
    if (!best) best = { x, y };
    const clash = S.particles.some((q) => Math.hypot(q.x - x, q.y - y) < radiusOf(q) + r + 8);
    if (!clash) { best = { x, y }; break; }
  }
  p.x = best.x; p.y = best.y;
}

function addFromInput(text, forcedKind, forcedCat) {
  const s = strip(text);
  if (!s) return null;
  const kind = forcedKind && forcedKind !== 'auto' ? forcedKind : guessKind(s);
  const maturity = kind === 'fragment' ? 1 : guessMaturity(s);
  const cat = kind === 'fragment' && forcedCat && forcedCat !== 'auto' ? forcedCat : undefined;
  const p = createParticle({ kind, text: s, maturity, cat });
  placeRandom(p);
  p.popAt = performance.now();
  S.particles.push(p);
  hintEl.classList.add('hide');
  applyDensityChange(); renderStats(); needsDraw = true;
  return p;
}

/* ---------------- 拆一个项目 → 分类碎片入池 ---------------- */

const SPLIT_EXAMPLE = '「讲回去 TalkBack」：一个逼你把课讲出来的学习工具。上课听懂了，一到写题就卡住；每次复习都从头翻讲义，却不知道自己哪里不会。要是每次学完都合上书讲一遍、讲不出就算没懂，也许真能记住。产品只做三件事：按进度出题、让你讲回去、把讲不出的地方标出来。硬约束是：不生成答案，只追问。';
const SPLIT_CAT_ALIAS = {
  实现方法: 'method', 方法: 'method', 做法: 'method', 创意: 'creative', 想法: 'creative', 猜想: 'guess', 假设: 'guess',
  想到这个的原因: 'reason', 原因: 'reason', 卡点: 'reason', 观察: 'reason', 要求: 'req', 约束: 'req',
  直觉: 'creative', 半句: 'creative', observe: 'reason', block: 'reason', whatif: 'guess', bound: 'req', like: 'creative', offhand: 'creative',
};

function normalizeSplitCat(cat, text) {
  const raw = strip(cat || '');
  const key = SPLIT_CAT_ALIAS[raw] || raw;
  return FRAG_CATS[key] ? key : guessFragCat(text);
}

// 演示模式 / 模型没应时的本地拆分：按句子切块，再用关键词归类
function splitProjectLocal(text) {
  const s = strip(text);
  if (!s) return [];
  const chunks = [];
  s.split(/[。！？!?；;\n]+/).map(strip).filter(Boolean).forEach((sent) => {
    if (Array.from(sent).length <= 64) { chunks.push(sent); return; }
    let cur = '';
    for (const part of sent.split(/[，,、：:]+/).map(strip).filter(Boolean)) {
      if (cur && Array.from(cur + '，' + part).length > 64) { chunks.push(cur); cur = part; }
      else cur = cur ? cur + '，' + part : part;
    }
    if (cur) chunks.push(cur);
  });
  const out = [];
  const seen = new Set();
  for (const c of chunks) {
    const t = c.slice(0, 120);
    if (t.length < 5 || seen.has(t)) continue;
    seen.add(t);
    out.push({ cat: guessFragCat(t), text: t });
    if (out.length >= 6) break;
  }
  if (!out.length) out.push({ cat: guessFragCat(s), text: s.slice(0, 120) });
  return out;
}

function normalizeSplitFragments(list) {
  const out = [];
  const seen = new Set();
  for (const it of list || []) {
    const t = strip((it && it.text) || '').slice(0, 140);
    if (t.length < 4 || seen.has(t)) continue;
    seen.add(t);
    out.push({ cat: normalizeSplitCat(it && it.cat, t), text: t });
    if (out.length >= 6) break;
  }
  return out;
}

async function requestSplit(text) {
  if (mode !== 'live') return { fragments: splitProjectLocal(text), local: true };
  const resp = await fetch('/api/split', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!resp.ok) throw new Error('HTTP ' + resp.status);
  const d = await resp.json();
  if (d.demo) return { fragments: splitProjectLocal(text), local: true };
  const frags = normalizeSplitFragments(d.fragments);
  if (!frags.length) throw new Error('empty fragments');
  return { fragments: frags, local: false };
}

function addFragments(frags) {
  const added = [];
  const now = performance.now();
  frags.forEach((f, i) => {
    const p = createParticle({ kind: 'fragment', text: f.text, maturity: 1, cat: f.cat, silent: true });
    placeRandom(p);
    p.popAt = now + i * 70;
    S.particles.push(p);
    added.push(p);
  });
  if (added.length) {
    hintEl.classList.add('hide');
    applyDensityChange(); renderStats(); needsDraw = true;
  }
  return added;
}

function catSummary(ps) {
  const counts = new Map();
  for (const p of ps) counts.set(p.cat, (counts.get(p.cat) || 0) + 1);
  return CAT_KEYS.filter((k) => counts.has(k)).map((k) => `${catName(k)}×${counts.get(k)}`).join(' · ');
}

function openSplit() {
  splitBackdrop.hidden = false;
  splitErr.hidden = true;
  splitErr.textContent = '';
  splitNote.textContent = mode === 'live' && !fallbackFlag
    ? '在线模型：拆完直接入池（3–6 颗，各带类别）'
    : '演示模式：本地拆分，不调用模型';
  splitInput.focus();
}

function closeSplit() {
  if (splitBusy) return;
  splitBackdrop.hidden = true;
  splitBtn.focus();
}

function setPaused(v) {
  paused = !!v;
  pauseBtn.textContent = paused ? '开始漂移' : '静止';
  pauseBtn.setAttribute('aria-pressed', paused ? 'true' : 'false');
  if (!paused && stopped) setStopped(false);
  last = performance.now();
  needsDraw = true;
}

// 停止 / 继续：停止 = 粒子停住 + 待判队列清空 + 在途判断作废（模型回来也不会再合上）
function setStopped(v) {
  stopped = !!v;
  if (!stopBtn) return;
  stopBtn.textContent = stopped ? '继续' : '停止';
  stopBtn.classList.toggle('on', stopped);
  stopBtn.setAttribute('aria-pressed', stopped ? 'true' : 'false');
  stopBtn.title = stopped ? '继续漂移与判断' : '全部停下：粒子不动，也不再做语义判断；再点继续';
}

function toggleStop() {
  if (stopped) {
    setStopped(false);
    if (paused) setPaused(false);
    toast('继续漂移');
    return;
  }
  clearJudgeQueue();
  setStopped(true);
  if (!paused) setPaused(true);
  else { last = performance.now(); needsDraw = true; }
  toast('已停止：粒子不动，判断也停了；点「继续」恢复');
}

function bindEvents() {
  $('#composer').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = inputEl.value.trim();
    if (!text) { inputEl.focus(); return; }
    if (clarifyPid) closeClarify();
    const manualCat = catManual && FRAG_CATS[catSel.value] ? catSel.value : 'auto';
    const manualKind = kindSel.value !== 'auto';
    const p = addFromInput(text, kindSel.value, manualCat);
    if (!p) return;
    inputEl.value = '';
    catManual = false;
    catSel.value = 'auto';
    clearTimeout(previewTimer);
    previewInput();
    if (!matchMedia('(pointer: coarse)').matches) inputEl.focus();
    const tag = p.kind === 'idea' ? '点子' : `碎片·${catName(p.cat)}`;
    toast(`入池 · ${tag}「${short(text, 10)}」`);
    autoClassify(p, manualKind, manualCat !== 'auto');
  });

  kindSel.addEventListener('change', () => {
    catManual = false;
    previewInput();
  });
  catSel.addEventListener('change', () => {
    catManual = catSel.value !== 'auto';
    previewInput();
  });
  inputEl.addEventListener('input', schedulePreview);

  clarifyEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.dataset.act === 'skip') {
      const p = particleById(clarifyPid);
      if (p) {
        const tag = p.kind === 'idea' ? '点子' : `碎片·${catName(p.cat)}`;
        toast(`好，先按原样入池 · ${tag}「${short(p.text, 10)}」`);
      }
      closeClarify();
      return;
    }
    if (btn.dataset.opt != null) pickClarify(Number(btn.dataset.opt));
  });
  tempRange.addEventListener('input', () => setTemperature(tempRange.value));
  diffRange.addEventListener('input', () => setDifficulty(diffRange.value));
  sizeRange.addEventListener('input', () => setSizeScale(sizeRange.value));

  canvas.addEventListener('pointerdown', (e) => {
    const rect = canvas.getBoundingClientRect();
    const p = hitParticle(e.clientX - rect.left, e.clientY - rect.top);
    if (p) openDetail(p.id);
    else { closeDetail(); needsDraw = true; }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'touch') return;
    const rect = canvas.getBoundingClientRect();
    const p = hitParticle(e.clientX - rect.left, e.clientY - rect.top);
    const pool = activePool();
    canvas.style.cursor = poolCursor(pool ? pool.color : '#ff6246', !!p);
  });
  canvas.addEventListener('pointerleave', () => paintPoolCursor(false));

  detailEl.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.classList.contains('dp-close')) { closeDetail(); needsDraw = true; return; }
    const p = particleById(openId);
    if (!p) return;
    if (btn.dataset.act === 'explode') { explodeParticle(p); return; }
    if (btn.dataset.act === 'dissolve') { dissolveParticle(p); return; }
    if (btn.dataset.act === 'cat') {
      if (p.kind !== 'fragment') return;
      const k = btn.dataset.cat;
      if (!FRAG_CATS[k] || p.cat === k) return;
      p.cat = k;
      saveDebounced(); renderDetail();
      toast(`「${short(p.text, 10)}」归到 · ${catName(k)}`);
      return;
    }
    if (btn.dataset.adj) { adjustMaturity(p, Number(btn.dataset.adj)); return; }
  });

  pauseBtn.addEventListener('click', () => setPaused(!paused));
  stopBtn.addEventListener('click', toggleStop);

  // 池子：右上角按钮开合面板；面板里点选切换 / 删除 / 还原 / 混合，表单新建
  poolBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (poolsOpen) closePoolsPanel(); else openPoolsPanel();
  });
  poolsPop.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn || !poolsPop.contains(btn)) return;
    if (btn.disabled) return;
    const act = btn.dataset.act;
    if (act === 'pick') { if (switchPool(btn.dataset.id)) { closePoolsPanel(); toast(`切到池子「${activePool().name}」`); } return; }
    if (act === 'del') { deletePool(btn.dataset.id); return; }
    if (act === 'unmix') { unmixPool(btn.dataset.id); return; }
    if (act === 'mix') {
      const a = $('#mix-a', poolsPop), b = $('#mix-b', poolsPop);
      mixPools(a && a.value, b && b.value);
    }
  });
  poolsPop.addEventListener('submit', (e) => {
    e.preventDefault();
    const form = e.target;
    if (form && form.id === 'pools-new-form') {
      const inp = $('#pool-new-name', form);
      const pool = createPool(inp ? inp.value : '');
      closePoolsPanel();
      if (pool) inputEl.focus();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!poolsOpen) return;
    if (e.target.closest && (e.target.closest('#pools-pop') || e.target.closest('#btn-pools'))) return;
    closePoolsPanel();
  });

  window.addEventListener('keydown', (e) => {
    const tag = document.activeElement && document.activeElement.tagName || '';
    if (e.code === 'Space' && splitBackdrop.hidden && !/INPUT|SELECT|TEXTAREA|BUTTON/.test(tag)) {
      e.preventDefault();
      setPaused(!paused);
    } else if (e.key === 'Escape') {
      if (!splitBackdrop.hidden) { closeSplit(); return; }
      if (poolsOpen) { closePoolsPanel(); return; }
      if (clarifyPid) { closeClarify(); return; }
      closeDetail(); needsDraw = true;
    }
  });

  splitBtn.addEventListener('click', openSplit);
  splitClose.addEventListener('click', closeSplit);
  splitBackdrop.addEventListener('pointerdown', (e) => { if (e.target === splitBackdrop) closeSplit(); });
  splitExample.addEventListener('click', () => {
    splitInput.value = SPLIT_EXAMPLE;
    splitErr.hidden = true;
    splitInput.focus();
  });
  splitForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (splitBusy) return;
    const text = splitInput.value.trim();
    if (Array.from(text).length < 8) {
      splitErr.textContent = '再多写两句：想做什么、看到什么、卡在哪、有什么规矩？';
      splitErr.hidden = false;
      splitInput.focus();
      return;
    }
    splitBusy = true;
    splitErr.hidden = true;
    splitClose.disabled = true;
    splitSubmit.disabled = true;
    const oldLabel = splitSubmit.textContent;
    splitSubmit.textContent = '正在拆…';
    let result = null, fellBack = false;
    try {
      result = await requestSplit(text);
    } catch (err) {
      fellBack = true;
      result = { fragments: splitProjectLocal(text), local: true };
    }
    splitBusy = false;
    splitClose.disabled = false;
    splitSubmit.disabled = false;
    splitSubmit.textContent = oldLabel;
    const ps = addFragments(result.fragments);
    splitInput.value = '';
    splitBackdrop.hidden = true;
    const head = fellBack ? '模型没应，先用本地拆分 · ' : '';
    toast(`${head}拆出 ${ps.length} 颗碎片入池：${catSummary(ps)}`);
    splitBtn.focus();
  });

  window.addEventListener('resize', () => { resizeCanvas(); if (poolsOpen) openPoolsPanel(); });
  window.addEventListener('pagehide', saveNow);
  window.addEventListener('beforeunload', saveNow);
  // 底部输入区高度一变（追问卡片出现/收起、提示条换行），就把提示条重新摆一次
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(positionToast).observe($('.composer-wrap'));
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) saveNow(); last = performance.now(); });
}

async function initStatus() {
  try {
    const r = await fetch('/api/status', { cache: 'no-store' });
    const d = await r.json();
    mode = d && d.mode === 'live' ? 'live' : 'demo';
  } catch (e) {
    mode = 'demo';
  }
  updateModePill();
}

function init() {
  resizeCanvas();
  loadState();
  bindEvents();
  updateTempUI();
  updateDiffUI();
  updateSizeUI();
  setSaveFlag('saved');
  updatePoolUI();
  previewInput();
  renderStats();
  updateModePill();
  setPaused(matchMedia('(prefers-reduced-motion: reduce)').matches);
  last = performance.now();
  requestAnimationFrame(frame);
  initStatus();
}

init();
