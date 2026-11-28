/* =====================================================================
   荣誉资料库 · Hall of Honours
   零依赖单页应用逻辑
   存储分两层：
     · 荣誉元数据 → localStorage（体积小、读取同步）
     · 附件原始文件 → IndexedDB（Blob，可刷新后预览 / 下载）
   ===================================================================== */
(function () {
  'use strict';

  /* ============ 1. 常量与配置 ============ */
  const STORE_KEY = 'hall-of-honours.v1';
  const STORE_META = 'hall-of-honours.meta.v1';

  /* 附件文件内容存 IndexedDB，localStorage 只放元数据 */
  const FileStore = window.HHFileStore || null;

  /* 单文件上限：超过则拒绝并提示（避免一次写爆配额拖垮整批保存） */
  const MAX_FILE_BYTES = 25 * 1024 * 1024;      // 25 MB
  const MAX_TOTAL_BYTES = 120 * 1024 * 1024;    // 单条荣誉附件合计 120 MB

  const CATEGORIES = [
    { id: 'competition', label: '竞赛获奖', glyph: '竞' },
    { id: 'certificate', label: '资格证书', glyph: '证' },
    { id: 'honor',       label: '荣誉称号', glyph: '荣' },
    { id: 'academic',    label: '学术成果', glyph: '学' },
    { id: 'work',        label: '工作表彰', glyph: '表' },
    { id: 'patent',      label: '专利 / 著作权', glyph: '专' },
    { id: 'training',    label: '培训与结业', glyph: '训' },
    { id: 'other',       label: '其他',       glyph: '其' }
  ];

  const LEVELS = {
    national:    { label: '国家级', rank: 5 },
    provincial:  { label: '省部级', rank: 4 },
    municipal:   { label: '市级',   rank: 3 },
    institution: { label: '校级 / 单位', rank: 2 },
    other:       { label: '其他',   rank: 1 }
  };

  const ACCEPT_RE = /\.(jpe?g|png|webp|gif|bmp|svg|pdf|docx?|docm|rtf|txt|md|xlsx?|pptx?)$/i;

  /* ============ 2. 状态 ============ */
  const state = {
    items: [],
    filters: { q: '', category: 'all', year: 'all' },
    sort: 'date-desc',
    view: 'grid',
    editingId: null,
    editingSnapshot: null,
    draftId: null,
    submitting: false,
    importFile: null,
    lastVerification: Promise.resolve(null),
    draftFiles: [],          // 编辑中的附件元数据（含 pending File 对象引用）
    pendingBlobs: new Map(), // fileId -> File（尚未落库的原始文件）
    storageOK: true,
    snapshotRaw: null,
    committedItems: [],
    rawCorrupt: false,
    corruptRaw: null,
    lastImport: Promise.resolve(null),
    fileStoreOK: !!(FileStore && FileStore.isSupported),
    fileStoreError: '',
    detailId: null,
    previewUrls: []          // 待回收的 objectURL
  };

  /* ============ 3. DOM 速查 ============ */
  const $  = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  const el = {
    cardsHost:   $('#cardsHost'),
    emptyState:  $('#emptyState'),
    emptyTitle:  $('#emptyTitle'),
    emptyText:   $('#emptyText'),
    searchInput: $('#searchInput'),
    yearFilter:  $('#yearFilter'),
    sortSelect:  $('#sortSelect'),
    chips:       $('#categoryChips'),
    resultLine:  $('#resultLine'),
    detailDrawer:$('#detailDrawer'),
    detailBody:  $('#detailBody'),
    editModal:   $('#editModal'),
    honorForm:   $('#honorForm'),
    editorTitle: $('#editorTitle'),
    submitBtn:   $('#submitBtn'),
    formCategory:$('#formCategory'),
    filePicker:  $('#filePicker'),
    fileList:    $('#fileList'),
    dropzone:    $('#dropzone'),
    importPicker:$('#importPicker'),
    archiveModal:$('#archiveModal'),
    toast:       $('#toast'),
    todayStamp:  $('#todayStamp')
  };

  /* ============ 4. 存储层 ============ */
  function safeParse(raw, fallback) {
    try { return JSON.parse(raw); } catch (e) { return fallback; }
  }

  function loadItems() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      state.snapshotRaw = raw;
      if (raw === null) return null;
      const parsed = safeParse(raw, null);
      if (!Array.isArray(parsed) || parsed.some(it => !isValidItem(it))) {
        state.rawCorrupt = true;
        state.corruptRaw = raw;
        return [];
      }
      return normalizeItems(parsed.filter(isValidItem));
    } catch (e) {
      state.storageOK = false;
      console.warn('[荣誉资料库] localStorage 不可用，已降级为内存模式：', e);
      return [];
    }
  }

  /* 主数据写入是事务边界；辅助统计键失败不回滚已成功的主数据。 */
  function saveItems(nextItems, options) {
    const opts = options || {};
    let latest;
    try { latest = localStorage.getItem(STORE_KEY); }
    catch (e) {
      state.storageOK = false;
      state.items = state.committedItems.slice();
      renderAll();
      return { ok: false, reason: '无法读取本地存储' };
    }
    if (!opts.skipConflict && latest !== state.snapshotRaw) {
      const parsed = safeParse(latest, null);
      if (latest === null || (Array.isArray(parsed) && parsed.every(isValidItem))) {
        state.items = latest === null ? [] : normalizeItems(parsed);
        state.committedItems = state.items.slice();
        state.snapshotRaw = latest;
        state.rawCorrupt = false;
        state.corruptRaw = null;
        renderAll();
        toast('检测到其他标签页已更新，已同步最新记录；请检查后重试');
      } else {
        state.rawCorrupt = latest !== null;
        state.corruptRaw = latest;
        toast('检测到存储内容变化，未覆盖原数据；请重新导入有效备份');
      }
      return { ok: false, reason: '记录已在其他标签页变化' };
    }
    if (state.rawCorrupt && !opts.allowCorrupt) {
      toast('原始存储内容损坏且已保留，请先导入有效备份后再修改');
      return { ok: false, reason: '原始存储内容损坏' };
    }
    const next = Array.isArray(nextItems) ? nextItems : state.items;
    let raw;
    try {
      raw = JSON.stringify(next);
      localStorage.setItem(STORE_KEY, raw);
    } catch (e) {
      state.storageOK = false;
      state.items = state.committedItems.slice();
      renderAll();
      console.warn('[荣誉资料库] 主数据保存失败：', e);
      toast('保存失败：主数据未写入，请检查浏览器存储后重试');
      return { ok: false, reason: '主数据写入失败', error: e };
    }
    state.items = next;
    state.committedItems = next.slice();
    state.snapshotRaw = raw;
    state.rawCorrupt = false;
    state.corruptRaw = null;
    state.storageOK = true;
    try {
      localStorage.setItem(STORE_META, JSON.stringify({ savedAt: new Date().toISOString(), count: next.length }));
    } catch (e) {
      console.warn('[荣誉资料库] 统计信息未能更新，但主数据已成功保存：', e);
    }
    return { ok: true };
  }

  function isValidItem(it) {
    if (!it || typeof it !== 'object' || typeof it.name !== 'string' || !it.name.trim()) return false;
    if (it.date != null && it.date !== '' && !isValidISODate(String(it.date))) return false;
    if (it.files != null && !Array.isArray(it.files)) return false;
    const files = Array.isArray(it.files) ? it.files : [];
    let total = 0;
    for (const f of files) {
      if (!f || typeof f !== 'object' || typeof f.name !== 'string' || !f.name.trim()) return false;
      const size = Number(f.size == null ? 0 : f.size);
      if (!Number.isFinite(size) || size < 0 || size > MAX_FILE_BYTES) return false;
      total += size;
      if (total > MAX_TOTAL_BYTES) return false;
    }
    return true;
  }

  function isValidISODate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
    const parts = value.split('-').map(Number);
    const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    return d.getUTCFullYear() === parts[0] && d.getUTCMonth() === parts[1] - 1 && d.getUTCDate() === parts[2];
  }

  function safeUniqueId(value, used) {
    let base = String(value == null ? '' : value).trim().replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 96);
    if (!base || !/[A-Za-z0-9]/.test(base)) base = uid();
    let id = base, suffix = 2;
    while (used && used.has(id)) id = base.slice(0, 88) + '-' + suffix++;
    if (used) used.add(id);
    return id;
  }

  function normalizeItems(items) {
    const seenHonor = new Set();
    const seenFiles = new Set();
    return (items || []).map(it => normalizeItem(it, seenHonor, seenFiles));
  }

  function normalizeItem(it, seenHonor, seenFiles) {
    const usedHonor = seenHonor || new Set();
    const usedFiles = seenFiles || new Set();
    const rawId = it && it.id;
    const rawDate = it && it.date;
    const files = Array.isArray(it && it.files) ? it.files.filter(f => f && typeof f.name === 'string' && f.name.trim()).map(f => ({
      id: safeUniqueId(f.id, usedFiles),
      name: String(f.name).trim(),
      type: String(f.type || ''),
      size: Math.max(0, Number(f.size) || 0),
      kind: kindOf(f.name, f.type),
      stored: f.stored === true,
      addedAt: timestamp(f.addedAt)
    })) : [];
    return {
      id: safeUniqueId(rawId, usedHonor),
      name: String((it && it.name) || '').trim(),
      date: isValidISODate(rawDate) ? rawDate : todayISO(),
      category: CATEGORIES.some(c => c.id === (it && it.category)) ? it.category : 'other',
      issuer: String((it && it.issuer) || '').trim(),
      level: Object.prototype.hasOwnProperty.call(LEVELS, it && it.level) ? it.level : 'other',
      summary: String((it && it.summary) || '').trim(),
      tags: Array.isArray(it && it.tags) ? it.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()) : [],
      files: files,
      createdAt: timestamp(it && it.createdAt),
      updatedAt: timestamp(it && (it.updatedAt || it.createdAt))
    };
  }

  function timestamp(value) {
    return typeof value === 'string' && Number.isFinite(Date.parse(value))
      ? new Date(value).toISOString() : new Date().toISOString();
  }

  /* ============ 5. 工具函数 ============ */
  let uidSeed = 0;
  function uid() {
    uidSeed += 1;
    return 'h' + Date.now().toString(36) + uidSeed.toString(36) + Math.random().toString(36).slice(2, 6);
  }

  function todayISO() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function categoryOf(id) {
    return CATEGORIES.find(c => c.id === id) || CATEGORIES[CATEGORIES.length - 1];
  }

  function kindOf(name, type) {
    const ext = (String(name).split('.').pop() || '').toLowerCase();
    const mime = String(type || '').toLowerCase();
    if (ext === 'svg' || mime === 'image/svg+xml') return 'file';
    if (/^(jpe?g|png|webp|gif|bmp)$/.test(ext) || /^image\/(jpeg|png|webp|gif|bmp)$/.test(mime)) return 'image';
    if (ext === 'pdf' || mime === 'application/pdf') return 'pdf';
    if (/^(docx?|docm|rtf)$/.test(ext) || /word|rtf/.test(type || '')) return 'word';
    if (/^(xlsx?)$/.test(ext)) return 'sheet';
    if (/^(pptx?)$/.test(ext)) return 'slide';
    return 'file';
  }

  function kindLabel(kind) {
    return { image: '图片', pdf: 'PDF', word: 'Word', sheet: '表格', slide: '演示', file: '文件' }[kind] || '文件';
  }

  function kindBadge(kind, name) {
    if (kind === 'image') { const e = (name.split('.').pop() || 'img'); return e.slice(0, 4).toUpperCase(); }
    if (kind === 'pdf') return 'PDF';
    if (kind === 'word') return 'DOC';
    if (kind === 'sheet') return 'XLS';
    if (kind === 'slide') return 'PPT';
    return 'FILE';
  }

  function fmtSize(bytes) {
    const b = Number(bytes) || 0;
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(b < 10240 ? 1 : 0) + ' KB';
    if (b < 1024 * 1024 * 1024) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
  }

  function fmtDate(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '—';
    const [y, m, d] = iso.split('-');
    return y + ' 年 ' + Number(m) + ' 月 ' + Number(d) + ' 日';
  }

  function fmtDateShort(iso) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso || '')) return '—';
    const [y, m, d] = iso.split('-');
    return y + '.' + m + '.' + d;
  }

  function yearOf(iso) { return /^\d{4}/.test(iso || '') ? iso.slice(0, 4) : ''; }

  function totalSize(files) { return (files || []).reduce((a, f) => a + (Number(f.size) || 0), 0); }

  let toastTimer = null;
  function toast(msg) {
    el.toast.textContent = msg;
    el.toast.classList.add('is-on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.remove('is-on'), 2600);
  }

  function readTextFile(file) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ''));
      fr.onerror = () => reject(fr.error);
      fr.readAsText(file);
    });
  }

  function downloadJSON() {
    const items = state.items.map(it => Object.assign({}, it, {
      files: it.files.map(f => Object.assign({}, f, { stored: false }))
    }));
    const payload = { app: 'hall-of-honours', version: 1, exportedAt: new Date().toISOString(), blobsIncluded: false, items: items };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '荣誉资料库-信息备份-不含原文件-' + todayISO() + '.json';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1200);
    toast('已导出 ' + state.items.length + ' 条信息；备份不包含附件原文件');
  }

  /* ============ 5.1 附件二进制：IndexedDB 读写 ============ */
  function fileStoreAvailable() {
    return !!(state.fileStoreOK && FileStore);
  }

  function ensureFileStore() {
    if (!FileStore) return Promise.reject(new Error('附件存储组件未加载'));
    return FileStore.open().then(() => {
      state.fileStoreOK = true;
      state.fileStoreError = '';
    }).catch(err => {
      state.fileStoreOK = false;
      state.fileStoreError = err.message || '附件存储暂时不可用';
      throw err;
    });
  }

  /* 核验失败时拒绝整批结果，绝不把暂时读失败当成永久缺件。 */
  function verifyAttachments(items) {
    const checked = items.map(it => Object.assign({}, it, { files: it.files.map(f => Object.assign({}, f)) }));
    if (!checked.some(it => it.files.length)) return Promise.resolve(checked);
    return ensureFileStore().then(() => Promise.all(checked.flatMap(it => it.files.map(f =>
      FileStore.has(f.id).then(exists => { f.stored = exists === true; })
    )))).then(() => checked);
  }

  /* 把 pendingBlobs 里的原始 File 写入 IndexedDB（按 fileId 作为主键） */
  function persistBlobs(honorId, files) {
    const records = [];
    files.forEach(f => {
      const blob = state.pendingBlobs.get(f.id);
      if (blob) {
        records.push({
          id: f.id,
          honorId: honorId,
          name: f.name,
          type: f.type || blob.type || '',
          size: blob.size || f.size || 0,
          blob: blob,
          addedAt: f.addedAt || new Date().toISOString()
        });
      }
    });
    if (!records.length) return Promise.resolve({ saved: 0, failed: 0, reason: '' });

    const verifyWrites = reason => Promise.all(records.map(rec =>
      (FileStore ? FileStore.has(rec.id) : Promise.resolve(false)).then(exists => exists ? rec.id : null).catch(() => null)
    )).then(ids => {
      const savedIds = ids.filter(Boolean);
      return { saved: savedIds.length, failed: records.length - savedIds.length, savedIds: savedIds, reason: savedIds.length === records.length ? '' : (reason || '附件未全部写入') };
    });
    return ensureFileStore().then(() => FileStore.putMany(records))
      .then(() => verifyWrites('附件未全部写入'))
      .catch(err => {
        console.warn('[荣誉资料库] 附件写入 IndexedDB 失败:', err);
        const msg = (err && err.message) || '未知错误';
        state.fileStoreError = msg;
        return verifyWrites(msg);
      });
  }

  /* 取原始文件 Blob */
  function getBlob(fileId) {
    if (!fileStoreAvailable()) return Promise.reject(new Error('附件存储不可用'));
    return FileStore.has(fileId).then(exists => {
      if (!exists) throw new Error('原文件未随备份导入或已不存在');
      return FileStore.get(fileId);
    }).then(rec => {
      if (!rec || !rec.blob) throw new Error('附件内容未找到（可能已被清理）');
      return rec;
    });
  }

  /* 生成临时预览 URL，并登记以便后续回收 */
  function makeURL(blob) {
    const url = URL.createObjectURL(blob);
    state.previewUrls.push(url);
    return url;
  }

  function releaseURL(url) {
    try { URL.revokeObjectURL(url); } catch (e) {}
    state.previewUrls = state.previewUrls.filter(u => u !== url);
  }

  function revokeAllPreviewURLs() {
    state.previewUrls.slice().forEach(releaseURL);
  }

  function downloadBlob(blob, filename) {
    const url = makeURL(blob.slice(0, blob.size, 'application/octet-stream'));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'attachment';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => releaseURL(url), 4000);
  }

  /* 点击附件：有原文则预览（新标签）/ 下载，无原文则给出说明 */
  function openAttachment(honorId, fileId) {
    const item = state.items.find(x => x.id === honorId);
    const meta = item && item.files.find(f => f.id === fileId);
    if (!meta) return;
    if (meta.stored === false) {
      toast('原文件未随备份导入；当前仅有附件信息');
      return;
    }
    toast('正在读取原始文件…');
    getBlob(fileId).then(rec => {
      const blob = rec.blob;
      const type = String(rec.type || blob.type || '').toLowerCase();
      const safeBitmap = /^image\/(jpeg|png|webp|gif|bmp)$/.test(type);
      const canInline = !/\.(svg|html?|xhtml|xml|txt|md)$/i.test(meta.name) && (safeBitmap || type === 'application/pdf');
      if (canInline) {
        const url = makeURL(blob.slice(0, blob.size, type));
        const win = window.open(url, '_blank');
        if (win) { try { win.opener = null; } catch (e) {} }
        if (!win) {
          releaseURL(url);
          // 弹窗被拦截：退回下载
          downloadBlob(blob, meta.name);
          toast('预览窗口被拦截，已改为下载文件');
          return;
        }
        toast('已在新标签打开「' + meta.name + '」');
      } else {
        downloadBlob(blob, meta.name);
        toast('该类型无法内嵌预览，已下载「' + meta.name + '」');
      }
    }).catch(err => {
      console.warn(err);
      toast('读取附件失败：' + (err.message || '未知错误'));
    });
  }

  /* ============ 6. 示例数据 ============ */
  function sampleItems() {
    const raw = [
      {
        name: '全国职业院校技能大赛 电子商务赛项 一等奖',
        date: '2025-11-08', category: 'competition', level: 'national',
        issuer: '教育部职业技术教育中心研究所',
        summary: '三人团队参赛，负责店铺运营与数据复盘模块，从 62 支省赛队伍中脱颖而出，决赛总分第 3 名。',
        tags: ['技能竞赛', '团队', '电商'],
        files: [
          { name: '国赛一等奖证书-扫描件.pdf', type: 'application/pdf', size: 1843200 },
          { name: '颁奖现场-合影.jpg', type: 'image/jpeg', size: 2419712 }
        ]
      },
      {
        name: '年度优秀员工',
        date: '2025-12-26', category: 'work', level: 'institution',
        issuer: '公司人力资源部',
        summary: '负责的网关重构项目把接口平均延迟从 420ms 降到 96ms，年度考核评分为 A。',
        tags: ['年度考核', '工程'],
        files: [{ name: '优秀员工公示名单.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 48640 }]
      },
      {
        name: '信息系统项目管理师（高级）',
        date: '2024-06-15', category: 'certificate', level: 'national',
        issuer: '工业和信息化部教育与考试中心',
        summary: '软考高级资格，论文与案例分析均一次通过。',
        tags: ['软考', '职称', '高级'],
        files: [{ name: '高项-电子证书.pdf', type: 'application/pdf', size: 512000 }]
      },
      {
        name: '省级教学成果奖 二等奖',
        date: '2024-09-10', category: 'academic', level: 'provincial',
        issuer: '省教育厅',
        summary: '参与《以真实项目驱动的职业院校实训课程改革》成果申报，排名第二。',
        tags: ['教学成果', '教改'],
        files: []
      },
      {
        name: '优秀指导教师',
        date: '2024-05-20', category: 'honor', level: 'municipal',
        issuer: '市教育局',
        summary: '指导学生参加市职业学校技能节，获两个二等奖。',
        tags: ['指导', '教学'],
        files: [{ name: '优秀指导教师荣誉证书.png', type: 'image/png', size: 1331200 }]
      },
      {
        name: '一种便携式数据采集装置（实用新型专利）',
        date: '2023-08-31', category: 'patent', level: 'national',
        issuer: '国家知识产权局',
        summary: '专利号 ZL2023 2 0000000.0，独立发明人，已授权并维持有效。',
        tags: ['专利', '实用新型'],
        files: [{ name: '专利授权公告文本.pdf', type: 'application/pdf', size: 976896 }]
      },
      {
        name: '暑期骨干教师企业实践结业证书',
        date: '2023-08-05', category: 'training', level: 'institution',
        issuer: '省职业教育师资培训中心',
        summary: '为期四周的企业顶岗实践，完成 120 学时并结业考核通过。',
        tags: ['培训', '实践'],
        files: [{ name: '结业证书.jpg', type: 'image/jpeg', size: 842137 }]
      },
      {
        name: '校青年教师教学基本功大赛 一等奖',
        date: '2022-12-12', category: 'competition', level: 'institution',
        issuer: '学校教务处',
        summary: '微课与现场说课环节综合排名第一。',
        tags: ['教学', '青年教师'],
        files: []
      }
    ];
    return raw.map(r => {
      const it = normalizeItem(r);
      // 示例数据只有元数据，没有真实文件内容
      it.files.forEach(f => { f.stored = false; });
      return it;
    });
  }

  /* ============ 7. 查询与统计 ============ */
  function searchBlob(it) {
    return [it.name, it.issuer, it.summary, categoryOf(it.category).label, (it.tags || []).join(' ')]
      .join(' ').toLowerCase();
  }

  function getFiltered() {
    const q = state.filters.q.trim().toLowerCase();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    let list = state.items.filter(it => {
      if (state.filters.category !== 'all' && it.category !== state.filters.category) return false;
      if (state.filters.year !== 'all' && yearOf(it.date) !== state.filters.year) return false;
      if (terms.length) {
        const blob = searchBlob(it);
        if (!terms.every(t => blob.indexOf(t) !== -1)) return false;
      }
      return true;
    });

    const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '');
    switch (state.sort) {
      case 'date-asc':   list.sort((a, b) => (a.date || '').localeCompare(b.date || '')); break;
      case 'name-asc':   list.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN')); break;
      case 'level-desc': list.sort((a, b) => (LEVELS[b.level].rank - LEVELS[a.level].rank) || byDateDesc(a, b)); break;
      case 'files-desc': list.sort((a, b) => (b.files.length - a.files.length) || byDateDesc(a, b)); break;
      default:           list.sort(byDateDesc);
    }
    return list;
  }

  function computeStats() {
    const total = state.items.length;
    const files = state.items.reduce((a, it) => a + it.files.length, 0);
    const bytes = state.items.reduce((a, it) => a + totalSize(it.files), 0);
    const cats = new Set(state.items.map(it => it.category));
    const years = {};
    state.items.forEach(it => { const y = yearOf(it.date); if (y) years[y] = (years[y] || 0) + 1; });
    const yearKeys = Object.keys(years).sort();
    return { total, files, bytes, catCount: cats.size, years, yearKeys };
  }

  /* ============ 8. 渲染：工具条 ============ */
  function renderCategoryChips() {
    const counts = {};
    state.items.forEach(it => { counts[it.category] = (counts[it.category] || 0) + 1; });
    const items = [{ id: 'all', label: '全部类别', glyph: '全', n: state.items.length }]
      .concat(CATEGORIES.filter(c => counts[c.id]).map(c => ({ id: c.id, label: c.label, n: counts[c.id] })));

    el.chips.innerHTML = items.map(c => {
      const active = state.filters.category === c.id ? ' is-active' : '';
      return '<button type="button" class="chip' + active + '" data-cat="' + c.id + '" aria-pressed="' +
        (state.filters.category === c.id) + '">' + esc(c.label) +
        '<span class="chip__n">' + c.n + '</span></button>';
    }).join('');
  }

  function renderYearOptions() {
    const stats = computeStats();
    const years = stats.yearKeys.slice().sort((a, b) => b.localeCompare(a));
    const keep = state.filters.year;
    el.yearFilter.innerHTML = '<option value="all">全部年度</option>' +
      years.map(y => '<option value="' + y + '">' + y + ' 年 · ' + stats.years[y] + ' 件</option>').join('');
    if (keep !== 'all' && years.indexOf(keep) === -1) state.filters.year = 'all';
    el.yearFilter.value = state.filters.year;
  }

  function renderStats() {
    const s = computeStats();
    $('#statTotal').textContent = s.total;
    $('#statFiles').textContent = s.files;
    $('#statCats').textContent = s.catCount;

    const latest = state.items.slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''))[0];
    $('#statTotalHint').textContent = latest ? '最近一件 · ' + fmtDateShort(latest.date) : '尚无收录';
    $('#statFilesHint').textContent = s.files ? '合计 ' + fmtSize(s.bytes) : '未附加任何文件';
    $('#statCatsHint').textContent = s.catCount ? '共 ' + CATEGORIES.length + ' 类可选' : '—';

    const years = s.yearKeys.slice(-7);
    const max = Math.max.apply(null, years.map(y => s.years[y]).concat([1]));
    $('#statSpark').innerHTML = years.length
      ? years.map(y => {
          const active = state.filters.year === y ? ' is-active' : '';
          const h = Math.max(6, Math.round((s.years[y] / max) * 40));
          return '<button type="button" class="spark' + active + '" data-year="' + y + '" title="' + y + ' 年 · ' +
            s.years[y] + ' 件" aria-label="筛选 ' + y + ' 年，共 ' + s.years[y] + ' 件">' +
            '<span class="spark__n">' + s.years[y] + '</span>' +
            '<span class="spark__bar" style="height:' + h + 'px"></span>' +
            '<span class="spark__yr">' + y.slice(2) + '</span></button>';
        }).join('')
      : '<p class="stat__hint">暂无年度数据</p>';
  }

  function renderResultLine(list) {
    const parts = [];
    parts.push('显示 <b>' + list.length + '</b> / ' + state.items.length + ' 件');
    if (state.filters.q.trim()) parts.push('关键词「' + esc(state.filters.q.trim()) + '」');
    if (state.filters.category !== 'all') parts.push('类别 ' + esc(categoryOf(state.filters.category).label));
    if (state.filters.year !== 'all') parts.push(state.filters.year + ' 年');
    el.resultLine.innerHTML = parts.join(' · ');
  }

  /* ============ 9. 渲染：列表 ============ */
  function cardHTML(it, idx) {
    const cat = categoryOf(it.category);
    const lvl = LEVELS[it.level];
    const pinned = idx === 0 && state.sort === 'date-desc' && state.filters.q === '' &&
      state.filters.category === 'all' && state.filters.year === 'all';
    return '' +
      '<article class="card' + (pinned ? ' is-pinned' : '') + '" tabindex="0" role="button" data-id="' + esc(it.id) + '" ' +
      'aria-label="查看详情：' + esc(it.name) + '">' +
        '<div class="card__head">' +
          '<span class="card__badge" aria-hidden="true">' + esc(cat.glyph) + '</span>' +
          '<div class="card__titles">' +
            '<div class="card__cat">' + esc(cat.label) + '<span class="dot"></span>' + esc(lvl.label) + '</div>' +
            '<h3 class="card__name">' + esc(it.name) + '</h3>' +
          '</div>' +
        '</div>' +
        (it.issuer ? '<p class="card__issuer">' + esc(it.issuer) + '</p>' : '') +
        (it.summary ? '<p class="card__summary">' + esc(it.summary) + '</p>' : '') +
        '<div class="card__foot">' +
          '<span class="card__date">' + fmtDateShort(it.date) + '</span>' +
          '<span class="card__files">' +
            (it.files.length ? it.files.length + ' 份附件' : '无附件') +
          '</span>' +
        '</div>' +
      '</article>';
  }

  function renderList() {
    const list = getFiltered();
    renderResultLine(list);

    if (!state.items.length) {
      el.cardsHost.innerHTML = '';
      el.emptyState.hidden = false;
      el.emptyTitle.textContent = state.rawCorrupt ? '本地档案需要恢复' : '档案柜还是空的';
      el.emptyText.textContent = state.rawCorrupt
        ? '检测到损坏的本地数据，原始内容已保留且不会被示例覆盖。请在「档案柜」导入有效的信息备份恢复。'
        : '收录第一件荣誉，把奖项名称、时间、颁发单位与证明材料一起存进来。所有内容只保存在本机浏览器。';
      return;
    }

    if (!list.length) {
      el.cardsHost.innerHTML = '';
      el.emptyState.hidden = false;
      el.emptyTitle.textContent = '没有匹配的档案';
      el.emptyText.textContent = '试试换个关键词，或把类别、年度筛选放宽一些。';
      return;
    }

    el.emptyState.hidden = true;
    el.cardsHost.innerHTML = list.map(cardHTML).join('');
    // 逐张入场
    $$('.card', el.cardsHost).forEach((c, i) => {
      c.style.animation = 'fadeUp .38s cubic-bezier(.2,.8,.2,1) both';
      c.style.animationDelay = Math.min(i * 34, 320) + 'ms';
    });
  }

  /* ============ 10. 渲染：纪念锚点（展厅） ============ */
  function renderExhibit() {
    const latest = state.items.slice().sort((a, b) => {
      const d = (b.date || '').localeCompare(a.date || '');
      return d !== 0 ? d : (b.createdAt || '').localeCompare(a.createdAt || '');
    })[0];

    const title = $('#exhibitTitle');
    const meta = $('#exhibitMeta');
    const desc = $('#exhibitDesc');
    const no = $('#exhibitNo');

    if (!latest) {
      title.textContent = '待入册的第一份荣誉';
      meta.innerHTML = '<span>尚无馆藏</span>';
      desc.textContent = '';
      no.textContent = 'No. 000';
      $('[data-action="open-exhibit"]').disabled = true;
      $('[data-action="open-exhibit"]').style.opacity = '.45';
      return;
    }

    $('[data-action="open-exhibit"]').disabled = false;
    $('[data-action="open-exhibit"]').style.opacity = '';
    const cat = categoryOf(latest.category);
    title.textContent = latest.name;
    meta.innerHTML = [
      '<span>' + fmtDate(latest.date) + '</span>',
      '<span class="sep">·</span>',
      '<span>' + esc(cat.label) + '</span>',
      '<span class="sep">·</span>',
      '<span>' + esc(LEVELS[latest.level].label) + '</span>'
    ].join('');
    desc.textContent = latest.summary || (latest.issuer ? '由 ' + latest.issuer + ' 颁发。' : '');
    const seq = state.items.length;
    no.textContent = 'No. ' + String(seq).padStart(3, '0') + ' · ' + fmtDateShort(latest.date);
  }

  function renderAll() {
    renderCategoryChips();
    renderYearOptions();
    renderStats();
    renderList();
    renderExhibit();
  }

  /* ============ 11. 详情抽屉 ============ */
  function openDetail(id) {
    const it = state.items.find(x => x.id === id);
    if (!it) return;
    state.detailId = id;
    revokeAllPreviewURLs();
    const cat = categoryOf(it.category);
    const lvl = LEVELS[it.level];

    const withBlob = it.files.filter(f => f.stored !== false).length;
    const metaOnly = it.files.length - withBlob;

    const filesHTML = it.files.length
      ? '<div class="attachlist">' + it.files.map(f =>
          '<div class="attach' + (f.stored === false ? ' attach--metaonly' : '') + '">' +
            '<span class="attach__icon" data-kind="' + esc(f.kind) + '">' + esc(kindBadge(f.kind, f.name)) + '</span>' +
            '<span class="attach__body">' +
              '<span class="attach__name" title="' + esc(f.name) + '">' + esc(f.name) + '</span>' +
              '<span class="attach__sub">' + esc(kindLabel(f.kind)) + ' · ' + fmtSize(f.size) +
                (f.stored === false ? ' · 原文件未随备份导入或已不存在' : ' · 已存本机') +
              '</span>' +
            '</span>' +
            (f.stored === false
              ? '<span class="attach__actions"><span class="attach__tag">无原文件</span></span>'
              : '<span class="attach__actions">' +
                  ((f.kind === 'image' || f.kind === 'pdf') ? '<button class="btn btn--link" type="button" data-action="open-file" ' +
                    'data-honor="' + esc(it.id) + '" data-file="' + esc(f.id) + '">预览</button>' : '') +
                  '<button class="btn btn--link" type="button" data-action="download-file" ' +
                    'data-honor="' + esc(it.id) + '" data-file="' + esc(f.id) + '">下载</button>' +
                '</span>') +
          '</div>').join('') + '</div>' +
        '<p class="dt__text dt__text--muted" style="margin-top:9px;font-size:11.5px">' +
          '本地模式：原始文件保存在本浏览器的 IndexedDB 中，可随时预览或下载；' +
          '不会上传到任何服务器。清除浏览器站点数据会一并删除这些附件。' +
          (metaOnly ? '<br>其中 ' + metaOnly + ' 个附件仅有信息，原文件未随备份导入或已不存在；请编辑后重新添加原文件。' : '') +
        '</p>'
      : '<p class="dt__text dt__text--muted">这件荣誉还没有附带证明材料，可通过「编辑」补充。</p>';

    el.detailBody.innerHTML = '' +
      '<header class="dt__head">' +
        '<div class="dt__cat">' + esc(cat.label) + ' <span style="opacity:.5">/</span> ' + esc(lvl.label) + '</div>' +
        '<h2 class="dt__name" id="detailTitle">' + esc(it.name) + '</h2>' +
        '<div class="dt__meta">' +
          '<span>' + fmtDate(it.date) + '</span>' +
          '<span>' + esc(lvl.label) + '</span>' +
          '<span>' + it.files.length + ' 份附件</span>' +
        '</div>' +
      '</header>' +
      '<div class="dt__main">' +
        '<section class="dt__section">' +
          '<div class="dt__label">颁发单位</div>' +
          '<p class="dt__text">' + (it.issuer ? esc(it.issuer) : '<span class="dt__text--muted">未填写</span>') + '</p>' +
        '</section>' +
        '<section class="dt__section">' +
          '<div class="dt__label">简介</div>' +
          '<p class="dt__text">' + (it.summary ? esc(it.summary) : '<span class="dt__text--muted">未填写简介</span>') + '</p>' +
        '</section>' +
        (it.tags.length ?
        '<section class="dt__section">' +
          '<div class="dt__label">标签</div>' +
          '<div class="tagrow">' + it.tags.map(t => '<span class="tag">' + esc(t) + '</span>').join('') + '</div>' +
        '</section>' : '') +
        '<section class="dt__section">' +
          '<div class="dt__label">证明材料 · ' + it.files.length + '</div>' +
          filesHTML +
        '</section>' +
        '<section class="dt__section">' +
          '<div class="dt__label">档案信息</div>' +
          '<dl class="dt__pairs">' +
            '<dt>收录编号</dt><dd style="font-family:var(--font-mono);font-size:11.5px">' + esc(it.id.toUpperCase()) + '</dd>' +
            '<dt>录入时间</dt><dd>' + esc((it.createdAt || '').slice(0, 10)) + '</dd>' +
            '<dt>最近更新</dt><dd>' + esc((it.updatedAt || '').slice(0, 10)) + '</dd>' +
          '</dl>' +
        '</section>' +
      '</div>' +
      '<footer class="dt__foot">' +
        '<button class="btn btn--copper" type="button" data-action="edit-detail" data-id="' + esc(it.id) + '">编辑这件</button>' +
        '<button class="btn btn--ghost" type="button" data-action="close-detail">关闭</button>' +
        '<button class="btn btn--danger" type="button" data-action="delete-detail" data-id="' + esc(it.id) + '">删除</button>' +
      '</footer>';

    el.detailDrawer.hidden = false;
    lockBody(true);
    const closeBtn = $('.drawer__close', el.detailDrawer);
    if (closeBtn) closeBtn.focus();
  }

  function closeDetail() {
    el.detailDrawer.hidden = true;
    revokeAllPreviewURLs();
    unlockIfIdle();
  }

  /* ============ 12. 表单（新增 / 编辑） ============ */
  function populateCategorySelect() {
    el.formCategory.innerHTML = CATEGORIES.map(c =>
      '<option value="' + c.id + '">' + esc(c.label) + '</option>').join('');
  }

  function openEditor(id) {
    if (state.submitting) return;
    state.editingId = id || null;
    state.editingSnapshot = null;
    state.draftId = id || uid();
    state.pendingBlobs.clear();
    state.draftFiles = [];
    const form = el.honorForm;
    form.reset();
    clearErrors();

    if (id) {
      const it = state.items.find(x => x.id === id);
      if (!it) return;
      el.editorTitle.textContent = '编辑档案';
      el.submitBtn.textContent = '保存修改';
      form.elements.id.value = it.id;
      form.elements.name.value = it.name;
      form.elements.date.value = it.date;
      form.elements.category.value = it.category;
      form.elements.issuer.value = it.issuer;
      form.elements.level.value = it.level;
      form.elements.summary.value = it.summary;
      form.elements.tags.value = it.tags.join(', ');
      // 保留已有附件元数据（文件内容仍在 IndexedDB，此处不再重写）
      state.draftFiles = it.files.map(f => Object.assign({}, f));
      state.editingSnapshot = JSON.stringify(it);
    } else {
      el.editorTitle.textContent = '收录新荣誉';
      el.submitBtn.textContent = '收录入册';
      form.elements.id.value = '';
      form.elements.date.value = todayISO();
      form.elements.category.value = state.filters.category !== 'all' ? state.filters.category : 'competition';
      form.elements.level.value = 'other';
    }

    renderFileList();
    updateSummaryCount();
    el.editModal.hidden = false;
    lockBody(true);
    setTimeout(() => { try { form.elements.name.focus(); } catch (e) {} }, 60);
  }

  function closeEditor() {
    if (state.submitting) { toast('正在保存，请稍候再关闭'); return; }
    el.editModal.hidden = true;
    state.draftFiles = [];
    state.pendingBlobs.clear();
    state.editingId = null;
    unlockIfIdle();
  }

  function clearErrors() {
    $$('.field', el.honorForm).forEach(f => f.classList.remove('has-error'));
    $$('.field__err', el.honorForm).forEach(e => { e.textContent = ''; });
  }

  function setError(name, msg) {
    const input = el.honorForm.elements[name];
    const wrap = input ? input.closest('.field') : null;
    const err = $('[data-err="' + name + '"]', el.honorForm);
    if (wrap) wrap.classList.add('has-error');
    if (err) err.textContent = msg;
  }

  function updateSummaryCount() {
    const v = el.honorForm.elements.summary.value || '';
    const node = $('#summaryCount');
    if (node) node.textContent = v.length;
  }

  function renderFileList() {
    if (!state.draftFiles.length) {
      el.fileList.innerHTML = '';
      return;
    }
    el.fileList.innerHTML = state.draftFiles.map((f, i) => {
      const kind = f.kind || kindOf(f.name, f.type);
      const isPending = state.pendingBlobs.has(f.id);
      const hasStored = f.stored !== false;
      const status = isPending ? '待保存' : (hasStored ? '已存本机' : '仅元数据');
      return '<li class="attach' + (hasStored || isPending ? '' : ' attach--metaonly') + '">' +
        '<span class="attach__icon" data-kind="' + esc(kind) + '">' + esc(kindBadge(kind, f.name)) + '</span>' +
        '<span class="attach__body">' +
          '<span class="attach__name" title="' + esc(f.name) + '">' + esc(f.name) + '</span>' +
          '<span class="attach__sub">' + esc(kindLabel(kind)) + ' · ' + fmtSize(f.size) + ' · ' + status + '</span>' +
        '</span>' +
        '<button class="btn btn--link" type="button" data-action="remove-file" data-idx="' + i + '" ' +
          'aria-label="移除附件 ' + esc(f.name) + '">移除</button>' +
      '</li>';
    }).join('');
  }

  function addFiles(fileListLike) {
    if (state.submitting) return;
    const files = Array.prototype.slice.call(fileListLike || []);
    if (!files.length) return;
    let added = 0, skipped = 0, tooBig = 0, overTotal = 0, oversize = '';

    files.forEach(f => {
      if (!ACCEPT_RE.test(f.name)) { skipped++; return; }
      if (f.size > MAX_FILE_BYTES) {
        tooBig++;
        oversize = f.name;
        return;
      }
      const dup = state.draftFiles.some(x => x.name === f.name && x.size === f.size);
      if (dup) return;
      if (totalSize(state.draftFiles) + f.size > MAX_TOTAL_BYTES) {
        overTotal++;
        return;
      }
      const kind = kindOf(f.name, f.type);
      const meta = {
        id: uid(),
        name: f.name,
        type: f.type || '',
        size: f.size || 0,
        kind: kind,
        stored: true,
        addedAt: new Date().toISOString()
      };
      state.draftFiles.push(meta);
      // 原始 File 暂存在内存，提交表单时统一写入 IndexedDB
      state.pendingBlobs.set(meta.id, f);
      added++;
    });

    const total = state.draftFiles.reduce((a, f) => a + f.size, 0);
    renderFileList();

    if (tooBig) {
      toast('「' + oversize + '」超过单文件 ' + fmtSize(MAX_FILE_BYTES) + ' 上限，已跳过 ' + tooBig + ' 个');
    } else if (overTotal) {
      toast('单条荣誉附件总量上限为 ' + fmtSize(MAX_TOTAL_BYTES) + '，已拦截 ' + overTotal + ' 个超限文件');
    } else if (skipped) {
      toast('已跳过 ' + skipped + ' 个不支持的格式（支持图片 / PDF / Word）');
    } else if (total > MAX_TOTAL_BYTES) {
      toast('附件合计 ' + fmtSize(total) + '，接近浏览器存储上限，建议精简后再保存');
    } else if (added) {
      toast('已选择 ' + added + ' 个附件，保存后写入本机存储');
    }
  }

  function buildTags(raw) {
    return String(raw || '')
      .split(/[,，;；\s]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 8);
  }

  function onSubmit(ev) {
    ev.preventDefault();
    if (state.submitting) return;
    clearErrors();
    const form = el.honorForm;
    const name = form.elements.name.value.trim();
    const date = form.elements.date.value;

    let bad = false;
    if (!name) { setError('name', '请填写荣誉名称'); bad = true; }
    if (!isValidISODate(date)) { setError('date', '请选择有效的获得时间'); bad = true; }
    if (bad) {
      const first = $('.field.has-error input, .field.has-error select', form);
      if (first) first.focus();
      return;
    }

    const draftTotal = totalSize(state.draftFiles);
    if (draftTotal > MAX_TOTAL_BYTES) {
      toast('附件合计超过单条 ' + fmtSize(MAX_TOTAL_BYTES) + ' 上限，请移除部分文件后再保存');
      return;
    }
    const now = new Date().toISOString();
    const payload = {
      name: name,
      date: date,
      category: form.elements.category.value,
      issuer: form.elements.issuer.value.trim(),
      level: form.elements.level.value,
      summary: form.elements.summary.value.trim(),
      tags: buildTags(form.elements.tags.value),
      files: state.draftFiles.map(f => Object.assign({}, f))
    };

    const editingId = (form.elements.id.value || '').trim();
    const targetId = editingId || state.draftId || uid();

    // 先写附件二进制，成功后再提交元数据，避免出现“有元数据没文件”的假象
    state.submitting = true;
    el.submitBtn.disabled = true;
    const restoreBtn = () => { state.submitting = false; el.submitBtn.disabled = false; };
    toast('正在保存附件…');

    /**
     * 提交事务：附件落库 → 元数据落库。
     * 任何一步抛错都必须能被用户看到并让按钮恢复，不能静默失败。
     * 完成后 resolve 生成的记录 id，便于调用方（含自检）确定性等待。
     */
    const commit = async (result) => {
      const savedIds = new Set(result.savedIds || []);
      payload.files.forEach(f => {
        if (state.pendingBlobs.has(f.id)) f.stored = savedIds.has(f.id);
      });
      if (result.failed > 0) {
        restoreBtn();
        state.fileStoreError = result.reason || '附件写入失败';
        renderFileList();
        toast('附件保存失败：已保留表单与所选原文件，请重试或移除失败附件');
        return null;
      }

      let previous = null;
      let item;
      if (editingId) {
        const idx = state.items.findIndex(x => x.id === editingId);
        if (idx === -1) throw new Error('要编辑的记录已不存在（可能已被删除）');
        previous = state.items[idx];
        if (JSON.stringify(previous) !== state.editingSnapshot) {
          restoreBtn();
          toast('该档案已在其他标签页变化，未覆盖；草稿已保留，请核对最新档案后重新编辑');
          return null;
        }
        item = normalizeItem(Object.assign({}, previous, payload, { updatedAt: now }));
      } else {
        item = normalizeItem(Object.assign({}, payload, { id: targetId, createdAt: now, updatedAt: now }));
      }
      const nextItems = editingId
        ? state.items.map(x => x.id === editingId ? item : x)
        : [item].concat(state.items);
      const persisted = saveItems(nextItems);
      if (!persisted.ok) {
        restoreBtn();
        renderFileList();
        return null;
      }
      if (previous && fileStoreAvailable()) {
        const retained = new Set(item.files.map(f => f.id));
        const removedIds = previous.files.filter(f => !retained.has(f.id)).map(f => f.id);
        if (removedIds.length) await FileStore.removeMany(removedIds).catch(err => console.warn('[荣誉资料库] 清理已移除附件失败：', err));
      }
      state.pendingBlobs.clear();
      renderAll();
      restoreBtn();
      closeEditor();
      toast(editingId ? '已保存修改' : '已收录：' + item.name);
      if (editingId && !el.detailDrawer.hidden) openDetail(editingId);
      return item.id;
    };

    // 统一走一条链：附件写入 → 元数据提交，异常一律冒泡到最后的 catch
    const job = (persistBlobs(targetId, payload.files)
      .then(commit)
    ).then(id => {
      restoreBtn();
      return id;
    }, err => {
      restoreBtn();
      console.error('[荣誉资料库] 提交失败:', err);
      toast('保存失败：' + (err && err.message ? err.message : '未知错误') + '（请重试或先导出备份）');
      return null;
    });

    // 记录最后一次提交的 Promise，供自检/调试确定性等待
    state.lastSubmit = job.catch(() => null);
    return job;
  }

  function deleteItem(id) {
    const it = state.items.find(x => x.id === id);
    if (!it) return;
    if (!window.confirm('确定从档案册中删除「' + it.name + '」吗？\n该操作不可撤销，建议先导出备份。')) return;
    const result = saveItems(state.items.filter(x => x.id !== id));
    if (!result.ok) return;
    // 仅在主数据提交成功后清理，失败时保留旧原件。
    const ids = (it.files || []).map(f => f.id);
    if (fileStoreAvailable() && ids.length) {
      FileStore.removeMany(ids).catch(err => console.warn('[荣誉资料库] 清理附件失败:', err));
    }
    if (!el.detailDrawer.hidden) closeDetail();
    renderAll();
    toast('已删除 1 条记录');
  }

  /* ============ 13. 滚动锁 ============ */
  function lockBody(on) {
    document.body.classList.toggle('is-locked', !!on);
  }
  function unlockIfIdle() {
    const anyOpen = !el.detailDrawer.hidden || !el.editModal.hidden || !el.archiveModal.hidden;
    lockBody(anyOpen);
  }

  function importBackupFile(file) {
    if (!file) return Promise.resolve({ ok: false, reason: '未选择备份' });
    state.importFile = file;
    const retryButton = $('[data-action="retry-import"]');
    if (retryButton) retryButton.hidden = false;
    return readTextFile(file).then(text => {
      const data = safeParse(text, null);
      const list = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : null);
      if (!list || !list.length || list.some(it => !isValidItem(it))) {
        toast('导入失败：备份中包含无效荣誉或附件信息');
        return { ok: false, reason: '无效备份内容' };
      }
      if (state.items.length && !window.confirm('导入将替换当前 ' + state.items.length + ' 条记录，继续吗？原附件不会被删除。'))
        return { ok: false, reason: '已取消导入' };
      const valid = normalizeItems(list);
      const importSnapshot = state.snapshotRaw;
      return verifyAttachments(valid).then(verified => {
        if (state.snapshotRaw !== importSnapshot) {
          toast('核验期间其他标签页更新了档案，未覆盖；请检查后重试导入');
          return { ok: false, reason: '核验期间档案已变化' };
        }
        const result = saveItems(verified, { allowCorrupt: true });
        if (!result.ok) return result;
        state.importFile = null;
        if (retryButton) retryButton.hidden = true;
        renderAll();
        closeArchive();
        toast('已导入 ' + verified.length + ' 条信息；缺失原文件将标为未随备份导入。被替换记录的原附件不会自动删除');
        return { ok: true, count: verified.length };
      });
    }).catch(err => {
      console.warn(err);
      toast('原文件核验或备份读取暂时失败：' + (err && err.message || '未知错误') + '；已保留备份，可重试');
      return { ok: false, reason: err && err.message || '读取或核验失败' };
    });
  }

  /* ============ 14. 事件绑定 ============ */
  function bind() {
    window.addEventListener('storage', e => {
      if (e.key !== STORE_KEY) return;
      state.snapshotRaw = e.newValue;
      if (e.newValue === null) {
        state.items = [];
        state.committedItems = [];
        state.rawCorrupt = false;
        state.corruptRaw = null;
      } else {
        const parsed = safeParse(e.newValue, null);
        if (!Array.isArray(parsed) || parsed.some(it => !isValidItem(it))) {
          state.rawCorrupt = true;
          state.corruptRaw = e.newValue;
          toast('其他标签页写入的数据无法识别；已保留原始内容，请导入有效备份');
          return;
        }
        state.items = normalizeItems(parsed.filter(isValidItem));
        state.committedItems = state.items.slice();
        state.rawCorrupt = false;
        state.corruptRaw = null;
        toast('已同步其他标签页的最新记录');
      }
      renderAll();
    });
    // 搜索（防抖）
    let qTimer = null;
    el.searchInput.addEventListener('input', () => {
      clearTimeout(qTimer);
      qTimer = setTimeout(() => {
        state.filters.q = el.searchInput.value;
        renderList();
      }, 110);
    });

    el.searchInput.addEventListener('keydown', e => {
      if (e.key === 'Escape') { el.searchInput.value = ''; state.filters.q = ''; renderList(); }
    });

    el.yearFilter.addEventListener('change', () => {
      state.filters.year = el.yearFilter.value;
      renderStats(); renderList(); renderCategoryChips();
    });

    el.sortSelect.addEventListener('change', () => {
      state.sort = el.sortSelect.value;
      renderList();
    });

    // 类别胶囊 / 年度柱（事件委托）
    el.chips.addEventListener('click', e => {
      const btn = e.target.closest('[data-cat]');
      if (!btn) return;
      state.filters.category = btn.getAttribute('data-cat');
      renderCategoryChips();
      renderList();
    });

    $('#statSpark').addEventListener('click', e => {
      const btn = e.target.closest('[data-year]');
      if (!btn) return;
      const y = btn.getAttribute('data-year');
      state.filters.year = state.filters.year === y ? 'all' : y;
      el.yearFilter.value = state.filters.year;
      renderStats(); renderList();
    });

    // 列表点击 / 键盘
    el.cardsHost.addEventListener('click', e => {
      const card = e.target.closest('.card');
      if (card) openDetail(card.getAttribute('data-id'));
    });
    el.cardsHost.addEventListener('keydown', e => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const card = e.target.closest('.card');
      if (!card) return;
      e.preventDefault();
      openDetail(card.getAttribute('data-id'));
    });

    // 全局动作委托
    document.addEventListener('click', e => {
      const t = e.target.closest('[data-action]');
      if (!t) return;
      const action = t.getAttribute('data-action');
      switch (action) {
        case 'new-honor': openEditor(null); break;
        case 'open-exhibit': {
          const latest = getFiltered()[0] || state.items[0];
          if (latest) openDetail(latest.id);
          break;
        }
        case 'close-detail': closeDetail(); break;
        case 'edit-detail': closeDetail(); openEditor(t.getAttribute('data-id')); break;
        case 'delete-detail': deleteItem(t.getAttribute('data-id')); break;
        case 'close-editor': closeEditor(); break;
        case 'reset-filters':
          state.filters = { q: '', category: 'all', year: 'all' };
          el.searchInput.value = '';
          el.yearFilter.value = 'all';
          renderAll();
          toast('筛选条件已重置');
          break;
        case 'load-samples': loadSamples(); break;
        case 'export-json': downloadJSON(); break;
        case 'import-json': el.importPicker.click(); break;
        case 'retry-import': state.lastImport = importBackupFile(state.importFile); break;
        case 'clear-all': clearAll(); break;
        case 'close-archive': closeArchive(); break;
        case 'focus-search':
          el.searchInput.scrollIntoView({ block: 'center', behavior: 'smooth' });
          setTimeout(() => el.searchInput.focus(), 180);
          break;
        case 'remove-file': {
          if (state.submitting) break;
          const i = Number(t.getAttribute('data-idx'));
          if (i >= 0 && state.draftFiles[i]) {
            const removed = state.draftFiles[i];
            state.pendingBlobs.delete(removed.id);
            // 已落库的附件在此处只解除关联，真正删除在保存时处理
            state.draftFiles.splice(i, 1);
            renderFileList();
          }
          break;
        }
        case 'open-file':
          openAttachment(t.getAttribute('data-honor'), t.getAttribute('data-file'));
          break;
        case 'download-file': {
          const honorId = t.getAttribute('data-honor');
          const fileId = t.getAttribute('data-file');
          const item = state.items.find(x => x.id === honorId);
          const meta = item && item.files.find(f => f.id === fileId);
          if (!meta) break;
          if (meta.stored === false) { toast('该附件只有元数据，没有可下载的原文件'); break; }
          toast('正在准备下载…');
          getBlob(fileId).then(rec => {
            downloadBlob(rec.blob, meta.name);
            toast('已开始下载「' + meta.name + '」');
          }).catch(err => {
            console.warn(err);
            toast('下载失败：' + (err.message || '未知错误'));
          });
          break;
        }
      }
    });

    // 导航
    document.addEventListener('click', e => {
      const nav = e.target.closest('[data-nav]');
      if (!nav) return;
      $$('[data-nav]').forEach(b => b.classList.toggle('is-active', b === nav));
      switch (nav.getAttribute('data-nav')) {
        case 'library':
          window.scrollTo({ top: 0, behavior: 'smooth' });
          break;
        case 'stats':
          $('.ledger').scrollIntoView({ behavior: 'smooth', block: 'start' });
          break;
        case 'archive':
          el.archiveModal.hidden = false;
          lockBody(true);
          refreshArchiveUsage();
          break;
      }
    });

    // 视图切换
    $$('[data-view]').forEach(btn => {
      if (btn.classList.contains('viewtoggle__btn')) {
        btn.addEventListener('click', () => {
          state.view = btn.getAttribute('data-view');
          el.cardsHost.setAttribute('data-view', state.view);
          $$('.viewtoggle__btn').forEach(b => {
            const on = b === btn;
            b.classList.toggle('is-active', on);
            b.setAttribute('aria-pressed', String(on));
          });
        });
      }
    });

    // 表单
    el.honorForm.addEventListener('submit', onSubmit);    el.honorForm.elements.summary.addEventListener('input', updateSummaryCount);

    // 附件选择
    el.dropzone.addEventListener('click', () => el.filePicker.click());
    el.dropzone.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.filePicker.click(); }
    });
    el.filePicker.addEventListener('change', () => {
      addFiles(el.filePicker.files);
      el.filePicker.value = '';
    });

    ['dragenter', 'dragover'].forEach(ev => el.dropzone.addEventListener(ev, e => {
      e.preventDefault(); el.dropzone.classList.add('is-over');
    }));
    ['dragleave', 'drop'].forEach(ev => el.dropzone.addEventListener(ev, e => {
      e.preventDefault(); el.dropzone.classList.remove('is-over');
    }));
    el.dropzone.addEventListener('drop', e => {
      if (e.dataTransfer && e.dataTransfer.files) addFiles(e.dataTransfer.files);
    });

    // 导入
    el.importPicker.addEventListener('change', () => {
      const f = el.importPicker.files && el.importPicker.files[0];
      el.importPicker.value = '';
      if (!f) return;
      state.lastImport = importBackupFile(f);
    });

    // ESC 关闭
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        if (!el.editModal.hidden) { closeEditor(); return; }
        if (!el.archiveModal.hidden) { closeArchive(); return; }
        if (!el.detailDrawer.hidden) { closeDetail(); return; }
      }
      // 斜杠聚焦搜索
      if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) &&
          el.editModal.hidden && el.detailDrawer.hidden && el.archiveModal.hidden) {
        e.preventDefault();
        el.searchInput.focus();
      }
      // N 新建
      if ((e.key === 'n' || e.key === 'N') && !e.metaKey && !e.ctrlKey &&
          !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) &&
          el.editModal.hidden && el.detailDrawer.hidden && el.archiveModal.hidden) {
        e.preventDefault();
        openEditor(null);
      }
    });
  }

  function closeArchive() {
    el.archiveModal.hidden = true;
    unlockIfIdle();
  }

  /* 档案柜里的附件存储用量 */
  function refreshArchiveUsage() {
    const node = $('#archiveUsage');
    if (!node) return;
    if (!fileStoreAvailable()) {
      node.textContent = '附件存储不可用' + (state.fileStoreError ? '：' + state.fileStoreError : '') + '，附件将只保留元数据';
      return;
    }
    FileStore.usage().then(info => {
      let text = '附件存储：' + info.count + ' 份 · 合计 ' + fmtSize(info.bytes);
      if (info.quota) text += ' · 浏览器配额 ' + fmtSize(info.quota);
      node.textContent = text;
    }).catch(() => {
      node.textContent = '附件存储：统计失败';
    });
  }

  function loadSamples() {
    if (state.items.length && !window.confirm('载入示例会追加 ' + sampleItems().length + ' 条记录，继续吗？')) return;
    const merged = state.items.concat(sampleItems());
    const result = saveItems(merged);
    if (!result.ok) return;
    renderAll();
    closeArchive();
    toast('已载入 8 条示例记录');
  }

  function clearAll() {
    if (!state.items.length) { toast('档案柜已经是空的'); return; }
    if (!window.confirm('将清空全部 ' + state.items.length + ' 条记录，且不可撤销。确定继续吗？')) return;
    const previous = state.items.slice();
    const result = saveItems([]);
    if (!result.ok) return;
    const removedIds = previous.flatMap(it => (it.files || []).map(f => f.id));
    if (fileStoreAvailable() && removedIds.length) {
      FileStore.removeMany(removedIds).catch(err => console.warn('[荣誉资料库] 清理附件失败:', err));
    }
    renderAll();
    closeArchive();
    toast('已清空全部记录');
  }

  /* ============ 15. 启动 ============ */
  function stampToday() {
    const d = new Date();
    const p = n => String(n).padStart(2, '0');
    const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    el.todayStamp.textContent = d.getFullYear() + '.' + p(d.getMonth() + 1) + '.' + p(d.getDate()) +
      ' ' + days[d.getDay()];
  }

  function init() {
    stampToday();
    populateCategorySelect();
    bind();

    // 探测附件存储可用性（IndexedDB）
    if (FileStore) {
      FileStore.open().then(() => {
        state.fileStoreOK = true;
        state.fileStoreError = '';
      }).catch(err => {
        state.fileStoreOK = false;
        state.fileStoreError = err.message || 'IndexedDB 不可用';
        console.warn('[荣誉资料库] 附件存储不可用:', err);
      });
    } else {
      state.fileStoreOK = false;
      state.fileStoreError = 'file-store.js 未加载';
    }

    // 载入数据：无存储时铺一层示例数据（首次体验有真实内容）
    const stored = loadItems();
    if (stored === null) {
      const samples = sampleItems();
      const result = saveItems(samples);
      if (!result.ok) state.items = state.committedItems.slice();
    } else {
      state.items = stored;
      state.committedItems = stored.slice();
    }

    el.cardsHost.setAttribute('data-view', state.view);
    renderAll();
    const verificationSource = state.items;
    const verificationRaw = state.snapshotRaw;
    state.lastVerification = verifyAttachments(verificationSource).then(verified => {
      if (state.items === verificationSource && state.snapshotRaw === verificationRaw && !state.editingId && !state.submitting) {
        state.items = verified;
        state.committedItems = verified.slice();
        renderAll();
      }
      return { ok: true };
    }).catch(err => {
      console.warn('[荣誉资料库] 原件核验暂时失败，保留原记录：', err);
      toast('原文件核验暂时失败，当前档案已保留；请稍后刷新重试');
      return { ok: false, reason: err.message };
    });

    // 首次访问提示（?demo=1 时静默，便于截图与演示）
    const quiet = /[?&]demo=1/.test(location.search);
    if (quiet) return;
    if (state.rawCorrupt) {
      toast('检测到损坏的本地数据，原始内容已保留；请导入有效备份恢复，不会覆盖为示例');
    } else if (stored === null) {
      toast('已为你预置 8 条示例荣誉，可随时在「档案柜」清空');
    } else if (!state.storageOK) {
      toast('注意：本地存储不可用，数据仅保留在当前页面');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  // 暴露少量调试接口（便于本地验证）
  window.HallOfHonours = {
    get items() { return state.items.slice(); },
    get filters() { return Object.assign({}, state.filters); },
    get fileStoreOK() { return state.fileStoreOK; },
    stats: computeStats,
    filtered: getFiltered,
    add: function (payload) {
      const it = normalizeItem(Object.assign({}, payload, { id: uid(), createdAt: new Date().toISOString() }));
      const result = saveItems([it].concat(state.items));
      if (!result.ok) return null;
      renderAll(); return it;
    },
    /* 测试用：直接写入一个附件 Blob 并登记到指定荣誉 */
    attachBlob: function (honorId, file) {
      if (!fileStoreAvailable()) return Promise.reject(new Error('附件存储不可用'));
      const meta = {
        id: uid(), name: file.name, type: file.type || '', size: file.size || 0,
        kind: kindOf(file.name, file.type), stored: true, addedAt: new Date().toISOString()
      };
      const rec = {
        id: meta.id, honorId: honorId, name: meta.name, type: meta.type,
        size: meta.size, blob: file, addedAt: meta.addedAt
      };
      const idx = state.items.findIndex(x => x.id === honorId);
      if (idx === -1) return Promise.reject(new Error('荣誉不存在'));
      return FileStore.put(rec).then(() => FileStore.has(meta.id)).then(exists => {
        if (!exists) throw new Error('附件未写入');
        const current = state.items.find(it => it.id === honorId);
        if (!current) throw new Error('荣誉已不存在');
        const changed = Object.assign({}, current, { files: current.files.concat(meta) });
        const result = saveItems(state.items.map(it => it.id === honorId ? changed : it));
        if (!result.ok) throw new Error(result.reason);
        renderAll();
        return meta;
      });
    },
    /* 测试用：读取附件 Blob 并返回大小/类型校验信息 */
    readBlob: function (fileId) {
      if (!fileStoreAvailable()) return Promise.reject(new Error('附件存储不可用'));
      return FileStore.get(fileId).then(rec => rec ? {
        id: rec.id, name: rec.name, type: rec.type, size: rec.blob ? rec.blob.size : 0,
        blobType: rec.blob ? rec.blob.type : '', isBlob: rec.blob instanceof Blob
      } : null);
    },
    usage: function () {
      return fileStoreAvailable() ? FileStore.usage() : Promise.resolve({ count: 0, bytes: 0 });
    },
    openAttachment: openAttachment,
    importBackup: function (file) { state.lastImport = importBackupFile(file); return state.lastImport; },
    retryImport: function () {
      if (!state.importFile) return Promise.resolve({ ok: false, reason: '没有可重试的备份' });
      state.lastImport = importBackupFile(state.importFile);
      return state.lastImport;
    },
    get retainedImport() { return !!state.importFile; },
    /* 等待最近一次附件核验（测试使用确定性边界）。 */
    waitForVerification: function () { return state.lastVerification; },
    /* 等待最近一次表单提交（附件写入 + 元数据落库）结束。
       自检与调试用，替代固定 sleep，避免慢环境下误判。 */
    waitForSubmit: function () {
      return state.lastSubmit || Promise.resolve(null);
    },
    /* 当前是否还有未落库的草稿附件 */
    get pendingCount() { return state.pendingBlobs.size; },
    remove: deleteItem,
    reset: function () {
      const result = saveItems(sampleItems());
      if (result.ok) renderAll();
      return result;
    },
    clear: function () {
      const previous = state.items.slice();
      const result = saveItems([]);
      if (!result.ok) return Promise.resolve(result);
      renderAll();
      const ids = previous.flatMap(it => it.files.map(f => f.id));
      return (fileStoreAvailable() && ids.length ? FileStore.removeMany(ids) : Promise.resolve()).then(() => result);
    }
  };
})();
