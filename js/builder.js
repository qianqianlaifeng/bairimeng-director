/* ============================================================
 * 场景搭建 · 导演台原生重制（v4 · 2026-10-25）
 * 全屏浮层承载「喵咛导演台」—— B 站玩具 MiorningDYT（v0.6.17）
 * 的完整原生克隆，界面与交互 1:1 复刻：
 *   01 画空间（2D 网格：画房间/画墙/造物/打洞/人物/平移）
 *   → 立起来 → 02 找镜头（3D 导演视图：轨道相机/取景框/剖墙）
 *   → 截图进镜头册 → 故事板 / 剪辑台 / 运镜录制 / 仙人模式
 * 模块文件（index.html 引入）：
 *   js/mn-icons.js    lucide 图标 path 数据（从原版包提取）
 *   js/miaoning.js    应用外壳 + 2D 编辑器 + 故事板（挂 window.MN）
 *   js/miaoning3d.js  自研精简 WebGL 3D 引擎（window.MN3D）
 *   js/miaoning_m3.js 剪辑台 / 运镜录制 / 仙人模式（window.MN3）
 *   css/miaoning.css  纸墨暖色设计系统（亮/暗双主题，自包含）
 *
 * 与剪辑台的数据桥（本文件负责）：
 *   打开 → shot.scene（白模格式）转 喵咛格式，种子注入画布 01
 *   保存 → 喵咛格式转回 白模格式 写进 shot.scene
 *          （运镜预演 / 动态分镜链路不变，照常消费）
 *          镜头册最新截图 → 挂成该镜参考图
 * ============================================================ */
import { toast, askText, confirmDlg } from './ui.js';
import { CAMERA_MOVES, SHOT_SIZES, ANGLES } from './data.js';

const DEG = Math.PI / 180;
const uid = () => 'x' + Math.random().toString(36).slice(2, 9);

/* ============================================================
 * 格式转换一：白模场景（cameraSim 消费的 shot.scene）→ 喵咛场景
 * 坐标约定：白模 (x, z) 直接对应 喵咛 2D 平面 (x, y)（y 向下）。
 * 墙：白模 rot=0 时长边沿 X；喵咛墙角 θ=atan2(dy,dx)，两者互为反向。
 * 人：白模 yaw=0 面朝 +z；喵咛 rot=0 面朝 +x → yaw = 90 - rot。
 * ============================================================ */
export function shotSceneToMn(scene, shot) {
  const st = {
    format: 'aistudio-director', version: 1, updatedAt: Date.now(),
    scene: {
      title: ((shot && shot.desc) || '未命名镜头').slice(0, 18),
      rooms: [], walls: [], props: [], persons: [], lights: [],
      ground: { color: (scene && scene.floor) || '#ffffff', grid: true },
    },
    view: { mode: '2d', material: 'original', zoom: 1, x: 0, y: 0, grid: true, floorColor: true },
    sun: { on: true, dir: 300, alt: 53 },
    camera: { size: '16:9', frame: false, cutaway: false, ceil: false, fov: 55 },
    directorShots: [], project: null, cuttingDesk: null, cameraPath: null,
    editorPreferences: {},
  };
  const objs = (scene && Array.isArray(scene.objects)) ? scene.objects : [];
  for (const o of objs) {
    if (!o || typeof o !== 'object') continue;
    if (o.type === 'prop' && o.shape === 'wall') {
      const w = Math.max(0.5, +o.w || 3);
      const r = (+o.rot || 0) * DEG;
      // 白模墙方向 (cos r, -sin r) → 喵咛角 θ = -r
      const th = -r;
      const dx = Math.cos(th) * w / 2, dy = Math.sin(th) * w / 2;
      st.scene.walls.push({ id: uid(), name: '', x1: o.x - dx, y1: o.z - dy, x2: o.x + dx, y2: o.z + dy, h: Math.max(1.5, Math.min(4, +o.h || 2.4)), holes: [] });
    } else if (o.type === 'prop' && o.shape === 'lamp') {
      st.scene.lights.push({ id: uid(), name: '光源', x: o.x, y: o.z, color: '#ffe9b0', hidden: false });
    } else if (o.type === 'prop' && o.kind && window.MN_PROP_KINDS && window.MN_PROP_KINDS[o.kind]) {
      // 道具库条目：kind / 真实尺寸 / 朝向都要还原回来，否则重开导演台又变回一块光板
      // （白模里的 rot 是取过负号的内部值，这里再取负回「俯视顺时针」）
      const K = window.MN_PROP_KINDS[o.kind];
      const w = Math.max(0.05, +o.w || 1), d = Math.max(0.05, +o.d || 1), h = Math.max(0.05, +o.h || 1);
      st.scene.props.push({
        id: uid(), name: K.name || o.kind, kind: o.kind,
        x: o.x - w / 2, y: o.z - d / 2, w, d, h, color: '',
        rot: ((-(+o.rot || 0)) % 360 + 360) % 360, hidden: false,
      });
    } else if (o.type === 'prop') {
      // 其他道具按形状标称尺寸还原成“造物”（方块家具）
      const NOM = { box: [0.8, 0.8, 0.8], pillar: [0.4, 0.4, 2.4], table: [1.3, 0.85, 0.75], door: [1.24, 0.3, 2.1], window: [2.4, 0.3, 2.4], sofa: [1.6, 0.85, 0.75], tree: [1.2, 1.2, 2.8] };
      const n = NOM[o.shape] || NOM.box;
      const s = Math.min(3, Math.max(0.3, +o.scale || 1));
      const w = n[0] * s, d = n[1] * s, h = n[2] * s;
      st.scene.props.push({ id: uid(), name: o.shape === 'box' ? '造物' : o.shape, x: o.x - w / 2, y: o.z - d / 2, w, d, h, color: '', hidden: false });
    } else if (o.type === 'actor') {
      const P2A = { stand: '站立', walk: '走路', run: '运动', turn: '站立', sit: '坐下' };
      st.scene.persons.push({
        id: uid(), name: o.name || '人物', x: o.x, y: o.z, sitH: Math.max(0, Math.min(1.6, +o.sitH || 0)),
        rot: ((90 - (+o.rot || 0)) % 360 + 360) % 360, scale: Math.max(0.3, Math.min(3, +o.scale || 1)),
        /* 白模现在直接用场景库体型建模，H 由 buildActor 内部乘，读回导演台绝不能再乘一次 */
        build: o.build || o.buildName || '标准', buildName: o.buildName || o.build || '标准',
        color: o.color || '#2e7cf6', pose: P2A[o.action] || '站立',
        face: o.face == null ? 1 : o.face, faceDir: o.faceDir || 0, jump: o.jump || 0, hidden: false,
        ...(o.joints && Object.keys(o.joints).length ? { joints: Object.assign({}, o.joints) } : {}),
      });
    }
  }
  /* mnToShotScene 把场景平移到了原点；读回导演台时要平移回原来的网格位置 */
  const C = (scene && scene.center) || { x: 0, z: 0 };
  if (C.x || C.z) {
    st.scene.walls.forEach(w => { w.x1 += C.x; w.x2 += C.x; w.y1 += C.z; w.y2 += C.z; });
    st.scene.props.forEach(p => { p.x += C.x; p.y += C.z; });
    st.scene.persons.forEach(p => { p.x += C.x; p.y += C.z; });
    st.scene.lights.forEach(p => { p.x += C.x; p.y += C.z; });
  }
  if (scene && scene.light) {
    st.sun = {
      on: (+scene.light.int ?? 1) > 0.05,
      dir: +scene.light.az || 300,
      alt: Math.min(85, Math.max(5, +scene.light.el ?? 53)),
    };
  }
  if (scene && scene.cam && scene.cam.fov) st.camera.fov = Math.min(90, Math.max(25, +scene.cam.fov));
  return st;
}

/* ============================================================
 * 格式转换二：喵咛场景 → 白模场景（shot.scene）
 * 房间 → 四面墙；墙 → 墙（rot = -θ）；造物 → box（等比缩放）；
 * 人物 → actor（yaw = 90 - rot）；光源 → lamp；太阳 → light。
 * ============================================================ */
export function mnToShotScene(st) {
  const sc = (st && st.scene) || {};
  const objects = [];
  const push = (o) => { if (o && isFinite(o.x) && isFinite(o.z)) objects.push(o); };

  /* 墙：显式墙定义（sc.walls，带门洞）优先。
     ⚠ 以前不管有没有 sc.walls，都先按 rooms 砌满四面实心墙，
     于是「北/西/东三面 + 门洞」之上又盖了一层四面墙：
     ① 门洞被实心墙堵死，柳寒从门口进来那镜看到的是墙；
     ② 机位那一侧（南墙）也被砌上，机位退到房间外就被自己的南墙挡死
        —— 实测第 1 镜画面右半幅全是空的、左半幅被墙切掉。
     现在：有显式墙就只砌显式墙；没有（老数据 / 手搭的房间）才按 rooms 补四面。 */
  const wallLen = w => Math.hypot((w.x2 || 0) - (w.x1 || 0), (w.y2 || 0) - (w.y1 || 0));
  const hasExplicitWalls = (sc.walls || []).some(w => wallLen(w) >= 0.05);
  if (!hasExplicitWalls) {
    (sc.rooms || []).forEach(r => {
      const h = Math.max(1.5, Math.min(2.4, +r.h || 4));
      const w = Math.max(0.5, +r.w || 1), d = Math.max(0.5, +r.d || 1);
      push({ type: 'prop', shape: 'wall', x: r.x + w / 2, z: r.y, rot: 0, w, h });
      push({ type: 'prop', shape: 'wall', x: r.x + w / 2, z: r.y + d, rot: 0, w, h });
      push({ type: 'prop', shape: 'wall', x: r.x, z: r.y + d / 2, rot: -90, w: d, h });
      push({ type: 'prop', shape: 'wall', x: r.x + w, z: r.y + d / 2, rot: -90, w: d, h });
    });
  }
  (sc.walls || []).forEach(w => {
    const L = Math.hypot((w.x2 || 0) - (w.x1 || 0), (w.y2 || 0) - (w.y1 || 0));
    if (L < 0.05) return;
    const th = Math.atan2((w.y2 || 0) - (w.y1 || 0), (w.x2 || 0) - (w.x1 || 0));
    push({ type: 'prop', shape: 'wall', x: ((w.x1 || 0) + (w.x2 || 0)) / 2, z: ((w.y1 || 0) + (w.y2 || 0)) / 2, rot: -th / DEG, w: L, h: Math.max(1.5, Math.min(2.4, +w.h || 2.6)) });
  });
  (sc.props || []).forEach(p => {
    if (p.hidden) return;
    const w = Math.max(0.05, +p.w || 1), d = Math.max(0.05, +p.d || 1), h = Math.max(0.05, +p.h || 1);
    /* 有道具库种类 → 直接把 kind 与真实尺寸/朝向交给白模，按同一套多部件建模预演 */
    const kind = window.MN_kindOf ? window.MN_kindOf(p) : (p.kind || null);
    if (kind && window.MN_PROP_KINDS && window.MN_PROP_KINDS[kind] && window.MN_propCenter) {
      const ct = window.MN_propCenter(p);
      push({ type: 'prop', shape: 'kind', kind, id: p.id, name: p.name || '', x: ct.x, z: ct.y, w, d, h, rot: -((+p.rot || 0)), scale: 1, liftY: Math.max(0, +p.liftY || 0) });
      return;
    }
    /* 按长宽高比例认回原始形状：桌/沙发/门/窗/树/柱 —— 预演时还原真实家具，
     * 否则所有造物一律渲染成方块，「用场景预演」等于白搭 */
    const CAND = [
      ['door', 1.24, 0.3, 2.1], ['window', 2.4, 0.3, 2.4], ['table', 1.3, 0.85, 0.75],
      ['sofa', 1.6, 0.85, 0.78], ['pillar', 0.4, 0.4, 2.4], ['tree', 1.2, 1.2, 2.8], ['lamp', 0.3, 0.3, 2.0],
    ];
    let best = null, bestErr = Infinity;
    for (const [shape, cw, cd, ch] of CAND) {
      const err = (Math.abs(w - cw) + Math.abs(d - cd) + Math.abs(h - ch)) / (cw + cd + ch);
      if (err < bestErr) { bestErr = err; best = [shape, cw]; }
    }
    const shape = (bestErr < 0.3) ? best[0] : 'box';
    const base = shape === 'box' ? 0.8 : best[1];
    const s = Math.min(3, Math.max(0.3, w / base));
    push({ type: 'prop', shape, id: p.id, name: p.name || '', x: (+p.x || 0) + w / 2, z: (+p.y || 0) + d / 2, rot: 0, scale: s, liftY: Math.max(0, +p.liftY || 0) });
  });
  (sc.persons || []).forEach(pe => {
    if (pe.hidden) return;
    const A2P = { '站立': 'stand', '走路': 'walk', '运动': 'walk', '坐下': 'sit', '招手': 'stand', '躺下': 'sit' };
    /* 运动轨迹：带上路径与速度，运镜预演 / 动态分镜里人物会沿轨迹走动 */
    const pathPts = (pe.path || []).map(q => ({ x: +q.x || 0, z: +q.y || 0 }));
    const hasPath = pathPts.length >= 2;
    push({
      type: 'actor', id: pe.id, name: pe.name || '', x: +pe.x || 0, z: +pe.y || 0,
      /* scale 只保留用户拖的整体放大；体型 H 交给白模里的 BODIES 处理，避免小孩/胖瘦被算两遍 */
      rot: ((90 - (+pe.rot || 0)) % 360 + 360) % 360, scale: Math.max(0.3, Math.min(3, +pe.scale || 1)),
      action: hasPath ? 'walk' : (A2P[pe.pose] || 'stand'),
      /* 场景库人物建模字段：体型 / 主色 / 脸大小 / 转头 / 姿势名，一条都不能丢 */
      build: pe.build || pe.buildName || '标准', buildName: pe.buildName || pe.build || '标准',
      face: pe.face == null ? 1 : pe.face, faceDir: pe.faceDir || 0,
      poseName: pe.pose || '站立', jump: pe.jump || 0,
      /* 坐在家具上：把坐面高度带给白模，预演里人才不会陷进椅子。
         ⚠ 以前写成 `pe.sitOn ? 取值 : 0`，而 space-parse 给的 sitOn 一直是 null
         （它只记了 `on: '主位高背椅'` 这个名字），于是坐姿高度被无条件丢掉 ——
         坐着的人在白模里按「站在地面」画，画面上就是一个空椅子旁边站着个人。
         现在只看 sitH 本身有没有值。 */
      sitH: Math.max(0, Math.min(1.6, +pe.sitH || 0)),
      /* 非主体人物半透明：白模没有景深，旁边的人比主体还大时会抢戏。
         0.22 比 0.30 更接近真实景深虚化后的存在感 —— 0.30 时边缘的人看着像鬼影。 */
      alpha: pe.dim ? 0.22 : 1,
      color: pe.color || '#2e7cf6', name: pe.name || '',
      /* 手持道具：柳寒端的酒具托盘必须跟着人走，不能只写在台词里 */
      ...(pe.held && pe.held.length ? { held: pe.held.map(h => ({ ...h })) } : {}),
      /* 逐关节角度带给白模预演，不然导演台里摆好的动作一进预演就打回原形 */
      ...(pe.joints && Object.keys(pe.joints).length ? { joints: Object.assign({}, pe.joints) } : {}),
      ...(hasPath ? { path: pathPts, speed: +pe.speed || 1.2 } : {}),
    });
  });
  (sc.lights || []).forEach(l => {
    if (l.hidden) return;
    /* light:true → 白模里只在灯的高度画一颗小光球，不要变成一根立在画面中间的落地灯 */
    push({ type: 'prop', shape: 'lamp', light: true, id: l.id, name: l.name || '', h: Math.max(0.6, Math.min(6, +l.h || 2.5)), x: +l.x || 0, z: +l.y || 0, rot: 0, scale: 1 });
  });

  const sun = st.sun || {};
  const light = { az: +sun.dir || 300, el: Math.min(85, Math.max(5, +sun.alt ?? 53)), int: sun.on === false ? 0.35 : 1 };

  /* ---------- 场景居中 ----------
     白模的机位系统是「围着原点搭台」的：固定机位在 (0,1.7,7) 看向原点、自由机位绕原点转、
     摇臂/环绕/拉远都以原点为中心。用户搭的景可能落在网格任何角落，直接送进预演就只剩边角料。
     所以把整份场景平移到以原点为中心；原中心存进 scene.center，回读导演台时再平移回去。 */
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const o of objects) {
    const hx = o.type === 'actor' ? 0.4 : (o.shape === 'wall' ? Math.abs(+o.w || 3) / 2 + 0.3 : Math.abs(+o.w || 1) / 2);
    const hz = o.type === 'actor' ? 0.4 : (o.shape === 'wall' ? 0.4 : Math.abs(+o.d || 1) / 2);
    minX = Math.min(minX, o.x - hx); maxX = Math.max(maxX, o.x + hx);
    minZ = Math.min(minZ, o.z - hz); maxZ = Math.max(maxZ, o.z + hz);
  }
  const center = isFinite(minX) ? { x: (minX + maxX) / 2, z: (minZ + maxZ) / 2 } : { x: 0, z: 0 };
  if (center.x || center.z) {
    for (const o of objects) {
      o.x -= center.x; o.z -= center.z;
      if (Array.isArray(o.path)) o.path.forEach(q => { q.x -= center.x; q.z -= center.z; });
    }
  }

  /* ---------- 机位：导演台「存镜头」时的那台相机 ----------
     MN3D.getCamera() = {theta, phi, r, tx, ty, tz}，eye = target + r(sinφcosθ, cosφ, sinφsinθ)。
     白模自由机位 = eye(az, dist, h) 绕原点 → az = 90° - θ、dist = r·sinφ、h = ty + r·cosφ。 */
  const dirShots = (st.directorShots || []).filter(s => s && s.cam);
  const dc = dirShots.length ? dirShots[dirShots.length - 1].cam : null;
  /* 视野：优先用机位自己带的（= 这一镜的景别视野），没有才退回场景默认。
     ⚠ 以前一律用 st.camera.fov（默认 30/55），把景别算好的 fov 丢了：
       中景本该 27°，实际按 30~55 拍，人缩成一小条、四周全是空场。 */
  const fovScene = Math.min(90, Math.max(25, +((st.camera || {}).fov) || 55));
  const fov = (dc && isFinite(+dc.fov) && +dc.fov >= 10) ? Math.min(90, +dc.fov) : fovScene;
  const cam = dc && isFinite(dc.theta) && isFinite(dc.r)
    ? {
        az: (((90 - (dc.theta * 180) / Math.PI) % 360) + 360) % 360,
        dist: Math.max(1.2, Math.abs(dc.r * Math.sin(dc.phi || 1.0))),
        h: Math.max(0.3, (+dc.ty || 0) + Math.abs(dc.r * Math.cos(dc.phi || 1.0))),
        fov,
        /* 把「看向哪里」一起带过去。以前只留机位高度，目标点蒸发，
           白模渲染只能写死看 1.15m —— 特写就拍成肚子了。
           ⚠ 目标点必须跟对象一起平移：上面把整份场景挪到以原点为中心了，
             机位目标不动就会和人差出一整个房间中心，画面上表现为「人全在画外」。 */
        tx: (+dc.tx || 0) - center.x, ty: (+dc.ty || 0), tz: (+dc.tz || 0) - center.z,
      }
    : { az: 25, dist: 7.5, h: 1.8, fov, tx: 0, ty: 1.15, tz: 0 };

  return {
    base: 'plain',
    floor: (sc.ground && sc.ground.color) || '',
    objects, light, cam, cams: [],
    center,
    /* 剖开前方外墙：导演台里勾了就跟着走；没勾但有 3 面以上墙（= 房间）时默认剖开，
       否则机位一退就被自己搭的墙糊住整个画面，用户看到的是「一面大白墙」 */
    cutaway: !!(st.camera && st.camera.cutaway) || objects.filter(o => o.shape === 'wall').length >= 3,
  };
}

/* ============================================================
 * 浮层承载
 * ============================================================ */
let ovEl = null;
let curShot = null;
let curOnSaved = null;
let libraryMode = false;
let curLibId = null;      // 从场景库「打开编辑」进来时，记住改的是哪一条

function buildOverlay() {
  ovEl = document.createElement('div');
  ovEl.className = 'sb-mn-overlay';
  ovEl.id = 'sbMnOverlay';
  ovEl.innerHTML = `
    <div class="mn-root" id="mnRoot"></div>
    <div class="sb-mn-dock" id="sbMnDock">
      <button class="sb-mn-fold" id="sbMnFold" title="收起工具条（挡画面时用）">▾</button>
      <span class="sb-mn-dock-tip" id="sbMnTip">搭建好后点「保存到镜头」——运镜预演 / 动态分镜就会用这个场景</span>
      <button class="btn btn-ghost btn-sm" id="sbMnAi">🤖 AI 搭景</button>
      <button class="btn btn-ghost btn-sm" id="sbMnEnv" title="导入一张场景图，看图反推成 3D 景">🖼 环境图</button>
      <button class="btn btn-ghost btn-sm" id="sbMnLib">📚 存入场景库</button>
      <button class="btn btn-primary btn-sm" id="sbMnSave">💾 保存到镜头</button>
      <button class="btn btn-ghost btn-sm" id="sbMnClose">直接返回</button>
      <span class="sb-mn-fold-only">
        <button class="btn btn-ghost btn-sm" id="sbMnFoldShot" title="把当前画面存成 PNG">📷 截图</button>
        <button class="btn btn-ghost btn-sm" id="sbMnFoldGrid" title="镜头册每个机位各拍一张，拼成一张">🎞 机位组图</button>
      </span>
    </div>`;
  document.body.appendChild(ovEl);
  ovEl.querySelector('#sbMnSave').onclick = () => saveAndClose();
  /* ⚠️ 不能直接绑 saveToLibrary：click 事件对象会被当成 st0 传进去，场景被判空 */
  ovEl.querySelector('#sbMnLib').onclick = () => saveToLibrary();
  ovEl.querySelector('#sbMnAi').onclick = () => runAiBuild();
  ovEl.querySelector('#sbMnEnv').onclick = async () => {
    const { openEnvImport } = await import('./env-import-ui.js');
    openEnvImport({ inDirector: true });
  };
  /* 直接返回：有未保存改动先拦一下（从场景库打开编辑的尤其容易白改） */
  /* 直接返回：有未保存改动先拦一下——但不弹原生 confirm（会挡住点击、也拖死自动化），改成再点一次 */
  ovEl.querySelector('#sbMnClose').onclick = (e) => {
    const b = e.currentTarget;
    if (isBuilderDirty() && !b.dataset.armed) {
      b.dataset.armed = '1';
      b.textContent = '真的返回？再点一次';
      toast('改动还没保存，再点一次就真的返回（会丢掉这次改动）', 'warn');
      setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = '直接返回'; } }, 4000);
      return;
    }
    closeOverlay();
  };
  ovEl.querySelector('#sbMnFold').onclick = () => setFolded(!ovEl.classList.contains('folded'));
  ovEl.querySelector('#sbMnFoldShot').onclick = () => window.mnSnapCurrent && window.mnSnapCurrent();
  ovEl.querySelector('#sbMnFoldGrid').onclick = () => window.mnSnapAllCams && window.mnSnapAllCams();
}

/* 停靠条收起：只留「展开 + 截图 + 机位组图 + 保存」一个小药丸，
   顺带把下面那行 俯视/斜视/正视… 也藏掉，画面就干净了。状态记在本地。 */
const FOLD_KEY = 'bdm_sb_fold_v1';
function setFolded(on) {
  if (!ovEl) return;
  ovEl.classList.toggle('folded', !!on);
  const b = ovEl.querySelector('#sbMnFold');
  if (b) {
    b.textContent = on ? '▸' : '▾';
    b.title = on ? '展开工具条' : '收起工具条（挡画面时用）';
  }
  /* 视图控制条用 CSS 一起藏（这里不直接改 style：导演台是异步建的，此刻可能还不存在） */
  try { localStorage.setItem(FOLD_KEY, on ? '1' : '0'); } catch (e) { }
}

/* ============================================================
 * AI 搭景（逐镜确认）：按本镜描述生成场景 + 机位 + 人物走位
 * 只注入导演台做草稿，不落库 —— 用户看过 2D/3D 再点「保存到镜头」
 * ============================================================ */
let aiBusy = false;
const nameOf = (list, key) => (list.find(x => x.key === key) || {}).name || '';

async function runAiBuild() {
  if (aiBusy) return;
  const btn = ovEl.querySelector('#sbMnAi'), tip = ovEl.querySelector('#sbMnTip');
  const st = window.miaoningGetScene ? window.miaoningGetScene() : null;
  if (!st || !window.AI_SCENE) { toast('导演台还没准备好，稍等一下再试', 'warn'); return; }
  const settings = (window.__bdm && window.__bdm.settings) || {};
  if (!settings.api || !settings.api.url || !settings.api.model) {
    toast('先在「设置 → AI 接口」填好地址和模型名，再回来点 AI 搭景', 'warn');
    return;
  }
  const sc0 = st.scene || {};
  const has = ((sc0.rooms || []).length + (sc0.walls || []).length + (sc0.props || []).length + (sc0.persons || []).length) > 0;
  if (has && !(await confirmDlg('AI 搭景会覆盖当前这套搭建（只是草稿，没点「保存到镜头」前都不算数）。继续？', { okText: '覆盖并重搭' }))) return;

  aiBusy = true; btn.disabled = true; btn.textContent = '🤖 搭景中…';
  if (tip) tip.textContent = 'AI 正在按本镜描述搭景（一般 10~40 秒）…';
  try {
    const p = (window.__bdm && window.__bdm.active) || {};
    const shots = p.shots || [];
    const idx = curShot ? shots.findIndex(s => s.id === curShot.id) : -1;
    const r = await window.AI_SCENE.build({
      shot: curShot || { desc: sc0.title || '' },
      project: p, index: idx,
      sceneKey: (curShot && curShot.sceneKey) || '',
      sizeName: nameOf(SHOT_SIZES, (curShot || {}).shotSize) || '中景',
      moveName: nameOf(CAMERA_MOVES, (curShot || {}).cameraMove) || '固定',
      angleName: nameOf(ANGLES, (curShot || {}).angle) || '平视',
      prevDesc: idx > 0 ? (shots[idx - 1].desc || '') : '',
      nextDesc: idx >= 0 && idx < shots.length - 1 ? (shots[idx + 1].desc || '') : '',
      prevScene: (() => {
        /* 连戏：把上一镜搭好的空间压成一行喂给 AI，让它沿用同一套房间与家具位置 */
        const ps = idx > 0 && shots[idx - 1].mnState && shots[idx - 1].mnState.scene;
        if (!ps) return '';
        const rooms = (ps.rooms || []).map(r => `${r.name || '房间'}(${r.x},${r.y} ${r.w}×${r.d})`).join('、');
        const props = (ps.props || []).map(p => `${p.name}@(${(+p.x).toFixed(1)},${(+p.y).toFixed(1)})`).slice(0, 10).join('、');
        const ps2 = (ps.persons || []).map(p => `${p.name}@(${(+p.x).toFixed(1)},${(+p.y).toFixed(1)})`).slice(0, 4).join('、');
        return [rooms && '房间 ' + rooms, props && '家具 ' + props, ps2 && '人物 ' + ps2].filter(Boolean).join('；');
      })(),
      libraryNames: (p.scenes || []).map(x => x.name).slice(0, 6),
      settings,
    });
    if (window.MN && window.MN.renderAll) window.MN.renderAll();
    toast('AI 草稿搭好了：' + r.summary, 'ok');
    if (r.issues && r.issues.length) toast('已自动修正：' + r.issues.join('；'), 'warn');
    if (tip) tip.textContent = 'AI 草稿已就位 —— 看看 2D / 立起来看 3D，满意点「💾 保存到镜头」，不满意点「🤖 重搭」';
    btn.textContent = '🤖 重搭';
  } catch (e) {
    console.error('[AI 搭景]', e);
    toast('AI 搭景失败：' + (e.message || e), 'warn');
    if (tip) tip.textContent = '搭建好后点「保存到镜头」——运镜预演 / 动态分镜就会用这个场景';
  } finally {
    aiBusy = false; btn.disabled = false;
    if (btn.textContent === '🤖 搭景中…') btn.textContent = '🤖 AI 搭景';
  }
}

function closeOverlay() {
  if (!ovEl) return;
  window.mnOrbitStop && window.mnOrbitStop();   // 关掉浮层要停掉环绕，否则 rAF 一直在后台跑
  ovEl.classList.remove('open');
  document.body.classList.remove('sb-mn-open');
}

/* 导演台顶栏「返回桌面」的出口。
   miaoning.js 里那个按钮写的是 if (window.__mnExit) __mnExit(); else if (window.goto) goto('chat')，
   但整个工程没有任何地方给这两个赋值 —— 于是点「返回桌面」静默无反应（用户反馈的问题）。
   由宿主（本浮层）注册真正的退出动作：收起浮层 + 回到桌面路由。 */
window.__mnExit = function () {
  try { closeOverlay(); } catch (e) { /* 浮层没建好也继续往下走 */ }
  /* 回到项目台：优先用站点的 hash 路由，其次直接改 hash */
  try {
    if (typeof window.goto === 'function') { window.goto('home'); return; }
    const m = location.hash.match(/^#\/([^/?#]+)/);
    if (!m || m[1] !== 'home') location.hash = '#/home';
    else window.dispatchEvent(new HashChangeEvent('hashchange'));
  } catch (e) { location.hash = '#/home'; }
};

/* 镜头册最新截图 → 挂成镜头参考图（白模预演时可替换白模） */
async function attachLatestShot(st) {
  const shots = (st && st.directorShots) || [];
  if (!shots.length || !window.__bdm || !curShot) return;
  const last = shots[shots.length - 1];
  const img = last && (last.image || last.url);
  if (!img || typeof img !== 'string' || img.indexOf('data:image') !== 0) return;
  try {
    const res = await fetch(img);
    const blob = await res.blob();
    await window.__bdm.attachImage(curShot.id, blob);
  } catch (e) { console.warn('[场景搭建] 参考图挂载失败', e); }
}

/* 场景快照瘦身：镜头册截图是 base64 PNG，整包塞进 localStorage 会爆 5MB 配额，
   所以只留机位参数（cam/name），图片本身已经挂在镜头的参考图里了。 */
/* 进搭建时记一份场景快照，返回时对比一下就知道有没有白改 */
let openSnap = '';
export function markBuilderSnap() {
  try { openSnap = (window.MN && window.MN.state) ? JSON.stringify(window.MN.state.scene) : ''; } catch (e) { openSnap = ''; }
}
export function isBuilderDirty() {
  try {
    if (!openSnap || !window.MN || !window.MN.state) return false;
    return JSON.stringify(window.MN.state.scene) !== openSnap;
  } catch (e) { return false; }
}
function slimMnState(st) {
  const copy = JSON.parse(JSON.stringify(st));
  copy.directorShots = (copy.directorShots || []).map(s => ({ name: s && s.name, cam: s && s.cam }));
  delete copy.project; delete copy.cuttingDesk; delete copy.cameraPath;
  return copy;
}

/* ---------- 环境图原图：只进 IndexedDB，localStorage 里只留一个 key ----------
   一张全景贴图压完也有 100~300KB，直接塞进 mnState 会被每个镜头复制一份，
   几镜就把 5MB 的 localStorage 撑爆（表现是"保存成功但其实没存进去"）。 */
function srcHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i += 11) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + '_' + s.length;
}
function dataURLToBlob(u) {
  const i = u.indexOf(',');
  const bin = atob(u.slice(i + 1));
  const arr = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) arr[k] = bin.charCodeAt(k);
  return new Blob([arr], { type: (u.slice(5, i).split(';')[0] || 'image/jpeg') });
}
/* 存之前：src → IndexedDB，state 里只留 ref/hash（返回副本，不动正在编辑的那份）
   带图的位置有两个：scene.env（环境图）和 scene.ref（垫的参考图），走同一套搬运。 */
const IMG_SLOTS = ['env', 'ref'];
async function refSlotImage(slotObj) {
  if (!slotObj || !slotObj.src || !/^data:/.test(slotObj.src)) return false;
  const h = srcHash(slotObj.src);
  if (slotObj.ref && slotObj.hash === h) { delete slotObj.src; return true; }
  let key = null;
  try { key = await window.__bdm.putImage(dataURLToBlob(slotObj.src)); } catch (err) { key = null; }
  if (!key) return false;                       /* IDB 挂了就不搬，宁可占点 localStorage */
  slotObj.ref = key; slotObj.hash = h; delete slotObj.src;
  return true;
}
export async function refEnvState(st) {
  if (!st || !st.scene) return st;
  const has = IMG_SLOTS.some(k => st.scene[k] && st.scene[k].src && /^data:/.test(st.scene[k].src));
  if (!has) return st;
  const copy = JSON.parse(JSON.stringify(st));
  for (const k of IMG_SLOTS) await refSlotImage(copy.scene[k]);
  return copy;
}
/* 打开时：ref → 原图（图丢了就把这一槽摘掉，退回纯白模，别留一个黑背景/空垫图） */
function blobToDataURL(blob) {
  return new Promise(res => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result));
    fr.onerror = () => res(null);
    fr.readAsDataURL(blob);
  });
}
export async function resolveEnvState(st) {
  if (!st || !st.scene) return st;
  for (const k of IMG_SLOTS) {
    const e = st.scene[k];
    if (!e || e.src || !e.ref) continue;
    let blob = null;
    try { blob = await window.__bdm.getImage(e.ref); } catch (err) { blob = null; }
    if (!blob) { delete st.scene[k]; continue; }
    e.src = await blobToDataURL(blob);
    if (!e.src) delete st.scene[k];
  }
  return st;
}
/* 导出成 JSON 文件时把原图塞回去：ref 只是这台电脑 IndexedDB 的编号，换台机器就是死链。
   返回改了多少处，让调用方能提示一句。 */
export async function inlineEnvForExport(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 7 || !window.__bdm) return 0;
  if (Array.isArray(node)) {
    let n = 0;
    for (const v of node) n += await inlineEnvForExport(v, depth + 1);
    return n;
  }
  let n = 0;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (IMG_SLOTS.indexOf(k) >= 0 && v && typeof v === 'object' && v.ref && !v.src) {
      const url = await blobToDataURL(await window.__bdm.getImage(v.ref).catch(() => null));
      if (url) { v.src = url; n++; }
    } else {
      n += await inlineEnvForExport(v, depth + 1);
    }
  }
  return n;
}
/* 导入的反方向：文件里带的原图立刻转存进 IndexedDB，别让它躺在 localStorage 里占额度 */
export async function refEnvEverywhere(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 7 || !window.__bdm) return 0;
  if (Array.isArray(node)) {
    let n = 0;
    for (const v of node) n += await refEnvEverywhere(v, depth + 1);
    return n;
  }
  let n = 0;
  for (const k of Object.keys(node)) {
    const v = node[k];
    if (IMG_SLOTS.indexOf(k) >= 0 && v && typeof v === 'object' && v.src && !v.ref && /^data:/.test(v.src)) {
      let key = null;
      try { key = await window.__bdm.putImage(dataURLToBlob(v.src)); } catch (e) { key = null; }
      if (key) { v.ref = key; v.hash = srcHash(v.src); delete v.src; n++; }
    } else {
      n += await refEnvEverywhere(v, depth + 1);
    }
  }
  return n;
}

async function saveAndClose() {
  const st = window.miaoningGetScene ? window.miaoningGetScene() : null;
  if (!st) { toast('导演台还没准备好，稍等一下再试', 'warn'); return; }
  /* 存镜头前把穿家具的走位绕一遍：预演和导出的 mp4 里人不会从茶几/沙发里穿过去 */
  try {
    if (window.MN_LAYOUT && st.scene) {
      const routed = window.MN_LAYOUT.routeAllPaths(st.scene);
      if (routed.count) { toast('已把 ' + routed.count + ' 条走位绕开家具', 'ok'); if (window.renderAll) window.renderAll(); }
    }
  } catch (e) { console.warn('[存镜头] 走位避障失败', e); }
  const scene = mnToShotScene(st);
  const has = scene.objects.length > 0;
  /* 独立建景模式（从场景库进入，没有绑定镜头）：只入库 */
  if (libraryMode || !curShot) { saveToLibrary(st, scene, has); return; }
  const stSave = await refEnvState(st);
  window.__bdm.updateShot(curShot.id, {
    scene: has ? scene : null,
    /* 2026-10-26：额外存一份导演台原生状态。
       否则「房间」保存后再打开会变成 4 面墙（房间概念丢失），改不动了。 */
    mnState: has ? slimMnState(stSave) : null,
    sceneId: null,       // 本镜自己改过的场景 → 与场景库条目解绑（库里的仍保留）
    autoBuiltAt: null,   // 手动存过就不再挂「🎬 自动搭景」的标，卡片说的是「这一镜是你自己定的」
    ...(has ? { cameraMove: 'free' } : {}),
  });
  window.__bdm.addXP(3, '搭建场景');
  attachLatestShot(st);
  toast(has ? '场景已保存到本镜 🏗（镜头册截图已挂为参考图）' : '已清空本镜场景', 'ok');
  closeOverlay();
  if (curOnSaved) curOnSaved();
}

/* 存入项目场景库：之后任何镜头都能一键套用同一个景 */
async function saveToLibrary(st0, scene0, has0) {
  const st = st0 || (window.miaoningGetScene ? window.miaoningGetScene() : null);
  if (!st) { toast('导演台还没准备好', 'warn'); return; }
  const scene = scene0 || mnToShotScene(st);
  const has = has0 != null ? has0 : scene.objects.length > 0;
  if (!has) { toast('先搭点东西再存场景库', 'warn'); return; }
  const defName = (curShot && (curShot.desc || '').slice(0, 12)) || ('场景 ' + ((window.__bdm.scenes || []).length + 1));
  /* 从场景库「打开编辑」进来的：直接覆盖那一条，不再问名字（改名在场景库卡片上做） */
  const editing = curLibId && window.__bdm.findScene(curLibId);
  let name;
  if (editing) name = editing.name;
  else name = await askText({
    title: '存入场景库',
    label: '场景名称（之后任意镜头都能套用）',
    value: defName,
    placeholder: '例如：客厅 A / 街角 / 教室',
    okText: '存入',
  });
  if (name == null) return;
  const shots = (st.directorShots || []);
  /* 缩略图：优先用镜头册最后一张；没有就当场从 3D 抓一张 —— 场景库卡片不该是空白方块 */
  let thumb = shots.length ? (shots[shots.length - 1].image || shots[shots.length - 1].url) : null;
  if (!thumb && window.MN3D && MN3D.ok) {
    try { if (window.MN.state.view.mode !== '3d' && window.setMode) window.setMode('3d'); thumb = MN3D.capture(); } catch (e) { console.warn('[场景库] 缩略图抓取失败', e); }
  }
  const stRef = await refEnvState(st);
  const it = window.__bdm.saveScene({ id: editing ? editing.id : undefined, name: name.trim() || defName, scene, mnState: stRef, thumb: typeof thumb === 'string' ? thumb : null });
  /* 当前镜头同时指向这条场景，便于「这个景用在哪几镜」统计 */
  if (curShot && !libraryMode) {
    window.__bdm.updateShot(curShot.id, { scene, mnState: slimMnState(stRef), sceneId: it.id, cameraMove: 'free' });
  }
  window.__bdm.addXP(4, '存入场景库');
  attachLatestShot(st);
  toast(editing ? `已更新场景库「${it.name}」📚（套用过的镜头没被改动）` : `已存入场景库「${it.name}」，任意镜头都能套用 📚`, 'ok');
  closeOverlay();
  if (curOnSaved) curOnSaved();
}

/* ============================================================
 * 对外入口（views-core.js 的「🏗 场景搭建」按钮调用）
 * ============================================================ */
export function openSceneBuilder(shot, onSaved, opts = {}) {
  curShot = shot || null;
  curOnSaved = onSaved || null;
  curLibId = (opts && opts.editId) || null;
  libraryMode = !!(opts && opts.library) || !shot || !!curLibId;
  const libItem = curLibId && window.__bdm ? window.__bdm.findScene(curLibId) : null;
  if (curLibId && !libItem) { toast('这套景已经不在了（可能被删了或换了项目）', 'warn'); curLibId = null; }
  /* 新手教程是弹窗层（z-index 高于搭建浮层），会挡住画布点击 —— 进搭建时自动收起 */
  document.querySelectorAll('.modal-ov').forEach(o => {
    if (o.querySelector('#tuLayout') || o.querySelector('#tuBox')) { o.remove(); try { localStorage.setItem('bdm_tutorial_v2', '1'); } catch (e) { } }
  });
  if (!ovEl) buildOverlay();
  ovEl.classList.add('open');
  /* 上次收着的话，这次进来还是收着 */
  let wasFolded = false;
  try { wasFolded = localStorage.getItem(FOLD_KEY) === '1'; } catch (e) { }
  setFolded(wasFolded);
  document.body.classList.add('sb-mn-open');
  /* 停靠条按模式切换文案：独立建景没有「镜头」可存 */
  const tip = ovEl.querySelector('#sbMnTip');
  const saveBtn = ovEl.querySelector('#sbMnSave');
  const aiBtn = ovEl.querySelector('#sbMnAi');
  if (aiBtn) aiBtn.textContent = '🤖 AI 搭景';
  if (libraryMode) {
    if (tip) tip.textContent = curLibId
      ? `正在编辑场景库「${libItem.name}」：改完点「保存到场景库」；已经套用过的镜头不会被改动`
      : '独立建景：搭好后「存入场景库」，之后任何镜头都能一键套用';
    if (saveBtn) saveBtn.textContent = curLibId ? '💾 保存到场景库' : '💾 存入场景库并返回';
  } else {
    if (tip) tip.textContent = '搭建好后点「保存到镜头」——运镜预演 / 动态分镜就会用这个场景';
    if (saveBtn) saveBtn.textContent = '💾 保存到镜头';
  }

  (async () => {
    try {
      if (typeof window.loadMiaoning !== 'function') {
        toast('导演台模块没加载上，请刷新页面重试', 'warn');
        return;
      }
      if (!window.MN || !window.MN.built) await window.loadMiaoning();
      // 主题跟随宿主（曜夜=暗）；之后可用玩具自己的月亮按钮切换
      try {
        const th = window.__bdm && window.__bdm.settings && window.__bdm.settings.theme;
        const root = document.getElementById('mnRoot');
        if (root && th === 'obsidian') root.dataset.mnTheme = 'dark';
      } catch (e) { /*  ignore */ }
      /* 优先用导演台原生快照（房间/墙/道具原样回来）；
         老数据只有白模 scene 才走格式转换；场景库条目也一样（先 mnState，再 scene） */
      const seedShot = curShot ? curShot.scene : (libItem ? libItem.scene : null);
      const seedState = (curShot && curShot.mnState && curShot.mnState.scene) ? curShot.mnState
        : (libItem && libItem.mnState && libItem.mnState.scene) ? libItem.mnState : null;
      const st = await resolveEnvState(seedState || shotSceneToMn(seedShot, curShot || libItem || { desc: '新场景' }));
      if (libItem && st && st.scene) st.title = libItem.name;
      window.miaoningSeed(st);
      markBuilderSnap();
    } catch (e) {
      console.error('[场景搭建] 初始化失败', e);
      toast('导演台初始化失败：' + e.message, 'warn');
    }
  })();
}
