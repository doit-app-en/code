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
    phone: r.phone, done: r.done ?? [],
  }));
}

async function saveProgress(d: Any) {
  const email = emailOf(d.student?.email);
  if (!email) return { ok: false };
  const p = d.progress ?? {};
  const row: Record<string, unknown> = {
    email,
    name: str(d.student.name, 120), cls: str(d.student.cls, 60),
    overall: num(p.overall), listening: num(p.listening), pronounce: num(p.pronounce), lessons: num(p.lessons),
    placement: str(p.placement, 60),
    last_active: dateOrNull(d.lastActive),
    updated_at: new Date().toISOString(),
    done: (Array.isArray(d.done) ? d.done : []).slice(0, 3000).map((x: unknown) => str(x, 100)),
  };
  const phone = str(d.student.phone, 30);
  if (phone) row.phone = phone; // otherwise keep the phone from the class list
  check(await db.from('students').upsert(row, { onConflict: 'email' }));
  return { ok: true };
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
  const s = d.student ?? {}, email = emailOf(s.email);
  if (!email) return { ok: false, error: 'not registered' };
  const found = check(await db.from('students').select('email').eq('email', email).maybeSingle());
  if (!found) return { ok: false, error: 'not registered' };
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
      if (!isTeacher(q.get('key'))) return json({ ok: false, error: 'wrong key' });
      return json({ ok: true, homework: await homework(), students: await allStudents() });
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
