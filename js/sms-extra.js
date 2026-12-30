/* ============================================================
   Copyright (c) 2026 B~CBE Analytics. All rights reserved.

   sms-extra.js — the remaining "Communication modules" of the SMS
   section: Recipients, Scheduled SMS, Delivery Reports, SMS Credits,
   Academic Alerts and Announcements. Each is drawn into #smsBody by
   Views.sms() (js/sms.js). Needs sql/040_sms_extra_modules.sql.

   Messages are always queued through SmsStore.createCampaign, so the
   existing gateway phones send them exactly like a Bulk SMS campaign.
   ============================================================ */

const SmsExtra = {
  money(n) { return 'KES ' + (Number(n) || 0).toLocaleString('en-KE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); },
  when(iso) { return iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—'; },
  body() { return document.getElementById('smsBody'); },
  refresh() { Views.sms(); },

  // Phones a campaign may be handed to (paired devices), same rule as Bulk SMS.
  async deviceIds(schoolId) {
    const devices = await SmsStore.devices(schoolId);
    return devices.filter(d => d.status === 'online' || d.status === 'offline').map(d => d.id);
  },

  // "Send later" field shared by Announcements and Academic Alerts.
  scheduleField(id) {
    return `<div class="field">
      <label>Send at (optional)</label>
      <input type="datetime-local" id="${id}">
      <p class="field-hint" style="margin-top:2px;">Leave empty to send now. A scheduled message is only picked up by the gateway phone after this time.</p>
    </div>`;
  },
  readSchedule(id) {
    const el = document.getElementById(id);
    if (!el || !el.value) return { ok: true, iso: null };
    const d = new Date(el.value);
    if (isNaN(d.getTime())) return { ok: false, msg: 'That send time is not valid' };
    if (d.getTime() < Date.now() + 60 * 1000) return { ok: false, msg: 'Pick a send time at least a minute from now, or clear it to send now' };
    return { ok: true, iso: d.toISOString() };
  },

  async contacts(schoolId) {
    const { data, error } = await supabase.from('sms_contacts').select('*').eq('school_id', schoolId).order('group_name').order('name');
    Store._throwIfError('contacts', error);
    return data || [];
  },

  statusPill(valid, hasPhone) {
    if (!hasPhone) return '<span class="status-pill status-none">Missing</span>';
    return valid ? '<span class="status-pill status-complete">Valid</span>' : '<span class="status-pill status-progress">Invalid</span>';
  },

  /* ======================= RECIPIENTS ======================= */
  async recipients({ schoolId, st }) {
    const contacts = await this.contacts(schoolId);
    const state = { q: '', klass: '', status: '', shown: 50 };
    const classes = [...new Set(st.students.map(s => s.klass))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const info = (s) => { const n = SmsUtil.normalizeKenyanPhone(s.parentPhone); return { n, has: !!(s.parentPhone || '').trim() }; };

    const rows = () => st.students.map(s => ({ s, ...info(s) })).filter(r => {
      if (state.klass && r.s.klass !== state.klass) return false;
      if (state.status === 'valid' && !r.n) return false;
      if (state.status === 'missing' && r.has) return false;
      if (state.status === 'invalid' && (!r.has || r.n)) return false;
      const q = state.q.trim().toLowerCase();
      return !q || [r.s.name, r.s.admissionNo, r.s.parentName, r.s.parentPhone, r.s.klass].some(x => (x || '').toLowerCase().includes(q));
    });

    const all = st.students.map(s => ({ s, ...info(s) }));
    const valid = all.filter(r => r.n).length, missing = all.filter(r => !r.has).length, invalid = all.length - valid - missing;

    const draw = () => {
      const list = rows();
      const view = list.slice(0, state.shown);
      document.getElementById('recTable').innerHTML = list.length === 0
        ? `<div class="empty"><div class="empty-title">No contacts match</div><p>Try a different search or filter.</p></div>`
        : `<div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th>Learner</th><th>Class</th><th>Parent / guardian</th><th>Phone</th><th>Status</th><th></th></tr></thead>
            <tbody>${view.map(r => `<tr>
              <td>${UI.esc(r.s.name)}<div class="field-hint">${UI.esc(r.s.admissionNo || '')}</div></td>
              <td>${UI.esc(r.s.klass)}</td>
              <td>${UI.esc(r.s.parentName) || '—'}</td>
              <td>${UI.esc(r.n || r.s.parentPhone) || '—'}</td>
              <td>${SmsExtra.statusPill(!!r.n, r.has)}</td>
              <td><button class="btn btn-sm btn-ghost" data-edit="${r.s.id}">Edit</button></td>
            </tr>`).join('')}</tbody></table></div></div>
          <p class="field-hint" style="margin-top:8px;">Showing ${view.length} of ${list.length}. ${list.length > view.length ? '<button class="btn btn-sm btn-ghost" id="recMore">Show more</button>' : ''}</p>`;
      const more = document.getElementById('recMore');
      if (more) more.onclick = () => { state.shown += 100; draw(); };
      document.querySelectorAll('#recTable [data-edit]').forEach(b => b.onclick = () => editParent(b.dataset.edit));
    };

    const editParent = (id) => {
      const stu = st.students.find(x => x.id === id);
      if (!stu) return;
      UI.openModal(`
        <h2>Parent contact — ${UI.esc(stu.name)}</h2>
        <div class="form-grid">
          <div class="field full"><label>Parent / guardian name</label><input id="rc_name" value="${UI.esc(stu.parentName)}"></div>
          <div class="field full"><label>Phone number</label><input id="rc_phone" value="${UI.esc(stu.parentPhone)}" placeholder="0712345678">
            <p class="field-hint" id="rc_hint" style="margin-top:2px;"></p></div>
        </div>
        <div class="modal-actions"><button class="btn btn-ghost" id="rc_cancel">Cancel</button><button class="btn btn-primary" id="rc_save">Save</button></div>
      `, (root) => {
        const hint = root.querySelector('#rc_hint'), phone = root.querySelector('#rc_phone');
        const check = () => {
          const v = phone.value.trim();
          hint.textContent = !v ? 'No number — this learner will be skipped when sending.' : SmsUtil.normalizeKenyanPhone(v) ? 'Will be sent to ' + SmsUtil.normalizeKenyanPhone(v) : 'Not a valid Kenyan mobile number.';
        };
        phone.oninput = check; check();
        root.querySelector('#rc_cancel').onclick = () => UI.closeModal();
        root.querySelector('#rc_save').onclick = async () => {
          try {
            await Store.updateStudent(id, { parentName: root.querySelector('#rc_name').value, parentPhone: phone.value });
            UI.closeModal(); UI.toast('Contact saved'); SmsExtra.refresh();
          } catch (e) { UI.toast('Could not save: ' + e.message); }
        };
      });
    };

    const addContact = () => UI.openModal(`
      <h2>Add a contact</h2>
      <div class="form-grid">
        <div class="field full"><label>Name</label><input id="ct_name" placeholder="e.g. Mr. Kamau (PTA chair)"></div>
        <div class="field"><label>Phone</label><input id="ct_phone" placeholder="0712345678"></div>
        <div class="field"><label>Group</label><input id="ct_group" value="General" list="ct_groups">
          <datalist id="ct_groups">${[...new Set(contacts.map(c => c.group_name))].map(g => `<option value="${UI.esc(g)}">`).join('')}<option value="Staff"><option value="Board / BOM"><option value="PTA"></datalist></div>
      </div>
      <div class="modal-actions"><button class="btn btn-ghost" id="ct_cancel">Cancel</button><button class="btn btn-primary" id="ct_save">Add contact</button></div>
    `, (root) => {
      root.querySelector('#ct_cancel').onclick = () => UI.closeModal();
      root.querySelector('#ct_save').onclick = async () => {
        const name = root.querySelector('#ct_name').value.trim();
        const phone = SmsUtil.normalizeKenyanPhone(root.querySelector('#ct_phone').value);
        const group = root.querySelector('#ct_group').value.trim() || 'General';
        if (!name) { UI.toast('Enter a name'); return; }
        if (!phone) { UI.toast('That is not a valid Kenyan mobile number'); return; }
        const { error } = await supabase.from('sms_contacts').insert({ school_id: schoolId, name, phone, group_name: group, created_by: Auth.currentUser().id });
        if (error) { UI.toast(error.code === '23505' ? 'That number is already in your contacts' : 'Could not add: ' + error.message); return; }
        UI.closeModal(); UI.toast('Contact added'); SmsExtra.refresh();
      };
    });

    this.body().innerHTML = `
      <div class="grid grid-4 section-block">
        <div class="card stat-card grad-indigo"><p class="stat-label">Learners</p><p class="stat-value">${all.length}</p><p class="stat-sub">with a parent record</p></div>
        <div class="card stat-card grad-success"><p class="stat-label">Valid numbers</p><p class="stat-value">${valid}</p><p class="stat-sub">ready to receive SMS</p></div>
        <div class="card stat-card grad-danger"><p class="stat-label">Missing / invalid</p><p class="stat-value">${missing + invalid}</p><p class="stat-sub">${missing} missing · ${invalid} invalid</p></div>
        <div class="card stat-card grad-teal"><p class="stat-label">Other contacts</p><p class="stat-value">${contacts.length}</p><p class="stat-sub">staff, board, PTA…</p></div>
      </div>
      <div class="card section-block">
        <div class="card-head" style="display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:space-between;">
          <h3 style="margin:0;">Parent contacts</h3>
          <div style="display:flex; flex-wrap:wrap; gap:8px;">
            <input type="text" id="recSearch" placeholder="Search name, admission no, phone…" style="min-width:220px;">
            <select id="recClass"><option value="">All classes</option>${classes.map(c => `<option>${UI.esc(c)}</option>`).join('')}</select>
            <select id="recStatus"><option value="">All numbers</option><option value="valid">Valid</option><option value="invalid">Invalid</option><option value="missing">Missing</option></select>
            <button class="btn btn-sm" id="recCsv"><i class="fa-solid fa-download"></i> CSV</button>
          </div>
        </div>
        <p class="field-hint">Fix wrong or missing numbers here before sending — invalid numbers are skipped, and failed numbers hurt the SIM's reputation.</p>
        <div id="recTable"></div>
      </div>
      <div class="card">
        <div class="card-head" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <h3 style="margin:0;">Other contacts</h3>
          <button class="btn btn-sm btn-primary" id="ctAdd"><i class="fa-solid fa-plus"></i> Add contact</button>
        </div>
        ${contacts.length === 0 ? '<div class="empty"><div class="empty-title">No other contacts yet</div><p>Add teachers, the board or PTA, then message them from Announcements.</p></div>' : `
          <div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th>Name</th><th>Phone</th><th>Group</th><th></th></tr></thead>
            <tbody>${contacts.map(c => `<tr><td>${UI.esc(c.name)}</td><td>${UI.esc(c.phone)}</td><td>${UI.esc(c.group_name)}</td>
              <td><button class="btn btn-sm btn-danger" data-delct="${c.id}">Remove</button></td></tr>`).join('')}</tbody></table></div></div>`}
      </div>`;

    const bind = (id, key, ev) => { document.getElementById(id)[ev] = (e) => { state[key] = e.target.value; state.shown = 50; draw(); }; };
    bind('recSearch', 'q', 'oninput'); bind('recClass', 'klass', 'onchange'); bind('recStatus', 'status', 'onchange');
    document.getElementById('recCsv').onclick = () => {
      const list = rows();
      if (!list.length) { UI.toast('Nothing to download'); return; }
      UI.downloadCSV('parent-contacts', ['Learner', 'Admission No.', 'Class', 'Parent name', 'Phone', 'Status'],
        list.map(r => [r.s.name, r.s.admissionNo, r.s.klass, r.s.parentName, r.n || r.s.parentPhone, !r.has ? 'Missing' : r.n ? 'Valid' : 'Invalid']));
    };
    document.getElementById('ctAdd').onclick = addContact;
    document.querySelectorAll('[data-delct]').forEach(b => b.onclick = () => UI.confirmAction('Remove this contact?', async () => {
      const { error } = await supabase.from('sms_contacts').delete().eq('id', b.dataset.delct);
      if (error) { UI.toast('Could not remove: ' + error.message); return; }
      UI.toast('Contact removed'); SmsExtra.refresh();
    }));
    draw();
  },

  /* ======================= SCHEDULED SMS ======================= */
  async scheduled({ schoolId }) {
    const { data, error } = await supabase.from('sms_campaigns').select('*').eq('school_id', schoolId)
      .not('scheduled_at', 'is', null).order('scheduled_at', { ascending: true }).limit(200);
    Store._throwIfError('scheduled', error);
    const camps = data || [];
    const now = Date.now();
    const upcoming = camps.filter(c => c.status !== 'cancelled' && c.pending_count > 0 && new Date(c.scheduled_at).getTime() > now);
    const past = camps.filter(c => !upcoming.includes(c)).reverse();
    const localInput = (iso) => { const d = new Date(iso); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };

    const row = (c, isUp) => `<tr>
      <td>${UI.esc(c.campaign_name)}<div class="field-hint">${UI.esc(c.message.slice(0, 70))}${c.message.length > 70 ? '…' : ''}</div></td>
      <td>${SmsExtra.when(c.scheduled_at)}</td>
      <td>${c.total_recipients}</td>
      <td>${isUp ? '<span class="status-pill status-progress">Scheduled</span>' : `<span class="status-pill ${c.status === 'completed' ? 'status-complete' : 'status-none'}">${UI.esc(c.status.replace(/_/g, ' '))}</span>`}</td>
      <td>${isUp ? `<button class="btn btn-sm btn-ghost" data-now="${c.id}">Send now</button>
        <button class="btn btn-sm btn-ghost" data-resched="${c.id}" data-at="${c.scheduled_at}">Change time</button>
        <button class="btn btn-sm btn-danger" data-cancel="${c.id}">Cancel</button>` : ''}</td></tr>`;
    const table = (list, isUp) => `<div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
      <thead><tr><th>Campaign</th><th>Send time</th><th>Recipients</th><th>Status</th><th></th></tr></thead>
      <tbody>${list.map(c => row(c, isUp)).join('')}</tbody></table></div></div>`;

    this.body().innerHTML = `
      <div class="card section-block">
        <div class="card-head" style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;">
          <h3 style="margin:0;">Upcoming scheduled SMS (${upcoming.length})</h3>
          <button class="btn btn-sm btn-primary" id="schNew"><i class="fa-solid fa-calendar-plus"></i> Schedule a message</button>
        </div>
        <p class="field-hint">The gateway phone must be online (app running) at the send time. Scheduled messages wait in the queue until then; nothing is lost if the phone is offline — they go out when it reconnects.</p>
        ${upcoming.length ? table(upcoming, true) : '<div class="empty"><div class="empty-title">Nothing scheduled</div><p>Use <strong>Send at</strong> on Bulk SMS, Announcements or Academic Alerts to schedule one.</p></div>'}
      </div>
      ${past.length ? `<div class="card"><h3 style="margin-top:0;">Earlier scheduled messages</h3>${table(past.slice(0, 30), false)}</div>` : ''}`;

    document.getElementById('schNew').onclick = () => { SmsUI.tab = 'announce'; SmsExtra.refresh(); };
    const reschedule = async (id, iso, okMsg) => {
      const { error: e } = await supabase.rpc('sms_reschedule_campaign', { p_campaign_id: id, p_when: iso });
      if (e) { UI.toast('Could not update: ' + e.message); return; }
      UI.toast(okMsg); SmsExtra.refresh();
    };
    document.querySelectorAll('[data-now]').forEach(b => b.onclick = () => UI.confirmAction('Send this campaign now instead of waiting?', () => reschedule(b.dataset.now, null, 'Queued to send now')));
    document.querySelectorAll('[data-cancel]').forEach(b => b.onclick = () => UI.confirmAction('Cancel this scheduled campaign? Nothing will be sent.', async () => {
      try { await SmsStore.cancelCampaign(b.dataset.cancel); UI.toast('Cancelled'); SmsExtra.refresh(); } catch (e) { UI.toast(e.message); }
    }));
    document.querySelectorAll('[data-resched]').forEach(b => b.onclick = () => UI.openModal(`
      <h2>Change send time</h2>
      <div class="form-grid"><div class="field full"><label>New send time</label><input type="datetime-local" id="rs_at" value="${localInput(b.dataset.at)}"></div></div>
      <div class="modal-actions"><button class="btn btn-ghost" id="rs_c">Cancel</button><button class="btn btn-primary" id="rs_s">Save</button></div>
    `, (root) => {
      root.querySelector('#rs_c').onclick = () => UI.closeModal();
      root.querySelector('#rs_s').onclick = async () => {
        const d = new Date(root.querySelector('#rs_at').value);
        if (isNaN(d.getTime()) || d.getTime() < Date.now() + 60000) { UI.toast('Pick a time at least a minute from now'); return; }
        UI.closeModal(); await reschedule(b.dataset.resched, d.toISOString(), 'Send time updated');
      };
    }));
  },

  /* ======================= DELIVERY REPORTS ======================= */
  _reportDays: 30,
  async reports({ schoolId }) {
    const days = this._reportDays;
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const [{ data: rows, error }, campaigns] = await Promise.all([
      Store._fetchAllRows((f, t) => supabase.from('sms_queue').select('id,campaign_id,status,created_at,sent_at,error_message,phone_number')
        .eq('school_id', schoolId).gte('created_at', since).order('created_at', { ascending: false }).range(f, t)),
      SmsStore.campaigns(schoolId, 200)
    ]);
    Store._throwIfError('delivery report', error);
    const q = rows || [];
    const count = (s) => q.filter(r => r.status === s).length;
    const sent = count('sent'), failed = count('failed'), pending = q.filter(r => r.status === 'pending' || r.status === 'sending').length;
    const rate = (sent + failed) ? Math.round((sent / (sent + failed)) * 100) : null;

    const byDay = new Map();
    q.forEach(r => {
      const d = new Date(r.created_at).toISOString().slice(0, 10);
      if (!byDay.has(d)) byDay.set(d, { sent: 0, failed: 0, other: 0 });
      const b = byDay.get(d);
      if (r.status === 'sent') b.sent++; else if (r.status === 'failed') b.failed++; else b.other++;
    });
    const dayList = [...byDay.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 14);
    const maxDay = Math.max(1, ...dayList.map(([, b]) => b.sent + b.failed + b.other));

    const names = new Map(campaigns.map(c => [c.id, c.campaign_name]));
    const byCamp = new Map();
    q.forEach(r => {
      if (!byCamp.has(r.campaign_id)) byCamp.set(r.campaign_id, { sent: 0, failed: 0, pending: 0, total: 0 });
      const b = byCamp.get(r.campaign_id); b.total++;
      if (r.status === 'sent') b.sent++; else if (r.status === 'failed') b.failed++; else if (r.status === 'pending' || r.status === 'sending') b.pending++;
    });
    const reasons = new Map();
    q.filter(r => r.status === 'failed').forEach(r => { const k = (r.error_message || 'Unknown error').slice(0, 120); reasons.set(k, (reasons.get(k) || 0) + 1); });

    this.body().innerHTML = `
      <div class="card section-block">
        <div style="display:flex; flex-wrap:wrap; gap:10px; justify-content:space-between; align-items:center;">
          <h3 style="margin:0;">Delivery report</h3>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <select id="repDays">${[7, 30, 90, 180].map(d => `<option value="${d}" ${d === days ? 'selected' : ''}>Last ${d} days</option>`).join('')}</select>
            <button class="btn btn-sm" id="repCsv"><i class="fa-solid fa-download"></i> Download CSV</button>
          </div>
        </div>
        <p class="field-hint">"Sent" means the gateway phone handed the message to the network. Networks don't send delivery receipts back to this system, so a sent message to a switched-off or wrong phone still counts as sent.</p>
      </div>
      <div class="grid grid-4 section-block">
        <div class="card stat-card grad-indigo"><p class="stat-label">Messages</p><p class="stat-value">${q.length}</p><p class="stat-sub">last ${days} days</p></div>
        <div class="card stat-card grad-success"><p class="stat-label">Sent</p><p class="stat-value">${sent}</p><p class="stat-sub">${rate === null ? 'no finished messages yet' : rate + '% success rate'}</p></div>
        <div class="card stat-card grad-danger"><p class="stat-label">Failed</p><p class="stat-value">${failed}</p><p class="stat-sub">after all retries</p></div>
        <div class="card stat-card grad-warning"><p class="stat-label">Waiting</p><p class="stat-value">${pending}</p><p class="stat-sub">pending / sending</p></div>
      </div>
      <div class="card section-block">
        <h3 style="margin-top:0;">By day (latest 14 days with activity)</h3>
        ${dayList.length === 0 ? '<div class="empty"><div class="empty-title">No messages in this period</div></div>' : dayList.map(([d, b]) => {
          const tot = b.sent + b.failed + b.other;
          return `<div style="display:flex; align-items:center; gap:10px; margin:6px 0; font-size:13px;">
            <span style="width:86px; color:var(--ink-soft);">${new Date(d).toLocaleDateString([], { day: 'numeric', month: 'short' })}</span>
            <div style="flex:1; display:flex; height:16px; border-radius:6px; overflow:hidden; background:var(--paper-line-soft); max-width:${Math.max(12, Math.round((tot / maxDay) * 100))}%;">
              <div style="width:${(b.sent / tot) * 100}%; background:#10B981;"></div>
              <div style="width:${(b.failed / tot) * 100}%; background:#EF4444;"></div>
              <div style="width:${(b.other / tot) * 100}%; background:#F59E0B;"></div>
            </div>
            <span style="min-width:150px;">${b.sent} sent · ${b.failed} failed${b.other ? ' · ' + b.other + ' waiting' : ''}</span></div>`;
        }).join('')}
      </div>
      <div class="card section-block">
        <h3 style="margin-top:0;">By campaign</h3>
        ${byCamp.size === 0 ? '<div class="empty"><div class="empty-title">No campaigns in this period</div></div>' : `<div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
          <thead><tr><th>Campaign</th><th>Total</th><th>Sent</th><th>Failed</th><th>Waiting</th><th>Success</th></tr></thead>
          <tbody>${[...byCamp.entries()].sort((a, b) => b[1].total - a[1].total).map(([id, b]) => `<tr>
            <td>${UI.esc(names.get(id) || 'Campaign')}</td><td>${b.total}</td><td>${b.sent}</td><td>${b.failed}</td><td>${b.pending}</td>
            <td>${(b.sent + b.failed) ? Math.round((b.sent / (b.sent + b.failed)) * 100) + '%' : '—'}</td></tr>`).join('')}</tbody></table></div></div>`}
      </div>
      <div class="card">
        <h3 style="margin-top:0;">Why messages failed</h3>
        ${reasons.size === 0 ? '<p class="field-hint">No failures in this period.</p>' : `<div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
          <thead><tr><th>Reason</th><th>Messages</th></tr></thead>
          <tbody>${[...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([k, n]) => `<tr><td>${UI.esc(k)}</td><td>${n}</td></tr>`).join('')}</tbody></table></div></div>`}
      </div>`;

    document.getElementById('repDays').onchange = (e) => { SmsExtra._reportDays = Number(e.target.value); SmsExtra.refresh(); };
    document.getElementById('repCsv').onclick = () => {
      if (!q.length) { UI.toast('Nothing to download'); return; }
      UI.downloadCSV(`sms-delivery-report-${days}d`, ['Campaign', 'Phone', 'Status', 'Queued at', 'Sent at', 'Error'],
        q.map(r => [names.get(r.campaign_id) || '', r.phone_number, r.status, r.created_at, r.sent_at || '', r.error_message || '']));
    };
  },

  /* ======================= SMS CREDITS ======================= */
  async credits({ schoolId }) {
    const [settings, topupRes, sentRes] = await Promise.all([
      SmsStore.settings(schoolId),
      supabase.from('sms_credit_topups').select('*').eq('school_id', schoolId).order('created_at', { ascending: false }),
      Store._fetchAllRows((f, t) => supabase.from('sms_queue').select('message,sent_at,created_at').eq('school_id', schoolId).eq('status', 'sent').order('created_at', { ascending: false }).range(f, t))
    ]);
    Store._throwIfError('credits', topupRes.error); Store._throwIfError('credits', sentRes.error);
    const topups = topupRes.data || [];
    const cost = Number(settings.cost_per_sms ?? 1);
    const alertAt = Number(settings.credit_alert_kes ?? 200);

    const months = new Map();
    let totalParts = 0;
    (sentRes.data || []).forEach(r => {
      const parts = Math.max(1, SmsUtil.segments(r.message).parts);
      totalParts += parts;
      const d = new Date(r.sent_at || r.created_at);
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      if (!months.has(k)) months.set(k, { msgs: 0, parts: 0 });
      const m = months.get(k); m.msgs++; m.parts += parts;
    });
    const spent = totalParts * cost;
    const topped = topups.reduce((a, t) => a + Number(t.amount_kes), 0);
    const balance = topped - spent;
    const thisKey = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
    const thisMonth = months.get(thisKey) || { msgs: 0, parts: 0 };
    const low = topped > 0 && balance <= alertAt;

    this.body().innerHTML = `
      ${low ? `<div class="card section-block" style="border-left:4px solid var(--ledger-red);"><strong style="color:var(--ledger-red);"><i class="fa-solid fa-triangle-exclamation"></i> Low airtime/bundle balance</strong> — about ${this.money(Math.max(0, balance))} left (alert level ${this.money(alertAt)}). Top up the gateway SIM(s) before a big campaign.</div>` : ''}
      <div class="grid grid-4 section-block">
        <div class="card stat-card grad-indigo"><p class="stat-label">Topped up</p><p class="stat-value" style="font-size:22px;">${this.money(topped)}</p><p class="stat-sub">${topups.length} top-up${topups.length === 1 ? '' : 's'} recorded</p></div>
        <div class="card stat-card grad-slate"><p class="stat-label">Estimated spent</p><p class="stat-value" style="font-size:22px;">${this.money(spent)}</p><p class="stat-sub">${totalParts} SMS part${totalParts === 1 ? '' : 's'} × ${this.money(cost)}</p></div>
        <div class="card stat-card ${balance < 0 ? 'grad-danger' : 'grad-success'}"><p class="stat-label">Estimated balance</p><p class="stat-value" style="font-size:22px;">${this.money(balance)}</p><p class="stat-sub">top-ups minus spend</p></div>
        <div class="card stat-card grad-teal"><p class="stat-label">This month</p><p class="stat-value" style="font-size:22px;">${this.money(thisMonth.parts * cost)}</p><p class="stat-sub">${thisMonth.msgs} messages · ${thisMonth.parts} parts</p></div>
      </div>
      <div class="grid grid-2 section-block">
        <div class="card">
          <h3 style="margin-top:0;">Cost settings</h3>
          <div class="form-grid">
            <div class="field"><label>Cost per SMS part (KES)</label><input type="number" id="cr_cost" step="0.05" min="0" value="${cost}"></div>
            <div class="field"><label>Warn me when balance falls to (KES)</label><input type="number" id="cr_alert" step="10" min="0" value="${alertAt}"></div>
          </div>
          <button class="btn btn-primary" id="cr_save" style="margin-top:10px;">Save</button>
          <p class="field-hint" style="margin-top:8px;">Your messages go out on the gateway phones' own SIM cards, so there are no "credits" to buy from this system. This page estimates what the SIMs are spending: each sent message part costs the amount above. Check the rate for your airtime or SMS bundle. A message over 160 characters (70 with emoji or special characters) counts as several parts. Failed messages aren't counted.</p>
        </div>
        <div class="card">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <h3 style="margin:0;">Airtime / bundle top-ups</h3>
            <button class="btn btn-sm btn-primary" id="cr_add"><i class="fa-solid fa-plus"></i> Record top-up</button>
          </div>
          ${topups.length === 0 ? '<p class="field-hint">Record each time you load airtime or an SMS bundle on a gateway SIM so the balance above is meaningful.</p>' : `<div class="ledger" style="margin-top:8px;"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th>Date</th><th>Amount</th><th>Note</th><th></th></tr></thead>
            <tbody>${topups.slice(0, 15).map(t => `<tr><td>${SmsExtra.when(t.created_at)}</td><td>${SmsExtra.money(t.amount_kes)}</td><td>${UI.esc(t.note)}</td>
              <td><button class="btn btn-sm btn-danger" data-deltop="${t.id}">Delete</button></td></tr>`).join('')}</tbody></table></div></div>`}
        </div>
      </div>
      <div class="card">
        <h3 style="margin-top:0;">Spend by month</h3>
        ${months.size === 0 ? '<p class="field-hint">No sent messages yet.</p>' : `<div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
          <thead><tr><th>Month</th><th>Messages sent</th><th>SMS parts</th><th>Estimated cost</th></tr></thead>
          <tbody>${[...months.entries()].sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12).map(([k, m]) => `<tr>
            <td>${new Date(k + '-01').toLocaleDateString([], { month: 'long', year: 'numeric' })}</td><td>${m.msgs}</td><td>${m.parts}</td><td>${SmsExtra.money(m.parts * cost)}</td></tr>`).join('')}</tbody></table></div></div>`}
      </div>`;

    document.getElementById('cr_save').onclick = async () => {
      try {
        await SmsStore.saveSettings(schoolId, { cost_per_sms: Math.max(0, Number(document.getElementById('cr_cost').value) || 0), credit_alert_kes: Math.max(0, Number(document.getElementById('cr_alert').value) || 0) });
        UI.toast('Saved'); SmsExtra.refresh();
      } catch (e) { UI.toast('Could not save: ' + e.message); }
    };
    document.getElementById('cr_add').onclick = () => UI.openModal(`
      <h2>Record a top-up</h2>
      <div class="form-grid">
        <div class="field"><label>Amount (KES)</label><input type="number" id="tp_amt" min="1" step="1" placeholder="500"></div>
        <div class="field"><label>Note (optional)</label><input id="tp_note" placeholder="e.g. Safaricom SMS bundle, phone 1"></div>
      </div>
      <div class="modal-actions"><button class="btn btn-ghost" id="tp_c">Cancel</button><button class="btn btn-primary" id="tp_s">Save</button></div>
    `, (root) => {
      root.querySelector('#tp_c').onclick = () => UI.closeModal();
      root.querySelector('#tp_s').onclick = async () => {
        const amt = Number(root.querySelector('#tp_amt').value);
        if (!(amt > 0)) { UI.toast('Enter an amount'); return; }
        const { error } = await supabase.from('sms_credit_topups').insert({ school_id: schoolId, amount_kes: amt, note: root.querySelector('#tp_note').value.trim(), created_by: Auth.currentUser().id });
        if (error) { UI.toast('Could not save: ' + error.message); return; }
        UI.closeModal(); UI.toast('Top-up recorded'); SmsExtra.refresh();
      };
    });
    document.querySelectorAll('[data-deltop]').forEach(b => b.onclick = () => UI.confirmAction('Delete this top-up record?', async () => {
      const { error } = await supabase.from('sms_credit_topups').delete().eq('id', b.dataset.deltop);
      if (error) { UI.toast(error.message); return; }
      UI.toast('Deleted'); SmsExtra.refresh();
    }));
  },

  /* ======================= ACADEMIC ALERTS ======================= */
  _alertDraft: { sitting: '', klass: '', threshold: 50, dropOn: false, drop: 10, message: 'Dear {parent_name}, {student_name} ({class}) scored an average of {average}% ({level}) in {sitting} {term} {academic_year}. Subjects needing support: {weak_subjects}. Please follow up with the class teacher. - {school_name}' },
  async alerts({ schoolId, st }) {
    const D = this._alertDraft;
    const TERM_ORDER = { 'Term 1': 1, 'Term 2': 2, 'Term 3': 3 };
    const sittingMap = new Map();
    st.exams.forEach(e => { const k = `${e.type}||${e.term}||${e.year}`; if (!sittingMap.has(k)) sittingMap.set(k, { key: k, type: e.type, term: e.term, year: Number(e.year) }); });
    const sittings = [...sittingMap.values()].sort((a, b) => (b.year - a.year) || ((TERM_ORDER[b.term] || 0) - (TERM_ORDER[a.term] || 0)) || a.type.localeCompare(b.type));
    if (!sittings.length) {
      this.body().innerHTML = `<div class="card"><div class="empty"><div class="empty-title">No exams yet</div><p>Academic alerts are built from recorded marks. Enter results first, then come back here.</p></div></div>`;
      return;
    }
    if (!D.sitting || !sittingMap.has(D.sitting)) D.sitting = sittings[0].key;
    const classes = [...new Set(st.students.map(s => s.klass))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const bands = st.settings.gradingBands || [];

    // average of one learner in one sitting (their current class's exams)
    const avgFor = (stu, sit) => {
      const pcts = [], subj = [];
      st.exams.filter(e => e.type === sit.type && e.term === sit.term && Number(e.year) === sit.year && klassKey(e.klass) === klassKey(stu.klass)).forEach(e => {
        const r = st.results.find(x => x.examId === e.id && x.studentId === stu.id);
        if (!r) return;
        const p = Grading.percent(r.marks, e.totalMarks);
        if (p === null) return;
        pcts.push(p);
        const name = (st.subjects.find(s => s.id === e.subjectId) || {}).name;
        if (name) subj.push({ name, pct: p });
      });
      return { avg: Grading.average(pcts), subj };
    };
    const previousOf = (sit) => {
      const list = sittings.filter(s => s.type === sit.type && ((s.year * 10 + (TERM_ORDER[s.term] || 0)) < (sit.year * 10 + (TERM_ORDER[sit.term] || 0))));
      return list.sort((a, b) => (b.year * 10 + (TERM_ORDER[b.term] || 0)) - (a.year * 10 + (TERM_ORDER[a.term] || 0)))[0] || null;
    };

    const compute = () => {
      const sit = sittingMap.get(D.sitting);
      const prev = D.dropOn ? previousOf(sit) : null;
      const out = [];
      st.students.filter(s => !D.klass || s.klass === D.klass).forEach(stu => {
        const cur = avgFor(stu, sit);
        if (cur.avg === null) return;
        const reasons = [];
        if (cur.avg < D.threshold) reasons.push(`below ${D.threshold}%`);
        let dropBy = null;
        if (prev) {
          const before = avgFor(stu, prev);
          if (before.avg !== null && before.avg - cur.avg >= D.drop) { dropBy = before.avg - cur.avg; reasons.push(`down ${dropBy.toFixed(1)} pts`); }
        }
        if (!reasons.length) return;
        const band = Grading.levelForMarks(cur.avg, 100, bands);
        const weak = [...cur.subj].sort((a, b) => a.pct - b.pct).filter(x => x.pct < D.threshold).slice(0, 3).map(x => x.name);
        const phone = SmsUtil.normalizeKenyanPhone(stu.parentPhone);
        out.push({ stu, avg: cur.avg, level: band ? (band.code || band.label || '') : '', weak, reasons, phone, sit });
      });
      return out.sort((a, b) => a.avg - b.avg);
    };
    const render = (r) => SmsUtil.render(D.message, {
      parent_name: r.stu.parentName || 'Parent', student_name: r.stu.name, name: r.stu.name, class: r.stu.klass,
      average: r.avg.toFixed(1), level: r.level, sitting: r.sit.type, term: r.sit.term, academic_year: r.sit.year,
      school_name: st.settings.schoolName || '', school: st.settings.schoolName || '',
      weak_subjects: r.weak.length ? r.weak.join(', ') : 'see report card'
    });

    this.body().innerHTML = `
      <div class="card section-block">
        <h3 style="margin-top:0;">Academic alerts</h3>
        <p class="field-hint">Find learners who need support and message their parents in one go. Choose the exams, the rule and the wording, review the list, then send.</p>
        <div class="form-grid">
          <div class="field"><label>Exam sitting</label><select id="al_sit">${sittings.map(s => `<option value="${UI.esc(s.key)}" ${s.key === D.sitting ? 'selected' : ''}>${UI.esc(s.type)} · ${UI.esc(s.term)} ${s.year}</option>`).join('')}</select></div>
          <div class="field"><label>Class</label><select id="al_class"><option value="">All classes</option>${classes.map(c => `<option ${c === D.klass ? 'selected' : ''}>${UI.esc(c)}</option>`).join('')}</select></div>
          <div class="field"><label>Alert when average is below (%)</label><input type="number" id="al_thr" min="1" max="100" value="${D.threshold}"></div>
          <div class="field"><label style="display:flex; gap:8px; align-items:center;"><input type="checkbox" id="al_dropOn" ${D.dropOn ? 'checked' : ''}> Also alert if average fell by at least</label>
            <input type="number" id="al_drop" min="1" max="100" value="${D.drop}" style="margin-top:4px;"><p class="field-hint" style="margin-top:2px;">points since the previous term's sitting of the same exam type.</p></div>
          <div class="field full"><label>Message</label>
            <div style="margin-bottom:6px;">${['parent_name', 'student_name', 'class', 'average', 'level', 'sitting', 'term', 'academic_year', 'weak_subjects', 'school_name'].map(p => `<button type="button" class="sms-placeholder-btn" data-ph="${p}">{${p}}</button>`).join('')}</div>
            <textarea id="al_msg" rows="4">${UI.esc(D.message)}</textarea>
            <div class="sms-char-counter" id="al_count"></div></div>
          ${this.scheduleField('al_when')}
        </div>
      </div>
      <div class="card" id="al_list"></div>`;

    const bindVal = (id, fn, ev = 'oninput') => { document.getElementById(id)[ev] = (e) => { fn(e.target); drawList(); }; };
    document.getElementById('al_sit').onchange = (e) => { D.sitting = e.target.value; drawList(); };
    document.getElementById('al_class').onchange = (e) => { D.klass = e.target.value; drawList(); };
    bindVal('al_thr', t => { D.threshold = Math.max(1, Math.min(100, Number(t.value) || 50)); });
    bindVal('al_drop', t => { D.drop = Math.max(1, Number(t.value) || 10); });
    document.getElementById('al_dropOn').onchange = (e) => { D.dropOn = e.target.checked; drawList(); };
    bindVal('al_msg', t => { D.message = t.value; });
    document.querySelectorAll('.sms-placeholder-btn').forEach(b => b.onclick = () => {
      const ta = document.getElementById('al_msg'); const ins = `{${b.dataset.ph}}`;
      ta.value = ta.value.slice(0, ta.selectionStart) + ins + ta.value.slice(ta.selectionEnd); D.message = ta.value; ta.focus(); drawList();
    });

    const excluded = new Set();
    function drawList() {
      const seg = SmsUtil.segments(D.message);
      document.getElementById('al_count').textContent = `${seg.length} characters (${seg.encoding}) · SMS parts: ${seg.parts || 0}`;
      const list = compute();
      const sendable = list.filter(r => r.phone && !excluded.has(r.stu.id));
      document.getElementById('al_list').innerHTML = list.length === 0
        ? `<div class="empty"><div class="empty-title">No learners match this rule</div><p>Nobody in this sitting is below ${D.threshold}%${D.dropOn ? ' or has dropped enough' : ''}. Try a higher threshold.</p></div>`
        : `<div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
            <h3 style="margin:0;">${list.length} learner${list.length === 1 ? '' : 's'} flagged · ${sendable.length} will receive an SMS</h3>
            <button class="btn btn-primary" id="al_send" ${sendable.length ? '' : 'disabled'}><i class="fa-solid fa-paper-plane"></i> Send ${sendable.length} alert${sendable.length === 1 ? '' : 's'}</button>
          </div>
          <div class="sms-preview-box" style="margin-bottom:10px;">${UI.esc(render(list[0]))}</div>
          <div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
            <thead><tr><th></th><th>Learner</th><th>Class</th><th>Average</th><th>Why</th><th>Phone</th></tr></thead>
            <tbody>${list.map(r => `<tr>
              <td><input type="checkbox" data-inc="${r.stu.id}" ${!r.phone ? 'disabled' : (excluded.has(r.stu.id) ? '' : 'checked')}></td>
              <td>${UI.esc(r.stu.name)}</td><td>${UI.esc(r.stu.klass)}</td><td>${r.avg.toFixed(1)}% ${UI.esc(r.level)}</td>
              <td>${UI.esc(r.reasons.join(', '))}</td>
              <td>${r.phone ? UI.esc(r.phone) : '<span class="status-pill status-none">No valid number</span>'}</td></tr>`).join('')}</tbody></table></div></div>`;
      document.querySelectorAll('[data-inc]').forEach(c => c.onchange = () => { if (c.checked) excluded.delete(c.dataset.inc); else excluded.add(c.dataset.inc); drawList(); });
      const btn = document.getElementById('al_send');
      if (btn) btn.onclick = async () => {
        const sch = SmsExtra.readSchedule('al_when');
        if (!sch.ok) { UI.toast(sch.msg); return; }
        if (!D.message.trim()) { UI.toast('Write a message first'); return; }
        const sit = sittingMap.get(D.sitting);
        UI.confirmAction(`${sch.iso ? 'Schedule' : 'Send'} ${sendable.length} academic alert${sendable.length === 1 ? '' : 's'}${sch.iso ? ' for ' + SmsExtra.when(sch.iso) : ''}?`, async () => {
          try {
            await SmsStore.createCampaign(schoolId, {
              campaignName: `Academic alerts — ${sit.type} ${sit.term} ${sit.year}${D.klass ? ' · ' + D.klass : ''}`,
              message: D.message, source: 'academic_alert', scheduledAt: sch.iso,
              recipients: sendable.map(r => ({ studentId: r.stu.id, phone: r.phone, message: render(r) })),
              deviceIds: await SmsExtra.deviceIds(schoolId)
            });
            UI.toast(sch.iso ? 'Alerts scheduled' : `Queued ${sendable.length} alert${sendable.length === 1 ? '' : 's'}`);
            SmsUI.tab = sch.iso ? 'scheduled' : 'history'; SmsExtra.refresh();
          } catch (e) { UI.toast('Could not queue alerts: ' + (e.message || e)); }
        }, { confirmLabel: sch.iso ? 'Schedule' : 'Send alerts', confirmClass: 'btn-primary' });
      };
    }
    drawList();
  },

  /* ======================= ANNOUNCEMENTS ======================= */
  // Ready-made wording. [Square brackets] are blanks the admin must fill in.
  ANNOUNCE_TYPES: [
    { id: 'dates', label: 'Opening and closing dates', icon: 'fa-calendar-days', message: 'Dear {parent_name}, {school_name} closes on [closing date] and reopens on [opening date]. Learners should report by [time]. Thank you.' },
    { id: 'meeting', label: "Parents' meeting", icon: 'fa-people-group', message: "Dear {parent_name}, you are invited to a parents' meeting at {school_name} on [date] at [time], [venue]. Agenda: [agenda]. Kindly attend." },
    { id: 'event', label: 'School event', icon: 'fa-flag', message: 'Dear {parent_name}, {school_name} will hold [event name] on [date] from [time] at [venue]. You are welcome to attend.' },
    { id: 'fees', label: 'Fee payment reminder', icon: 'fa-money-bill-wave', message: 'Dear {parent_name}, kindly clear any outstanding school fees by [due date]. Pay through [payment details]. If you have already paid, thank you. - {school_name}' },
    { id: 'holiday', label: 'School holiday', icon: 'fa-umbrella-beach', message: 'Dear {parent_name}, {school_name} will be closed on [date] for [holiday]. Classes resume on [resume date].' },
    { id: 'emergency', label: 'Emergency', icon: 'fa-triangle-exclamation', message: 'URGENT: Dear {parent_name}, [what has happened] at {school_name}. [What parents should do]. For more information call [phone number].' }
  ],
  // Anything still unfilled: [blanks] or {tags} this screen cannot fill.
  blanks(text) {
    return (text || '').match(/\[[^\]\n]+\]|\{(?!parent_name\}|school_name\}|school\})\w+\}/g) || [];
  },
  _annDraft: { type: '', title: '', message: '', audience: 'all', classes: [], group: '' },
  async announcements({ schoolId, st }) {
    const D = this._annDraft;
    const [contacts, campaigns, templates] = await Promise.all([this.contacts(schoolId), SmsStore.campaigns(schoolId, 200), SmsStore.templates(schoolId)]);
    const urgent = D.type === 'emergency';
    const past = campaigns.filter(c => c.source === 'announcement').slice(0, 15);
    const classes = [...new Set(st.students.map(s => s.klass))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const groups = [...new Set(contacts.map(c => c.group_name))];
    if (D.audience === 'group' && !D.group && groups.length) D.group = groups[0];

    // one SMS per phone number — a parent with 3 children gets the notice once
    const build = () => {
      const seen = new Set(), out = [];
      const add = (phoneRaw, parentName) => {
        const phone = SmsUtil.normalizeKenyanPhone(phoneRaw);
        if (!phone || seen.has(phone)) return;
        seen.add(phone); out.push({ phone, parentName });
      };
      if (D.audience === 'all' || D.audience === 'classes') {
        st.students.filter(s => D.audience === 'all' || D.classes.includes(s.klass)).forEach(s => add(s.parentPhone, s.parentName));
      }
      if (D.audience === 'group') contacts.filter(c => c.group_name === D.group).forEach(c => add(c.phone, c.name));
      return out;
    };
    const total = st.students.filter(s => (SmsUtil.normalizeKenyanPhone(s.parentPhone))).length;
    const render = (r) => SmsUtil.render(D.message, { parent_name: r.parentName || 'Parent', school_name: st.settings.schoolName || '', school: st.settings.schoolName || '' });

    this.body().innerHTML = `
      <div class="card section-block">
        <h3 style="margin-top:0;">New announcement</h3>
        <p class="field-hint">Choose a type to start with ready-made wording, or write your own.</p>
        <div style="display:flex; flex-wrap:wrap; gap:8px; margin-bottom:14px;">
          ${this.ANNOUNCE_TYPES.map(t => `<button type="button" class="btn btn-sm ${D.type === t.id ? (t.id === 'emergency' ? 'btn-danger' : 'btn-primary') : 'btn-ghost'}" data-type="${t.id}" aria-pressed="${D.type === t.id}"><i class="fa-solid ${t.icon}"></i> ${t.label}</button>`).join('')}
        </div>
        ${urgent ? '<p class="field-hint" style="color:var(--ledger-red);"><strong>Emergency announcements are sent immediately and cannot be scheduled.</strong> Check that a gateway phone is online.</p>' : ''}
        <div class="form-grid">
          ${templates.length ? `<div class="field full"><label>Or use a saved template</label><select id="an_tpl"><option value="">Choose a template</option>${templates.map(t => `<option value="${t.id}">${UI.esc(t.name)}</option>`).join('')}</select></div>` : ''}
          <div class="field full"><label>Title (for your records)</label><input id="an_title" value="${UI.esc(D.title)}" placeholder="e.g. Closing day and fee deadline"></div>
          <div class="field full"><label>Send to</label>
            <select id="an_aud">
              <option value="all" ${D.audience === 'all' ? 'selected' : ''}>All parents (${total} learners with a valid number)</option>
              <option value="classes" ${D.audience === 'classes' ? 'selected' : ''}>Parents of selected classes</option>
              <option value="group" ${D.audience === 'group' ? 'selected' : ''} ${groups.length ? '' : 'disabled'}>Other contacts group (staff, board, PTA…)${groups.length ? '' : ' — add contacts first'}</option>
            </select></div>
          <div class="field full" id="an_classBox" style="display:${D.audience === 'classes' ? '' : 'none'};">
            <label>Classes</label>
            <div style="display:flex; flex-wrap:wrap; gap:6px 14px;">${classes.map(c => `<label style="font-weight:500; display:flex; gap:6px; align-items:center;"><input type="checkbox" data-cls="${UI.esc(c)}" ${D.classes.includes(c) ? 'checked' : ''}> ${UI.esc(c)}</label>`).join('')}</div></div>
          <div class="field full" id="an_groupBox" style="display:${D.audience === 'group' ? '' : 'none'};">
            <label>Group</label><select id="an_group">${groups.map(g => `<option ${g === D.group ? 'selected' : ''}>${UI.esc(g)}</option>`).join('')}</select></div>
          <div class="field full"><label>Message</label>
            <div style="margin-bottom:6px;"><button type="button" class="sms-placeholder-btn" data-ph="parent_name">{parent_name}</button><button type="button" class="sms-placeholder-btn" data-ph="school_name">{school_name}</button></div>
            <textarea id="an_msg" rows="5" placeholder="Dear {parent_name}, school closes on Friday 4th April ...">${UI.esc(D.message)}</textarea>
            <div class="sms-char-counter" id="an_count"></div>
            <p class="field-hint" style="margin-top:2px;">Each phone number receives the notice once, even if the parent has several children. Only {parent_name} and {school_name} are filled in.</p></div>
          ${urgent ? '' : this.scheduleField('an_when')}
          <div class="field full"><p class="field-hint">Recipients: <strong id="an_n">0</strong></p><div class="sms-preview-box" id="an_prev">Preview will appear here.</div></div>
        </div>
        <button class="btn btn-primary" id="an_send"><i class="fa-solid fa-bullhorn"></i> Send announcement</button>
      </div>
      <div class="card">
        <h3 style="margin-top:0;">Previous announcements</h3>
        ${past.length === 0 ? '<p class="field-hint">Nothing sent yet.</p>' : `<div class="ledger"><div class="ledger-scroll"><table class="ledger-table">
          <thead><tr><th>Title</th><th>Sent</th><th>Recipients</th><th>Delivered</th><th>Failed</th><th></th></tr></thead>
          <tbody>${past.map(c => `<tr><td>${UI.esc(c.campaign_name)}<div class="field-hint">${UI.esc(c.message.slice(0, 80))}${c.message.length > 80 ? '…' : ''}</div></td>
            <td>${SmsExtra.when(c.scheduled_at || c.created_at)}</td><td>${c.total_recipients}</td><td>${c.sent_count}</td><td>${c.failed_count}</td>
            <td><button class="btn btn-sm btn-ghost" data-reuse="${c.id}">Reuse text</button></td></tr>`).join('')}</tbody></table></div></div>`}
      </div>`;

    const refresh = () => {
      const list = build();
      const seg = SmsUtil.segments(D.message);
      document.getElementById('an_count').textContent = `${seg.length} characters (${seg.encoding}) · SMS parts: ${seg.parts || 0}`;
      document.getElementById('an_n').textContent = `${list.length} phone number${list.length === 1 ? '' : 's'}`;
      document.getElementById('an_prev').textContent = list[0] && D.message.trim() ? render(list[0]) : 'Preview will appear here.';
    };
    // Never silently throw away wording the admin has typed themselves.
    const replaceMessage = (apply) => {
      const current = D.message.trim();
      const untouched = !current || this.ANNOUNCE_TYPES.some(t => t.message === current) || templates.some(t => t.body === current);
      if (untouched) { apply(); SmsExtra.refresh(); return; }
      UI.confirmAction('Replace the message you have written?', () => { apply(); SmsExtra.refresh(); }, { confirmLabel: 'Replace', confirmClass: 'btn-primary' });
    };
    document.querySelectorAll('[data-type]').forEach(b => b.onclick = () => {
      const t = this.ANNOUNCE_TYPES.find(x => x.id === b.dataset.type);
      replaceMessage(() => {
        if (!D.title.trim() || this.ANNOUNCE_TYPES.some(x => x.label === D.title)) D.title = t.label;
        D.type = t.id; D.message = t.message;
      });
    });
    const tplSel = document.getElementById('an_tpl');
    if (tplSel) tplSel.onchange = (e) => {
      const t = templates.find(x => x.id === e.target.value);
      if (t) replaceMessage(() => { D.message = t.body; if (!D.title.trim()) D.title = t.name; });
    };
    document.getElementById('an_title').oninput = (e) => { D.title = e.target.value; };
    document.getElementById('an_msg').oninput = (e) => { D.message = e.target.value; refresh(); };
    document.getElementById('an_aud').onchange = (e) => {
      D.audience = e.target.value;
      document.getElementById('an_classBox').style.display = D.audience === 'classes' ? '' : 'none';
      document.getElementById('an_groupBox').style.display = D.audience === 'group' ? '' : 'none';
      if (D.audience === 'group' && !D.group && groups.length) D.group = groups[0];
      refresh();
    };
    document.querySelectorAll('[data-cls]').forEach(c => c.onchange = () => {
      D.classes = c.checked ? [...new Set([...D.classes, c.dataset.cls])] : D.classes.filter(x => x !== c.dataset.cls); refresh();
    });
    const grp = document.getElementById('an_group'); if (grp) grp.onchange = (e) => { D.group = e.target.value; refresh(); };
    document.querySelectorAll('.sms-placeholder-btn').forEach(b => b.onclick = () => {
      const ta = document.getElementById('an_msg'); const ins = `{${b.dataset.ph}}`;
      ta.value = ta.value.slice(0, ta.selectionStart) + ins + ta.value.slice(ta.selectionEnd); D.message = ta.value; ta.focus(); refresh();
    });
    document.querySelectorAll('[data-reuse]').forEach(b => b.onclick = () => {
      const c = past.find(x => x.id === b.dataset.reuse); if (!c) return;
      D.type = ''; D.title = c.campaign_name; D.message = c.message; SmsExtra.refresh();
    });
    document.getElementById('an_send').onclick = () => {
      const title = D.title.trim(), msg = D.message.trim();
      if (!title) { UI.toast('Give the announcement a title'); return; }
      if (!msg) { UI.toast('Write the message first'); return; }
      if (D.audience === 'classes' && !D.classes.length) { UI.toast('Choose at least one class'); return; }
      const left = SmsExtra.blanks(msg);
      if (left.length) { UI.toast('Fill in or remove: ' + [...new Set(left)].join(', ')); return; }
      const list = build();
      if (!list.length) { UI.toast('No valid phone numbers for that audience'); return; }
      const sch = SmsExtra.readSchedule('an_when');
      if (!sch.ok) { UI.toast(sch.msg); return; }
      UI.confirmAction(`${sch.iso ? 'Schedule' : 'Send'} "${title}" to ${list.length} phone number${list.length === 1 ? '' : 's'}${sch.iso ? ' for ' + SmsExtra.when(sch.iso) : ''}?`, async () => {
        try {
          await SmsStore.createCampaign(schoolId, {
            campaignName: title, message: msg, source: 'announcement', scheduledAt: sch.iso,
            recipients: list.map(r => ({ studentId: null, phone: r.phone, message: render(r) })),
            deviceIds: await SmsExtra.deviceIds(schoolId)
          });
          UI.toast(sch.iso ? 'Announcement scheduled' : `Queued ${list.length} message${list.length === 1 ? '' : 's'}`);
          Object.assign(D, { type: '', title: '', message: '' });
          SmsUI.tab = sch.iso ? 'scheduled' : 'history'; SmsExtra.refresh();
        } catch (e) { UI.toast('Could not queue announcement: ' + (e.message || e)); }
      }, { confirmLabel: sch.iso ? 'Schedule' : 'Send announcement', confirmClass: D.type === 'emergency' ? 'btn-danger' : 'btn-primary' });
    };
    refresh();
  }
};
