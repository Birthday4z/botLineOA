'use strict';

(function () {
  const state = {
    activeTab: 'files',
    mode: 'grid',
    offset: 0,
    limit: 36,
    fileOffset: 0,
    fileLimit: 50,
  };

  function initTheme(btnId) {
    const saved = localStorage.getItem('botLineOA_theme');
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    const initial = saved || (prefersDark ? 'dark' : 'light');
    applyTheme(initial, btnId);
    const btn = $(btnId);
    if (btn) {
      btn.addEventListener('click', () => {
        const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        applyTheme(next, btnId);
        localStorage.setItem('botLineOA_theme', next);
      });
    }
  }

  function applyTheme(theme, btnId) {
    if (theme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else document.documentElement.removeAttribute('data-theme');
    const btn = $(btnId);
    if (btn) btn.textContent = theme === 'dark' ? '☀️' : '🌙';
  }

  function $(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function showToast(message, kind = 'info') {
    const el = $('toast');
    el.textContent = message;
    el.className = `toast ${kind}`;
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let idx = 0;
    let val = n;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return `${val.toFixed(val >= 10 || idx === 0 ? 0 : 1)} ${units[idx]}`;
  }

  function formatDateTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '-';
    return d.toLocaleString('th-TH', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function formatRelative(iso) {
    if (!iso) return 'ยังไม่มี';
    const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (diffSec < 60) return `${Math.max(0, diffSec)} วินาทีที่แล้ว`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} นาทีที่แล้ว`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} ชั่วโมงที่แล้ว`;
    return `${Math.floor(diffSec / 86400)} วันที่แล้ว`;
  }

  function groupDisplay(groupName, groupId) {
    if (groupName) return groupName;
    if (!groupId) return 'ไม่ทราบกลุ่ม';
    return `กลุ่ม ••••${groupId.slice(-6)}`;
  }

  function getFileExt(name) {
    const s = String(name || '');
    const dot = s.lastIndexOf('.');
    if (dot <= 0 || dot === s.length - 1) return 'FILE';
    return s.slice(dot + 1).toLowerCase().slice(0, 6);
  }

  function fileExtBadgeHtml(name) {
    const ext = getFileExt(name);
    const cls = `file-ext-badge file-ext-${ext.replace(/[^a-z0-9]/g, '')}`;
    return `<span class="${cls}">${escapeHtml(ext.toUpperCase())}</span>`;
  }

  function photoStatusBadge(status, fileExists) {
    if (status === 'saved') {
      if (!fileExists) return '<span class="badge badge-warn">ไม่พบไฟล์บนเครื่อง</span>';
      return '<span class="badge badge-ok">สำรองสำเร็จ</span>';
    }
    if (status === 'failed') return '<span class="badge badge-err">ไม่สำเร็จ</span>';
    if (status === 'ignored') return '<span class="badge badge-muted">ถูกข้าม</span>';
    return `<span class="badge badge-muted">${escapeHtml(status)}</span>`;
  }

  function driveFileStatusBadge(status) {
    if (status === 'saved') return '<span class="badge badge-ok">สำรองขึ้น Drive แล้ว</span>';
    if (status === 'failed') return '<span class="badge badge-err">ไม่สำเร็จ</span>';
    if (status === 'ignored') return '<span class="badge badge-muted">ถูกข้าม</span>';
    return `<span class="badge badge-muted">${escapeHtml(status)}</span>`;
  }

  async function apiGet(url) {
    const res = await fetch(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function showDisabled() {
    $('gallery-app').classList.add('hidden');
    $('disabled-view').classList.remove('hidden');
  }

  function switchTab(tab) {
    state.activeTab = tab;
    for (const btn of document.querySelectorAll('[data-pub-tab]')) {
      btn.classList.toggle('active', btn.dataset.pubTab === tab);
    }
    $('pub-tab-files').classList.toggle('hidden', tab !== 'files');
    $('pub-tab-photos').classList.toggle('hidden', tab !== 'photos');
    if (tab === 'files') loadDriveFiles(false).catch(handleErr);
    else loadPhotosTab().catch(handleErr);
  }

  function handleErr(err) {
    if (err && err.status === 403) showDisabled();
    else showToast(`โหลดข้อมูลไม่สำเร็จ: ${err.message}`, 'err');
  }

  // ---------- Tab 1: Files (Google Drive) ----------
  async function loadDriveFiles(forceRefresh = false) {
    const loadingTbody = $('pf-tbody');
    if (loadingTbody && !loadingTbody.children.length) {
      loadingTbody.innerHTML = '<tr><td colspan="8" class="empty-state"><div class="spinner"></div>กำลังโหลดข้อมูลจาก Google Drive...</td></tr>';
    }
    const params = new URLSearchParams();
    params.set('limit', String(state.fileLimit));
    params.set('offset', String(state.fileOffset));
    if (forceRefresh) params.set('refresh', '1');
    if ($('pf-q').value.trim()) params.set('q', $('pf-q').value.trim());
    if ($('pf-sender').value.trim()) params.set('sender', $('pf-sender').value.trim());
    if ($('pf-group').value) params.set('groupId', $('pf-group').value);
    if ($('pf-ext').value) params.set('ext', $('pf-ext').value);
    if ($('pf-status').value) params.set('status', $('pf-status').value);
    if ($('pf-from').value) params.set('dateFrom', $('pf-from').value);
    if ($('pf-to').value) params.set('dateTo', $('pf-to').value);

    const data = await apiGet(`/api/public/drive-files?${params.toString()}`);

    const banner = $('pf-banner');
    if (!data.driveConfigured) {
      banner.textContent = 'ผู้ดูแลระบบยังไม่ได้เชื่อมต่อ Google Drive — เมื่อเชื่อมต่อแล้วไฟล์จากกลุ่มแชท LINE จะแสดงที่นี่โดยอัตโนมัติ';
      banner.classList.remove('hidden');
    } else if (data.driveError) {
      banner.textContent = `ดึงรายการจาก Google Drive ไม่สำเร็จ: ${data.driveError}`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }

    $('pf-total-saved').textContent = data.summary.totalSaved.toLocaleString('th-TH');
    $('pf-today-saved').textContent = `อัปโหลดวันนี้ ${data.summary.todaySaved.toLocaleString('th-TH')} ไฟล์`;
    $('pf-total-failed').textContent = data.summary.totalFailed.toLocaleString('th-TH');
    $('pf-total-ignored').textContent = `ถูกข้าม ${data.summary.totalIgnored.toLocaleString('th-TH')} รายการ`;
    $('pf-last-file').textContent = formatRelative(data.summary.lastFileAt);
    $('pf-last-file-time').textContent = formatDateTime(data.summary.lastFileAt);

    // Populate group dropdown & sender autocomplete
    const gSel = $('pf-group');
    const prevG = gSel.value;
    const gOpts = ['<option value="">ทุกกลุ่มแชท</option>'];
    for (const g of data.groups || []) {
      gOpts.push(`<option value="${escapeHtml(g.groupId)}">${escapeHtml(groupDisplay(g.groupName, g.groupId))}</option>`);
    }
    gSel.innerHTML = gOpts.join('');
    gSel.value = prevG;

    const dl = $('pf-sender-list');
    dl.innerHTML = (data.senders || [])
      .map((s) => `<option value="${escapeHtml(s)}"></option>`)
      .join('');

    const start = data.total === 0 ? 0 : data.offset + 1;
    const end = Math.min(data.offset + data.items.length, data.total);
    $('pf-summary').textContent = `แสดง ${start}-${end} จาก ${data.total} รายการ`;
    $('pf-prev').disabled = data.offset <= 0;
    $('pf-next').disabled = data.offset + data.items.length >= data.total;

    const tbody = $('pf-tbody');
    tbody.innerHTML = '';
    if (!data.items || data.items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-state">ไม่พบไฟล์ตามเงื่อนไขที่ค้นหา</td></tr>';
      return;
    }

    for (const item of data.items) {
      const displayName = item.storedFileName || item.originalFileName || '-';
      const renamedHtml = item.isRenamed
        ? `<div class="file-renamed-hint">เปลี่ยนชื่อกันซ้ำ (ชื่อเดิม: ${escapeHtml(item.originalFileName)})</div>`
        : '';

      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${fileExtBadgeHtml(displayName)}</td>
        <td>
          <div class="file-name-cell">
            <span class="file-name-main">${escapeHtml(displayName)}</span>
            ${renamedHtml}
          </div>
        </td>
        <td>${escapeHtml(item.senderName || '-')}</td>
        <td>${escapeHtml(groupDisplay(item.groupName, item.groupId))}</td>
        <td>${escapeHtml(formatDateTime(item.timestamp))}</td>
        <td>${item.bytes ? escapeHtml(formatBytes(item.bytes)) : '-'}</td>
        <td>${driveFileStatusBadge(item.status)}</td>
        <td class="actions-cell"></td>
      `;

      const cell = tr.querySelector('.actions-cell');
      const wrap = document.createElement('div');
      wrap.className = 'row-actions';
      if (item.status === 'saved' && item.driveFileId) {
        const dlBtn = document.createElement('a');
        dlBtn.className = 'btn btn-sm btn-primary';
        dlBtn.href = `/api/public/drive-files/${encodeURIComponent(item.driveFileId)}/download`;
        dlBtn.textContent = 'ดาวน์โหลด';
        wrap.appendChild(dlBtn);
      }
      const infoBtn = document.createElement('button');
      infoBtn.type = 'button';
      infoBtn.className = 'btn btn-sm btn-secondary';
      infoBtn.textContent = 'รายละเอียด';
      infoBtn.addEventListener('click', () => openFileModal(item));
      wrap.appendChild(infoBtn);
      cell.appendChild(wrap);
      tbody.appendChild(tr);
    }
  }

  function openFileModal(item) {
    const displayName = item.storedFileName || item.originalFileName || item.messageId;
    $('pub-modal-title').textContent = displayName;
    $('pub-modal-preview').innerHTML = '';

    $('pub-modal-meta').innerHTML = `
      <dt>สถานะการสำรอง</dt><dd>${driveFileStatusBadge(item.status)}</dd>
      <dt>ชื่อไฟล์บน Drive</dt><dd>${escapeHtml(item.storedFileName || '-')}</dd>
      <dt>ชื่อไฟล์ต้นฉบับ (LINE)</dt><dd>${escapeHtml(item.originalFileName || '-')}${item.isRenamed ? ' <span class="badge badge-warn">เปลี่ยนชื่อกันซ้ำ</span>' : ''}</dd>
      <dt>ชื่อคนส่ง</dt><dd>${escapeHtml(item.senderName || '-')}</dd>
      <dt>กลุ่มแชท</dt><dd>${escapeHtml(groupDisplay(item.groupName, item.groupId))}</dd>
      <dt>เวลาที่ส่ง</dt><dd>${escapeHtml(formatDateTime(item.timestamp))}</dd>
      <dt>ขนาดไฟล์</dt><dd>${item.bytes ? escapeHtml(formatBytes(item.bytes)) : '-'}</dd>
      <dt>ประเภทไฟล์</dt><dd>${escapeHtml(item.mimeType || '-')}</dd>
    `;

    const actions = $('pub-modal-actions');
    actions.innerHTML = '';
    if (item.status === 'saved' && item.driveFileId) {
      const dl = document.createElement('a');
      dl.href = `/api/public/drive-files/${encodeURIComponent(item.driveFileId)}/download`;
      dl.className = 'btn btn-primary btn-sm';
      dl.textContent = 'ดาวน์โหลดไฟล์';
      actions.appendChild(dl);
    }
    $('pub-modal').classList.remove('hidden');
  }

  // ---------- Tab 2: Photos ----------
  function updateModeButtons() {
    const isGrid = state.mode === 'grid';
    $('pub-grid').classList.toggle('hidden', !isGrid);
    $('pub-table-wrap').classList.toggle('hidden', isGrid);
    $('pub-mode-grid').className = `btn btn-sm ${isGrid ? 'btn-primary' : 'btn-secondary'}`;
    $('pub-mode-table').className = `btn btn-sm ${!isGrid ? 'btn-primary' : 'btn-secondary'}`;
  }

  function openPhotoModal(item) {
    $('pub-modal-title').textContent = item.fileName || item.messageId;
    const preview = $('pub-modal-preview');
    preview.innerHTML = '';

    const mediaUrl = `/api/public/media/${encodeURIComponent(item.messageId)}`;
    if (item.status === 'saved' && item.fileExists) {
      if (item.type === 'video') {
        const video = document.createElement('video');
        video.src = mediaUrl;
        video.controls = true;
        preview.appendChild(video);
      } else {
        const img = document.createElement('img');
        img.src = mediaUrl;
        img.alt = item.fileName || item.messageId;
        preview.appendChild(img);
      }
    }

    $('pub-modal-meta').innerHTML = `
      <dt>สถานะการสำรอง</dt><dd>${photoStatusBadge(item.status, item.fileExists)}</dd>
      <dt>กลุ่มแชท</dt><dd>${escapeHtml(groupDisplay(item.groupName, item.groupId))}</dd>
      <dt>ผู้ส่ง</dt><dd>${escapeHtml(item.senderName || '-')}</dd>
      <dt>เวลาที่ส่ง</dt><dd>${escapeHtml(formatDateTime(item.timestamp))}</dd>
      <dt>ชื่อไฟล์</dt><dd><code>${escapeHtml(item.fileName || '-')}</code></dd>
      <dt>ขนาดไฟล์</dt><dd>${item.bytes ? escapeHtml(formatBytes(item.bytes)) : '-'}</dd>
    `;

    const actions = $('pub-modal-actions');
    actions.innerHTML = '';
    if (item.status === 'saved' && item.fileExists) {
      const dl = document.createElement('a');
      dl.href = mediaUrl;
      dl.download = item.fileName || `${item.messageId}.jpg`;
      dl.className = 'btn btn-secondary btn-sm';
      dl.textContent = 'ดาวน์โหลดไฟล์';
      actions.appendChild(dl);
    }

    $('pub-modal').classList.remove('hidden');
  }

  function closeModal() {
    $('pub-modal').classList.add('hidden');
  }

  function renderGrid(items) {
    const grid = $('pub-grid');
    if (!items || items.length === 0) {
      grid.innerHTML = '<div class="empty-state">ยังไม่มีรายการรูปภาพตามเงื่อนไขที่ค้นหา</div>';
      return;
    }

    grid.innerHTML = '';
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'photo-card';
      card.addEventListener('click', () => openPhotoModal(item));

      if (item.status === 'saved' && item.fileExists && item.type === 'image') {
        const img = document.createElement('img');
        img.className = 'photo-thumb';
        img.loading = 'lazy';
        img.src = `/api/public/media/${encodeURIComponent(item.messageId)}`;
        img.alt = item.fileName || item.messageId;
        card.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'photo-placeholder';
        if (item.type === 'video' && item.status === 'saved') ph.textContent = 'วิดีโอ (กดเพื่อดู)';
        else if (item.status === 'failed') ph.textContent = 'สำรองไม่สำเร็จ';
        else if (item.status === 'ignored') ph.textContent = 'ถูกข้าม';
        else ph.textContent = 'ไม่พบไฟล์บนเครื่อง';
        card.appendChild(ph);
      }

      const info = document.createElement('div');
      info.className = 'photo-info';
      const title = document.createElement('div');
      title.className = 'photo-title';
      title.textContent = groupDisplay(item.groupName, item.groupId);

      const row = document.createElement('div');
      row.className = 'photo-row';
      row.innerHTML = photoStatusBadge(item.status, item.fileExists);
      const sz = document.createElement('span');
      sz.className = 'muted';
      sz.textContent = item.bytes ? formatBytes(item.bytes) : '';
      row.appendChild(sz);

      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.style.fontSize = '0.78rem';
      meta.textContent = `${item.senderName ? `${item.senderName} • ` : ''}${formatRelative(item.timestamp)}`;

      info.appendChild(title);
      info.appendChild(row);
      info.appendChild(meta);
      card.appendChild(info);
      grid.appendChild(card);
    }
  }

  function renderTable(items) {
    const tbody = $('pub-tbody');
    tbody.innerHTML = '';
    if (!items || items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-state">ไม่พบข้อมูล</td></tr>';
      return;
    }

    for (const item of items) {
      const tr = document.createElement('tr');
      const mediaUrl = `/api/public/media/${encodeURIComponent(item.messageId)}`;
      const thumbHtml =
        item.status === 'saved' && item.fileExists && item.type === 'image'
          ? `<img class="table-thumb" loading="lazy" src="${escapeHtml(mediaUrl)}" alt="" />`
          : '<span class="muted">-</span>';

      tr.innerHTML = `
        <td>${thumbHtml}</td>
        <td>${escapeHtml(formatDateTime(item.timestamp))}</td>
        <td>${escapeHtml(groupDisplay(item.groupName, item.groupId))}</td>
        <td>${escapeHtml(item.senderName || '-')}</td>
        <td><code>${escapeHtml(item.fileName || '-')}</code></td>
        <td>${item.bytes ? escapeHtml(formatBytes(item.bytes)) : '-'}</td>
        <td>${photoStatusBadge(item.status, item.fileExists)}</td>
        <td class="actions-cell"></td>
      `;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm btn-secondary';
      btn.textContent = 'ดู';
      btn.addEventListener('click', () => openPhotoModal(item));
      tr.querySelector('.actions-cell').appendChild(btn);
      tbody.appendChild(tr);
    }
  }

  async function loadPhotoOverview() {
    const data = await apiGet('/api/public/overview');
    $('pub-bot-name').textContent = `${data.botName} • โหมดดูอย่างเดียว (Read-only)`;
    $('pub-today').textContent = data.counts.todaySaved.toLocaleString('th-TH');
    $('pub-total').textContent = `ทั้งหมด ${data.counts.totalSaved.toLocaleString('th-TH')} รูป`;
    $('pub-failed').textContent = data.counts.totalFailed.toLocaleString('th-TH');
    $('pub-ignored').textContent = `ถูกข้าม ${data.counts.totalIgnored.toLocaleString('th-TH')} รายการ`;
    $('pub-last-image').textContent = formatRelative(data.lastImageEventAt);
    $('pub-last-image-time').textContent = formatDateTime(data.lastImageEventAt);

    const select = $('pub-filter-group');
    const prevVal = select.value;
    const opts = ['<option value="">ทุกกลุ่มแชท</option>'];
    for (const g of data.groups || []) {
      opts.push(
        `<option value="${escapeHtml(g.groupId)}">${escapeHtml(groupDisplay(g.groupName, g.groupId))}</option>`
      );
    }
    select.innerHTML = opts.join('');
    select.value = prevVal;
  }

  async function loadPhotoHistory() {
    const params = new URLSearchParams();
    params.set('limit', String(state.limit));
    params.set('offset', String(state.offset));
    if ($('pub-filter-group').value) params.set('groupId', $('pub-filter-group').value);
    if ($('pub-filter-status').value) params.set('status', $('pub-filter-status').value);
    if ($('pub-filter-from').value) params.set('dateFrom', $('pub-filter-from').value);
    if ($('pub-filter-to').value) params.set('dateTo', $('pub-filter-to').value);
    if ($('pub-filter-q').value.trim()) params.set('q', $('pub-filter-q').value.trim());

    const data = await apiGet(`/api/public/history?${params.toString()}`);
    const start = data.total === 0 ? 0 : data.offset + 1;
    const end = Math.min(data.offset + data.items.length, data.total);
    $('pub-summary').textContent = `แสดง ${start}-${end} จาก ${data.total} รายการ`;
    $('pub-prev').disabled = data.offset <= 0;
    $('pub-next').disabled = data.offset + data.items.length >= data.total;

    renderGrid(data.items);
    renderTable(data.items);
    updateModeButtons();
  }

  async function loadPhotosTab() {
    await Promise.all([loadPhotoOverview(), loadPhotoHistory()]);
  }

  function bindEvents() {
    for (const btn of document.querySelectorAll('[data-pub-tab]')) {
      btn.addEventListener('click', () => switchTab(btn.dataset.pubTab));
    }

    $('pub-refresh-btn').addEventListener('click', () => {
      if (state.activeTab === 'files') loadDriveFiles(true).catch(handleErr);
      else loadPhotosTab().catch(handleErr);
    });

    // Files tab events
    $('pf-refresh-drive').addEventListener('click', () => {
      loadDriveFiles(true)
        .then(() => showToast('รีเฟรชข้อมูลจาก Google Drive แล้ว', 'ok'))
        .catch(handleErr);
    });
    $('pf-apply').addEventListener('click', () => {
      state.fileOffset = 0;
      loadDriveFiles(false).catch(handleErr);
    });
    $('pf-q').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.fileOffset = 0;
        loadDriveFiles(false).catch(handleErr);
      }
    });
    $('pf-sender').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.fileOffset = 0;
        loadDriveFiles(false).catch(handleErr);
      }
    });
    $('pf-reset').addEventListener('click', () => {
      $('pf-q').value = '';
      $('pf-sender').value = '';
      $('pf-group').value = '';
      $('pf-ext').value = '';
      $('pf-status').value = '';
      $('pf-from').value = '';
      $('pf-to').value = '';
      state.fileOffset = 0;
      loadDriveFiles(false).catch(handleErr);
    });
    $('pf-prev').addEventListener('click', () => {
      state.fileOffset = Math.max(0, state.fileOffset - state.fileLimit);
      loadDriveFiles(false).catch(handleErr);
    });
    $('pf-next').addEventListener('click', () => {
      state.fileOffset += state.fileLimit;
      loadDriveFiles(false).catch(handleErr);
    });

    // Photos tab events
    $('pub-mode-grid').addEventListener('click', () => {
      state.mode = 'grid';
      updateModeButtons();
    });
    $('pub-mode-table').addEventListener('click', () => {
      state.mode = 'table';
      updateModeButtons();
    });
    $('pub-filter-apply').addEventListener('click', () => {
      state.offset = 0;
      loadPhotoHistory().catch(handleErr);
    });
    $('pub-filter-q').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        state.offset = 0;
        loadPhotoHistory().catch(handleErr);
      }
    });
    $('pub-filter-reset').addEventListener('click', () => {
      $('pub-filter-group').value = '';
      $('pub-filter-status').value = '';
      $('pub-filter-from').value = '';
      $('pub-filter-to').value = '';
      $('pub-filter-q').value = '';
      state.offset = 0;
      loadPhotoHistory().catch(handleErr);
    });
    $('pub-prev').addEventListener('click', () => {
      state.offset = Math.max(0, state.offset - state.limit);
      loadPhotoHistory().catch(handleErr);
    });
    $('pub-next').addEventListener('click', () => {
      state.offset += state.limit;
      loadPhotoHistory().catch(handleErr);
    });

    // Modal
    $('pub-modal-close').addEventListener('click', closeModal);
    $('pub-modal-backdrop').addEventListener('click', closeModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
    });
  }

  initTheme('pub-theme-toggle');
  bindEvents();
  // Load bot name quietly and default to Files (Google Drive) tab
  loadPhotoOverview().catch(() => {});
  switchTab('files');
})();
