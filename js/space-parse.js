/* ============================================================
 * 白日梦导演台 · 空间解析器（v1.26.0）
 * ------------------------------------------------------------
 * 为什么要有这一层：
 *   以前的「AI 搭景」只会按「客厅/卧室/街道」关键词套一张写死的房型表，
 *   人物按人数傻瓜式左右排开 —— 剧本里明明写了「圆桌居中、高背椅贴北墙、
 *   甲坐主位、乙立甲右肩后方半步、丙从右侧门口走进来」，搭出来却是一间客厅、
 *   一堆没有名字的「人物」。所以宫格图里四个人长一样、站位全错、也预演不了走位。
 *
 * 这一层只做一件事：把「叙事文字」翻译成「一台真实可拍的三维布景」。
 *   入口 parseSpace(data) → SpaceModel
 *   SpaceModel = {
 *     room:     { key, name, w, d, h }              房间（米，x 向右 / y 向下 / 原点在左上）
 *     walls:    [{ x1,y1,x2,y2,h }]                 墙（扶着房间边线，中间可留门洞）
 *     props:    [{ id,name,kind,x,y,w,d,h,rot }]    道具（含圆桌 / 主位椅 / 绣墩…）
 *     persons:  [{ id,name,anchor,x,y,rot,pose,path }]  人物（锚点解析后的真实坐标）
 *     camera:   { x,y,rot,h,aim }                   默认机位（坐姿齐眼 / 站姿齐眼…）
 *     standIn:  [{ name,x,y,rot }]                  站位标（for 站位基准图）
 *   }
 *
 * 两条铁律（踩过的坑）：
 *   1) 道具 x/y 是「未旋转本地框的左上角」，不是中心点 —— 算距离一律用 propCenter()。
 *      圆桌半径 1.4m 时按左上角算，托盘会被放到桌布外面去。
 *   2) rot：0=朝画面右(+x)、90=朝画面下(+y)、180=朝左、270=朝上。朝向某人 = atan2(dy,dx)。
 * ============================================================ */

const DEG = Math.PI / 180;
/* 浏览器里走 window.MN_PROP_KINDS；Node 测试时没有 window，给个空壳，别让整条链路崩 */
const W = (typeof window !== 'undefined') ? window : (globalThis.__BDM_NS || (globalThis.__BDM_NS = {}));

/* ---------------- 一、道具/家具体量 ---------------- */
/* 这些是「剧本里常见、但道具库没有」的家具，给一套默认体量。
   已有 MN_PROP_KINDS 的先查它，查不到才用这里的兜底。 */
const FURN = {
  roundTable: { kind: 'table', name: '圆桌', w: 2.8, d: 2.8, h: 0.75, round: true, seats: 'ring' },
  squareTable: { kind: 'table', name: '方桌', w: 1.6, d: 1.6, h: 0.75 },
  longTable: { kind: 'table', name: '长桌', w: 2.4, d: 0.9, h: 0.75 },
  desk: { kind: 'desk', name: '办公桌', w: 1.6, d: 0.8, h: 0.75 },
  counter: { kind: 'counter', name: '吧台', w: 2.2, d: 0.65, h: 1.05 },
  highChair: { kind: 'chair', name: '主位高背椅', w: 0.62, d: 0.6, h: 1.35 },
  stool: { kind: 'chair', name: '绣墩', w: 0.44, d: 0.44, h: 0.48, round: true },
  bench: { kind: 'bench', name: '长凳', w: 1.5, d: 0.42, h: 0.45 },
  bed: { kind: 'bed', name: '床', w: 1.6, d: 2.0, h: 0.8 },
  sofa: { kind: 'sofa', name: '沙发', w: 2.0, d: 0.85, h: 0.82 },
  cabinet: { kind: 'cabinet', name: '柜子', w: 1.2, d: 0.55, h: 2.0 },
  shelf: { kind: 'shelf', name: '书架', w: 0.9, d: 0.32, h: 1.9 },
  door: { kind: 'door', name: '门', w: 1.0, d: 0.15, h: 2.1 },
  window: { kind: 'window', name: '格窗', w: 1.5, d: 0.15, h: 1.4 },
  curtain: { kind: 'wall', name: '绢帘', w: 1.4, d: 0.06, h: 2.2 },
  lantern: { kind: 'lamp', name: '纸灯笼', w: 0.34, d: 0.34, h: 1.5 },
  screen: { kind: 'wall', name: '屏风', w: 1.6, d: 0.12, h: 1.8 },
  plant: { kind: 'plant', name: '盆栽', w: 0.5, d: 0.5, h: 0.82 },
};

const ROOM_KINDS = [
  { key: 'private-room', name: '雅阁包间', w: 6.4, d: 5.6, h: 3.2, re: /包间|雅阁|包厢|茶室|雅间|厢房|画舫|阁|暖阁|内室/ },
  { key: 'ancient-room', name: '古建厅堂', w: 7.2, d: 6.0, h: 3.4, re: /厅堂|正堂|大殿|堂屋|庭院|院中|府|宅|宫殿|客栈|酒肆|驿|兵器架|帷幔|屏风/ },
  { key: 'living', name: '客厅', w: 6.0, d: 4.6, h: 2.9, re: /客厅|沙发|起居|电视墙|公寓/ },
  { key: 'bedroom', name: '卧室', w: 5.0, d: 4.2, h: 2.8, re: /卧室|床|寝室|主卧/ },
  { key: 'office', name: '办公室', w: 6.6, d: 4.8, h: 2.9, re: /办公|工位|公司|写字楼/ },
  { key: 'meeting', name: '会议室', w: 6.6, d: 4.6, h: 2.9, re: /会议室|谈判|董事|签约/ },
  { key: 'shop', name: '店铺', w: 6.0, d: 4.6, h: 3.0, re: /便利店|超市|柜台|店铺|咖啡|吧台|药房|小卖部|货架|收银/ },
  { key: 'dining', name: '餐厅', w: 6.0, d: 4.6, h: 2.9, re: /餐厅|饭桌|餐桌|馆子|饭店|食堂/ },
  { key: 'hall', name: '走廊', w: 7.0, d: 2.6, h: 2.7, re: /走廊|过道|楼道|门厅|走廊|廊/ },
  { key: 'void', name: '空场', w: 8.0, d: 6.4, h: 3.0, re: /街道|马路|巷|城外|野外|广场|院子|桃林|树林|山|湖|沙滩|荒野/ },
];

/* 人物占位：默认一个标准成年人的占地 */
const P_FP = 0.62;
/* 场景库体型预设：解析时先把「小孩/胖/瘦」写进人物，白模和 3D 才能共用一套身材 */
function bodyBuildOf(text) {
  const t = String(text || '');
  if (/小孩|幼童|少年|童儿|孩童/.test(t)) return '小孩';
  if (/魁梧|壮汉|肥胖|胖大|敦实|膀大腰圆/.test(t)) return '胖';
  if (/清瘦|消瘦|瘦削|瘦弱|纤细|身形偏瘦/.test(t)) return '瘦';
  return '标准';
}

/* ---------------- 二、小工具 ---------------- */
const clamp = (v, a, b) => Math.min(b, Math.max(a, isFinite(+v) ? +v : a));
/** 道具中心点（x/y 是左上角！） */
function propCenter(p) {
  const w = Math.abs(+p.w || 1), d = Math.abs(+p.d || 1);
  return { x: (+p.x || 0) + w / 2, y: (+p.y || 0) + d / 2 };
}
function propRadius(p) {
  const w = Math.abs(+p.w || 1), d = Math.abs(+p.d || 1);
  return Math.hypot(w, d) / 2;
}
/** 把「中心点 + 尺寸」写成道具的 x/y（左上角），并兜到房间里 */
function placeProp(p, cx, cy, room) {
  const w = Math.abs(+p.w || 1), d = Math.abs(+p.d || 1);
  let x = cx - w / 2, y = cy - d / 2;
  if (room) {
    x = clamp(x, room.x + 0.12, room.x + room.w - w - 0.12);
    y = clamp(y, room.y + 0.12, room.y + room.d - d - 0.12);
  }
  p.x = +x.toFixed(2); p.y = +y.toFixed(2);
  return p;
}
/** 朝向（从 a 点看 b 点，按 0=+x / 90=+y 的旋向） */
function facing(a, b) {
  const ax = +a.x || 0, ay = +a.y || 0, bx = +b.x || 0, by = +b.y || 0;
  const d = Math.atan2(by - ay, bx - ax) / DEG;
  return isFinite(d) ? ((d % 360) + 360) % 360 : 90;
}
/** 把一个点沿某方向推出半径 r（用于「站在桌沿前」「椅子右后方半步」） */
function pushOut(from, dirDeg, r) {
  return { x: from.x + Math.cos(dirDeg * DEG) * r, y: from.y + Math.sin(dirDeg * DEG) * r };
}

/* ---------------- 三、文字解析：房间 ---------------- */
/* 方位词统一成角度：0=东(+x 右) 90=南(+y 下) 180=西(-x 左) 270=北(-y 上)
   剧本里的「北墙」对应画面远端、「南墙」对应近端（机位这一侧） */
const DIR_WORD = [
  [/北墙|北面|后方墙|背景墙|尽头墙|深处/, 270],
  [/南墙|前墙|近端/, 90],
  [/东墙|右墙/, 0],
  [/西墙|左墙/, 180],
  [/北|上方|里侧|远端/, 270],
  [/南|下方|近侧|门口|门口侧/, 90],
  [/东|右侧|右手边/, 0],
  [/西|左侧|左手边/, 180],
];
function dirOf(text, dft) {
  for (const [re, d] of DIR_WORD) if (re.test(text)) return d;
  return dft == null ? 270 : dft;
}

/* 圆桌尺寸：「居中漆红圆桌」「大圆桌」「一张小圆桌」 */
function roundTableSize(text) {
  if (/大圆桌|巨.{0,3}桌|长圆桌/.test(text)) return 3.4;
  if (/小圆桌|小几/.test(text)) return 1.8;
  return 2.8;
}
/* 椅子／绣墩数量：「四周五只绣墩」 */
function countNear(text, re, dft) {
  const CN = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const m = text.match(re);
  if (!m) return dft;
  const n = m[1];
  return clamp((CN[n] || +n) || dft, 1, 12);
}

/* ---------------- 四、人物名单 ---------------- */
/* 从 @图1 周砚初｜@图2 谢宁（蒙面）｜… 里拿人名 + 括号里的外貌提示 */
const BAD_NAME = /^(图\d*|资产|角色|人物|场景|站位|参考|道具|四色|主位|版|正面|空镜|镜头|画面|名字|服饰|服装|风格|设定)$/;
function stripParen(s) {
  const inner = [];
  const out = String(s || '').replace(/[（(]([^）)]*)[）)]/g, (m, g) => { inner.push(g.trim()); return ''; }).trim();
  return { name: out, note: inner.join('、') };
}
export function castFromText(text) {
  const s = String(text || '');
  const out = [];
  /* 资产行里还有「@图5 场景」「@图6 酒具托盘」「@图7 站位参考图」——这些不是人物，
     先按资产性质滤掉，再按名字长度和指名频次收人。 */
  const STOP_TAIL = /^(身体|机位|镜头|画面|双手|视线|重心|台面|桌面|桌上|起身|抬头|低头|走进|走入|立在|坐在|站在|一个|两个|四人|众人)/;
  const NOT_PERSON = /场景|地点|环境|雅阁|包间|包厢|府邸|街道|房间|屋|楼|阁|厅|堂|院|走廊|道具|酒具|托盘|酒壶|酒杯|壶|杯|盘|剑|刀|门|窗|灯|桌|椅|墩|案|屏|帐|帘|图|标|参考|彼岸|屋外|门外|窗外/;
  const add = (raw, note) => {
    const p2 = stripParen(raw);
    const name = (p2.name || '').replace(/^[\s·・,，、|｜]+|[\s·・]+$/g, '').trim().slice(0, 8);
    if (!name || name.length < 2 || name.length > 4) return;
    if (!/^[\u4e00-\u9fa5]{2,4}$/.test(name)) return;
    if (BAD_NAME.test(name) || NOT_PERSON.test(name)) return;
    if (/^\d+$/.test(name)) return;
    /* 「四」这种纯数字量词不是人名 */
    if (/^[两二三四五六七八九十百]$/.test(name)) return;
    if (out.some(o => o.name === name)) return;
    out.push({ name, note: [p2.note, note].filter(Boolean).join('、'), from: 'name' });
  };
  /* ① 资产行：只取「@图N 名字」——N 必须紧贴、名字是 2-4 字纯中文、且后面不是「·」（那是场景名）。
     以前用 [^\s｜|@] 一路吃到空白，于是「@图5 倚澜坊雅阁·夜内风月楼四楼包间」整段被当成一个人名，
     同一批噪声名还会挤掉真正的人。 */
  const assetSeg = s.split(/【资产】/)[1];
  if (assetSeg) {
    const head = assetSeg.split(/【[^】]+】/)[0];
    const re = /@图\s*(\d+)\s*[｜|:：]?\s*([\u4e00-\u9fa5]{2,4})(?=[（(｜|\s\]]|$)/g;
    let m;
    /* 只取真正的「人」：包间 / 托盘 / 参考图这些资产名照样能匹配上正则，要靠名字本身挡掉 */
    while ((m = re.exec(head))) {
      const nm = m[2];
      if (NOT_PERSON.test(nm) || out.some(o => o.name === nm)) continue;
      out.push({ name: nm, note: '', from: 'asset' });
    }
  }
  /* ② 全局锚点段：只在资产行一个名字都没认出来时才用它 */
  const anchorSeg = (s.split(/【全局锚点】/)[1] || '').split(/【[^】]+】/)[0];
  if (!out.length) (anchorSeg.match(/[\u4e00-\u9fa5]{2,4}(?=坐|立|站|跪|靠|伏|趴|仰|端|走|入)/g) || []).forEach(add);
  /* ③ 站位基准段 */
  if (!out.length) {
    const standSeg = (s.split(/【站位基准/)[1] || '').split(/【[^】]+】/)[0];
    (standSeg.match(/[\u4e00-\u9fa5]{2,4}(?=立|坐|站)/g) || []).forEach(add);
  }
  /* ④⑤ 只在「资产行没认全」时才跑。
     资产行「@图1 周砚初｜@图2 谢宁｜…」一出现，角色表就是权威答案，
     后面这两条启发式只会往名单里灌噪声 —— 实测「暗调权谋 / 物理来源 / 完全一致 / 为准」
     全是从「整体暖烛暗调权谋：」这种冒号结构吞进来的；「开口 / 视线」那组还会把
     「蒙面、缓缓、小心、说话期间」当成名字。 */
  if (out.length < 2) {
    /* ④ 台词前缀「柳寒：」（要求冒号前不是四字以上修饰语，且该词在全文反复出现） */
    const cnt = {};
    (s.match(/[\u4e00-\u9fa5]{2,3}(?=\s*[:：])/g) || []).forEach(t => { cnt[t] = (cnt[t] || 0) + 1; });
    Object.entries(cnt).forEach(([n, c]) => { if (c >= 2) add(n); });
    /* ⑤ 「X 开口」「X 视线」这类高频指代，至少出现 3 次才算人 */
    const freq = {};
    (s.match(/[\u4e00-\u9fa5]{2,3}(?=开口|说|问|答|抬头|低头|视线|抬眼|垂眼|起身|行礼|转身|伸手)/g) || [])
      .forEach(t => { if (!BAD_NAME.test(t) && !NOT_PERSON.test(t) && !STOP_TAIL.test(t)) freq[t] = (freq[t] || 0) + 1; });
    Object.entries(freq).sort((a, b) => b[1] - a[1]).forEach(([n, c]) => { if (c >= 3) add(n); });
  }
  return out.slice(0, 8);
}

/* ---------------- 五、房间模板（无剧本信息时的兜底） ---------------- */
function roomOf(text) {
  for (const r of ROOM_KINDS) if (r.re.test(text)) return r;
  return ROOM_KINDS[0];
}

/* ---------------- 六、布景构建 ---------------- */
/** 布景：房间四方墙 + 门洞 + 圆桌/长桌 + 座位 */
function buildSet(kind, text, opts = {}) {
  const roomKey = opts.room;
  const roomName = roomKey ? roomKey.name : '场景';
  /* x/y 是房间左上角的**地图坐标**（不是本地坐标），w/d 是尺寸 */
  const room = { key: roomKey ? roomKey.key : 'scene', name: roomName, x: 0, y: 0, w: roomKey ? roomKey.w : 6.4, d: roomKey ? roomKey.d : 5.6, h: roomKey ? roomKey.h : 3.2 };
  const props = [];
  const walls = [];
  const doors = [];      // 门洞（在墙上的缺口，用于「柳寒从门进来」）
  let seq = 0;
  const uid = s => s + (seq++).toString(36) + Math.random().toString(36).slice(2, 4).toUpperCase();

  const addProp = (def, cx, cy, rot, extra) => {
    const K = W.MN_PROP_KINDS || {};
    const base = FURN[def.furn] || {};
    const inLib = K[base.kind] || {};
    const w = +def.w || +base.w || +inLib.w || 1.2;
    const d = +def.d || +base.d || +inLib.d || 0.8;
    const h = +def.h || +base.h || +inLib.h || 0.9;
    const p = {
      id: uid('p'), name: def.name || base.name || '道具', kind: base.kind || 'block',
      w, d, h, rot: ((+rot || 0) % 360 + 360) % 360, color: '', hidden: false,
      __roomKind: kind, __furn: def.furn || '', __round: !!base.round,
    };
    placeProp(p, cx, cy, room);
    Object.assign(p, extra || {});
    props.push(p);
    return p;
  };

  const hasRound = /圆桌/.test(text);
  const hasLong = /长桌|条案|长几/.test(text);
  const hasDesk = /办公桌|电脑桌|工位/.test(text);
  const hasCounter = /吧台|柜台|收银台/.test(text);

  /* 桌子：默认居中，可以「桌子靠北墙 / 偏左」 */
  const tableCX = room.x + room.w / 2 + (opts.tableDX || 0);
  const tableCY = room.y + room.d * 0.52 + (opts.tableDY || 0);
  let table = null;
  if (hasRound || (!hasLong && !hasDesk && !hasCounter)) {
    const R = roundTableSize(text);
    table = addProp({ furn: 'roundTable', name: '圆桌', w: R, d: R, h: 0.76 }, tableCX, tableCY, 0, { __seats: 8 });
  } else if (hasLong) {
    table = addProp({ furn: 'longTable', name: '长桌', w: 2.6, d: 1.0 }, tableCX, tableCY, 0, { __seats: 6 });
  } else if (hasDesk) {
    /* 以前 office/工位剧本只认了关键词、却没造桌子，table 一直是 null，
       parseSpace 摆人的时候直接读 table.w 崩溃（「趴在柜台上」也踩同一个坑）。 */
    table = addProp({ furn: 'desk', name: '办公桌', w: 1.6, d: 0.8, h: 0.75 }, tableCX, tableCY, 0, { __seats: 4 });
  }
  if (hasCounter) {
    const counter = addProp({ furn: 'counter', name: '吧台', w: 2.4, d: 0.65 }, room.x + 1.6, room.y + 0.7, 0);
    if (!table) table = counter;
  }

  /* 主位高背椅：贴「北墙」正对镜头（剧本原话：高背椅贴北墙正对镜头） */
  let heroChair = null;
  if (/高背椅|主位椅|主位|上首|太师椅|首座/.test(text)) {
    /* ⚠ 道具库的椅子是「局部 +z 为正面」，靠背在局部 -z。
       房间北墙在 -y、-z，所以主位椅在北墙边要 rot=0：靠背朝北、人朝南面对圆桌。
       之前写 270 会把靠背转到人物侧面/前面，第 9 镜正中就是一块白板挡住主体。 */
    /* 椅子往北墙再贴 0.3m、椅背压到 1.22m：
       原来椅子中心跟人只差 0.05m，1.42m 的椅背正好比坐姿头顶（约 1.44m）还高一点，
       机位正对着拍时整个椅背横在主体前面，人只剩头顶露出来。
       贴墙 + 压低 + rot=0 之后，椅背落在人背后，坐着的人完整可读。 */
    heroChair = addProp({ furn: 'highChair', name: '主位高背椅', w: 0.66, d: 0.66, h: 1.22 },
      tableCX, room.y + 0.55, 0, { __hero: true, __seatH: 0.48 });
  }
  /* 绣墩 / 椅子：围着桌子均匀摆，数量按「四周五只绣墩」读 */
  const stoolN = /绣墩|圆鼓凳|鼓凳|凳/.test(text) ? countNear(text, /(?:四周|围)[^\d一两二三四五六七八九十]{0,4}([\d一两二三四五六七八九十]+)\s*[只个把张]/, 5) : 0;
  const chairN = /椅子|座椅|坐椅/.test(text) ? countNear(text, /([\d一两二三四五六七八九十]+)\s*[把张只]\s*(?:椅|坐)/, 2) : 0;
  const seatProps = [];
  const ringSeats = (n, furn, rMul) => {
    const R = table ? Math.max(table.w, table.d) / 2 : 1.4;
    /* 主位高背椅已经占了「正北」那个点，绣墩从北侧偏一点开始摆，不然第一只Directly 压在主位上 */
    const start = heroChair ? -90 + (360 / Math.max(3, n)) * 0.5 : -90;
    for (let i = 0; i < n; i++) {
      const a = start + i * (360 / Math.max(3, n));
      const rr = R + 0.55 * (rMul || 1);
      const cx = (table ? propCenter(table).x : tableCX) + Math.cos(a * DEG) * rr;
      const cy = (table ? propCenter(table).y : tableCY) + Math.sin(a * DEG) * rr;
      seatProps.push(addProp({ furn, name: furn === 'stool' ? '绣墩' : '椅子' }, cx, cy, ((a + 90) % 360 + 360) % 360, { __seatOf: table ? table.id : null }));
    }
  };
  if (stoolN) ringSeats(stoolN, 'stool');
  else if (chairN > 2) ringSeats(chairN, 'stool');
  else if (table && chairN) {
    seatProps.push(addProp({ furn: 'stool', name: '椅子' }, tableCX - 0.95, tableCY + 0.05, 0));
    seatProps.push(addProp({ furn: 'stool', name: '椅子' }, tableCX + 0.95, tableCY + 0.05, 180));
  }

  /* 门窗：门在「右侧」或「门口」那侧；格窗在后墙 */
  const doorSide = /门洞|门口|推门|走进|走入|进门|闪进|门被推/.test(text) ? (/右/.test(text) ? 0 : 180) : 90;
  const doorW = 1.1;
  addProp({ furn: 'door', name: '门', w: doorW, d: 0.16, h: 2.15 }, doorSide === 0 ? room.x + room.w : room.x, room.y + room.d * 0.5, doorSide === 0 ? 90 : 90);
  doors.push({
    side: doorSide, w: doorW,
    name: doorSide === 0 ? '右侧' : doorSide === 180 ? '左侧' : doorSide === 270 ? '北墙' : '南侧',
    cx: doorSide === 0 ? room.x + room.w - doorW / 2 - 0.1 : room.x + room.w * 0.35, cy: room.y + room.d * 0.5,
  });
  if (/格窗|窗/.test(text)) {
    addProp({ furn: 'window', name: '格窗', w: 1.8, d: 0.16, h: 1.5 }, room.x + room.w * 0.5, room.y + 0.12, 0);
  }
  /* 其它台词里点到的大件陈设 */
  if (/屏风/.test(text)) addProp({ furn: 'screen', name: '屏风', w: 1.7, d: 0.12, h: 1.8 }, room.x + room.w - 0.9, room.y + room.d - 1.0, 270);
  if (/书架|书柜/.test(text)) addProp({ furn: 'shelf', name: '书架' }, room.x + 0.55, room.y + 0.3, 0);
  if (/沙发/.test(text)) addProp({ furn: 'sofa', name: '沙发' }, room.x + room.w / 2, room.y + 0.75, 90);
  if (/床/.test(text)) addProp({ furn: 'bed', name: '床' }, room.x + room.w * 0.7, room.y + 1.4, 0);
  if (/盆栽|花盆|绿植/.test(text)) addProp({ furn: 'plant', name: '盆栽' }, room.x + room.w - 0.5, room.y + room.d - 0.5, 0);
  /* 灯：至少一盏主光。
     ⚠ 以前把灯笼按 1.5m 间隔横排在圆桌正上方（房间中轴线上），
     白模的 lamp 是「1.7m 高的落地灯杆」，于是四根杆子就立在房间正中间，
     任何从房间中心出发的机位都被挡掉半个画面 —— 实测第 2 镜画面左侧那堵"墙"就是它。
     现在一律贴四角/贴墙摆，房间里侧永远留给机位。 */
  const lamps = (text.match(/灯笼|吊灯|油灯|纸灯笼/g) || []).length;
  const lampN = clamp(lamps || 1, 1, 4);
  const lampSpots = [
    { x: room.x + 0.5, y: room.y + 0.5 },
    { x: room.x + room.w - 0.5, y: room.y + 0.5 },
    { x: room.x + 0.5, y: room.y + room.d - 0.5 },
    { x: room.x + room.w - 0.5, y: room.y + room.d - 0.5 },
  ];
  for (let i = 0; i < lampN; i++) {
    const sp = lampSpots[i % lampSpots.length];
    addProp({ furn: 'lantern', name: '纸灯笼', w: 0.3, d: 0.3, h: 1.7 },
      sp.x, sp.y, 0, { __lamp: true });
  }

  /* 墙：方言「四方墙」，北墙（y 小）与东西墙都砌，南侧留开口给机位 */
  walls.push({ x1: room.x, y1: room.y, x2: room.x + room.w, y2: room.y, h: room.h, name: '北墙', holes: [] });
  walls.push({ x1: room.x, y1: room.y, x2: room.x, y2: room.y + room.d, h: room.h, name: '西墙', holes: [] });
  walls.push({ x1: room.x + room.w, y1: room.y, x2: room.x + room.w, y2: room.y + room.d, h: room.h, name: '东墙', holes: [] });
  /* 东墙上的门洞：门在右侧那面墙时，墙上留缺口。
     ⚠ holes[].t 是「沿墙的比例 0~1」，holes[].w 是「米」——
     以前写成 at/y0/y1，导演台根本读不到，门就变成一面实墙把人物堵在屋里。 */
  if (doorSide === 0) {
    const wl = walls[walls.length - 1];
    wl.holes = [{ t: 0.5, w: doorW + 0.2 }];
  }

  return { room, props, walls, doors, table, heroChair, seatProps };
}

/* ---------------- 七、锚点 → 坐标 ---------------- */
/* 剧本写站位的几种说法：
 *   ① 依附：「X 坐主位」「X 立于 Y 右肩后方半步」          → 相对家具/相对人
 *   ② 方位：「X 立在圆桌对侧的桌沿前」「X 坐其左侧」
 *   ③ 进出：「X 从右侧门口走入」                          → 门洞起点的走位
 *   ④ 座次：「X 坐左侧绣墩」                              → 找最近的座位
 * 解析顺序：相对人 > 相对桌椅 > 座位 > 房间方位。
 */
function normAnchorText(t) {
  return String(t || '').replace(/\s+/g, '');
}

const POSE_SIT = /坐|落座|坐下|入座|就坐/;
const POSE_STAND = /立|站|跪|靠|伏|趴|蹲|倚/;

/** 半步 / 一步 / 一臂 这类模糊量词 → 米 */
function distOf(t) {
  if (/半步/.test(t)) return 0.42;
  if (/一臂/.test(t)) return 0.7;
  if (/两步/.test(t)) return 1.1;
  if (/一步/.test(t)) return 0.6;
  if (/贴身|紧挨/.test(t)) return 0.25;
  return 0.6;
}

/** 一个人该站哪：返回 { x, y, rot, pose, on, viaDoor } */
function resolveAnchor(who, text, set, ctx) {
  const t = normAnchorText(text);
  const C = propCenter;
  const table = set.table;
  const room = set.room;
  const build = who.build || bodyBuildOf(t);
  const out = {
    name: who.name, pose: '站立', rot: 90, x: room.x + room.w / 2, y: room.y + room.d * 0.6,
    on: '', viaDoor: false, note: '',
    build, buildName: build, face: 1, faceDir: 0,
  };

  /* ---- ① 主位椅 / 主位 ---- */
  if (set.heroChair && /坐主位|主位|上首|首座|坐高背椅|高背椅/.test(t) && POSE_SIT.test(t)) {
    const c = C(set.heroChair);
    out.x = c.x; out.y = c.y + 0.05; out.pose = '坐下'; out.on = '主位高背椅';
    out.rot = facing({ x: c.x, y: c.y }, C(table));          // 面对桌子
    out.seatH = set.heroChair.__seatH || 0.48;
    out.hero = true;
    return out;
  }

  /* ---- ④ 座位：坐左侧/右手边的绣墩 ---- */
  if (POSE_SIT.test(t) && set.seatProps.length) {
    /* 剧本写「坐其左侧」= 那个人的左手边 = 观众看到的左 = -x；
       「右手边」= 观众看到的右 = +x。跟「右肩后方」同一套读法。 */
    const side = /左手|左侧|左首/.test(t) ? -1 : /右手|右侧|右首/.test(t) ? 1 : 0;
    /* 主位在桌子北侧（y 小）；角色坐主位「自己的左/右手」= 观众视角的右/左 */
    const base = set.heroChair ? C(set.heroChair) : { x: C(table).x, y: C(table).y - table.d / 2 - 0.6 };
    let best = null, bestD = Infinity;
    for (const sp of set.seatProps) {
      const c = C(sp);
      const rel = c.x - base.x;
      const score = (side ? (rel * side > 0 ? 0 : 2) : 1) + Math.abs(rel) * 0.2;
      if (score < bestD) { bestD = score; best = sp; }
    }
    if (best) {
      const c = C(best);
      out.x = c.x; out.y = c.y; out.pose = '坐下'; out.on = best.name;
      out.rot = table ? facing(c, C(table)) : 90;
      out.seatH = 0.46;
      return out;
    }
  }

  /* ---- ② 相对另一个人：「立于X右肩后方半步」「站在X身后」 ---- */
  for (const other of ctx.placed || []) {
    if (other === who.name) continue;
    const re = new RegExp(other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (!re.test(t)) continue;
    const at = t.search(re);
    /* 只在「这个人的名字 + 方位词」这一段里判断，避免别的名字抢 */
    const seg = t.slice(at + other.length, at + other.length + 16);
    if (!/肩|后|身侧|旁|侧|左|右/.test(seg)) continue;
    /* ctx.persons 存的是「名字 → 锚文字」；要找的是「已经落地的坐标」，
       解析顺序按名单走，所以前面的人一定已经在 ctx.map 里。 */
    const src = (ctx.map || {})[other];
    if (!src || !isFinite(+src.x) || !isFinite(+src.y)) continue;
    /* 「右肩后方」的读法（观众视角，机位在 +y 一侧）：
     *   右 = 观众看到他的右边 = +x；后 = 在他身后、离镜头更近 = +y（后墙在 -y）。
     * 以前写成「右=-x、后=-y」，结果谢宁被摆到主位椅子左边贴墙，整场戏在他背后演。 */
    let dx = 0, dy = 0;
    if (/右/.test(seg)) dx = 1; else if (/左/.test(seg)) dx = -1;
    if (/后/.test(seg)) dy = 1; else if (/前/.test(seg)) dy = -1;
    if (!dx && !dy) { dx = 1; dy = 1; }
    const d = distOf(seg);
    out.x = src.x + dx * d * (dx && dy ? 0.85 : 1);
    out.y = src.y + dy * d * (dx && dy ? 0.85 : 1);
    out.pose = src.pose === '坐下' && !/后/.test(seg) ? '站立' : '站立';
    out.on = '站在' + other + (/后/.test(seg) ? '身后' : '身侧');
    out.rot = table ? facing(out, C(table)) : 90;
    return out;
  }

  /* ---- ③ 从门口走入（带起点走位） ---- */
  const door = set.doors[0];
  if (door && /门|走入|走进|进门|进来|闪进|迈进/.test(t)) {
    const c = C(table);
    /* 门在主光那一侧，走进来停在「近门的桌沿前」 */
    const fromDoor = { x: door.side === 0 ? room.x + room.w - 0.55 : room.x + 0.55, y: room.y + room.d * 0.62 };
    const rTable = Math.max(table.w, table.d) / 2;
    const stop = door.side === 0
      ? { x: c.x + rTable + 0.55, y: c.y + 0.15 }
      : { x: c.x - rTable - 0.55, y: c.y + 0.15 };
    out.path = [{ x: +fromDoor.x.toFixed(2), y: +fromDoor.y.toFixed(2) }, { x: +stop.x.toFixed(2), y: +stop.y.toFixed(2) }];
    out.x = stop.x; out.y = stop.y; out.pose = '站立'; out.viaDoor = true;
    out.on = '从门口走到桌沿前';
    out.rot = facing(stop, c);
    return out;
  }

  /* ---- ② 相对桌子：「立在桌沿前」「圆桌对侧的桌沿前」 ---- */
  if (table && /桌|圆桌/.test(t)) {
    const c = C(table);
    const rTable = Math.max(table.w, table.d) / 2;
    const side = /对侧|对面|远侧/.test(t) ? (c.y < room.y + room.d / 2 ? 1 : -1) : (/右|东/.test(t) ? 1 : /左|西/.test(t) ? -1 : 0);
    if (side === 1) { out.x = c.x + rTable + 0.5; out.y = c.y + 0.1; }
    else if (side === -1) { out.x = c.x - rTable - 0.5; out.y = c.y + 0.1; }
    else { out.x = c.x; out.y = c.y + rTable + 0.5; }
    out.pose = POSE_SIT.test(t) ? '坐下' : '站立';
    out.on = '桌沿前';
    out.rot = facing(out, c);
    /* 「被椅背半掩」= 再往主位那边退半步 */
    if (/被椅背半掩|半掩/.test(t) && set.heroChair) {
      const hc = C(set.heroChair);
      out.x = (out.x + hc.x) / 2; out.y = (out.y + hc.y) / 2 + 0.35;
      out.on = '主位椅后半掩';
    }
    return out;
  }

  /* ---- ⑤ 纯方位：「立在右侧门洞」「坐在左侧」 ---- */
  const d = dirOf(t, 90);
  const rr = 1.9;
  out.x = room.x + room.w / 2 + Math.cos(d * DEG) * rr;
  out.y = room.y + room.d / 2 + Math.sin(d * DEG) * rr;
  out.pose = POSE_SIT.test(t) ? '坐下' : '站立';
  out.rot = facing(out, { x: room.x + room.w / 2, y: room.y + room.d / 2 });
  return out;
}

/* ---------------- 八、防穿模 ---------------- */
/** 把人物从家具/别的人身上推开（沿最短方向），最多迭代 24 次 */
function separatePersons(persons, props, room) {
  const minD = P_FP * 0.95;
  for (let it = 0; it < 24; it++) {
    let moved = false;
    for (let i = 0; i < persons.length; i++) {
      const a = persons[i];
      for (let j = i + 1; j < persons.length; j++) {
        const b = persons[j];
        const dx = b.x - a.x, dy = b.y - a.y;
        const dd = Math.hypot(dx, dy) || 0.001;
        if (dd < minD) {
          const push = (minD - dd) / 2 + 0.02;
          const ux = dx / dd, uy = dy / dd;
          if (a.pose !== '坐下') { a.x -= ux * push; a.y -= uy * push; }
          if (b.pose !== '坐下') { b.x += ux * push; b.y += uy * push; }
          moved = true;
        }
      }
      /* 家具：圆桌按半径算，其它按有向矩形近似成半径 */
      for (const p of props) {
        if (p.__furn === 'door' || p.__furn === 'window' || p.__furn === 'lantern' || p.__furn === 'curtain' || p.__furn === 'screen') continue;
        const c = propCenter(p);
        const isSeat = p.__furn === 'stool' || p.__furn === 'highChair';
        const isTable = p.__furn === 'roundTable' || p.__furn === 'longTable' || p.__furn === 'squareTable';
        if (isSeat && a.pose === '坐下') continue;
        const rad = (p.__round ? Math.max(p.w, p.d) / 2 : propRadius(p)) + P_FP / 2 + 0.04;
        const dx = a.x - c.x, dy = a.y - c.y;
        const dd = Math.hypot(dx, dy) || 0.001;
        if (dd < rad) {
          /* 坐着的人只允许微调，站着的人正常推开 */
          const lim = a.pose === '坐下' ? 0.22 : 3;
          const k = Math.min(rad - dd, lim);
          a.x += (dx / dd) * k; a.y += (dy / dd) * k;
          moved = true;
          if (isTable && a.on === '桌沿前') a.on = '桌沿前（已让开）';
        }
      }
      /* 房间边界 */
      a.x = clamp(a.x, room.x + 0.45, room.x + room.w - 0.45);
      a.y = clamp(a.y, room.y + 0.45, room.y + room.d - 0.45);
    }
    if (!moved) break;
  }
  persons.forEach(p => { p.x = +p.x.toFixed(2); p.y = +p.y.toFixed(2); });
  return persons;
}

/* ---------------- 九、总入口 ---------------- */
/**
 * 解析整场空间。
 * @param {Object} core  AI 返回的 scene 结构 { room,hint, cast:[{name,at}], table, door, camera }
 * @param {Object} opts  { text 原文（兜底）, aspect }
 */
export function parseSpace(core = {}, opts = {}) {
  const text = String(opts.text || '');
  const hint = [core.hint, core.room, text].filter(Boolean).join(' ');
  const rk = roomOf(hint);
  const set = buildSet(rk, hint, { room: rk });
  const room = set.room;

  /* 桌子换个说法就跟着挪一点（「桌子偏左」） */
  if (/偏左|靠左|偏西/.test(hint) && set.table) placeProp(set.table, room.x + room.w * 0.38, propCenter(set.table).y, room);
  if (/偏右|靠右|偏东/.test(hint) && set.table) placeProp(set.table, room.x + room.w * 0.62, propCenter(set.table).y, room);

  /* 人物：先用 AI 给的 at，再补��本里推出来的人名 */
  const cast = Array.isArray(core.cast) ? core.cast.slice(0, 8) : [];
  let roster = cast.filter(c => c && c.name);
  if (!roster.length) roster = castFromText(text);
  const byAt = {};
  roster.forEach(c => { byAt[c.name] = c.at || ''; });

  const persons = [];
  const placedNames = roster.map(c => c.name);
  const map = {};                       // 名字 → 已解析的坐标（后面的「站在X身后」要用）
  for (const c of roster) {
    const at = String(c.at || '');
    const spec = resolveAnchor(c, at || text, set, { persons: byAt, placed: placedNames, map });
    if (!isFinite(+spec.x) || !isFinite(+spec.y)) {
      const c0 = propCenter(set.table || { x: room.x, y: room.y, w: room.w, d: room.d });
      spec.x = c0.x - 1.3; spec.y = c0.y + 1.4;
    }
    map[c.name] = spec;
    persons.push(spec);
  }

  /* 兜底：一个都没解析出来，也至少把「第一个提到的人」放在桌边 */
  if (!persons.length) {
    /* 兜底里的兜底：极短文本可能一个家具都没匹配上，别让 propCenter(null) 炸掉整场 */
    const c = propCenter(set.table || { x: room.x, y: room.y, w: room.w, d: room.d });
    const build = bodyBuildOf(text);
    persons.push({ name: '人物', pose: '站立', rot: 90, x: c.x - 1.4, y: c.y + 1.2, on: '桌沿前', build, buildName: build, face: 1, faceDir: 0 });
  }

  separatePersons(persons, set.props, room);

  /* 机位：坐姿齐眼（剧本常写「机位在坐姿齐眼高度」）→ 1.22m；站姿齐眼 → 1.55m */
  const sitEye = /坐姿齐眼|坐姿/.test(hint);
  const lowAng = /略仰|低机位|仰拍/.test(hint);
  const cam = {
    x: room.x + room.w / 2,
    y: room.y + room.d - 0.75,
    h: sitEye ? (lowAng ? 1.06 : 1.22) : 1.55,
    aim: sitEye ? 1.15 : 1.40,
    rot: 0,
  };
  /* 机位朝向房间中心（rot 用 facing） */
  cam.rot = facing(cam, { x: room.x + room.w / 2, y: room.y + room.d * 0.45 });
  /* ⚠ core.camera.at 会命中原型上的 Array.prototype.at / Object 的 at —— 必须用自有属性判断 */
  if (core.camera && Object.prototype.hasOwnProperty.call(core.camera, 'at') && core.camera.at) {
    cam.note = String(core.camera.at);
  }

  /* 站位标（正面空镜里的小圆点）：和 persons 同坐标，只当标记用 */
  const standIn = persons.map(p => ({ name: p.name, x: p.x, y: p.y, rot: p.rot, pose: p.pose }));

  return { room, walls: set.walls, props: set.props, persons, camera: cam, standIn, table: set.table, heroChair: set.heroChair, seatProps: set.seatProps, doors: set.doors, roomKind: rk, hint };
}

export {
  FURN, ROOM_KINDS, propCenter, propRadius, placeProp, facing, pushOut, dirOf,
  roomOf, buildSet, resolveAnchor, separatePersons,
};
