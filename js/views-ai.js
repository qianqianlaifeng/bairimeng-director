/* ============================================================
 * AI 智能导演台 · 视图
 * 一个输入框 + 一个按钮，把「拆镜 → 去噪 → 配运镜 → 搭景 → 故事板」跑完。
 * ============================================================ */
import { esc, toast, modal } from './ui.js';
import { openGridModal, dataURLToBlob } from './mn-grid.js';
import {
  decideGrid, analyzeAssets, fileToDataURL,
} from './ai-director.js';
/* ★ v1.26.0：导演台换新引擎 —— 拆镜 + 真正的空间解析（房间/家具/站位/走位线一把出） */
import {
  planByAI, planByLocal, applyPlan, generateCellImages, imagePromptFor, colorOf,
} from './director-plan.js';
/* q.qaigc.com 启发：预设不是藏在二级菜单里，而是贴在本子上一点即用 */
import { SMART_PRESETS, detectPreset, presetNote } from './smart-presets.js';
/* v1.26.3：横版场景图 → 3D 景 → 同一套 space 喂给故事板 */
import { envSceneToSpace } from './env-to-space.js';

let store;
export function initViewsAi(s) { store = s; }

const STEPS = ['拆镜', '去噪', '配运镜景别', '搭景摆位', '故事板'];

/* 折线总长（米）——「走位线多长」是导演台有没有真排走位的直观指标 */
function pathLen(pts) {
  let L = 0;
  for (let i = 1; i < (pts || []).length; i++) {
    L += Math.hypot((+pts[i].x || 0) - (+pts[i - 1].x || 0), (+pts[i].y || 0) - (+pts[i - 1].y || 0));
  }
  return L;
}

function stepsHtml(cur = -1, done = false) {
  return `<div class="ai-steps">${STEPS.map((s, i) =>
    `<span class="ai-step ${done || i < cur ? 'ok' : i === cur ? 'on' : ''}">${done || i < cur ? '✓' : i + 1} ${s}</span>`
  ).join('')}</div>`;
}

export function renderAiDirector(container, payload = {}) {
  const p = store.active;
  if (!p) {
    container.innerHTML = `<div class="page-head"><h2>🤖 AI 智能导演台</h2></div>
      <div class="empty-tip">先到「项目台」新建一个项目，再回来一键开拍。</div>`;
    return;
  }

  let plan = null, items = [], assets = [], busy = false, abort = null, lastResult = null;
  let activePreset = SMART_PRESETS[0], lastPresetNote = '';
  /* 上传的场景图：envSpace 直接参与「一键开拍」的搭景，不只躺在 3D 库里 */
  let envSpace = null, envRes = null, envBusy = false;

  const apiOk = !!(store.settings.api && store.settings.api.url && store.settings.api.model);
  const imgOk = !!(store.settings.imageApi && store.settings.imageApi.url && store.settings.imageApi.model);

  container.innerHTML = `
    <div class="page-head">
      <h2>🤖 AI 智能导演台 <span class="dim">· ${esc(p.name)}</span></h2>
      <p class="dim">贴一段剧本或视频提示词，AI 自动去掉没用的信息、拆成分镜、配好运镜景别、把场景搭起来，再按剧情多少拼成宫格故事板。</p>
    </div>

    <div class="ai-status card">
      <span class="tag ${apiOk ? 'ok' : ''}">${apiOk ? '✅ 文本/视觉接口已配置' : '⚪ 文本接口未配置（可用本地拆镜）'}</span>
      <span class="tag ${imgOk ? 'ok' : ''}">${imgOk ? '✅ 生图接口已配置' : '⚪ 生图接口未配置'}</span>
      <div class="spacer"></div>
      <button class="btn btn-ghost btn-sm" id="aiGoSettings">⚙️ 去设置接口</button>
    </div>

    <div class="card ai-card">
      <div class="ai-h">① 一句话开工 <span class="dim">剧本 / 视频提示词 / 分镜提示词 / 时间码表，都能贴</span></div>
      <textarea id="aiText" class="input ai-text" rows="9" placeholder="例：深夜便利店，灯光惨白。店员小林趴在柜台上打瞌睡。自动门叮地开了，一个浑身湿透的女孩走进来，径直走向冰柜拿出一罐冰可乐。小林抬头：外面下雨了吗？女孩没回答，把可乐贴在脸上。"></textarea>
      <div class="ai-opts">
        <label><input type="checkbox" id="aiUseAI" ${apiOk ? 'checked' : ''}> AI 智能拆镜 <span class="dim">（不勾＝本地规则，完全不联网）</span></label>
        <label><input type="checkbox" id="aiBuild" checked> 自动搭建场景 + 机位</label>
        <label><input type="checkbox" id="aiReplace"> 替换现有分镜 <span class="dim">（不勾＝追加）</span></label>
        <label><input type="checkbox" id="aiAutoGrid" checked> 完成后自动弹出宫格故事板</label>
      </div>
      <input id="aiNote" class="input" placeholder="导演额外要求（可空）例：冷色调，多用特写，节奏慢一点" />
      <div class="ai-actions">
        <button class="btn btn-primary" id="aiGo">⚡ 一键开拍</button>
        <button class="btn btn-ghost" id="aiDemo">📝 填个示例</button>
        <div class="spacer"></div>
        <span class="dim" id="aiTip">${apiOk ? 'AI 接口已就绪' : '没配接口也能用，走本地规则'}</span>
      </div>
      <div id="aiProgress"></div>
    </div>

    <div class="card ai-card" id="aiPresetCard">
      <div class="ai-h">🪄 智能预设 <span class="dim">一点就套：风格 + 站位 + 节奏一次填好；不点也会按剧本自动识别</span></div>
      <div class="ai-presets" id="aiPresets">
        ${SMART_PRESETS.map(p => `<button class="ai-preset ${p.key === 'auto' ? 'active' : ''}" data-preset="${p.key}" title="${esc(p.short)}"><b>${esc(p.name)}</b><small>${esc(p.short)}</small></button>`).join('')}
      </div>
      <div class="ai-actions">
        <button class="btn btn-sm" id="aiAutoPreset">✨ 按剧本自动选</button>
        <span class="dim" id="aiPresetTip">当前：智能识别（点“一键开拍”时自动判断）</span>
      </div>
    </div>

    <div class="card ai-card" id="aiEnvCard">
      <div class="ai-h">🖼 横版场景图一键转 3D <span class="dim">传一张图，自动认房间 / 家具 / 人 / 光位，落成能环绕的 3D 景；后面「一键开拍」的故事板也用这套景</span></div>
      <div class="ai-env3d" id="aiEnvDrop" tabindex="0">
        <div class="ai-env3d-ico">🖼</div>
        <div><b>把横版场景图拖到这里</b>，或 <span class="ai-env3d-link" id="aiEnvPick">点这里选图</span> · 也能直接 Ctrl+V 粘截图</div>
        <div class="dim">推荐 16:9 / 2:1（2:1 自动认作 360° 全景）；竖图也能转，只是按背景板处理</div>
      </div>
      <input type="file" id="aiEnvFile" accept="image/*" hidden />
      <div id="aiEnvOut" class="ai-env3d-out"></div>
      <div class="ai-actions">
        <button class="btn btn-ghost btn-sm" id="aiEnvClear" hidden>✕ 清除场景图</button>
        <div class="spacer"></div>
        <span class="dim" id="aiEnvTip">还没传图 · 不传也能用剧本自动搭景</span>
      </div>
    </div>

    <div class="card ai-card">
      <div class="ai-h">② 上传资产图 <span class="dim">角色立绘 / 场景图 / 道具图，可多张；AI 会照着图保持长相和配色</span></div>
      <div class="ai-drop" id="aiDrop" tabindex="0">🖼 把图片拖到这里，或点这里选图 · 也支持 Ctrl+V 粘贴截图</div>
      <input type="file" id="aiFiles" accept="image/*" multiple hidden />
      <div class="ai-assets" id="aiAssetList"></div>
      <div class="ai-actions">
        <button class="btn" id="aiAnalyze">🔍 让 AI 看懂这些图</button>
        <button class="btn btn-ghost" id="aiClearAssets">清空</button>
        <div class="spacer"></div>
        <span class="dim" id="aiAssetTip"></span>
      </div>
    </div>

    <div class="card ai-card" id="aiResultCard" hidden>
      <div class="ai-h">③ 导演台结果 <span class="dim">每一镜都带空间关系 / 角度 / 动作，故事板看得懂</span></div>
      <div id="aiSummary"></div>
      <div id="aiSpace"></div>
      <div id="aiShotList" class="ai-shots"></div>
      <div class="ai-actions">
        <button class="btn btn-primary" id="aiGrid">🎛 宫格故事板</button>
        <button class="btn" id="aiGenImg">🎨 AI 逐格生图${imgOk ? '' : '（先配接口）'}</button>
        <button class="btn btn-ghost" id="aiStop" hidden>⏹ 停止生图</button>
        <button class="btn btn-ghost" id="aiGoBoard">🎞 去分镜板</button>
      </div>
      <div id="aiImgProgress" class="dim"></div>
    </div>`;

  const $ = id => container.querySelector('#' + id);
  const prog = $('aiProgress');
  const resultCard = $('aiResultCard');

  /* ---------- 智能预设：把风格/站位/节奏写进"导演额外要求"，不改用户原文 ---------- */
  function markPreset(p) {
    container.querySelectorAll('[data-preset]').forEach(b => b.classList.toggle('active', b.dataset.preset === p.key));
    $('aiPresetTip').textContent = p.key === 'auto'
      ? '当前：智能识别（点“一键开拍”时自动判断）'
      : '已套用：' + p.name + ' · ' + p.short;
  }
  function applyPreset(p, { silent = false } = {}) {
    activePreset = p;
    markPreset(p);
    const note = p.key === 'auto' ? '' : presetNote(p);
    if (note) {
      const cur = $('aiNote').value.trim();
      const base = (!cur || cur === lastPresetNote) ? '' : cur.replace(lastPresetNote, '').replace(/^[；;，,、\s]+/, '').trim();
      $('aiNote').value = [note, base].filter(Boolean).join('；');
      lastPresetNote = note;
    }
    if (!silent) toast(p.key === 'auto' ? '已切回智能识别' : ('已套用「' + p.name + '」预设'));
  }
  function ensurePresetNote(text) {
    const p = (!activePreset || activePreset.key === 'auto') ? detectPreset(text) : activePreset;
    if (!p || p.key === 'auto') return;
    const note = presetNote(p);
    if (!note) return;
    const cur = $('aiNote').value.trim();
    if (!cur) $('aiNote').value = note;
    else if (!cur.includes(note)) $('aiNote').value = note + '；' + cur;
    lastPresetNote = note;
    markPreset(p);
  }
  container.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => {
    applyPreset(SMART_PRESETS.find(x => x.key === b.dataset.preset) || SMART_PRESETS[0]);
  });
  $('aiAutoPreset').onclick = () => {
    const p = detectPreset($('aiText').value);
    applyPreset(p);
  };

  /* ---------- 🖼 横版场景图 → 3D 场景（v1.26.3） ----------
     一键走完：读图 → AI/本地反推 → 装进可环绕的 3D 场景库 → 把同一套 space
     留给「一键开拍」，这样故事板白模和 3D 景是同一间房、同一批人。 */
  const envDrop = $('aiEnvDrop');
  /* 打开 3D 搭建浮层并等引擎就绪。必须走 openSceneBuilder：
     直接 loadMiaoning 只建引擎不开画布，用户看不到转出来的景。 */
  async function ensureDirector() {
    if (window.MN && window.MN.built && window.MN.state) return;
    const { openSceneBuilder } = await import('./builder.js');
    const shots = (store.active && store.active.shots) || [];
    const shot = shots[shots.length - 1];
    openSceneBuilder(shot || null, () => { }, shot ? {} : { library: true });
    const t0 = Date.now();
    while (Date.now() - t0 < 9000) {
      if (window.MN && window.MN.built && window.MN.state) return;
      await new Promise(r => setTimeout(r, 120));
    }
    throw new Error('3D 场景库没起来，刷新页面再试一次');
  }
  function renderEnvOut() {
    if (!envRes) { $('aiEnvOut').innerHTML = ''; $('aiEnvClear').hidden = true; return; }
    const sc = envRes.obj.scene || {};
    const n = a => (a || []).length;
    const pal = (((envRes.samples || {}).palette) || []).slice(0, 5).map(c => `<i class="ai-env-sw" style="background:${c}"></i>`).join('');
    const ar = (envRes.imgW || 16) / (envRes.imgH || 9);
    $('aiEnvOut').innerHTML = `<div class="ai-env-result">
      <div><b>${esc(envRes.from)}</b> · ${envRes.imgW || '-'}×${envRes.imgH || '-'} ${ar >= 1.15 ? '横版' : '竖/方图'} · ${(envRes.env || {}).mode === 'sphere' ? '360° 全景球' : '背景板'}</div>
      <div>房 ${n(sc.rooms)} · 墙 ${n(sc.walls)} · 家具道具 ${n(sc.props)} · 人物 ${n(sc.persons)} · 灯 ${n(sc.lights)}${pal ? `<span class="ai-env-pal">取色 ${pal}</span>` : ''}</div>
      ${(envRes.issues || []).slice(0, 3).map(x => `<div class="dim">${esc(x)}</div>`).join('')}
    </div>`;
    $('aiEnvClear').hidden = false;
    $('aiEnvTip').textContent = '已转成 3D 场景 · 点「一键开拍」故事板也用这套景';
  }
  async function runEnvImage(file) {
    if (!file || envBusy) return;
    if (!/^image\//.test(file.type || '')) return toast('请选图片文件（png / jpg / webp）', 'warn');
    envBusy = true;
    $('aiEnvTip').textContent = '正在看图反推…（AI 视觉要 10~40 秒；没配接口走本地起手景）';
    try {
      const thumb = await window.ENV_IMPORT.fileToDataURL(file, 512);
      const im = await new Promise((rs, rj) => {
        const x = new Image(); x.onload = () => rs(x); x.onerror = () => rj(new Error('图片解码失败')); x.src = thumb;
      });
      const ar = im.naturalWidth / (im.naturalHeight || 1);
      if (ar < 1.05) toast('这张不是横版，会按背景板处理；横版（16:9 / 2:1）反推更准', 'warn');
      const hint = [ $('aiText').value.trim().slice(0, 200), $('aiNote').value.trim() ].filter(Boolean).join('；');
      const res = await window.ENV_IMPORT.fromFile(file, { mode: 'auto', hint, settings: store.settings });
      envRes = res;
      envSpace = envSceneToSpace(res.obj.scene || {}, { text: hint });
      /* 防穿模的修正同步写回 3D：否则同一批人在 3D 里穿进家具、在故事板里却正常 */
      if (res.obj.scene && envSpace && envSpace.persons && envSpace.persons.length) {
        const fixed = {};
        envSpace.persons.forEach(q => { fixed[q.name] = q; });
        res.obj.scene.persons = (res.obj.scene.persons || []).map(p => {
          const q = fixed[p.name];
          if (!q) return p;
          return { ...p, x: q.x, y: q.y, rot: q.rot, ...(q.seatH != null ? { sitH: q.seatH } : {}) };
        });
      }
      $('aiEnvTip').textContent = '场景已反推，正在装进 3D 场景库…';
      const msg = await ensureDirector().then(() => window.ENV_IMPORT.applyToDirector(res));
      /* 刚导入的景本来就还没保存，别让「直接返回」再二次确认 —— 看一眼就能一键回导演台 */
      const back = document.querySelector('#sbMnClose');
      if (back) back.dataset.armed = '1';
      renderEnvOut();
      toast('场景图已转成 3D（' + msg + '）· 在浮层里点「🔄 环绕」看一圈，点「直接返回」就能一键开拍', 'ok');
    } catch (e) {
      $('aiEnvTip').textContent = '转场景失败：' + e.message;
      toast('转 3D 场景失败：' + e.message, 'warn');
    } finally { envBusy = false; }
  }
  $('aiEnvPick').onclick = e => { e.stopPropagation(); $('aiEnvFile').click(); };
  envDrop.onclick = () => $('aiEnvFile').click();
  $('aiEnvFile').onchange = e => { runEnvImage(e.target.files && e.target.files[0]); e.target.value = ''; };
  ['dragenter', 'dragover'].forEach(ev => envDrop.addEventListener(ev, e => { e.preventDefault(); envDrop.classList.add('on'); }));
  ['dragleave', 'drop'].forEach(ev => envDrop.addEventListener(ev, e => { e.preventDefault(); envDrop.classList.remove('on'); }));
  envDrop.addEventListener('drop', e => runEnvImage(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]));
  $('aiEnvClear').onclick = () => {
    envRes = null; envSpace = null; renderEnvOut();
    $('aiEnvTip').textContent = '已清除 · 恢复按剧本自动搭景';
    toast('已清除场景图');
  };

  /* ---------- 资产图 ---------- */
  function renderAssets() {
    $('aiAssetList').innerHTML = items.map((it, i) => `
      <div class="ai-asset">
        <img src="${esc(it.dataURL)}" alt="" />
        <div class="ai-asset-txt"><b>${esc(assets[i] ? assets[i].name : it.file.name)}</b>
          <span>${esc(assets[i] ? (assets[i].type + ' · ' + assets[i].look) : '还没识别，点「让 AI 看懂」')}</span></div>
        <button class="ai-x" data-rm="${i}" title="移除">×</button>
      </div>`).join('');
    container.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => {
      const i = +b.dataset.rm;
      items.splice(i, 1); assets.splice(i, 1);
      renderAssets();
    });
  }
  async function addFiles(fileList) {
    const fs = Array.from(fileList || []).filter(f => /^image\//.test(f.type)).slice(0, 8 - items.length);
    if (!fs.length) return;
    $('aiAssetTip').textContent = '正在读图…';
    for (const f of fs) {
      try { items.push({ file: f, dataURL: await fileToDataURL(f) }); } catch (e) { toast(e.message, 'warn'); }
    }
    assets = [];
    renderAssets();
    $('aiAssetTip').textContent = `已加入 ${items.length} 张，最多 8 张`;
  }
  $('aiDrop').onclick = () => $('aiFiles').click();
  $('aiFiles').onchange = e => { addFiles(e.target.files); e.target.value = ''; };
  ['dragenter', 'dragover'].forEach(ev => $('aiDrop').addEventListener(ev, e => { e.preventDefault(); $('aiDrop').classList.add('on'); }));
  ['dragleave', 'drop'].forEach(ev => $('aiDrop').addEventListener(ev, e => { e.preventDefault(); $('aiDrop').classList.remove('on'); }));
  $('aiDrop').addEventListener('drop', e => addFiles(e.dataTransfer.files));
  /* 粘贴分流：刚点过哪块就贴到哪块；都没点过就贴资产图（保持老习惯） */
  const onPaste = e => {
    if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') return;
    const fs = Array.from((e.clipboardData && e.clipboardData.files) || []).filter(f => /^image\//.test(f.type || ''));
    if (!fs.length) return;
    e.preventDefault();
    const ae = document.activeElement;
    if (ae && (ae === envDrop || envDrop.contains(ae))) runEnvImage(fs[0]);
    else addFiles(fs);
  };
  document.addEventListener('paste', onPaste);

  $('aiClearAssets').onclick = () => { items = []; assets = []; renderAssets(); $('aiAssetTip').textContent = ''; };
  $('aiAnalyze').onclick = async () => {
    if (!items.length) return toast('先上传几张资产图', 'warn');
    $('aiAssetTip').textContent = 'AI 正在看图…（没配视觉模型会立刻按文件名兜底）';
    try {
      assets = await analyzeAssets(items, store.settings);
      renderAssets();
      if (assets.__warning) toast(assets.__warning, 'warn');
      else toast(`认出 ${assets.length} 个资产`, 'ok');
      $('aiAssetTip').textContent = (store.settings.api && store.settings.api.url) ? 'AI 识别完成' : '按文件名兜底（想要真识别，去设置里配一个支持图片的模型）';
    } catch (e) { toast('资产识别失败：' + e.message, 'warn'); $('aiAssetTip').textContent = ''; }
  };

  /* ---------- 一键开拍 ---------- */
  $('aiDemo').onclick = () => {
    $('aiText').value = `第1场 深夜便利店 内\n灯光惨白，货架投下长长的影子。店员小林趴在柜台上打瞌睡。\n自动门「叮」地开了，一个浑身湿透的女孩走进来，鞋跟在地砖上留下水痕。\n小林抬头：「欢迎光临……诶？外面下雨了吗？」\n女孩没有回答，径直走向冰柜，拿出一罐冰可乐，把罐子贴在发烫的脸上。\n小林看着她，欲言又止。窗外雨越下越大。\n\n整体风格：冷色调，写实电影感，轻微颗粒。\n负向：不要字幕，不要水印，不要卡通。\n音效：雨声、冰柜压缩机嗡鸣。\n4K 60fps 导出。`;
    toast('示例填好了，直接点「一键开拍」');
  };

  function setStep(i, note = '') {
    prog.innerHTML = stepsHtml(i) + (note ? `<p class="ai-note">${esc(note)}</p>` : '');
  }

  $('aiGo').onclick = async () => {
    if (busy) return;
    const text = $('aiText').value.trim();
    if (!text) return toast('先贴一段剧本或提示词', 'warn');
    /* 智能 Convenience：没手动挑预设时，按剧本文字自动补导演要求 */
    ensurePresetNote(text);
    const useAI = $('aiUseAI').checked;
    if (useAI && !apiOk) {
      $('aiUseAI').checked = false;
      toast('没配 AI 接口，已自动改用本地拆镜（不联网也能拍）', 'warn');
    }
    busy = true; $('aiGo').disabled = true; $('aiGo').textContent = '⏳ 正在拍…';
    resultCard.hidden = true;
    try {
      setStep(0, '正在读剧情、判断该拆几镜…');
      await new Promise(r => setTimeout(r, 30));
      let usedAI = $('aiUseAI').checked;
      if (usedAI) {
        try {
          plan = await planByAI(text, store.settings, { assets, note: $('aiNote').value.trim() });
        } catch (e) {
          usedAI = false;
          toast('AI 拆镜没成功，已自动改本地规则：' + e.message, 'warn');
        }
      }
      if (!usedAI) plan = planByLocal(text, { assets });
      const note = $('aiNote').value.trim();
      if (note && plan.style) plan.style += '；' + note;
      else if (note) plan.style = note;

      setStep(1, `剥离 ${plan.removed.length} 条与画面无关的信息（风格 / 负向 / 音轨 / 分辨率），只留能拍的动作`);
      await new Promise(r => setTimeout(r, 30));
      setStep(2, `${plan.shots.length} 镜已配好景别 / 角度 / 运镜，分成 ${plan.beats.length} 个剧情节拍`);
      await new Promise(r => setTimeout(r, 30));

      const build = $('aiBuild').checked;
      setStep(3, envSpace
        ? '正在用你上传的场景图搭景（图里有的听图，图里没给全的按剧本补齐）…'
        : build ? '正在解析房间 / 家具 / 人物站位，把每个人摆到真实坐标上…' : '跳过搭景（你没勾）');
      await new Promise(r => setTimeout(r, 30));
      lastResult = applyPlan(store, plan, { replace: $('aiReplace').checked, buildScenes: build, space: envSpace });

      const grid = plan.grid || decideGrid(plan.shots, plan.beats);
      plan.grid = grid;
      setStep(4, `完成 · 宫格按 ${plan.beats.length} 个节拍自动选了 ${grid}`);
      const nWalk = (lastResult.space && lastResult.space.persons || []).filter(p => p.path && p.path.length >= 2).length;
      prog.innerHTML = stepsHtml(-1, true) + `<p class="ai-note ai-ok">✅ 拆出 ${lastResult.n} 镜 · 房间「${esc(lastResult.room || '-')}」· ${esc((lastResult.persons || []).join('、') || '无具名人物')}· 走位 ${nWalk} 条 · 去掉 ${lastResult.removed} 条噪声 · ${usedAI ? 'AI 拆镜' : '本地规则'}${lastResult.fromEnv ? ' · 🖼 用了上传的场景图' : ''}</p>`;

      showResult();
      toast(`已生成 ${lastResult.n} 镜，宫格 ${grid}`, 'ok');
      if ($('aiAutoGrid').checked) openGrid();
    } catch (e) {
      prog.innerHTML = `<p class="ai-note ai-err">❌ ${esc(e.message)}</p>`;
      toast('开拍失败：' + e.message, 'warn');
    } finally {
      busy = false; $('aiGo').disabled = false; $('aiGo').textContent = '⚡ 一键开拍';
    }
  };

  function showResult() {
    resultCard.hidden = false;
    const rows = plan.shots.map((s, i) => `
      <tr><td>${i + 1}</td><td><b>${esc(s.sizeCn || s.shotSize)}</b><br><span class="dim">${esc(s.angleCn || s.angle)}</span></td>
      <td>${esc(s.desc)}<br><span class="dim">${esc(s.action || '')}</span></td>
      <td>${esc(s.space || '')}</td><td>${esc(s.moveCn || s.cameraMove)}</td><td>${esc(s.angleNote || '')}</td></tr>`).join('');
    $('aiSummary').innerHTML = `<p class="dim">共 <b>${plan.shots.length}</b> 镜 · <b>${plan.beats.length}</b> 个节拍 · 宫格 <b>${esc(plan.grid || '-')}</b>${plan.style ? ' · 风格：' + esc(plan.style) : ''}</p>`;
    $('aiShotList').innerHTML = `<table class="ai-table"><thead><tr><th>镜</th><th>景别/角度</th><th>画面与动作</th><th>空间关系</th><th>运镜</th><th>机位说明</th></tr></thead><tbody>${rows}</tbody></table>`;
    renderSpace();
    const genBtn = $('aiGenImg');
    genBtn.textContent = imgOk ? '🎨 AI 逐格生图' : '🎨 AI 逐格生图（先配接口）';
  }

  /* ★ 把解析出来的「真布景」摆给用户看：房间 / 家具 / 谁站哪 / 走位线多长
     —— 这是回答「导演台到底搭没搭景、人物有没有站位」的那块面板 */
  function renderSpace() {
    const sp = lastResult && lastResult.space;
    const box = $('aiSpace');
    if (!sp) { box.innerHTML = ''; return; }
    const rm = sp.room || {};
    const furn = (sp.props || []).map(p => p.name).filter(Boolean);
    const seatNames = furn.filter(n => /椅|墩|凳/.test(n));
    const others = furn.filter(n => !/椅|墩|凳/.test(n));
    const ppl = (sp.persons || []).map(p => {
      const walk = (p.path && p.path.length >= 2)
        ? `走位 ${Math.round(pathLen(p.path))} m（${p.path.length} 个点）` : '定点';
      return `<li><i class="dot" style="background:${p.color || colorOf(p.name)}"></i>
        <b>${esc(p.name)}</b> <span class="dim">(${(+p.x || 0).toFixed(1)}, ${(+p.y || 0).toFixed(1)}) · ${esc(p.pose || '站立')} · ${esc(p.on || '')} · ${walk}</span></li>`;
    }).join('') || '<li class="dim">没识别到具名人物（原文里没有「@图N 角色名」也没有台词归属）</li>';
    box.innerHTML = `<div class="ai-space">
      <div class="ai-space-row"><b>房间</b><span>${esc((sp.roomKind || {}).name || '-')} ${rm.w ? esc(rm.w + '×' + rm.d + '×' + (rm.h || 3)) : ''} ${esc(sp.hint ? '· ' + sp.hint.slice(0, 40) : '')}</span></div>
      <div class="ai-space-row"><b>桌面/家具</b><span>${esc(others.join('、') || '-')}</span></div>
      <div class="ai-space-row"><b>座位</b><span>${esc(seatNames.join('、') || '-')}</span></div>
      <div class="ai-space-row"><b>门</b><span>${esc((sp.doors && sp.doors.length) ? sp.doors.map(d => (d.name || d.side) + '侧门洞 ' + (d.w || 1) + 'm').join('、') : '无门')}</span></div>
      <div class="ai-space-row"><b>机位</b><span>${esc((sp.camera && sp.camera.note) || ('离地 ' + ((sp.camera && sp.camera.h) || 1.5).toFixed(2) + ' m'))}</span></div>
      <div class="ai-space-row"><b>人物站位</b><ul class="ai-cast">${ppl}</ul></div>
    </div>`;
  }

  function openGrid() {
    const shots = (store.active && store.active.shots) || [];
    if (!shots.length) return toast('还没有镜头', 'warn');
    openGridModal({
      title: store.active.name + (plan ? ' · AI 故事板' : ''),
      aspect: store.active.aspect, shots, source: 'ai',
      preset: plan ? (plan.grid || decideGrid(plan.shots, plan.beats)) : undefined,
      style: plan ? plan.style : '', negative: plan ? plan.negative : '',
      onCellArt: (i, dataURL) => {
        const s = shots[i]; if (!s) return null;
        return store.attachSketch(s.id, dataURLToBlob(dataURL), { msg: `第 ${i + 1} 镜格子图已回填 🖼` });
      },
    });
  }
  $('aiGrid').onclick = openGrid;
  $('aiGoBoard').onclick = () => window.dispatchEvent(new CustomEvent('bdm-nav', { detail: { view: 'storyboard' } }));
  $('aiGoSettings').onclick = () => window.dispatchEvent(new CustomEvent('bdm-nav', { detail: { view: 'settings' } }));

  /* ---------- 逐格生图 ---------- */
  $('aiGenImg').onclick = async () => {
    const api = store.settings.imageApi;
    if (!api || !api.url || !api.model) {
      toast('先去「设置 → 生图接口」填地址、模型、密钥（密钥只发给你填的那个接口）', 'warn');
      window.dispatchEvent(new CustomEvent('bdm-nav', { detail: { view: 'settings' } }));
      return;
    }
    if (busy) return;
    const shots = (store.active && store.active.shots) || [];
    if (!shots.length) return toast('没有镜头可画', 'warn');
    busy = true; abort = { aborted: false };
    $('aiGenImg').disabled = true; $('aiStop').hidden = false;
    $('aiImgProgress').textContent = `0 / ${shots.length} 格`;
    try {
      const r = await generateCellImages(store, shots, api, plan || {}, pr => {
        $('aiImgProgress').textContent = `生图中 ${pr.done + pr.failed} / ${pr.total} 格 · 成功 ${pr.done} · 失败 ${pr.failed}`;
      }, abort);
      $('aiImgProgress').textContent = `完成：成功 ${r.done} 格${r.failed ? ' · 失败 ' + r.failed + ' 格（接口报错，去设置里检查模型名/尺寸）' : ''}`;
      toast(r.done ? `已画好 ${r.done} 格，自动打开宫格故事板` : '一格都没画出来，检查生图接口配置', r.done ? 'ok' : 'warn');
      if (r.done) setTimeout(openGrid, 250);
    } catch (e) {
      $('aiImgProgress').textContent = '生图中断：' + e.message;
      toast('生图中断：' + e.message, 'warn');
    } finally {
      busy = false; abort = null; $('aiGenImg').disabled = false; $('aiStop').hidden = true;
    }
  };
  $('aiStop').onclick = () => { if (abort) abort.aborted = true; toast('正在停止，已开始的这一格会画完'); };

  return () => { document.removeEventListener('paste', onPaste); };
}
