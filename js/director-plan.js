/* ============================================================
 * 白日梦导演台 · 导演台拆解器（v1.26.0）
 * ------------------------------------------------------------
 * 一句话：把「剧本 / 视频提示词」拆成「镜头表 + 一套真正的三维布景」。
 *
 * 老版本的两处硬伤（这就是「AI 智能导演台不会拆场景道具人物站位和走位」的根因）：
 *   1) 提示词只要了镜头（desc/duration/景别/角度/走位线），**没有要求模型输出空间结构**——
 *      没有房间、没有家具、没有「谁坐哪、谁站谁身后、门开在哪个方向」，模型自然也不给。
 *   2) 搭景层（auto-build.js）只会按「客厅/卧室/街道」关键词套一张写死的房型，
 *      人物按人数傻瓜式左右排开，全都叫「人物」——四个人长得一样、站位全错、走位线为零。
 *
 * 现在的流程：
 *   planByAI  → AI 一次返回 { shots, room, table, door, camera, cast:[{name,at}], style… }
 *             → space-parse.js 把 cast 的「at」锚点解析成真实坐标（含门到桌沿的走位线）
 *             → buildSceneFromPlan 落成导演台原生 mnState（房间/墙/门洞/家具/人物/机位）
 *             → applyPlan 写进镜头（每镜都带同一套空间 + 自己的机位）
 *
 * 克隆规则：AI 没给出空间结构时，用 castFromText + 原文方位词做本地解析，绝不落回「客厅模板」。
 * ============================================================ */
import { callAI, sizeByKey, moveByKey, angleByKey } from './breakdown.js';
import { mnToShotScene } from './builder.js';
import { planShot, planProject, SIZE_CAM, ASPECT, camFromEye, camToAz } from './auto-build.js';
import { parseSpace, castFromText, propCenter } from './space-parse.js';
import { mergeEnvSpace } from './env-to-space.js';

/* ---------------- 一、去噪（保留全局设定，但不再污染每一镜） ---------------- */
/* 视频提示词里「不是画面」的部分：风格锁 / 负向 / 音轨 / 分辨率 / 水印。
   以前用 GLOBAL_HINTS 整行吞掉，结果【风格锁定】这种一整段风格说明也进了 style，
   再被拼进每一镜的 prompt，越滚越长。 */
const NOISE_LINE = [
  { key: 'negative', re: /(?:负向|不要|禁止|避免|无水印|无logo|不要字幕|不要出现|避免生成)/ },
  { key: 'audio', re: /(?:音效|BGM|配乐|旁白|声音层|环境底噪|声轨|音轨)/ },
];
export function denoise(text) {
  const raw = String(text || '');
  const out = { style: '', negative: '', audio: '', removed: [], clean: raw };
  const lines = raw.split(/\r?\n/);
  const kept = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) { kept.push(line); continue; }
    /* 镜头行（带「镜头N」或时间码 [a-b]）永远保留，哪怕里面提到音效 */
    const isShot = /^镜头\s*\d+|^\s*\d{1,2}[.、]|\[\d+(\.\d+)?\s*[-–~—]/.test(t);
    if (!isShot && /^【[^】]*(风格|声音|负向|音效|资产|全局锚点|站位基准)[^】]*】/.test(t)) {
      /* 整段是全局设定 → 归档，不进镜头正文 */
      if (/负向|不要|禁止|避免/.test(t)) out.negative = out.negative ? out.negative + '；' + t : t;
      else if (/声音层|音效|BGM|配乐/.test(t) && !/风格/.test(t)) out.audio = out.audio ? out.audio + '；' + t : t;
      else out.style = out.style ? out.style + '\n' + t : t;
      out.removed.push(t.length > 40 ? t.slice(0, 40) + '…' : t);
      continue;
    }
    if (!isShot) {
      const hit = NOISE_LINE.find(r => r.re.test(t) && !/画面|人物|光线|构图/.test(t));
      if (hit) {
        out.removed.push(t.length > 40 ? t.slice(0, 40) + '…' : t);
        continue;
      }
    }
    kept.push(line);
  }
  out.clean = kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

/* ---------------- 二、时间码 / 镜头块解析（不依赖 AI 也能拆） ---------------- */
const SIZE_WORDS = [
  [/大远景|极远|航拍/, 'ELS'], [/远景|全景|定场|建立镜头|环境镜/, 'LS'],
  [/中近景|胸以上/, 'MCU'], [/中景|半身|膝以上|四人同框|双人/, 'MS'],
  [/特写|大特写|细节/, 'ECU'], [/近景|肩以上|脸部/, 'CU'],
];
const MOVE_WORDS = [
  [/极缓推近|缓推|推近|推镜头/, 'slowPush'], [/拉远|后拉|拉镜头/, 'slowPull'],
  [/摇向|摇镜|摇到|横摇/, 'panRight'], [/横移|平移/, 'truckRight'],
  [/跟拍|跟随/, 'trackSide'], [/环绕|绕拍/, 'orbitLeft'],
  [/升降|升起/, 'craneUp'], [/手持/, 'handheld'], [/固定|静止/, 'static'],
];
const ANGLE_WORDS = [
  [/略仰|仰拍|低机位/, 'low'], [/略俯|俯拍|高机位/, 'high'], [/鸟瞰|顶视/, 'bird'],
  [/过肩|越肩|过.{0,3}肩/, 'ots'], [/斜角|dutch/, 'dutch'], [/平视|齐眼|平拍/, 'eye'],
];
function pickBy(list, t, dft) { for (const [re, k] of list) if (re.test(t)) return k; return dft; }

/** 「镜头1，中景，机位坐姿齐眼、固定后极缓推近，四人同框。0-1.70秒 ……」→ 镜头对象 */
export function parseShotBlocks(text) {
  const s = String(text || '');
  /* 按「镜头N」切开；没有就按空行切 */
  let chunks = s.split(/(?=^镜头\s*\d+)/m).map(x => x.trim()).filter(Boolean);
  if (chunks.length <= 1) chunks = s.split(/\n\s*\n/).map(x => x.trim()).filter(Boolean);
  const shots = [];
  chunks.forEach((ch, i) => {
    if (!/^(镜头\s*\d+|第\s*\d+\s*镜)/.test(ch) && chunks.length > 1) return;
    /* 去掉帧头「镜头1，」 */
    const body = ch.replace(/^镜头\s*\d+\s*[，,、]?/, '').trim();
    if (body.length < 6) return;
    /* 时长：优先 [a–b] / a-b 秒 / 「12 字，约 3.2 秒」 */
    let dur = null;
    const tc = body.match(/(\d+(?:\.\d+)?)\s*[-–~—]\s*(\d+(?:\.\d+)?)\s*秒/);
    if (tc) dur = Math.max(0.5, +tc[2] - +tc[1]);
    if (!dur) {
      const m2 = body.match(/约?\s*(\d+(?:\.\d+)?)\s*秒/);
      if (m2) dur = +m2[1];
    }
    /* 台词：全部「…」里的内容 */
    const dlg = (body.match(/[「“]([^」”]+)[」”]/g) || []).map(x => x.slice(1, -1)).join(' ');
    /* 画面：去掉音效 <…> 与台词，留动作描述 */
    const desc = body
      .replace(/<[^>]*>/g, ' ')
      .replace(/[「“][^」”]+[」”]/g, ' ')
      .replace(/【[^】]+】/g, ' ')
      .replace(/留足音轨播完[^；;。]*[；;。]?/g, ' ')
      .replace(/\d+(?:\.\d+)?\s*[-–~—]\s*\d+(?:\.\d+)?\s*秒/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const head = body.slice(0, 40);
    const shot = {
      desc: desc.slice(0, 220),
      dialogue: dlg,
      duration: Math.round(Math.min(15, Math.max(0.8, dur || (1.2 + desc.length / 46))) * 100) / 100,
      shotSize: pickBy(SIZE_WORDS, head + ' ' + desc.slice(0, 30), 'MS'),
      angle: pickBy(ANGLE_WORDS, head + ' ' + desc, 'eye'),
      cameraMove: pickBy(MOVE_WORDS, head + ' ' + desc.slice(0, 40), 'static'),
      sceneKey: '',
      title: '',
    };
    /* 环境音效单独存，别当台词 */
    const sfx = (body.match(/<([^>]*)>/g) || []).map(x => x.slice(1, -1)).join('；');
    if (sfx) shot.sfx = sfx.slice(0, 80);
    shots.push(shot);
  });
  return shots;
}

/* ---------------- 三、AI 规划（镜头 + 空间一把出） ---------------- */
const PLAN_SYS = `你是电影分镜导演兼美术指导。把用户给的剧本/视频提示词，拆成「可以直接开拍的镜头表」，同时给出「这一场戏真实的三维空间结构」。
只输出 JSON，不要解释，不要 markdown 代码块。格式：
{
 "title":"片名",
 "style":"全片统一视觉风格（40字内）",
 "negative":"全片统一负向词（40字内）",
 "scene":{
   "room":"这是什么空间：写清建筑类型与陈设（如「中式木构包间夜内，风月楼四楼雅阁，居中漆红圆桌、五只绣墩、主位高背椅、格窗绢帘、纸灯笼」），不要写感受，只写能摆出来的东西",
   "table":"桌子形态与位置（如「圆桌居中」/「长桌靠窗」/「无桌」）",
   "door":"门在哪个方向（如「右侧门洞」「左侧门口」/「无门」）",
   "camera":"默认机位（如「坐姿齐眼高度，正对主位」/「站姿齐眼，略仰」）",
   "cast":[{"name":"人物名","at":"他/她在空间里的位置与朝向（如「坐主位高背椅，面朝圆桌」「立于周砚初右肩后方半步，蒙面低头」「从右侧门口走入后停在圆桌边」「坐周砚初左手侧绣墩」）"}]
 },
 "shots":[
  {"desc":"谁在哪里做什么（20-50字，具体动作，不要空话）","dialogue":"台词，可空字符串",
   "duration":3.5,"shotSize":"ELS|LS|MS|MCU|CU|ECU","angle":"eye|low|high|bird|ots|dutch",
   "cameraMove":"static|slowPush|slowPull|truckLeft|truckRight|trackSide|orbitLeft|craneUp|handheld|whip",
   "sceneKey":"S1","space":"画面内空间关系（谁在左谁在右、前后层次、朝向，30字内）",
   "action":"这一镜人物具体动作与情绪（20字内）","angleNote":"景别/角度/机位方位/运镜（20字内）",
   "prompt":"给生图模型用的画面提示词（60字内，含景别与光线）"}
 ],
 "grid":"1x2|2x2|3x2|3x3|4x4|auto"
}
规则：
1. 原文里所有「不是画面」的信息（风格锁、色卡、负向词、音轨说明、分辨率、水印、平台参数、帧率）都不进镜头 desc。
2. 人物：只收真正出场的角色，name 必须与原文一致（剧本里叫「周砚初」就写「周砚初」，不要写成「男主」）；at 要具体到「坐/立在哪个家具旁边、朝哪」，能从原文读出相对位置就读出来。
3. 空间：room / table / door 必须能从原文读出来。原文写「圆桌」就不要写「长桌」；原文写「高背椅贴北墙」就把主位定在北侧。没有明确信息就留空字符串，不要编造。
4. 镜头数按剧情：一句话 2-4 镜，一段戏 5-9 镜，长剧本 10-16 镜。原文如果已经写好了逐镜（「镜头1…镜头2…」），**必须一镜对一镜照拆，不要合并也不要增加**，并保留每镜的原文时间码对应时长。
5. 每镜都要有明确景别/角度/运镜；相邻镜不要连续同款运镜；不许同一镜同时出现两个互相矛盾的机位。
6. 台词按时间归到对应镜，没台词就空字符串；画外音(OS/VO)、音效不要塞进 dialogue。
7. sceneKey 相同的镜属于同一场/同一节拍（同一空间），宫格会排在同一页。
8. 只使用上面列出的合法枚举值。`;

/** AI 拆解 → { shots, space, style, negative, beats, grid, mode:'ai' } */
export async function planByAI(text, settings, opts = {}) {
  const d = denoise(text);
  const assetText = (opts.assets || []).length
    ? '\n【已知资产（人物/场景/道具的长相与配色以这些为准）】\n' + opts.assets.map(a => `- ${a.name}（${a.type}）：${a.look}`).join('\n')
    : '';
  const messages = [
    { role: 'system', content: PLAN_SYS },
    {
      role: 'user', content:
        `【已剥离的全局设定（只作为统一风格，不要重复塞进每一镜）】\n风格：${d.style || '无'}\n负向：${d.negative || '无'}\n声音：${d.audio || '无'}` +
        assetText + `\n\n【要拍的内容】\n${d.clean || text}` +
        (opts.note ? `\n\n【导演额外要求】\n${opts.note}` : ''),
    },
  ];
  const raw = await callAI(settings, messages, { temperature: 0.5, json: true });
  const o = parseJSON(raw);
  const shots = (Array.isArray(o.shots) ? o.shots : []).slice(0, 30).map((s, i) => ({
    desc: String(s.desc || s.action || '').trim(),
    dialogue: String(s.dialogue || '').trim(),
    duration: Math.max(0.6, Math.min(20, +s.duration || 3)),
    shotSize: pick(s.shotSize, sizeByKey, 'MS'),
    angle: pick(s.angle, angleByKey, 'eye'),
    cameraMove: pick(s.cameraMove, moveByKey, 'static'),
    sceneKey: String(s.sceneKey || '').trim(),
    space: String(s.space || '').trim(),
    action: String(s.action || '').trim(),
    angleNote: String(s.angleNote || '').trim(),
    prompt: String(s.prompt || '').trim(),
  }));
  if (!shots.length) throw new Error('AI 没拆出镜头');
  const sc = (o.scene && typeof o.scene === 'object') ? o.scene : {};
  const cast = (Array.isArray(sc.cast) ? sc.cast : [])
    .filter(c => c && c.name)
    .map(c => ({ name: String(c.name).slice(0, 8), at: String(c.at || '').slice(0, 120) }));
  return {
    mode: 'ai', title: o.title || '未命名短片',
    style: [d.style, o.style].filter(Boolean).join('；').slice(0, 240),
    negative: [d.negative, o.negative].filter(Boolean).join('；').slice(0, 200),
    audio: d.audio || '', removed: d.removed, clean: d.clean,
    shots,
    space: { room: String(sc.room || ''), table: String(sc.table || ''), door: String(sc.door || ''), camera: String(sc.camera || ''), cast },
    beats: (Array.isArray(o.beats) && o.beats.length) ? o.beats : beatsOf(shots),
    grid: o.grid || null, assets: opts.assets || [],
  };
}

/** 本地规划（不联网）：按「镜头N」切块 + 本地空间解析。这是「不配接口也能搭出景和走位」的那条路。 */
export function planByLocal(text, opts = {}) {
  const d = denoise(text);
  let shots = parseShotBlocks(d.clean);
  if (!shots.length) shots = parseShotBlocks(text);
  if (!shots.length) {
    /* 最后兜底：按句号切，一句一镜 */
    const sents = String(d.clean || text).split(/[。！？!?\n]/).map(x => x.trim()).filter(x => x.length > 4);
    shots = sents.slice(0, 16).map((s, i) => ({
      desc: s.slice(0, 200), dialogue: '', duration: Math.min(8, Math.max(1.5, 1.2 + s.length / 22)),
      shotSize: pickBy(SIZE_WORDS, s, i === 0 ? 'LS' : 'MS'), angle: pickBy(ANGLE_WORDS, s, 'eye'),
      cameraMove: pickBy(MOVE_WORDS, s, i % 3 === 0 ? 'slowPush' : 'static'), sceneKey: 'S1',
    }));
  }
  shots.forEach(s => {
    s.sceneKey = s.sceneKey || 'S1';
    s.angleNote = s.angleNote || [
      (sizeByKey[s.shotSize] || {}).name, (angleByKey[s.angle] || {}).name, (moveByKey[s.cameraMove] || {}).name,
    ].filter(Boolean).join(' / ');
  });
  const cast = castFromText(text);
  /* 本地从「全局锚点 / 站位基准」段里读空间描述 */
  const anchor = (String(text).split(/【全局锚点】/)[1] || '').split(/【[^】]+】/)[0];
  const stand = (String(text).split(/【站位基准/)[1] || '').split(/【[^】]+】/)[0];
  const assetLine = (String(text).split(/【资产】/)[1] || '').split(/【[^】]+】/)[0];
  return {
    mode: 'local', title: '未命名短片',
    style: d.style, negative: d.negative, audio: d.audio, removed: d.removed, clean: d.clean,
    shots, beats: beatsOf(shots), grid: null, assets: opts.assets || [],
    space: {
      room: (assetLine || '') + ' ' + (anchor || ''),
      table: /圆桌/.test(text) ? '圆桌居中' : /长桌/.test(text) ? '长桌' : '',
      door: /门洞|门口|推门|走入/.test(text) ? (/右/.test(text) ? '右侧门洞' : '左侧门口') : '',
      camera: /坐姿齐眼/.test(stand + anchor) ? '坐姿齐眼' : '站姿齐眼',
      cast: cast.map(c => ({ name: c.name, at: '' }))
        .map(c => {
          /* 从锚点段里找这个人的句子 */
          const seg = (anchor + ' ' + stand).split(/[，。；、—]/).find(x => x.indexOf(c.name) >= 0) || '';
          return { name: c.name, at: seg };
        }),
    },
  };
}

/* ---------------- 四、命中点 / 落景 ---------------- */
const pick = (v, table, fallback) => (v && table[String(v)]) ? String(v) : fallback;
function parseJSON(raw) {
  let t = String(raw || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  try { return JSON.parse(t); } catch (e) {
    try { return JSON.parse(t.replace(/,\s*([}\]])/g, '$1').replace(/[\u201c\u201d]/g, '"')); }
    catch (e2) { throw new Error('AI 回的不是 JSON：' + t.slice(0, 100)); }
  }
}
export function beatsOf(shots) {
  const beats = [];
  let cur = null;
  shots.forEach(s => {
    const k = String(s.sceneKey || '').trim();
    if (!cur || (k && k !== cur.sceneKey)) { cur = { sceneKey: k || 'S1', name: k || '段落', from: beats.length, count: 0 }; beats.push(cur); }
    cur.count++;
  });
  return beats;
}

/* 人物配色：同一个名字全片同色，预演里一眼认得出谁是谁 */
const PALETTE = ['#2e7cf6', '#e2574c', '#2fa36b', '#e0a13a', '#8a5cd6', '#1fa8a0', '#d06a2a', '#5a6ac0'];
function colorOf(name) {
  let h = 0; const s = String(name || '?');
  for (let i = 0; i < s.length; i++) h = (h * 131 + s.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
/* 体型也跟着剧本走：没写明就按标准成年人；小孩/胖/瘦别再一律同样身材 */
function bodyBuildOf(p, text) {
  const s = [p && p.build, p && p.name, p && p.on, text].filter(Boolean).join(' ');
  if (/小孩|幼童|少年|童儿|孩童/.test(s)) return '小孩';
  if (/魁梧|壮汉|肥胖|胖大|敦实|膀大腰圆/.test(s)) return '胖';
  if (/清瘦|消瘦|瘦削|瘦弱|纤细|身形偏瘦/.test(s)) return '瘦';
  return p && p.build ? p.build : '标准';
}
/* 台词里明写「双手端着酒具托盘 / 托盘端在身前」时，托盘必须真的出现在手里。
   镜头落到桌面时（挪正酒壶酒杯 / 把酒交待在桌上）再转成桌面酒具，不凭空消失。 */
function winePropsFor(shot, persons, space) {
  const text = [shot && shot.desc, shot && shot.dialogue, shot && shot.action, shot && shot.space].filter(Boolean).join(' ');
  if (!/托盘|酒具|酒壶|酒杯/.test(text)) return { heldBy: '', tableProps: [] };
  let carrier = '';
  for (const n of ['柳寒', '姜扬', '周砚初', '谢宁']) {
    if (text.indexOf(n) >= 0 && persons.some(p => p.name === n)) { carrier = n; break; }
  }
  if (!carrier) {
    const walker = persons.find(p => p.path && p.path.length >= 2) || persons[0];
    carrier = walker ? walker.name : '';
  }
  const onTable = /桌上|放到桌|放稳|交待在桌上|挪正|按了按盘沿/.test(text);
  const tableProps = [];
  if (onTable && space && space.table) {
    const c = propCenter(space.table);
    const H = +space.table.h || 0.75;
    const add = (id, name, kind, w, d, h, dx, dz) => tableProps.push({
      id, name, kind, x: +(c.x + dx - w / 2).toFixed(2), y: +(c.y + dz - d / 2).toFixed(2),
      w, d, h, rot: 0, color: '', hidden: false, liftY: H + 0.02,
    });
    add('pv-tray', '酒具托盘（桌面）', 'tray', 0.46, 0.32, 0.06, 0.42, 0.18);
    add('pv-pot', '酒壶（桌面）', 'winepot', 0.14, 0.14, 0.24, 0.38, 0.18);
    add('pv-cup1', '酒杯（桌面左）', 'wineglass', 0.07, 0.07, 0.10, 0.53, 0.14);
    add('pv-cup2', '酒杯（桌面右）', 'wineglass', 0.07, 0.07, 0.10, 0.53, 0.24);
  }
  return { heldBy: onTable ? '' : carrier, tableProps };
}

/**
 * 把「解析好的空间」直接换成导演台原生 mnState。
 * 每镜只换机位，房间/家具/人物一律复用同一份 —— 这就是「整场空间完全一致」。
 */
export function buildSceneFromPlan(space, shot, opts = {}) {
  const aspect = opts.aspect || '16:9';
  const room = space.room;
  const hintText = String(opts.text || (space && space.hint) || '');
  const wine = winePropsFor(shot, space.persons || [], space);
  const persons = (space.persons || []).map((p, i) => {
    const build = bodyBuildOf(p, hintText);
    return {
      id: 'a' + i, name: p.name, x: p.x, y: p.y, rot: p.rot,
      build, buildName: build,
      color: p.color || colorOf(p.name), pose: p.pose || '站立',
      face: p.face == null ? 1 : p.face, faceDir: p.faceDir || 0,
      jump: p.jump || 0, hidden: false,
      ...(p.name === wine.heldBy ? { held: [{ kind: 'tray', name: '酒具托盘（手持）' }] } : {}),
      ...(p.seatH != null ? { sitH: p.seatH, sitOn: null } : {}),
      ...(p.path && p.path.length >= 2 ? { path: p.path, speed: 1.1 } : {}),
    };
  });
  const props = (space.props || []).map(p => ({
    id: p.id, name: p.name, kind: p.kind, x: p.x, y: p.y, w: p.w, d: p.d, h: p.h,
    rot: p.rot, color: '', hidden: false,
  })).concat(wine.tableProps || []);
  const lights = (space.props || []).filter(p => p.__lamp).map((p, i) => ({
    id: 'l' + i, name: '纸灯笼', x: propCenter(p).x, y: propCenter(p).y, color: '#ffd9a0', hidden: false,
  }));

  /* 机位：按这个镜的景别/角度/运镜，从「默认机位」往前推/拉/摇 */
  const cam = space.camera || { x: room.x + room.w / 2, y: room.y + room.d - 0.8, h: 1.55, aim: 1.4 };
  const subj = pickSubject(persons, shot);
  const tx = subj ? subj.x : room.x + room.w / 2;
  const tz = subj ? subj.y : room.y + room.d * 0.45;
  /* ★ 过肩镜（「过姜扬肩中景」）：以前只当注释写了一句「先按双人处理」，
     实际机位还是从房间中心正对着主体退 —— 那个「肩」离机位十万八千里，
     画面上压根没有前景肩头，等于白写「过肩」。
     现在真做：机位挪到 X 的斜后方，X 就落在镜头与主体之间，肩头自然进画面前景。 */
  let overShoulder = null;
  {
    const osM = /过\s*([\u4e00-\u9fa5]{2,4})\s*肩/.exec(String((shot && shot.desc) || ''));
    if (osM) {
      const who = persons.find(p => p && p.name === osM[1]);
      if (who) overShoulder = who;
    }
  }
  /* 坐下的人视点要降下去（齐眼高度 - 坐姿落差），否则中景会拍到头顶。
     ⚠ 只降「看向高度」和「机位高度」的各一半：坐姿人物眼高 ≈ 1.15m，
     以前拿 cam.h（1.5）直接减 0.42 会掉到 0.64m，等于蹲在地上仰拍桌底。 */
  const seatShift = (subj && subj.__seat) ? -0.42 : 0;
  const subjName = (subj && subj.name) ? subj.name : "全场中心";
  /* 单人 / 双人镜头里，其余在场人物淡出。
     房间只有六米见方，中近景必然把旁边的人也框进来，而他们往往离机位更近、
     在画面上比主体还大 —— 实测第 9 镜（周砚初中近景）里谢宁的头占掉画面右侧三分之一，
     主体只剩一个小头。真人拍摄靠浅景深虚化解决，白模没有景深，就用半透明代替。
     「全场中心 / 多人同框」不淡：那种镜头本来就要所有人都在。 */
  {
    const isGroup = subjName === '全场中心' || /四人同框|双人|两人|二人|众人|全员|全场/.test(
      String((shot && shot.desc) || '') + ' ' + String((shot && shot.angleNote) || '')
    );
    if (!isGroup) persons.forEach(pp => {
      /* 过肩镜的前景人物不淡出：真人过肩镜里前景肩背是实的（还带虚化），
         半透明反而像鬼影，观感上比"人穿模"更像穿帮。 */
      const isFg = !!(overShoulder && pp.name === overShoulder.name);
      pp.dim = (pp.name !== subjName) && !isFg;
    });
  }
  const sz = SIZE_CAM[shot && shot.shotSize] || SIZE_CAM.MS;
  const dist0 = sz.dist;
  /* 景别自带机位高度与瞄准高度 —— 别再用 space.camera.h（那是默认机位，不是这一镜的） */
  const baseH = sz.h;
  const baseAim = sz.aim + (seatShift ? seatShift * 0.35 : 0);
  const move = (moveByKey[shot && shot.cameraMove] || {}).key || 'static';
  /* 多人同框（「四人同框」「双人中景」「众人」「全场」）：中景 2.5m 的视野只有约 2.1m 宽，
     而四个人的站位能横跨 3m 以上 —— 不自动退远就永远只拍得到其中两三个，
     剩下的人在画外，用户看到的是一张「人挤在左边、右边一大片空墙」的废图。 */
  const groupShot = /四人同框|四人|双人|两人|二人|众人|全员|全场|大家|群像|同框/.test(
    String((shot && shot.angleNote) || '') + ' ' + String((shot && shot.desc) || '')
  ) || (shot && (shot.shotSize === 'LS' || shot.shotSize === 'ELS'));
  const aspectRatio = ASPECT[aspect] || 16 / 9;
  const liveP = (persons || []).filter(p => p && !p.hidden);
  const toCam = (distMul, dx, hAdd) => {
    /* ⚠ 机位退出的方向不能用「主体 → 默认机位」直线：默认机位在房间近端（机位侧）没错，
       但主体如果正好站在近端（柳寒就在门边桌沿），这条线几乎是朝房间外退的 →
       相机被推到墙外，画面变成「一片空场」。改成**从房间中心指向主体的反方向**退，
       即「站在观众那一侧」：vx,vz = (cx - tx, cz - tz) 归一化，永远朝房间内侧开拍。 */
    const cx = room.x + room.w / 2, cz = room.y + room.d / 2;
    let vx = cx - tx, vy = cz - tz;
    if (Math.hypot(vx, vy) < 0.05) { vx = 0; vy = 1; }       // 主角就在房间正中 → 默认从近端拍
    const L = Math.hypot(vx, vy) || 1; vx /= L; vy /= L;
    /* 过肩：退的方向改成「主体 → X」的延长线 ——
       机位站到 X 那一侧，X 就卡在镜头和主体之间，肩头/后脑落在画面下沿做前景。
       ⚠ 方向不能取反：写成「X → 主体」会把机位放到 X 的另一侧，
       X 反而跑到主体背后去，画面上是一个大后背糊住整幅。 */
    if (overShoulder) {
      const sx = overShoulder.x - tx, sy = overShoulder.y - tz;
      const sl = Math.hypot(sx, sy);
      if (sl > 0.15) { vx = sx / sl; vy = sy / sl; }
    }
    let d = dist0 * (distMul || 1);
    /* 过肩机位：站到 X 斜后方 —— 沿「主体 → X」方向退到 X 身后 0.72m。
       ⚠ 以前是 d = toX + 1.35（机位离 X 有 1.35m）：中近景 27° 的窄视野下，
       X 会被挤到画面角落、只剩一个头顶顶在边上 —— 前景肩头根本没进画面，
       那不是过肩镜，是「主体 + 画面一角一颗头」。 */
    if (overShoulder) {
      const toX = Math.hypot(overShoulder.x - tx, overShoulder.y - tz);
      d = Math.max(d * 0.85, toX + 0.72);
    }
    let fovNow = sz.fov;
    /* ★ 自动构图贴合：按真实站位反推「要退到多远才装得下」 */
    if (groupShot && liveP.length > 1) {
      const fitD = needDist(liveP, tx, tz, vx, vy, fovNow, aspectRatio);
      if (fitD > d) d = fitD;
    }
    let ex = tx + vx * d, ey = tz + vy * d;
    /* 过肩必须偏轴：正对着 X 的后背退，X 会正好盖住主体，画面变「一个后背」。
       侧移量按「固定米数」算，不能按 d 的比例 —— X 离机位比主体近得多，
       同样的比例侧移在他那儿会被放大成整个画面外。 */
    if (overShoulder) {
      /* 固定侧偏 0.24m：X 的肩背落在画面 1/4 处（正后方会糊住主体）。
         侧偏方向取「主体 → X」方向的左手侧，X 就落在画面左侧前景。 */
      const s = 0.24 / Math.max(0.6, d);
      ex += -vy * s * d; ey += vx * s * d;
    } else if (dx) { ex += -vy * dx * d; ey += vx * dx * d; }
    const ang = pickBy(ANGLE_WORDS, String((shot && shot.angleNote) || '') + ' ' + (shot && shot.angle || ''), shot && shot.angle || 'eye');
    let h = baseH + (hAdd || 0);
    if (ang === 'low') h = Math.min(h, 1.02);
    if (ang === 'high') h = Math.max(h, 2.35);
    if (ang === 'bird') h = 3.6;
    /* 过肩：机位压到 X 的肩高附近，视线才平 —— 原来 1.8m 俯拍坐着的 X，
       画面下沿正好切在他头顶上，前景只剩「一颗头」。 */
    if (overShoulder) {
      const shH = (+overShoulder.sitH || 0) > 0.05 ? 1.06 : 1.42;
      h = Math.min(h, shH + 0.30);
    }
    /* ★ 两道保险，缺一个画面就不能看：
       ① 眼位必须落在房间内 —— 以前柳寒站在门边桌沿（房间近端），
          「从房间中心反方向退 2.5m」直接退到南墙外面，
          画面上就是「右半幅一片空场 + 左半幅被自己那面墙切掉」。
       ② 视线不能被道具挡 —— 白模里每件道具都是实心体，
          挡在镜头前的哪怕是盏灯笼，也会占掉半个画面。 */
    const pad = 0.45;
    const clampX = v => Math.min(Math.max(v, room.x + pad), room.x + room.w - pad);
    const clampZ = v => Math.min(Math.max(v, room.y + pad), room.y + room.d - pad);
    let px = clampX(ex), pz = clampZ(ey);
    /* 房间装不下那么远 → 换成广角（宁可透视夸张，也不能把人切在画外） */
    if (groupShot && liveP.length > 1) {
      const gotD = Math.hypot(tx - px, tz - pz);
      if (gotD < d - 0.02) {
        const needFov = fovForDist(liveP, tx, tz, px, pz, aspectRatio);
        fovNow = Math.min(62, Math.max(fovNow, needFov));
      }
    }
    /* 视线（水平面）单位向量：眼位 → 主体 */
    const segL = Math.hypot(tx - px, tz - pz);
    const ux = segL > 0.01 ? (tx - px) / segL : 0;
    const uz = segL > 0.01 ? (tz - pz) / segL : 1;
    /* 挡路判定：道具包围圆压到视线附近，且落在「离镜头 0.35m 到主体前 0.35m」之间 */
    const blocker = (ax, az) => {
      let worst = null;
      for (const p of props) {
        if (p.hidden) continue;
        const c = propCenter(p);
        const r = Math.max(0.18, Math.hypot(+p.w || 0.6, +p.d || 0.6) / 2) + 0.22;
        const vx2 = c.x - ax, vz2 = c.y - az;
        const along = vx2 * ux + vz2 * uz;
        if (along < 0.3 || along > segL - 0.3) continue;
        const lat = Math.abs(vx2 * -uz + vz2 * ux);
        if (lat > r) continue;
        /* 灯 / 门 / 窗这类贴墙件本来就该在画面边上，只有正对镜头时才处理 */
        const tall = (+p.h || 0.9) >= h - 0.12;
        if (!tall && lat > r * 0.8) continue;
        const score = (1 - lat / r) + (1 - along / Math.max(segL, 0.01));
        if (!worst || score > worst.score) worst = { score, p, lat, along, r };
      }
      return worst;
    };
    let blk = blocker(px, pz);
    if (blk) {
      /* 先侧移绕开（左右各试，取挡得最轻的一侧），实在绕不开再把机位抬到物件之上 */
      const step = Math.max(0.45, blk.r + 0.12);
      const cand = [
        { x: clampX(px - uz * step), z: clampZ(pz + ux * step) },
        { x: clampX(px + uz * step), z: clampZ(pz - ux * step) },
      ];
      let best = null;
      for (const c of cand) {
        const b = blocker(c.x, c.z);
        const sc = b ? b.score : -1;
        if (!best || sc < best.sc) best = { sc, x: c.x, z: c.z };
      }
      if (best && best.sc < blk.score) { px = best.x; pz = best.z; }
      else if (blk.p) h = Math.max(h, Math.min(2.6, (+blk.p.h || 0.9) + 0.4));
    }
    /* 隔桌拍摄：主体坐在桌子另一侧时，机位只能架到桌面上方（真人拍摄也是这么干的）。
       ⚠ 这里以前是「把机位抬高 0.30」，结果机位高了、瞄准点没动 → 变成俯拍，
       人整个沉到画面下半部，桌沿反而切得更狠。
       正确做法是**抬瞄准点**：中近景本来就该拍胸口以上，桌沿挡住下半身是正常的，
       只要把看向高度提到人的上半身，画面里就是完整的头肩。 */
    let overTable = false;
    for (const p of props) {
      if (p.hidden) continue;
      if ((+p.h || 0) > 1.1) continue;                 // 只认矮的桌面类
      const w = Math.abs(+p.w || 0.6), d = Math.abs(+p.d || 0.6);
      if (w * d < 1.2) continue;                       // 只认大件
      const c = propCenter(p);
      const r = Math.max(w, d) / 2 + 0.15;
      if (Math.hypot(px - c.x, pz - c.y) < r) { overTable = true; break; }
    }
        if (overTable) {
      /* 坐在桌后的人：机位架在桌子上方时，桌面会把整个下半身吃掉，
         只留一个头浮在桌沿上（实测）。真人拍摄拍桌边坐者的中近景，
         机器是**挪到桌子侧面**拍的 —— 视线不穿过桌面，人的上半身就完整了。
         这里直接把机位搬到主体侧方 1.7m，左右各试一次，取「其他人离得更远」的那侧
         （离配角近的那侧会让配角在画面上比主体还大）。 */
      h = Math.max(h, baseH + 0.30);
      const sideD = 1.7;
      const cands = [
        { x: clampX(px - uz * sideD), z: clampZ(pz + ux * sideD) },
        { x: clampX(px + uz * sideD), z: clampZ(pz - ux * sideD) },
      ];
      let bestC = null, bestScore = -1;
      for (const c of cands) {
        /* 打分：离主体别太近也别太远（1.2~2.6 最佳），离其他人物越远越好 */
        const dS = Math.hypot(c.x - tx, c.z - tz);
        if (dS < 1.1 || dS > 2.9) continue;
        let near = 99;
        for (const q of liveP) {
          if (q.name === subjName) continue;
          near = Math.min(near, Math.hypot(c.x - q.x, c.z - q.y));
        }
        const score = Math.min(6, near);
        if (score > bestScore) { bestScore = score; bestC = c; }
      }
      if (bestC) { px = bestC.x; pz = bestC.z; }
    }
    return { eye: [px, h, pz], tgt: [tx, baseAim, tz], fov: fovNow };
  };
  const PTS = {
    slowPush: [toCam(1.8), toCam(1)], slowPull: [toCam(1), toCam(1.9)],
    truckLeft: [toCam(1, -0.5), toCam(1, 0.5)], truckRight: [toCam(1, 0.5), toCam(1, -0.5)],
    trackSide: [toCam(1.15, -0.4), toCam(1.15, 0.4)],
    orbitLeft: [toCam(1.2, -0.35), toCam(1.2, 0.35)], craneUp: [toCam(1), toCam(1.2, 0, 1.6)],
  };
  const pts = PTS[move] || [toCam(1)];
  const cams = pts.map(p => camFromEye(p.eye, p.tgt));
  /* 每帧自己的视野：房间退不开时会自动换广角，不能一律用 sz.fov */
  const fovs = pts.map(p => (isFinite(+p.fov) && +p.fov > 0) ? +p.fov : sz.fov);
  /* whiteCam 要的是「白模机位」字段（az/dist/h/fov/tx/ty/tz），不是轨道相机 —— 换算错了预演会看不见人。
     fov 必须把这一镜的景别视野带过去（中景 27°、特写 27°、远景 35°），
     否则白模一律按 45° 广角拍，人就缩成画面里一小条。 */
  const whiteCam = camToAz(cams[0], fovs[0]);
  /* ★ 关键：把导演台算好的机位做成白模能吃的 camPath。
     白模的「固定机位 / 推 / 拉 / 摇」全是绕世界原点的固定预设，根本不看 scene.cam ——
     搭好的景一进预演就变成「对着原点拍一张」，人物站房间另一侧就整幅出画，
     用户看到的永远是一张差不多的空镜。只有运镜 = 自由机位(free) 时白模才照 scene.cam 拍。
     所以这里**一律输出 camPath**：
       · 运镜固定 → 2 个相同关键帧（等价定点，但机位是真的）
       · 有运镜   → 起幅 / 落幅 两个关键帧，由白模在 free 分支里插值
     —— 以前的写法只在「起幅≠落幅」时才给 camPath，于是 11 个定点镜头全退回原点预设。 */
  const srcIdx = cams.length >= 2 ? [0, 1] : [0, 0];
  const camPath = srcIdx.map((ci, i, arr) => {
    const z = camToAz(cams[ci], fovs[ci]);
    return {
      t: arr.length > 1 ? i / (arr.length - 1) : 1,
      az: z.az, dist: z.dist, h: z.h, fov: z.fov || fovs[ci] || 30, ty: z.ty,
    };
  });
  whiteCam.camPath = camPath;
  /* cam 与 camPath 必须是同一套数：白模有 camPath 就按 camPath 插值，
     两边不一致时「固定机位」看到的其实是 camPath 那套，cam 里的 fov/h 形同虚设。 */
  whiteCam.az = camPath[0].az; whiteCam.dist = camPath[0].dist;
  whiteCam.h = camPath[0].h; whiteCam.fov = camPath[0].fov;
  /* eye 只用来给界面显示机位落点，别交给渲染器 */
  const eyeOf = p => ({ x: +p[0].toFixed(2), y: +p[1].toFixed(2), z: +p[2].toFixed(2) });
  const camDbg = cams.map((c, i) => ({ name: cams.length > 1 ? (i ? '落幅' : '起幅') : '机位', cam: c, eye: eyeOf(pts[i].eye), tgt: pts[i].tgt }));
  const st = {
    format: 'aistudio-director', version: 1, updatedAt: Date.now(),
    scene: {
      title: (space.roomKind && space.roomKind.name) || '场景',
      rooms: [{ id: 'r1', name: space.roomKind ? space.roomKind.name : '房间', x: room.x, y: room.y, w: room.w, d: room.d, h: room.h || 3.2, color: '' }],
      walls: (space.walls || []).map((w, i) => ({ id: 'w' + i, name: w.name || '', x1: w.x1, y1: w.y1, x2: w.x2, y2: w.y2, h: w.h || 2.8, holes: w.holes || [] })),
      props, persons, lights, ground: { color: '#ffffff', grid: true },
    },
    view: { mode: '3d', material: 'original', zoom: 1, x: 0, y: 0, grid: true, floorColor: true },
    sun: { on: true, dir: 300, alt: 20 },
    camera: { size: aspect, frame: false, cutaway: true, ceil: true, fov: 30 },
    /* cam 里带上这一镜的景别视野：mnToShotScene 会照它写进白模 cam，
       不带的话白模一律按默认 30/55 拍，景别就白拆了 */
    directorShots: cams.map((c, i) => ({
      name: (cams.length > 1 ? (i ? '落幅' : '起幅') : '机位'),
      cam: Object.assign({}, c, { fov: sz.fov }),
    })),
    project: null, cuttingDesk: null, cameraPath: null, editorPreferences: {},
    autoBuild: { people: persons.map(p => p.name), move, space: 'parsed', subject: subjName },
    spaceInfo: { room: space.hint || '', table: space.table ? space.table.name : '', door: (space.doors && space.doors[0]) ? space.doors[0].side : null },
  };
  return { mnState: st, whiteCam, persons, camDbg };
}

/**
 * 这一镜画面主体是谁 —— 决定机位往哪站。
 * 判据优先级（越靠前越权威）：
 *   ① 镜头首行点名的主体：「柳寒单人中近景」「周砚初中景」「过姜扬肩中景」→ 就是这个人
 *      —— 剧本首行几乎一定写了主体，比任何统计都准；
 *   ② 全景/远景（LS/ELS）+ 「四人同框」→ 全场中心（拍集体）
 *   ③ 两人点名且没有明确单人 → 两人中点
 *   ④ 兜底：desc 里第一个被点名的人
 * 旧逻辑只认 ④，于是「镜头1 柳寒走入…周谢姜在景」机位一头扎到门口贴着柳寒。
 */
function pickSubject(persons, shot) {
  const live = (persons || []).filter(p => p && !p.hidden);
  if (!live.length) return null;
  const desc = String((shot && shot.desc) || '');
  const note = String((shot && shot.angleNote) || '');
  const text = desc + ' ' + String((shot && shot.action) || '');
  const size = String((shot && shot.shotSize) || 'MS');
  const groupWord = /四人同框|众人|全员|全场|大家|众人在景|四人/.test(note + ' ' + desc);

  /* ① 首行/机位说明里点名的「单人」主体：X + 景别 或 X + 单人 */
  const head = note + ' ' + desc.slice(0, 20);
  for (const p of live) {
    const re = new RegExp(escapeRe(p.name) + '\\s*单?人?\\s*(?:中近景|中景|近景|特写|全景|远景|大特写|半身)');
    if (re.test(head) && !groupWord) return p;
  }
  /* 「过X肩」→ 机位贴 X 肩上，主体仍是主面朝镜头那位；先按整句里的双人处理 */
  if (size === 'LS' || size === 'ELS') return centerOf(live);
  if (groupWord) return centerOf(live);

  const named = live.filter(p => text.indexOf(p.name) >= 0);
  if (named.length >= 2) {
    const two = named.slice(0, 2);
    return { x: (two[0].x + two[1].x) / 2, y: (two[0].y + two[1].y) / 2, __seat: two.some(p => p.pose === '坐下') };
  }
  const one = named[0] || live[0];
  return one;
}
function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/* ---------------- 自动构图贴合 ----------------
   给定「一群人 + 主体点 + 机位方向 + 竖向视野 + 画幅」，反推要退多远才装得下。
   相机在「主体沿 v 方向 d 米」处；人 p 相对主体的偏移分解成
   沿视线 along（正=更靠近相机）与横向 lat，
   在相机到该人的距离 (d - along) 处，横向半宽 = (d-along)·tanH，要求 lat ≤ 它。
   →  d ≥ lat/tanH + along
   竖向同理（含人身高 1.75m 的顶边）。留 12% 余量，宁松不紧。 */
function needDist(list, tx, tz, vx, vy, fovV, aspect) {
  const tanV = Math.tan(Math.max(6, fovV) * Math.PI / 360);
  const tanH = tanV * (aspect || 16 / 9);
  let need = 0;
  for (const p of list) {
    const rx = (+p.x || 0) - tx, rz = (+p.y || 0) - tz;
    const along = rx * vx + rz * vy;
    const lat = Math.abs(rx * -vy + rz * vx);
    need = Math.max(need, lat / tanH + along);
    /* 竖向：人顶到 1.75m（坐着的人矮，按 1.25m 算），底部到地面 */
    const top = (+p.__seat) ? 1.25 : 1.78;
    need = Math.max(need, (top - 1.15) / tanV + along);
  }
  return need * 1.12;
}
/** 房间退不开时，反推「要多广的视野才装得下」 */
function fovForDist(list, tx, tz, ex, ez, aspect) {
  const d = Math.max(0.6, Math.hypot(ex - tx, ez - tz));
  let tanNeed = 0;
  for (const p of list) {
    const rx = (+p.x || 0) - tx, rz = (+p.y || 0) - tz;
    const along = Math.hypot(rx, rz);            // 最坏情况：横向全占
    const lat = Math.abs(rx * -0 + rz * 1);      // 保守估计
    tanNeed = Math.max(tanNeed, (along + lat) / d);
  }
  const tanV = tanNeed / (aspect || 16 / 9);
  return Math.min(75, Math.max(20, 2 * Math.atan(Math.max(0.18, tanV)) * 180 / Math.PI));
}
function centerOf(list) {
  const x = list.reduce((a, p) => a + (+p.x || 0), 0) / list.length;
  const y = list.reduce((a, p) => a + (+p.y || 0), 0) / list.length;
  return { x, y, __seat: list.every(p => p.pose === '坐下') };
}

/* ---------------- 五、落地到分镜板 ---------------- */
/** 写镜头 + 搭景。返回 { n, built, removed, beats, persons, room } */
export function applyPlan(store, plan, opts = {}) {
  const p = store.active;
  if (!p) throw new Error('先到项目台打开一个项目');
  const replace = !!opts.replace;
  /* ① 空间只解析一次，整场共用
     ★ v1.26.3：上传过场景图时以图反推的景为准；图里没给全的（本地起手景没人没家具）
       用剧本解析结果补齐，别让故事板拍到一间空房。 */
  const parsed = parseSpace(plan.space || {}, { text: plan.clean || '', aspect: p.aspect });
  const space = opts.space ? mergeEnvSpace(opts.space, parsed) : parsed;
  /* ② 写镜头 */
  const shots = plan.shots.map(s => ({
    desc: s.desc, dialogue: s.dialogue, duration: s.duration,
    shotSize: s.shotSize, angle: s.angle, cameraMove: s.cameraMove,
    sceneKey: s.sceneKey || 'S1', note: s.angleNote || '',
    prompt: s.prompt || imagePromptFor(s, plan),
    space: s.space || '', action: s.action || '', angleNote: s.angleNote || '',
    cast: (space.persons || []).map(x => x.name).filter(n => (s.desc + s.dialogue || '').indexOf(n) >= 0),
    title: '',
  }));
  store.boardUndo && store.boardUndo('AI 导演台生成 ' + shots.length + ' 镜', '🤖');
  const n = store.importShots(shots, { replace });
  const proj = store.active;
  if (plan.style || plan.negative) {
    store.updateProject(proj.id, {
      brief: [plan.style && ('风格：' + plan.style), plan.negative && ('负向：' + plan.negative)].filter(Boolean).join('\n'),
    });
  }
  /* ③ 每镜都套同一套空间，只换机位 */
  let built = 0;
  if (opts.buildScenes) {
    const fresh = proj.shots.slice(-n);
    const patches = [];
    for (let i = 0; i < fresh.length; i++) {
      const sh = fresh[i];
      const k = shots[i];
      try {
        const r = buildSceneFromPlan(space, k, { aspect: proj.aspect });
        /* ⚠ 不能用 r.whiteCam 覆盖白模 cam：mnToShotScene 已经把整份场景平移到以原点为中心，
           并同步算好了 cam.tx/tz。直接盖回去等于把机位目标挪回未平移坐标，
           差一整个房间中心 —— 画面上就是「四个人全在画外」。这里只补 camPath（同样要平移）。 */
        const white = mnToShotScene(r.mnState);
        const ctr = white.center || { x: 0, z: 0 };
        const camPath = (r.whiteCam.camPath || []).map(k => Object.assign({}, k, {
          az: k.az, dist: k.dist, h: k.h, fov: k.fov, ty: k.ty,
        }));
        white.camPath = camPath.length >= 2 ? camPath : null;
        patches.push({
          id: sh.id, patch: {
            scene: white, mnState: r.mnState, autoBuiltAt: Date.now(),
            cameraMove: 'free',
            /* 运镜语义单独留一份：镜头表 / 宫格字幕带还要显示「极缓推近」这种中文 */
            moveNote: k.cameraMove || 'static',
            space: k.space, action: k.action, angleNote: k.angleNote,
            aimY: r.whiteCam.ty, camH: r.whiteCam.h,
            cast: k.cast,
          },
        });
      } catch (e) { console.warn('搭景失败 第' + (i + 1) + '镜', e); }
    }
    built = store.updateShots(patches);
  }
  return {
    n, built, removed: (plan.removed || []).length, beats: (plan.beats || []).length,
    persons: (space.persons || []).map(x => x.name),
    room: space.roomKind ? space.roomKind.name : '', space, fromEnv: !!(space && space.__fromEnv),
  };
}

/* ---------------- 六、提示词 / 生图 ---------------- */
export function imagePromptFor(shot, plan = {}) {
  const L = [];
  L.push(shot.desc || '画面主体');
  if (shot.action) L.push('动作：' + shot.action);
  if (shot.space) L.push('空间关系：' + shot.space);
  L.push('镜头：' + (shot.angleNote || [shot.sizeCn, shot.angleCn, shot.moveCn].filter(Boolean).join(' / ')));
  if (shot.dialogue) L.push('台词氛围：' + shot.dialogue);
  if (plan.style) L.push('统一风格：' + plan.style);
  if (plan.negative) L.push('负向：' + plan.negative);
  return L.join('\n');
}

export async function callImageAPI(api, prompt, opt = {}) {
  if (!api || !api.url) throw new Error('未配置生图接口（设置 → 生图接口）');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 180000);
  try {
    const size = opt.size || api.size || '1024x1024';
    const [sw, sh] = String(size).split(/[x×]/).map(v => parseInt(v, 10) || 1024);
    if (api.mode === 'url') {
      const url = String(api.url)
        .replace(/\{prompt\}/g, encodeURIComponent(prompt))
        .replace(/\{size\}/g, encodeURIComponent(size))
        .replace(/\{w\}/g, sw).replace(/\{h\}/g, sh);
      let res;
      try { res = await fetch(url, { signal: ctrl.signal }); }
      catch (e) { throw new Error('取图失败（跨域被拦）：' + e.message); }
      if (!res.ok) throw new Error(`取图 ${res.status}`);
      return await blobToDataURL(await res.blob());
    }
    if (!api.model) throw new Error('未填生图模型名');
    const headers = { 'Content-Type': 'application/json' };
    if (api.key) headers['Authorization'] = 'Bearer ' + api.key;
    const body = { model: api.model, prompt, n: 1, size };
    /* 多数 OpenAI 兼容生图接口默认返回 url，而图床（COS/OSS）通常**不带 CORS 头**，
       浏览器里再 fetch 那个 url 一定被拦 —— 这就是「宫格图一直出不来 / 提示取图失败」的根因。
       所以默认就要 b64_json：图直接随响应回来，不跨域。 */
    body.response_format = api.responseFormat || 'b64_json';
    if (api.extra) { try { Object.assign(body, JSON.parse(api.extra)); } catch (e) { } }
    const res = await fetch(api.url.replace(/\/+$/, '') + '/images/generations', {
      method: 'POST', headers, signal: ctrl.signal, body: JSON.stringify(body),
    });
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      throw new Error(`生图接口 ${res.status}：${t.slice(0, 160)}`);
    }
    const d = await res.json();
    const it = ((d && (d.data || d.images)) || [])[0] || d || {};
    /* ⚠ 有些接口会同时给 b64_json:"" 和 url（b64 为空串 = 没给），必须先判非空 */
    if (it.b64_json && String(it.b64_json).length > 100) return 'data:image/png;base64,' + it.b64_json;
    if (it.url) {
      /* 图床多半不带 CORS 头，fetch 会直接报 Failed to fetch。
         这种情况退回「交给 <img> 用 URL 显示」：不跨域请求，只是不落成本地 dataURL。 */
      try {
        const r2 = await fetch(it.url);
        if (!r2.ok) throw new Error(String(r2.status));
        return await blobToDataURL(await r2.blob());
      } catch (e) {
        return it.url;
      }
    }
    throw new Error('生图接口没返回图片（要 b64_json 或 url）');
  } finally { clearTimeout(timer); }
}

export async function testImageAPI(api) {
  const u = await callImageAPI(api, 'a single red apple on a white table, simple photo', { size: '512x512' });
  if (!/^data:image\//.test(u)) throw new Error('返回的不是图片');
  return '连通正常，已成功生成一张测试图';
}

export async function generateCellImages(store, shots, api, plan, onProgress = null, signal = null, promptFn = null, attach = null) {
  let done = 0, failed = 0;
  const queue = shots.map((s, i) => ({ s, i }));
  const worker = async () => {
    while (queue.length) {
      if (signal && signal.aborted) return;
      const { s, i } = queue.shift();
      try {
        const prompt = promptFn ? promptFn(s, i) : imagePromptFor(s, plan);
        const url = await callImageAPI(api, prompt);
        if (attach) await attach(s, i, url);
        else await store.attachSketch(s.id, dataURLToBlob(url));
        done++;
      } catch (e) { failed++; console.warn('第 ' + (i + 1) + ' 格生图失败', e); }
      if (onProgress) onProgress({ done, failed, total: shots.length, index: i });
    }
  };
  await Promise.all([worker(), worker()]);
  return { done, failed };
}

function dataURLToBlob(u) {
  const [head, b64] = String(u).split(',');
  const mime = /:(.*?);/.exec(head)?.[1] || 'image/png';
  const bin = atob(b64 || '');
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
function blobToDataURL(blob) {
  return new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(fr.result); fr.onerror = no; fr.readAsDataURL(blob); });
}

export { parseJSON, castFromText, parseSpace, colorOf };
