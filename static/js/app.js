/* ==========================================================================
   ATELIER 极简衣橱 — 三态自适应 PWA 前端
   1. 本地在线编辑态：全功能录入/抠图/分类管理 + 自动离线缓存(方案B) + 一键发布云端(方案A)
   2. 手机离线库存态（方案B）：电脑关机或断网自动无缝降级为极简只读库存浏览
   3. GitHub Pages 云端只读态（方案A）：24小时永久可看 + 断网本地秒开
   ========================================================================== */

const SNAPSHOT_KEY = 'atelier_offline_snapshot_v2';

const state = {
  mode: window.__ATELIER_CLOUD_STATIC__ ? 'cloud' : 'online', // 'online' | 'offline' | 'cloud'
  lastSyncedAt: null,
  categories: [],
  garments: [],
  activeMajorId: null,     // null 表示「全部」
  activeSubIds: new Set(), // 支持单选或多选任意小分类（如短裤 + 短裙）
  showAllSubs: true,       // 默认展示全部小分类，一眼直达所有短裤/短裙
  density: loadSavedDensity(),
  batchMode: false,
  selectedIds: new Set(),

  // 标签编辑浮层状态
  editingIds: [],
  editingMajorId: null,
  editingSubId: null,

  // 分类管理抽屉状态
  drawerMajorId: null,

  // 记住上次上传所选分类
  lastUploadMajorId: Number(localStorage.getItem('atelier_last_major')) || null,
  lastUploadSubId: Number(localStorage.getItem('atelier_last_sub')) || null,

  // 上传队列状态
  isUploading: false,
  uploadQueue: []
};

function isReadOnly() {
  return state.mode !== 'online';
}

function loadSavedDensity() {
  const saved = Number(localStorage.getItem('atelier_density'));
  if ([2, 3, 4, 6].includes(saved)) return saved;
  return window.innerWidth < 640 ? 3 : 4;
}

// ============================================================================
// 离线快照存储与 Service Worker 预缓存（方案 B 核心）
// ============================================================================
function saveOfflineSnapshot(categories, garments) {
  try {
    const payload = {
      savedAt: new Date().toISOString(),
      categories,
      garments
    };
    localStorage.setItem(SNAPSHOT_KEY, JSON.stringify(payload));
    state.lastSyncedAt = payload.savedAt;
  } catch (_) {}

  // 通知 Service Worker 在后台将全部缩略图预缓存进手机，保证出门断网 100% 可看
  const thumbUrls = (garments || []).map(g => g.thumb_url).filter(Boolean);
  triggerSwPrecache(thumbUrls);
}

function loadOfflineSnapshot() {
  try {
    const raw = localStorage.getItem(SNAPSHOT_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (_) {
    return null;
  }
}

function triggerSwPrecache(urls) {
  if (!('serviceWorker' in navigator) || !urls.length) return;
  const send = (worker) => {
    if (worker) worker.postMessage({ type: 'PRECACHE_MEDIA', urls });
  };
  if (navigator.serviceWorker.controller) {
    send(navigator.serviceWorker.controller);
  } else {
    navigator.serviceWorker.ready.then(reg => send(reg.active)).catch(() => {});
  }
}

// ============================================================================
// API 与多模式数据加载
// ============================================================================
async function api(url, options = {}) {
  const resp = await fetch(url, options);
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.detail || `请求失败 (${resp.status})`);
  }
  return data;
}

function applyModeUI() {
  const readonly = isReadOnly();
  document.body.classList.toggle('readonly-mode', readonly);

  const badge = document.getElementById('modeBadge');
  const badgeText = document.getElementById('modeBadgeText');
  const retryBtn = document.getElementById('retrySyncBtn');

  if (state.mode === 'online') {
    badge.classList.add('hidden');
    retryBtn.classList.add('hidden');
  } else if (state.mode === 'cloud') {
    badge.classList.remove('hidden');
    badge.classList.add('cloud');
    badgeText.textContent = navigator.onLine ? '云端库存' : '云端 · 离线';
    retryBtn.classList.remove('hidden');
  } else {
    badge.classList.remove('hidden');
    badge.classList.remove('cloud');
    badgeText.textContent = '离线库存';
    retryBtn.classList.remove('hidden');
  }
}

async function refreshData() {
  // 方案 A：GitHub Pages 纯静态云端只读模式
  if (window.__ATELIER_CLOUD_STATIC__) {
    state.mode = 'cloud';
    try {
      const resp = await fetch(`./data/closet-data.json?t=${Date.now()}`, { cache: 'no-store' });
      if (!resp.ok) throw new Error('云端数据拉取失败');
      const data = await resp.json();
      state.categories = data.categories || [];
      state.garments = data.garments || [];
      state.lastSyncedAt = data.generated_at || null;
      saveOfflineSnapshot(state.categories, state.garments);
    } catch (_) {
      const snap = loadOfflineSnapshot();
      if (snap) {
        state.categories = snap.categories || [];
        state.garments = snap.garments || [];
        state.lastSyncedAt = snap.savedAt;
      }
    }
    cleanupInvalidFilters();
    applyModeUI();
    renderAll();
    return;
  }

  // 本地服务模式（连得上电脑 -> 完整编辑态；电脑关机/出门断网 -> 自动降级为方案 B 离线只读态）
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const [catRes, garRes] = await Promise.all([
      api('./api/categories', { signal: controller.signal }),
      api('./api/garments', { signal: controller.signal })
    ]);
    clearTimeout(timer);

    state.mode = 'online';
    state.categories = catRes.categories || [];
    state.garments = garRes.garments || [];
    saveOfflineSnapshot(state.categories, state.garments);
  } catch (_) {
    state.mode = 'offline';
    const snap = loadOfflineSnapshot();
    if (snap) {
      state.categories = snap.categories || [];
      state.garments = snap.garments || [];
      state.lastSyncedAt = snap.savedAt;
    }
  }

  cleanupInvalidFilters();
  applyModeUI();
  renderAll();
}

async function retryConnect() {
  showToast('正在尝试同步最新库存…');
  await refreshData();
  if (state.mode === 'online') {
    showToast('已重新连接家里电脑');
  } else if (state.mode === 'cloud') {
    showToast(navigator.onLine ? '云端库存已是最新' : '当前离线，显示本地缓存');
  } else {
    showToast('未连上家里电脑，继续浏览离线库存');
  }
}

function cleanupInvalidFilters() {
  if (state.activeMajorId !== null && !state.categories.some(c => c.id === state.activeMajorId)) {
    state.activeMajorId = null;
  }
  const allSubIds = new Set(state.categories.flatMap(c => c.subs.map(s => s.id)));
  for (const sid of Array.from(state.activeSubIds)) {
    if (!allSubIds.has(sid)) state.activeSubIds.delete(sid);
  }
}

// ============================================================================
// 渲染主视图
// ============================================================================
function renderAll() {
  document.getElementById('totalCount').textContent = state.garments.length;
  renderMajorTabs();
  renderSubChips();
  renderDensityButtons();
  renderGrid();
  renderBottomChrome();
}

function renderMajorTabs() {
  const el = document.getElementById('majorFilterBar');
  const total = state.garments.length;

  let html = `
    <button class="major-tab ${state.activeMajorId === null ? 'active' : ''}" onclick="selectMajor(null)">
      全部<span class="tab-cnt tabular-nums">${total}</span>
    </button>
  `;

  for (const cat of state.categories) {
    const active = state.activeMajorId === cat.id ? 'active' : '';
    html += `
      <button class="major-tab ${active}" onclick="selectMajor(${cat.id})">
        ${escapeHtml(cat.name)}<span class="tab-cnt tabular-nums">${cat.count}</span>
      </button>
    `;
  }

  el.innerHTML = html;
}

function renderSubChips() {
  const wrap = document.getElementById('subFilterWrap');
  const bar = document.getElementById('subFilterBar');
  const label = document.getElementById('toggleSubsLabel');
  const icon = document.getElementById('toggleSubsIcon');

  label.textContent = state.showAllSubs ? '收起小分类' : '全部小分类';
  icon.style.transform = state.showAllSubs ? 'rotate(180deg)' : 'rotate(0deg)';

  if (!state.showAllSubs && state.activeMajorId === null && state.activeSubIds.size === 0) {
    wrap.classList.add('hidden');
    return;
  }
  wrap.classList.remove('hidden');

  let html = '';
  if (state.activeMajorId === null) {
    let hasPrev = false;
    for (const cat of state.categories) {
      if (!cat.subs.length) continue;
      if (hasPrev) html += `<span class="sub-divider"></span>`;
      hasPrev = true;
      for (const sub of cat.subs) {
        const active = state.activeSubIds.has(sub.id) ? 'active' : '';
        html += `
          <button class="sub-chip ${active}" onclick="toggleSubFilter(${sub.id})">
            <span>${escapeHtml(sub.name)}</span>
            <span class="chip-cnt tabular-nums">${sub.count}</span>
          </button>
        `;
      }
    }
  } else {
    const cat = state.categories.find(c => c.id === state.activeMajorId);
    if (cat) {
      const allActive = state.activeSubIds.size === 0 ? 'active' : '';
      html += `
        <button class="sub-chip ${allActive}" onclick="clearSubFilters()">
          全部${escapeHtml(cat.name)}
        </button>
      `;
      for (const sub of cat.subs) {
        const active = state.activeSubIds.has(sub.id) ? 'active' : '';
        html += `
          <button class="sub-chip ${active}" onclick="toggleSubFilter(${sub.id})">
            <span>${escapeHtml(sub.name)}</span>
            <span class="chip-cnt tabular-nums">${sub.count}</span>
          </button>
        `;
      }
    }
  }

  bar.innerHTML = html;
}

function getFilteredGarments() {
  return state.garments.filter(g => {
    if (state.activeMajorId !== null && g.major_id !== state.activeMajorId) return false;
    if (state.activeSubIds.size > 0 && !state.activeSubIds.has(g.sub_id)) return false;
    return true;
  });
}

function renderDensityButtons() {
  document.querySelectorAll('.density-btn').forEach(btn => {
    const cols = Number(btn.dataset.cols);
    btn.classList.toggle('active', cols === state.density);
  });
}

function renderGrid() {
  const grid = document.getElementById('closetGrid');
  const empty = document.getElementById('emptyState');
  const summary = document.getElementById('filterSummary');
  const filtered = getFilteredGarments();
  const readonly = isReadOnly();

  const gapMap = { 2: '16px', 3: '12px', 4: '14px', 6: '9px' };
  grid.style.gridTemplateColumns = `repeat(${state.density}, minmax(0, 1fr))`;
  grid.style.gap = gapMap[state.density] || '12px';
  grid.classList.toggle('dense-6', state.density >= 6);

  const parts = [];
  if (state.activeMajorId !== null) {
    const m = state.categories.find(c => c.id === state.activeMajorId);
    if (m) parts.push(m.name);
  }
  if (state.activeSubIds.size > 0) {
    const subMap = new Map(state.categories.flatMap(c => c.subs.map(s => [s.id, s.name])));
    const names = Array.from(state.activeSubIds).map(id => subMap.get(id)).filter(Boolean);
    if (names.length) parts.push(names.join(' + '));
  }

  if (parts.length > 0) {
    summary.innerHTML = `
      <span>当前：<strong>${escapeHtml(parts.join(' / '))}</strong>（${filtered.length} 件）</span>
      <button class="reset-link" onclick="resetFilters()">重置</button>
    `;
  } else {
    summary.innerHTML = `<span>全部衣物（${filtered.length} 件）</span>`;
  }

  if (filtered.length === 0) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    const isFiltering = state.activeMajorId !== null || state.activeSubIds.size > 0;
    const actBtn = document.getElementById('emptyActionBtn');

    if (isFiltering) {
      document.getElementById('emptyTitle').textContent = '该分类下暂无衣物';
      document.getElementById('emptyDesc').textContent = '可以切换其他大分类或小分类查看';
      actBtn.classList.remove('edit-only');
      actBtn.textContent = '返回全部衣物';
      actBtn.onclick = resetFilters;
    } else if (readonly) {
      document.getElementById('emptyTitle').textContent = '暂无已同步的库存';
      document.getElementById('emptyDesc').textContent = state.mode === 'cloud'
        ? '请在家里电脑整理衣物后点击「同步发布到云端」'
        : '请回家连上电脑打开一次，即可自动缓存全部离线库存';
      actBtn.classList.add('edit-only');
    } else {
      document.getElementById('emptyTitle').textContent = '衣橱还是空的';
      document.getElementById('emptyDesc').textContent = '拍下平铺单件衣服上传，将自动抠图生成大小统一的 1:1 白底照';
      actBtn.classList.add('edit-only');
      actBtn.textContent = '添加第一件衣物';
      actBtn.onclick = openUploadModal;
    }
    return;
  }

  empty.classList.add('hidden');
  grid.innerHTML = filtered.map(g => {
    const selected = state.selectedIds.has(g.id);
    const frameClass = [
      'garment-frame',
      selected ? 'selected' : '',
      !readonly && state.batchMode ? 'selectable' : ''
    ].filter(Boolean).join(' ');

    const tagClick = readonly
      ? ''
      : `onclick="openTagModal([${g.id}], ${g.major_id ?? 'null'}, ${g.sub_id ?? 'null'})"`;

    return `
      <article class="garment-item">
        <div class="${frameClass}" onclick="${!readonly && state.batchMode ? `toggleSelectItem(${g.id})` : ''}">
          <img class="garment-img" src="${g.thumb_url}" alt="${escapeHtml(g.major_name)} ${escapeHtml(g.sub_name)}" loading="lazy" decoding="async" />
          ${!readonly ? `
            <div class="card-overlay-actions">
              <button class="mini-circle-btn ${selected ? 'checked' : ''}" onclick="event.stopPropagation(); toggleSelectItem(${g.id})" title="选中" aria-label="选中">
                <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.6">
                  <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7" />
                </svg>
              </button>
              ${!state.batchMode ? `
                <button class="mini-circle-btn del-btn" onclick="event.stopPropagation(); deleteSingleItem(${g.id})" title="移出衣橱" aria-label="删除">
                  <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              ` : ''}
            </div>
          ` : ''}
        </div>
        <div class="garment-tags">
          <button class="tag-major" ${tagClick}>${escapeHtml(g.major_name)}</button>
          <button class="tag-sub" ${tagClick}>${escapeHtml(g.sub_name)}</button>
        </div>
      </article>
    `;
  }).join('');
}

function renderBottomChrome() {
  const batchBar = document.getElementById('batchBar');
  const mobileDock = document.getElementById('mobileDock');
  const batchBtn = document.getElementById('batchToggleBtn');

  if (isReadOnly()) {
    batchBar.classList.add('hidden');
    return;
  }

  document.getElementById('selectedCount').textContent = state.selectedIds.size;
  batchBtn.textContent = state.batchMode ? '退出批量' : '批量整理';
  batchBtn.classList.toggle('active', state.batchMode);

  const showBatch = state.selectedIds.size > 0;
  batchBar.classList.toggle('hidden', !showBatch);
  mobileDock.classList.toggle('hidden', showBatch);
}

// ============================================================================
// 筛选、密度、批量整理操作
// ============================================================================
function selectMajor(majorId) {
  state.activeMajorId = majorId;
  state.activeSubIds.clear();
  renderAll();
}

function toggleSubFilter(subId) {
  if (state.activeSubIds.has(subId)) {
    state.activeSubIds.delete(subId);
  } else {
    state.activeSubIds.add(subId);
  }
  renderAll();
}

function clearSubFilters() {
  state.activeSubIds.clear();
  renderAll();
}

function resetFilters() {
  state.activeMajorId = null;
  state.activeSubIds.clear();
  renderAll();
}

function toggleShowAllSubs() {
  state.showAllSubs = !state.showAllSubs;
  renderSubChips();
}

function setDensity(cols) {
  state.density = cols;
  localStorage.setItem('atelier_density', String(cols));
  renderDensityButtons();
  renderGrid();
}

function toggleBatchMode(force) {
  if (isReadOnly()) return;
  state.batchMode = typeof force === 'boolean' ? force : !state.batchMode;
  if (!state.batchMode) state.selectedIds.clear();
  renderGrid();
  renderBottomChrome();
}

function toggleSelectItem(id) {
  if (isReadOnly()) return;
  if (state.selectedIds.has(id)) {
    state.selectedIds.delete(id);
  } else {
    state.selectedIds.add(id);
  }
  if (state.selectedIds.size > 0 && !state.batchMode) {
    state.batchMode = true;
  }
  renderGrid();
  renderBottomChrome();
}

async function deleteSingleItem(id) {
  if (!confirm('确认将这件衣物移出衣橱？')) return;
  try {
    await api('./api/garments/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [id] })
    });
    state.selectedIds.delete(id);
    await refreshData();
    showToast('已移出衣橱');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteSelectedItems() {
  const ids = Array.from(state.selectedIds);
  if (!ids.length) return;
  if (!confirm(`确认将已选的 ${ids.length} 件衣物移出衣橱？`)) return;
  try {
    await api('./api/garments/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    });
    state.selectedIds.clear();
    state.batchMode = false;
    await refreshData();
    showToast(`已移除 ${ids.length} 件衣物`);
  } catch (err) {
    showToast(err.message);
  }
}

// ============================================================================
// 就地修改标签浮层（点底部标签直接切换，无详情页）
// ============================================================================
function openTagModal(ids, currentMajorId, currentSubId) {
  if (isReadOnly()) return;
  state.editingIds = ids;
  const fallbackMajor = state.categories[0]?.id ?? null;
  state.editingMajorId = state.categories.some(c => c.id === currentMajorId) ? currentMajorId : fallbackMajor;

  const majorObj = state.categories.find(c => c.id === state.editingMajorId);
  if (majorObj && majorObj.subs.some(s => s.id === currentSubId)) {
    state.editingSubId = currentSubId;
  } else {
    state.editingSubId = majorObj?.subs[0]?.id ?? null;
  }

  const isSingle = ids.length === 1;
  document.getElementById('tagModalTitle').textContent = isSingle ? '调整分类标签' : `批量调整分类（${ids.length} 件）`;
  const extras = document.getElementById('tagSingleExtras');
  extras.classList.toggle('hidden', !isSingle);

  if (isSingle) {
    const garment = state.garments.find(g => g.id === ids[0]);
    const dl = document.getElementById('downloadWhiteBtn');
    if (garment) {
      dl.href = garment.full_url;
      dl.download = `atelier-${garment.major_name}-${garment.sub_name}-${garment.id}.jpg`;
    }
  }

  renderTagModalOptions();
  document.getElementById('tagModal').classList.remove('hidden');
}

function openBatchTagModal() {
  const ids = Array.from(state.selectedIds);
  if (!ids.length) return;
  const first = state.garments.find(g => g.id === ids[0]);
  openTagModal(ids, first?.major_id ?? null, first?.sub_id ?? null);
}

function closeTagModal() {
  document.getElementById('tagModal').classList.add('hidden');
}

function renderTagModalOptions() {
  const majorBox = document.getElementById('tagMajorOptions');
  const subBox = document.getElementById('tagSubOptions');

  if (!state.categories.length) {
    majorBox.innerHTML = `<span style="font-size:12px;color:var(--ink-muted);">请先在「分类管理」中新建分类</span>`;
    subBox.innerHTML = '';
    return;
  }

  majorBox.innerHTML = state.categories.map(c => `
    <button class="pill-opt ${c.id === state.editingMajorId ? 'active' : ''}" onclick="pickEditMajor(${c.id})">
      ${escapeHtml(c.name)}
    </button>
  `).join('');

  const curMajor = state.categories.find(c => c.id === state.editingMajorId);
  const subs = curMajor?.subs || [];
  if (!subs.length) {
    subBox.innerHTML = `<span style="font-size:12px;color:var(--ink-muted);">该大分类暂无小分类</span>`;
  } else {
    subBox.innerHTML = subs.map(s => `
      <button class="pill-opt ${s.id === state.editingSubId ? 'active' : ''}" onclick="pickEditSub(${s.id})">
        ${escapeHtml(s.name)}
      </button>
    `).join('');
  }
}

function pickEditMajor(majorId) {
  state.editingMajorId = majorId;
  const cat = state.categories.find(c => c.id === majorId);
  state.editingSubId = cat?.subs[0]?.id ?? null;
  renderTagModalOptions();
}

function pickEditSub(subId) {
  state.editingSubId = subId;
  renderTagModalOptions();
}

async function saveTagEdit() {
  if (!state.editingIds.length) return;
  try {
    await api('./api/garments/tags', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ids: state.editingIds,
        major_id: state.editingMajorId,
        sub_id: state.editingSubId
      })
    });
    closeTagModal();
    if (state.batchMode) {
      state.selectedIds.clear();
      state.batchMode = false;
    }
    await refreshData();
    showToast('分类标签已更新');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteCurrentEditingItem() {
  if (state.editingIds.length !== 1) return;
  const id = state.editingIds[0];
  closeTagModal();
  await deleteSingleItem(id);
}

// ============================================================================
// 添加衣物 & 批量队列自动抠图
// ============================================================================
function openUploadModal() {
  if (isReadOnly()) return;
  syncUploadMajorOptions();
  renderUploadQueue();
  document.getElementById('uploadModal').classList.remove('hidden');
}

function closeUploadModal() {
  if (state.isUploading) {
    showToast('后台仍在继续抠图入库，完成后将自动刷新');
  }
  document.getElementById('uploadModal').classList.add('hidden');
}

function syncUploadMajorOptions() {
  const majorSel = document.getElementById('uploadMajorSelect');
  if (!state.categories.length) {
    majorSel.innerHTML = `<option value="">未分类</option>`;
    document.getElementById('uploadSubSelect').innerHTML = `<option value="">待分类</option>`;
    return;
  }

  majorSel.innerHTML = state.categories
    .map(c => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join('');

  const preferredMajor =
    state.activeMajorId ||
    (state.categories.some(c => c.id === state.lastUploadMajorId) ? state.lastUploadMajorId : state.categories[0].id);

  majorSel.value = String(preferredMajor);
  syncUploadSubOptions(true);
}

function syncUploadSubOptions(tryRestore = false) {
  const majorId = Number(document.getElementById('uploadMajorSelect').value) || null;
  const subSel = document.getElementById('uploadSubSelect');
  const cat = state.categories.find(c => c.id === majorId);
  const subs = cat?.subs || [];

  if (!subs.length) {
    subSel.innerHTML = `<option value="">待分类</option>`;
    return;
  }

  subSel.innerHTML = subs
    .map(s => `<option value="${s.id}">${escapeHtml(s.name)}</option>`)
    .join('');

  if (tryRestore) {
    const activeSingleSub = state.activeSubIds.size === 1 ? Array.from(state.activeSubIds)[0] : null;
    if (activeSingleSub && subs.some(s => s.id === activeSingleSub)) {
      subSel.value = String(activeSingleSub);
    } else if (state.lastUploadSubId && subs.some(s => s.id === state.lastUploadSubId)) {
      subSel.value = String(state.lastUploadSubId);
    }
  }
}

function handleFilesSelected(fileList) {
  const files = Array.from(fileList || []).filter(f => f.type.startsWith('image/') || /\.(heic|heif|jpg|jpeg|png|webp)$/i.test(f.name));
  if (!files.length) {
    showToast('请选择图片文件');
    return;
  }

  const majorId = Number(document.getElementById('uploadMajorSelect').value) || null;
  const subId = Number(document.getElementById('uploadSubSelect').value) || null;
  const skipCutout = document.getElementById('skipCutoutCheck').checked;

  if (majorId) {
    state.lastUploadMajorId = majorId;
    localStorage.setItem('atelier_last_major', String(majorId));
  }
  if (subId) {
    state.lastUploadSubId = subId;
    localStorage.setItem('atelier_last_sub', String(subId));
  }

  for (const file of files) {
    state.uploadQueue.unshift({
      uid: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      file,
      majorId,
      subId,
      skipCutout,
      status: 'pending',
      message: '排队等待抠图…',
      previewUrl: URL.createObjectURL(file)
    });
  }

  if (state.uploadQueue.length > 30) {
    state.uploadQueue = state.uploadQueue.slice(0, 30);
  }

  renderUploadQueue();
  processUploadQueue();
}

async function processUploadQueue() {
  if (state.isUploading) return;
  state.isUploading = true;

  try {
    while (true) {
      const pendingList = state.uploadQueue.filter(q => q.status === 'pending');
      const next = pendingList[pendingList.length - 1];
      if (!next) break;

      next.status = 'processing';
      next.message = next.skipCutout ? '正在统一 1:1 白底比例…' : 'AI 正在抠图并统一大小…';
      renderUploadQueue();

      const fd = new FormData();
      fd.append('file', next.file);
      if (next.majorId !== null) fd.append('major_id', String(next.majorId));
      if (next.subId !== null) fd.append('sub_id', String(next.subId));
      fd.append('skip_cutout', next.skipCutout ? 'true' : 'false');

      try {
        const res = await api('./api/garments/upload', { method: 'POST', body: fd });
        next.status = 'done';
        next.message = `已入库（${res.garment.major_name} · ${res.garment.sub_name}）`;
        next.previewUrl = res.garment.thumb_url;
        await refreshData();
      } catch (err) {
        next.status = 'error';
        next.message = err.message || '处理失败';
      }

      renderUploadQueue();
    }
  } finally {
    state.isUploading = false;
  }
}

function renderUploadQueue() {
  const box = document.getElementById('uploadQueue');
  if (!state.uploadQueue.length) {
    box.innerHTML = '';
    return;
  }

  box.innerHTML = state.uploadQueue.map(item => `
    <div class="queue-item">
      <img class="queue-thumb" src="${item.previewUrl}" alt="" />
      <div class="queue-info">
        <div class="queue-name">${escapeHtml(item.file.name)}</div>
        <div class="queue-status ${item.status}">${escapeHtml(item.message)}</div>
      </div>
      ${item.status === 'processing' ? '<div class="spinner"></div>' : ''}
    </div>
  `).join('');
}

function initDragAndDrop() {
  const zone = document.getElementById('uploadDropzone');
  if (!zone) return;
  ['dragenter', 'dragover'].forEach(evt => {
    zone.addEventListener(evt, e => {
      e.preventDefault();
      zone.classList.add('dragover');
    });
  });
  ['dragleave', 'drop'].forEach(evt => {
    zone.addEventListener(evt, e => {
      e.preventDefault();
      zone.classList.remove('dragover');
    });
  });
  zone.addEventListener('drop', e => {
    handleFilesSelected(e.dataTransfer.files);
  });
}

// ============================================================================
// 自由分类管理抽屉
// ============================================================================
function openCategoryModal() {
  if (isReadOnly()) return;
  if (!state.categories.some(c => c.id === state.drawerMajorId)) {
    state.drawerMajorId = state.categories[0]?.id ?? null;
  }
  renderCategoryDrawer();
  document.getElementById('categoryModal').classList.remove('hidden');
}

function closeCategoryModal() {
  document.getElementById('categoryModal').classList.add('hidden');
}

function renderCategoryDrawer() {
  const majorList = document.getElementById('drawerMajorList');
  const subList = document.getElementById('drawerSubList');
  const titleEl = document.getElementById('drawerMajorTitle');

  if (!state.categories.some(c => c.id === state.drawerMajorId)) {
    state.drawerMajorId = state.categories[0]?.id ?? null;
  }

  majorList.innerHTML = state.categories.map(cat => {
    const active = cat.id === state.drawerMajorId ? 'active' : '';
    return `
      <div class="cat-row ${active}" onclick="selectDrawerMajor(${cat.id})">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
          ${escapeHtml(cat.name)} <span style="opacity:.5;font-size:11px;">(${cat.subs.length})</span>
        </span>
        <div class="cat-row-actions">
          <button class="row-mini-btn" title="重命名" onclick="event.stopPropagation(); renameMajor(${cat.id}, '${escapeJs(cat.name)}')">
            <svg width="12" height="12" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9"><path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l2.651 2.651M7.5 19.5l-4 1 1-4L16.862 4.487a1.875 1.875 0 012.651 2.651L7.5 19.5z"/></svg>
          </button>
          <button class="row-mini-btn del" title="删除" onclick="event.stopPropagation(); deleteMajor(${cat.id}, '${escapeJs(cat.name)}')">
            <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
          </button>
        </div>
      </div>
    `;
  }).join('') || `<div style="padding:20px;text-align:center;font-size:12px;color:var(--ink-muted);">请先添加大分类</div>`;

  const currentCat = state.categories.find(c => c.id === state.drawerMajorId);
  titleEl.textContent = currentCat ? currentCat.name : '未选择';

  if (!currentCat) {
    subList.innerHTML = '';
    return;
  }

  if (!currentCat.subs.length) {
    subList.innerHTML = `<div style="padding:28px 12px;text-align:center;font-size:12px;color:var(--ink-muted);">暂无小分类，在上方输入添加</div>`;
    return;
  }

  subList.innerHTML = currentCat.subs.map(sub => `
    <div class="cat-row cat-row-sub">
      <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">
        ${escapeHtml(sub.name)} <span style="opacity:.5;font-size:11px;" class="tabular-nums">${sub.count}件</span>
      </span>
      <div class="cat-row-actions">
        <button class="row-mini-btn" title="重命名" onclick="renameSub(${sub.id}, '${escapeJs(sub.name)}')">
          <svg width="12" height="12" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9"><path stroke-linecap="round" stroke-linejoin="round" d="M16.862 4.487l2.651 2.651M7.5 19.5l-4 1 1-4L16.862 4.487a1.875 1.875 0 012.651 2.651L7.5 19.5z"/></svg>
        </button>
        <button class="row-mini-btn del" title="删除" onclick="deleteSub(${sub.id}, '${escapeJs(sub.name)}')">
          <svg width="13" height="13" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.9"><path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/></svg>
        </button>
      </div>
    </div>
  `).join('');
}

function selectDrawerMajor(id) {
  state.drawerMajorId = id;
  renderCategoryDrawer();
}

async function addMajorCategory() {
  const input = document.getElementById('newMajorInput');
  const name = input.value.trim();
  if (!name) return;
  try {
    const res = await api('./api/categories/major', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name })
    });
    input.value = '';
    state.drawerMajorId = res.category.id;
    await refreshData();
    renderCategoryDrawer();
    showToast(`已添加大分类「${name}」`);
  } catch (err) {
    showToast(err.message);
  }
}

async function renameMajor(id, oldName) {
  const name = prompt('请输入新的大分类名称：', oldName);
  if (!name || name.trim() === oldName) return;
  try {
    await api(`./api/categories/major/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() })
    });
    await refreshData();
    renderCategoryDrawer();
    showToast('已重命名');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteMajor(id, name) {
  if (!confirm(`确认删除大分类「${name}」？（已有衣物不会被删除，将转为未分类）`)) return;
  try {
    await api(`./api/categories/major/${id}`, { method: 'DELETE' });
    await refreshData();
    renderCategoryDrawer();
    showToast(`已删除「${name}」`);
  } catch (err) {
    showToast(err.message);
  }
}

async function addSubCategory() {
  const input = document.getElementById('newSubInput');
  const name = input.value.trim();
  if (!name || !state.drawerMajorId) return;
  try {
    await api('./api/categories/sub', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ major_id: state.drawerMajorId, name })
    });
    input.value = '';
    await refreshData();
    renderCategoryDrawer();
    showToast(`已添加小分类「${name}」`);
  } catch (err) {
    showToast(err.message);
  }
}

async function renameSub(id, oldName) {
  const name = prompt('请输入新的小分类名称：', oldName);
  if (!name || name.trim() === oldName) return;
  try {
    await api(`./api/categories/sub/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() })
    });
    await refreshData();
    renderCategoryDrawer();
    showToast('已重命名');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteSub(id, name) {
  if (!confirm(`确认删除小分类「${name}」？（已有衣物不会删除）`)) return;
  try {
    await api(`./api/categories/sub/${id}`, { method: 'DELETE' });
    await refreshData();
    renderCategoryDrawer();
    showToast(`已删除「${name}」`);
  } catch (err) {
    showToast(err.message);
  }
}

// ============================================================================
// 手机局域网扫码弹窗 & 一键发布到 GitHub Pages 云端弹窗
// ============================================================================
async function openQrModal() {
  document.getElementById('qrModal').classList.remove('hidden');
  document.getElementById('qrImage').src = `./api/qr.png?t=${Date.now()}`;
  try {
    const info = await api('./api/info');
    document.getElementById('lanUrlText').textContent = info.lan_url;
  } catch {
    document.getElementById('lanUrlText').textContent = window.location.origin;
  }
}

function closeQrModal() {
  document.getElementById('qrModal').classList.add('hidden');
}

async function openPublishModal() {
  document.getElementById('publishModal').classList.remove('hidden');
  document.getElementById('pubResultMsg').classList.add('hidden');
  try {
    const st = await api('./api/publish/status');
    renderPublishStatus(st);
  } catch (err) {
    document.getElementById('pubRepoText').textContent = '获取状态失败';
    showToast(err.message);
  }
}

function closePublishModal() {
  document.getElementById('publishModal').classList.add('hidden');
}

function renderPublishStatus(st) {
  const repoLabel = st.repo_full_name
    ? `${st.repo_full_name}${st.is_private ? '（私有）' : ''}`
    : '未绑定（点击同步将自动创建私有仓库）';
  document.getElementById('pubRepoText').textContent = repoLabel;
  document.getElementById('pubLastTimeText').textContent = st.last_published_at || '尚未同步';

  const urlInput = document.getElementById('pubUrlInput');
  const link = document.getElementById('pubPagesLink');
  const qrWrap = document.getElementById('pubQrWrap');
  const tip = document.getElementById('pubPrivateTip');

  if (urlInput && document.activeElement !== urlInput) {
    urlInput.value = st.pages_url || '';
  }

  if (st.pages_url) {
    link.textContent = st.pages_url;
    link.href = st.pages_url;
    link.classList.remove('hidden');
    qrWrap.classList.remove('hidden');
    tip.classList.add('hidden');
    document.getElementById('pubQrImage').src = `./api/publish/qr.png?t=${Date.now()}`;
  } else {
    link.classList.add('hidden');
    qrWrap.classList.add('hidden');
    tip.classList.remove('hidden');
  }
}

async function saveCloudUrl() {
  const val = document.getElementById('pubUrlInput').value.trim();
  try {
    const st = await api('./api/publish/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pages_url: val })
    });
    renderPublishStatus(st);
    showToast(val ? '云端网址已保存，可扫码打开' : '已清空云端网址');
  } catch (err) {
    showToast(err.message);
  }
}

async function runCloudPublish() {
  const btn = document.getElementById('pubRunBtn');
  const msg = document.getElementById('pubResultMsg');
  btn.disabled = true;
  btn.textContent = '正在增量同步…';
  msg.classList.remove('hidden');
  msg.textContent = '正在导出静态衣橱并推送至私有仓库，请稍候…';

  try {
    const res = await api('./api/publish/run', { method: 'POST' });
    renderPublishStatus(res);
    msg.textContent = `同步完成：上传 ${res.uploaded_files} 个变更文件，跳过 ${res.skipped_files} 个未变更文件（Cloudflare Pages 约 15~30 秒自动生效）`;
    showToast('已成功同步至私有云端');
  } catch (err) {
    msg.textContent = `发布失败：${err.message}`;
    showToast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = '一键同步发布';
  }
}

// ============================================================================
// 工具函数 & PWA Service Worker 注册
// ============================================================================
let toastTimer = null;
function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeJs(str) {
  return String(str ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => {});
  });
}

window.addEventListener('online', () => {
  if (state.mode === 'cloud') applyModeUI();
});
window.addEventListener('offline', () => {
  if (state.mode === 'cloud') applyModeUI();
});

document.addEventListener('DOMContentLoaded', () => {
  initDragAndDrop();
  refreshData().catch(err => showToast(err.message));
});
