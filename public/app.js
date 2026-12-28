'use strict';

(function () {
  const state = {
    currentTab: 'overview',
    historyMode: 'grid',
    historyOffset: 0,
    historyLimit: 36,
    historyTotal: 0,
    groups: [],
    setupBotInfo: null,
    logsTimer: null,
    webhookPort: 3000,
  };

  function $(id) {
    return document.getElementById(id);
  }

  function showToast(message, kind = 'info') {
    const el = $('toast');
    el.textContent = message;
    el.className = `toast ${kind}`;
    clearTimeout(el._timer);
    el._timer = setTimeout(() => el.classList.add('hidden'), 3200);
  }

  function escapeHtml(value) {
    return String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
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

  function formatUptime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `ทำงานมา ${d} วัน ${h} ชม.`;
    if (h > 0) return `ทำงานมา ${h} ชม. ${m} นาที`;
    return `ทำงานมา ${m} นาที`;
  }

  function statusBadgeHtml(status, fileExists) {
    if (status === 'saved') {
      if (fileExists === false) {
        return '<span class="badge badge-warn">ไฟล์หาย</span>';
      }
      return '<span class="badge badge-ok">บันทึกแล้ว</span>';
    }
    if (status === 'failed') return '<span class="badge badge-err">ไม่สำเร็จ</span>';
    if (status === 'ignored') return '<span class="badge badge-muted">ข้าม</span>';
    return `<span class="badge badge-muted">${escapeHtml(status)}</span>`;
  }

  async function api(url, options = {}) {
    const init = {
      method: options.method || 'GET',
      headers: { ...(options.headers || {}) },
    };
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    const res = await fetch(url, init);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function showView(viewId) {
    for (const id of ['view-loading', 'view-setup', 'view-login', 'view-app']) {
      $(id).classList.toggle('hidden', id !== viewId);
    }
  }

  function switchTab(tabName) {
    state.currentTab = tabName;
    for (const btn of document.querySelectorAll('.nav-tab')) {
      btn.classList.toggle('active', btn.dataset.tab === tabName);
    }
    for (const panel of document.querySelectorAll('.tab-panel')) {
      panel.classList.toggle('hidden', panel.id !== `tab-${tabName}`);
    }
    if (tabName === 'overview') loadOverview();
    if (tabName === 'history') loadHistory();
    if (tabName === 'groups') loadGroups();
    if (tabName === 'settings') loadSettings();
    if (tabName === 'logs') loadLogs();
  }

  // ---------- Overview ----------
  async function loadOverview() {
    try {
      const data = await api('/api/overview');
      state.webhookPort = data.webhookPort || 3000;

      const botLabel = data.botInfo && data.botInfo.displayName
        ? `${data.botInfo.displayName} (${data.isLineConfigured ? 'เชื่อมต่อแล้ว' : 'ยังไม่ครบ'})`
        : data.isLineConfigured
          ? 'ตั้งค่า LINE แล้ว'
          : 'รอตั้งค่า LINE';
      $('topbar-subtitle').textContent = botLabel;

      $('stat-bot-status').textContent = data.isLineConfigured ? 'ออนไลน์' : 'รอตั้งค่า';
      $('stat-uptime').textContent = formatUptime(data.uptimeSeconds);
      $('stat-today').textContent = data.counts.todaySaved.toLocaleString('th-TH');
      $('stat-total').textContent = `ทั้งหมด ${data.counts.totalSaved.toLocaleString('th-TH')} รูป`;
      $('stat-failed').textContent = data.counts.totalFailed.toLocaleString('th-TH');
      $('stat-dup').textContent = `ข้ามไฟล์ซ้ำ ${data.counts.duplicateSkipped.toLocaleString('th-TH')}`;
      $('stat-last-webhook').textContent = formatRelative(data.webhook.lastWebhookAt);
      $('stat-last-image').textContent = `รูปภาพล่าสุด: ${formatRelative(data.webhook.lastImageEventAt)}`;

      if (data.disk) {
        $('stat-disk-free').textContent = formatBytes(data.disk.freeBytes);
        $('stat-disk-meta').textContent = `ใช้ไป ${data.disk.usedPercent}% จาก ${formatBytes(data.disk.totalBytes)}`;
      } else {
        $('stat-disk-free').textContent = '-';
        $('stat-disk-meta').textContent = data.saveDir;
      }

      $('stat-groups').textContent = data.groupCount.toLocaleString('th-TH');
      $('stat-queue').textContent = `คิวค้าง ${data.webhook.queuePending} / กำลังโหลด ${data.webhook.activeDownloads}`;

      const alertEl = $('overview-alert');
      if (!data.isLineConfigured) {
        alertEl.textContent = 'ยังไม่ได้ตั้งค่า LINE Channel Secret หรือ Access Token — กรุณาไปที่แท็บ "ตั้งค่า" เพื่อกรอกและทดสอบการเชื่อมต่อ';
        alertEl.classList.remove('hidden');
      } else if (data.counts.totalFailed > 0) {
        alertEl.textContent = `มีรูปที่ดาวน์โหลดไม่สำเร็จค้างอยู่ ${data.counts.totalFailed} รายการ — กดปุ่ม "ดึงรูปที่พลาดซ้ำ" เพื่อลองโหลดใหม่อีกครั้ง`;
        alertEl.classList.remove('hidden');
      } else {
        alertEl.classList.add('hidden');
      }

      const recent = await api('/api/history?limit=8&offset=0');
      renderGallery($('recent-gallery'), recent.items);
    } catch (err) {
      if (err.status === 401) showView('view-login');
      else showToast(`โหลดภาพรวมไม่สำเร็จ: ${err.message}`, 'err');
    }
  }

  function renderCheckReport(report) {
    const panel = $('check-report-panel');
    const badge = $('check-report-badge');
    const body = $('check-report-body');
    panel.classList.remove('hidden');

    badge.textContent = report.ok ? 'ปกติทั้งหมด' : `พบ ${report.warnings.length} ข้อควรตรวจ`;
    badge.className = `badge ${report.ok ? 'badge-ok' : 'badge-warn'}`;

    const rows = [];
    rows.push(
      `<div><strong>ตรวจเมื่อ:</strong> ${escapeHtml(formatDateTime(report.checkedAt))}</div>`
    );
    rows.push(
      `<div><strong>LINE API:</strong> ${
        report.lineApi.ok
          ? `<span class="badge badge-ok">เชื่อมต่อได้</span> ${escapeHtml(report.lineApi.botInfo?.displayName || '')} ${escapeHtml(report.lineApi.botInfo?.basicId || '')}`
          : `<span class="badge badge-err">เชื่อมต่อไม่ได้</span> ${escapeHtml(report.lineApi.error)}`
      }</div>`
    );
    rows.push(
      `<div><strong>โฟลเดอร์ปลายทาง:</strong> <code>${escapeHtml(report.storage.saveDir)}</code> (${
        report.storage.writable ? 'เขียนได้ปกติ' : 'เขียนไม่ได้'
      })</div>`
    );
    rows.push(
      `<div><strong>ความสมบูรณ์ไฟล์:</strong> บันทึกแล้ว ${report.integrity.totalSavedEntries} ไฟล์ (${formatBytes(
        report.integrity.totalBytes
      )}), ไฟล์หาย ${report.integrity.missingFiles}, ขนาด 0 ไบต์ ${report.integrity.emptyFiles}, โหลดพลาดค้าง ${
        report.integrity.failedEntries
      }</div>`
    );
    if (report.warnings.length > 0) {
      rows.push(
        `<div class="banner banner-warn">${report.warnings
          .map((w) => `• ${escapeHtml(w)}`)
          .join('<br>')}</div>`
      );
    }
    body.innerHTML = rows.join('');
  }

  // ---------- History & Gallery ----------
  function populateGroupFilter(groups) {
    const select = $('filter-group');
    const currentVal = select.value;
    const options = ['<option value="">ทุกกลุ่มแชท</option>'];
    for (const g of groups) {
      const label = g.groupName || g.groupId;
      options.push(`<option value="${escapeHtml(g.groupId)}">${escapeHtml(label)}</option>`);
    }
    select.innerHTML = options.join('');
    select.value = currentVal;
  }

  async function loadHistory() {
    try {
      if (state.groups.length === 0) {
        const gRes = await api('/api/groups');
        state.groups = gRes.groups || [];
        populateGroupFilter(state.groups);
      }

      const params = new URLSearchParams();
      params.set('limit', String(state.historyLimit));
      params.set('offset', String(state.historyOffset));
      if ($('filter-group').value) params.set('groupId', $('filter-group').value);
      if ($('filter-status').value) params.set('status', $('filter-status').value);
      if ($('filter-from').value) params.set('dateFrom', $('filter-from').value);
      if ($('filter-to').value) params.set('dateTo', $('filter-to').value);
      if ($('filter-q').value.trim()) params.set('q', $('filter-q').value.trim());

      const data = await api(`/api/history?${params.toString()}`);
      state.historyTotal = data.total;

      const start = data.total === 0 ? 0 : data.offset + 1;
      const end = Math.min(data.offset + data.items.length, data.total);
      $('history-summary').textContent = `แสดง ${start}-${end} จาก ${data.total} รายการ`;
      $('page-prev').disabled = data.offset <= 0;
      $('page-next').disabled = data.offset + data.items.length >= data.total;

      renderGallery($('history-grid'), data.items);
      renderHistoryTable($('history-tbody'), data.items);
      updateHistoryViewMode();
    } catch (err) {
      showToast(`โหลดประวัติไม่สำเร็จ: ${err.message}`, 'err');
    }
  }

  function updateHistoryViewMode() {
    const isGrid = state.historyMode === 'grid';
    $('history-grid').classList.toggle('hidden', !isGrid);
    $('history-table-wrap').classList.toggle('hidden', isGrid);
    $('view-mode-grid').className = `btn btn-sm ${isGrid ? 'btn-primary' : 'btn-secondary'}`;
    $('view-mode-table').className = `btn btn-sm ${!isGrid ? 'btn-primary' : 'btn-secondary'}`;
  }

  function renderGallery(container, items) {
    if (!items || items.length === 0) {
      container.innerHTML = '<div class="empty-state">ยังไม่มีรายการรูปภาพ</div>';
      return;
    }

    container.innerHTML = '';
    for (const item of items) {
      const card = document.createElement('div');
      card.className = 'photo-card';
      card.addEventListener('click', () => openMediaModal(item));

      if (item.status === 'saved' && item.fileExists && item.type === 'image') {
        const img = document.createElement('img');
        img.className = 'photo-thumb';
        img.loading = 'lazy';
        img.src = `/api/media/${encodeURIComponent(item.messageId)}`;
        img.alt = item.fileName || item.messageId;
        card.appendChild(img);
      } else {
        const ph = document.createElement('div');
        ph.className = 'photo-placeholder';
        if (item.type === 'video' && item.status === 'saved') {
          ph.textContent = 'วิดีโอ (กดเพื่อดู)';
        } else if (item.status === 'failed') {
          ph.textContent = 'โหลดไม่สำเร็จ';
        } else if (item.status === 'ignored') {
          ph.textContent = 'ถูกข้าม';
        } else {
          ph.textContent = 'ไม่พบไฟล์บนดิสก์';
        }
        card.appendChild(ph);
      }

      const info = document.createElement('div');
      info.className = 'photo-info';
      const title = document.createElement('div');
      title.className = 'photo-title';
      title.textContent = item.groupName || item.groupId || 'ไม่ทราบกลุ่ม';

      const row1 = document.createElement('div');
      row1.className = 'photo-row';
      row1.innerHTML = statusBadgeHtml(item.status, item.fileExists);
      const sizeSpan = document.createElement('span');
      sizeSpan.className = 'muted';
      sizeSpan.textContent = item.bytes ? formatBytes(item.bytes) : '';
      row1.appendChild(sizeSpan);

      const meta = document.createElement('div');
      meta.className = 'muted';
      meta.style.fontSize = '0.78rem';
      meta.textContent = `${item.senderName ? `${item.senderName} • ` : ''}${formatRelative(item.timestamp)}`;

      info.appendChild(title);
      info.appendChild(row1);
      info.appendChild(meta);
      card.appendChild(info);
      container.appendChild(card);
    }
  }

  function renderHistoryTable(tbody, items) {
    tbody.innerHTML = '';
    if (!items || items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="empty-state">ไม่พบข้อมูล</td></tr>';
      return;
    }

    for (const item of items) {
      const tr = document.createElement('tr');
      const mediaUrl = `/api/media/${encodeURIComponent(item.messageId)}`;
      const thumbHtml =
        item.status === 'saved' && item.fileExists && item.type === 'image'
          ? `<img class="table-thumb" loading="lazy" src="${escapeHtml(mediaUrl)}" alt="" />`
          : '<span class="muted">-</span>';

      tr.innerHTML = `
        <td>${thumbHtml}</td>
        <td>${escapeHtml(formatDateTime(item.timestamp))}</td>
        <td>${escapeHtml(item.groupName || item.groupId || '-')}</td>
        <td>${escapeHtml(item.senderName || item.userId || '-')}</td>
        <td><code>${escapeHtml(item.fileName || item.messageId)}</code></td>
        <td>${item.bytes ? escapeHtml(formatBytes(item.bytes)) : '-'}</td>
        <td>${statusBadgeHtml(item.status, item.fileExists)}</td>
        <td class="actions-cell"></td>
      `;

      const actionsCell = tr.querySelector('.actions-cell');
      const detailBtn = document.createElement('button');
      detailBtn.type = 'button';
      detailBtn.className = 'btn btn-sm btn-secondary';
      detailBtn.textContent = 'ดู';
      detailBtn.addEventListener('click', () => openMediaModal(item));
      actionsCell.appendChild(detailBtn);

      if (item.status === 'failed') {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'btn btn-sm btn-primary';
        retryBtn.style.marginLeft = '4px';
        retryBtn.textContent = 'Retry';
        retryBtn.addEventListener('click', () => retrySingle(item.messageId));
        actionsCell.appendChild(retryBtn);
      }

      tbody.appendChild(tr);
    }
  }

  function openMediaModal(item) {
    $('modal-title').textContent = item.fileName || item.messageId;
    const preview = $('modal-preview');
    preview.innerHTML = '';

    if (item.status === 'saved' && item.fileExists) {
      const url = `/api/media/${encodeURIComponent(item.messageId)}`;
      if (item.type === 'video') {
        const video = document.createElement('video');
        video.src = url;
        video.controls = true;
        preview.appendChild(video);
      } else {
        const img = document.createElement('img');
        img.src = url;
        img.alt = item.fileName || item.messageId;
        preview.appendChild(img);
      }
    }

    const meta = $('modal-meta');
    meta.innerHTML = `
      <dt>สถานะ</dt><dd>${statusBadgeHtml(item.status, item.fileExists)}</dd>
      <dt>กลุ่มแชท</dt><dd>${escapeHtml(item.groupName || '-')} <code>${escapeHtml(item.groupId || '-')}</code></dd>
      <dt>ผู้ส่ง</dt><dd>${escapeHtml(item.senderName || item.userId || '-')}</dd>
      <dt>เวลาที่ส่ง</dt><dd>${escapeHtml(formatDateTime(item.timestamp))}</dd>
      <dt>Message ID</dt><dd><code>${escapeHtml(item.messageId)}</code></dd>
      <dt>ไฟล์ในเครื่อง</dt><dd><code>${escapeHtml(item.relativePath || '-')}</code></dd>
      <dt>ขนาดไฟล์</dt><dd>${item.bytes ? escapeHtml(formatBytes(item.bytes)) : '-'}</dd>
      <dt>จำนวนครั้งที่โหลด</dt><dd>${escapeHtml(item.attempts || 0)}</dd>
      ${item.lastError ? `<dt>ข้อผิดพลาดล่าสุด</dt><dd class="error-text">${escapeHtml(item.lastError)}</dd>` : ''}
    `;

    const actions = $('modal-actions');
    actions.innerHTML = '';
    if (item.status === 'saved' && item.fileExists) {
      const dl = document.createElement('a');
      dl.href = `/api/media/${encodeURIComponent(item.messageId)}`;
      dl.download = item.fileName || `${item.messageId}.jpg`;
      dl.className = 'btn btn-secondary btn-sm';
      dl.textContent = 'ดาวน์โหลดไฟล์';
      actions.appendChild(dl);
    }
    if (item.status === 'failed') {
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-primary btn-sm';
      retryBtn.textContent = 'ลองดึงรูปซ้ำ (Retry)';
      retryBtn.addEventListener('click', async () => {
        await retrySingle(item.messageId);
        closeMediaModal();
      });
      actions.appendChild(retryBtn);
    }

    $('media-modal').classList.remove('hidden');
  }

  function closeMediaModal() {
    $('media-modal').classList.add('hidden');
  }

  async function retrySingle(messageId) {
    try {
      const res = await api('/api/actions/retry', { method: 'POST', body: { messageId } });
      if (res.succeeded > 0) showToast('ดึงรูปซ้ำสำเร็จแล้ว', 'ok');
      else showToast(`ยังดึงไม่สำเร็จ: ${res.results[0]?.error || 'ไม่ทราบสาเหตุ'}`, 'err');
      await loadHistory();
      await loadOverview();
    } catch (err) {
      showToast(`เกิดข้อผิดพลาด: ${err.message}`, 'err');
    }
  }

  // ---------- Groups ----------
  async function loadGroups() {
    try {
      const data = await api('/api/groups');
      state.groups = data.groups || [];
      populateGroupFilter(state.groups);

      const banner = $('groups-mode-banner');
      if (data.restrictMode) {
        banner.textContent = 'โหมดจำกัดกลุ่ม: บอทจะรับรูปเฉพาะกลุ่มที่เปิดสวิตช์ "อนุญาต" ด้านล่างเท่านั้น';
      } else {
        banner.textContent = 'โหมดเปิดรับทุกกลุ่ม: บอทรับรูปจากทุกกลุ่มที่เชิญเข้าไป (หากปิดกลุ่มใดกลุ่มหนึ่ง ระบบจะเปลี่ยนเป็นโหมดจำกัดกลุ่มอัตโนมัติ)';
      }

      const list = $('groups-list');
      list.innerHTML = '';
      if (state.groups.length === 0) {
        list.innerHTML = '<div class="card empty-state">ยังไม่มีกลุ่มแชทที่บอทเคยพบ (เชิญบอทเข้ากลุ่มแล้วส่งรูป 1 รูปเพื่อให้แสดงที่นี่)</div>';
        return;
      }

      for (const g of state.groups) {
        const card = document.createElement('div');
        card.className = 'group-card';

        const head = document.createElement('div');
        head.className = 'group-head';
        if (g.pictureUrl) {
          const img = document.createElement('img');
          img.className = 'group-avatar';
          img.src = g.pictureUrl;
          img.alt = '';
          head.appendChild(img);
        } else {
          const av = document.createElement('div');
          av.className = 'group-avatar';
          av.textContent = (g.groupName || 'G').slice(0, 1).toUpperCase();
          head.appendChild(av);
        }

        const titleWrap = document.createElement('div');
        titleWrap.innerHTML = `
          <div class="group-name">${escapeHtml(g.groupName || '(ยังไม่ทราบชื่อกลุ่ม)')}</div>
          <div class="hint"><code>${escapeHtml(g.groupId)}</code></div>
        `;
        head.appendChild(titleWrap);

        const meta = document.createElement('div');
        meta.className = 'group-meta';
        meta.innerHTML = `
          <div>บันทึกแล้ว: <strong>${g.savedCount}</strong></div>
          <div>ไม่สำเร็จ: <strong>${g.failedCount}</strong></div>
          <div>สมาชิก: <strong>${g.memberCount ?? '-'}</strong></div>
          <div>รูปล่าสุด: <strong>${escapeHtml(formatRelative(g.lastImageAt))}</strong></div>
        `;

        const foot = document.createElement('div');
        foot.className = 'photo-row';
        const statusBadge = document.createElement('span');
        statusBadge.className = `badge ${g.allowed ? 'badge-ok' : 'badge-muted'}`;
        statusBadge.textContent = g.allowed ? 'กำลังรับรูป' : 'ปิดการรับรูป';

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = `btn btn-sm ${g.allowed ? 'btn-danger' : 'btn-primary'}`;
        toggleBtn.textContent = g.allowed ? 'ปิดรับรูป' : 'เปิดรับรูป';
        toggleBtn.addEventListener('click', async () => {
          try {
            await api(`/api/groups/${encodeURIComponent(g.groupId)}/access`, {
              method: 'PUT',
              body: { allowed: !g.allowed },
            });
            showToast(`อัปเดตสิทธิ์กลุ่มแล้ว`, 'ok');
            await loadGroups();
          } catch (err) {
            showToast(err.message, 'err');
          }
        });

        foot.appendChild(statusBadge);
        foot.appendChild(toggleBtn);

        card.appendChild(head);
        card.appendChild(meta);
        if (g.syncError) {
          const errLine = document.createElement('div');
          errLine.className = 'hint error-text';
          errLine.textContent = `ซิงก์ชื่อกลุ่มล่าสุดไม่สำเร็จ: ${g.syncError}`;
          card.appendChild(errLine);
        }
        card.appendChild(foot);
        list.appendChild(card);
      }
    } catch (err) {
      showToast(`โหลดกลุ่มไม่สำเร็จ: ${err.message}`, 'err');
    }
  }

  // ---------- Settings ----------
  async function loadSettings() {
    try {
      const data = await api('/api/settings');
      const s = data.settings;
      const wp = data.webhookPort || 3000;
      $('cmd-funnel').textContent = `tailscale funnel --bg ${wp}`;
      $('hint-secret').textContent = s.hasChannelSecret ? s.channelSecretMasked : 'ยังไม่ตั้งค่า';
      $('hint-token').textContent = s.hasChannelAccessToken ? s.channelAccessTokenMasked : 'ยังไม่ตั้งค่า';
      $('cfg-secret').value = '';
      $('cfg-token').value = '';
      $('cfg-savedir').value = s.saveDir || '';
      $('cfg-organize').checked = Boolean(s.organizeByMonth);
      $('cfg-videos').checked = Boolean(s.saveVideos);
      $('cfg-public-gallery').checked = s.publicGalleryEnabled !== false;
      $('cfg-webhook-url').value = s.publicWebhookUrl || '';
      $('cmd-gallery-url').textContent = `${window.location.origin}/gallery`;

      const preview = $('cfg-webhook-preview');
      if (s.publicWebhookUrl) {
        preview.textContent = `Webhook URL ปัจจุบัน: ${s.publicWebhookUrl}`;
        preview.classList.remove('hidden');
      } else {
        preview.classList.add('hidden');
      }
    } catch (err) {
      showToast(`โหลดการตั้งค่าไม่สำเร็จ: ${err.message}`, 'err');
    }
  }

  // ---------- Logs ----------
  async function loadLogs() {
    try {
      const data = await api('/api/logs?lines=150');
      const view = $('logs-view');
      view.textContent = data.lines.length > 0 ? data.lines.join('\n') : '(ยังไม่มีข้อมูล Log)';
      view.scrollTop = view.scrollHeight;
    } catch (err) {
      showToast(`โหลด Log ไม่สำเร็จ: ${err.message}`, 'err');
    }
  }

  // ---------- Copy helpers ----------
  function bindCopyButtons() {
    for (const btn of document.querySelectorAll('.copy-btn')) {
      btn.addEventListener('click', async () => {
        const target = $(btn.dataset.copyTarget);
        if (!target) return;
        try {
          await navigator.clipboard.writeText(target.textContent.trim());
          showToast('คัดลอกคำสั่งแล้ว', 'ok');
        } catch {
          showToast('ไม่สามารถคัดลอกอัตโนมัติได้ กรุณาคัดลอกเอง', 'err');
        }
      });
    }
  }

  // ---------- Events ----------
  function bindEvents() {
    bindCopyButtons();

    for (const btn of document.querySelectorAll('.nav-tab')) {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    }

    for (const btn of document.querySelectorAll('[data-goto-tab]')) {
      btn.addEventListener('click', () => switchTab(btn.dataset.gotoTab));
    }

    // Setup Wizard
    $('setup-test-btn').addEventListener('click', async () => {
      const resultEl = $('setup-test-result');
      resultEl.textContent = 'กำลังทดสอบ...';
      resultEl.className = 'inline-status';
      try {
        const res = await api('/api/actions/test-line', {
          method: 'POST',
          body: { channelAccessToken: $('setup-token').value.trim() },
        });
        state.setupBotInfo = res.botInfo;
        resultEl.textContent = `✓ เชื่อมต่อสำเร็จ: ${res.botInfo.displayName || ''} ${res.botInfo.basicId || ''}`;
        resultEl.className = 'inline-status ok';
      } catch (err) {
        resultEl.textContent = `✕ ${err.message}`;
        resultEl.className = 'inline-status err';
      }
    });

    $('setup-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pw = $('setup-password').value;
      const pw2 = $('setup-password-confirm').value;
      if (pw !== pw2) {
        showToast('รหัสผ่านทั้งสองช่องไม่ตรงกัน', 'err');
        return;
      }
      const btn = $('setup-submit-btn');
      btn.disabled = true;
      try {
        await api('/api/setup', {
          method: 'POST',
          body: {
            adminPassword: pw,
            channelSecret: $('setup-secret').value.trim(),
            channelAccessToken: $('setup-token').value.trim(),
            saveDir: $('setup-savedir').value.trim(),
            organizeByMonth: $('setup-organize').checked,
            saveVideos: $('setup-videos').checked,
            publicWebhookUrl: $('setup-webhook-url').value.trim(),
            botInfo: state.setupBotInfo,
          },
        });
        showToast('ตั้งค่าเริ่มต้นสำเร็จ!', 'ok');
        showView('view-app');
        switchTab('overview');
      } catch (err) {
        showToast(err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });

    // Login
    $('login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const errEl = $('login-error');
      errEl.classList.add('hidden');
      try {
        await api('/api/auth/login', {
          method: 'POST',
          body: { password: $('login-password').value },
        });
        $('login-password').value = '';
        showView('view-app');
        switchTab('overview');
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    $('logout-btn').addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      if (state.logsTimer) clearInterval(state.logsTimer);
      showView('view-login');
    });

    // Overview Actions
    $('btn-check-now').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await api('/api/actions/check', { method: 'POST' });
        renderCheckReport(res.report);
        showToast(res.report.ok ? 'ระบบปกติทั้งหมด' : 'ตรวจสอบเสร็จแล้ว พบข้อควรตรวจ', res.report.ok ? 'ok' : 'info');
        await loadOverview();
      } catch (err) {
        showToast(err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });

    $('btn-retry-all').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      try {
        const res = await api('/api/actions/retry', { method: 'POST', body: {} });
        if (res.attempted === 0) {
          showToast('ไม่มีรูปที่โหลดไม่สำเร็จค้างอยู่', 'ok');
        } else {
          showToast(`ลองดึงซ้ำ ${res.attempted} รูป: สำเร็จ ${res.succeeded}, พลาด ${res.failed}`, res.failed === 0 ? 'ok' : 'info');
        }
        await loadOverview();
      } catch (err) {
        showToast(err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    });

    async function doSyncGroups(btn) {
      btn.disabled = true;
      try {
        const res = await api('/api/actions/sync-groups', { method: 'POST' });
        showToast(`อัปเดตชื่อกลุ่มแล้ว ${res.synced}/${res.total} กลุ่ม`, res.failed === 0 ? 'ok' : 'info');
        if (state.currentTab === 'groups') await loadGroups();
        else await loadOverview();
      } catch (err) {
        showToast(err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    }

    $('btn-sync-groups-top').addEventListener('click', (e) => doSyncGroups(e.currentTarget));
    $('btn-sync-groups').addEventListener('click', (e) => doSyncGroups(e.currentTarget));

    $('btn-allow-all-groups').addEventListener('click', async () => {
      try {
        await api('/api/groups/mode', { method: 'PUT', body: { allowAll: true } });
        showToast('เปลี่ยนเป็นโหมดรับรูปทุกกลุ่มแล้ว', 'ok');
        await loadGroups();
      } catch (err) {
        showToast(err.message, 'err');
      }
    });

    // History filters & pagination
    $('view-mode-grid').addEventListener('click', () => {
      state.historyMode = 'grid';
      updateHistoryViewMode();
    });
    $('view-mode-table').addEventListener('click', () => {
      state.historyMode = 'table';
      updateHistoryViewMode();
    });
    $('filter-apply').addEventListener('click', () => {
      state.historyOffset = 0;
      loadHistory();
    });
    $('filter-reset').addEventListener('click', () => {
      $('filter-group').value = '';
      $('filter-status').value = '';
      $('filter-from').value = '';
      $('filter-to').value = '';
      $('filter-q').value = '';
      state.historyOffset = 0;
      loadHistory();
    });
    $('page-prev').addEventListener('click', () => {
      state.historyOffset = Math.max(0, state.historyOffset - state.historyLimit);
      loadHistory();
    });
    $('page-next').addEventListener('click', () => {
      state.historyOffset += state.historyLimit;
      loadHistory();
    });

    // Settings
    $('cfg-test-line').addEventListener('click', async () => {
      const resultEl = $('cfg-test-result');
      resultEl.textContent = 'กำลังทดสอบ...';
      resultEl.className = 'inline-status';
      try {
        const res = await api('/api/actions/test-line', {
          method: 'POST',
          body: { channelAccessToken: $('cfg-token').value.trim() },
        });
        resultEl.textContent = `✓ เชื่อมต่อสำเร็จ: ${res.botInfo.displayName || ''} ${res.botInfo.basicId || ''}`;
        resultEl.className = 'inline-status ok';
      } catch (err) {
        resultEl.textContent = `✕ ${err.message}`;
        resultEl.className = 'inline-status err';
      }
    });

    $('settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/settings', {
          method: 'PUT',
          body: {
            channelSecret: $('cfg-secret').value.trim(),
            channelAccessToken: $('cfg-token').value.trim(),
            saveDir: $('cfg-savedir').value.trim(),
            organizeByMonth: $('cfg-organize').checked,
            saveVideos: $('cfg-videos').checked,
            publicGalleryEnabled: $('cfg-public-gallery').checked,
            publicWebhookUrl: $('cfg-webhook-url').value.trim(),
          },
        });
        showToast('บันทึกการตั้งค่าแล้ว (มีผลทันที)', 'ok');
        await loadSettings();
        await loadOverview();
      } catch (err) {
        showToast(err.message, 'err');
      }
    });

    $('password-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/settings/password', {
          method: 'PUT',
          body: {
            currentPassword: $('pw-current').value,
            newPassword: $('pw-new').value,
          },
        });
        $('pw-current').value = '';
        $('pw-new').value = '';
        showToast('เปลี่ยนรหัสผ่านผู้ดูแลเรียบร้อยแล้ว', 'ok');
      } catch (err) {
        showToast(err.message, 'err');
      }
    });

    // Logs
    $('logs-refresh').addEventListener('click', loadLogs);
    $('logs-auto').addEventListener('change', (e) => {
      if (state.logsTimer) {
        clearInterval(state.logsTimer);
        state.logsTimer = null;
      }
      if (e.target.checked) {
        state.logsTimer = setInterval(() => {
          if (state.currentTab === 'logs') loadLogs();
        }, 5000);
      }
    });

    // Modal close
    $('modal-close').addEventListener('click', closeMediaModal);
    $('modal-backdrop').addEventListener('click', closeMediaModal);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeMediaModal();
    });
  }

  async function boot() {
    bindEvents();
    try {
      const status = await api('/api/status');
      state.webhookPort = status.webhookPort || 3000;
      $('setup-funnel-cmd').textContent = `tailscale funnel --bg ${state.webhookPort}`;
      if (status.needsSetup) {
        showView('view-setup');
      } else if (!status.authenticated) {
        showView('view-login');
      } else {
        showView('view-app');
        switchTab('overview');
      }
    } catch (err) {
      showToast(`ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์ได้: ${err.message}`, 'err');
    }
  }

  boot();
})();
