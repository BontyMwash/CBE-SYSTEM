/* ============================================================
   Copyright (c) 2026 B~CBE Analytics. All rights reserved.

   data.js — Supabase-backed data store.

   Every method that touches the database is now ASYNC (returns a
   Promise) since it's a real network call. The shapes returned
   match the old localStorage version exactly (camelCase fields
   like admissionNo, subjectId, totalMarks) so the rendering code
   in views.js needed only "async/await" added, not a rewrite.

   Row Level Security (see sql/schema.sql) is what actually
   enforces who can read/write what — Store.activeSchoolId here is
   just which school's data the CURRENT screen should ask for; it
   is not a security boundary by itself.
   ============================================================ */

const Store = {
  activeSchoolId: null, // set by Auth after login / "view school" (superadmin)

  // ---- mappers: DB snake_case -> app camelCase ----
  _mapClass: (r) => ({ id: r.id, name: r.name, stream: r.stream || '', label: r.stream ? `${r.name} ${r.stream}` : r.name, teacherName: r.teacher_name || '', classTeacherId: r.class_teacher_id || '' }),
  _mapStudent: (r) => ({
    id: r.id, name: r.name, admissionNo: r.admission_no || '', klass: r.klass, gender: r.gender || '',
    parentName: r.parent_name || '', parentPhone: r.parent_phone || '', parentEmail: r.parent_email || ''
  }),
  _mapSubject: (r) => ({ id: r.id, name: r.name, code: r.code || '', section: r.section || '' }),
  _mapExamType: (r) => ({ id: r.id, name: r.name, sortOrder: r.sort_order || 0 }),
  _mapExam: (r) => ({ id: r.id, type: r.type, term: r.term, year: r.year, klass: r.klass, subjectId: r.subject_id, totalMarks: Number(r.total_marks), date: r.exam_date || '', createdAt: r.created_at || '' }),
  _mapResult: (r) => ({ id: r.id, examId: r.exam_id, studentId: r.student_id, marks: Number(r.marks) }),
  _mapTeacherSubject: (r) => ({ id: r.id, teacherId: r.teacher_id, subjectId: r.subject_id }),
  _mapTeacherClass: (r) => ({ id: r.id, teacherId: r.teacher_id, classId: r.class_id }),
  _mapTeacherSubjectClass: (r) => ({ id: r.id, teacherId: r.teacher_id, subjectId: r.subject_id, classId: r.class_id }),
  _mapAttendance: (r) => ({ id: r.id, klass: r.klass, date: r.att_date, studentId: r.student_id, status: r.status, remarks: r.remarks || '', markedBy: r.marked_by }),
  _mapCompetency: (r) => ({
    id: r.id, studentId: r.student_id, subjectId: r.subject_id, term: r.term, year: r.year,
    strand: r.strand, subStrand: r.sub_strand || '', rating: r.rating, remarks: r.remarks || '',
    assessedBy: r.assessed_by, updatedAt: r.updated_at
  }),
  _mapPublished: (r) => ({ id: r.id, klass: r.klass, type: r.type, term: r.term, year: r.year, publishedAt: r.published_at, publishedBy: r.published_by }),
  _mapSchoolSettings: (r) => ({
    schoolName: r.name, schoolCode: r.code || '', motto: r.motto || '', term: r.term, year: r.year, gradingBands: r.grading_bands,
    frozen: !!r.frozen, frozenAt: r.frozen_at || null, frozenReason: r.frozen_reason || '', headName: r.head_name || '', closingDate: r.closing_date || '', openingDate: r.opening_date || ''
  }),

  // Builds a real Error from a Supabase/PostgREST error object, but
  // keeps the raw code/details/hint attached to it (rather than just
  // flattening everything into .message) so a catch block further up
  // — e.g. the Marks Entry save handler — can show the ACTUAL reason
  // a write was rejected (a specific RLS policy, a missing table, a
  // constraint) instead of a generic "could not save".
  _throwIfError(label, error) {
    if (!error) return;
    console.error(label, error);
    const bits = [error.message || label];
    if (error.code) bits.push(`(code ${error.code})`);
    const e = new Error(bits.join(' '));
    e.label = label;
    e.code = error.code || '';
    e.details = error.details || '';
    e.hint = error.hint || '';
    throw e;
  },

  // ---- Diagnostics ("why didn't that save?") ----
  // Fire-and-forget: logs a failed write so an admin can see it later
  // from Settings -> Diagnostics, even if it happened on a teacher's
  // device. Never throws — a failure here must never mask or replace
  // the original error the caller is already handling.
  async logClientError(action, context, err) {
    try {
      const user = Auth.currentUser();
      if (!user || !this.activeSchoolId) return;
      await supabase.from('client_error_log').insert({
        school_id: this.activeSchoolId,
        user_id: user.id,
        role: user.role || '',
        action,
        context: context || {},
        error_code: (err && err.code) || '',
        error_message: (err && err.message) || String(err || ''),
        error_details: (err && err.details) || '',
        error_hint: (err && err.hint) || ''
      });
    } catch (logErr) {
      console.error('logClientError failed', logErr);
    }
  },
  async listClientErrors(limit) {
    const { data, error } = await supabase.from('client_error_log')
      .select('*, profiles:user_id(name)')
      .eq('school_id', this.activeSchoolId)
      .order('created_at', { ascending: false })
      .limit(limit || 100);
    this._throwIfError('load error log', error);
    return (data || []).map(r => ({
      id: r.id, userId: r.user_id, userName: r.profiles?.name || '', role: r.role || '',
      action: r.action, context: r.context || {},
      code: r.error_code || '', message: r.error_message || '', details: r.error_details || '', hint: r.error_hint || '',
      createdAt: r.created_at
    }));
  },
  async clearClientErrors() {
    const { error } = await supabase.from('client_error_log').delete().eq('school_id', this.activeSchoolId);
    this._throwIfError('clear error log', error);
  },

  // Supabase/PostgREST caps a single response at a fixed number of rows
  // (1000 by default) regardless of how many rows actually match the
  // query — it is not an error, the response just silently stops there.
  // A school with enough exam sittings easily has more than 1000 rows in
  // `results` (one row per student, per subject, per sitting, building up
  // over terms/years), and `exams` or `students` can pass 1000 too for a
  // large or long-running school. Without paging past that cap, whatever
  // falls after row 1000 just never comes back from a fetch — a mark that
  // is genuinely saved in the database looks, from the Marks Entry
  // screen, exactly like it "disappeared" on the next refresh. This pages
  // through in batches of 1000 so nothing past the first page goes
  // missing. `buildQuery(from, to)` must return a FRESH query builder for
  // that page each call (a builder can't be re-awaited after use).
  async _fetchAllRows(buildQuery) {
    const PAGE = 1000;
    let from = 0;
    let rows = [];
    for (;;) {
      const { data, error } = await buildQuery(from, from + PAGE - 1);
      if (error) return { data: rows, error };
      rows = rows.concat(data || []);
      if (!data || data.length < PAGE) break;
      from += PAGE;
    }
    return { data: rows, error: null };
  },

  // ---- school-scoped bundle (what every view renders from) ----
  async current() {
    const schoolId = this.activeSchoolId;
    if (!schoolId) {
      return {
        settings: { schoolName: '', schoolCode: '', motto: '', term: 'Term 1', year: new Date().getFullYear(), gradingBands: [], headName: '' },
        classes: [], students: [], subjects: [], examTypes: [], exams: [], results: [], teacherSubjects: [], teacherClasses: [], teacherSubjectClasses: [], published: []
      };
    }

    // Load exams first, then load results by exam_id.  Using a nested
    // `exams!inner(...)` relationship for the results list can be fragile
    // with PostgREST/RLS changes: a mark may be written successfully but
    // disappear from the client bundle after a full refresh.  The exams
    // query is already school-scoped, so using its IDs gives us the same
    // school boundary without depending on the relationship join.
    const [schoolRes, classesRes, studentsRes, subjectsRes, examTypesRes, examsRes, teacherSubjectsRes, teacherClassesRes, teacherSubjectClassesRes, publishedRes] = await Promise.all([
      supabase.from('schools').select('*').eq('id', schoolId).single(),
      supabase.from('classes').select('*').eq('school_id', schoolId).order('name').order('stream'),
      // Paginated: a large or long-running school can have more students
      // than fit in one PostgREST response page. See _fetchAllRows above.
      this._fetchAllRows((from, to) =>
        supabase.from('students').select('*').eq('school_id', schoolId).order('name').range(from, to)),
      supabase.from('subjects').select('*').eq('school_id', schoolId).order('name'),
      supabase.from('exam_types').select('*').eq('school_id', schoolId).order('sort_order').order('name'),
      // Paginated: enough terms/years of exam sittings can pass one page
      // too — and if the exam list is cut short, every result tied to
      // the missing exams silently vanishes as well (see below).
      this._fetchAllRows((from, to) =>
        supabase.from('exams').select('*').eq('school_id', schoolId).range(from, to)),
      // Legacy flat list — kept for the one-time migration backfill only.
      // No permission check anywhere in the app or the database reads
      // this anymore; teacherSubjectClasses below is the source of
      // truth for "which subject(s) does this teacher teach, and in
      // which class(es)". See sql/026_teacher_subject_per_class.sql.
      supabase.from('teacher_subjects').select('*').eq('school_id', schoolId),
      // Same idea as teacher_subjects, but for classes — powers "My
      // Classes" / "Learners" / "Attendance" (homeroom) for a teacher
      // login. Independent of teacherSubjectClasses: a class teacher
      // may hold a class without teaching every subject in it, and a
      // subject teacher may teach a subject across classes they
      // aren't the class teacher of.
      supabase.from('teacher_classes').select('*').eq('school_id', schoolId),
      // The real, per-class subject assignment ("this teacher teaches
      // this subject IN THIS class") — see sql/026_teacher_subject_
      // per_class.sql. Drives Marks Entry, Assessments, Gradebook,
      // Competency Assessment and Broadsheet column-editing. Paginated:
      // (teacher x subject x class) rows can add up across a big staff.
      this._fetchAllRows((from, to) =>
        supabase.from('teacher_subject_classes').select('*').eq('school_id', schoolId).range(from, to)),
      // Which (class, exam type, term, year) sittings the admin has
      // published — this is what unlocks the Analysis page for teachers.
      supabase.from('published_results').select('*').eq('school_id', schoolId)
    ]);

    this._throwIfError('load school', schoolRes.error);
    this._throwIfError('load classes', classesRes.error);
    this._throwIfError('load students', studentsRes.error);
    this._throwIfError('load subjects', subjectsRes.error);
    this._throwIfError('load exam types', examTypesRes.error);
    this._throwIfError('load exams', examsRes.error);

    // Fetch results only after the school-scoped exam list is known.
    // This is deliberately a simple results -> exam_id filter so marks
    // survive a browser refresh reliably even when nested PostgREST joins
    // behave differently under RLS. Paginated for the same reason as
    // `exams` above: one row per student per subject per sitting adds up
    // fast, and this is the table where a silent page cut-off is most
    // directly "a mark that was definitely saved is no longer showing".
    const examIds = (examsRes.data || []).map(e => e.id).filter(Boolean);
    let resultsRes = { data: [], error: null };
    if (examIds.length) {
      resultsRes = await this._fetchAllRows((from, to) =>
        supabase.from('results').select('*').in('exam_id', examIds).range(from, to));
    }
    this._throwIfError('load results', resultsRes.error);
    this._throwIfError('load teacher subjects', teacherSubjectsRes.error);
    this._throwIfError('load teacher classes', teacherClassesRes.error);
    this._throwIfError('load teacher subject-class assignments', teacherSubjectClassesRes.error);
    this._throwIfError('load published results', publishedRes.error);

    return {
      settings: this._mapSchoolSettings(schoolRes.data),
      classes: (classesRes.data || []).map(this._mapClass),
      students: (studentsRes.data || []).map(this._mapStudent),
      subjects: (subjectsRes.data || []).map(this._mapSubject),
      examTypes: (examTypesRes.data || []).map(this._mapExamType),
      exams: (examsRes.data || []).map(this._mapExam),
      results: (resultsRes.data || []).map(this._mapResult),
      teacherSubjects: (teacherSubjectsRes.data || []).map(this._mapTeacherSubject),
      teacherClasses: (teacherClassesRes.data || []).map(this._mapTeacherClass),
      teacherSubjectClasses: (teacherSubjectClassesRes.data || []).map(this._mapTeacherSubjectClass),
      published: (publishedRes.data || []).map(this._mapPublished)
    };
  },
  // alias kept so any older call sites still work
  load() { return this.current(); },

  // ---- Schools (superadmin) ----
  async listSchools() {
    const { data, error } = await supabase.from('schools').select('*').order('name');
    this._throwIfError('list schools', error);
    return data;
  },
  async getSchool(id) {
    const { data, error } = await supabase.from('schools').select('*').eq('id', id).single();
    this._throwIfError('get school', error);
    return data;
  },
  async updateSchool(id, patch) {
    const dbPatch = {};
    if (patch.name !== undefined) dbPatch.name = patch.name;
    const { data, error } = await supabase.from('schools').update(dbPatch).eq('id', id).select().single();
    this._throwIfError('update school', error);
    return data;
  },
  // Goes through the manage-user Edge Function so the school's logins
  // (auth accounts) are deleted along with it, not left behind.
  async deleteSchool(id) {
    const result = await Auth.deleteSchoolAccount(id);
    if (!result || !result.ok) throw new Error((result && result.error) || 'Could not delete school');
  },
  // Freeze locks a school to read-only (superadmin unaffected) — for
  // accounts that haven't paid. `reason` is optional, shown to other
  // superadmins as a note (e.g. "Term 2 fees outstanding").
  async setSchoolFrozen(id, frozen, reason) {
    const dbPatch = {
      frozen,
      frozen_at: frozen ? new Date().toISOString() : null,
      frozen_reason: frozen ? (reason || '') : ''
    };
    const { data, error } = await supabase.from('schools').update(dbPatch).eq('id', id).select().single();
    this._throwIfError('update school frozen status', error);
    return data;
  },
  async schoolStats(id) {
    const [students, subjects, exams, users] = await Promise.all([
      supabase.from('students').select('id', { count: 'exact', head: true }).eq('school_id', id),
      supabase.from('subjects').select('id', { count: 'exact', head: true }).eq('school_id', id),
      supabase.from('exams').select('id', { count: 'exact', head: true }).eq('school_id', id),
      supabase.from('profiles').select('id', { count: 'exact', head: true }).eq('school_id', id)
    ]);
    return { students: students.count || 0, subjects: subjects.count || 0, exams: exams.count || 0, users: users.count || 0 };
  },

  // ---- Users / logins (profiles table + Edge Function for auth) ----
  async listUsersForSchool(schoolId) {
    const { data, error } = await supabase.from('profiles').select('*').eq('school_id', schoolId).order('name');
    this._throwIfError('list users', error);
    return data.map(u => ({ id: u.id, name: u.name, role: u.role, schoolId: u.school_id, sectionScope: u.section_scope || '', sectionScopes: Array.isArray(u.section_scopes) ? u.section_scopes : (u.section_scope ? [u.section_scope] : []), createdAt: u.created_at || null }));
  },
  // Creating/deleting logins and resetting other people's passwords go
  // through Auth.manageUser(...) (calls the manage-user Edge Function)
  // because they require the service role key, which never reaches the
  // browser. Editing name/role/section only (not password) can go direct:
  async updateUserProfile(id, patch) {
    const result = await Auth.updateManagedUserProfile(id, {
      name: patch.name, role: patch.role, sectionScopes: patch.sectionScopes
    });
    if (!result.ok) throw new Error(result.error || 'Could not update profile');
    const users = await this.listUsersForSchool(this.activeSchoolId);
    return users.find(u => u.id === id) || null;
  },
  // Super Admin editing an Admin account (name + level access) goes through
  // the dedicated 'updateAdminProfile' action (see Auth.updateSuperAdminAdminProfile
  // / manage-user Edge Function), which is restricted to superadmin -> admin
  // targets only and can never demote the account. This wrapper was missing,
  // which is why "Edit" on an Admin row failed to save for Super Admins.
  async updateSuperAdminAdminProfile(id, patch) {
    const result = await Auth.updateSuperAdminAdminProfile(id, {
      name: patch.name, role: 'admin', sectionScopes: patch.sectionScopes
    });
    if (!result.ok) throw new Error(result.error || 'Could not update admin profile');
    const users = await this.listUsersForSchool(this.activeSchoolId);
    return users.find(u => u.id === id) || null;
  },

  // ---- Classes / Streams ----
  async addClass(c) {
    const { data, error } = await supabase.from('classes').insert({
      school_id: this.activeSchoolId, name: c.name.trim(), stream: (c.stream || '').trim(), teacher_name: (c.teacherName || '').trim()
    }).select().single();
    this._throwIfError('add class', error);
    return this._mapClass(data);
  },
  async updateClass(id, patch) {
    const dbPatch = {};
    if (patch.name !== undefined) dbPatch.name = patch.name.trim();
    if (patch.stream !== undefined) dbPatch.stream = (patch.stream || '').trim();
    if (patch.teacherName !== undefined) dbPatch.teacher_name = (patch.teacherName || '').trim();
    const { data, error } = await supabase.from('classes').update(dbPatch).eq('id', id).select().single();
    this._throwIfError('update class', error);
    return this._mapClass(data);
  },
  async deleteClass(id) {
    // Note: this only removes the class/stream entry itself — any
    // students or exams already using that class name as text are
    // untouched (klass is stored as plain text, not a foreign key).
    const { error } = await supabase.from('classes').delete().eq('id', id);
    this._throwIfError('delete class', error);
  },

  // ---- Students ----
  async addStudent(s) {
    const { data, error } = await supabase.from('students').insert({
      school_id: this.activeSchoolId, name: s.name.trim(), admission_no: (s.admissionNo || '').trim(), klass: s.klass.trim(),
      gender: (s.gender || '').trim(),
      parent_name: (s.parentName || '').trim(), parent_phone: (s.parentPhone || '').trim(), parent_email: (s.parentEmail || '').trim()
    }).select().single();
    this._throwIfError('add student', error);
    return this._mapStudent(data);
  },
  async updateStudent(id, patch) {
    const dbPatch = {};
    if (patch.name !== undefined) dbPatch.name = patch.name;
    if (patch.admissionNo !== undefined) dbPatch.admission_no = patch.admissionNo;
    if (patch.klass !== undefined) dbPatch.klass = patch.klass;
    if (patch.gender !== undefined) dbPatch.gender = patch.gender;
    if (patch.parentName !== undefined) dbPatch.parent_name = (patch.parentName || '').trim();
    if (patch.parentPhone !== undefined) dbPatch.parent_phone = (patch.parentPhone || '').trim();
    if (patch.parentEmail !== undefined) dbPatch.parent_email = (patch.parentEmail || '').trim();
    const { data, error } = await supabase.from('students').update(dbPatch).eq('id', id).select().single();
    this._throwIfError('update student', error);
    return this._mapStudent(data);
  },
  async deleteStudent(id) {
    // results for this student cascade-delete automatically (FK on delete cascade)
    const { error } = await supabase.from('students').delete().eq('id', id);
    this._throwIfError('delete student', error);
  },

  _chunks(arr, n = 100) {
    const out = [];
    for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
    return out;
  },

  // "Promote" — move a batch of learners into a new class and, by default,
  // take their EXAMS AND MARKS with them, so nothing is left behind under the
  // old class and there is no separate "Move exams" step afterwards.
  //   opts.carryExams (default true) — set false to move only the learners.
  // Returns { students, carried: { relabelled, merged, created, marks } }.
  async promoteStudents(studentIds, newKlass, opts = {}) {
    const empty = { relabelled: 0, merged: 0, created: 0, marks: 0 };
    if (!studentIds.length) return { students: [], carried: empty };
    const target = newKlass.trim();

    // where each learner is BEFORE the move (needed to find their exams)
    const before = [];
    for (const ids of this._chunks(studentIds)) {
      const { data, error } = await supabase.from('students').select('id,klass').in('id', ids);
      this._throwIfError('read learners before promote', error);
      before.push(...(data || []));
    }

    const moved = [];
    for (const ids of this._chunks(studentIds)) {
      const { data, error } = await supabase.from('students').update({ klass: target }).in('id', ids).select();
      this._throwIfError('promote students', error);
      moved.push(...(data || []));
    }

    const carried = { ...empty };
    if (opts.carryExams !== false) {
      const byFrom = new Map();
      before.forEach(r => { if (r.klass !== target) { if (!byFrom.has(r.klass)) byFrom.set(r.klass, []); byFrom.get(r.klass).push(r.id); } });
      for (const [from, ids] of byFrom) {
        const r = await this._carryExams(from, target, ids);
        carried.relabelled += r.relabelled; carried.merged += r.merged; carried.created += r.created; carried.marks += r.marks;
      }
    }
    return { students: moved.map(this._mapStudent), carried };
  },

  // Carry the exams/marks of learners who have just moved from `from` to
  // `target`. An exam is (class, subject, type, term, year), so for each exam
  // of the old class:
  //   • nobody is left behind and the target has no such exam  -> the exam is
  //     simply re-labelled to the new class (dates, publish lock and the
  //     "sent to parents" log come along);
  //   • the target already has that exam (e.g. merging two streams) -> the
  //     learners' marks are moved into it;
  //   • only some learners moved (the rest stay)  -> a copy of the exam is
  //     created in the new class and just the moved learners' marks go there.
  // Marks are never overwritten: if a learner already has a mark in the
  // target exam, it is kept.
  async _carryExams(from, target, movedIds) {
    const school = this.activeSchoolId;
    const stats = { relabelled: 0, merged: 0, created: 0, marks: 0 };
    const moved = new Set(movedIds);

    const rem = await supabase.from('students').select('id', { count: 'exact', head: true })
      .eq('school_id', school).eq('klass', from);
    this._throwIfError('count learners left behind', rem.error);
    const remaining = rem.count || 0;

    const [srcRes, tgtRes] = await Promise.all([
      supabase.from('exams').select('*').eq('school_id', school).eq('klass', from),
      supabase.from('exams').select('*').eq('school_id', school).eq('klass', target)
    ]);
    this._throwIfError('read exams to carry', srcRes.error);
    this._throwIfError('read target class exams', tgtRes.error);
    const srcExams = srcRes.data || [];
    if (!srcExams.length) return stats;

    const key = e => `${e.subject_id}|${e.type}|${e.term}|${e.year}`;
    const sitting = e => `${e.type}|${e.term}|${e.year}`;
    const tgtMap = new Map((tgtRes.data || []).map(e => [key(e), e]));

    // every mark belonging to the old class's exams
    const resByExam = new Map();
    for (const ids of this._chunks(srcExams.map(e => e.id))) {
      const { data, error } = await this._fetchAllRows((f, t) =>
        supabase.from('results').select('id,exam_id,student_id').in('exam_id', ids).range(f, t));
      this._throwIfError('read marks to carry', error);
      (data || []).forEach(r => { if (!resByExam.has(r.exam_id)) resByExam.set(r.exam_id, []); resByExam.get(r.exam_id).push(r); });
    }

    const seen = new Set();         // sittings we touched
    const stillInFrom = new Set();  // sittings that still have an exam in the old class
    for (const E of srcExams) {
      const sk = sitting(E);
      seen.add(sk);
      const rs = resByExam.get(E.id) || [];
      const movedRs = rs.filter(r => moved.has(r.student_id));
      const outsiders = rs.length - movedRs.length;
      let T = tgtMap.get(key(E));
      const targetExisted = !!T;

      if (!T) {
        if (remaining === 0 && outsiders === 0) {
          const { error } = await supabase.from('exams').update({ klass: target }).eq('id', E.id);
          this._throwIfError('move exam to the new class', error);
          tgtMap.set(key(E), { ...E, klass: target });
          stats.relabelled++;
          continue;
        }
        if (!movedRs.length) { stillInFrom.add(sk); continue; }
        const ins = await supabase.from('exams').insert({
          school_id: school, type: E.type, term: E.term, year: E.year, klass: target,
          subject_id: E.subject_id, total_marks: E.total_marks, exam_date: E.exam_date
        }).select().single();
        this._throwIfError('create exam in the new class', ins.error);
        T = ins.data; tgtMap.set(key(E), T); stats.created++;
      }

      // move the marks (keep any mark the learner already has in the target)
      const have = await supabase.from('results').select('student_id').eq('exam_id', T.id);
      this._throwIfError('read target marks', have.error);
      const haveSet = new Set((have.data || []).map(r => r.student_id));
      const toMove = movedRs.filter(r => !haveSet.has(r.student_id));
      for (const ids of this._chunks(toMove.map(r => r.id))) {
        const { error } = await supabase.from('results').update({ exam_id: T.id }).in('id', ids);
        this._throwIfError('move marks to the new class', error);
      }
      stats.marks += toMove.length;
      if (targetExisted && toMove.length) stats.merged++;

      const leftover = rs.length - toMove.length;
      if (remaining === 0 && leftover === 0) {
        const { error } = await supabase.from('exams').delete().eq('id', E.id);
        this._throwIfError('tidy up the old exam', error);
      } else {
        stillInFrom.add(sk);
      }
    }

    // Sittings that have fully left the old class: move the "published" lock
    // and the parent-notification log with them.
    for (const sk of seen) {
      if (stillInFrom.has(sk)) continue;
      const [type, term, year] = sk.split('|');
      const q = (t) => supabase.from(t).select('id').eq('school_id', school).eq('type', type).eq('term', term).eq('year', Number(year));
      const hasTarget = await q('published_results').eq('klass', target);
      this._throwIfError('check published lock', hasTarget.error);
      if ((hasTarget.data || []).length) {
        await supabase.from('published_results').delete().eq('school_id', school).eq('klass', from).eq('type', type).eq('term', term).eq('year', Number(year));
      } else {
        const { error } = await supabase.from('published_results').update({ klass: target })
          .eq('school_id', school).eq('klass', from).eq('type', type).eq('term', term).eq('year', Number(year));
        this._throwIfError('move published lock', error);
      }
      const nt = await supabase.from('result_notifications').update({ klass: target })
        .eq('school_id', school).eq('klass', from).eq('type', type).eq('term', term).eq('year', Number(year));
      this._throwIfError('move notification log', nt.error);
    }
    return stats;
  },

  // Bulk insert for CSV/Excel import — one network call instead of N.
  async addStudentsBulk(records) {
    const rows = records.map(r => ({
      school_id: this.activeSchoolId,
      name: r.name.trim(),
      admission_no: (r.admissionNo || '').trim(),
      klass: r.klass.trim(),
      gender: (r.gender || '').trim(),
      parent_name: (r.parentName || '').trim(),
      parent_phone: (r.parentPhone || '').trim(),
      parent_email: (r.parentEmail || '').trim()
    }));
    const { data, error } = await supabase.from('students').insert(rows).select();
    this._throwIfError('bulk add students', error);
    return (data || []).map(this._mapStudent);
  },

  // ---- Parent result notifications (log of "sent" messages, so the
  // Send Results to Parents screen can show who's been contacted for
  // a given sitting). Sending itself happens on-device (WhatsApp/SMS/
  // email links) — this table just tracks that it happened.
  _mapNotification: (r) => ({
    id: r.id, studentId: r.student_id, klass: r.klass, type: r.type, term: r.term, year: r.year,
    channel: r.channel, sentAt: r.sent_at, sentBy: r.sent_by
  }),
  async notificationsFor(klass, type, term, year) {
    const { data, error } = await supabase.from('result_notifications').select('*')
      .eq('school_id', this.activeSchoolId).eq('klass', klass).eq('type', type).eq('term', term).eq('year', year);
    this._throwIfError('load notifications', error);
    return (data || []).map(this._mapNotification);
  },
  async logNotification({ studentId, klass, type, term, year, channel }) {
    const user = Auth.currentUser();
    const { data, error } = await supabase.from('result_notifications').insert({
      school_id: this.activeSchoolId, student_id: studentId, klass, type, term, year, channel,
      sent_by: user ? user.id : null
    }).select().single();
    this._throwIfError('log notification', error);
    return this._mapNotification(data);
  },
  async clearNotification(id) {
    const { error } = await supabase.from('result_notifications').delete().eq('id', id);
    this._throwIfError('clear notification', error);
  },

  // ---- Subjects ----
  async addSubject(s) {
    const { data, error } = await supabase.from('subjects').insert({
      school_id: this.activeSchoolId, name: s.name.trim(), code: (s.code || '').trim().toUpperCase(), section: s.section || ''
    }).select().single();
    this._throwIfError('add subject', error);
    return this._mapSubject(data);
  },
  async updateSubject(id, s) {
    const dbPatch = {};
    if (s.name !== undefined) dbPatch.name = s.name.trim();
    if (s.code !== undefined) dbPatch.code = (s.code || '').trim().toUpperCase();
    if (s.section !== undefined) dbPatch.section = s.section || '';
    const { data, error } = await supabase.from('subjects').update(dbPatch).eq('id', id).select().single();
    this._throwIfError('update subject', error);
    return this._mapSubject(data);
  },
  async deleteSubject(id) {
    // exams (and their results) under this subject cascade-delete automatically
    const { error } = await supabase.from('subjects').delete().eq('id', id);
    this._throwIfError('delete subject', error);
  },
  // Combine two subject records into one WITHOUT losing any recorded
  // mark — see sql/028_merge_subjects.sql for exactly what this does.
  // keepId survives; removeId's exams/results are moved onto it (or
  // merged into matching exams where one already exists), and
  // removeId itself is deleted once nothing references it any more.
  async mergeSubjects(keepId, removeId) {
    const { data, error } = await supabase.rpc('merge_subjects', { p_keep_id: keepId, p_remove_id: removeId });
    this._throwIfError('merge subjects', error);
    return data;
  },

  // ---- Exam types (admin-defined sittings, e.g. Opener/Midterm/Endterm) ----
  async addExamType(t) {
    const { data, error } = await supabase.from('exam_types').insert({
      school_id: this.activeSchoolId, name: t.name.trim(), sort_order: Number(t.sortOrder) || 0
    }).select().single();
    this._throwIfError('add exam type', error);
    return this._mapExamType(data);
  },
  async updateExamType(id, patch) {
    const dbPatch = {};
    if (patch.name !== undefined) dbPatch.name = patch.name.trim();
    if (patch.sortOrder !== undefined) dbPatch.sort_order = Number(patch.sortOrder) || 0;
    const { data, error } = await supabase.from('exam_types').update(dbPatch).eq('id', id).select().single();
    this._throwIfError('update exam type', error);
    return this._mapExamType(data);
  },
  async deleteExamType(id) {
    // Note: this only removes the exam-type entry itself — any exams
    // already created with that type text are untouched (exams.type is
    // stored as plain text, not a foreign key), matching how Classes work.
    const { error } = await supabase.from('exam_types').delete().eq('id', id);
    this._throwIfError('delete exam type', error);
  },

  // ---- Teacher <-> subject assignments ("see/edit their subjects only") ----
  // LEGACY — kept only so old code that might still call it doesn't
  // throw; no RLS policy consults teacher_subjects anymore, and the
  // admin UI ("Manage subjects") no longer writes to it either. Use
  // setTeacherSubjectsForClass below instead. See
  // sql/026_teacher_subject_per_class.sql.
  async setTeacherSubjects(teacherId, subjectIds) {
    const { error: delErr } = await supabase.from('teacher_subjects').delete().eq('teacher_id', teacherId);
    this._throwIfError('clear teacher subjects', delErr);
    if (!subjectIds.length) return [];
    const rows = subjectIds.map(subjectId => ({ school_id: this.activeSchoolId, teacher_id: teacherId, subject_id: subjectId }));
    const { data, error } = await supabase.from('teacher_subjects').insert(rows).select();
    this._throwIfError('save teacher subjects', error);
    return (data || []).map(this._mapTeacherSubject);
  },

  // ---- Teacher <-> (subject, class) assignments — the real, per-level
  // scoping. "Which subject(s) does this teacher teach, and in which
  // class(es)?" Replaces the old flat, class-blind teacher_subjects
  // for every permission check (RLS + teacherScope() in views.js).
  //
  // subjectIdsByClass: { [classId]: string[] of subjectIds } — the
  // COMPLETE desired assignment for this teacher, across every class
  // being edited in one save (the "Manage subjects" modal edits one
  // teacher's whole assignment at once, class by class). Classes not
  // present in the object are left untouched — pass an empty array
  // for a class to clear just that class's subjects.
  async setTeacherSubjectClasses(teacherId, subjectIdsByClass) {
    const classIds = Object.keys(subjectIdsByClass);
    if (classIds.length) {
      const { error: delErr } = await supabase.from('teacher_subject_classes')
        .delete().eq('teacher_id', teacherId).in('class_id', classIds);
      this._throwIfError('clear teacher subject-class assignments', delErr);
    }
    const rows = [];
    classIds.forEach(classId => {
      (subjectIdsByClass[classId] || []).forEach(subjectId => {
        rows.push({ school_id: this.activeSchoolId, teacher_id: teacherId, subject_id: subjectId, class_id: classId });
      });
    });
    if (!rows.length) return [];
    const { data, error } = await supabase.from('teacher_subject_classes').insert(rows).select();
    this._throwIfError('save teacher subject-class assignments', error);
    return (data || []).map(this._mapTeacherSubjectClass);
  },

  // Convenience for adding/removing just ONE (subject, class) pair —
  // used by the "Manage subjects" modal's per-class add/remove chips
  // so a change to one class never touches another class's rows.
  async addTeacherSubjectClass(teacherId, subjectId, classId) {
    const { data, error } = await supabase.from('teacher_subject_classes')
      .insert({ school_id: this.activeSchoolId, teacher_id: teacherId, subject_id: subjectId, class_id: classId })
      .select().single();
    this._throwIfError('add teacher subject-class assignment', error);
    return this._mapTeacherSubjectClass(data);
  },
  async removeTeacherSubjectClass(teacherId, subjectId, classId) {
    const { error } = await supabase.from('teacher_subject_classes')
      .delete().eq('teacher_id', teacherId).eq('subject_id', subjectId).eq('class_id', classId);
    this._throwIfError('remove teacher subject-class assignment', error);
  },

  // ---- Exams ----
  // An exam is one (class, subject, exam type, term, year). Creating a second
  // one with the same five values would overlap the first (two sets of marks
  // for the same paper), so it is refused here and, as a backstop, by the
  // unique index in sql/039_exam_no_overlap.sql.
  async _findOverlappingExam({ klass, subjectId, type, term, year }, excludeId) {
    let q = supabase.from('exams').select('id')
      .eq('school_id', this.activeSchoolId)
      .eq('klass', String(klass).trim()).eq('subject_id', subjectId)
      .eq('type', type).eq('term', term).eq('year', Number(year));
    if (excludeId) q = q.neq('id', excludeId);
    const { data, error } = await q.limit(1);
    this._throwIfError('check for an existing exam', error);
    return (data || [])[0] || null;
  },
  _overlapMessage(e) {
    return `${e.type} for this subject already exists for ${String(e.klass).trim()} in ${e.term} ${e.year}. Edit that exam instead, or choose a different term, year or exam type.`;
  },
  async addExam(e, opts = {}) {
    if (!opts.skipCheck && await this._findOverlappingExam(e)) throw new Error(this._overlapMessage(e));
    const { data, error } = await supabase.from('exams').insert({
      school_id: this.activeSchoolId, type: e.type, term: e.term, year: e.year, klass: e.klass.trim(),
      subject_id: e.subjectId, total_marks: Number(e.totalMarks) || 100, exam_date: e.date || null
    }).select().single();
    if (error && error.code === '23505') throw new Error(this._overlapMessage(e));
    this._throwIfError('add exam', error);
    return this._mapExam(data);
  },
  async updateExam(id, patch) {
    const dbPatch = {};
    if (patch.type !== undefined) dbPatch.type = patch.type;
    if (patch.term !== undefined) dbPatch.term = patch.term;
    if (patch.year !== undefined) dbPatch.year = patch.year;
    if (patch.klass !== undefined) dbPatch.klass = patch.klass;
    if (patch.subjectId !== undefined) dbPatch.subject_id = patch.subjectId;
    if (patch.totalMarks !== undefined) dbPatch.total_marks = patch.totalMarks;
    if (patch.date !== undefined) dbPatch.exam_date = patch.date || null;
    // Only re-check when something that identifies the exam is changing.
    const identity = ['type', 'term', 'year', 'klass', 'subjectId'];
    if (identity.some(k => patch[k] !== undefined)) {
      const { data: cur } = await supabase.from('exams').select('type,term,year,klass,subject_id').eq('id', id).single();
      if (cur) {
        const merged = {
          type: patch.type ?? cur.type, term: patch.term ?? cur.term, year: patch.year ?? cur.year,
          klass: patch.klass ?? cur.klass, subjectId: patch.subjectId ?? cur.subject_id
        };
        if (await this._findOverlappingExam(merged, id)) throw new Error(this._overlapMessage(merged));
      }
    }
    const { data, error } = await supabase.from('exams').update(dbPatch).eq('id', id).select().single();
    if (error && error.code === '23505') throw new Error('Another exam already exists for that class, subject, type, term and year.');
    this._throwIfError('update exam', error);
    return this._mapExam(data);
  },
  // Move whole sittings of exams from one class label to another (e.g. last
  // year's "Grade 9" exams -> "Graduated", so "Grade 9" is clean for the new
  // intake). Results stay attached to the learners — only exams.klass changes.
  // Published locks and the "sent to parents" log follow the sitting so the
  // sitting stays published and nothing is orphaned under the old class name.
  // sittings: [{ type, term, year }]
  async moveExams(fromKlass, toKlass, sittings) {
    const target = (toKlass || '').trim();
    if (!target || target === fromKlass) throw new Error('Pick a different target class');
    let moved = 0;
    for (const s of sittings) {
      const { data, error } = await supabase.from('exams')
        .update({ klass: target })
        .eq('school_id', this.activeSchoolId).eq('klass', fromKlass)
        .eq('type', s.type).eq('term', s.term).eq('year', Number(s.year))
        .select('id');
      this._throwIfError('move exams', error);
      moved += (data || []).length;
      // carry the published lock + parent-notification log with the sitting
      const pub = await supabase.from('published_results')
        .update({ klass: target })
        .eq('school_id', this.activeSchoolId).eq('klass', fromKlass)
        .eq('type', s.type).eq('term', s.term).eq('year', Number(s.year));
      this._throwIfError('move published sitting', pub.error);
      const nt = await supabase.from('result_notifications')
        .update({ klass: target })
        .eq('school_id', this.activeSchoolId).eq('klass', fromKlass)
        .eq('type', s.type).eq('term', s.term).eq('year', Number(s.year));
      this._throwIfError('move notification log', nt.error);
    }
    return moved;
  },
  async deleteExam(id) {
    const { error } = await supabase.from('exams').delete().eq('id', id);
    this._throwIfError('delete exam', error);
  },

  // ---- Results ----
  // marks === '' clears/deletes the result (student didn't sit the exam).
  // Network hiccups (browser TypeError: Failed to fetch) are retried here so
  // a temporary connection drop does not make a perfectly valid mark look
  // lost. Database/RLS errors are NOT retried and are surfaced immediately.
  async setResult(examId, studentId, marks) {
    const isNetworkError = (err) => {
      const msg = String(err?.message || err || '').toLowerCase();
      return err?.name === 'TypeError' && msg.includes('failed to fetch')
        || msg.includes('networkerror')
        || msg.includes('network request failed')
        || msg.includes('load failed')
        || msg.includes('fetch failed');
    };

    const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    const withNetworkRetry = async (operation, label) => {
      let lastError = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const result = await operation();
          if (result?.error) {
            // Supabase/PostgREST errors are real database responses; do not
            // retry them as if they were browser connectivity failures.
            this._throwIfError(label, result.error);
          }
          return result;
        } catch (err) {
          lastError = err;
          if (!isNetworkError(err) || attempt === 3) throw err;
          await wait(350 * attempt);
        }
      }
      throw lastError;
    };

    if (marks === '' || marks === null || marks === undefined) {
      await withNetworkRetry(
        () => supabase.from('results').delete().eq('exam_id', examId).eq('student_id', studentId),
        'clear result'
      );
      return null;
    }

    const numericMarks = Number(marks);
    if (!Number.isFinite(numericMarks)) {
      throw Object.assign(new Error('Marks must be a valid number.'), { label: 'save result' });
    }

    const write = await withNetworkRetry(
      () => supabase.from('results')
        .upsert({ exam_id: examId, student_id: studentId, marks: numericMarks }, { onConflict: 'exam_id,student_id' })
        .select('id,exam_id,student_id,marks')
        .single(),
      'save result'
    );

    // Do not report “Saved” until the database can read the exact row back.
    // This also protects the refresh/load path: a successful UI write must
    // correspond to a row that can actually be read back by this account.
    const verify = await withNetworkRetry(
      () => supabase.from('results')
        .select('id,exam_id,student_id,marks')
        .eq('exam_id', examId)
        .eq('student_id', studentId)
        .single(),
      'verify saved result'
    );

    if (!verify.data || Number(verify.data.marks) !== numericMarks) {
      const e = new Error('The mark was not confirmed in the database after saving.');
      e.label = 'verify saved result';
      e.code = 'SAVE_VERIFY_FAILED';
      throw e;
    }
    return this._mapResult(verify.data || write.data);
  },

  // ---- Settings (per school) ----
  async updateSettings(patch) {
    const dbPatch = {};
    if (patch.schoolName !== undefined) dbPatch.name = patch.schoolName;
    if (patch.schoolCode !== undefined) dbPatch.code = patch.schoolCode;
    if (patch.motto !== undefined) dbPatch.motto = patch.motto;
    if (patch.term !== undefined) dbPatch.term = patch.term;
    if (patch.year !== undefined) dbPatch.year = patch.year;
    if (patch.headName !== undefined) dbPatch.head_name = patch.headName;
    if (patch.closingDate !== undefined) dbPatch.closing_date = patch.closingDate;
    if (patch.openingDate !== undefined) dbPatch.opening_date = patch.openingDate;
    const { data, error } = await supabase.from('schools').update(dbPatch).eq('id', this.activeSchoolId).select().single();
    this._throwIfError('update settings', error);
    return this._mapSchoolSettings(data);
  },
  async setGradingBands(bands) {
    const { error } = await supabase.from('schools').update({ grading_bands: bands }).eq('id', this.activeSchoolId);
    this._throwIfError('save grading bands', error);
  },

  // ---- Published results ("release" a sitting to teachers once every
  // subject's marks are entered — see js/analysis.js for the UI) ----
  async publishResults(klass, type, term, year) {
    const { data, error } = await supabase.from('published_results')
      .upsert({
        school_id: this.activeSchoolId, klass, type, term, year: Number(year),
        published_at: new Date().toISOString(), published_by: Auth.currentUser()?.id || null
      }, { onConflict: 'school_id,klass,type,term,year' })
      .select().single();
    this._throwIfError('publish results', error);
    return this._mapPublished(data);
  },
  async unpublishResults(id) {
    const { error } = await supabase.from('published_results').delete().eq('id', id);
    this._throwIfError('unpublish results', error);
  },

  // ---- Teacher <-> class assignments ----
  // LEGACY — teacher_classes is a many-to-many table; kept so old data
  // isn't lost, but no permission check anywhere reads it anymore. A
  // class's actual class teacher (for Attendance / Add Learner — see
  // sql/027_single_class_teacher.sql) is the single classes.class_
  // teacher_id, set via setClassTeacher/setTeacherHomeroomClasses
  // below. This method no longer has any UI caller.
  async setTeacherClasses(teacherId, classIds) {
    const { error: delErr } = await supabase.from('teacher_classes').delete().eq('teacher_id', teacherId);
    this._throwIfError('clear teacher classes', delErr);
    if (!classIds.length) return [];
    const rows = classIds.map(classId => ({ school_id: this.activeSchoolId, teacher_id: teacherId, class_id: classId }));
    const { data, error } = await supabase.from('teacher_classes').insert(rows).select();
    this._throwIfError('save teacher classes', error);
    return (data || []).map(this._mapTeacherClass);
  },

  // Make `teacherId` the class teacher of `classId` — a class can only
  // have ONE, so this silently takes over from whoever had it before
  // (the "Manage classes" modal shows the current owner so an admin
  // doesn't do this by accident). Pass teacherId = null to clear it.
  async setClassTeacher(classId, teacherId) {
    const { data, error } = await supabase.from('classes').update({ class_teacher_id: teacherId || null }).eq('id', classId).select().single();
    this._throwIfError('set class teacher', error);
    return this._mapClass(data);
  },

  // Bulk version for the "Manage classes" modal — classIds is the
  // COMPLETE set of classes this teacher should be class teacher of.
  // Any OTHER class currently owned by this teacher but missing from
  // classIds is cleared to no class teacher.
  async setTeacherHomeroomClasses(teacherId, classIds) {
    const want = new Set(classIds);
    const { data: currentlyOwned, error: curErr } = await supabase.from('classes').select('id').eq('class_teacher_id', teacherId);
    this._throwIfError('load current class teacher assignments', curErr);
    const toClear = (currentlyOwned || []).map(r => r.id).filter(id => !want.has(id));
    if (toClear.length) {
      const { error: clearErr } = await supabase.from('classes').update({ class_teacher_id: null }).in('id', toClear);
      this._throwIfError('clear class teacher assignments', clearErr);
    }
    if (classIds.length) {
      const { error: setErr } = await supabase.from('classes').update({ class_teacher_id: teacherId }).in('id', classIds);
      this._throwIfError('save class teacher assignments', setErr);
    }
  },

  // ---- Attendance ----
  async attendanceFor(klass, date) {
    const { data, error } = await supabase.from('attendance').select('*')
      .eq('school_id', this.activeSchoolId).eq('klass', klass).eq('att_date', date);
    this._throwIfError('load attendance', error);
    return (data || []).map(this._mapAttendance);
  },
  // Summary rows (one per date) for a class over a date range — powers
  // the attendance history/percentage view.
  async attendanceRange(klass, fromDate, toDate) {
    let q = supabase.from('attendance').select('*').eq('school_id', this.activeSchoolId).eq('klass', klass);
    if (fromDate) q = q.gte('att_date', fromDate);
    if (toDate) q = q.lte('att_date', toDate);
    const { data, error } = await q.order('att_date', { ascending: false });
    this._throwIfError('load attendance range', error);
    return (data || []).map(this._mapAttendance);
  },
  // Bulk upsert — one network call for the whole class register on a given day.
  async saveAttendanceBulk(klass, date, entries) {
    const user = Auth.currentUser();
    const rows = entries.map(e => ({
      school_id: this.activeSchoolId, klass, att_date: date, student_id: e.studentId,
      status: e.status, remarks: (e.remarks || '').trim(), marked_by: user ? user.id : null
    }));
    const { data, error } = await supabase.from('attendance')
      .upsert(rows, { onConflict: 'klass,att_date,student_id' }).select();
    this._throwIfError('save attendance', error);
    return (data || []).map(this._mapAttendance);
  },
  async deleteAttendanceRecord(id) {
    const { error } = await supabase.from('attendance').delete().eq('id', id);
    this._throwIfError('delete attendance record', error);
  },

  // ---- Competency Assessment (CBC strand ratings, EE/ME/AE/BE) ----
  async competenciesFor(subjectId, term, year) {
    const { data, error } = await supabase.from('competency_assessments').select('*')
      .eq('school_id', this.activeSchoolId).eq('subject_id', subjectId).eq('term', term).eq('year', year);
    this._throwIfError('load competencies', error);
    return (data || []).map(this._mapCompetency);
  },
  async saveCompetency(c) {
    const user = Auth.currentUser();
    const { data, error } = await supabase.from('competency_assessments')
      .upsert({
        school_id: this.activeSchoolId, student_id: c.studentId, subject_id: c.subjectId,
        term: c.term, year: Number(c.year), strand: c.strand.trim(), sub_strand: (c.subStrand || '').trim(),
        rating: c.rating, remarks: (c.remarks || '').trim(), assessed_by: user ? user.id : null,
        updated_at: new Date().toISOString()
      }, { onConflict: 'student_id,subject_id,term,year,strand,sub_strand' })
      .select().single();
    this._throwIfError('save competency', error);
    return this._mapCompetency(data);
  },
  async deleteCompetency(id) {
    const { error } = await supabase.from('competency_assessments').delete().eq('id', id);
    this._throwIfError('delete competency', error);
  },

  // ---- Backup (export only — see README for why import/reset were dropped) ----
  async exportSchoolJSON() {
    const data = await this.current();
    return JSON.stringify(data, null, 2);
  }
};
