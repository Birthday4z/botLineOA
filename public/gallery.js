'use strict';

(function () {
  const state = {
    mode: 'grid',
    offset: 0,
    limit: 36,
    total: 0,
  };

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

  function statusBadgeHtml(status, fileExists) {
    if (status === 'saved') {
      if (!fileExists) return '<span class="badge badge-warn">ไม่พบไฟล์บนเครื่อง</span>';
      return '<span class="badge badge-ok">สำรองสำเร็จ</span>';
    }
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

  function updateModeButtons() {
    const isGrid = state.mode === 'grid';
    $('pub-grid').classList.toggle('hidden', !isGrid);
    $('pub-table-wrap').classList.toggle('hidden', isGrid);
    $('pub-mode-grid').className = `btn btn-sm ${isGrid ? 'btn-primary' : 'btn-secondary'}`;
    $('pub-mode-table').className = `btn btn-sm ${!isGrid ? 'btn-primary' : 'btn-secondary'}`;
  }

  function openModal(item) {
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
      <dt>สถานะการสำรอง</dt><dd>${statusBadgeHtml(item.status, item.fileExists)}</dd>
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
      card.addEventListener('click', () => openModal(item));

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
        if (item.type === 'video' && item.status === 'saved') {
          ph.textContent = 'วิดีโอ (กดเพื่อดู)';
        } else if (item.status === 'failed') {
          ph.textContent = 'สำรองไม่สำเร็จ';
        } else if (item.status === 'ignored') {
          ph.textContent = 'ถูกข้าม';
        } else {
          ph.textContent = 'ไม่พบไฟล์บนเครื่อง';
        }
        card.appendChild(ph);
      }

      const info = document.createElement('div');
      info.className = 'photo-info';

      const title = document.createElement('div');
      title.className = 'photo-title';
      title.textContent = groupDisplay(item.groupName, item.groupId);

      const row = document.createElement('div');
      row.className = 'photo-row';
      row.innerHTML = statusBadgeHtml(item.status, item.fileExists);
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
        <td>${statusBadgeHtml(item.status, item.fileExists)}</td>
        <td class="actions-cell"></td>
      `;

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm btn-secondary';
      btn.textContent = 'ดู';
      btn.addEventListener('click', () => openModal(item));
      tr.querySelector('.actions-cell').appendChild(btn);
      tbody.appendChild(tr);
    }
  }

  function showDisabled() {
    $('gallery-app').classList.add('hidden');
    $('disabled-view').classList.remove('hidden');
  }

  async function loadOverview() {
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

  async function loadHistory() {
    const params = new URLSearchParams();
    params.set('limit', String(state.limit));
    params.set('offset', String(state.offset));
    if ($('pub-filter-group').value) params.set('groupId', $('pub-filter-group').value);
    if ($('pub-filter-status').value) params.set('status', $('pub-filter-status').value);
    if ($('pub-filter-from').value) params.set('dateFrom', $('pub-filter-from').value);
    if ($('pub-filter-to').value) params.set('dateTo', $('pub-filter-to').value);
    if ($('pub-filter-q').value.trim()) params.set('q', $('pub-filter-q').value.trim());

    const data = await apiGet(`/api/public/history?${params.toString()}`);
    state.total = data.total;
    const start = data.total === 0 ? 0 : data.offset + 1;
    const end = Math.min(data.offset + data.items.length, data.total);
    $('pub-summary').textContent = `แสดง ${start}-${end} จาก ${data.total} รายการ`;
    $('pub-prev').disabled = data.offset <= 0;
    $('pub-next').disabled = data.offset + data.items.length >= data.total;

    renderGrid(data.items);
    renderTable(data.items);
    updateModeButtons();
  }

  async function refreshAll() {
    try {
      await Promise.all([loadOverview(), loadHistory()]);
    } catch (err) {
      if (err.status === 403) showDisabled();
      else showToast(`โหลดข้อมูลไม่สำเร็จ: ${err.message}`, 'err');
    }
  }

  function bindEvents() {
    $('pub-refresh-btn').addEventListener('click', refreshAll);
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
      loadHistory().catch((err) => showToast(err.message, 'err'));
    });
    $('pub-filter-reset').addEventListener('click', () => {
      $('pub-filter-group').value = '';
      $('pub-filter-status').value = '';
      $('pub-filter-from').value = '';
      $('pub-filter-to').value = '';
      $('pub-filter-q').value = '';
      state.offset = 0;
      loadHistory().catch((err) => showToast(err.message, 'err'));
    });
    $('pub-prev').addEventListener('click', () => {
      state.offset = Math.max(0, state.offset - state.limit);
      loadHistory().catch((err) => showToast(err.message, 'err'));
    });
    $('pub-next').addEventListener('click', () => {
      state.offset += state.limit;
      loadHistory().catch((err) => showToast(err.message, 'err'));
    });
    $('pub-modal-close').addEventListener('click', closeModal);
    $('pub-modal-backdrop').addEventListener('click', closeModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeModal();
    });
  }

  bindEvents();
  refreshAll();
})();
