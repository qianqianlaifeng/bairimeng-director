/* ============================================================
 * 环境图 → 导演台空间模型（v1.26.3）
 * ------------------------------------------------------------
 * ENV_IMPORT 看图反推出的是 AI_SCENE 场景：
 *   { rooms, walls, props, persons, lights, ground, sun, camera }
 * 故事板搭景吃的是 space-parse.js 的 SpaceModel：
 *   { room, walls, props, persons, camera, table, heroChair, ... }
 * 这一层把两边接起来 —— 「上传横版场景图」和「剧本一键开拍」
 * 从此走同一条搭景链路，3D 场景库和白模故事板用的是同一套景。
 *
 * 坐标约定两边一致（别改）：
 *   房间/道具 x,y = 未旋转本地框左上角；人物 x,y = 脚底中心；墙 = 两端点。
 *   rot: 0 朝右(+x)、90 朝下(+y)、180 朝左、270 朝上。
 * ============================================================ */
import { roomOf, propCenter, separatePersons } from './space-parse.js';

const num = (v, d = 0) => { const n = +v; return isFinite(n) ? n : d; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const isArr = a => Array.isArray(a) ? a : [];
const textOf = p => String((p && (p.name || p.kind)) || '');

/** AI_SCENE 场景 → SpaceModel。反推没给家具/人物时返回空数组，由 mergeEnvSpace 用剧本解析结果补齐。 */
export function envSceneToSpace(scene = {}, opts = {}) {
  const sc = scene && typeof scene === 'object' ? scene : {};
  const rooms = isArr(sc.rooms);
  const r0 = rooms[0] || {};
  const hint = [sc.title, r0.name, opts.text].filter(Boolean).join(' ');
  const rk = roomOf(hint) || { key: 'void', name: '空场', w: 8, d: 6, h: 3.2 };

  const room = {
    key: rk.key,
    name: r0.name || rk.name,
    x: num(r0.x, 2), y: num(r0.y, 2),
    w: clamp(num(r0.w, rk.w), 2, 30),
    d: clamp(num(r0.d, rk.d), 2, 30),
    h: clamp(num(r0.h, rk.h), 2.2, 6),
    color: r0.color || '',
  };

  const walls = isArr(sc.walls).filter(w => w && isFinite(+w.x1) && isFinite(+w.y1)).map((w, i) => ({
    id: w.id || ('ew' + i),
    name: w.name || ('墙 ' + (i + 1)),
    x1: num(w.x1), y1: num(w.y1), x2: num(w.x2), y2: num(w.y2),
    h: num(w.h, room.h),
    holes: isArr(w.holes).map(h => ({ t: clamp(num(h.t, 0.5), 0, 1), w: clamp(num(h.w, 1), 0.2, 6) })),
  }));

  const props = isArr(sc.props).filter(p => p && isFinite(+p.x)).map((p, i) => {
    const kind = String(p.kind || 'block');
    const nm = String(p.name || kind);
    return {
      id: p.id || ('ep' + i), name: nm, kind,
      x: num(p.x), y: num(p.y),
      w: clamp(num(p.w, 1), 0.05, 12), d: clamp(num(p.d, 0.8), 0.05, 12), h: clamp(num(p.h, 0.9), 0.05, 4),
      rot: ((num(p.rot) % 360) + 360) % 360,
      color: p.color || '', hidden: false,
      __furn: kind, __roomKind: rk.key,
      __lamp: /lamp|light|lantern|灯笼|灯/.test(kind + nm),
      ...(p.round || /圆桌|圆几/.test(nm) ? { __round: true } : {}),
      ...(p.__hero || /主位|高背/.test(nm) ? { __hero: true, __seatH: num(p.seatH, 0.48) } : {}),
    };
  });

  const persons = isArr(sc.persons).filter(p => p && p.name && isFinite(+p.x)).map((p, i) => {
    const pose = String(p.pose || '站立');
    const sit = /坐/.test(pose);
    const build = String(p.build || '标准');
    return {
      id: p.id || ('ea' + i), name: String(p.name),
      x: num(p.x), y: num(p.y),
      rot: ((num(p.rot) % 360) + 360) % 360,
      pose, on: p.on || '',
      build, buildName: p.buildName || build,
      color: p.color || '',
      face: p.face == null ? 1 : p.face, faceDir: num(p.faceDir),
      ...(sit ? { seatH: clamp(num(p.sitH, 0.46), 0.2, 1.4), sitOn: null } : {}),
      ...(isArr(p.path).length >= 2 ? { path: isArr(p.path).map(q => ({ x: num(q.x), y: num(q.y) })), speed: num(p.speed, 1.1) } : {}),
      ...(isArr(p.held).length ? { held: isArr(p.held).map(h => ({ ...h })) } : {}),
      hidden: false,
    };
  });

  const table = props.find(p => /table|desk|counter|桌|案|台/.test(p.kind + p.name)) || null;
  const heroChair = props.find(p => p.__hero) || null;
  const seatProps = props.filter(p => /chair|stool|sofa|bench|椅|墩|凳|座/.test(p.kind + p.name));
  const doors = props.filter(p => /door|门/.test(p.kind + p.name));

  /* camera.az 与 ai-scene.js 一致：0=机位在场景下方(y 大)，90=右侧，180=上方，270=左侧 */
  const cam0 = sc.camera || {};
  const az = num(cam0.az) * Math.PI / 180;
  const dist = clamp(num(cam0.dist, 8), 3, 14);
  const cx = room.x + room.w / 2, cy = room.y + room.d / 2;
  const camera = {
    x: clamp(cx + Math.sin(az) * dist, room.x + 0.2, room.x + room.w - 0.2),
    y: clamp(cy + Math.cos(az) * dist, room.y + 0.2, room.y + room.d - 0.2),
    h: clamp(num(cam0.h, 1.55), 0.4, 4),
    aim: 1.4, rot: 0,
    note: '按场景图视角还原',
  };

  /* ★ 防穿模：看图反推时 AI 常把人直接摆在桌子/柜子里，或者两个人叠在一起。
     和剧本搭景走同一套分离算法：站着的人推开，坐着的人只微调，门/窗/灯笼不算障碍。 */
  if (persons.length) separatePersons(persons, props, room);

  return {
    room, walls, props, persons, camera, table, heroChair, seatProps, doors,
    roomKind: rk, hint,
    standIn: persons.map(p => ({ name: p.name, x: p.x, y: p.y, rot: p.rot, pose: p.pose })),
    __fromEnv: true,
  };
}

/** 把反推的景和剧本解析的景合并：图里有的听图，图里没有的听剧本。
 *  本地起手景只有房间/配色/光位，没有人没有家具 —— 这时候必须靠剧本把人摆回来，
 *  否则「一键开拍」的白模故事板会是一片空房。 */
export function mergeEnvSpace(env, parsed) {
  if (!env) return parsed;
  if (!parsed) return env;
  const props = isArr(env.props).length ? env.props : (parsed.props || []);
  const persons = isArr(env.persons).length ? env.persons : (parsed.persons || []);
  const walls = isArr(env.walls).length ? env.walls : (parsed.walls || []);
  const seatProps = props.filter(p => /chair|stool|sofa|bench|椅|墩|凳|座/.test(textOf(p)));
  const merged = {
    ...env,
    /* 场景语义以剧本为准：用户常先传图再写剧本，传图时没有文字可判，
       roomOf 会落回默认房型；这里用剧本解析出的房型把名称纠正回来。 */
    roomKind: parsed.roomKind || env.roomKind,
    room: { ...env.room, key: (parsed.roomKind || {}).key || env.room.key },
    props, persons, walls,
    table: props.find(p => /table|desk|counter|桌|案|台/.test(textOf(p))) || parsed.table || null,
    heroChair: props.find(p => p.__hero) || parsed.heroChair || null,
    seatProps: seatProps.length ? seatProps : (parsed.seatProps || []),
    doors: isArr(env.doors).length ? env.doors : (parsed.doors || []),
    standIn: persons.map(p => ({ name: p.name, x: p.x, y: p.y, rot: p.rot, pose: p.pose || '站立' })),
    hint: [env.hint, parsed.hint].filter(Boolean).join(' '),
    __fromEnv: true,
  };
  /* 合并后 props 可能换了来源（本地起手景的家具来自剧本），再分离一次 */
  if (persons.length) separatePersons(persons, props, env.room);
  return merged;
}

export { propCenter };
