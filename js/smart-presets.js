/* ============================================================
 * 智能预设：把「风格 + 站位 + 节奏」压成一次点击
 * 目标不是堆参数，而是让新手只贴剧本也能拿到能看的结果。
 * ============================================================ */

export const SMART_PRESETS = [
  {
    key: 'auto', name: '🪄 智能识别', short: '按剧本自动挑',
    keys: [],
    style: '',
    stage: '',
    rhythm: '',
  },
  {
    key: 'palace', name: '🏮 古装权谋', short: '暖烛暗调 · 中轴对峙',
    keys: ['古装', '权谋', '烛', '宴', '大人', '主位', '酒', '绣墩', '高背椅'],
    style: '真人实拍，中式木构包间，暖烛暗调，低调布光，权谋对峙感',
    stage: '主位坐姿居中，配角分列两侧，门口人物走入，圆桌作为视觉中心',
    rhythm: '中景交代关系，中近景推情绪，关键台词用固定后极缓推',
  },
  {
    key: 'city', name: '🌧 现代都市', short: '自然光 · 对话正反打',
    keys: ['便利店', '都市', '街道', '雨', '霓虹', '办公室', '地铁', '咖啡'],
    style: '真人实拍，现代都市，自然光与霓虹混合，干净俐落',
    stage: '双人对话为主，正反打站位，动作贴合现实生活动线',
    rhythm: '中近景对白，快切反应，情绪点给特写',
  },
  {
    key: 'noir', name: '🌙 悬疑夜戏', short: '冷蓝夜景 · 慢推窥视',
    keys: ['悬疑', '夜', '暗巷', '追杀', '推理', '监视', '密室'],
    style: '真人实拍，冷蓝夜景，低调硬光，强阴影，压抑悬疑',
    stage: '主体压画幅一侧，前景遮挡与门框窥视，留大面积暗部',
    rhythm: '慢推长镜，关键线索给特写，节奏克制',
  },
  {
    key: 'short', name: '⚡ 短剧爽点', short: '高对比 · 快切情绪',
    keys: ['爽文', '逆袭', '打脸', '反转', '震惊', '立刻', '怒'],
    style: '真人实拍，高对比强情绪，干净背景突出人物反应',
    stage: '主体始终占画面中心，对手压边缘，正反打关系明确',
    rhythm: '快切，反应特写与中近景交替，台词点前置',
  },
];

export function presetNote(p) {
  if (!p) return '';
  return [p.style, p.stage, p.rhythm].filter(Boolean).join('；');
}

/** 按剧本文字自动挑最合适的预设；没命中就用通用叙事，不强行套风格 */
export function detectPreset(text) {
  const s = String(text || '');
  let best = null, bestN = 0;
  for (const p of SMART_PRESETS) {
    if (!p.keys || !p.keys.length) continue;
    const n = p.keys.reduce((acc, k) => acc + (s.indexOf(k) >= 0 ? 1 : 0), 0);
    if (n > bestN) { bestN = n; best = p; }
  }
  return best || SMART_PRESETS[0];
}
