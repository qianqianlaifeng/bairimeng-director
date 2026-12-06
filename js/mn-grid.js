/* ============================================================
 * 白日梦导演台 · 故事板宫格引擎（v1.26.0）
 *
 * 干什么：把「一镜一张图」变成「一张能直接发出去的宫格故事板」。
 *
 * ★ v1.26.0 改动（用户明确要求）：**默认一次出整张宫格**。
 *   以前这里是「逐格出图 + 本地拼格」，理由是「2×3 个 16:9 格子整体约 1.185:1，
 *   模型可选画幅里没有这个比例」。这个理由站不住：
 *     · 整张宫格的比例可以自己算（3 列 × 2 行、每格 16:9 → 48:9 = 5.33:1，
 *       用 1536×1024 / 2048×1152 这类 3:2 画布画 3×2 分格完全装得下）；
 *     · 真要「格子里不写字」，把镜号/台词交给本地字幕带叠上去就行，
 *       不需要让模型把字画进格子里 —— 那正是老方案里字必崩的原因。
 *   所以现在的默认路径是：
 *     宫格直出（一次 API 调用画完整张）→ 本地叠镜号/景别/台词字幕带 → 下载
 *   逐格出图（3D 静帧 / AI 逐格 / 手绘回填）保留为兜底：
 *     接口不支持大画幅、某格画崩了要单抽、或本来就只想看白模走位时用它。
 *
 * 三段职责：
 *   1) normShot       —— 抹平分镜板 shot 与 故事板 shot 的字段差异
 *   2) Stiller        —— 单格出图：WhiteModelRenderer 离屏静帧 / 已有图解码
 *   3) composePages   —— 版式规划、分页、字幕带、运镜箭头、页头页脚、导出 PNG
 *   4) gridPromptOf   —— 整张宫格的生图提示词（一次画完）
 *   5) overlaySheet   —— 把 AI 画的整张图切回每格、叠回本地字幕带
 *
 * 消费方：
 *   js/views-core.js —— 分镜板「🎛 宫格图」（ESM 直接 import）
 *   js/miaoning.js  —— 故事板（classic 脚本，走 window.MNGRID）
 * ============================================================ */
import { WhiteModelRenderer, focusPointOf } from './cameraSim.js';
import { moveByKey, sizeByKey, angleByKey } from './breakdown.js';
import { CAMERA_MOVES, ANGLES, SHOT_SIZES } from './data.js';
import { modal, toast, esc, copyText } from './ui.js';

const VERSION_TEXT = '白日梦导演台 v1.26.1';
const moveByName = Object.fromEntries(CAMERA_MOVES.map(m => [m.name, m.key]));
const angleByName = Object.fromEntries(ANGLES.map(a => [a.name, a.key]));
const sizeByName = Object.fromEntries(SHOT_SIZES.map(s => [s.name, s.key]));

/* 故事板老字段是中文名，且和 js/data.js 的 SHOT_SIZES/ANGLES 名字表要对齐
   （data.js 里 CU=近景、ECU=特写、MCU=中近景，别自己另起一套，否则同一个 key 两处显示不同景别） */
const SIZE_CN = { '大远景': 'ELS', '远景': 'LS', '全景': 'LS', '中景': 'MS', '中近景': 'MCU', '近景': 'CU', '特写': 'ECU', '航拍': 'ELS', '其他': 'MS' };
const ANGLE_CN = { '平视': 'eye', '仰拍': 'low', '俯拍': 'high', '鸟瞰': 'bird', '斜角': 'dutch', '斜侧': 'dutch', '过肩': 'ots', '越肩': 'ots' };
/* 故事板五拍骨架里的老写法（'缓慢横移' / '固定 · 微微手持'）认不回 key 时会一律变「固定镜头」，这里补几个别名 */
const MOVE_CN = {
  '固定': 'static', '固定镜头': 'static', '缓慢横移': 'truckLeft', '横移': 'truckLeft',
  '缓慢推近': 'slowPush', '缓推': 'slowPush', '缓慢拉远': 'slowPull', '跟移': 'trackSide',
  '手持': 'handheld', '微微手持': 'handheld', '环绕': 'orbitLeft', '升': 'craneUp', '降': 'craneDown',
};

const ASPECTS = { '16:9': [16, 9], '21:9': [21, 9], '4:3': [4, 3], '1:1': [1, 1], '9:16': [9, 16], '3:4': [3, 4] };
const aspectWH = a => ASPECTS[a] || [16, 9];

/* 版式：cols=列数，per=每页格数（rows 由 per/cols 向上取整） */
const PRESETS = [
  { key: 'auto', cols: 0, per: 0, name: '自动（尽量方正）' },
  { key: '1x2', cols: 2, per: 2, name: '1 行 2 格' },
  { key: '1x3', cols: 3, per: 3, name: '1 行 3 格' },
  { key: '1x4', cols: 4, per: 4, name: '1 行 4 格（横条）' },
  { key: '2x2', cols: 2, per: 4, name: '2×2 四格' },
  { key: '3x2', cols: 3, per: 6, name: '3×2 六格' },
  { key: '2x3', cols: 2, per: 6, name: '2×3 六格' },
  { key: '2x4', cols: 2, per: 8, name: '2×4 八格' },
  { key: '4x2', cols: 4, per: 8, name: '4×2 八格' },
  { key: '3x3', cols: 3, per: 9, name: '3×3 九格' },
  { key: '4x3', cols: 4, per: 12, name: '4×3 十二格' },
  { key: '4x4', cols: 4, per: 16, name: '4×4 十六格' },
];
const QUALITY = [
  { key: 'sm', cellW: 640, name: '紧凑 640（快速看版）' },
  { key: 'md', cellW: 960, name: '标准 960（够用）' },
  { key: 'hd', cellW: 1280, name: '高清 1280（交付）' },
  { key: '4k', cellW: 1920, name: '超清 1920（打印）' },
];
/* 画布像素上限：Chrome 单边约 8192、总面积也有约束，超了就自动降一档而不是白屏 */
const MAX_PAGE_W = 7600, MAX_PAGE_H = 7600;

/* 格子内容的来源顺序：auto 手绘稿→3D→参考图；scene 只 3D；image 已有图优先 */
const ORDER = {
  auto: ['sketch', '3d', 'image'], scene: ['3d'],
  image: ['sketch', 'image', '3d'],
  /* ★ 'image2' = 「AI 逐格细画」：已经有 AI 图的先用 AI 图，没有的用白模撑住构图，绝不留空格 */
  image2: ['sketch', 'image', '3d'],
};

const THEME = {
  light: { page: '#f2f4f8', card: '#ffffff', ink: '#22262f', muted: '#6b7280', line: 'rgba(60,70,90,.18)', band: '#ffffff', head: '#171a21', ground: '#d9dde5' },
  dark: { page: '#101319', card: '#171b23', ink: '#e9edf5', muted: '#9aa4b4', line: 'rgba(255,255,255,.14)', band: '#171b23', head: '#eef2f8', ground: '#2a2f3a' },
};
/* 白模渲染器自己的主题（跟分镜板卡片缩略图同一套配色，别又造一种长相） */
const STILLE = {
  light: { bg1: '#eceff4', bg2: '#e1e5ed', fog: '#e8ebf1', line: 'rgba(96,106,134,.26)', ink: '#2a3040', hud: 'rgba(35,42,60,.38)', ground: '#d9dde5' },
  dark: { bg1: '#1a1d25', bg2: '#141720', fog: '#191d26', line: 'rgba(150,170,210,.22)', ink: '#dfe6f2', hud: 'rgba(220,230,250,.38)', ground: '#2a2f3a' },
};
const ACCENT = ['#2f6db5', '#e1453e', '#3da35d', '#e8a33d', '#7b4fd1', '#1fb6c9', '#d14f9e', '#8a5a2b'];

/* ---------------- 小工具 ---------------- */
const pad2 = n => String(n).padStart(2, '0');
export function dataURLToBlob(u) {
  const s = String(u || '');
  const i = s.indexOf(',');
  if (i < 0) return null;
  const bin = atob(s.slice(i + 1));
  const arr = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) arr[k] = bin.charCodeAt(k);
  return new Blob([arr], { type: (s.slice(5, i).split(';')[0] || 'image/png') });
}
function blobToDataURL(blob) {
  return new Promise(res => {
    if (!blob) return res(null);
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result));
    fr.onerror = () => res(null);
    fr.readAsDataURL(blob);
  });
}
function loadImg(src) {
  return new Promise(res => {
    if (!src) return res(null);
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => res(null);
    im.src = src;
  });
}
function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
function dlBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 8000);
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function hashKey(s) {
  let h = 0; const t = String(s || '');
  for (let i = 0; i < t.length; i++) h = (h * 31 + t.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/* ---------------- 一、字段归一 ---------------- */
/* 中文名 → key：先按标准表精确匹配，再按别名表「长的优先」做包含匹配
   （'固定 · 微微手持' 要认成手持跟拍，不能停在「固定」上） */
function cnToKey(txt, byName, alias) {
  const t = String(txt || '').trim();
  if (!t) return null;
  if (byName[t]) return byName[t];
  const keys = Object.keys(alias).sort((a, b) => b.length - a.length);
  for (const k of keys) if (t.indexOf(k) >= 0) return alias[k];
  return null;
}
export function normShot(s, i = 0) {
  const boardScene = (s.scene && typeof s.scene === 'object') ? s.scene : (s.boardScene || null);
  const cnScene = typeof s.scene === 'string' ? s.scene : '';
  /* 老数据 / 故事板可能把中文景别名塞在 shotSize 里，直接短路会让 SIZE_CFG 查不到、
     静默回落成中景（表现就是「选了特写，出的图却是中景」）。 */
  const SIZE_KEYS = new Set(['ELS', 'LS', 'MS', 'MCU', 'CU', 'ECU']);
  const sizeKey = SIZE_KEYS.has(s.shotSize) ? s.shotSize
    : (cnToKey(s.shotSize, sizeByName, SIZE_CN) || cnToKey(cnScene, sizeByName, SIZE_CN) || 'MS');
  const angleKey = s.angle || cnToKey(s.angleCn, angleByName, ANGLE_CN) || 'eye';
  const moveKey = s.cameraMove || cnToKey(s.camera, moveByName, MOVE_CN) || 'static';
  /* 搭过景的镜头 cameraMove 会被写成 'free'（白模只有自由机位才照 scene.cam 拍），
     但字幕带/镜号需要的是「极缓推近」这种语义 —— moveNote 留的就是它。 */
  const shownMove = s.moveNote || moveKey;
  /* 格子里的字幕带第一行已经写了「中景 · 平视 · 缓推 · 1.7s」，
     而 AI 导演台拆出来的 desc 开头又原样带着「中景，机位坐姿齐眼、固定后极缓推近，四人同框。」——
     同一句话写两遍，还把本来就只有 1~2 行的正文挤爆、后半截被切掉。
     这里把开头那句「纯规格」剥掉（要求它同时含景别词和机位/运镜词，避免误删正文）。 */
  const rawDesc = String(s.desc || s.action || '');
  let descClean = rawDesc;
  {
    const firstDot = rawDesc.search(/[。]/);
    if (firstDot > 0 && firstDot <= 46) {
      const head = rawDesc.slice(0, firstDot);
      const hasSize = /大远景|远景|全景|中近景|中景|近景|特写|大特写/.test(head);
      const hasCam = /机位|齐[胸腰眼膝]肩|固定|推近|推远|拉远|摇|跟移|环绕|仰|俯|手持/.test(head);
      if (hasSize && hasCam) descClean = rawDesc.slice(firstDot + 1).replace(/^[，,、\s]+/, '').trim();
    }
    if (!descClean) descClean = rawDesc;
  }
  return {
    raw: s,
    idx: i + 1,
    title: s.title || '',
    desc: descClean,
    dialogue: s.dialogue || '',
    duration: Math.max(0.5, +s.duration || 3),
    sizeKey, angleKey, moveKey,
    moveShown: shownMove,
    moveSpeed: s.moveSpeed || 'std',
    sizeName: (sizeByKey[sizeKey] || {}).name || sizeKey,
    angleName: (angleByKey[angleKey] || {}).name || '平视',
    moveName: (moveByKey[shownMove] || {}).name || ((moveByKey[moveKey] || {}).name) || '固定镜头',
    scene: boardScene,
    sceneKey: s.sceneKey || '',
    prompt: s.prompt || '',
    /* 格子图三个来源：手绘/回填稿(sketch) → 3D 场景静帧 → 参考图(image) */
    sketchRef: s.sketch || null,
    imgRef: s.image || null,
    strokes: Array.isArray(s.strokes) ? s.strokes : [],
    aimY: s.aimY, camH: s.camH, focusKind: s.focusKind, focusId: s.focusId, showPath: s.showPath,
    /* AI 导演台带的「看得懂」信息：画面内空间关系 / 人物动作 / 机位说明 */
    space: s.space || '', action: s.action || '', angleNote: s.angleNote || '',
  };
}

/* ---------------- 二、版式与分页 ---------------- */
export function planGrid(n, key = 'auto') {
  const p = PRESETS.find(x => x.key === key) || PRESETS[0];
  let cols, per;
  if (p.cols) { cols = p.cols; per = p.per || p.cols; }
  else {
    cols = Math.max(1, Math.min(4, Math.round(Math.sqrt(Math.max(1, n)))));
    per = cols * Math.max(1, Math.ceil(Math.sqrt(Math.max(1, n))));
    if (per > 16) { cols = 4; per = 16; }
  }
  const rows = Math.max(1, Math.ceil(per / cols));
  return { cols, rows, per, single: n <= per };
}

/* 连续同场次算一组，尽量不跨页；组比一页还长时先补满当前页再整页切 */
export function packPages(list, per) {
  const runs = [];
  for (const it of list) {
    const k = it.ns.sceneKey || '';
    const last = runs[runs.length - 1];
    if (last && last.key === k) last.items.push(it); else runs.push({ key: k, items: [it] });
  }
  const pages = [];
  let cur = [];
  const flush = () => { if (cur.length) { pages.push(cur); cur = []; } };
  for (const run of runs) {
    let items = run.items.slice();
    while (items.length > per) {
      const room = per - cur.length;
      if (room > 0) { cur = cur.concat(items.slice(0, room)); items = items.slice(room); }
      flush();
      pages.push(items.slice(0, per));
      items = items.slice(per);
    }
    if (cur.length + items.length > per) flush();
    cur = cur.concat(items);
  }
  flush();
  return pages;
}

/* ---------------- 三、单格出图 ---------------- */
const artCache = new Map();
async function resolveArt(src) {
  if (!src) return null;
  const s = String(src);
  if (/^data:/.test(s)) return s;
  if (artCache.has(s)) return artCache.get(s);
  let url = null;
  try {
    const blob = window.__bdm && await window.__bdm.getImage(s);
    if (blob) url = await blobToDataURL(blob);
  } catch (e) { url = null; }
  artCache.set(s, url);
  return url;
}

class Stiller {
  constructor(aw, ah, cellW, dark) {
    this.W = cellW;
    this.H = Math.round(cellW * ah / aw / 2) * 2;
    const oc = document.createElement('canvas');
    oc.width = this.W; oc.height = this.H;
    this.cv = oc;
    this.r = new WhiteModelRenderer(oc);
    /* 构造时渲染器按 getBoundingClientRect 重设过尺寸，离屏画布会被压成 300×150 —— 盖回去 */
    oc.width = this.W; oc.height = this.H;
    this.r.w = this.W; this.r.h = this.H; this.r._dpr = 1;
    this.r.setTheme(dark ? STILLE.dark : STILLE.light);
    this.base = this.r.theme;
  }
  /* 一张静帧：跟分镜板卡片、动态分镜 mp4 完全同一套参数，三处画面才对得上 */
  render(ns, t = 0.55) {
    /* 搭过景（scene.camPath 有起幅→落幅）→ 必须走 free：白模其余运镜都是绕原点的固定预设，
       不看 scene.cam，人物一站到房间另一侧就整幅出画。运镜变化改由 camPath 插值承担。 */
    const hasPath = !!(ns.scene && Array.isArray(ns.scene.camPath) && ns.scene.camPath.length >= 2);
    const mv = hasPath ? { sim: { type: 'free' } } : (moveByKey[ns.moveKey] || moveByKey.static);
    this.r.setTheme({ ground: (ns.scene && ns.scene.floor) || this.base.ground });
    this.r.render(mv.sim, t, 'stand', {
      duration: ns.duration, hud: false, letterbox: false,
      angle: hasPath ? 'eye' : ns.angleKey, size: hasPath ? 'MS' : ns.sizeKey,
      moveSpeed: ns.moveSpeed,
      scene: ns.scene, aimY: ns.aimY ?? undefined, camH: ns.camH ?? undefined,
      focus: focusPointOf(ns.scene, ns.focusKind, ns.focusId, ns.aimY),
      focusKind: ns.focusKind || 'auto', showPaths: !!ns.showPath,
    });
    return this.cv.toDataURL('image/jpeg', 0.9);
  }
}

/**
 * 出每一格的画面。
 * mode: 'auto' 已有稿→3D→参考图 ｜ 'scene' 只 3D ｜ 'image' 已有图优先
 * 返回 [{ ns, url, from, idx }]，from ∈ sketch | 3d | image | none
 */
export async function renderStills(shots, opt = {}, onProg = null) {
  const [aw, ah] = aspectWH(opt.aspect);
  const cellW = Math.max(320, Math.round(opt.cellW || 960));
  const stiller = new Stiller(aw, ah, cellW, !!opt.dark);
  const mode = ORDER[opt.mode] ? opt.mode : 'auto';
  const out = [];
  const renderOne = (ns) => { try { return stiller.render(ns, opt.t ?? 0.55); } catch (e) { return null; } };
  for (let i = 0; i < shots.length; i++) {
    const ns = shots[i] && shots[i].idx ? shots[i] : normShot(shots[i], i);
    let url = null, from = 'none';
    /* 手绘/回填稿是「这一格的成品画面」，优先级永远高于参考图 */
    const sketch = mode === 'scene' ? null : (await resolveArt(ns.sketchRef));
    const photo = mode === 'scene' ? null : (await resolveArt(ns.imgRef));
    for (const src of ORDER[mode]) {
      if (url) break;
      if (src === 'sketch') { url = sketch; if (url) from = 'sketch'; }
      else if (src === 'image') { url = photo; if (url) from = 'image'; }
      else if (src === '3d' && ns.scene) { url = renderOne(ns); if (url) from = '3d'; }
    }
    out.push({ ns, url, from, idx: ns.idx });
    if (onProg) onProg(i + 1, shots.length, ns);
    /* 每格渲染之间让出主线程，长列表才不会被浏览器判成「页面无响应」 */
    if (onProg && i % 3 === 2) await sleep(0);
  }
  return out;
}

/* ---------------- 四、运镜箭头 ---------------- */
function arrowKind(sim) {
  if (!sim || sim.type === 'static') return null;
  const t = sim.type, d = sim.dir || '';
  if (t === 'dolly' || t === 'zoom' || t === 'dollyZoom') return d === 'out' ? 'out' : 'in';
  if (t === 'track' || t === 'reveal') return d === 'right' ? 'right' : 'left';
  if (t === 'pan') return d === 'right' ? 'arcR' : 'arcL';
  if (t === 'tilt') return d === 'down' ? 'down' : 'up';
  if (t === 'crane') return d === 'down' ? 'down' : 'up';
  if (t === 'orbit') return d === 'ccw' ? 'ccw' : 'cw';
  if (t === 'spiral') return 'cw';
  if (t === 'follow') return d === 'side' ? 'right' : 'in';
  if (t === 'handheld') return 'shake';
  return null;
}
/* Storyboard 通用语法：四角向内＝推，向外＝拉，横长箭＝移，弧箭＝摇/绕，竖箭＝升降 */
function drawArrow(ctx, x, y, w, h, kind, color) {
  const m = Math.min(w, h) * 0.06;
  const head = Math.min(w, h) * 0.045;
  ctx.save();
  ctx.strokeStyle = color; ctx.fillStyle = color;
  ctx.lineWidth = Math.max(1.6, Math.min(w, h) * 0.011);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const tip = (px, py, ax, ay) => {
    ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(ax, ay); ctx.stroke();
    const a = Math.atan2(py - ay, px - ax);
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(px - head * Math.cos(a - 0.5), py - head * Math.sin(a - 0.5));
    ctx.lineTo(px - head * Math.cos(a + 0.5), py - head * Math.sin(a + 0.5));
    ctx.closePath(); ctx.fill();
  };
  const cx = x + w / 2, cy = y + h / 2;
  if (kind === 'in') {
    const off = Math.min(w, h) * 0.16;
    tip(cx - off, cy - off, x + m * 2.2, y + m * 2.2);
    tip(cx + off, cy - off, x + w - m * 2.2, y + m * 2.2);
    tip(cx - off, cy + off, x + m * 2.2, y + h - m * 2.2);
    tip(cx + off, cy + off, x + w - m * 2.2, y + h - m * 2.2);
  } else if (kind === 'out') {
    const off = Math.min(w, h) * 0.16;
    tip(x + m * 2.2, y + m * 2.2, cx - off, cy - off);
    tip(x + w - m * 2.2, y + m * 2.2, cx + off, cy - off);
    tip(x + m * 2.2, y + h - m * 2.2, cx - off, cy + off);
    tip(x + w - m * 2.2, y + h - m * 2.2, cx + off, cy + off);
  } else if (kind === 'left' || kind === 'right') {
    const yy = y + h * 0.86, s = x + w * 0.16, e = x + w * 0.84;
    if (kind === 'right') tip(e, yy, s, yy); else tip(s, yy, e, yy);
  } else if (kind === 'up' || kind === 'down') {
    const xx = x + w * 0.9;
    const y0 = y + h * 0.82, y1 = y + h * 0.16;
    if (kind === 'up') tip(xx, y1, xx, y0); else tip(xx, y0, xx, y1);
  } else if (kind === 'arcL' || kind === 'arcR') {
    const r = Math.min(w, h) * 0.22;
    ctx.beginPath();
    if (kind === 'arcR') ctx.arc(cx, y + h * 0.2, r, Math.PI * 1.15, Math.PI * 1.95);
    else ctx.arc(cx, y + h * 0.2, r, Math.PI * 1.05, Math.PI * 1.85, true);
    ctx.stroke();
    const a = kind === 'arcR' ? Math.PI * 1.95 : Math.PI * 1.05;
    const px = cx + r * Math.cos(a), py = y + h * 0.2 + r * Math.sin(a);
    tip(px, py, cx + r * Math.cos(a - 0.35), y + h * 0.2 + r * Math.sin(a - 0.35));
  } else if (kind === 'cw' || kind === 'ccw') {
    const r = Math.min(w, h) * 0.2;
    ctx.beginPath();
    if (kind === 'cw') ctx.arc(cx, y + h * 0.86, r, Math.PI * 1.1, Math.PI * 1.9);
    else ctx.arc(cx, y + h * 0.86, r, Math.PI * 1.9, Math.PI * 1.1, true);
    ctx.stroke();
    const a = kind === 'cw' ? Math.PI * 1.9 : Math.PI * 1.1;
    tip(cx + r * Math.cos(a), y + h * 0.86 + r * Math.sin(a), cx + r * Math.cos(a - 0.3), y + h * 0.86 + r * Math.sin(a - 0.3));
  } else if (kind === 'shake') {
    ctx.beginPath();
    const yy = y + h * 0.1, seg = w * 0.06;
    for (let i = 0; i < 5; i++) {
      const px = x + w * 0.14 + i * seg;
      ctx.lineTo(px, yy + (i % 2 ? -1 : 1) * Math.min(h, w) * 0.035);
      if (!i) ctx.moveTo(px, yy);
    }
    ctx.stroke();
  }
  ctx.restore();
}

/* ---------------- 五、文字换行与字幕带 ---------------- */
const FONT = 'system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans SC", sans-serif';
function wrapText(ctx, text, maxW, maxLines) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return [];
  const lines = [];
  let cur = '';
  for (const ch of t) {
    const next = cur + ch;
    if (ctx.measureText(next).width > maxW && cur) {
      lines.push(cur); cur = ch;
      if (lines.length === maxLines) break;
    } else cur = next;
  }
  if (lines.length < maxLines && cur) lines.push(cur);
  else if (lines.length === maxLines) lines[maxLines - 1] = lines[maxLines - 1].slice(0, -1) + '…';
  return lines;
}

/* 字幕带：左侧镜号角标占一整列，正文另起一列 —— 以前正文从带子最左边开始，
   第二三行会压在镜号上（截图里「傍晚，城市街道…」被 01 盖住） */
function drawCaption(ctx, ns, x, y, w, h, th) {
  const accent = ACCENT[hashKey(ns.sceneKey || ns.idx) % ACCENT.length];
  ctx.fillStyle = th.band;
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = th.line; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(x, y + 0.5); ctx.lineTo(x + w, y + 0.5); ctx.stroke();

  const px = Math.round(w * 0.028);
  const badgeW = Math.round(w * 0.115);
  const badgeH = Math.round(h * 0.44);
  ctx.fillStyle = accent;
  roundRect(ctx, x + px, y + (h - badgeH) / 2, badgeW, badgeH, badgeH * 0.24); ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = `800 ${Math.round(badgeH * 0.6)}px ${FONT}`;
  ctx.textBaseline = 'middle'; ctx.textAlign = 'center';
  ctx.fillText(pad2(ns.idx), x + px + badgeW / 2, y + h / 2 + 1);

  const tx = x + px + badgeW + px;
  const tw = x + w - px - tx;
  const tag = ns.sceneKey ? String(ns.sceneKey).slice(0, 10) : '';
  /* AI 导演台的镜头带空间关系/动作，多给一行写清楚，故事板才「看得懂」 */
  const hasDetail = !!(ns.space || ns.action || ns.angleNote);
  const rows = 2 + (ns.dialogue ? 1 : 0) + (hasDetail ? 1 : 0);
  const lh = (h - px) / rows;
  ctx.textAlign = 'left'; ctx.textBaseline = 'top';

  /* 第一行：景别 · 角度 · 运镜 · 时长（右端场次标签） */
  const f1 = Math.round(lh * 0.52);
  ctx.font = `700 ${f1}px ${FONT}`;
  ctx.fillStyle = th.ink;
  const tagW = tag ? Math.round(lh * 0.5) + ctx.measureText(tag).width : 0;
  const clip = (s, maxW) => { let t = s; while (t.length > 3 && ctx.measureText(t + '…').width > maxW) t = t.slice(0, -1); return ctx.measureText(s).width > maxW ? t + '…' : s; };
  ctx.fillText(clip(`${ns.sizeName} · ${ns.angleName} · ${ns.moveName} · ${ns.duration.toFixed(1)}s`, tw - tagW), tx, y + px * 0.5);
  if (tag) {
    ctx.font = `600 ${Math.round(f1 * 0.82)}px ${FONT}`;
    ctx.fillStyle = accent;
    ctx.textAlign = 'right';
    ctx.fillText(tag, x + w - px, y + px * 0.5);
    ctx.textAlign = 'left';
  }
  /* 第二行起：画面（有台词时只留一行）+ 台词 */
  const f2 = Math.round(lh * 0.46);
  const bodyMax = rows >= 3 ? 1 : 2;
  let cy = y + px * 0.5 + lh;
  const body = wrapText(ctx, ns.desc || (ns.title ? ns.title : '（这一格还没画面）'), tw, bodyMax);
  ctx.font = `400 ${f2}px ${FONT}`;
  ctx.fillStyle = th.muted;
  for (let i = 0; i < body.length; i++) {
    ctx.fillText(body[i], tx, cy);
    cy += lh;
  }
  if (hasDetail) {
    const sa = [
      ns.angleNote ? '机位 ' + ns.angleNote : '',
      ns.space ? '空间 ' + ns.space : '',
      ns.action ? '动作 ' + ns.action : '',
    ].filter(Boolean).join('   |   ');
    ctx.font = `600 ${Math.round(f2 * 0.86)}px ${FONT}`;
    ctx.fillStyle = accent;
    ctx.fillText(clip(sa, tw), tx, cy);
    cy += lh;
  }
  if (ns.dialogue) {
    ctx.font = `600 ${f2}px ${FONT}`;
    ctx.fillStyle = accent;
    ctx.fillText(clip(`「${ns.dialogue}」`, tw), tx, cy);
  }
  ctx.textBaseline = 'alphabetic';
}

/* ---------------- 六、拼页 ---------------- */
/**
 * cells: renderStills 的输出；opt: {aspect,cols,rows,per,cellW,meta,arrows,title,sceneBreak,dark}
 * 返回 canvas 数组（一页一个）
 */
export async function composePages(cells, opt = {}) {
  const [aw, ah] = aspectWH(opt.aspect);
  const cellW = Math.max(320, Math.round(opt.cellW || 960));
  const cellH = Math.round(cellW * ah / aw / 2) * 2;
  const capH = opt.meta === false ? 0 : Math.round(cellH * (ah >= aw ? 0.30 : 0.36));
  const gap = Math.round(cellW * 0.02);
  const pad = Math.round(cellW * 0.045);
  const headH = opt.title ? Math.round(cellW * 0.14) : Math.round(cellW * 0.03);
  const footH = Math.round(cellW * 0.055);
  const th = opt.dark ? THEME.dark : THEME.light;

  /* 单边超限时自动降列/降行：先按尺寸修正版式，再分页 —— 
     反过来（先分页后修版式）会让某一页的格子画到画布外面去 */
  let cols = Math.max(1, opt.cols || 2), rows = Math.max(1, opt.rows || 1);
  if (pad * 2 + cols * cellW + (cols - 1) * gap > MAX_PAGE_W) {
    cols = Math.max(1, Math.floor((MAX_PAGE_W - pad * 2 + gap) / (cellW + gap)));
  }
  const rowH = cellH + capH;
  while (headH + footH + pad * 2 + rows * rowH + (rows - 1) * gap > MAX_PAGE_H && rows > 1) rows--;
  const per = Math.max(1, cols * rows);
  const pageW = pad * 2 + cols * cellW + (cols - 1) * gap;
  const pageH = headH + footH + pad * 2 + rows * rowH + (rows - 1) * gap;
  const pages = opt.pages || packPages(cells, per);

  /* 图片先全部解码完再画，避免 drawImage 时图还没就绪 */
  const imgs = new Map();
  for (const c of cells) {
    if (c.url && !imgs.has(c.url)) {
      const im = await loadImg(c.url);
      if (im && im.naturalWidth > 1) imgs.set(c.url, im);
    }
  }

  const date = new Date();
  const stamp = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const out = [];

  pages.forEach((page, pi) => {
    const cv = document.createElement('canvas');
    cv.width = pageW; cv.height = pageH;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = th.page; ctx.fillRect(0, 0, pageW, pageH);

    /* 页头 */
    if (opt.title) {
      ctx.textBaseline = 'middle';
      ctx.fillStyle = th.head;
      ctx.font = `800 ${Math.round(cellW * 0.055)}px ${FONT}`;
      ctx.fillText(String(opt.title).slice(0, 40), pad, headH * 0.52);
      ctx.fillStyle = th.muted;
      ctx.font = `600 ${Math.round(cellW * 0.028)}px ${FONT}`;
      const meta = `第 ${pi + 1}/${pages.length} 页 · 本页 ${page.length} 镜 · 全片 ${cells.length} 镜 · ${opt.aspect || '16:9'}`;
      ctx.textAlign = 'right';
      ctx.fillText(meta, pageW - pad, headH * 0.56);
      ctx.textAlign = 'left';
    }
    ctx.fillStyle = th.line;
    ctx.fillRect(pad, headH - Math.round(cellW * 0.012), pageW - pad * 2, 1);

    /* 每一格 */
    page.forEach((c, ci) => {
      const gx = ci % cols, gy = Math.floor(ci / cols);
      const x = pad + gx * (cellW + gap);
      const y = headH + pad + gy * (rowH + gap);
      const ns = c.ns;
      ctx.fillStyle = th.card;
      roundRect(ctx, x, y, cellW, rowH, Math.round(cellW * 0.012)); ctx.fill();

      if (c.url && imgs.get(c.url)) {
        const im = imgs.get(c.url);
        const sc = Math.min(cellW / im.naturalWidth, cellH / im.naturalHeight);
        const dw = im.naturalWidth * sc, dh = im.naturalHeight * sc;
        ctx.fillStyle = th.card;
        ctx.fillRect(x, y, cellW, cellH);
        ctx.save();
        roundRect(ctx, x + 0.5, y + 0.5, cellW - 1, cellH - 1, Math.round(cellW * 0.012));
        ctx.clip();
        ctx.drawImage(im, x + (cellW - dw) / 2, y + (cellH - dh) / 2, dw, dh);
        /* 故事板手绘层（导演台里涂的构图线/箭头）叠在格子上 */
        if (ns.strokes.length && typeof window.paintInkTo === 'function') {
          const tmp = document.createElement('canvas');
          tmp.width = cellW; tmp.height = cellH;
          try { window.paintInkTo(tmp.getContext('2d'), ns.raw, cellW, cellH); ctx.drawImage(tmp, x, y); } catch (e) { /* 墨层坏了不影响出图 */ }
        }
        if (opt.arrows !== false) {
          const kind = arrowKind((moveByKey[ns.moveKey] || {}).sim);
          if (kind) drawArrow(ctx, x, y, cellW, cellH, kind, 'rgba(255,255,255,.86)');
        }
        ctx.restore();
      } else {
        /* 占位格：说清楚为什么空、怎么让它不空 */
        ctx.save();
        ctx.strokeStyle = th.line; ctx.lineWidth = Math.max(1, cellW * 0.004);
        ctx.setLineDash([cellW * 0.02, cellW * 0.014]);
        roundRect(ctx, x + cellW * 0.02, y + cellH * 0.04, cellW * 0.96, cellH * 0.92, cellW * 0.012);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillStyle = th.muted;
        ctx.font = `700 ${Math.round(cellW * 0.036)}px ${FONT}`;
        ctx.fillText('未出图', x + cellW / 2, y + cellH * 0.42);
        ctx.font = `400 ${Math.round(cellW * 0.024)}px ${FONT}`;
        const hint = ns.scene ? '渲染失败 · 可重开一次' : '先「🎬 一键搭景」或 AI 出图后回填这一格';
        ctx.fillText(hint, x + cellW / 2, y + cellH * 0.56);
        ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
        ctx.restore();
      }
      /* 镜框 */
      ctx.strokeStyle = th.line; ctx.lineWidth = 1;
      roundRect(ctx, x + 0.5, y + 0.5, cellW - 1, rowH - 1, Math.round(cellW * 0.012));
      ctx.stroke();
      /* 镜号角标（字幕带关了也要能认出顺序） */
      if (opt.meta === false) {
        ctx.fillStyle = ACCENT[hashKey(ns.sceneKey || ns.idx) % ACCENT.length];
        roundRect(ctx, x + cellW * 0.02, y + cellH * 0.02, cellW * 0.075, cellH * 0.11, cellW * 0.014); ctx.fill();
        ctx.fillStyle = '#fff'; ctx.textBaseline = 'middle';
        ctx.font = `800 ${Math.round(cellW * 0.042)}px ${FONT}`;
        ctx.fillText(pad2(ns.idx), x + cellW * 0.0575, y + cellH * 0.075);
        ctx.textBaseline = 'alphabetic';
      }
      if (capH) drawCaption(ctx, ns, x, y + cellH, cellW, capH, th);
    });

    /* 页脚 */
    ctx.fillStyle = th.muted;
    ctx.font = `500 ${Math.round(cellW * 0.022)}px ${FONT}`;
    ctx.textBaseline = 'middle';
    ctx.fillText(`${VERSION_TEXT} · ${stamp}`, pad, pageH - footH * 0.5);
    ctx.textAlign = 'right';
    ctx.fillText(pages.length > 1 ? `${pad2(page[0].ns.idx)}–${pad2(page[page.length - 1].ns.idx)} 镜` : '全片连续镜头', pageW - pad, pageH - footH * 0.5);
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    out.push(cv);
  });
  return out;
}

/* ---------------- 七、整张宫格直出 ----------------
 * 一次调用画完整张宫格，再由本地 overlaySheet 叠字幕带。
 * 这样做的三个好处（也是老方案没想通的地方）：
 *   ① 四格/六格的人物长相、服装、光线自然一致 —— 同一张画里画的，不可能长成两个人；
 *   ② 只花一次额度、一次等待；
 *   ③ 格子里不写字 → 不会崩成乱码；镜号/台词由本地用「真字体」叠上去，永远清晰。
 */

/** 按画幅行列，挑一个模型一定认的画布尺寸（宽高都取 8 的信数，避免被裁） */
export function sheetSizeOf(cellW, aw, ah, cols, rows) {
  const gap = Math.round(cellW * 0.02), pad = Math.round(cellW * 0.045);
  const capH = Math.round((cellW * ah / aw) * (ah >= aw ? 0.30 : 0.36));
  const W = pad * 2 + cols * cellW + (cols - 1) * gap;
  const H = pad * 2 + rows * (Math.round(cellW * ah / aw) + capH) + (rows - 1) * gap;
  /* 贴到常见可选尺寸（512 的倍数），只要「不小于」目标就行 */
  const snap = n => Math.max(512, Math.ceil(n / 64) * 64);
  return { w: snap(W), h: snap(H), W, H };
}

/** 整张宫格的生图提示词：一次描述 N 个格子，明确「不要字」 */
export function gridPromptOf(list, ctx = {}) {
  const cols = Math.max(1, ctx.cols || 2), rows = Math.max(1, ctx.rows || 1);
  const N = Math.min(list.length, cols * rows);
  const items = list.slice(0, N);
  const L = [];
  L.push(`一张 ${cols} 列 × ${rows} 行的电影分镜故事板，共 ${N} 格，从左到右、从上到下依次排列，格间留细白缝。`);
  L.push(`画幅：横版整张；每格内部构图=对应镜头的景别与角度；统一同一场景、同一批人物、同一套光线，人物长相与服装从头到尾不许变。`);
  if (ctx.title) L.push(`片名：${ctx.title}（不要写进画面里）。`);
  /* 全局风格：整段沿用，保证 N 格是同一部片 */
  const st = String(ctx.style || '').replace(/\s+/g, ' ').trim();
  if (st) L.push(`【统一风格，N 格一致】${st.slice(0, 900)}`);
  const neg = String(ctx.negative || '').replace(/\s+/g, ' ').trim();
  L.push(`【绝对不许出现】任何文字、字幕、对白、镜号、字母、数字、水印、logo、版权标识、彩色圆点或色标、分屏边框以外的拼贴、畸形手、多余手指、重复人脸、同一格里出现两个人一样的脸。`);
  if (neg) L.push(`【负向】${neg.slice(0, 500)}`);
  L.push('');
  items.forEach((ns, i) => {
    const r = Math.floor(i / cols) + 1, c = i % cols + 1;
    const bits = [];
    bits.push(`第${r}行第${c}格：${ns.sizeName}·${ns.angleName}`);
    if (ns.desc) bits.push(ns.desc);
    if (ns.space) bits.push(`摆位：${ns.space}`);
    if (ns.action) bits.push(`动作：${ns.action}`);
    L.push(bits.join('；'));
  });
  return L.join('\n');
}

/**
 * 把 AI 画好的「整张宫格图」切成 N 格，再叠回本地字幕带，返回新的 canvas。
 * @param {HTMLImageElement} im  整张宫格图
 * @param {Array} cells          renderStills 的输出（只用来取 ns 与顺序）
 * @param {Object} opt           与 composePages 相同的版式参数
 */
export function overlaySheet(im, cells, opt = {}) {
  const [aw, ah] = aspectWH(opt.aspect);
  const cellW = Math.max(320, Math.round(opt.cellW || 960));
  const cellH = Math.round(cellW * ah / aw / 2) * 2;
  const capH = opt.meta === false ? 0 : Math.round(cellH * (ah >= aw ? 0.30 : 0.36));
  const gap = Math.round(cellW * 0.02);
  const pad = Math.round(cellW * 0.045);
  const headH = opt.title ? Math.round(cellW * 0.14) : Math.round(cellW * 0.03);
  const footH = Math.round(cellW * 0.055);
  const th = opt.dark ? THEME.dark : THEME.light;

  let cols = Math.max(1, opt.cols || 2), rows = Math.max(1, opt.rows || 1);
  while (headH + footH + pad * 2 + rows * (cellH + capH) + (rows - 1) * gap > MAX_PAGE_H && rows > 1) rows--;
  const per = Math.max(1, cols * rows);
  const pages = opt.pages || packPages(cells, per);
  const pageW = pad * 2 + cols * cellW + (cols - 1) * gap;
  const pageH = headH + footH + pad * 2 + rows * (cellH + capH) + (rows - 1) * gap;

  const date = new Date();
  const stamp = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const out = [];

  pages.forEach((page, pi) => {
    const cv = document.createElement('canvas');
    cv.width = pageW; cv.height = pageH;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = th.page; ctx.fillRect(0, 0, pageW, pageH);

    if (opt.title) {
      ctx.textBaseline = 'middle';
      ctx.fillStyle = th.head;
      ctx.font = `800 ${Math.round(cellW * 0.055)}px ${FONT}`;
      ctx.fillText(String(opt.title).slice(0, 40), pad, headH * 0.52);
      ctx.fillStyle = th.muted;
      ctx.font = `600 ${Math.round(cellW * 0.028)}px ${FONT}`;
      const meta = `第 ${pi + 1}/${pages.length} 页 · 本页 ${page.length} 镜 · 全片 ${cells.length} 镜 · ${opt.aspect || '16:9'} · AI 宫格直出`;
      ctx.textAlign = 'right';
      ctx.fillText(meta, pageW - pad, headH * 0.56);
      ctx.textAlign = 'left';
    }
    ctx.fillStyle = th.line;
    ctx.fillRect(pad, headH - Math.round(cellW * 0.012), pageW - pad * 2, 1);

    /* 每格：从整张图里按「均分网格」切片。
       模型画格子时通常均匀分格，所以按等分切是最稳的；
       格缝留一点内缩（inset），把模型画的白缝裁掉，画面才不会被缝切到。 */
    const inset = Math.min(cellW, cellH) * 0.012;
    page.forEach((c, ci) => {
      const gx = ci % cols, gy = Math.floor(ci / cols);
      const x = pad + gx * (cellW + gap);
      const y = headH + pad + gy * (cellH + capH + gap);
      const ns = c.ns;
      ctx.fillStyle = th.card;
      roundRect(ctx, x, y, cellW, cellH + capH, Math.round(cellW * 0.012)); ctx.fill();

      /* 该格在原图上的切片位置 */
      const sw = im.naturalWidth / cols, sh = im.naturalHeight / rows;
      const sx = gx * sw + inset, sy = gy * sh + inset;
      const sW = Math.max(1, sw - inset * 2), sH = Math.max(1, sh - inset * 2);
      ctx.save();
      roundRect(ctx, x + 0.5, y + 0.5, cellW - 1, cellH - 1, Math.round(cellW * 0.012));
      ctx.clip();
      /* 等比铺满（cover）：切片比例与格子比例可能差一点点，宁可裁一点也不要留白边 */
      const sc = Math.max(cellW / sW, cellH / sH);
      const dw = sW * sc, dh = sH * sc;
      ctx.drawImage(im, sx, sy, sW, sH, x + (cellW - dw) / 2, y + (cellH - dh) / 2, dw, dh);
      ctx.restore();

      ofDrawBadge(ctx, ns, x, y, cellW, cellH);
      ctx.strokeStyle = th.line; ctx.lineWidth = 1;
      roundRect(ctx, x + 0.5, y + 0.5, cellW - 1, cellH + capH - 1, Math.round(cellW * 0.012));
      ctx.stroke();
      if (capH) drawCaption(ctx, ns, x, y + cellH, cellW, capH, th);
    });

    ctx.fillStyle = th.muted;
    ctx.font = `500 ${Math.round(cellW * 0.022)}px ${FONT}`;
    ctx.textBaseline = 'middle';
    ctx.fillText(`${VERSION_TEXT} · ${stamp}`, pad, pageH - footH * 0.5);
    ctx.textAlign = 'right';
    ctx.fillText(pages.length > 1 ? `${pad2(page[0].ns.idx)}–${pad2(page[page.length - 1].ns.idx)} 镜` : '全片连续镜头', pageW - pad, pageH - footH * 0.5);
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    out.push(cv);
  });
  return out;
}
function ofDrawBadge(ctx, ns, x, y, cellW, cellH) {
  const accent = ACCENT[hashKey(ns.sceneKey || ns.idx) % ACCENT.length];
  const bw = cellW * 0.085, bh = cellH * 0.13;
  ctx.save();
  ctx.fillStyle = accent;
  roundRect(ctx, x + cellW * 0.018, y + cellH * 0.018, bw, bh, bh * 0.26); ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.font = `800 ${Math.round(bh * 0.62)}px ${FONT}`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(pad2(ns.idx), x + cellW * 0.018 + bw / 2, y + cellH * 0.018 + bh / 2 + 1);
  ctx.restore();
}

/* ---------------- 八、生图提示词包 ---------------- */
function sceneCast(ns) {
  const objs = (ns.scene && ns.scene.objects) || [];
  const names = [];
  objs.forEach(o => { if (o && o.type === 'actor' && !o.hidden) names.push(o.name || '人物'); });
  const props = objs.filter(o => o && o.type === 'prop' && o.shape !== 'wall' && !o.hidden).length;
  const walls = objs.filter(o => o && o.shape === 'wall').length;
  return { cast: names, props, walls };
}
/** 单格生图提示词：一条对应一个格子，粘给即梦 / 豆包 / ComfyUI */
export function imagePromptOf(ns, ctx = {}) {
  const size = sizeByKey[ns.sizeKey] || sizeByKey.MS;
  const angle = angleByKey[ns.angleKey] || angleByKey.eye;
  const move = moveByKey[ns.moveKey] || moveByKey.static;
  const { cast, props, walls } = sceneCast(ns);
  const L = [];
  L.push(`【镜 ${pad2(ns.idx)}】${ns.sizeName} · ${ns.angleName} · ${ns.moveName} · ${ns.duration.toFixed(1)} 秒`);
  L.push(`画幅：${ctx.aspect || '16:9'}，单格交付，不要在图里写字、不要宫格、不要边框拼贴。`);
  /* H3 / 时间码分镜导进来的镜头，原文就是最准的那句话（含 @x.y 命中点与镜头规格），
     照抄别改写；只有没有原文时才按字段现拼。 */
  const src = String(ns.prompt || '').trim();
  if (src.length > 30) {
    L.push('原文（照抄，别改写）：' + src.replace(/\s+/g, ' ').slice(0, 700));
  } else {
    L.push(`画面：${ns.desc || ns.title || '（这一镜的画面描述）'}`);
    L.push(`镜头：${size.prompt}；${angle.prompt}；${(move.prompt || ns.moveName)}`);
  }
  if (ns.angleNote) L.push(`机位说明：${ns.angleNote}`);
  if (ns.space) L.push(`画面内空间关系（务必照这个摆位）：${ns.space}`);
  if (ns.action) L.push(`人物动作与情绪：${ns.action}`);
  if (cast.length) L.push(`人物：${cast.slice(0, 6).join('、')}（同一部片里长相/服装/发型不许变）。`);
  if (ns.scene) L.push(`空间：${walls ? walls + ' 面墙' : '开放式'}、${props} 件道具，同场次${ns.sceneKey ? '「' + ns.sceneKey + '」' : ''}前后镜共用同一套空间。`);
  if (ns.dialogue) L.push(`台词：${ns.dialogue}（口型与台词对得上，嘴里不要有多余的字）。`);
  if (ctx.style) L.push(`风格：${ctx.style}`);
  if (ctx.negative) L.push(`负向：${ctx.negative}`);
  return L.join('\n');
}
export function promptPack(list, ctx = {}) {
  const head = [
    `# ${ctx.title || '故事板'} · 生图提示词包`,
    `# 共 ${list.length} 镜 · 版式 ${ctx.layout || '自动'} · 画幅 ${ctx.aspect || '16:9'}`,
    `# 用法：一条一条生成（一条＝一个格子），生成完在导演台故事板/分镜板点「🖼 逐格回填」把图塞回对应镜号，再一键拼宫格。`,
    `# 一致性：同场次的镜头请连人物描述一起复用；不要一次让模型画整张宫格（格子整体比例对不上、字一定会崩）。`,
    '',
  ].join('\n');
  return head + list.map((ns, i) => {
    const p = ctx.pages && ctx.pages[i];
    const pos = p ? `（第 ${p.page + 1} 页 · 第 ${p.cell + 1} 格）` : '';
    return `===== 镜 ${pad2(ns.idx)} ${pos} =====\n${imagePromptOf(ns, ctx)}\n`;
  }).join('\n');
}

/* ---------------- 九、弹窗（分镜板与故事板共用） ---------------- */
export function openGridModal(cfg = {}) {
  const raw = cfg.shots || [];
  if (!raw.length) { toast('一条镜头都没有，先拆镜或加镜', 'warn'); return null; }
  const list = raw.map((s, i) => normShot(s, i));
  const autoPreset = list.length <= 2 ? '1x2' : list.length <= 4 ? '2x2' : list.length <= 6 ? '3x2' : list.length <= 9 ? '3x3' : 'auto';
  const state = {
    /* AI 导演台按「剧情节拍数」算好的宫格数优先，用户仍可在下拉里改 */
    preset: (cfg.preset && PRESETS.some(x => x.key === cfg.preset)) ? cfg.preset : autoPreset,
    quality: 'md',
    mode: 'sheet',           // ★ 默认「整张直出」；'auto'/'scene'/'image' 是逐格兜底
    meta: true, arrows: true, title: true, dark: false,
  };
  const body = `
    <div class="bdm-grid">
      <div class="bdm-grid-side">
        <p class="dim bdm-grid-lead" style="margin-top:0">一张宫格图＝一次生成。按剧情节拍自动排版，镜号 / 景别 / 运镜 / 台词由本地叠上去，格子里不画字，所以永远清晰。</p>
        <div class="bdm-grid-mode">
          <button class="bdm-mode-btn on" data-mode="sheet"><b>🖼 整张直出</b><span>一次画完整张宫格 · 最省事</span></button>
          <button class="bdm-mode-btn" data-mode="auto"><b>🎬 逐格 · 3D 白模</b><span>只画白模走位，不花额度</span></button>
          <button class="bdm-mode-btn" data-mode="aigen"><b>🤖 逐格 · AI 细画</b><span>一格一抽，慢但可单格重画</span></button>
        </div>
        <label class="bdm-grid-row"><span>版式</span>
          <select data-k="preset">${PRESETS.map(p => `<option value="${p.key}" ${p.key === state.preset ? 'selected' : ''}>${p.name}</option>`).join('')}</select></label>
        <label class="bdm-grid-row"><span>每格画质</span>
          <select data-k="quality">${QUALITY.map(q => `<option value="${q.key}" ${q.key === state.quality ? 'selected' : ''}>${q.name}</option>`).join('')}</select></label>
        <div class="bdm-grid-cks">
          <label><input type="checkbox" data-k="meta" checked> 字幕带（镜号/景别/运镜/时长/台词）</label>
          <label><input type="checkbox" data-k="arrows" checked> 运镜箭头（逐格模式生效）</label>
          <label><input type="checkbox" data-k="title" checked> 页头片名 + 页码</label>
          <label><input type="checkbox" data-k="dark"> 深色底</label>
        </div>
        <div class="bdm-grid-btns">
          <button class="btn btn-primary" data-act="go">✨ 一键出宫格</button>
          <button class="btn btn-ghost" data-act="pack">🧾 生图提示词包</button>
          <button class="btn btn-ghost" data-act="fill">🖼 逐格回填</button>
          <button class="btn btn-ghost" data-act="dl" disabled>📥 下载 PNG</button>
        </div>
        <div class="bdm-grid-prog" hidden><i></i><span></span></div>
      </div>
      <div class="bdm-grid-view">
        <div class="bdm-grid-empty">左边点「✨ 一键出宫格」<br><small>整张直出：一次生成 · 一次等待 · 人物前后一致</small></div>
      </div>
    </div>`;
  const m = modal({ title: `🎛 宫格故事板 · ${esc(cfg.title || '')}`, body, wide: true, onClose: cfg.onClose || null });
  const B = m.body;
  const view = B.querySelector('.bdm-grid-view');
  const prog = B.querySelector('.bdm-grid-prog');
  const bar = B.querySelector('.bdm-grid-prog i');
  const ptxt = B.querySelector('.bdm-grid-prog span');
  const dlBtn = B.querySelector('[data-act="dl"]');
  const goBtn = B.querySelector('[data-act="go"]');
  B.querySelectorAll('select[data-k]').forEach(s => s.onchange = () => { state[s.dataset.k] = s.value; });
  B.querySelectorAll('input[data-k]').forEach(c => c.onchange = () => { state[c.dataset.k] = !!c.checked; });
  B.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => {
    state.mode = b.dataset.mode;
    B.querySelectorAll('[data-mode]').forEach(x => x.classList.toggle('on', x === b));
    goBtn.textContent = state.mode === 'sheet' ? '✨ 一键出宫格' : '✨ 出宫格（逐格）';
  });
  let canvases = [], cells = [];

  const optOf = () => {
    const plan = planGrid(list.length, state.preset);
    const q = QUALITY.find(x => x.key === state.quality) || QUALITY[1];
    const [aw, ah] = aspectWH(cfg.aspect);
    return {
      aspect: cfg.aspect || '16:9', cols: plan.cols, rows: plan.rows, per: plan.per,
      cellW: q.cellW, meta: state.meta, arrows: state.arrows, dark: state.dark,
      title: state.title ? (cfg.title || '故事板') : '', aw, ah,
    };
  };

  function el2(html) { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content.firstElementChild; }

  function showCanvases(note) {
    view.innerHTML = '';
    if (note) view.appendChild(el2(`<div class="bdm-grid-warn">${note}</div>`));
    canvases.forEach((cv, i) => {
      const img = document.createElement('img');
      img.src = cv.toDataURL('image/png');
      img.alt = `第 ${i + 1} 页`;
      view.appendChild(img);
    });
    dlBtn.disabled = !canvases.length;
  }

  /* ---- 主路径：一次画完整张宫格 ---- */
  async function buildSheet() {
    const st = window.__bdm;
    const api = st && st.settings && st.settings.imageApi;
    if (!api || !api.url) {
      toast('还没配生图接口：可以先去「设置 → 生图接口」，或直接用「🎬 逐格 · 3D 白模」出图（不花额度）', 'warn');
      return;
    }
    const opt = optOf();
    const plan = planGrid(list.length, state.preset);
    const { w, h } = sheetSizeOf(opt.cellW, opt.aw, opt.ah, plan.cols, plan.rows);
    /* 每页最多画一屏（per 格），超过就分页逐张画 */
    const pages = packPages(list.map((ns, i) => ({ ns, idx: ns.idx, url: null, from: 'none' })), plan.per);

    canvases = [];
    dlBtn.disabled = true;
    prog.hidden = false; bar.style.width = '4%';
    const mod = await import('./ai-director.js');
    try {
      for (let pi = 0; pi < pages.length; pi++) {
        const page = pages[pi];
        ptxt.textContent = `整张直出 · 第 ${pi + 1}/${pages.length} 页（${plan.cols}×${plan.rows} · ${w}×${h}）`;
        const prompt = gridPromptOf(page.map(c => c.ns), {
          cols: plan.cols, rows: plan.rows, title: cfg.title || '',
          style: [cfg.style, cfg.gridStyle].filter(Boolean).join('；'),
          negative: cfg.negative || '',
        });
        const url = await mod.callImageAPI(api, prompt, { size: `${w}x${h}` });
        const im = await loadImg(url);
        if (!im) throw new Error('第 ' + (pi + 1) + ' 页拿到的图读不出来');
        bar.style.width = Math.round((pi + 0.7) / pages.length * 100) + '%';
        /* 叠字幕带：cellW 按「整张图宽 / 列数」反算，切格才不会被拉变形 */
        const o2 = Object.assign({}, opt, {
          cellW: Math.round(im.naturalWidth / plan.cols * 0.98),
          cols: plan.cols, rows: plan.rows, per: plan.per,
          pages: [page],
        });
        const pgs = overlaySheet(im, page, o2);
        canvases = canvases.concat(pgs);
        showCanvases();
      }
      bar.style.width = '100%';
      ptxt.textContent = `${canvases.length} 页 · ${canvases[0].width}×${canvases[0].height} · 整张直出`;
      setTimeout(() => { prog.hidden = true; }, 900);
      toast(`宫格已出：${canvases.length} 页 ✨`, 'ok');
    } catch (e) {
      prog.hidden = true;
      toast('整张直出失败：' + (e && e.message || e) + '　—— 可以换「逐格 · 3D 白模」兜底', 'warn');
    }
  }

  /* ---- 兜底路径：逐格（3D 白模 / AI 逐格） ---- */
  async function buildCells(mode) {
    const opt = optOf();
    dlBtn.disabled = true;
    prog.hidden = false;
    ptxt.textContent = mode === 'aigen' ? 'AI 逐格生图…' : '逐格出白模…';
    cells = await renderStills(list, { ...opt, mode: mode === 'aigen' ? 'image2' : mode, dark: state.dark },
      (d, total, ns) => { bar.style.width = Math.round(d / total * 70) + '%'; ptxt.textContent = `第 ${d}/${total} 镜 · ${ns.title || ns.desc || ''}`.slice(0, 26); });
    ptxt.textContent = '拼图…';
    await sleep(0);
    try { canvases = await composePages(cells, opt); }
    catch (e) { toast('拼图失败：' + (e && e.message || e), 'warn'); prog.hidden = true; return; }
    bar.style.width = '100%';
    ptxt.textContent = `${canvases.length} 页 · ${canvases[0].width}×${canvases[0].height}`;
    setTimeout(() => { prog.hidden = true; }, 700);
    const miss = cells.filter(c => c.from === 'none').length;
    showCanvases(miss ? `还有 ${miss} 格没有画面：点「🎬 逐格 · 3D 白模」让白模占位、或「🖼 逐格回填」把图塞回来。` : '');
  }

  async function buildCellsAI() {
    const st = window.__bdm;
    const api = st && st.settings && st.settings.imageApi;
    if (!api || !api.url) { toast('先到「设置 → 生图接口」配置', 'warn'); return; }
    const opt = optOf();
    prog.hidden = false; bar.style.width = '2%';
    const ctx = { title: cfg.title || '故事板', aspect: cfg.aspect || '16:9', style: cfg.style || '', negative: cfg.negative || '' };
    try {
      const mod = await import('./ai-director.js');
      const shots = cfg.shots || [];
      const attach = (s, i, url) => cfg.onCellArt ? cfg.onCellArt(i, url) : st.attachSketch(s.id, dataURLToBlob(url));
      const r = await mod.generateCellImages(st, shots, api, ctx, pr => {
        bar.style.width = Math.round((pr.done + pr.failed) / Math.max(1, pr.total) * 100) + '%';
        ptxt.textContent = `AI 生图 ${pr.done + pr.failed}/${pr.total} 格 · 失败 ${pr.failed}`;
      }, null, (s, i) => imagePromptOf(list[i] || s, ctx), attach);
      artCache.clear();
      toast(r.done ? `已画好 ${r.done} 格，正在拼宫格` : '一格都没画出来，检查生图接口配置', r.done ? 'ok' : 'warn');
      if (r.done) await buildCells('image'); else prog.hidden = true;
    } catch (err) {
      prog.hidden = true;
      toast('AI 生图失败：' + (err && err.message || err), 'warn');
    }
  }

  goBtn.onclick = () => {
    if (state.mode === 'sheet') return buildSheet();
    if (state.mode === 'aigen') return buildCellsAI();
    return buildCells('auto');
  };
  B.querySelector('[data-act="dl"]').onclick = async () => {
    const base = (cfg.title || '故事板').replace(/[\\/:*?"<>|]/g, '_').slice(0, 28);
    for (let i = 0; i < canvases.length; i++) {
      const blob = await new Promise(res => canvases[i].toBlob(res, 'image/png'));
      if (blob) dlBlob(blob, `${base}-宫格${canvases.length > 1 ? `-${i + 1}of${canvases.length}` : ''}.png`);
      await sleep(320);
    }
    toast(`已下载 ${canvases.length} 页宫格图 📥`, 'ok');
  };
  B.querySelector('[data-act="pack"]').onclick = () => openPackModal(cfg, list, cells, { ...optOf(), preset: state.preset });
  B.querySelector('[data-act="fill"]').onclick = () => openFillModal(cfg, list, () => {
    artCache.clear();
    buildCells('auto');
  });
  return m;
}

/* 生图提示词包 */
function openPackModal(cfg, list, cells, opt) {
  const plan = planGrid(list.length, opt.preset || 'auto');
  const ctx = {
    title: cfg.title || '故事板', aspect: cfg.aspect || '16:9',
    style: cfg.style || '电影感实景、自然光、真实皮肤纹理、浅景深、色调统一',
    negative: cfg.negative || '文字、字幕、水印、logo、多余手指、畸形手、塑料脸、拼贴多格、黑边',
  };
  const body = `
    <p class="dim" style="margin-top:0">一条提示词＝一个格子，适合拿去别的生图工具逐张画、再「🖼 逐格回填」拼回宫格。若想一次出整张，直接用主按钮「✨ 一键出宫格」。</p>
    <div class="bdm-grid-row"><span>风格锁</span><input class="input" data-k="style" value="${esc(ctx.style)}"></div>
    <div class="bdm-grid-row"><span>负向锁</span><input class="input" data-k="negative" value="${esc(ctx.negative)}"></div>
    <textarea class="input bdm-pack" rows="16" spellcheck="false"></textarea>
    <div class="modal-actions">
      <button class="btn btn-ghost" data-act="copy">📋 复制全部</button>
      <button class="btn btn-ghost" data-act="dl">⬇ 下载 .txt</button>
      <div class="spacer"></div>
      <button class="btn btn-primary" data-act="ok">关掉</button>
    </div>`;
  const m = modal({ title: '🧾 生图提示词包', body, wide: true });
  const ta = m.body.querySelector('textarea');
  const refresh = () => {
    ctx.style = m.body.querySelector('[data-k="style"]').value.trim();
    ctx.negative = m.body.querySelector('[data-k="negative"]').value.trim();
    const pages = packPages(cells.map(c => ({ ns: c.ns })), plan.per).map((pg, pi) => pg.map((it, ci) => ({ ...it, page: pi, cell: ci }))).flat();
    ta.value = promptPack(list, { ...ctx, layout: `${plan.cols}×${plan.rows}`, pages });
  };
  m.body.querySelector('[data-k="style"]').oninput = refresh;
  m.body.querySelector('[data-k="negative"]').oninput = refresh;
  refresh();
  m.body.querySelector('[data-act="copy"]').onclick = () => copyText(ta.value).then(ok => toast(ok ? '提示词包已复制' : '复制失败，用下载也行', ok ? 'ok' : 'warn'));
  m.body.querySelector('[data-act="dl"]').onclick = () => {
    const blob = new Blob([ta.value], { type: 'text/plain;charset=utf-8' });
    dlBlob(blob, `${(cfg.title || '故事板').replace(/[\\/:*?"<>|]/g, '_').slice(0, 24)}-生图提示词包.txt`);
    toast('提示词包已下载 ⬇', 'ok');
  };
  m.body.querySelector('[data-act="ok"]').onclick = () => m.close(false);
  return m;
}

/* 逐格回填：AI 出图 / 手绘导出后，一张张塞回对应镜号 */
function openFillModal(cfg, list, onDone) {
  if (typeof cfg.onCellArt !== 'function') { toast('这个入口暂时不能回填图片', 'warn'); return null; }
  const body = `
    <p class="dim" style="margin-top:0">按镜号点格子选图（支持 png/jpg）。回填后会自动重拼一次宫格；故事板里的手绘层会叠在这张图上，不用重画构图箭头。</p>
    <div class="bdm-fill-grid">${list.map((ns, i) => `
      <button class="bdm-fill-cell" data-i="${i}">
        <b>${pad2(ns.idx)}</b><small>${esc((ns.title || ns.desc || '').slice(0, 12))}</small>
        <span>${esc(ns.sizeName)} · ${esc(ns.moveName)}</span>
      </button>`).join('')}</div>
    <input type="file" accept="image/*" id="bdmFillFile" hidden>
    <div class="modal-actions"><div class="spacer"></div><button class="btn btn-primary" data-act="ok">完成</button></div>`;
  const m = modal({ title: '🖼 逐格回填', body, wide: true });
  const file = m.body.querySelector('#bdmFillFile');
  let target = 0;
  m.body.querySelectorAll('.bdm-fill-cell').forEach(b => b.onclick = () => {
    target = +b.dataset.i;
    file.value = '';
    file.click();
  });
  file.onchange = async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    const url = await compressToDataURL(f, 1280);
    if (!url) { toast('这张图读不出来，换一张试试', 'warn'); return; }
    const btn = m.body.querySelector(`.bdm-fill-cell[data-i="${target}"]`);
    if (btn) { btn.style.backgroundImage = `url(${url})`; btn.classList.add('has'); }
    /* 消费方负责落库，两边都写「手绘/格子稿」这一槽：分镜板 = sketch（IndexedDB key），
       故事板 = shot.sketch（dataURL 直接进画布存档）。返回的 ref 只用来当场重拼时不拿旧图。 */
    const ret = await cfg.onCellArt(target, url);
    const ref = ret && (ret.ref || ret);
    if (typeof ref === 'string') list[target].sketchRef = ref;
    /* 落库的成功提示交给消费方（store._notify），这里不再叠一条 */
  };
  m.body.querySelector('[data-act="ok"]').onclick = () => { m.close(false); if (onDone) onDone(); };
  return m;
}

async function compressToDataURL(file, maxSide) {
  const url = await blobToDataURL(file);
  if (!url) return null;
  const im = await loadImg(url);
  if (!im) return null;
  const sc = Math.min(1, maxSide / Math.max(im.naturalWidth, im.naturalHeight));
  const cv = document.createElement('canvas');
  cv.width = Math.round(im.naturalWidth * sc); cv.height = Math.round(im.naturalHeight * sc);
  cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
  return cv.toDataURL('image/jpeg', 0.88);
}

/* ---------------- 九、暴露 ---------------- */
/* 故事板（classic 脚本）没有 ESM，选项表也走 window 拿 */
const OPTS = {
  sizes: SHOT_SIZES.map(s => ({ key: s.key, name: s.name })),
  angles: ANGLES.map(a => ({ key: a.key, name: a.name })),
  moves: CAMERA_MOVES.map(m => ({ key: m.key, name: m.name })),
};
const nameOf = (arr, key, dft) => (arr.find(x => x.key === key) || {}).name || dft;

window.MNGRID = {
  normShot, planGrid, packPages, renderStills, composePages,
  openGridModal, imagePromptOf, promptPack, compressToDataURL,
  dataURLToBlob, blobToDataURL,
  PRESETS, QUALITY, OPTS,
  sizeName: k => nameOf(OPTS.sizes, k, '中景'),
  angleName: k => nameOf(OPTS.angles, k, '平视'),
  moveName: k => nameOf(OPTS.moves, k, '固定镜头'),
};
