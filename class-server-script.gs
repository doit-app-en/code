// Do it English — class server (Google Sheets + Apps Script)
const TEACHER_KEY = 'change-me';      // your secret word: the same one you type on the Students page
const REMIND_AFTER_DAYS = 3;          // send a reminder after this many days without practice
const APP_NAME = 'Do it English';
const SITE_URL = 'https://majdstart.netlify.app';   // the address of your site (used for the links in the emails)
const HOMEWORK_REMIND_DAYS_BEFORE = 1; // homework emails start this many days before the due date…
const HOMEWORK_REMIND_DAYS_AFTER = 7;  // …and stop this many days after it

// ---- AI feedback for "Test your speaking" (optional) ----
// The Claude API key is NOT written in this script. Add it privately:
//   Project Settings (the gear icon) -> Script properties -> Add script property -> name ANTHROPIC_API_KEY, value = your key.
const AI_MODEL = 'claude-opus-5-5';        // best quality. For about 40 times lower cost use 'claude-haiku-5-5'.
const AI_MAX_PER_STUDENT_PER_DAY = 5;      // limits, so nobody can use up your credit
const AI_MAX_PER_DAY = 100;

const COLS = ['Name','Class','Email','Overall %','Listening %','Pronounce %','Lessons %','Placement','Last practised','Last update','Last reminder','Phone','Done exercises'];
const SPEAK_COLS = ['Date','Name','Class','Email','Topic','Seconds','Words','Level','Fluency','Accuracy','Vocabulary','Formal','Informal','Summary'];
const HW_COLS = ['Exercise id','Title','Where','Due date'];
function sheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName('Students');
  if (!sh) { sh = ss.insertSheet('Students'); sh.appendRow(COLS); sh.setFrozenRows(1); }
  else if (sh.getLastColumn() < COLS.length) sh.getRange(1, 1, 1, COLS.length).setValues([COLS]);   // older sheets: add the Phone and Done columns
  sh.getRange('L:L').setNumberFormat('@');   // phone numbers stay as text (keeps the first 0)
  return sh;
}
// Homework: one row per exercise, with its due date (the teacher sets it on the Students page).
function hwSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName('Homework');
  if (!sh) { sh = ss.insertSheet('Homework'); sh.appendRow(HW_COLS); sh.setFrozenRows(1); sh.getRange('D:D').setNumberFormat('@'); }
  return sh;
}
function ymd_(d) { return Utilities.formatDate(d, Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function homework_() {
  const rows = hwSheet_().getDataRange().getValues(); rows.shift();
  return rows.filter(function (r) { return r[0]; }).map(function (r) {
    return {id: String(r[0]), title: String(r[1]), where: String(r[2]), due: r[3] instanceof Date ? ymd_(r[3]) : String(r[3] || '').slice(0, 10)}; });
}
function speakSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName('Speaking');
  if (!sh) { sh = ss.insertSheet('Speaking'); sh.appendRow(SPEAK_COLS); sh.setFrozenRows(1); }
  return sh;
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }

// Students' pages send their progress (and speaking recordings) here.
function doPost(e) {
  const d = JSON.parse(e.postData.contents || '{}');
  if (d.action === 'speaking') return json_(speakingFeedback_(d));
  if (d.action === 'speakingtest') return json_(testAI_(d));
  if (d.action === 'homework') return json_(saveHomework_(d));
  if (d.action === 'roster') return json_(saveRoster_(d));
  if (d.action !== 'progress' || !d.student || !d.student.email) return json_({ok: false});
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const sh = sheet_(), rows = sh.getDataRange().getValues(), email = String(d.student.email).toLowerCase().trim(), p = d.progress || {};
    const vals = [d.student.name || '', d.student.cls || '', email, p.overall || 0, p.listening || 0, p.pronounce || 0, p.lessons || 0, p.placement || '',
                  d.lastActive ? new Date(d.lastActive) : '', new Date()];
    const done = (Array.isArray(d.done) ? d.done : []).map(String).join(',').slice(0, 45000), phone = String(d.student.phone || '').slice(0, 30);
    let r = -1; for (let i = 1; i < rows.length; i++) if (String(rows[i][2]).toLowerCase() === email) { r = i; break; }
    if (r < 0) sh.appendRow(vals.concat(['', phone, done]));
    else { sh.getRange(r + 1, 1, 1, vals.length).setValues([vals]); sh.getRange(r + 1, 12, 1, 2).setValues([[phone || rows[r][11] || '', done]]); }   // keep a phone from the class list
  } finally { lock.releaseLock(); }
  return json_({ok: true});
}
// The teacher saves the homework list (needs the teacher key).
function saveHomework_(d) {
  if (String(d.key || '') !== TEACHER_KEY) return {ok: false, error: 'wrong key'};
  const sh = hwSheet_(), items = (Array.isArray(d.items) ? d.items : []).slice(0, 200);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, HW_COLS.length).clearContent();
  if (items.length) sh.getRange(2, 1, items.length, HW_COLS.length).setValues(items.map(function (h) {
    return [String(h.id || ''), String(h.title || '').slice(0, 200), String(h.where || '').slice(0, 200), String(h.due || '').slice(0, 10)]; }));
  return {ok: true, count: items.length};
}
// The teacher adds students who have not opened the site yet (name, class, email, phone). Their progress is kept.
function saveRoster_(d) {
  if (String(d.key || '') !== TEACHER_KEY) return {ok: false, error: 'wrong key'};
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  let added = 0, updated = 0;
  try {
    const sh = sheet_(), rows = sh.getDataRange().getValues();
    (Array.isArray(d.students) ? d.students : []).slice(0, 500).forEach(function (s) {
      const email = String(s.email || '').toLowerCase().trim(); if (!email) return;
      let r = -1; for (let i = 1; i < rows.length; i++) if (String(rows[i][2]).toLowerCase() === email) { r = i; break; }
      if (r < 0) { const row = [String(s.name || ''), String(s.cls || ''), email, '', '', '', '', '', '', '', '', String(s.phone || ''), '']; sh.appendRow(row); rows.push(row); added++; }
      else { if (s.name) sh.getRange(r + 1, 1).setValue(String(s.name)); if (s.cls) sh.getRange(r + 1, 2).setValue(String(s.cls)); if (s.phone) sh.getRange(r + 1, 12).setValue(String(s.phone)); updated++; }
    });
  } finally { lock.releaseLock(); }
  return {ok: true, added: added, updated: updated};
}

// The teacher's Students page reads the list here (needs the teacher key).
function doGet(e) {
  if (e.parameter.action === 'homework') return json_({ok: true, homework: homework_()});   // students' pages read the homework list (no names or emails)
  if (String(e.parameter.key || '') !== TEACHER_KEY) return json_({ok: false, error: 'wrong key'});
  const rows = sheet_().getDataRange().getValues(); rows.shift();
  const iso = v => v instanceof Date ? v.toISOString() : '';
  return json_({ok: true, homework: homework_(), students: rows.filter(r => r[2]).map(r => ({name: r[0], cls: r[1], email: r[2], overall: r[3], listening: r[4], pronounce: r[5], lessons: r[6],
    placement: r[7], lastActive: iso(r[8]), updated: iso(r[9]), lastReminder: iso(r[10]), phone: String(r[11] || ''), done: String(r[12] || '').split(',').filter(String)}))});
}

// ---------------- speaking feedback from Claude ----------------
function isRegistered_(email) {
  const rows = sheet_().getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) if (String(rows[i][2]).toLowerCase() === email) return true;
  return false;
}
function callClaude_(key, payload, withFallback) {
  const headers = {'x-api-key': key, 'anthropic-version': '2026-10-21'};
  const body = JSON.parse(JSON.stringify(payload));
  if (withFallback) { headers['anthropic-beta'] = 'server-side-fallback-2026-07-01'; body.fallbacks = 'default'; }
  return UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {method: 'post', contentType: 'application/json', headers: headers, payload: JSON.stringify(body), muteHttpExceptions: true});
}
// Sends the request; if the refusal-fallback option is rejected, sends it again without it.
function askClaude_(key, payload) {
  let resp = callClaude_(key, payload, true);
  if (resp.getResponseCode() === 400) resp = callClaude_(key, payload, false);
  return resp;
}
function textOf_(data) {
  const parts = (data.content || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; });
  return parts.join('');
}
function cleanScore_(o) {
  if (!o || typeof o !== 'object') return null;
  return {score: Math.max(0, Math.min(100, Math.round(Number(o.score) || 0))), comment: String(o.comment || '').slice(0, 600)};
}
function cleanList_(a, n) { return (Array.isArray(a) ? a : []).slice(0, n).map(function (x) { return String(x).slice(0, 400); }); }

function speakingFeedback_(d) {
  const props = PropertiesService.getScriptProperties(), key = props.getProperty('ANTHROPIC_API_KEY');
  if (!key) return {ok: false, error: 'no key'};
  const s = d.student || {}, email = String(s.email || '').toLowerCase().trim();
  if (!email || !isRegistered_(email)) return {ok: false, error: 'not registered'};
  const transcript = String(d.transcript || '').slice(0, 6000);
  if (transcript.split(' ').length < 15) return {ok: false, error: 'too short'};
  const lock = LockService.getScriptLock(); lock.waitLock(30000);
  try {
    const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
    const kAll = 'ai_' + today, kStu = 'ai_' + today + '_' + email;
    const nAll = Number(props.getProperty(kAll) || 0), nStu = Number(props.getProperty(kStu) || 0);
    if (nAll >= AI_MAX_PER_DAY) return {ok: false, error: 'daily limit'};
    if (nStu >= AI_MAX_PER_STUDENT_PER_DAY) return {ok: false, error: 'student limit'};
    props.setProperty(kAll, String(nAll + 1)); props.setProperty(kStu, String(nStu + 1));
  } finally { lock.releaseLock(); }

  const task = d.task || {}, m = d.metrics || {};
  const system = 'You are an experienced, kind English teacher giving feedback on a student\'s spoken answer. ' +
    'The text you receive is an automatic speech-to-text transcript: it has no punctuation or capital letters and may contain recognition mistakes, ' +
    'so do NOT criticise punctuation, capitalisation or spelling, and do not assume that a wrong word is a pronunciation error. Judge only what the student said. ' +
    'Be specific and quote short examples from the transcript. Write in simple English that a student at the stated level can understand, in short sentences. ' +
    'Return ONLY valid JSON, with no markdown and no text before or after it, in exactly this shape: ' +
    '{"cefr":"A1|A2|B1|B2|C1|C2","summary":"2-3 sentences","fluency":{"score":0-100,"comment":"..."},"accuracy":{"score":0-100,"comment":"..."},' +
    '"vocabulary":{"score":0-100,"comment":"..."},"formal":{"score":0-100,"comment":"..."},"informal":{"score":0-100,"comment":"..."},' +
    '"corrections":[{"said":"exact words from the transcript","better":"corrected version","why":"short reason"}],' +
    '"strengths":["..."],"weaknesses":["..."],"tips":["..."]}. ' +
    '"fluency" uses the speech measurements you are given (speed, pauses, fillers) together with the flow of the ideas. ' +
    '"accuracy" is grammar and word choice. "vocabulary" is range and level of the words. ' +
    '"formal" and "informal" say how well the student used formal language and informal language, with examples; if the task asks for one register, ' +
    'say clearly whether the student matched it. Give at most 5 corrections, 3-4 strengths, 3-4 weaknesses and 3 tips. Scores must be honest and consistent with the comments.';
  const user = 'Task: ' + String(task.title || '') + '\nTask instructions: ' + String(task.prompt || '') +
    '\nCEFR level of the task: ' + String(task.level || '') + '\nExpected register: ' + String(task.register || 'any') +
    '\nStudent: ' + String(s.name || '') +
    '\nMeasurements: spoke for ' + Number(m.seconds || 0) + ' seconds, ' + Number(m.words || 0) + ' words, ' + Number(m.wordsPerMinute || 0) +
    ' words per minute, ' + Number(m.pauses || 0) + ' pauses (' + Number(m.longPauses || 0) + ' longer than 2 seconds), ' + Number(m.fillers || 0) + ' fillers, ' + Number(m.repeats || 0) + ' repeated words.' +
    '\n\nTranscript:\n' + transcript;

  const resp = askClaude_(key, {model: AI_MODEL, max_tokens: 6000, output_config: {effort: 'low'}, system: system, messages: [{role: 'user', content: user}]});
  const code = resp.getResponseCode();
  if (code === 429 || code >= 500) return {ok: false, error: 'busy'};
  if (code !== 200) return {ok: false, error: 'ai error ' + code};
  const data = JSON.parse(resp.getContentText());
  if (data.stop_reason === 'refusal') return {ok: false, error: 'refusal'};
  const txt = textOf_(data), a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b <= a) return {ok: false, error: 'bad answer'};
  let f; try { f = JSON.parse(txt.substring(a, b + 1)); } catch (err) { return {ok: false, error: 'bad answer'}; }
  const fb = {
    cefr: String(f.cefr || '').slice(0, 3), summary: String(f.summary || '').slice(0, 800),
    fluency: cleanScore_(f.fluency), accuracy: cleanScore_(f.accuracy), vocabulary: cleanScore_(f.vocabulary), formal: cleanScore_(f.formal), informal: cleanScore_(f.informal),
    corrections: (Array.isArray(f.corrections) ? f.corrections : []).slice(0, 5).map(function (c) { return {said: String(c.said || '').slice(0, 300), better: String(c.better || '').slice(0, 300), why: String(c.why || '').slice(0, 300)}; }),
    strengths: cleanList_(f.strengths, 5), weaknesses: cleanList_(f.weaknesses, 5), tips: cleanList_(f.tips, 4)
  };
  try {
    speakSheet_().appendRow([new Date(), s.name || '', s.cls || '', email, task.title || '', m.seconds || '', m.words || '', fb.cefr,
      fb.fluency ? fb.fluency.score : '', fb.accuracy ? fb.accuracy.score : '', fb.vocabulary ? fb.vocabulary.score : '', fb.formal ? fb.formal.score : '', fb.informal ? fb.informal.score : '', fb.summary]);
  } catch (err) { /* logging is optional */ }
  return {ok: true, feedback: fb, model: data.model};
}

// The teacher's "Test the speaking AI" button on the Students page.
function testAI_(d) {
  if (String(d.key || '') !== TEACHER_KEY) return {ok: false, error: 'wrong key'};
  const key = PropertiesService.getScriptProperties().getProperty('ANTHROPIC_API_KEY');
  if (!key) return {ok: false, error: 'no key'};
  const resp = askClaude_(key, {model: AI_MODEL, max_tokens: 200, output_config: {effort: 'low'}, messages: [{role: 'user', content: 'Reply with the single word: ready'}]});
  const code = resp.getResponseCode();
  if (code === 401) return {ok: false, error: 'the API key is not valid'};
  if (code !== 200) return {ok: false, error: 'ai error ' + code};
  const data = JSON.parse(resp.getContentText());
  return {ok: true, model: data.model || AI_MODEL, text: textOf_(data).slice(0, 40)};
}

// Runs every day (see setup). Emails students who:
//  - have homework that is due soon (or late) and not done yet  (at most once a day), or
//  - have not opened the site yet, or have not practised for REMIND_AFTER_DAYS days  (at most once every REMIND_AFTER_DAYS days).
function sendReminders() {
  const sh = sheet_(), rows = sh.getDataRange().getValues(), now = Date.now(), DAY = 864e5, hw = homework_();
  const today = ymd_(new Date()), soon = ymd_(new Date(now + HOMEWORK_REMIND_DAYS_BEFORE * DAY)), oldest = ymd_(new Date(now - HOMEWORK_REMIND_DAYS_AFTER * DAY));
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const nice = s => Utilities.formatDate(new Date(s + 'T12:00:00'), Session.getScriptTimeZone(), 'EEEE d MMMM');
  for (let i = 1; i < rows.length; i++) {
    const name = rows[i][0], email = String(rows[i][2] || '').trim(), overall = rows[i][3], last = rows[i][8], lastRem = rows[i][10];
    if (!email) continue;
    const done = String(rows[i][12] || '').split(','), never = !(last instanceof Date), idle = never ? null : Math.floor((now - last.getTime()) / DAY);
    const missing = hw.filter(h => h.due && h.due <= soon && h.due >= oldest && done.indexOf(h.id) < 0);
    const remindedToday = lastRem instanceof Date && ymd_(lastRem) === today, remindedLately = lastRem instanceof Date && now - lastRem.getTime() < REMIND_AFTER_DAYS * DAY;
    const send = (missing.length && !remindedToday) || ((never || idle >= REMIND_AFTER_DAYS) && !remindedLately);
    if (!send) continue;
    if (MailApp.getRemainingDailyQuota() < 1) break;   // Gmail's daily limit: the others get their email tomorrow
    const first = esc(String(name).split(' ')[0] || 'there');
    const intro = never ? 'You have not opened <b>' + APP_NAME + '</b> yet. It only takes a minute to start!'
      : idle >= REMIND_AFTER_DAYS ? 'You have not practised English for <b>' + idle + ' days</b>.' : 'This is a reminder about your English homework.';
    const list = missing.length ? '<p><b>📌 Homework to do:</b></p><ul>' + missing.map(h => '<li><a href="' + SITE_URL + '/#/ex/' + encodeURIComponent(h.id) + '">' + esc(h.title) + '</a>' +
      (h.where ? ' <small>(' + esc(h.where) + ')</small>' : '') + ' — ' + (h.due < today ? '<b style="color:#c0392b">late, it was due ' + nice(h.due) + '</b>' : h.due === today ? '<b>due today</b>' : 'due ' + nice(h.due)) + '</li>').join('') + '</ul>' : '';
    MailApp.sendEmail({to: email, subject: missing.length ? '📌 English homework: ' + missing.length + ' exercise' + (missing.length === 1 ? '' : 's') + ' to do' : 'We miss you! Time to practise English 🎧', name: APP_NAME,
      htmlBody: '<p>Hello ' + first + ',</p><p>' + intro + '</p>' + list +
        '<p><a href="' + SITE_URL + '">Open ' + APP_NAME + '</a> and practise for just 5 minutes today.</p>' +
        (never ? '' : '<p>Your progress so far: <b>' + overall + '%</b>. Keep going! 💪</p>') + '<p>Your teacher</p>'});
    sh.getRange(i + 1, 11).setValue(new Date());
  }
  // tidy up the daily AI counters of earlier days
  const props = PropertiesService.getScriptProperties(), all = props.getProperties();   // "today" is set at the top of this function
  Object.keys(all).forEach(function (k) { if (k.indexOf('ai_') === 0 && k.indexOf('ai_' + today) !== 0) props.deleteProperty(k); });
}

// Run this once: creates the Students sheet and the daily reminder (5 pm).
function setup() {
  sheet_(); speakSheet_(); hwSheet_();
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('sendReminders').timeBased().everyDays(1).atHour(17).create();
}
