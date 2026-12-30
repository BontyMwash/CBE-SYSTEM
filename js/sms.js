/* ============================================================
   Copyright (c) 2026 B~CBE Analytics. All rights reserved.

   sms.js — Bulk SMS module. Admins compose campaigns and queue
   individual messages into sms_queue; an Android phone ("CBE SMS
   Gateway" app, paired from the Devices tab) polls the
   sms-get-queue Edge Function, sends each message on its own SIM,
   and reports back via sms-update-result. The browser never sends
   SMS directly and never touches the service role key — see
   sql/022_sms_module.sql and the supabase/functions/sms-... Edge
   Functions for the server side, and SMS_GATEWAY_SETUP.md for how
   to pair a phone.
   ============================================================ */

const SmsUtil = {
  // Accepts 07XXXXXXXX, 01XXXXXXXX, 2547XXXXXXXX, 2541XXXXXXXX,
  // +2547XXXXXXXX, +2541XXXXXXXX. Returns null (never guesses) for
  // anything else, so invalid numbers get reported, not silently
  // mangled.
  normalizeKenyanPhone(raw) {
    let s = (raw || '').replace(/[^\d+]/g, '').trim();
    if (!s) return null;
    if (s.startsWith('+')) s = s.slice(1);
    if (/^254[17]\d{8}$/.test(s)) return '+' + s;
    if (/^0[17]\d{8}$/.test(s)) return '+254' + s.slice(1);
    if (/^[17]\d{8}$/.test(s)) return '+254' + s;
    return null;
  },

  // GSM-7 vs UCS-2 detection (approximate but covers the practical
  // Kenyan-school case: plain English text with occasional accents).
  // Single-SMS and concatenated-part limits differ by encoding.
  GSM7: /^[A-Za-z0-9 \r\n@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ!"#¤%&'()*+,\-./:;<=>?¡ÄÖÑÜ§¿äöñüà^{}\\\[~\]|€]*$/,
  segments(text) {
    const t = text || '';
    const isGsm7 = SmsUtil.GSM7.test(t);
    const singleLimit = isGsm7 ? 160 : 70;
    const multiLimit = isGsm7 ? 153 : 67;
    const len = t.length;
    const parts = len === 0 ? 0 : (len <= singleLimit ? 1 : Math.ceil(len / multiLimit));
    return { length: len, parts, encoding: isGsm7 ? 'GSM-7' : 'Unicode', limit: len <= singleLimit ? singleLimit : multiLimit };
  },

  // Direct download link for the "CBE SMS Gateway" Android APK, shown
  // to admins on the Gateway Devices screen so they can install it on
  // a phone themselves instead of you sending the file by hand.
  // Point this at wherever you're hosting the built APK (Google Drive
  // share link, GitHub Releases asset, your own server, Supabase
  // Storage public bucket, etc.) — leave it blank to hide the button.
  GATEWAY_APK_URL: 'https://drive.google.com/file/d/16zlo85G_aDCQ64xH-o1ivxzF-96gmnki/view?usp=sharing',

  PLACEHOLDERS: ['student_name', 'parent_name', 'class', 'school_name', 'average', 'position', 'level'],

  // Same placeholders the "Send Results to Parents" screen (notify.js)
  // supports, available here too once a results sitting is picked in
  // the composer — see resultsCtxFor() below. {name}/{school} are
  // aliases for {student_name}/{school_name} so a template copied
  // from either screen works unmodified in both.
  RESULT_PLACEHOLDERS: ['name', 'sitting', 'term', 'academic_year', 'class_size', 'subjects', 'strengths', 'improvement_areas', 'school'],

  render(template, ctx) {
    return (template || '').replace(/\{(\w+)\}/g, (m, key) => (ctx[key] !== undefined && ctx[key] !== null && ctx[key] !== '') ? String(ctx[key]) : m);
  },

  timeAgo(iso) {
    if (!iso) return 'never';
    const s = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
    if (s < 5) return 'just now';
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    return `${Math.floor(s / 86400)}d ago`;
  },

  // A device counts as truly online only if it says so AND its last
  // heartbeat/poll was recent — a device that vanished without a
  // clean disconnect (dead battery, force-closed app) stops looking
  // "online" within 90s instead of forever.
  isOnline(device) {
    if (device.status !== 'online' || !device.last_seen) return false;
    return (Date.now() - new Date(device.last_seen).getTime()) < 90 * 1000;
  }
};

const SmsStore = {
  _mapDevice: (r) => r,
  _mapTemplate: (r) => r,
  _mapCampaign: (r) => r,
  _mapQueueRow: (r) => r,

  async devices(schoolId) {
    const { data, error } = await supabase.from('sms_devices').select('*').eq('school_id', schoolId).order('created_at', { ascending: false });
    Store._throwIfError('devices', error);
    return data || [];
  },
  async createDevice(schoolId, name) {
    const pairCode = SmsStore._genPairCode();
    const { data, error } = await supabase.from('sms_devices').insert({
      school_id: schoolId,
      device_name: name || 'CBE SMS Gateway',
      status: 'pending',
      pair_code: pairCode,
      pair_code_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      created_by: Auth.currentUser().id
    }).select().single();
    Store._throwIfError('createDevice', error);
    return data;
  },
  _genPairCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let out = '';
    for (let i = 0; i < 8; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)];
    return out;
  },
  async regeneratePairCode(id) {
    const pairCode = SmsStore._genPairCode();
    const { data, error } = await supabase.from('sms_devices').update({
      status: 'pending', pair_code: pairCode, pair_code_expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
      device_token_hash: null, updated_at: new Date().toISOString()
    }).eq('id', id).select().single();
    Store._throwIfError('regeneratePairCode', error);
    return data;
  },
  async renameDevice(id, name) {
    const { error } = await supabase.from('sms_devices').update({ device_name: name, updated_at: new Date().toISOString() }).eq('id', id);
    Store._throwIfError('renameDevice', error);
  },
  async setDeviceStatus(id, status) {
    const { error } = await supabase.from('sms_devices').update({ status, updated_at: new Date().toISOString() }).eq('id', id);
    Store._throwIfError('setDeviceStatus', error);
  },
  async removeDevice(id) {
    const { error } = await supabase.from('sms_devices').delete().eq('id', id);
    Store._throwIfError('removeDevice', error);
  },

  async templates(schoolId) {
    const { data, error } = await supabase.from('sms_templates').select('*').eq('school_id', schoolId).order('name');
    Store._throwIfError('templates', error);
    return data || [];
  },
  async saveTemplate(schoolId, tpl) {
    if (tpl.id) {
      const { error } = await supabase.from('sms_templates').update({ name: tpl.name, body: tpl.body, updated_at: new Date().toISOString() }).eq('id', tpl.id);
      Store._throwIfError('saveTemplate', error);
    } else {
      const { error } = await supabase.from('sms_templates').insert({ school_id: schoolId, name: tpl.name, body: tpl.body, created_by: Auth.currentUser().id });
      Store._throwIfError('saveTemplate', error);
    }
  },
  async deleteTemplate(id) {
    const { error } = await supabase.from('sms_templates').delete().eq('id', id);
    Store._throwIfError('deleteTemplate', error);
  },

  async settings(schoolId) {
    const { data, error } = await supabase.from('sms_settings').select('*').eq('school_id', schoolId).maybeSingle();
    Store._throwIfError('settings', error);
    return data || {
      school_id: schoolId, auto_attendance_sms: false, auto_results_sms: false, auto_fee_reminder_sms: false,
      max_retry_attempts: 3, batch_size: 10, delay_between_ms: 2000, require_confirmation: true
    };
  },
  async saveSettings(schoolId, patch) {
    const { error } = await supabase.from('sms_settings').upsert({ school_id: schoolId, ...patch, updated_at: new Date().toISOString() });
    Store._throwIfError('saveSettings', error);
  },

  async campaigns(schoolId, limit) {
    const { data, error } = await supabase.from('sms_campaigns').select('*').eq('school_id', schoolId).order('created_at', { ascending: false }).limit(limit || 50);
    Store._throwIfError('campaigns', error);
    return data || [];
  },
  async queueForCampaign(campaignId) {
    const { data, error } = await supabase.from('sms_queue').select('*').eq('campaign_id', campaignId).order('created_at');
    Store._throwIfError('queueForCampaign', error);
    return data || [];
  },

  // Creates the campaign row, then bulk-inserts one sms_queue row per
  // valid recipient, spread round-robin across the given online
  // device ids (or unassigned if none available — 21. Offline
  // Gateway Handling: still queues, just waits for a phone to come
  // online). Chunks the insert since a whole-school campaign can be
  // several hundred rows.
  async createCampaign(schoolId, { campaignName, message, source, recipients, deviceIds, scheduledAt }) {
    const { data: campaign, error: cErr } = await supabase.from('sms_campaigns').insert({
      school_id: schoolId, campaign_name: campaignName, message, source: source || 'manual',
      created_by: Auth.currentUser().id, status: 'queued', started_at: new Date().toISOString(),
      scheduled_at: scheduledAt || null
    }).select().single();
    Store._throwIfError('createCampaign', cErr);

    const cfg = await SmsStore.settings(schoolId);
    const maxAttempts = Math.max(1, Math.min(Number(cfg.max_retry_attempts) || 3, 10));
    const rows = recipients.map((r, i) => ({
      school_id: schoolId,
      campaign_id: campaign.id,
      max_attempts: maxAttempts,
      device_id: (deviceIds && deviceIds.length) ? deviceIds[i % deviceIds.length] : null,
      student_id: r.studentId || null,
      phone_number: r.phone,
      message: r.message,
      scheduled_at: scheduledAt || null
    }));

    const CHUNK = 200;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const { error } = await supabase.from('sms_queue').insert(rows.slice(i, i + CHUNK));
      Store._throwIfError('createCampaign:queue', error);
    }
    return campaign;
  },

  async cancelCampaign(id) {
    await supabase.from('sms_queue').update({ status: 'cancelled' }).eq('campaign_id', id).eq('status', 'pending');
    const { error } = await supabase.from('sms_campaigns').update({ status: 'cancelled' }).eq('id', id);
    Store._throwIfError('cancelCampaign', error);
  },

  // Resets terminally-failed rows back to pending with a fresh
  // attempt budget, so they're picked up by the gateway again — 16.
  async retryFailed(campaignId) {
    const { error } = await supabase.from('sms_queue')
      .update({ status: 'pending', attempts: 0, error_message: null })
      .eq('campaign_id', campaignId).eq('status', 'failed');
    Store._throwIfError('retryFailed', error);
  },

  async dashboardStats(schoolId) {
    const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0);
    const [today, pending, failed, sent] = await Promise.all([
      supabase.from('sms_queue').select('id', { count: 'exact', head: true }).eq('school_id', schoolId).gte('created_at', startOfDay.toISOString()),
      supabase.from('sms_queue').select('id', { count: 'exact', head: true }).eq('school_id', schoolId).in('status', ['pending', 'sending']),
      supabase.from('sms_queue').select('id', { count: 'exact', head: true }).eq('school_id', schoolId).eq('status', 'failed'),
      supabase.from('sms_queue').select('id', { count: 'exact', head: true }).eq('school_id', schoolId).eq('status', 'sent')
    ]);
    return {
      today: today.count || 0,
      pending: pending.count || 0,
      failed: failed.count || 0,
      sent: sent.count || 0
    };
  }
};

// ---- module state (which sub-tab is showing; not persisted) ----
const SmsUI = { tab: 'dashboard' };

Views.sms = async function () {
  setTopbarActions('');
  showLoading();
  const schoolId = Store.activeSchoolId;
  const st = await Store.current();

  const TABS = [
    { id: 'dashboard', label: 'Dashboard', icon: 'fa-gauge-high' },
    { id: 'compose', label: 'Compose SMS', icon: 'fa-paper-plane' },
    { id: 'recipients', label: 'Recipients', icon: 'fa-users' },
    { id: 'templates', label: 'SMS Templates', icon: 'fa-file-lines' },
    { id: 'scheduled', label: 'Scheduled SMS', icon: 'fa-calendar-check' },
    { id: 'history', label: 'History', icon: 'fa-clock-rotate-left' },
    { id: 'reports', label: 'Delivery Reports', icon: 'fa-chart-column' },
    { id: 'credits', label: 'SMS Credits', icon: 'fa-wallet' },
    { id: 'alerts', label: 'Academic Alerts', icon: 'fa-graduation-cap' },
    { id: 'announce', label: 'Announcements', icon: 'fa-bullhorn' },
    { id: 'devices', label: 'Gateway Devices', icon: 'fa-mobile-screen-button' },
    { id: 'settings', label: 'Settings', icon: 'fa-gear' }
  ];

  function shell(bodyHtml) {
    document.getElementById('content').innerHTML = `
      <div class="sms-tabs">
        ${TABS.map(t => `<button class="sms-tab-btn ${SmsUI.tab === t.id ? 'active' : ''}" data-tab="${t.id}"><i class="fa-solid ${t.icon}"></i> ${t.label}</button>`).join('')}
      </div>
      <div id="smsBody">${bodyHtml}</div>
    `;
    document.querySelectorAll('.sms-tab-btn').forEach(btn => {
      btn.onclick = () => { SmsUI.tab = btn.dataset.tab; Views.sms(); };
    });
  }

  shell(`<div class="empty"><div class="empty-title">Loading…</div></div>`);

  try {
    if (SmsUI.tab === 'compose') await renderCompose();
    else if (SmsUI.tab === 'history') await renderHistory();
    else if (SmsUI.tab === 'templates') await renderTemplates();
    else if (SmsUI.tab === 'devices') await renderDevices();
    else if (SmsUI.tab === 'settings') await renderSettings();
    else if (SmsUI.tab === 'recipients') await SmsExtra.recipients({ schoolId, st });
    else if (SmsUI.tab === 'scheduled') await SmsExtra.scheduled({ schoolId, st });
    else if (SmsUI.tab === 'reports') await SmsExtra.reports({ schoolId, st });
    else if (SmsUI.tab === 'credits') await SmsExtra.credits({ schoolId, st });
    else if (SmsUI.tab === 'alerts') await SmsExtra.alerts({ schoolId, st });
    else if (SmsUI.tab === 'announce') await SmsExtra.announcements({ schoolId, st });
    else await renderDashboard();
  } catch (e) {
    document.getElementById('smsBody').innerHTML = `<div class="empty"><div class="empty-title">Couldn't load this</div><p>${UI.esc(e.message || String(e))}</p></div>`;
  }

  // ---------------- Dashboard ----------------
  async function renderDashboard() {
    const [devices, stats, campaigns] = await Promise.all([
      SmsStore.devices(schoolId), SmsStore.dashboardStats(schoolId), SmsStore.campaigns(schoolId, 5)
    ]);
    const online = devices.filter(SmsUtil.isOnline);
    const primary = devices[0];

    document.getElementById('smsBody').innerHTML = `
      <div class="grid grid-4 section-block">
        <div class="card stat-card grad-indigo">
          <i class="fa-solid fa-calendar-day stat-icon"></i>
          <p class="stat-label">Today's SMS</p>
          <p class="stat-value">${stats.today}</p>
          <p class="stat-sub">&nbsp;</p>
        </div>
        <div class="card stat-card grad-teal">
          <i class="fa-solid fa-paper-plane stat-icon"></i>
          <p class="stat-label">Sent (all time)</p>
          <p class="stat-value">${stats.sent}</p>
          <p class="stat-sub">&nbsp;</p>
        </div>
        <div class="card stat-card grad-slate">
          <i class="fa-solid fa-hourglass-half stat-icon"></i>
          <p class="stat-label">Pending</p>
          <p class="stat-value">${stats.pending}</p>
          <p class="stat-sub">&nbsp;</p>
        </div>
        <div class="card stat-card ${stats.failed > 0 ? 'grad-danger' : 'grad-success'}">
          <i class="fa-solid fa-triangle-exclamation stat-icon"></i>
          <p class="stat-label">Failed</p>
          <p class="stat-value">${stats.failed}</p>
          <p class="stat-sub">&nbsp;</p>
        </div>
      </div>

      <div class="card" style="margin-top:16px;">
        <h3 style="margin-top:0;">SMS Gateway</h3>
        ${devices.length === 0 ? `
          <div class="empty"><div class="empty-title">No gateway device paired yet</div><p>Go to Gateway Devices to pair an Android phone before sending SMS.</p></div>
        ` : devices.map(d => `
          <div style="display:flex; align-items:center; justify-content:space-between; padding:10px 0; border-bottom:1px solid var(--paper-line);">
            <div>
              <span class="sms-dot ${SmsUtil.isOnline(d) ? 'online' : d.status}"></span>
              <strong>${UI.esc(d.device_name)}</strong>
              <span class="field-hint" style="display:inline; margin-left:8px;">${d.phone_number ? UI.esc(d.phone_number) : 'no SIM number reported yet'}</span>
            </div>
            <div class="field-hint" style="margin:0;">${SmsUtil.isOnline(d) ? 'Online' : (d.status === 'pending' ? 'Awaiting pairing' : d.status === 'disabled' ? 'Disabled' : 'Offline')} · last seen ${SmsUtil.timeAgo(d.last_seen)}</div>
          </div>
        `).join('')}
      </div>

      <div class="card" style="margin-top:16px;">
        <h3 style="margin-top:0;">Recent campaigns</h3>
        ${campaigns.length === 0 ? `<div class="empty"><div class="empty-title">No campaigns yet</div><p>Send your first bulk SMS from the Bulk SMS tab.</p></div>` : `
          <div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th>Campaign</th><th>Status</th><th>Sent</th><th>Failed</th><th>Pending</th><th>Created</th></tr></thead>
            <tbody>${campaigns.map(c => campaignRow(c)).join('')}</tbody>
          </table></div></div>
        `}
      </div>
    `;
  }

  function statusPillClass(status) {
    if (status === 'completed') return 'status-complete';
    if (status === 'completed_with_errors' || status === 'sending' || status === 'queued') return 'status-progress';
    return 'status-none';
  }
  function statusLabel(status) {
    return { draft: 'Draft', queued: 'Queued', sending: 'Sending', completed: 'Completed', completed_with_errors: 'Completed (errors)', cancelled: 'Cancelled' }[status] || status;
  }
  function campaignRow(c) {
    return `<tr>
      <td>${UI.esc(c.campaign_name)}</td>
      <td><span class="status-pill ${statusPillClass(c.status)}">${statusLabel(c.status)}</span></td>
      <td>${c.sent_count}</td>
      <td>${c.failed_count}</td>
      <td>${c.pending_count}</td>
      <td class="field-hint">${new Date(c.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</td>
    </tr>`;
  }

  // ---------------- Compose ----------------
  async function renderCompose() {
    const [templates, devices, settings] = await Promise.all([SmsStore.templates(schoolId), SmsStore.devices(schoolId), SmsStore.settings(schoolId)]);
    const classLabels = classOptionLabels(st);
    // Only phones that have actually been paired can receive messages. A
    // device still at 'pending' (a pair code that was never entered on a phone)
    // used to be counted here, so messages were assigned to a phone that
    // would never poll and never went out.
    const onlineDevices = devices.filter(d => d.status === 'online' || d.status === 'offline');
    // Published sittings, newest first — same source "Send Results to
    // Parents" (notify.js) uses, so a template built there drops in
    // here unchanged once the matching sitting is selected below.
    const publishedSorted = [...st.published].filter(p => levelAllows(p.klass)).sort((a, b) => new Date(b.publishedAt) - new Date(a.publishedAt));
    // One choice per exam type + term + year (e.g. "Endterm · Term 2 2026"),
    // covering every published class. Each learner's result fields come from
    // THEIR class's sitting, so an "All parents" campaign fills in for everyone
    // instead of only the one class the sitting happened to belong to.
    const sittingGroups = new Map();
    publishedSorted.forEach(p => {
      const k = `${p.type}|${p.term}|${p.year}`;
      if (!sittingGroups.has(k)) sittingGroups.set(k, { key: k, type: p.type, term: p.term, year: p.year, klasses: [] });
      sittingGroups.get(k).klasses.push(p.klass);
    });
    const sittingList = [...sittingGroups.values()];

    document.getElementById('smsBody').innerHTML = `
      <div class="card">
        <div class="form-grid">
          <div class="field full">
            <label>Campaign name</label>
            <input type="text" id="smsCampaignName" placeholder="e.g. Term 2 Results">
          </div>

          <div class="field full">
            <label>Recipients</label>
            <select id="smsRecipientType">
              <option value="all">All parents (with a phone number on file)</option>
              <option value="class">Specific class</option>
              <option value="students">Selected students</option>
              <option value="custom">Custom phone numbers</option>
            </select>
          </div>
          <div class="field full" id="smsClassWrap" style="display:none;">
            <label>Class / stream</label>
            <select id="smsClassSel">${classLabels.map(l => `<option value="${UI.esc(l)}">${UI.esc(l)}</option>`).join('')}</select>
          </div>
          <div class="field full" id="smsStudentsWrap" style="display:none;">
            <label>Students</label>
            <input type="text" id="smsStudentSearch" placeholder="Search students…">
            <div class="sms-recipient-grid" id="smsStudentList" style="max-height:220px; overflow:auto; margin-top:8px;"></div>
          </div>
          <div class="field full" id="smsCustomWrap" style="display:none;">
            <label>Phone numbers (one per line — "Name, Phone" or just the phone)</label>
            <textarea id="smsCustomNumbers" rows="5" placeholder="Jane Doe, 0712345678&#10;0798765432"></textarea>
          </div>

          <div class="field full">
            <label>Template (optional)</label>
            <select id="smsTemplateSel">
              <option value="">— write your own —</option>
              ${templates.map(t => `<option value="${t.id}">${UI.esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field full">
            <label>Results sitting (optional — fills in result placeholders)</label>
            <select id="smsSittingSel">
              <option value="">— none — (only the placeholders below will work)</option>
              ${sittingList.map((g, i) => `<option value="${UI.esc(g.key)}" ${i === 0 ? 'selected' : ''}>${UI.esc(g.type)} · ${UI.esc(g.term)} ${UI.esc(String(g.year))} — ${g.klasses.length} class${g.klasses.length === 1 ? '' : 'es'} published</option>`).join('')}
            </select>
            <p class="field-hint" style="margin-top:2px;">Pick a published sitting to fill {average}, {level}, {sitting}, {term}, {academic_year}, {position}, {class_size}, {subjects}, {strengths} and {improvement_areas}. Each learner gets the figures from their own class's published results for that sitting; a learner whose class hasn't published it is flagged below.${sittingList.length ? ' Defaults to the most recently published sitting.' : ' Nothing is published yet — publish a sitting on the Analysis page first.'}</p>
          </div>
          <div class="field full">
            <label>Message</label>
            <div style="margin-bottom:6px;">${SmsUtil.PLACEHOLDERS.map(p => `<button type="button" class="sms-placeholder-btn" data-ph="${p}">{${p}}</button>`).join('')}${SmsUtil.RESULT_PLACEHOLDERS.map(p => `<button type="button" class="sms-placeholder-btn" data-ph="${p}">{${p}}</button>`).join('')}</div>
            <textarea id="smsMessage" rows="5" placeholder="Dear {parent_name}, ..."></textarea>
            <div class="sms-char-counter" id="smsCharCounter">0 characters · 0 SMS parts</div>
            <p class="field-hint" id="smsPlaceholderWarning" style="display:none; color:var(--ledger-red); margin-top:4px;"></p>
          </div>

          ${onlineDevices.length > 1 ? `
          <div class="field full">
            <label>Send through</label>
            <select id="smsDeviceSel">
              <option value="">Spread across all active devices</option>
              ${onlineDevices.map(d => `<option value="${d.id}">${UI.esc(d.device_name)} ${SmsUtil.isOnline(d) ? '(online)' : '(offline)'}</option>`).join('')}
            </select>
          </div>` : ''}

          <div class="field full">${SmsExtra.scheduleField('smsWhen')}</div>
          <div class="field full">
            <p class="field-hint">Recipients matched: <strong id="smsRecipientCount">0</strong></p>
            <div class="sms-preview-box" id="smsPreview">Preview will appear here.</div>
          </div>
        </div>
        <div class="modal-actions" style="justify-content:flex-start;">
          <button class="btn btn-primary" id="smsSendBtn"><i class="fa-solid fa-paper-plane"></i> Send Bulk SMS</button>
        </div>
        ${onlineDevices.length === 0 ? `<p class="field-hint" style="color:var(--ledger-red);"><i class="fa-solid fa-triangle-exclamation"></i> No phone is paired yet. Go to <strong>Gateway Devices → Pair a phone</strong>. Messages you queue now will wait and be sent as soon as a phone is paired and started.</p>` : (onlineDevices.filter(SmsUtil.isOnline).length === 0 ? `<p class="field-hint" style="color:var(--ledger-red);"><i class="fa-solid fa-triangle-exclamation"></i> No SMS gateway is currently online — open the CBE SMS Gateway app on the paired phone and tap <strong>Start Gateway</strong>. Messages are queued and go out once it is running.</p>` : '')}
      </div>
    `;

    const recipientTypeSel = document.getElementById('smsRecipientType');
    const classWrap = document.getElementById('smsClassWrap');
    const studentsWrap = document.getElementById('smsStudentsWrap');
    const customWrap = document.getElementById('smsCustomWrap');
    const studentListEl = document.getElementById('smsStudentList');
    const selectedStudentIds = new Set();

    function studentsWithPhone() { return st.students.filter(s => s.parentPhone && s.parentPhone.trim() && levelAllows(s.klass)); }

    function renderStudentList(filter) {
      const q = (filter || '').toLowerCase();
      const list = studentsWithPhone().filter(s => !q || s.name.toLowerCase().includes(q) || s.klass.toLowerCase().includes(q));
      studentListEl.innerHTML = list.slice(0, 200).map(s => `
        <label style="display:flex; gap:6px; align-items:center; font-size:13px;">
          <input type="checkbox" data-sid="${s.id}" ${selectedStudentIds.has(s.id) ? 'checked' : ''}> ${UI.esc(s.name)} <span class="field-hint" style="margin:0;">(${UI.esc(s.klass)})</span>
        </label>
      `).join('') || '<p class="field-hint">No matching students with a parent phone on file.</p>';
      studentListEl.querySelectorAll('input[type=checkbox]').forEach(cb => {
        cb.onchange = () => { if (cb.checked) selectedStudentIds.add(cb.dataset.sid); else selectedStudentIds.delete(cb.dataset.sid); refreshPreview(); };
      });
    }

    recipientTypeSel.onchange = () => {
      const v = recipientTypeSel.value;
      classWrap.style.display = v === 'class' ? '' : 'none';
      studentsWrap.style.display = v === 'students' ? '' : 'none';
      customWrap.style.display = v === 'custom' ? '' : 'none';
      if (v === 'students') renderStudentList('');
      refreshPreview();
    };
    document.getElementById('smsStudentSearch').oninput = (e) => renderStudentList(e.target.value);
    document.getElementById('smsClassSel').onchange = refreshPreview;
    document.getElementById('smsCustomNumbers').oninput = refreshPreview;

    document.getElementById('smsTemplateSel').onchange = (e) => {
      const t = templates.find(x => x.id === e.target.value);
      document.getElementById('smsMessage').value = t ? t.body : '';
      refreshPreview();
    };
    document.querySelectorAll('.sms-placeholder-btn').forEach(btn => {
      btn.onclick = () => {
        const ta = document.getElementById('smsMessage');
        const pos = ta.selectionStart || ta.value.length;
        const ins = `{${btn.dataset.ph}}`;
        ta.value = ta.value.slice(0, pos) + ins + ta.value.slice(pos);
        ta.focus();
        refreshPreview();
      };
    });
    document.getElementById('smsMessage').oninput = refreshPreview;

    function studentAverage(studentId) {
      const examsById = new Map(st.exams.map(e => [e.id, e]));
      const stuNow = st.students.find(s => s.id === studentId);
      const marks = st.results.filter(r => r.studentId === studentId).map(r => {
        const e = examsById.get(r.examId);
        if (e && stuNow && e.klass !== stuNow.klass) return null; // previous class: not counted
        return e ? (r.marks / e.totalMarks) * 100 : null;
      }).filter(v => v !== null);
      if (!marks.length) return null;
      return (marks.reduce((a, b) => a + b, 0) / marks.length).toFixed(1);
    }

    // ---- Results-sitting support: same computation "Send Results to
    // Parents" (notify.js) uses, so {sitting} {term} {academic_year}
    // {position} {class_size} {subjects} {strengths} {improvement_areas}
    // resolve here too once a sitting is picked above. ----
    function computeSittingResults(klass, type, term, year) {
      const exams = st.exams.filter(e => klassKey(e.klass) === klassKey(klass) && e.type === type && e.term === term && String(e.year) === String(year));
      const subjectCols = exams.map(e => ({ exam: e, subject: st.subjects.find(s => s.id === e.subjectId) })).filter(c => c.subject);
      // learners who sat this class's exams — includes those since promoted
      const students = rosterForSitting(st, klass, term, year, type);
      const rows = students.map(stu => {
        const pcts = [];
        const subjectPcts = [];
        subjectCols.forEach(col => {
          const res = st.results.find(r => r.examId === col.exam.id && r.studentId === stu.id);
          if (res) {
            const pct = Grading.percent(res.marks, col.exam.totalMarks);
            pcts.push(pct);
            subjectPcts.push({ name: col.subject.name, pct });
          }
        });
        const avg = Grading.average(pcts);
        const band = avg === null ? Grading.MISSING_BAND : Grading.levelForMarks(avg, 100, st.settings.gradingBands);
        return { student: stu, avg, band, subjectPcts };
      });
      const ranked = [...rows].filter(r => r.avg !== null).sort((a, b) => b.avg - a.avg);
      const outOf = ranked.length;
      let rank = 0, lastAvg = null, seen = 0;
      const rankMap = new Map();
      ranked.forEach(r => {
        seen++;
        if (r.avg !== lastAvg) { rank = seen; lastAvg = r.avg; }
        rankMap.set(r.student.id, rank);
      });
      return rows.map(r => ({ ...r, position: r.avg === null ? 'Z' : (rankMap.get(r.student.id) ?? null), outOf }));
    }

    function strengthsAndImprovements(subjectPcts) {
      const sorted = [...subjectPcts].sort((a, b) => b.pct - a.pct);
      const fmt = (s) => `${s.name} (${s.pct.toFixed(0)}%)`;
      if (sorted.length === 0) return { strengths: 'not yet graded', improvement_areas: 'not yet graded' };
      if (sorted.length === 1) return { strengths: fmt(sorted[0]), improvement_areas: 'not enough subjects to compare' };
      const takeStrengths = sorted.length >= 4 ? 2 : 1;
      return {
        strengths: sorted.slice(0, takeStrengths).map(fmt).join(', '),
        improvement_areas: sorted.slice(-takeStrengths).reverse().map(fmt).join(', ')
      };
    }

    function subjectBreakdown(subjectPcts) {
      if (!subjectPcts.length) return 'not yet graded';
      return subjectPcts.map(sp => {
        const band = Grading.levelForMarks(sp.pct, 100, st.settings.gradingBands);
        return `${sp.name}: ${sp.pct.toFixed(0)}%${band ? ` (${band.code})` : ''}`;
      }).join('; ');
    }

    // studentId -> result placeholder values for the currently-picked
    // sitting; empty when no sitting is selected (or a recipient isn't
    // in that sitting's class), in which case those placeholders are
    // simply left as literal {tags} in the preview so it's obvious
    // they weren't filled in.
    let resultsMap = new Map();
    const groupMapCache = new Map();
    // studentId -> result placeholder values for ONE sitting group (exam type +
    // term + year), taken from each learner's own published class.
    function buildMapForGroup(group) {
      if (groupMapCache.has(group.key)) return groupMapCache.get(group.key);
      const map = new Map();
      publishedSorted
        .filter(p => p.type === group.type && p.term === group.term && String(p.year) === String(group.year))
        .forEach(chosen => {
          computeSittingResults(chosen.klass, chosen.type, chosen.term, chosen.year).forEach(r => {
            if (map.has(r.student.id)) return;
            const si = strengthsAndImprovements(r.subjectPcts);
            map.set(r.student.id, {
              sitting: chosen.type, term: chosen.term, academic_year: chosen.year,
              average: r.avg === null ? 'N/A' : r.avg.toFixed(1),
              level: r.avg === null ? 'not yet graded' : r.band.label,
              position: r.position === null || r.position === 'Z' ? '—' : r.position,
              class_size: r.outOf,
              subjects: subjectBreakdown(r.subjectPcts),
              strengths: si.strengths,
              improvement_areas: si.improvement_areas
            });
          });
        });
      groupMapCache.set(group.key, map);
      return map;
    }
    function recomputeResultsMap() {
      const group = sittingGroups.get(document.getElementById('smsSittingSel').value);
      resultsMap = group ? buildMapForGroup(group) : new Map();
    }
    // Until the admin picks a sitting themselves, quietly choose the published
    // sitting that actually covers the chosen recipients (the newest one may
    // belong to other classes). Returns true if it switched.
    let userPickedSitting = false;
    function autoPickSitting(recipients) {
      if (userPickedSitting || sittingList.length < 2) return false;
      const ids = recipients.filter(r => r.studentId && r.normalizedPhone).map(r => r.studentId);
      if (!ids.length) return false;
      const sel = document.getElementById('smsSittingSel');
      const covered = (g) => { const m = buildMapForGroup(g); return ids.filter(id => m.has(id)).length; };
      const current = sittingGroups.get(sel.value);
      let best = current, bestCount = current ? covered(current) : -1;
      sittingList.forEach(g => { const c = covered(g); if (c > bestCount) { best = g; bestCount = c; } });
      if (best && (!current || best.key !== current.key)) { sel.value = best.key; recomputeResultsMap(); return true; }
      return false;
    }
    recomputeResultsMap();
    document.getElementById('smsSittingSel').onchange = () => { userPickedSitting = true; recomputeResultsMap(); refreshPreview(); };

    function placeholderCtx(student, studentId) {
      const base = {
        student_name: student ? student.name : '',
        name: student ? student.name : '',
        parent_name: student && student.parentName ? student.parentName : 'Parent',
        class: student ? student.klass : '',
        school_name: st.settings.schoolName || '',
        school: st.settings.schoolName || '',
        average: student ? studentAverage(student.id) : '',
        position: '', level: ''
      };
      const sittingVars = studentId ? resultsMap.get(studentId) : null;
      return sittingVars ? { ...base, ...sittingVars } : base;
    }

    function currentRecipients() {
      const v = recipientTypeSel.value;
      const msgTemplate = document.getElementById('smsMessage').value;
      let list = [];
      if (v === 'all') {
        list = studentsWithPhone().map(s => ({ studentId: s.id, student: s, phone: s.parentPhone }));
      } else if (v === 'class') {
        const label = document.getElementById('smsClassSel').value;
        list = studentsWithPhone().filter(s => s.klass === label).map(s => ({ studentId: s.id, student: s, phone: s.parentPhone }));
      } else if (v === 'students') {
        list = st.students.filter(s => selectedStudentIds.has(s.id) && s.parentPhone).map(s => ({ studentId: s.id, student: s, phone: s.parentPhone }));
      } else if (v === 'custom') {
        const lines = document.getElementById('smsCustomNumbers').value.split('\n').map(l => l.trim()).filter(Boolean);
        list = lines.map(line => {
          const parts = line.split(',');
          const phone = parts.length > 1 ? parts[1].trim() : parts[0].trim();
          const name = parts.length > 1 ? parts[0].trim() : '';
          return { studentId: null, student: name ? { name, parentName: '', klass: '' } : null, phone };
        });
      }
      return list.map(r => {
        const normalized = SmsUtil.normalizeKenyanPhone(r.phone);
        return { ...r, normalizedPhone: normalized, message: SmsUtil.render(msgTemplate, placeholderCtx(r.student, r.studentId)) };
      });
    }

    // Scans already-rendered messages for any {token} left unresolved
    // (SmsUtil.render only substitutes a placeholder it has a
    // non-empty value for — see its return in the ternary — so a
    // leftover literal {tag} means that value wasn't available for
    // that recipient, most commonly because {sitting}/{level}/etc.
    // need a "Results sitting" selected above and none is). Surfacing
    // this in the composer, before sending, is what catches the
    // otherwise-silent case where a message goes out to parents with
    // literal unfilled {tags} still in it.
    function unresolvedPlaceholders(recipients) {
      const tokens = new Set();
      let affected = 0;
      recipients.forEach(r => {
        const found = r.message.match(/\{(\w+)\}/g);
        if (found && found.length) {
          affected++;
          found.forEach(f => tokens.add(f));
        }
      });
      return { tokens: [...tokens], affected };
    }

    function highlightUnresolved(message) {
      return UI.esc(message).replace(/\{(\w+)\}/g, '<mark style="background:var(--danger-bg); color:var(--ledger-red); padding:0 3px; border-radius:3px;">{$1}</mark>');
    }

    // Says exactly WHY a learner's result fields couldn't be filled in.
    function whyUnfilled(r) {
      const stu = r.student;
      if (!r.studentId || !stu) return 'a typed-in phone number has no learner, so result figures cannot be filled in for it';
      const sel = document.getElementById('smsSittingSel');
      const group = sittingGroups.get(sel.value);
      if (!group) return 'no Results sitting is selected';
      const label = `${group.type} · ${group.term} ${group.year}`;
      const mine = st.published.filter(p => klassKey(p.klass) === klassKey(stu.klass));
      if (!mine.length) return `${stu.klass} has no published results at all — publish it on the Marks Analysis page`;
      const sameGroup = mine.some(p => p.type === group.type && p.term === group.term && String(p.year) === String(group.year));
      if (!sameGroup) return `${stu.klass} has published ${mine.map(p => `${p.type} · ${p.term} ${p.year}`).join(', ')} but not ${label} — choose one of those in "Results sitting"`;
      return `${stu.klass} has published ${label}, but ${stu.name} has no marks recorded in it`;
    }

    function refreshPreview() {
      let recipients = currentRecipients();
      if (autoPickSitting(recipients)) recipients = currentRecipients();
      const valid = recipients.filter(r => r.normalizedPhone);
      const invalid = recipients.length - valid.length;
      document.getElementById('smsRecipientCount').textContent = `${valid.length}${invalid ? ` (${invalid} invalid number${invalid === 1 ? '' : 's'} will be skipped)` : ''}`;

      const msgTemplate = document.getElementById('smsMessage').value;
      const seg = SmsUtil.segments(msgTemplate);
      const counter = document.getElementById('smsCharCounter');
      counter.textContent = `${seg.length} characters (${seg.encoding}) · SMS Parts: ${seg.parts || 0}`;
      counter.classList.toggle('warn', seg.parts > 1);

      const warnEl = document.getElementById('smsPlaceholderWarning');
      const { tokens, affected } = unresolvedPlaceholders(valid);
      if (tokens.length) {
        warnEl.style.display = '';
        const unfilled = valid.filter(r => /\{\w+\}/.test(r.message));
        const reasons = [...new Set(unfilled.map(r => whyUnfilled(r)))].slice(0, 4);
        const sample = unfilled.slice(0, 3).map(r => `${UI.esc(r.student ? r.student.name : r.phone)}`).join(', ');
        warnEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> ${tokens.map(t => UI.esc(t)).join(', ')} will go out as literal text (not filled in) for ${affected} of ${valid.length} recipient${valid.length === 1 ? '' : 's'}.<br><strong>Why:</strong> ${reasons.map(x => UI.esc(x)).join('; ')}.${sample ? `<br><span class="field-hint">e.g. ${sample}${unfilled.length > 3 ? '…' : ''}</span>` : ''}`;
      } else {
        warnEl.style.display = 'none';
        warnEl.innerHTML = '';
      }

      const previewSample = valid[0];
      document.getElementById('smsPreview').innerHTML = previewSample ? highlightUnresolved(previewSample.message) : UI.esc(msgTemplate || 'Preview will appear here.');
    }
    refreshPreview();
    if (SmsUI.useTemplate) {
      const sel = document.getElementById('smsTemplateSel');
      sel.value = SmsUI.useTemplate; SmsUI.useTemplate = null;
      sel.onchange({ target: sel });
    }

    document.getElementById('smsSendBtn').onclick = async () => {
      const campaignName = document.getElementById('smsCampaignName').value.trim();
      const msgTemplate = document.getElementById('smsMessage').value.trim();
      if (!campaignName) { UI.toast('Give this campaign a name'); return; }
      if (!msgTemplate) { UI.toast('Write a message first'); return; }
      const blanks = msgTemplate.match(/\[[^\]\n]+\]/g);
      if (blanks) { UI.toast('Fill in or remove: ' + [...new Set(blanks)].join(', ')); return; }

      const recipients = currentRecipients();
      const valid = recipients.filter(r => r.normalizedPhone);
      if (valid.length === 0) { UI.toast('No valid recipient phone numbers found'); return; }

      const sch = SmsExtra.readSchedule('smsWhen');
      if (!sch.ok) { UI.toast(sch.msg); return; }
      const deviceSel = document.getElementById('smsDeviceSel');
      const chosenDevice = deviceSel && deviceSel.value ? [deviceSel.value] : onlineDevices.map(d => d.id);

      const doSend = async () => {
        try {
          await SmsStore.createCampaign(schoolId, {
            campaignName, message: msgTemplate, source: 'manual',
            recipients: valid.map(r => ({ studentId: r.studentId, phone: r.normalizedPhone, message: r.message })),
            deviceIds: chosenDevice, scheduledAt: sch.iso
          });
          UI.toast(sch.iso ? `Scheduled ${valid.length} message${valid.length === 1 ? '' : 's'} for ${SmsExtra.when(sch.iso)}` : `Queued ${valid.length} message${valid.length === 1 ? '' : 's'}`);
          SmsUI.tab = sch.iso ? 'scheduled' : 'history';
          Views.sms();
        } catch (e) {
          UI.toast('Could not queue campaign: ' + (e.message || e));
        }
      };

      const confirmThenSend = () => {
        if (settings.require_confirmation) {
          UI.confirmAction(`${sch.iso ? 'Schedule' : 'Queue'} "${campaignName}" for ${valid.length} recipient${valid.length === 1 ? '' : 's'}${sch.iso ? ' at ' + SmsExtra.when(sch.iso) : ''}?`, doSend, { confirmLabel: 'Send Bulk SMS', confirmClass: 'btn-primary' });
        } else {
          doSend();
        }
      };

      // Always stop for an explicit confirmation — even with "require
      // confirmation" turned off — when some recipients would receive
      // a message still containing a literal, unfilled {tag}. This is
      // the last checkpoint before real texts go out to real parents,
      // so it deliberately doesn't rely on the admin having noticed
      // the on-screen preview warning.
      const { tokens, affected } = unresolvedPlaceholders(valid);
      if (tokens.length) {
        UI.confirmAction(
          `${tokens.join(', ')} ${tokens.length === 1 ? "isn't" : "aren't"} filled in and will be sent as literal text to ${affected} of ${valid.length} recipient${valid.length === 1 ? '' : 's'}. Pick a "Results sitting" above to fill result placeholders, or send anyway?`,
          confirmThenSend,
          { confirmLabel: 'Send anyway', confirmClass: 'btn-danger' }
        );
        return;
      }
      confirmThenSend();
    };
  }

  // ---------------- History ----------------
  async function renderHistory() {
    const campaigns = await SmsStore.campaigns(schoolId, 100);
    document.getElementById('smsBody').innerHTML = `
      <div class="card">
        ${campaigns.length === 0 ? `<div class="empty"><div class="empty-title">No campaigns yet</div><p>Sent and queued campaigns will show up here.</p></div>` : `
          <div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th>Campaign</th><th>Status</th><th>Total</th><th>Sent</th><th>Failed</th><th>Pending</th><th>Created</th><th></th></tr></thead>
            <tbody>
              ${campaigns.map(c => `<tr>
                <td>${UI.esc(c.campaign_name)}</td>
                <td><span class="status-pill ${statusPillClass(c.status)}">${statusLabel(c.status)}</span></td>
                <td>${c.total_recipients}</td>
                <td>${c.sent_count}</td>
                <td>${c.failed_count}</td>
                <td>${c.pending_count}</td>
                <td class="field-hint">${new Date(c.created_at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</td>
                <td>
                  <button class="btn btn-sm btn-ghost" data-view="${c.id}">View</button>
                  ${c.failed_count > 0 ? `<button class="btn btn-sm btn-ghost" data-retry="${c.id}">Retry failed</button>` : ''}
                  ${c.pending_count > 0 && c.status !== 'cancelled' ? `<button class="btn btn-sm btn-danger" data-cancel="${c.id}">Cancel</button>` : ''}
                </td>
              </tr>`).join('')}
            </tbody>
          </table></div></div>
        `}
      </div>
    `;
    document.querySelectorAll('[data-view]').forEach(btn => btn.onclick = () => openCampaignDetail(btn.dataset.view, campaigns.find(c => c.id === btn.dataset.view)));
    document.querySelectorAll('[data-retry]').forEach(btn => btn.onclick = () => UI.confirmAction('Retry every failed message in this campaign?', async () => {
      await SmsStore.retryFailed(btn.dataset.retry); UI.toast('Failed messages requeued'); Views.sms();
    }, { confirmLabel: 'Retry', confirmClass: 'btn-primary' }));
    document.querySelectorAll('[data-cancel]').forEach(btn => btn.onclick = () => UI.confirmAction('Cancel all pending messages in this campaign? Already-sent messages are unaffected.', async () => {
      await SmsStore.cancelCampaign(btn.dataset.cancel); UI.toast('Campaign cancelled'); Views.sms();
    }));
  }

  async function openCampaignDetail(id, campaign) {
    const rows = await SmsStore.queueForCampaign(id);
    const pct = campaign.total_recipients ? Math.round(((campaign.sent_count + campaign.failed_count) / campaign.total_recipients) * 100) : 0;
    UI.openModal(`
      <h2>${UI.esc(campaign.campaign_name)}</h2>
      <p class="field-hint">Template used: ${UI.esc(campaign.message)}</p>
      <div class="sms-progress" style="margin:10px 0;"><div class="sms-progress-fill" style="width:${pct}%;"></div></div>
      <p class="field-hint">${pct}% processed · ${campaign.sent_count} sent · ${campaign.failed_count} failed · ${campaign.pending_count} pending</p>
      <div class="ledger" style="max-height:320px; overflow:auto;"><div class="ledger-scroll"><table class="ledger-table">
        <thead><tr><th>Phone</th><th>Message actually sent</th><th>Status</th><th>Attempts</th><th>Error</th></tr></thead>
        <tbody>${rows.map(r => `<tr>
          <td>${UI.esc(r.phone_number)}</td>
          <td class="field-hint" style="max-width:320px; white-space:normal;">${UI.esc(r.message || '')}</td>
          <td><span class="status-pill ${r.status === 'sent' ? 'status-complete' : r.status === 'failed' ? 'status-none' : 'status-progress'}">${r.status}</span></td>
          <td>${r.attempts}</td>
          <td class="field-hint">${UI.esc(r.error_message || '')}</td>
        </tr>`).join('')}</tbody>
      </table></div></div>
      <div class="modal-actions"><button class="btn btn-ghost" id="closeBtn">Close</button></div>
    `, (root) => { root.querySelector('#closeBtn').onclick = () => UI.closeModal(); });
  }

  // ---------------- Templates ----------------
  async function renderTemplates() {
    const templates = await SmsStore.templates(schoolId);
    const DEFAULTS = [
      { name: 'Examination results', body: "Dear {parent_name}, {student_name}'s {sitting} results for {term} {academic_year} are available. Average: {average}% ({level}). - {school_name}" },
      {
        name: 'Examination results (full breakdown)',
        body: "Dear Parent/Guardian, {name}'s {sitting} results for {term}, {academic_year} are available. " +
          "Average: {average}% ({level}). Position: {position}/{class_size}. " +
          "Subject performance: {subjects}. Strengths: {strengths}. Improvement areas: {improvement_areas}. Thank you."
      },
      { name: 'Fee reminder', body: 'Dear {parent_name}, kindly clear the outstanding school fees for {student_name} ({class}) by [due date]. If you have already paid, thank you. - {school_name}' },
      { name: 'Meeting invitation', body: 'Dear {parent_name}, you are invited to a meeting at {school_name} on [date] at [time], [venue]. Agenda: [agenda]. Kindly attend.' },
      { name: 'Student attendance notification', body: 'Dear {parent_name}, {student_name} ({class}) was marked absent on [date]. Please contact the school. - {school_name}' },
      { name: 'General announcement', body: 'Dear {parent_name}, {school_name} would like to inform you: [message]' }
    ];
    const saved = new Set(templates.map(t => t.name.trim().toLowerCase()));
    const unsaved = DEFAULTS.filter(d => !saved.has(d.name.toLowerCase()));
    document.getElementById('smsBody').innerHTML = `
      <div class="card">
        <div class="modal-actions" style="justify-content:flex-start; margin-bottom:12px;">
          <button class="btn btn-primary" id="newTplBtn">+ New template</button>
        </div>
        <p class="field-hint">Using {sitting} {term} {academic_year} {position} {class_size} {subjects} {strengths} or {improvement_areas} in a template? Pick a "Results sitting" on the Bulk SMS tab when you send it — those placeholders only fill in for students in that sitting.</p>
        <p class="field-hint">Words in [square brackets] are blanks. Replace them before sending.</p>
        ${unsaved.length ? `
          <p class="field-hint">Ready-made templates you haven't saved. Pick one to check the wording, then save it.</p>
          <div style="display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px;">${unsaved.map(d => `<button class="btn btn-sm btn-ghost" data-seed="${UI.esc(d.name)}">+ ${UI.esc(d.name)}</button>`).join('')}</div>
        ` : ''}
        ${templates.length === 0 ? '<p class="field-hint">No saved templates yet.</p>' : `
          <div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th>Name</th><th>Message</th><th></th></tr></thead>
            <tbody>${templates.map(t => `<tr>
              <td>${UI.esc(t.name)}</td>
              <td class="field-hint">${UI.esc(t.body)}</td>
              <td><button class="btn btn-sm btn-primary" data-use="${t.id}">Use</button> <button class="btn btn-sm btn-ghost" data-edit="${t.id}">Edit</button> <button class="btn btn-sm btn-danger" data-del="${t.id}">Delete</button></td>
            </tr>`).join('')}</tbody>
          </table></div></div>
        `}
      </div>
    `;
    document.getElementById('newTplBtn').onclick = () => openTemplateEditor(null);
    document.querySelectorAll('[data-edit]').forEach(btn => btn.onclick = () => openTemplateEditor(templates.find(t => t.id === btn.dataset.edit)));
    document.querySelectorAll('[data-del]').forEach(btn => btn.onclick = () => UI.confirmAction('Delete this template?', async () => {
      await SmsStore.deleteTemplate(btn.dataset.del); UI.toast('Template deleted'); Views.sms();
    }));
    document.querySelectorAll('[data-use]').forEach(btn => btn.onclick = () => {
      SmsUI.useTemplate = btn.dataset.use; SmsUI.tab = 'compose'; Views.sms();
    });
    document.querySelectorAll('[data-seed]').forEach(btn => btn.onclick = () => {
      const d = DEFAULTS.find(x => x.name === btn.dataset.seed);
      openTemplateEditor(null, d);
    });

    function openTemplateEditor(existing, seed) {
      UI.openModal(`
        <h2>${existing ? 'Edit template' : 'New template'}</h2>
        <div class="form-grid">
          <div class="field full"><label>Name</label><input type="text" id="tplName" value="${UI.esc(existing ? existing.name : (seed ? seed.name : ''))}"></div>
          <div class="field full">
            <label>Message</label>
            <div style="margin-bottom:6px;">${[...SmsUtil.PLACEHOLDERS, ...SmsUtil.RESULT_PLACEHOLDERS].filter((p, i, a) => a.indexOf(p) === i).map(p => `<button type="button" class="sms-placeholder-btn" data-ph="${p}">{${p}}</button>`).join('')}</div>
            <textarea id="tplBody" rows="5">${UI.esc(existing ? existing.body : (seed ? seed.body : ''))}</textarea>
            <div class="sms-char-counter" id="tplCounter"></div>
          </div>
          <div class="field full">
            <label>Preview <span class="field-hint" style="font-weight:400;">(sample learner — real figures come from the published results when you send)</span></label>
            <div class="sms-preview-box" id="tplPreview"></div>
          </div>
        </div>
        <p class="field-hint">{average}, {level}, {position}, {class_size}, {subjects}, {strengths}, {improvement_areas}, {sitting}, {term} and {academic_year} are filled from published results — choose a <strong>Results sitting</strong> on the Bulk SMS tab when sending.</p>
        <div class="modal-actions">
          <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
          <button class="btn btn-primary" id="saveBtn">Save</button>
        </div>
      `, (root) => {
        const SAMPLE = {
          student_name: 'Amina Wanjiru', name: 'Amina Wanjiru', parent_name: 'Mr. Kamau', class: 'Grade 7 East',
          school_name: st.settings.schoolName || 'Your School', school: st.settings.schoolName || 'Your School',
          average: '72.4', level: 'Meeting Expectation', position: '5', class_size: '42',
          sitting: 'Endterm', term: 'Term 2', academic_year: '2026',
          subjects: 'Mathematics: 78% (ME); English: 65% (ME)', strengths: 'Mathematics (78%)', improvement_areas: 'Kiswahili (51%)'
        };
        const tplBody = root.querySelector('#tplBody');
        const refreshTplPreview = () => {
          const seg = SmsUtil.segments(SmsUtil.render(tplBody.value, SAMPLE));
          root.querySelector('#tplPreview').textContent = SmsUtil.render(tplBody.value, SAMPLE) || 'Type a message to see a preview.';
          root.querySelector('#tplCounter').textContent = `${seg.length} characters (${seg.encoding}) · SMS parts: ${seg.parts || 0}`;
        };
        tplBody.oninput = refreshTplPreview;
        root.querySelectorAll('.sms-placeholder-btn').forEach(btn => btn.onclick = () => {
          const pos = tplBody.selectionStart === undefined ? tplBody.value.length : tplBody.selectionStart;
          tplBody.value = tplBody.value.slice(0, pos) + `{${btn.dataset.ph}}` + tplBody.value.slice(pos);
          tplBody.focus(); refreshTplPreview();
        });
        refreshTplPreview();
        root.querySelector('#cancelBtn').onclick = () => UI.closeModal();
        root.querySelector('#saveBtn').onclick = async () => {
          const name = root.querySelector('#tplName').value.trim();
          const body = root.querySelector('#tplBody').value.trim();
          if (!name || !body) { UI.toast('Name and message are both required'); return; }
          try {
            await SmsStore.saveTemplate(schoolId, { id: existing ? existing.id : null, name, body });
            UI.closeModal(); UI.toast('Template saved'); Views.sms();
          } catch (e) { UI.toast(/duplicate key|unique/i.test(e.message || '') ? 'A template with that name already exists' : 'Could not save: ' + (e.message || e)); }
        };
      });
    }
  }

  // ---------------- Devices ----------------
  async function renderDevices() {
    const devices = await SmsStore.devices(schoolId);
    document.getElementById('smsBody').innerHTML = `
      <div class="card">
        <div class="modal-actions" style="justify-content:flex-start; margin-bottom:12px;">
          <button class="btn btn-primary" id="addDeviceBtn">+ Pair a phone</button>
          ${SmsUtil.GATEWAY_APK_URL ? `<a class="btn btn-ghost" href="${UI.esc(SmsUtil.GATEWAY_APK_URL)}" target="_blank" rel="noopener"><i class="fa-solid fa-download"></i> Download Gateway App (.apk)</a>` : ''}
        </div>
        ${devices.length === 0 ? `<div class="empty"><div class="empty-title">No gateway devices yet</div><p>Pair an Android phone with the "CBE SMS Gateway" app to start sending SMS.</p></div>` : `
          <div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th>Device</th><th>SIM number</th><th>Status</th><th>Last seen</th><th></th></tr></thead>
            <tbody>${devices.map(d => `<tr>
              <td>${UI.esc(d.device_name)}</td>
              <td>${UI.esc(d.phone_number || '—')}</td>
              <td><span class="sms-dot ${SmsUtil.isOnline(d) ? 'online' : d.status}"></span>${SmsUtil.isOnline(d) ? 'Online' : (d.status === 'pending' ? 'Awaiting pairing' : d.status === 'disabled' ? 'Disabled' : 'Offline')}</td>
              <td class="field-hint">${SmsUtil.timeAgo(d.last_seen)}</td>
              <td>
                <button class="btn btn-sm btn-ghost" data-rename="${d.id}">Rename</button>
                ${d.status === 'pending' ? `<button class="btn btn-sm btn-ghost" data-showcode="${d.id}">Show pair code</button>` : `<button class="btn btn-sm btn-ghost" data-repair="${d.id}">Re-pair</button>`}
                ${d.status === 'disabled' ? `<button class="btn btn-sm btn-ghost" data-enable="${d.id}">Enable</button>` : `<button class="btn btn-sm btn-ghost" data-disable="${d.id}">Disable</button>`}
                <button class="btn btn-sm btn-danger" data-remove="${d.id}">Remove</button>
              </td>
            </tr>`).join('')}</tbody>
          </table></div></div>
        `}
        <p class="field-hint" style="margin-top:12px;">Full setup steps (installing the Android app, permissions, pairing) are in <code>SMS_GATEWAY_SETUP.md</code>.</p>
      </div>
      <div class="card" style="margin-top:14px;">
        <h3 style="margin:0 0 6px 0; font-size:15px;">Send a test SMS</h3>
        <p class="field-hint">Check that a paired phone really sends before you message parents. The test goes to the number below through your gateway.</p>
        <div class="form-grid">
          <div class="field"><label>Your phone number</label><input type="text" id="testSmsPhone" placeholder="e.g. 0712345678"></div>
          <div class="field"><label>&nbsp;</label><button class="btn btn-primary" id="testSmsBtn"><i class="fa-solid fa-vial"></i> Send test SMS</button></div>
        </div>
        <p class="field-hint" id="testSmsHint"></p>
      </div>
    `;
    document.getElementById('testSmsBtn').onclick = async () => {
      const phone = SmsUtil.normalizeKenyanPhone(document.getElementById('testSmsPhone').value);
      const hint = document.getElementById('testSmsHint');
      if (!phone) { UI.toast('Enter a valid Kenyan number, e.g. 0712345678'); return; }
      const active = devices.filter(d => d.status !== 'disabled' && d.status !== 'pending');
      if (!active.length) { UI.toast('Pair a phone first — no active gateway device yet'); return; }
      const pick = active.find(SmsUtil.isOnline) || active[0];
      try {
        await SmsStore.createCampaign(schoolId, {
          campaignName: 'Gateway test', source: 'manual',
          message: `Test from ${st.settings.schoolName || 'your school'}: the SMS gateway is working.`,
          recipients: [{ phone, message: `Test from ${st.settings.schoolName || 'your school'}: the SMS gateway is working.` }],
          deviceIds: [pick.id]
        });
        hint.textContent = SmsUtil.isOnline(pick)
          ? `Queued for ${pick.device_name}. It should arrive within a few seconds — check the History tab for its status.`
          : `Queued, but ${pick.device_name} is offline. Open the gateway app on that phone and tap Start Gateway; it will send then.`;
        UI.toast('Test SMS queued');
      } catch (e) { UI.toast('Could not queue the test: ' + (e.message || e)); }
    };
    document.getElementById('addDeviceBtn').onclick = async () => {
      const device = await SmsStore.createDevice(schoolId, 'CBE SMS Gateway');
      showPairCode(device);
    };
    document.querySelectorAll('[data-showcode]').forEach(btn => btn.onclick = () => showPairCode(devices.find(d => d.id === btn.dataset.showcode)));
    document.querySelectorAll('[data-repair]').forEach(btn => btn.onclick = () => UI.confirmAction('Generate a new pairing code? The phone currently paired will need to re-pair and its old token will stop working.', async () => {
      const device = await SmsStore.regeneratePairCode(btn.dataset.repair); showPairCode(device);
    }, { confirmLabel: 'Generate code', confirmClass: 'btn-primary' }));
    document.querySelectorAll('[data-rename]').forEach(btn => btn.onclick = () => {
      const d = devices.find(x => x.id === btn.dataset.rename);
      UI.openModal(`
        <h2>Rename device</h2>
        <div class="form-grid"><div class="field full"><label>Device name</label><input type="text" id="renameInput" value="${UI.esc(d.device_name)}"></div></div>
        <div class="modal-actions"><button class="btn btn-ghost" id="cancelBtn">Cancel</button><button class="btn btn-primary" id="saveBtn">Save</button></div>
      `, (root) => {
        root.querySelector('#cancelBtn').onclick = () => UI.closeModal();
        root.querySelector('#saveBtn').onclick = async () => {
          await SmsStore.renameDevice(d.id, root.querySelector('#renameInput').value.trim() || d.device_name);
          UI.closeModal(); Views.sms();
        };
      });
    });
    document.querySelectorAll('[data-disable]').forEach(btn => btn.onclick = () => UI.confirmAction('Disable this device? It will stop receiving new messages until re-enabled.', async () => {
      await SmsStore.setDeviceStatus(btn.dataset.disable, 'disabled'); Views.sms();
    }));
    document.querySelectorAll('[data-enable]').forEach(btn => btn.onclick = async () => { await SmsStore.setDeviceStatus(btn.dataset.enable, 'offline'); Views.sms(); });
    document.querySelectorAll('[data-remove]').forEach(btn => btn.onclick = () => UI.confirmAction('Remove this device? Its pairing will stop working and it will need to be paired again from scratch.', async () => {
      await SmsStore.removeDevice(btn.dataset.remove); UI.toast('Device removed'); Views.sms();
    }));

    function showPairCode(device) {
      UI.openModal(`
        <h2>Pair "${UI.esc(device.device_name)}"</h2>
        ${SmsUtil.GATEWAY_APK_URL ? `<p class="field-hint">Don't have the app on that phone yet? <a href="${UI.esc(SmsUtil.GATEWAY_APK_URL)}" target="_blank" rel="noopener">Download the CBE SMS Gateway app</a> first.</p>` : ''}
        <p>On the Android phone, open the <strong>CBE SMS Gateway</strong> app and fill in these two things:</p>
        <div class="field full" style="margin-bottom:10px;">
          <label>1. Project URL <span class="field-hint" style="font-weight:400;">(paste under "Project setup" and tap Save)</span></label>
          <div style="display:flex; gap:6px;">
            <input type="text" id="pairProjectUrl" readonly value="${UI.esc(SUPABASE_URL)}" onclick="this.select()">
            <button type="button" class="btn btn-sm" id="copyUrlBtn">Copy</button>
          </div>
        </div>
        <p style="margin-bottom:0;">2. Pairing code <span class="field-hint">(under "Pair this phone")</span>:</p>
        <p style="font-size:32px; font-weight:800; letter-spacing:4px; text-align:center; margin:18px 0;">${UI.esc(device.pair_code)}</p>
        <p class="field-hint">Expires in 15 minutes. The phone needs its own internet connection (Wi-Fi or mobile data) and a Kenyan SIM inserted for sending SMS.</p>
        <div class="modal-actions"><button class="btn btn-primary" id="closeBtn">Done</button></div>
      `, (root) => {
        root.querySelector('#closeBtn').onclick = () => { UI.closeModal(); Views.sms(); };
        root.querySelector('#copyUrlBtn').onclick = async () => {
          try { await navigator.clipboard.writeText(SUPABASE_URL); UI.toast('Project URL copied'); }
          catch (e) { root.querySelector('#pairProjectUrl').select(); UI.toast('Press Ctrl+C to copy'); }
        };
      });
    }
  }

  // ---------------- Settings ----------------
  async function renderSettings() {
    const settings = await SmsStore.settings(schoolId);
    document.getElementById('smsBody').innerHTML = `
      <div class="card">
        <div class="form-grid">
          <div class="field full">
            <label><input type="checkbox" id="setAutoResults" disabled ${settings.auto_results_sms ? 'checked' : ''}> Automatic results SMS after publishing <em class="field-hint">(not connected yet)</em></label>
          </div>
          <div class="field full">
            <label><input type="checkbox" id="setAutoAttendance" disabled ${settings.auto_attendance_sms ? 'checked' : ''}> Automatic SMS when a learner is marked absent <em class="field-hint">(not connected yet)</em></label>
          </div>
          <div class="field full">
            <label><input type="checkbox" id="setAutoFee" disabled ${settings.auto_fee_reminder_sms ? 'checked' : ''}> Automatic fee reminder SMS <em class="field-hint">(not connected yet)</em></label>
          </div>
          <div class="field full">
            <label><input type="checkbox" id="setConfirm" ${settings.require_confirmation ? 'checked' : ''}> Require confirmation before every bulk send</label>
          </div>
          <div class="field"><label>Maximum retry attempts</label><input type="number" id="setMaxRetry" min="1" max="10" value="${settings.max_retry_attempts}"></div>
          <div class="field"><label>Batch size (per gateway poll)</label><input type="number" id="setBatch" min="1" max="50" value="${settings.batch_size}"></div>
          <div class="field"><label>Delay between messages (ms, on the phone)</label><input type="number" id="setDelay" min="0" step="500" value="${settings.delay_between_ms}"></div>
        </div>
        <div class="modal-actions" style="justify-content:flex-start;">
          <button class="btn btn-primary" id="saveSettingsBtn">Save settings</button>
        </div>
        <p class="field-hint">The three "Automatic" options are greyed out because nothing sends automatically yet — send from the Bulk SMS tab. Batch size, delay and retry limit above <strong>do</strong> take effect: the phone reads them every time it checks for messages (a re-built gateway app is needed for the delay).</p>
      </div>
    `;
    document.getElementById('saveSettingsBtn').onclick = async () => {
      try {
        await SmsStore.saveSettings(schoolId, {
          require_confirmation: document.getElementById('setConfirm').checked,
          max_retry_attempts: Number(document.getElementById('setMaxRetry').value) || 3,
          batch_size: Number(document.getElementById('setBatch').value) || 10,
          delay_between_ms: Number(document.getElementById('setDelay').value) || 2000
        });
        UI.toast('Settings saved');
      } catch (e) { UI.toast('Could not save: ' + (e.message || e)); }
    };
  }
};
