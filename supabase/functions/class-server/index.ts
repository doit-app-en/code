// Do it English: class server on Supabase (replaces the Google Apps Script).
// Same requests and answers as the old script, so the page keeps working the same way.
//
// Deploy as an Edge Function named "class-server" with "Verify JWT" turned OFF.
// Secrets (Edge Functions -> Secrets):
//   TEACHER_KEY        required, at least 12 characters
//   ANTHROPIC_API_KEY  optional, only for AI speaking feedback
import { createClient } from 'npm:@supabase/supabase-js@2';

// newer projects provide SUPABASE_SECRET_KEYS, older ones SUPABASE_SERVICE_ROLE_KEY
const SECRET_KEY = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') || '{}').default || Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const db = createClient(Deno.env.get('SUPABASE_URL')!, SECRET_KEY, {
  auth: { persistSession: false },
});

const TIME_ZONE = 'Asia/Riyadh';
const AI_MODEL = 'claude-opus-5-5'; // for a much lower cost use 'claude-haiku-5-5'
const AI_MAX_PER_STUDENT_PER_DAY = 5;
const AI_MAX_PER_DAY = 100;
const MAX_BODY = 200_000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'content-type',
};

// deno-lint-ignore no-explicit-any
type Any = any;

const json = (o: unknown) => new Response(JSON.stringify(o), { headers: { ...CORS, 'Content-Type': 'application/json' } });
const str = (v: unknown, n: number) => String(v ?? '').slice(0, n);
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const emailOf = (v: unknown) => {
  const e = String(v ?? '').toLowerCase().trim();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : '';
};
const dateOrNull = (v: unknown) => {
  const d = new Date(String(v ?? ''));
  return v && !isNaN(d.getTime()) ? d.toISOString() : null;
};
function check<T>(r: { data: T; error: unknown }): T {
  if (r.error) throw r.error;
  return r.data;
}

function isTeacher(key: unknown) {
  const real = Deno.env.get('TEACHER_KEY') ?? '';
  return real.length >= 12 && String(key ?? '') === real;
}

async function homework() {
  const rows = check(await db.from('homework').select('id,title,place,due').order('position')) as Any[];
  return rows.map((r) => ({ id: r.id, title: r.title, where: r.place, due: r.due ?? '' }));
}

async function allStudents() {
  const out: Any[] = [];
  // the API returns at most 1000 rows at a time
  for (let from = 0; ; from += 1000) {
    const rows = check(await db.from('students').select('*').order('email').range(from, from + 999)) as Any[];
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out.map((r) => ({
    name: r.name, cls: r.cls, email: r.email,
    overall: r.overall ?? '', listening: r.listening ?? '', pronounce: r.pronounce ?? '', lessons: r.lessons ?? '',
    placement: r.placement,
    lastActive: dateOrNull(r.last_active) ?? '', updated: dateOrNull(r.updated_at) ?? '', lastReminder: dateOrNull(r.last_reminder) ?? '',
    phone: r.phone, done: r.done ?? [], levels: r.levels ?? [],
  }));
}

// ---------------- student accounts ----------------
const MIN_PASSWORD = 6;
const MAX_LOGIN_FAILS = 8; // then the account waits LOCK_MINUTES
const LOCK_MINUTES = 10;
const MAX_CODE_FAILS = 60; // wrong class codes (everybody together) in LOCK_MINUTES

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map((x) => x.toString(16).padStart(2, '0')).join('');
const same = (a: string, b: string) => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
};
async function hashPassword(password: string, salt: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 100_000 }, key, 256));
}
// Proof that the student logged in. It stops working when the teacher resets the password (new salt).
async function tokenFor(email: string, salt: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(SECRET_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(email + '|' + salt)));
}
async function account(email: string) {
  return check(await db.from('accounts').select('*').eq('email', email).maybeSingle()) as Any;
}
async function loggedIn(s: Any) {
  const email = emailOf(s?.email);
  if (!email || !s?.token) return '';
  const a = await account(email);
  return a && (a.status ?? 'approved') === 'approved' && same(String(s.token), await tokenFor(email, a.pass_salt)) ? email : '';
}
async function setting(key: string) {
  const r = check(await db.from('settings').select('value').eq('key', key).maybeSingle()) as Any;
  return r ? String(r.value) : '';
}
async function setSetting(key: string, value: string) {
  check(await db.from('settings').upsert({ key, value }, { onConflict: 'key' }));
}
// The teacher can ask to approve every new student ("pending" until Allow). Not set = approval is on.
const approvalOn = async () => (await setting('approve_new')) !== '0';
const codeOf = (v: unknown) => String(v ?? '').trim().toLowerCase().slice(0, 60);

// Every level has its own code (set by the teacher). A student opens only the levels whose code they entered.
const LEVEL_IDS = ['f1', 'f2', 'a1', 'a2', 'b1', 'b2'];
async function levelCodes() {
  const out: Record<string, string> = {};
  for (const id of LEVEL_IDS) out[id] = await setting('code_' + id);
  return out;
}
// Returns the level this code opens, or an error. Wrong codes are counted so nobody can keep guessing.
async function levelFor(code: unknown): Promise<{ level?: string; error?: string }> {
  const codes = await levelCodes();
  if (!LEVEL_IDS.some((id) => codes[id])) return { error: 'closed' };
  const [count, since] = (await setting('code_fails')).split('|').map(Number);
  const recent = Date.now() - (since || 0) < LOCK_MINUTES * 60_000;
  if (recent && count >= MAX_CODE_FAILS) return { error: 'locked' };
  const given = codeOf(code);
  const level = LEVEL_IDS.find((id) => codes[id] && same(given, codes[id]));
  if (level) return { level };
  await setSetting('code_fails', recent ? `${count + 1}|${since}` : `1|${Date.now()}`);
  return { error: 'wrong code' };
}
async function levelsOf(email: string): Promise<string[]> {
  const r = check(await db.from('students').select('levels').eq('email', email).maybeSingle()) as Any;
  return r?.levels ?? [];
}
const withLevel = (have: string[], level: string) => LEVEL_IDS.filter((id) => id === level || have.includes(id));

async function unlock(d: Any) {
  const email = await loggedIn(d.student);
  if (!email) return { ok: false, error: 'login' };
  const found = await levelFor(d.code);
  if (!found.level) return { ok: false, error: found.error };
  const levels = withLevel(await levelsOf(email), found.level);
  check(await db.from('students').upsert({ email, levels }, { onConflict: 'email' }));
  return { ok: true, level: found.level, levels };
}

// Arabic meanings the teacher changed on the Pronounce pages. Every student reads them.
const MAX_MEANINGS = 3000;
async function meanings(): Promise<Record<string, string>> {
  try { return JSON.parse((await setting('pron_ar')) || '{}'); } catch { return {}; }
}
// An empty meaning removes the change, so the page shows its own meaning again.
async function saveMeanings(d: Any) {
  if (!isTeacher(d.key)) return { ok: false, error: 'wrong key' };
  const m = new Map(Object.entries(await meanings()));
  for (const [w, v] of Object.entries(d.changes && typeof d.changes === 'object' ? d.changes : {})) {
    const word = w.toLowerCase().trim(), text = str(v, 120).trim();
    if (!word || word.length > 60 || word === '__proto__') continue;
    if (!text) m.delete(word);
    else if (m.has(word) || m.size < MAX_MEANINGS) m.set(word, text);
  }
  const out = Object.fromEntries(m);
  await setSetting('pron_ar', JSON.stringify(out));
  return { ok: true, meanings: out };
}

// Leaderboard of each quiz and test game: one settings row per student and game ("pts:<game>:<email>").
// Only the first game of a student counts, because the right answers are shown at the end. Emails are never sent back.
const BOARD_TOP = 10;
async function board(d: Any) {
  const teacher = isTeacher(d.key);
  const email = teacher ? '' : await loggedIn(d.student);
  if (!teacher && !email) return { ok: false, error: 'login' };
  const game = String(d.game ?? '');
  if (!/^[a-z0-9-]{1,60}$/.test(game)) return { ok: false, error: 'bad game' };
  const prefix = 'pts:' + game + ':';
  const most = Math.min(200, Math.max(0, Math.floor(num(d.total)))) * 1000; // 1000 points at most for each question
  const points = Math.round(num(d.points));
  if (email && points > 0 && points <= most && !(await setting(prefix + email))) {
    const s = check(await db.from('students').select('name').eq('email', email).maybeSingle()) as Any;
    await setSetting(prefix + email, JSON.stringify({ name: str(s?.name, 60) || 'Student', points, at: Date.now() }));
  }
  const rows = check(await db.from('settings').select('key,value').like('key', prefix + '%')) as Any[];
  const list = rows.map((r) => ({ ...JSON.parse(r.value), me: !!email && r.key === prefix + email }))
    .sort((a, b) => b.points - a.points || a.at - b.at);
  const at = list.findIndex((r) => r.me);
  return {
    ok: true,
    top: list.slice(0, BOARD_TOP).map((r) => ({ name: r.name, points: r.points, me: r.me })),
    mine: at < 0 ? null : { rank: at + 1, name: list[at].name, points: list[at].points },
  };
}

// Best scores of each student, so they (and the lesson locks) follow the student to another device.
const SCORE_KINDS = ['skill', 'listen', 'pron', 'lessons'];
const MAX_SCORES = 3000; // per kind
// Keeps the higher score of the saved ones and the new ones. Anything that is not a score from 0 to 100 is ignored.
function mergeScores(saved: Any, sent: Any) {
  const out: Record<string, Record<string, number>> = {};
  for (const kind of SCORE_KINDS) {
    const m = new Map<string, number>();
    for (const source of [saved?.[kind], sent?.[kind]]) {
      for (const [id, v] of Object.entries(source && typeof source === 'object' ? source : {})) {
        if (!/^[\w-]{1,60}$/.test(id) || id === '__proto__' || typeof v !== 'number' || !(v >= 0 && v <= 100)) continue;
        if (m.size >= MAX_SCORES && !m.has(id)) continue;
        m.set(id, Math.max(v, m.get(id) ?? 0));
      }
    }
    out[kind] = Object.fromEntries(m);
  }
  return out;
}

async function loginAnswer(email: string, salt: string) {
  const s = check(await db.from('students').select('name,cls,phone,levels,scores').eq('email', email).maybeSingle()) as Any;
  return {
    ok: true,
    student: { email, name: s?.name ?? '', cls: s?.cls ?? '', phone: s?.phone ?? '', levels: s?.levels ?? [], token: await tokenFor(email, salt) },
    scores: mergeScores(s?.scores, {}),
  };
}

async function register(d: Any) {
  const email = emailOf(d.email), name = str(d.name, 120).trim(), password = String(d.password ?? '');
  if (!email || name.length < 2 || password.length < MIN_PASSWORD || password.length > 200) return { ok: false, error: 'bad details' };
  const found = await levelFor(d.code);
  if (!found.level) return { ok: false, error: found.error };
  if (await account(email)) return { ok: false, error: 'exists' };
  const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
  const wait = await approvalOn();
  const made = await db.from('accounts').insert({ email, pass_salt: salt, pass_hash: await hashPassword(password, salt), ...(wait ? { status: 'pending' } : {}) });
  if (made.error) {
    if ((made.error as Any).code === '23505') return { ok: false, error: 'exists' };
    throw made.error;
  }
  const row: Record<string, unknown> = { email, name, levels: withLevel(await levelsOf(email), found.level) };
  const cls = str(d.cls, 60).trim(), phone = str(d.phone, 30).trim();
  if (cls) row.cls = cls; // otherwise keep what the teacher wrote in the class list
  if (phone) row.phone = phone;
  check(await db.from('students').upsert(row, { onConflict: 'email' }));
  if (wait) return { ok: false, error: 'pending' };
  return await loginAnswer(email, salt);
}

async function login(d: Any) {
  const email = emailOf(d.email), password = String(d.password ?? '').slice(0, 200);
  const a = email ? await account(email) : null;
  if (!a) return { ok: false, error: 'wrong login' };
  if (a.locked_until && Date.parse(a.locked_until) > Date.now()) return { ok: false, error: 'locked' };
  if (!same(await hashPassword(password, a.pass_salt), a.pass_hash)) {
    const fails = (a.fails ?? 0) + 1, lock = fails >= MAX_LOGIN_FAILS;
    check(await db.from('accounts').update({
      fails: lock ? 0 : fails, locked_until: lock ? new Date(Date.now() + LOCK_MINUTES * 60_000).toISOString() : null,
    }).eq('email', email));
    return { ok: false, error: lock ? 'locked' : 'wrong login' };
  }
  check(await db.from('accounts').update({ fails: 0, locked_until: null }).eq('email', email));
  if (a.status === 'pending') return { ok: false, error: 'pending' };
  if (a.status === 'blocked') return { ok: false, error: 'blocked' };
  return await loginAnswer(email, a.pass_salt);
}

async function saveProgress(d: Any) {
  const email = await loggedIn(d.student);
  if (!email) return { ok: false, error: 'login' };
  const p = d.progress ?? {};
  const old = check(await db.from('students').select('scores').eq('email', email).maybeSingle()) as Any;
  const scores = mergeScores(old?.scores, d.scores);
  const done = new Set<string>([...(Array.isArray(d.done) ? d.done : []).map((x: unknown) => str(x, 100)), ...Object.keys(scores.skill)]);
  const row: Record<string, unknown> = {
    email,
    name: str(d.student.name, 120), cls: str(d.student.cls, 60),
    overall: num(p.overall), listening: num(p.listening), pronounce: num(p.pronounce), lessons: num(p.lessons),
    placement: str(p.placement, 60),
    last_active: dateOrNull(d.lastActive),
    updated_at: new Date().toISOString(),
    done: [...done].slice(0, MAX_SCORES),
    scores,
  };
  const phone = str(d.student.phone, 30);
  if (phone) row.phone = phone; // otherwise keep the phone from the class list
  check(await db.from('students').upsert(row, { onConflict: 'email' }));
  return { ok: true, levels: await levelsOf(email), scores };
}

// ---------------- speaking feedback from Claude ----------------
function callClaude(key: string, payload: Any, withFallback: boolean) {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2026-10-21' };
  const body = { ...payload };
  if (withFallback) {
    headers['anthropic-beta'] = 'server-side-fallback-2026-07-01';
    body.fallbacks = 'default';
  }
  return fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(70_000),
  });
}
// Sends the request; if the refusal-fallback option is rejected, sends it again without it.
async function askClaude(key: string, payload: Any) {
  const resp = await callClaude(key, payload, true);
  return resp.status === 400 ? await callClaude(key, payload, false) : resp;
}
const textOf = (data: Any): string => (data.content ?? []).filter((b: Any) => b.type === 'text').map((b: Any) => b.text).join('');
const cleanScore = (o: Any) =>
  o && typeof o === 'object' ? { score: Math.max(0, Math.min(100, Math.round(Number(o.score) || 0))), comment: str(o.comment, 600) } : null;
const cleanList = (a: unknown, n: number) => (Array.isArray(a) ? a : []).slice(0, n).map((x) => str(x, 400));

const SYSTEM =
  "You are an experienced, kind English teacher giving feedback on a student's spoken answer. " +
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

async function speakingFeedback(d: Any) {
  const key = Deno.env.get('ANTHROPIC_API_KEY');
  if (!key) return { ok: false, error: 'no key' };
  const s = d.student ?? {}, email = await loggedIn(s);
  if (!email) return { ok: false, error: 'not registered' };
  const transcript = str(d.transcript, 6000);
  if (transcript.split(' ').length < 15) return { ok: false, error: 'too short' };

  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date());
  const slot = check(await db.rpc('take_ai_slot', {
    p_email: email, p_day: today, p_max_student: AI_MAX_PER_STUDENT_PER_DAY, p_max_day: AI_MAX_PER_DAY,
  }));
  if (slot !== 'ok') return { ok: false, error: slot };

  const task = d.task ?? {}, m = d.metrics ?? {};
  const user =
    `Task: ${str(task.title, 200)}\nTask instructions: ${str(task.prompt, 2000)}` +
    `\nCEFR level of the task: ${str(task.level, 20)}\nExpected register: ${str(task.register || 'any', 40)}` +
    `\nStudent: ${str(s.name, 120)}` +
    `\nMeasurements: spoke for ${num(m.seconds)} seconds, ${num(m.words)} words, ${num(m.wordsPerMinute)}` +
    ` words per minute, ${num(m.pauses)} pauses (${num(m.longPauses)} longer than 2 seconds), ${num(m.fillers)} fillers, ${num(m.repeats)} repeated words.` +
    `\n\nTranscript:\n${transcript}`;

  const resp = await askClaude(key, {
    model: AI_MODEL, max_tokens: 6000, output_config: { effort: 'low' }, system: SYSTEM, messages: [{ role: 'user', content: user }],
  });
  if (resp.status === 429 || resp.status >= 500) return { ok: false, error: 'busy' };
  if (resp.status !== 200) return { ok: false, error: 'ai error ' + resp.status };
  const data = await resp.json();
  if (data.stop_reason === 'refusal') return { ok: false, error: 'refusal' };
  const txt = textOf(data), a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b <= a) return { ok: false, error: 'bad answer' };
  let f: Any;
  try { f = JSON.parse(txt.substring(a, b + 1)); } catch { return { ok: false, error: 'bad answer' }; }
  const fb = {
    cefr: str(f.cefr, 3), summary: str(f.summary, 800),
    fluency: cleanScore(f.fluency), accuracy: cleanScore(f.accuracy), vocabulary: cleanScore(f.vocabulary),
    formal: cleanScore(f.formal), informal: cleanScore(f.informal),
    corrections: (Array.isArray(f.corrections) ? f.corrections : []).slice(0, 5)
      .map((c: Any) => ({ said: str(c?.said, 300), better: str(c?.better, 300), why: str(c?.why, 300) })),
    strengths: cleanList(f.strengths, 5), weaknesses: cleanList(f.weaknesses, 5), tips: cleanList(f.tips, 4),
  };
  // logging is optional: a failure here must not hide the feedback
  const log = await db.from('speaking_log').insert({
    name: str(s.name, 120), cls: str(s.cls, 60), email, topic: str(task.title, 200),
    seconds: num(m.seconds), words: num(m.words), level: fb.cefr,
    fluency: fb.fluency?.score, accuracy: fb.accuracy?.score, vocabulary: fb.vocabulary?.score,
    formal: fb.formal?.score, informal: fb.informal?.score, summary: fb.summary,
  });
  if (log.error) console.error(log.error);
  return { ok: true, feedback: fb, model: data.model };
}

// The teacher's "Test the speaking AI" button.
async function testAI() {
  const key = Deno.env.get('ANTHROPIC_API_KEY');
  if (!key) return { ok: false, error: 'no key' };
  const resp = await askClaude(key, {
    model: AI_MODEL, max_tokens: 200, output_config: { effort: 'low' }, messages: [{ role: 'user', content: 'Reply with the single word: ready' }],
  });
  if (resp.status === 401) return { ok: false, error: 'the API key is not valid' };
  if (resp.status !== 200) return { ok: false, error: 'ai error ' + resp.status };
  const data = await resp.json();
  return { ok: true, model: data.model || AI_MODEL, text: textOf(data).slice(0, 40) };
}

async function handlePost(d: Any) {
  switch (d.action) {
    case 'progress': return await saveProgress(d);
    case 'register': return await register(d);
    case 'login': return await login(d);
    case 'unlock': return await unlock(d);
    case 'levelcodes': {
      if (!isTeacher(d.key)) return { ok: false, error: 'wrong key' };
      const codes = LEVEL_IDS.map((id) => codeOf(d.codes?.[id])); // an empty code closes sign up for that level
      if (codes.some((c) => c && c.length < 6)) return { ok: false, error: 'too short' };
      const used = codes.filter(Boolean);
      if (new Set(used).size !== used.length) return { ok: false, error: 'same code' };
      for (let i = 0; i < LEVEL_IDS.length; i++) await setSetting('code_' + LEVEL_IDS[i], codes[i]);
      return { ok: true };
    }
    case 'setstatus': {   // Allow / Reject / Block
      if (!isTeacher(d.key)) return { ok: false, error: 'wrong key' };
      const email = emailOf(d.email), what = String(d.status);
      if (!email || !['approved', 'blocked', 'rejected'].includes(what)) return { ok: false, error: 'bad request' };
      const a = await account(email);
      if (!a) return { ok: false, error: 'no account' };
      if (what === 'rejected') {   // only a student who is still waiting can be rejected; the sign up is removed
        if ((a.status ?? 'approved') !== 'pending') return { ok: false, error: 'not pending' };
        check(await db.from('accounts').delete().eq('email', email));
        check(await db.from('students').delete().eq('email', email));
      } else check(await db.from('accounts').update({ status: what }).eq('email', email));
      return { ok: true };
    }
    case 'approval': {   // turn the approval of new students on or off
      if (!isTeacher(d.key)) return { ok: false, error: 'wrong key' };
      await setSetting('approve_new', d.on ? '1' : '0');
      return { ok: true };
    }
    case 'resetpassword': {
      if (!isTeacher(d.key)) return { ok: false, error: 'wrong key' };
      check(await db.from('accounts').delete().eq('email', emailOf(d.email)));
      return { ok: true };
    }
    case 'meanings': return await saveMeanings(d);
    case 'board': return await board(d);
    case 'speaking': return await speakingFeedback(d);
    case 'speakingtest':
      return isTeacher(d.key) ? await testAI() : { ok: false, error: 'wrong key' };
    case 'homework': {
      if (!isTeacher(d.key)) return { ok: false, error: 'wrong key' };
      const count = check(await db.rpc('replace_homework', { items: Array.isArray(d.items) ? d.items : [] }));
      return { ok: true, count };
    }
    case 'roster': {
      if (!isTeacher(d.key)) return { ok: false, error: 'wrong key' };
      const r = check(await db.rpc('save_roster', { list: Array.isArray(d.students) ? d.students : [] })) as Any;
      return { ok: true, ...r };
    }
    default: return { ok: false };
  }
}

Deno.serve(async (req) => {
  try {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method === 'GET') {
      const q = new URL(req.url).searchParams;
      // students' pages read the homework list (no names or emails)
      if (q.get('action') === 'homework') return json({ ok: true, homework: await homework() });
      if (q.get('action') === 'meanings') return json({ ok: true, meanings: await meanings() });
      if (!isTeacher(q.get('key'))) return json({ ok: false, error: 'wrong key' });
      const accounts = new Map<string, string>();
      for (let from = 0; ; from += 1000) {
        const rows = check(await db.from('accounts').select('*').order('email').range(from, from + 999)) as Any[];
        rows.forEach((r) => accounts.set(r.email, r.status ?? 'approved'));
        if (rows.length < 1000) break;
      }
      return json({
        ok: true, homework: await homework(), levelCodes: await levelCodes(), approval: await approvalOn(),
        students: (await allStudents()).map((s) => ({ ...s, account: accounts.has(s.email), status: accounts.get(s.email) ?? '' })),
      });
    }
    if (req.method === 'POST') {
      const text = await req.text();
      if (text.length > MAX_BODY) return json({ ok: false, error: 'too large' });
      let d: Any;
      try { d = JSON.parse(text || '{}'); } catch { return json({ ok: false, error: 'bad request' }); }
      return json(await handlePost(d ?? {}));
    }
    return new Response('Method not allowed', { status: 405, headers: CORS });
  } catch (e) {
    console.error(e);
    return json({ ok: false, error: 'server error' });
  }
});
