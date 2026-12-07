/* ============================================================
   Copyright (c) 2026 B~CBE Analytics. All rights reserved.

   import.js — bulk student import from CSV or Excel.
   CSV is parsed natively (works fully offline).
   Excel (.xlsx/.xls) is parsed via the SheetJS library loaded
   in index.html — that needs an internet connection on first
   use in a session; after that the browser caches it.
   ============================================================ */

const Importer = {

  // Minimal CSV parser: handles quoted fields, commas & newlines inside quotes.
  parseCSV(text) {
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (inQuotes) {
        if (c === '"') {
          if (text[i + 1] === '"') { field += '"'; i++; }
          else { inQuotes = false; }
        } else {
          field += c;
        }
      } else {
        if (c === '"') inQuotes = true;
        else if (c === ',') { row.push(field); field = ''; }
        else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
        else if (c === '\r') { /* skip, \n handles the break */ }
        else field += c;
      }
    }
    if (field.length || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(cell => cell.trim() !== ''));
  },

  // The columns the system stores for a learner, in the order used by the
  // downloadable template. Anything else in the file is ignored.
  STUDENT_COLUMNS: ['Name', 'Admission No.', 'Class', 'Gender', 'Parent Name', 'Parent Phone', 'Parent Email'],

  downloadStudentTemplate(klass) {
    const c = klass || 'Grade 7';
    UI.downloadCSV('students-import-template', this.STUDENT_COLUMNS, [
      ['Amina Wanjiru', '2026-001', c, 'F', 'Mary Wanjiru', '0712345678', 'mary@example.com'],
      ['Brian Otieno', '2026-002', c, 'M', 'Peter Otieno', '0723456789', '']
    ]);
  },

  // Turn a 2D array of rows into {name, admissionNo, klass, gender,
  // parentName, parentPhone, parentEmail} records — the same fields as the
  // Add/Edit student form. Headers are matched by meaning, not position, so
  // "Learner Name", "Adm No", "Grade", "Sex", "Guardian Phone" etc. all work.
  // With no header row the order is the template's:
  // Name, Admission No., Class, Gender, Parent Name, Parent Phone, Parent Email.
  // Gender is optional: M/F/Male/Female (any case) becomes M/F, else blank.
  rowsToStudents(rows, defaultKlass) {
    if (!rows.length) return { records: [], skipped: 0 };

    const norm = s => (s || '').toString().trim().toLowerCase();
    const headerCandidates = rows[0].map(norm);
    const isParent = h => /parent|guardian|mother|father|next of kin|contact/.test(h);
    // A header cell is a short column title ("Name", "Adm No", "Grade",
    // "Guardian Phone"), not a value such as "Grade 8" — so a first row of
    // real data is not mistaken for a header.
    const headerCell = h => /^(full\s*)?((learner|student|pupil)\s*)?(full\s*)?name$|admission|^adm\b|^reg(istration)?\b|^(class|grade|stream|form)(\s*\/.*)?$|^(gender|sex)$|phone|mobile|e-?mail|parent|guardian|^(mother|father)/.test(h);
    const headerHits = headerCandidates.filter(headerCell).length;
    const looksLikeHeader = headerHits >= 2 || (headerHits >= 1 && rows[0].length <= 2);

    let nameIdx = 0, admIdx = -1, klassIdx = -1, genderIdx = -1, pNameIdx = -1, pPhoneIdx = -1, pEmailIdx = -1;
    let dataRows = rows;

    if (looksLikeHeader) {
      nameIdx = -1;
      headerCandidates.forEach((h, i) => {
        if (!h) return;
        if (h.includes('email') || h.includes('e-mail')) { if (pEmailIdx < 0) pEmailIdx = i; }
        else if (h.includes('phone') || h.includes('mobile') || h.includes('tel') || h.includes('whatsapp')) { if (pPhoneIdx < 0) pPhoneIdx = i; }
        else if (isParent(h)) { if (pNameIdx < 0) pNameIdx = i; }
        else if (h.includes('admission') || /\badm\b|adm\.?\s?no|\breg/.test(h)) { if (admIdx < 0) admIdx = i; }
        else if (h.includes('gender') || h.includes('sex')) { if (genderIdx < 0) genderIdx = i; }
        else if (h.includes('class') || h.includes('grade') || h.includes('stream') || h.includes('form')) { if (klassIdx < 0) klassIdx = i; }
        else if (h.includes('name') || h.includes('learner') || h.includes('student') || h.includes('pupil')) { if (nameIdx < 0) nameIdx = i; }
      });
      if (nameIdx < 0) nameIdx = 0;
      dataRows = rows.slice(1);
    } else {
      nameIdx = 0; admIdx = 1; klassIdx = 2; genderIdx = 3; pNameIdx = 4; pPhoneIdx = 5; pEmailIdx = 6;
    }

    const normGender = (v) => {
      const g = (v || '').toString().trim().toLowerCase();
      if (g === 'm' || g === 'male' || g === 'boy') return 'M';
      if (g === 'f' || g === 'female' || g === 'girl') return 'F';
      return '';
    };
    // Excel drops the leading 0 of phone numbers stored as numbers
    // (0712345678 -> 712345678). Put it back for 9-digit Kenyan numbers.
    const normPhone = (v) => {
      let p = (v || '').toString().trim();
      if (/^[17]\d{8}$/.test(p)) p = '0' + p;
      return p;
    };
    const cell = (r, i) => (i >= 0 ? (r[i] || '').toString().trim() : '');

    let skipped = 0;
    const records = [];
    dataRows.forEach(r => {
      const name = cell(r, nameIdx);
      if (!name) { skipped++; return; }
      records.push({
        name,
        admissionNo: cell(r, admIdx),
        klass: cell(r, klassIdx) || defaultKlass || '',
        gender: normGender(cell(r, genderIdx)),
        parentName: cell(r, pNameIdx),
        parentPhone: normPhone(cell(r, pPhoneIdx)),
        parentEmail: cell(r, pEmailIdx)
      });
    });

    return { records, skipped };
  },

  parseFile(file, onDone, onError) {
    const ext = file.name.split('.').pop().toLowerCase();
    if (ext === 'csv') {
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const rows = this.parseCSV(reader.result);
          onDone(rows);
        } catch (e) { onError(e); }
      };
      reader.onerror = () => onError(new Error('Could not read file'));
      reader.readAsText(file);
      return;
    }

    // Excel path
    if (typeof XLSX === 'undefined') {
      onError(new Error('The Excel reader has not loaded (no internet connection). Save the file as CSV instead, or reconnect and try again.'));
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const wb = XLSX.read(reader.result, { type: 'array' });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' });
        onDone(rows);
      } catch (e) { onError(e); }
    };
    reader.onerror = () => onError(new Error('Could not read file'));
    reader.readAsArrayBuffer(file);
  },

  // Opens the full import flow: file picker -> preview -> confirm.
  // onImported(count) is called after students are saved.
  async openImportModal(onImported) {
    const st = await Store.current();
    UI.openModal(`
      <h2>Import students</h2>
      <p class="field-hint" style="margin-bottom:14px;">
        Upload a .csv or .xlsx file with these columns: <strong>Name</strong>, <strong>Admission No.</strong>,
        <strong>Class</strong>, <strong>Gender</strong> (M/F), <strong>Parent Name</strong>, <strong>Parent Phone</strong>
        and <strong>Parent Email</strong>. Only Name is required; the rest are optional. Headers are detected
        automatically — without a header row, columns are read in that order.
        <button type="button" class="btn btn-sm" id="importTemplateBtn" style="margin-left:6px;"><i class="fa-solid fa-download"></i> Download template</button>
      </p>
      <div class="field full">
        <label>File</label>
        <input type="file" id="importFileInput" accept=".csv,.xlsx,.xls">
      </div>
      <div class="field full">
        <label>Default class (used for rows that don't specify one)</label>
        <input type="text" id="importDefaultKlass" list="importKlassList" placeholder="e.g. Grade 7">
        <datalist id="importKlassList">${classesFromStudents(st.students).map(c => `<option value="${UI.esc(c)}">`).join('')}</datalist>
      </div>
      <div id="importPreviewWrap"></div>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
        <button class="btn btn-primary" id="confirmImportBtn" disabled>Import 0 students</button>
      </div>
    `, (root) => {
      let parsedRecords = [];

      root.querySelector('#cancelBtn').onclick = () => UI.closeModal();
      root.querySelector('#importTemplateBtn').onclick = () => Importer.downloadStudentTemplate(root.querySelector('#importDefaultKlass').value.trim());

      function renderPreview() {
        const previewWrap = root.querySelector('#importPreviewWrap');
        const confirmBtn = root.querySelector('#confirmImportBtn');
        if (!parsedRecords.length) {
          previewWrap.innerHTML = '';
          confirmBtn.disabled = true;
          confirmBtn.textContent = 'Import 0 students';
          return;
        }
        const existingKeys = new Set(st.students.map(s => (s.admissionNo ? 'adm:' + s.admissionNo.toLowerCase() : 'nk:' + s.name.toLowerCase() + '|' + s.klass.toLowerCase())));
        const dupes = parsedRecords.filter(r => existingKeys.has(r.admissionNo ? 'adm:' + r.admissionNo.toLowerCase() : 'nk:' + r.name.toLowerCase() + '|' + r.klass.toLowerCase())).length;

        previewWrap.innerHTML = `
          <p class="field-hint" style="margin:14px 0 8px 0;">
            ${parsedRecords.length} student${parsedRecords.length === 1 ? '' : 's'} found
            ${dupes ? `&middot; ${dupes} look like duplicates of existing students and will be skipped` : ''}
          </p>
          <div class="ledger" style="max-height:240px; overflow-y:auto;">
            <div class="ledger-scroll">
              <table class="ledger-table">
                <thead><tr><th>Name</th><th>Admission No.</th><th>Class</th><th>Gender</th><th>Parent Name</th><th>Parent Phone</th><th>Parent Email</th></tr></thead>
                <tbody>
                  ${parsedRecords.slice(0, 200).map(r => `<tr><td>${UI.esc(r.name)}</td><td class="num">${UI.esc(r.admissionNo) || '—'}</td><td>${UI.esc(r.klass) || '<span class="row-index">missing</span>'}</td><td>${r.gender === 'M' ? 'Male' : r.gender === 'F' ? 'Female' : '<span class="row-index">—</span>'}</td></tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
          ${parsedRecords.length > 200 ? `<p class="field-hint">Showing first 200 rows.</p>` : ''}
        `;
        const importable = parsedRecords.length - dupes;
        confirmBtn.disabled = importable <= 0 || parsedRecords.some(r => !r.klass);
        confirmBtn.textContent = parsedRecords.some(r => !r.klass)
          ? 'Set a default class to continue'
          : `Import ${importable} student${importable === 1 ? '' : 's'}`;
      }

      root.querySelector('#importFileInput').onchange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        Importer.parseFile(file, (rows) => {
          const defaultKlass = root.querySelector('#importDefaultKlass').value.trim();
          const { records, skipped } = Importer.rowsToStudents(rows, defaultKlass);
          parsedRecords = records;
          renderPreview();
          if (skipped) UI.toast(`${skipped} row(s) skipped (missing name)`);
        }, (err) => {
          UI.toast(err.message || 'Could not parse that file');
        });
      };

      root.querySelector('#importDefaultKlass').oninput = () => {
        const defaultKlass = root.querySelector('#importDefaultKlass').value.trim();
        parsedRecords = parsedRecords.map(r => ({ ...r, klass: r.klass || defaultKlass }));
        renderPreview();
      };

      root.querySelector('#confirmImportBtn').onclick = async () => {
        const existingKeys = new Set(st.students.map(s => (s.admissionNo ? 'adm:' + s.admissionNo.toLowerCase() : 'nk:' + s.name.toLowerCase() + '|' + s.klass.toLowerCase())));
        const toInsert = [];
        const seen = new Set();
        parsedRecords.forEach(r => {
          const key = r.admissionNo ? 'adm:' + r.admissionNo.toLowerCase() : 'nk:' + r.name.toLowerCase() + '|' + r.klass.toLowerCase();
          if (existingKeys.has(key) || seen.has(key)) return;
          seen.add(key);
          toInsert.push(r);
        });

        const confirmBtn = root.querySelector('#confirmImportBtn');
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Importing…';
        try {
          await Store.addStudentsBulk(toInsert);
          UI.closeModal();
          UI.toast(`Imported ${toInsert.length} student${toInsert.length === 1 ? '' : 's'}`);
          if (onImported) onImported(toInsert.length);
        } catch (err) {
          UI.toast('Import failed: ' + err.message);
          confirmBtn.disabled = false;
          confirmBtn.textContent = `Import ${toInsert.length} student${toInsert.length === 1 ? '' : 's'}`;
        }
      };
    });
  },

  // Turn a 2D array of rows into marks matched against `students`
  // (already scoped to the exam's class) by admission number. Detects
  // a header row containing recognizable column names; otherwise
  // assumes column order: Admission No., Marks (Name, if present, is
  // ignored — admission number is the join key).
  rowsToMarks(rows, students, totalMarks) {
    if (!rows.length) return [];
    const norm = s => (s || '').toString().trim().toLowerCase();
    const headerCandidates = rows[0].map(norm);
    const looksLikeHeader = headerCandidates.some(h =>
      h.includes('admission') || h.includes('adm') || h.includes('reg') || h.includes('mark') || h.includes('score')
    );
    let admIdx = 0, marksIdx = 1, nameIdx = -1;
    let dataRows = rows;
    if (looksLikeHeader) {
      headerCandidates.forEach((h, i) => {
        if (h.includes('admission') || h.includes('adm') || h.includes('reg')) admIdx = i;
        else if (h.includes('mark') || h.includes('score')) marksIdx = i;
        else if (h.includes('name')) nameIdx = i;
      });
      dataRows = rows.slice(1);
    }
    const byAdm = new Map(students.filter(s => s.admissionNo).map(s => [norm(s.admissionNo), s]));
    return dataRows.map(r => {
      const admissionNo = (r[admIdx] || '').toString().trim();
      const rawMarks = (r[marksIdx] || '').toString().trim();
      const rowName = nameIdx >= 0 ? (r[nameIdx] || '').toString().trim() : '';
      const student = admissionNo ? byAdm.get(norm(admissionNo)) : null;
      let marks = null, error = '';
      if (!admissionNo) error = 'Missing admission no.';
      else if (!student) error = 'No matching student in this class';
      else if (rawMarks === '') error = 'No marks value';
      else {
        const n = Number(rawMarks);
        if (isNaN(n)) error = 'Marks is not a number';
        else if (n < 0 || n > Number(totalMarks || 100)) error = `Out of range (0–${totalMarks})`;
        else marks = n;
      }
      return { admissionNo, name: student ? student.name : rowName, studentId: student ? student.id : null, marks, error };
    });
  },

  // Opens the "Import marks" flow for one exam: upload -> preview
  // (matched/unmatched rows shown separately) -> confirm. Writes each
  // valid row via Store.setResult (the same call the marks-entry grid
  // itself uses), so nothing bypasses normal save/validation logic.
  // onImported(count) is called after marks are saved.
  async openImportMarksModal(exam, subjectName, onImported) {
    const st = await Store.current();
    const classStudents = st.students.filter(s => s.klass === exam.klass);
    UI.openModal(`
      <h2>Import marks</h2>
      <p class="field-hint" style="margin-bottom:14px;">
        ${UI.esc(exam.type)} &middot; ${UI.esc(exam.term)} ${UI.esc(exam.year)} &middot; ${UI.esc(exam.klass)} &middot;
        ${UI.esc(subjectName)} (out of ${exam.totalMarks})
      </p>
      <div class="field full">
        <label>File</label>
        <input type="file" id="marksFileInput" accept=".csv,.xlsx,.xls">
      </div>
      <p class="field-hint">
        Upload a .csv or .xlsx file with <strong>Admission No.</strong> and <strong>Marks</strong> columns
        (a header row is detected automatically — otherwise the first two columns are read as
        Admission No., Marks in that order). Matched by admission number against students in ${UI.esc(exam.klass)}.
        <button type="button" class="btn btn-sm" id="marksTemplateBtn" style="margin-left:6px;"><i class="fa-solid fa-download"></i> Download class sheet</button>
      </p>
      <div id="marksPreviewWrap"></div>
      <div class="modal-actions">
        <button class="btn btn-ghost" id="cancelBtn">Cancel</button>
        <button class="btn btn-primary" id="confirmMarksBtn" disabled>Import 0 marks</button>
      </div>
    `, (root) => {
      let parsed = [];
      root.querySelector('#cancelBtn').onclick = () => UI.closeModal();
      // A ready-made sheet: this class's admission numbers and names, with an
      // empty Marks column to fill in and upload back.
      root.querySelector('#marksTemplateBtn').onclick = () => {
        const rows = classStudents
          .slice().sort((a, b) => (a.admissionNo || '').localeCompare(b.admissionNo || '', undefined, { numeric: true }) || a.name.localeCompare(b.name))
          .map(x => [x.admissionNo || '', x.name, '']);
        if (!rows.length) { UI.toast('No students in this class yet'); return; }
        UI.downloadCSV(`marks-${exam.klass}-${subjectName}-${exam.type}-${exam.term}-${exam.year}`.replace(/\s+/g, '_'), ['Admission No.', 'Name', 'Marks'], rows);
      };

      function renderPreview() {
        const wrap = root.querySelector('#marksPreviewWrap');
        const confirmBtn = root.querySelector('#confirmMarksBtn');
        if (!parsed.length) {
          wrap.innerHTML = '';
          confirmBtn.disabled = true;
          confirmBtn.textContent = 'Import 0 marks';
          return;
        }
        const valid = parsed.filter(p => p.studentId && p.marks !== null);
        const invalid = parsed.length - valid.length;
        wrap.innerHTML = `
          <p class="field-hint" style="margin:14px 0 8px 0;">
            ${valid.length} mark${valid.length === 1 ? '' : 's'} ready to import
            ${invalid ? `&middot; ${invalid} row${invalid === 1 ? '' : 's'} skipped (see below)` : ''}
          </p>
          <div class="ledger" style="max-height:240px; overflow-y:auto;">
            <div class="ledger-scroll">
              <table class="ledger-table">
                <thead><tr><th>Admission No.</th><th>Name</th><th>Marks</th><th>Status</th></tr></thead>
                <tbody>
                  ${parsed.slice(0, 300).map(r => `<tr>
                    <td class="num">${UI.esc(r.admissionNo) || '—'}</td>
                    <td>${UI.esc(r.name) || '—'}</td>
                    <td class="num">${r.marks === null ? '—' : r.marks}</td>
                    <td>${r.error ? `<span class="row-index" style="color:var(--danger);">${UI.esc(r.error)}</span>` : '<span class="row-index" style="color:var(--success);">OK</span>'}</td>
                  </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
          ${parsed.length > 300 ? `<p class="field-hint">Showing first 300 rows.</p>` : ''}
        `;
        confirmBtn.disabled = valid.length === 0;
        confirmBtn.textContent = `Import ${valid.length} mark${valid.length === 1 ? '' : 's'}`;
      }

      root.querySelector('#marksFileInput').onchange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        Importer.parseFile(file, (rows) => {
          parsed = Importer.rowsToMarks(rows, classStudents, exam.totalMarks);
          renderPreview();
        }, (err) => { UI.toast(err.message || 'Could not parse that file'); });
      };

      root.querySelector('#confirmMarksBtn').onclick = async () => {
        const valid = parsed.filter(p => p.studentId && p.marks !== null);
        const confirmBtn = root.querySelector('#confirmMarksBtn');
        confirmBtn.disabled = true;
        confirmBtn.textContent = 'Importing…';
        let ok = 0, failed = 0, lastErr = null;
        for (const r of valid) {
          try { await Store.setResult(exam.id, r.studentId, r.marks); ok++; }
          catch (e) {
            failed++; lastErr = e;
            Store.logClientError('save_result', { examId: exam.id, studentId: r.studentId, klass: exam.klass, subjectId: exam.subjectId }, e);
          }
        }
        UI.closeModal();
        UI.toast(`Imported ${ok} mark${ok === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}`);
        if (failed && lastErr) {
          UI.showErrorDetails(`${failed} imported mark${failed === 1 ? '' : 's'} not saved`, lastErr, ['This has been logged for every failed row — see Settings \u2192 Diagnostics for the full list.']);
        }
        if (onImported) onImported(ok);
      };
    });
  }
};
