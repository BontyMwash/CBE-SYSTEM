/* ============================================================
   Copyright (c) 2026 B~CBE Analytics. All rights reserved.

   app.js — login gate, routing, and role-based sidebar.
   ============================================================ */

const App = {
  state: {
    route: 'dashboard',
    selectedExamId: null
  },

  // Back / forward arrows. Each page visited is numbered in the browser's
  // own history, so the arrows and the browser/phone back button agree.
  _navFloor: null, // first page of this login: Back never goes past it
  _navPos: -1,
  _navTop: -1,     // furthest page Forward can reach

  _exitArmed: false,

  // Phone back button on the first page: keep one "exit" entry underneath it,
  // so that Back asks before leaving. Armed on the first tap, because Android
  // browsers skip history entries added before the person touches the page.
  armExitGuard() {
    if (this._exitArmed || !Auth.currentUser() || this._navFloor === null || this._navPos !== this._navFloor) return;
    this._exitArmed = true;
    const url = '#' + this.state.route;
    history.replaceState({ cbeExit: true, cbePos: this._navPos }, '', url);
    history.pushState({ cbePos: this._navPos + 1, cbeFloor: this._navPos + 1 }, '', url);
    this._navFloor = this._navPos = this._navTop = this._navPos + 1;
  },

  onPopState(e) {
    const s = e.state;
    if (!s || !Auth.currentUser()) return;
    if (typeof s.cbeFloor === 'number') { this._navFloor = s.cbeFloor; this._exitArmed = true; }
    this._navPos = s.cbePos;
    this._navTop = Math.max(this._navTop, s.cbePos);
    this.updateHistoryButtons();
    if (s.cbeExit) this.askExit();
    else if (this._exitAsking) { this._exitAsking = false; UI.closeModal(); }
  },

  askExit() {
    this._exitAsking = true;
    this.closeMobileNav();
    UI.openModal(`
      <h2>Exit the app?</h2>
      <p>Choose Stay to keep working.</p>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="exitStayBtn">Stay</button>
        <button class="btn btn-danger" id="exitYesBtn">Exit</button>
      </div>
    `, (root) => {
      root.querySelector('#exitStayBtn').onclick = () => { this._exitAsking = false; UI.closeModal(); history.forward(); };
      root.querySelector('#exitYesBtn').onclick = () => {
        this._exitAsking = false;
        UI.closeModal();
        history.back(); // leaves if there is a page before the app
        window.close(); // allowed by some browsers only
        setTimeout(() => UI.toast('Press your back button once more to exit'), 400);
      };
    });
  },

  trackHistory(route) {
    if (history.state && history.state.cbeExit) return; // waiting on the exit question
    const floor = history.state && history.state.cbeFloor;
    if (typeof floor === 'number') { this._navFloor = floor; this._exitArmed = true; } // e.g. after a reload
    let pos = history.state && history.state.cbePos;
    if (typeof pos !== 'number') {
      pos = this._navPos + 1; // a new page: anything ahead of it is dropped
      this._navTop = pos;
    }
    if (this._navFloor === null) this._navFloor = pos;
    history.replaceState({ cbePos: pos, cbeFloor: this._navFloor }, '', '#' + route);
    this._navPos = pos;
    this._navTop = Math.max(this._navTop, pos);
    this.updateHistoryButtons();
  },

  updateHistoryButtons() {
    const back = document.getElementById('navBackBtn');
    const fwd = document.getElementById('navForwardBtn');
    if (back) back.disabled = this._navFloor === null || this._navPos <= this._navFloor;
    if (fwd) fwd.disabled = this._navPos >= this._navTop;
  },

  navigate(route) {
    this.state.route = route;
    location.hash = route;
    this.closeMobileNav();
    this.renderShell();
  },

  ROUTE_ICONS: {
    dashboard: 'fa-gauge-high', classes: 'fa-chalkboard', students: 'fa-user-graduate',
    subjects: 'fa-book', exams: 'fa-file-pen', results: 'fa-list-check',
    myClasses: 'fa-chalkboard-user', learners: 'fa-people-group', assessments: 'fa-clipboard-list',
    gradebook: 'fa-book-open', attendance: 'fa-calendar-check', competency: 'fa-star-half-stroke',
    reports: 'fa-file-lines', broadsheet: 'fa-table-list', meritList: 'fa-ranking-star', analysis: 'fa-chart-column', notify: 'fa-paper-plane', sms: 'fa-comment-sms', users: 'fa-users-gear',
    settings: 'fa-gear', schools: 'fa-school', diagnostics: 'fa-triangle-exclamation'
  },

  buildNav() {
    const routes = Auth.allowedRoutes();
    const nav = document.getElementById('navList');
    nav.innerHTML = routes.map((r) => `
      <button class="nav-item" data-route="${r}">
        <span class="nav-icon"><i class="fa-solid ${this.ROUTE_ICONS[r] || 'fa-circle'}"></i></span>
        <span>${Auth.ROUTE_LABELS[r]}</span>
      </button>
    `).join('');
    nav.querySelectorAll('.nav-item').forEach(btn => {
      btn.addEventListener('click', () => this.navigate(btn.dataset.route));
    });
  },

  // Level switcher (Primary / Junior Secondary / Senior School), shown
  // right under the logo. A section-scoped Admin OR Teacher is locked to
  // that section and sees a plain badge instead of a dropdown. Unrestricted
  // Admins and Superadmins can switch levels. The saved choice is scoped
  // to the current login + school, so one person's Senior School choice
  // can never leak into another person's Primary/Junior session.
  buildLevelSwitcher() {
    const user = Auth.currentUser();
    const wrap = document.getElementById('levelSwitcherWrap');
    if (!wrap) return;
    if (!user || !['superadmin', 'admin', 'user'].includes(user.role) || (user.role === 'superadmin' && !Auth.isViewingSchool())) {
      wrap.innerHTML = '';
      return;
    }
    const LABELS = { primary: 'Primary', 'lower-primary': 'Lower Primary', 'upper-primary': 'Upper Primary', 'junior-secondary': 'Junior Secondary', 'senior-school': 'Senior School' };
    const assignedLevels = Array.isArray(user.section_scopes) && user.section_scopes.length
      ? user.section_scopes
      : (user.section_scope ? [user.section_scope] : []);
    if (assignedLevels.length && (user.role === 'admin' || user.role === 'user')) {
      const labels = assignedLevels.map(x => LABELS[x] || x).join(', ');
      const why = user.role === 'admin' ? 'This login is limited to' : 'This teacher is limited to';
      if (assignedLevels.length === 1) {
        wrap.innerHTML = `<div class="level-locked-badge" title="${why} ${labels}."><i class="fa-solid fa-lock"></i> ${UI.esc(labels)}</div>`;
        return;
      }
    }
    let current = '';
    try { current = localStorage.getItem(levelStorageKey()) || ''; } catch (e) {}
    const allowed = assignedLevels.length ? assignedLevels : ['primary','lower-primary','upper-primary','junior-secondary','senior-school'];
    if (current && !allowed.includes(current)) current = '';
    const labels = {primary:'Primary (Grade 1–6)','lower-primary':'Lower Primary (Grade 1–3)','upper-primary':'Upper Primary (Grade 4–6)','junior-secondary':'Junior Secondary (Grade 7–9)','senior-school':'Senior School (Grade 10–12)'};
    const opts = allowed.map(x => `<option value="${x}" ${current === x ? 'selected' : ''}>${labels[x] || x}</option>`).join('');
    wrap.innerHTML = `<select id="levelSwitcherSel" title="Filter the whole app to an assigned level"><option value="" ${current === '' ? 'selected' : ''}>All assigned levels</option>${opts}</select>`;
    document.getElementById('levelSwitcherSel').onchange = (e) => {
      try { localStorage.setItem(levelStorageKey(), e.target.value); } catch (err) {}
      App.renderShell();
    };
  },

  async buildSidebarFoot() {
    const user = Auth.currentUser();
    const foot = document.getElementById('sidebarFoot');
    if (!user) { foot.innerHTML = ''; return; }

    let schoolLine = '';
    let viewedSchool = null;
    if (user.role === 'superadmin') {
      if (Auth.isViewingSchool()) {
        viewedSchool = await Store.getSchool(Store.activeSchoolId);
        const frozenNote = viewedSchool && viewedSchool.frozen ? ' <span style="color:var(--brass-soft);">(frozen)</span>' : '';
        schoolLine = `<p class="muted">Viewing: ${UI.esc(viewedSchool ? viewedSchool.name : '')}${frozenNote}</p>
          <button class="btn btn-sm btn-ghost" id="backToSchoolsBtn" style="margin-top:6px; color:#EFEEE6; border-color:rgba(239,238,230,0.3);">&larr; Back to Schools</button>`;
      } else {
        schoolLine = `<p class="muted">All schools</p>`;
      }
    } else {
      viewedSchool = await Store.getSchool(user.school_id);
      schoolLine = `<p class="muted">${UI.esc(viewedSchool ? viewedSchool.name : '')}</p>`;
    }

    foot.innerHTML = `
      <p><strong>${UI.esc(user.name)}</strong> &middot; ${UI.esc(user.role)}</p>
      ${schoolLine}
      <button class="btn btn-sm btn-ghost" id="logoutBtn" style="margin-top:10px; color:#EFEEE6; border-color:rgba(239,238,230,0.3); width:100%;">Log out</button>
    `;

    const backBtn = document.getElementById('backToSchoolsBtn');
    if (backBtn) backBtn.onclick = () => { Auth.stopViewingSchool(); App.navigate('schools'); };

    document.getElementById('logoutBtn').onclick = async () => {
      await Auth.logout();
      App.boot();
    };

    // Only admins/teachers of the frozen school see the banner —
    // superadmins are never restricted, so it stays hidden for them.
    const banner = document.getElementById('frozenBanner');
    if (banner) {
      const showBanner = user.role !== 'superadmin' && viewedSchool && viewedSchool.frozen;
      banner.classList.toggle('show', !!showBanner);
      if (showBanner) {
        const detail = document.getElementById('frozenBannerDetail');
        detail.textContent = viewedSchool.frozen_reason
          ? `Reason: ${viewedSchool.frozen_reason}. You can view records but not add or edit anything.`
          : 'You can view records but not add or edit anything.';
      }
    }
  },

  renderShell() {
    const allowed = Auth.allowedRoutes();
    if (!allowed.includes(this.state.route)) {
      this.state.route = Auth.defaultRoute();
    }
    const route = this.state.route;
    this.trackHistory(route);
    document.getElementById('pageTitle').textContent = Auth.ROUTE_TITLES[route] || '';
    this.buildNav();
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.route === route);
    });
    this.buildSidebarFoot();
    this.buildHeaderExtras();
    this.buildLevelSwitcher();
    (Views[route] || Views.dashboard)();
  },

  // Welcome message, avatar, role, last-sync time, and the
  // notifications/user dropdowns in the topbar. Reads only from
  // Auth.currentUser() (already cached) and Store, so it never
  // triggers an extra network round trip beyond what Store.current()
  // already does inside the view that's about to render.
  async buildHeaderExtras() {
    const user = Auth.currentUser();
    const welcomeEl = document.getElementById('topbarWelcome');
    const avatarEl = document.getElementById('userAvatar');
    const nameEl = document.getElementById('userMenuName');
    const roleEl = document.getElementById('userMenuRole');
    const syncEl = document.getElementById('lastSync');
    if (!user) return;

    const hour = new Date().getHours();
    const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
    if (welcomeEl) welcomeEl.textContent = `${greeting}, ${user.name.split(' ')[0]}`;
    if (avatarEl) avatarEl.textContent = UI.initials(user.name);
    if (nameEl) nameEl.textContent = user.name;
    if (roleEl) roleEl.textContent = user.role;
    this.buildProfilePanel(user);
    if (syncEl) syncEl.textContent = `Synced ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;

    // Notifications: low-performing learners needing intervention.
    // Computed live from real results data — not a fabricated feed.
    const notifPanel = document.getElementById('notifPanel');
    const notifDot = document.getElementById('notifDot');
    if (notifPanel && Store.activeSchoolId) {
      try {
        const st = await Store.current();
        const atRisk = App.computeAtRiskStudents(st);
        if (atRisk.length) {
          notifDot.classList.add('show');
          notifPanel.innerHTML = `<h4>Needs attention</h4>` + atRisk.slice(0, 6).map(s => `
            <div class="dropdown-item">
              <div class="d-title">${UI.esc(s.name)}</div>
              <div class="d-sub">${UI.esc(s.klass)} · average ${s.average.toFixed(1)}%</div>
            </div>
          `).join('');
        } else {
          notifDot.classList.remove('show');
          notifPanel.innerHTML = `<h4>Needs attention</h4><div class="dropdown-empty">No learners currently flagged — nice work.</div>`;
        }
      } catch (e) { /* dashboard view will surface any real load error */ }
    } else if (notifPanel) {
      notifPanel.innerHTML = `<div class="dropdown-empty">Nothing to show yet.</div>`;
    }
  },

  // Account card shown when the person clicks their name/avatar in the
  // topbar. Filled straight away from the cached profile, then the e-mail
  // and school name are added once they are known.
  ROLE_NAMES: { superadmin: 'Super Admin', admin: 'Administrator', user: 'Teacher' },
  buildProfilePanel(user) {
    const panel = document.getElementById('userPanel');
    if (!panel || !user) return;
    const roleName = this.ROLE_NAMES[user.role] || user.role;
    const canSettings = Auth.allowedRoutes().includes('settings');
    panel.innerHTML = `
      <div class="profile-card">
        <div class="profile-head">
          <span class="avatar profile-avatar">${UI.esc(UI.initials(user.name))}</span>
          <div class="profile-id">
            <div class="profile-name">${UI.esc(user.name)}</div>
            <div class="profile-role">${UI.esc(roleName)}</div>
          </div>
        </div>
        <div class="profile-rows">
          <div class="profile-row"><i class="fa-regular fa-envelope"></i><span id="profileEmail">Loading…</span></div>
          <div class="profile-row"><i class="fa-solid fa-school"></i><span id="profileSchool">${user.role === 'superadmin' ? 'All schools' : 'Loading…'}</span></div>
        </div>
        <div class="profile-actions">
          ${canSettings ? '<button class="profile-btn" id="profileSettingsBtn"><i class="fa-solid fa-gear"></i> Settings</button>' : ''}
          <button class="profile-btn" id="profilePwBtn"><i class="fa-solid fa-key"></i> Change password</button>
          <button class="profile-btn profile-btn-danger" id="profileLogoutBtn"><i class="fa-solid fa-right-from-bracket"></i> Log out</button>
        </div>
      </div>`;
    // keep clicks inside the card from closing it
    panel.onclick = (e) => e.stopPropagation();

    const settingsBtn = panel.querySelector('#profileSettingsBtn');
    if (settingsBtn) settingsBtn.onclick = () => { panel.classList.remove('open'); this.navigate('settings'); };
    panel.querySelector('#profileLogoutBtn').onclick = async () => { await Auth.logout(); App.boot(); };
    panel.querySelector('#profilePwBtn').onclick = () => { panel.classList.remove('open'); this.openChangePassword(); };

    supabase.auth.getSession().then(({ data }) => {
      const el = document.getElementById('profileEmail');
      if (el) el.textContent = data?.session?.user?.email || '—';
    }).catch(() => { const el = document.getElementById('profileEmail'); if (el) el.textContent = '—'; });
    if (user.role !== 'superadmin' && user.school_id) {
      Store.getSchool(user.school_id).then(sc => {
        const el = document.getElementById('profileSchool');
        if (el) el.textContent = sc?.name || '—';
      }).catch(() => { const el = document.getElementById('profileSchool'); if (el) el.textContent = '—'; });
    }
  },

  openChangePassword() {
    UI.openModal(`
      <h2>Change password</h2>
      <div class="form-grid">
        <div class="field full"><label>New password</label><input type="password" id="pw1" autocomplete="new-password" placeholder="At least 8 characters"></div>
        <div class="field full"><label>Confirm new password</label><input type="password" id="pw2" autocomplete="new-password"></div>
      </div>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="pwCancel">Cancel</button>
        <button class="btn btn-primary" id="pwSave">Update password</button>
      </div>
    `, (root) => {
      root.querySelector('#pwCancel').onclick = () => UI.closeModal();
      root.querySelector('#pwSave').onclick = async () => {
        const a = root.querySelector('#pw1').value, b = root.querySelector('#pw2').value;
        if (a.length < 8) { UI.toast('Use at least 8 characters'); return; }
        if (a !== b) { UI.toast('The two passwords do not match'); return; }
        const btn = root.querySelector('#pwSave'); btn.disabled = true;
        const { error } = await supabase.auth.updateUser({ password: a });
        if (error) { btn.disabled = false; UI.toast('Could not change password: ' + error.message); return; }
        UI.closeModal(); UI.toast('Password updated');
      };
    });
  },

  initGlobalSearch() {
    const input = document.getElementById('globalSearch');
    if (!input) return;
    const wrap = input.closest('.header-search');
    let panel = wrap.querySelector('.search-panel');
    if (!panel) { panel = document.createElement('div'); panel.className = 'search-panel'; wrap.appendChild(panel); }
    let items = [], active = -1, timer = null;

    const close = () => { panel.classList.remove('open'); active = -1; };
    const setActive = (i) => {
      active = i;
      panel.querySelectorAll('.search-item').forEach((el, n) => el.classList.toggle('active', n === i));
      const el = panel.querySelectorAll('.search-item')[i];
      if (el) el.scrollIntoView({ block: 'nearest' });
    };
    const go = (it) => {
      if (!it) return;
      close(); input.value = ''; input.blur();
      if (it.pending !== undefined) this._pendingStudentSearch = it.pending;
      this.navigate(it.route);
    };

    const build = async (q) => {
      const term = q.toLowerCase();
      const routes = Auth.allowedRoutes();
      const out = []; // {group, icon, title, sub, route, pending}
      if (!Auth.currentUser()) return out;
      let st = null;
      try { if (Store.activeSchoolId) st = await Store.current(); } catch (e) { st = null; }
      const has = (...xs) => xs.some(x => (x || '').toString().toLowerCase().includes(term));
      const studentsRoute = routes.includes('students') ? 'students' : routes.includes('learners') ? 'learners' : null;

      if (st) {
        if (studentsRoute) {
          st.students.filter(s => has(s.name, s.admissionNo, s.parentName, s.parentPhone, s.klass)).slice(0, 6).forEach(s =>
            out.push({ group: 'Learners', icon: 'fa-user-graduate', title: s.name, sub: `${s.klass}${s.admissionNo ? ' · Adm ' + s.admissionNo : ''}`, route: studentsRoute, pending: s.admissionNo || s.name }));
        }
        const classRoute = routes.includes('classes') ? 'classes' : routes.includes('myClasses') ? 'myClasses' : null;
        if (classRoute) {
          st.classes.filter(c => has(c.label, c.teacherName)).slice(0, 4).forEach(c =>
            out.push({ group: 'Classes', icon: 'fa-chalkboard', title: c.label, sub: c.teacherName ? 'Class teacher: ' + c.teacherName : 'Class / stream', route: classRoute }));
        }
        if (routes.includes('subjects')) {
          st.subjects.filter(x => has(x.name)).slice(0, 4).forEach(x =>
            out.push({ group: 'Subjects', icon: 'fa-book', title: x.name, sub: 'Subject', route: 'subjects' }));
        }
        const examRoute = routes.includes('exams') ? 'exams' : routes.includes('results') ? 'results' : null;
        if (examRoute) {
          const subj = new Map(st.subjects.map(x => [x.id, x.name]));
          const seen = new Set();
          st.exams.filter(e => has(e.type, e.term, e.year, e.klass, subj.get(e.subjectId))).forEach(e => {
            const k = `${e.type}|${e.term}|${e.year}|${e.klass}`;
            if (seen.has(k) || seen.size >= 4) return;
            seen.add(k);
            out.push({ group: 'Exams', icon: 'fa-file-pen', title: `${e.type} · ${e.klass}`, sub: `${e.term} ${e.year}`, route: examRoute });
          });
        }
      }
      routes.filter(r => has(Auth.ROUTE_LABELS[r])).slice(0, 4).forEach(r =>
        out.push({ group: 'Go to page', icon: this.ROUTE_ICONS[r] || 'fa-circle', title: Auth.ROUTE_LABELS[r], sub: 'Open this page', route: r }));
      return out;
    };

    const render = (q) => {
      if (!items.length) {
        panel.innerHTML = `<div class="search-empty">No matches for “${UI.esc(q)}”.<br><span>Try a learner's name, admission number, class, subject or page name.</span></div>`;
        return;
      }
      let html = '', last = '';
      items.forEach((it, i) => {
        if (it.group !== last) { html += `<div class="search-group">${UI.esc(it.group)}</div>`; last = it.group; }
        html += `<div class="search-item" data-i="${i}"><i class="fa-solid ${it.icon}"></i><span><b>${UI.esc(it.title)}</b><small>${UI.esc(it.sub)}</small></span></div>`;
      });
      panel.innerHTML = html;
      panel.querySelectorAll('.search-item').forEach(el => {
        el.onmousedown = (e) => { e.preventDefault(); go(items[Number(el.dataset.i)]); };
        el.onmousemove = () => setActive(Number(el.dataset.i));
      });
    };

    const run = async () => {
      const q = input.value.trim();
      if (!q) { items = []; close(); return; }
      const mine = q;
      const result = await build(q);
      if (input.value.trim() !== mine) return; // typed on since
      items = result; active = items.length ? 0 : -1;
      render(q); panel.classList.add('open'); setActive(active);
    };

    input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 140); });
    input.addEventListener('focus', () => { if (input.value.trim()) run(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { close(); input.blur(); return; }
      if (e.key === 'ArrowDown' && items.length) { e.preventDefault(); setActive(Math.min(items.length - 1, active + 1)); return; }
      if (e.key === 'ArrowUp' && items.length) { e.preventDefault(); setActive(Math.max(0, active - 1)); return; }
      if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(timer);
        if (items.length && active >= 0) { go(items[active]); return; }
        // nothing listed yet (fast typist) — search now, then open the first hit
        build(input.value.trim()).then(r => { if (r.length) go(r[0]); else run(); });
      }
    });
    document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) close(); });
  },

  // Students averaging below the "Approaching Expectation" band
  // across every result they have on record. Shared by the header
  // notification bell and the dashboard's intervention list.
  computeAtRiskStudents(st) {
    const out = [];
    st.students.forEach(s => {
      const pcts = [];
      st.results.filter(r => r.studentId === s.id).forEach(r => {
        const exam = st.exams.find(e => e.id === r.examId);
        // Only marks from the class the learner is in NOW — previous-class
        // marks (before promotion) are archived, not averaged in.
        if (exam && exam.klass === s.klass) pcts.push(Grading.percent(r.marks, exam.totalMarks));
      });
      const avg = Grading.average(pcts);
      if (avg !== null && avg < 50) out.push({ ...s, average: avg });
    });
    return out.sort((a, b) => a.average - b.average);
  },

  openMobileNav() {
    document.getElementById('sidebar').classList.add('open');
    document.getElementById('sidebarBackdrop').classList.add('open');
  },
  closeMobileNav() {
    document.getElementById('sidebar').classList.remove('open');
    document.getElementById('sidebarBackdrop').classList.remove('open');
  },

  showApp() {
    document.getElementById('homeRoot').style.display = 'none';
    document.getElementById('loginRoot').style.display = 'none';
    document.getElementById('appRoot').style.display = '';
    const initial = (location.hash || '').replace('#', '');
    this.state.route = Auth.allowedRoutes().includes(initial) ? initial : Auth.defaultRoute();
    this.renderShell();
  },

  showLogin() {
    this._navFloor = null; // the next login starts its own history
    this._exitArmed = false;
    if (history.state) history.replaceState(null, '');
    document.getElementById('homeRoot').style.display = 'none';
    document.getElementById('appRoot').style.display = 'none';
    document.getElementById('loginRoot').style.display = 'flex';
    Views.login(() => this.showApp());
  },

  // Marketing homepage — the first thing a signed-out visitor sees,
  // unless they land directly on #login (e.g. a bookmarked link) or
  // are already mid-session, in which case boot() skips straight past
  // it. "Log in" on this page hands off to the existing login screen.
  showHome() {
    document.getElementById('appRoot').style.display = 'none';
    document.getElementById('loginRoot').style.display = 'none';
    document.getElementById('homeRoot').style.display = 'block';
    Views.home(() => this.showLogin());
  },

  // Reached when someone clicks the link from a "forgot password" email.
  // Supabase signs them into a temporary recovery session and fires the
  // PASSWORD_RECOVERY auth event, which App.init() listens for below.
  showPasswordRecovery() {
    document.getElementById('appRoot').style.display = 'none';
    document.getElementById('loginRoot').style.display = 'flex';
    Views.setNewPassword(async () => {
      const { data } = await supabase.auth.getSession();
      if (data.session) {
        await Auth._loadProfile(data.session.user.id);
        if (Auth.currentUser()) { this.showApp(); return; }
      }
      this.showLogin();
    });
  },

  async boot() {
    // Guard against a slow/hanging network call to Supabase leaving a
    // signed-out visitor staring at a blank page indefinitely — after
    // 6s, assume no session and show the homepage. If the real
    // restoreSession() call resolves after that with an actual user,
    // it still hands off to the app normally.
    const hash = (location.hash || '').replace('#', '');

    // A "forgot password" link lands here with type=recovery in the
    // hash. Supabase's client auto-detects that access_token and
    // treats it as a normal logged-in session, so a plain "if (user)
    // showApp()" below would race the PASSWORD_RECOVERY event and
    // often win — sending the person straight into the dashboard
    // instead of the "set a new password" screen. Recognize it here
    // so recovery always goes to showPasswordRecovery(), never showApp(),
    // no matter which async call resolves first.
    const isRecovery = hash.includes('type=recovery');
    if (isRecovery) { this.showPasswordRecovery(); return; }

    let settled = false;
    const fallback = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (hash === 'login') this.showLogin(); else this.showHome();
    }, 6000);

    let user = null;
    try {
      user = await Auth.restoreSession();
    } catch (e) {
      user = null;
    }
    if (settled) { if (user) this.showApp(); return; } // fallback already fired
    settled = true;
    clearTimeout(fallback);

    if (user) { this.showApp(); return; }
    if (hash === 'login') this.showLogin();
    else this.showHome();
  },

  init() {
    document.getElementById('menuToggle').addEventListener('click', () => this.openMobileNav());
    document.getElementById('sidebarBackdrop').addEventListener('click', () => this.closeMobileNav());

    // Desktop sidebar collapse (persisted).
    const collapseBtn = document.getElementById('sidebarCollapseBtn');
    if (collapseBtn) {
      if (localStorage.getItem('cbeSidebarCollapsed') === '1') {
        document.getElementById('appRoot').classList.add('sidebar-collapsed');
      }
      collapseBtn.addEventListener('click', () => {
        const root = document.getElementById('appRoot');
        const collapsed = root.classList.toggle('sidebar-collapsed');
        localStorage.setItem('cbeSidebarCollapsed', collapsed ? '1' : '0');
      });
    }

    // Dark mode toggle (persisted, applied pre-paint by the inline
    // script in index.html — this just keeps the icon + storage in sync).
    const themeBtn = document.getElementById('themeToggleBtn');
    const themeIcon = document.getElementById('themeToggleIcon');
    const syncThemeIcon = () => {
      const dark = document.documentElement.getAttribute('data-theme') === 'dark';
      if (themeIcon) themeIcon.className = dark ? 'fa-solid fa-sun' : 'fa-solid fa-moon';
    };
    syncThemeIcon();
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
        if (isDark) { document.documentElement.removeAttribute('data-theme'); localStorage.setItem('cbeTheme', 'light'); }
        else { document.documentElement.setAttribute('data-theme', 'dark'); localStorage.setItem('cbeTheme', 'dark'); }
        syncThemeIcon();
      });
    }

    // Button ripple, delegated so every .btn (existing or future) gets it.
    document.addEventListener('click', (e) => {
      const btn = e.target.closest('.btn');
      if (btn) UI.attachRipple(btn, e);
    });

    // Notification bell + user menu dropdowns.
    const wireDropdown = (btnId, panelId) => {
      const btn = document.getElementById(btnId);
      const panel = document.getElementById(panelId);
      if (!btn || !panel) return;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const willOpen = !panel.classList.contains('open');
        document.querySelectorAll('.dropdown-panel.open').forEach(p => p.classList.remove('open'));
        if (willOpen) panel.classList.add('open');
      });
    };
    wireDropdown('notifBellBtn', 'notifPanel');
    wireDropdown('userMenuBtn', 'userPanel');
    document.addEventListener('click', () => {
      document.querySelectorAll('.dropdown-panel.open').forEach(p => p.classList.remove('open'));
    });

    // Global header search: type to see matching learners, classes, subjects,
    // exams and pages; click (or Enter) to open one.
    this.initGlobalSearch();

    // Mobile floating action button -> jump straight to Results entry.
    const fab = document.getElementById('fabEnterMarks');
    if (fab) fab.addEventListener('click', () => {
      if (Auth.allowedRoutes().includes('results')) this.navigate('results');
    });

    document.getElementById('navBackBtn').addEventListener('click', () => history.back());
    document.getElementById('navForwardBtn').addEventListener('click', () => history.forward());

    window.addEventListener('popstate', (e) => this.onPopState(e));
    // capture phase: runs before the tapped button changes the page
    document.addEventListener('click', () => this.armExitGuard(), true);

    window.addEventListener('hashchange', () => {
      if (!Auth.currentUser()) {
        const r = (location.hash || '').replace('#', '');
        if (r === 'login') this.showLogin();
        return;
      }
      const r = (location.hash || '').replace('#', '');
      if (Auth.allowedRoutes().includes(r)) {
        if (!(history.state && history.state.cbeExit)) UI.closeModal();
        this.state.route = r;
        this.renderShell();
      }
    });

    // Keep the app in sync if the Supabase session expires or is
    // refreshed in another tab.
    supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_OUT') this.boot();
      if (event === 'PASSWORD_RECOVERY') this.showPasswordRecovery();
    });

    this.boot();
  }
};

document.addEventListener('DOMContentLoaded', () => App.init());
