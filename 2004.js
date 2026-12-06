'use strict';
/**
 * IELTS & MULTI-LEVEL 2004 ULTIMATE AI
 * Telegraf + PostgreSQL + Google Gemini (@google/genai)
 * Node.js 22+ / Termux
 */
require('dotenv').config();
const http = require('http');
const { Telegraf } = require('telegraf');
const { Pool } = require('pg');
const { GoogleGenAI } = require('@google/genai');

// ====================== CONFIG ======================
const { BOT_TOKEN, GEMINI_API_KEY, DATABASE_URL } = process.env;
const ADMIN_ID = Number(process.env.ADMIN_ID);
const PORT = Number(process.env.PORT) || 3000;
const TZ = process.env.TIMEZONE || 'Asia/Tashkent';
const DEFAULT_MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite';

if (!BOT_TOKEN || !DATABASE_URL || !ADMIN_ID) {
  console.error('❌ .env faylida BOT_TOKEN, DATABASE_URL va ADMIN_ID to‘ldirilishi shart.');
  process.exit(1);
}
if (!GEMINI_API_KEY) console.warn('⚠️ GEMINI_API_KEY yo‘q — AI funksiyalari ishlamaydi.');

const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
});
pool.on('error', (e) => console.error('PG pool error:', e.message));

const bot = new Telegraf(BOT_TOKEN, { handlerTimeout: 240000 });
const ai = GEMINI_API_KEY ? new GoogleGenAI({ apiKey: GEMINI_API_KEY }) : null;
const START_TIME = Date.now();

// ====================== HELPERS ======================
const q = (t, p) => pool.query(t, p);
const one = async (t, p) => (await pool.query(t, p)).rows[0];
const all = async (t, p) => (await pool.query(t, p)).rows;
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtDate = (d) => (d ? new Date(d).toLocaleString('en-GB', { timeZone: TZ, hour12: false }) : '—');
const fmtTime = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const num = (v, min, max) => { v = Number(v); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : null; };
const half = (v) => Math.round(v * 2) / 2;
const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
const btn = (text, data) => ({ text, callback_data: data });
const kb = (rows) => ({ reply_markup: { inline_keyboard: rows } });
const HOME = btn('🏠 Bosh menyu', 'm:home');
const LET = 'ABCDEFGH';
const isAdmin = (ctx) => !!ctx.from && ctx.from.id === ADMIN_ID;

const SKILLS = { listening: '🎧 Listening', reading: '📖 Reading', writing: '✍️ Writing', speaking: '🎤 Speaking', vocab: '🔤 Vocab & Grammar' };
const QTYPES = ['mcq', 'tfng', 'matching', 'completion', 'prompt'];
const scopeInfo = (s) => (s === 'I' ? { exam: 'IELTS', level: null, label: 'IELTS' } : { exam: 'ML', level: s, label: `Multi-Level ${s}` });

function splitText(text, max = 3800) {
  const out = []; let cur = '';
  for (const line of String(text).split('\n')) {
    let l = line;
    while (l.length > max) { if (cur) { out.push(cur); cur = ''; } out.push(l.slice(0, max)); l = l.slice(max); }
    if ((cur + '\n' + l).length > max) { out.push(cur); cur = l; } else cur = cur ? cur + '\n' + l : l;
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}
async function send(chatId, text, markup) {
  const parts = splitText(text);
  for (let i = 0; i < parts.length; i++) {
    await bot.telegram.sendMessage(chatId, parts[i], {
      parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(i === parts.length - 1 ? markup : {}),
    });
  }
}
async function show(ctx, text, markup) {
  if (ctx.callbackQuery && text.length < 3900) {
    try {
      await ctx.editMessageText(text, { parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...(markup || {}) });
      return;
    } catch (e) {
      if (/not modified/i.test(e.description || e.message || '')) return;
    }
  }
  await send(ctx.chat.id, text, markup);
}

// ====================== STATE / RATE LIMIT ======================
const states = new Map();
const setState = (uid, st) => states.set(uid, { ...st, ts: Date.now() });
const getState = (uid) => { const s = states.get(uid); if (!s) return null; if (Date.now() - s.ts > 30 * 60 * 1000) { states.delete(uid); return null; } return s; };
const clearState = (uid) => states.delete(uid);

const hits = new Map();
function rateLimited(uid) {
  const now = Date.now(); const arr = (hits.get(uid) || []).filter((t) => now - t < 10000);
  arr.push(now); hits.set(uid, arr);
  return arr.length > 15;
}
const hitsCleaner = setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > 20000) hits.delete(k); }, 60000);

// ====================== SETTINGS ======================
const DEFAULTS = { gemini_model: DEFAULT_MODEL, ai_temperature: '0.4', ai_enabled: '1', max_audio_mb: '10', daily_ai_limit: '30' };
const settings = new Map();
const S = (k) => settings.get(k) ?? DEFAULTS[k];
async function loadSettings() {
  for (const [k, v] of Object.entries(DEFAULTS)) await q('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO NOTHING', [k, v]);
  for (const r of await all('SELECT key,value FROM settings')) settings.set(r.key, r.value);
}
async function setSetting(k, v) {
  await q('INSERT INTO settings(key,value) VALUES($1,$2) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value', [k, String(v)]);
  settings.set(k, String(v));
}
const blockedSet = new Set();
async function loadBlocked() { blockedSet.clear(); for (const r of await all('SELECT user_id FROM blocked_users')) blockedSet.add(Number(r.user_id)); }
const adminLog = (action, details) => q('INSERT INTO admin_logs(admin_id,action,details) VALUES($1,$2,$3)', [ADMIN_ID, action, clip(details || '', 500)]).catch(() => {});

// ====================== DATABASE ======================
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users(
  id BIGINT PRIMARY KEY, username TEXT, first_name TEXT, target TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), last_active TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS blocked_users(
  user_id BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, reason TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS audio_files(
  id SERIAL PRIMARY KEY, title TEXT NOT NULL, file_id TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'audio',
  size_bytes BIGINT, duration INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS questions(
  id SERIAL PRIMARY KEY,
  exam TEXT NOT NULL CHECK (exam IN ('IELTS','ML')),
  level TEXT CHECK (level IN ('B1','B2','C1')),
  skill TEXT NOT NULL CHECK (skill IN ('listening','reading','writing','speaking','vocab')),
  qtype TEXT NOT NULL CHECK (qtype IN ('mcq','tfng','matching','completion','prompt')),
  section INT NOT NULL DEFAULT 1,
  passage TEXT, prompt TEXT NOT NULL, options JSONB NOT NULL DEFAULT '[]', answer TEXT, explanation TEXT,
  audio_id INT REFERENCES audio_files(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_q_filter ON questions(exam, level, skill);
CREATE TABLE IF NOT EXISTS tests(
  id SERIAL PRIMARY KEY, title TEXT NOT NULL,
  exam TEXT NOT NULL CHECK (exam IN ('IELTS','ML')), level TEXT CHECK (level IN ('B1','B2','C1')),
  skill TEXT NOT NULL CHECK (skill IN ('listening','reading','vocab','full')),
  duration_min INT NOT NULL DEFAULT 30 CHECK (duration_min BETWEEN 1 AND 300),
  active BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_tests_active ON tests(active, skill, exam, level);
CREATE TABLE IF NOT EXISTS test_questions(
  test_id INT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  question_id INT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  position INT NOT NULL, PRIMARY KEY(test_id, question_id));
CREATE INDEX IF NOT EXISTS idx_tq_pos ON test_questions(test_id, position);
CREATE TABLE IF NOT EXISTS test_sessions(
  id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  test_id INT NOT NULL REFERENCES tests(id) ON DELETE CASCADE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(), deadline TIMESTAMPTZ NOT NULL, finished_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'active', cur INT NOT NULL DEFAULT 0, touched TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_ts_user ON test_sessions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_ts_deadline ON test_sessions(status, deadline);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ts_active ON test_sessions(user_id, test_id) WHERE status='active';
CREATE TABLE IF NOT EXISTS test_answers(
  session_id INT NOT NULL REFERENCES test_sessions(id) ON DELETE CASCADE,
  question_id INT NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  answer TEXT, is_correct BOOLEAN NOT NULL DEFAULT false, answered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(session_id, question_id));
CREATE TABLE IF NOT EXISTS results(
  id SERIAL PRIMARY KEY, session_id INT, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  test_id INT, test_title TEXT, skill TEXT, correct INT NOT NULL, total INT NOT NULL, percent NUMERIC(5,2) NOT NULL,
  estimate TEXT, details JSONB NOT NULL DEFAULT '[]', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_results_user ON results(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS writing_submissions(
  id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam TEXT, level TEXT, task INT, prompt TEXT, text TEXT, feedback JSONB, estimate TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_ws_user ON writing_submissions(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS speaking_submissions(
  id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  exam TEXT, level TEXT, part INT, prompt TEXT, input_type TEXT, transcript TEXT, feedback JSONB, estimate TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_ss_user ON speaking_submissions(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS user_progress(
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE, skill TEXT NOT NULL,
  attempts INT NOT NULL DEFAULT 0, avg_percent NUMERIC(5,2) NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, skill));
CREATE TABLE IF NOT EXISTS admin_logs(
  id SERIAL PRIMARY KEY, admin_id BIGINT NOT NULL, action TEXT NOT NULL, details TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS ai_usage(
  id SERIAL PRIMARY KEY, user_id BIGINT, kind TEXT, model TEXT, ok BOOLEAN NOT NULL DEFAULT true, tokens INT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_ai_user ON ai_usage(user_id, created_at);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;
async function initDb() {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(20042004)');
    await c.query(SCHEMA);
  } finally {
    await c.query('SELECT pg_advisory_unlock(20042004)').catch(() => {});
    c.release();
  }
}

// ====================== AI (GEMINI) ======================
class AIError extends Error {}
async function callAI({ userId, kind, system, contents, json = false }) {
  if (!ai) throw new AIError('Gemini API kaliti sozlanmagan.');
  if (S('ai_enabled') !== '1') throw new AIError('AI xizmati vaqtincha o‘chirilgan.');
  if (userId !== ADMIN_ID) {
    const used = (await one("SELECT count(*)::int c FROM ai_usage WHERE user_id=$1 AND ok AND created_at > now() - interval '24 hours'", [userId])).c;
    if (used >= Number(S('daily_ai_limit'))) throw new AIError(`Kunlik AI limiti (${S('daily_ai_limit')}) tugadi. Ertaga qayta urinib ko‘ring.`);
  }
  const model = S('gemini_model');
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await ai.models.generateContent({
        model, contents,
        config: { systemInstruction: system, temperature: Number(S('ai_temperature')), ...(json ? { responseMimeType: 'application/json' } : {}) },
      });
      const text = (r.text || '').trim();
      if (!text) throw new AIError('AI bo‘sh javob qaytardi. Qayta urinib ko‘ring.');
      q('INSERT INTO ai_usage(user_id,kind,model,ok,tokens) VALUES($1,$2,$3,true,$4)', [userId, kind, model, r.usageMetadata?.totalTokenCount || null]).catch(() => {});
      return text;
    } catch (e) {
      lastErr = e;
      if (e instanceof AIError) break;
      if ([429, 500, 503, 504].includes(Number(e.status || e.code)) && i < 2) { await sleep(1500 * (i + 1)); continue; }
      break;
    }
  }
  q('INSERT INTO ai_usage(user_id,kind,model,ok) VALUES($1,$2,$3,false)', [userId, kind, model]).catch(() => {});
  if (lastErr instanceof AIError) throw lastErr;
  const code = Number(lastErr?.status || lastErr?.code);
  console.error('Gemini xatosi:', code || '', String(lastErr?.message || '').slice(0, 200));
  if (code === 429) throw new AIError('AI so‘rovlar limiti vaqtincha tugadi. Birozdan so‘ng urinib ko‘ring.');
  if ([400, 401, 403, 404].includes(code)) throw new AIError('AI sozlamasida muammo (API kalit yoki model nomi). Admin bilan bog‘laning.');
  throw new AIError('AI xizmatida vaqtinchalik xatolik. Birozdan so‘ng qayta urinib ko‘ring.');
}
function parseJSON(t) {
  const c = String(t).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(c); } catch { /* fallthrough */ }
  const m = c.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch { /* fallthrough */ } }
  throw new AIError('AI javobi noto‘g‘ri formatda keldi. Qayta urinib ko‘ring.');
}
const textContents = (t) => [{ role: 'user', parts: [{ text: t }] }];
async function replyErr(ctx, e) {
  if (e instanceof AIError) return ctx.reply('⚠️ ' + e.message);
  console.error('Xato:', e);
  return ctx.reply('⚠️ Kutilmagan xatolik yuz berdi. Qayta urinib ko‘ring.').catch(() => {});
}

// ====================== SCORING ======================
function ieltsBand(raw40) {
  const t = [[39, 9], [37, 8.5], [35, 8], [33, 7.5], [30, 7], [27, 6.5], [23, 6], [19, 5.5], [15, 5], [13, 4.5], [10, 4], [8, 3.5], [6, 3], [4, 2.5]];
  for (const [min, b] of t) if (raw40 >= min) return b;
  return 2;
}
function estimateScore(t, percent) {
  if (t.exam === 'IELTS') return `Band ~${ieltsBand(Math.round(percent * 0.4)).toFixed(1)} (taxminiy)`;
  const s = Math.round(percent * 0.75);
  const lv = s >= 65 ? 'C1' : s >= 51 ? 'B2' : s >= 38 ? 'B1' : 'B1 dan past';
  return `~${s}/75 → ${lv} (taxminiy)`;
}

// ====================== USER MENUS ======================
async function sendHome(ctx) {
  clearState(ctx.from.id);
  const act = await all("SELECT s.id, t.title FROM test_sessions s JOIN tests t ON t.id=s.test_id WHERE s.user_id=$1 AND s.status='active' AND s.deadline>now() ORDER BY s.touched DESC LIMIT 3", [ctx.from.id]);
  const rows = [
    ...act.map((a) => [btn(`▶️ Davom: ${clip(a.title, 30)}`, `rs:${a.id}`)]),
    [btn('🎓 IELTS Preparation', 'm:ielts'), btn('🇺🇿 Multi-Level B1/B2/C1', 'm:ml')],
    [btn('📚 Full Mock Exams', 'm:mock')],
    [btn('🎧 Listening', 'x:listening'), btn('📖 Reading', 'x:reading')],
    [btn('✍️ Writing', 'x:writing'), btn('🎤 Speaking', 'x:speaking')],
    [btn('🤖 AI English Tutor', 'm:tutor')],
    [btn('🔤 Vocabulary & Grammar', 'm:vocab')],
    [btn('👤 My Profile', 'm:profile'), btn('📊 My Results', 'm:results')],
  ];
  const t = `🎓 <b>IELTS & MULTI-LEVEL 2004 ULTIMATE AI</b>\n\nSalom, <b>${esc(ctx.from.first_name || 'do‘st')}</b>! IELTS va Multi-Level (CEFR) imtihonlariga tayyorlanish uchun AI platformasi.\n\n<i>Eslatma: bu yerdagi savollar va ballar rasmiy imtihon materiali emas, natijalar taxminiy.</i>`;
  return show(ctx, t, kb(rows));
}
const scopeButtons = (skill) => [[btn('IELTS', `sk:I:${skill}`)], [btn('B1', `sk:B1:${skill}`), btn('B2', `sk:B2:${skill}`), btn('C1', `sk:C1:${skill}`)], [HOME]];

async function scopeMenu(ctx, scope) {
  const s = scopeInfo(scope);
  const rows = [
    [btn(SKILLS.listening, `sk:${scope}:listening`), btn(SKILLS.reading, `sk:${scope}:reading`)],
    [btn(SKILLS.writing, `sk:${scope}:writing`), btn(SKILLS.speaking, `sk:${scope}:speaking`)],
    [btn('📚 Full Mock', `mk:${scope}`)],
    [btn('⬅️ Orqaga', scope === 'I' ? 'm:home' : 'm:ml'), HOME],
  ];
  return show(ctx, `📌 <b>${esc(s.label)}</b>\nBo‘limni tanlang:`, kb(rows));
}
async function listTests(ctx, title, tests, back) {
  const rows = tests.map((t) => [btn(`${clip(t.title, 34)} · ${t.n} savol · ${t.duration_min} min`, `ts:${t.id}`)]);
  rows.push([btn('⬅️ Orqaga', back), HOME]);
  return show(ctx, tests.length ? `${title}\nTestni tanlang:` : `${title}\n\nHozircha faol testlar yo‘q. Keyinroq qayting.`, kb(rows));
}
const TEST_SQL = 'SELECT t.*, (SELECT count(*)::int FROM test_questions WHERE test_id=t.id) n FROM tests t WHERE t.active';

async function skillMenu(ctx, scope, skill) {
  const s = scopeInfo(scope);
  if (['listening', 'reading'].includes(skill)) {
    const tests = await all(`${TEST_SQL} AND t.skill=$1 AND t.exam=$2 AND t.level IS NOT DISTINCT FROM $3::text ORDER BY t.id DESC LIMIT 20`, [skill, s.exam, s.level]);
    return listTests(ctx, `${SKILLS[skill]} · <b>${esc(s.label)}</b>`, tests, `sc:${scope}`);
  }
  if (skill === 'writing') {
    const rows = s.exam === 'IELTS' ? [[btn('Task 1', `wr:${scope}:1`), btn('Task 2', `wr:${scope}:2`)]] : [[btn('✍️ Boshlash', `wr:${scope}:1`)]];
    rows.push([btn('⬅️ Orqaga', `sc:${scope}`), HOME]);
    return show(ctx, `✍️ <b>Writing · ${esc(s.label)}</b>\nGemini sizning yozuvingizni baholaydi.`, kb(rows));
  }
  if (skill === 'speaking') {
    const rows = [[btn('Part 1', `sp:${scope}:1`), btn('Part 2', `sp:${scope}:2`), btn('Part 3', `sp:${scope}:3`)], [btn('⬅️ Orqaga', `sc:${scope}`), HOME]];
    return show(ctx, `🎤 <b>Speaking · ${esc(s.label)}</b>\nPart tanlang. Javobni voice yoki matn qilib yuborasiz.`, kb(rows));
  }
}

// ====================== WRITING / SPEAKING ======================
const DEF_WRITING = {
  'IELTS-1': ['The table shows the percentage of households with internet access in four countries in 2000, 2010 and 2020: Country A 12%/45%/88%; Country B 5%/30%/72%; Country C 20%/60%/93%; Country D 2%/15%/50%. Summarise the information by selecting and reporting the main features, and make comparisons where relevant. Write at least 150 words.'],
  'IELTS-2': ['Some people think that children should start school at a very early age, while others believe they should begin later. Discuss both views and give your own opinion. Write at least 250 words.', 'Many people say technology makes us less social. To what extent do you agree or disagree? Write at least 250 words.'],
  B1: ['Write an email to a friend (80-100 words) inviting him/her to your birthday party. Say when and where it is, and what you will do.'],
  B2: ['Write an essay (180-200 words): "Is it better to study at home or abroad?" Give reasons and examples.'],
  C1: ['Write a discursive essay (250 words): "Social media has done more harm than good to young people." Evaluate arguments for and against and give a reasoned conclusion.'],
};
const DEF_SPEAKING = {
  1: ['Let’s talk about your hometown. Where is it and what do you like about it?', 'Do you prefer studying in the morning or in the evening? Why?', 'What do you usually do in your free time?'],
  2: ['Describe a person who has influenced you. You should say: who the person is, how you know them, what they did, and explain why they influenced you.', 'Describe a place you would like to visit. You should say: where it is, how you would get there, what you would do, and explain why you want to go.'],
  3: ['How has technology changed the way people learn languages?', 'Do you think people today are more or less patient than in the past? Why?'],
};
const pick = (a) => a[Math.floor(Math.random() * a.length)];

async function startWriting(ctx, scope, task) {
  const s = scopeInfo(scope);
  const row = await one("SELECT prompt FROM questions WHERE skill='writing' AND exam=$1 AND level IS NOT DISTINCT FROM $2::text AND section=$3 ORDER BY random() LIMIT 1", [s.exam, s.level, Number(task)]);
  const prompt = row ? row.prompt : pick(DEF_WRITING[s.exam === 'IELTS' ? `IELTS-${task}` : s.level] || DEF_WRITING['IELTS-2']);
  setState(ctx.from.id, { type: 'writing', exam: s.exam, level: s.level, task: Number(task), prompt });
  return show(ctx, `✍️ <b>Writing · ${esc(s.label)}${s.exam === 'IELTS' ? ` · Task ${task}` : ''}</b>\n\n${esc(prompt)}\n\n📩 Javobingizni <b>bitta xabar</b> ko‘rinishida yuboring (kamida 30 so‘z, ko‘pi bilan 6000 belgi).`,
    kb([[btn('🔄 Boshqa mavzu', `wr:${scope}:${task}`)], [btn('⬅️ Orqaga', `sk:${scope}:writing`), HOME]]));
}
const WRITING_SYS = (ielts) => `You are a strict, experienced ${ielts ? 'IELTS Writing examiner' : 'CEFR (Uzbekistan Multi-Level) writing examiner'}. Evaluate the student's text against the task prompt.
Return ONLY a JSON object, no markdown:
{"estimate":"${ielts ? 'overall band 0-9 in 0.5 steps, e.g. 6.5' : 'CEFR level: A2, B1, B2 or C1'}",
"scores":{"task_response":number,"coherence":number,"vocabulary":number,"grammar":number},
"strengths":["..."],"errors":[{"original":"exact fragment","correction":"fixed version","explanation":"short reason"}],
"improvements":["..."],"model_tip":"one short sentence"}
Scores are ${ielts ? '0-9 (0.5 steps)' : '1-5'}. Maximum 10 errors. Write explanations/strengths/improvements in Uzbek (Latin script); keep "original" and "correction" in English. Be honest: this is an unofficial estimate.`;

function normWriting(j, ielts) {
  const mx = ielts ? 9 : 5, mn = ielts ? 0 : 1;
  const sc = j.scores || {};
  const g = (v) => { const n = num(v, mn, mx); return n == null ? null : ielts ? half(n) : Math.round(n * 10) / 10; };
  const scores = { task: g(sc.task_response), coherence: g(sc.coherence), vocabulary: g(sc.vocabulary), grammar: g(sc.grammar) };
  const vals = Object.values(scores).filter((v) => v != null);
  if (!vals.length) throw new AIError('AI javobi to‘liq emas. Qayta urinib ko‘ring.');
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  let estimate;
  if (ielts) { const n = num(parseFloat(j.estimate), 0, 9); estimate = `Band ${(n == null ? half(avg) : half(n)).toFixed(1)}`; }
  else { const m = String(j.estimate || '').toUpperCase().match(/\b(A1|A2|B1|B2|C1|C2)\b/); estimate = m ? m[1] : avg < 2 ? 'A2' : avg < 3 ? 'B1' : avg < 4 ? 'B2' : 'C1'; }
  const arr = (a, n, l) => (Array.isArray(a) ? a.slice(0, n).map((x) => clip(x, l)) : []);
  const errors = (Array.isArray(j.errors) ? j.errors : []).slice(0, 10).map((e) => ({ original: clip(e?.original, 200), correction: clip(e?.correction, 200), explanation: clip(e?.explanation, 250) })).filter((e) => e.original && e.correction);
  return { estimate, scores, strengths: arr(j.strengths, 5, 200), errors, improvements: arr(j.improvements, 5, 250), model_tip: clip(j.model_tip, 300) };
}
function fmtWriting(f, ielts) {
  let t = `✍️ <b>Writing tahlili</b>\n🎯 Taxminiy natija: <b>${esc(ielts ? f.estimate : 'CEFR ' + f.estimate)}</b>\n\n`;
  t += `• Task Response: <b>${f.scores.task ?? '—'}</b>\n• Coherence & Cohesion: <b>${f.scores.coherence ?? '—'}</b>\n• Vocabulary: <b>${f.scores.vocabulary ?? '—'}</b>\n• Grammar: <b>${f.scores.grammar ?? '—'}</b>`;
  if (f.strengths.length) t += `\n\n✅ <b>Kuchli tomonlar</b>\n` + f.strengths.map((x) => `• ${esc(x)}`).join('\n');
  if (f.errors.length) t += `\n\n❗ <b>Xatolar va tuzatishlar</b>\n` + f.errors.map((e, i) => `${i + 1}. ❌ ${esc(e.original)}\n   ✅ ${esc(e.correction)}\n   💡 ${esc(e.explanation)}`).join('\n');
  if (f.improvements.length) t += `\n\n📈 <b>Yaxshilash uchun</b>\n` + f.improvements.map((x) => `• ${esc(x)}`).join('\n');
  if (f.model_tip) t += `\n\n🧠 ${esc(f.model_tip)}`;
  return t + '\n\n<i>⚠️ Bu AI tomonidan berilgan taxminiy baho, rasmiy imtihon natijasi emas.</i>';
}
async function handleWriting(ctx, st, text) {
  const words = text.trim().split(/\s+/).length;
  if (text.length > 6000) return ctx.reply('⚠️ Matn juda uzun (maksimum 6000 belgi).');
  if (words < 30) return ctx.reply('⚠️ Matn juda qisqa (kamida 30 so‘z kerak). Davom ettirib qayta yuboring.');
  const wait = await ctx.reply('⏳ Gemini tekshirmoqda...');
  try {
    const ielts = st.exam === 'IELTS';
    const raw = await callAI({ userId: ctx.from.id, kind: 'writing', json: true, system: WRITING_SYS(ielts),
      contents: textContents(`TASK PROMPT:\n${st.prompt}\n\nSTUDENT TEXT (${words} words):\n${text}`) });
    const f = normWriting(parseJSON(raw), ielts);
    await q('INSERT INTO writing_submissions(user_id,exam,level,task,prompt,text,feedback,estimate) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [ctx.from.id, st.exam, st.level, st.task, st.prompt, text, JSON.stringify(f), f.estimate]);
    clearState(ctx.from.id);
    await send(ctx.chat.id, fmtWriting(f, ielts), kb([[btn('✍️ Yana yozish', `sk:${st.exam === 'IELTS' ? 'I' : st.level}:writing`)], [HOME]]));
  } catch (e) { await replyErr(ctx, e); }
  finally { ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {}); }
}

async function startSpeaking(ctx, scope, part) {
  const s = scopeInfo(scope);
  const row = await one("SELECT prompt FROM questions WHERE skill='speaking' AND exam=$1 AND level IS NOT DISTINCT FROM $2::text AND section=$3 ORDER BY random() LIMIT 1", [s.exam, s.level, Number(part)]);
  const prompt = row ? row.prompt : pick(DEF_SPEAKING[part] || DEF_SPEAKING[1]);
  setState(ctx.from.id, { type: 'speaking', exam: s.exam, level: s.level, part: Number(part), prompt });
  return show(ctx, `🎤 <b>Speaking · ${esc(s.label)} · Part ${part}</b>\n\n${esc(prompt)}\n\n🎙 <b>Voice</b> xabar (tavsiya) yoki matn yuboring. Voice bo‘lsa pronunciation ham baholanadi.`,
    kb([[btn('🔄 Boshqa savol', `sp:${scope}:${part}`)], [btn('⬅️ Orqaga', `sk:${scope}:speaking`), HOME]]));
}
const SPEAKING_SYS = (ielts) => `You are an experienced ${ielts ? 'IELTS Speaking examiner' : 'CEFR (Uzbekistan Multi-Level) speaking examiner'}. Evaluate the student's answer to the question.
Return ONLY a JSON object, no markdown:
{"transcript":"what the student said (verbatim, or the given text)","estimate":"${ielts ? 'band 0-9 in 0.5 steps' : 'CEFR: A2, B1, B2 or C1'}",
"scores":{"fluency":number,"pronunciation":number or null,"grammar":number,"vocabulary":number},
"strengths":["..."],"errors":[{"original":"...","correction":"...","explanation":"..."}],"tips":["..."]}
Scores are ${ielts ? '0-9 (0.5 steps)' : '1-5'}. If the input is text only, set pronunciation to null. Write feedback in Uzbek (Latin script), keep original/correction in English. Be honest: unofficial estimate.`;
async function downloadAudio(ctx, fileId, size) {
  const maxB = Number(S('max_audio_mb')) * 1024 * 1024;
  if (size && size > maxB) throw new AIError(`Audio juda katta (maksimum ${S('max_audio_mb')} MB).`);
  const link = await ctx.telegram.getFileLink(fileId);
  const res = await fetch(link.href);
  if (!res.ok) throw new AIError('Audioni yuklab bo‘lmadi. Qayta yuboring.');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxB) throw new AIError(`Audio juda katta (maksimum ${S('max_audio_mb')} MB).`);
  return buf;
}
async function handleSpeaking(ctx, st, input) {
  const wait = await ctx.reply('⏳ Gemini tinglamoqda / tekshirmoqda...');
  try {
    const ielts = st.exam === 'IELTS';
    const parts = [];
    let inputType = 'text';
    if (input.audio) {
      if (input.audio.duration && input.audio.duration > 300) throw new AIError('Audio 5 daqiqadan oshmasligi kerak.');
      const buf = await downloadAudio(ctx, input.audio.file_id, input.audio.file_size);
      parts.push({ inlineData: { mimeType: input.audio.mime || 'audio/ogg', data: buf.toString('base64') } });
      parts.push({ text: `QUESTION: ${st.prompt}\nThe audio above is the student's spoken answer (Part ${st.part}).` });
      inputType = 'voice';
    } else {
      if (input.text.length > 3000) throw new AIError('Matn juda uzun (maksimum 3000 belgi).');
      parts.push({ text: `QUESTION: ${st.prompt}\nSTUDENT ANSWER (text, Part ${st.part}):\n${input.text}` });
    }
    const raw = await callAI({ userId: ctx.from.id, kind: 'speaking', json: true, system: SPEAKING_SYS(ielts), contents: [{ role: 'user', parts }] });
    const j = parseJSON(raw);
    const base = normWriting({ ...j, scores: { task_response: j.scores?.fluency, coherence: j.scores?.fluency, vocabulary: j.scores?.vocabulary, grammar: j.scores?.grammar } }, ielts);
    const mx = ielts ? 9 : 5, mn = ielts ? 0 : 1;
    const g = (v) => { const n = num(v, mn, mx); return n == null ? null : ielts ? half(n) : Math.round(n * 10) / 10; };
    const f = {
      estimate: base.estimate, transcript: clip(j.transcript, 1500),
      scores: { fluency: g(j.scores?.fluency), pronunciation: inputType === 'voice' ? g(j.scores?.pronunciation) : null, grammar: g(j.scores?.grammar), vocabulary: g(j.scores?.vocabulary) },
      strengths: base.strengths, errors: base.errors, tips: Array.isArray(j.tips) ? j.tips.slice(0, 5).map((x) => clip(x, 250)) : [],
    };
    await q('INSERT INTO speaking_submissions(user_id,exam,level,part,prompt,input_type,transcript,feedback,estimate) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
      [ctx.from.id, st.exam, st.level, st.part, st.prompt, inputType, f.transcript, JSON.stringify(f), f.estimate]);
    clearState(ctx.from.id);
    let t = `🎤 <b>Speaking tahlili (Part ${st.part})</b>\n🎯 Taxminiy natija: <b>${esc(ielts ? f.estimate : 'CEFR ' + f.estimate)}</b>\n\n`;
    if (f.transcript) t += `📝 <b>Transkript:</b> ${esc(f.transcript)}\n\n`;
    t += `• Fluency: <b>${f.scores.fluency ?? '—'}</b>\n• Pronunciation: <b>${f.scores.pronunciation ?? (inputType === 'voice' ? '—' : 'voice kerak')}</b>\n• Grammar: <b>${f.scores.grammar ?? '—'}</b>\n• Vocabulary: <b>${f.scores.vocabulary ?? '—'}</b>`;
    if (f.strengths.length) t += `\n\n✅ <b>Kuchli tomonlar</b>\n` + f.strengths.map((x) => `• ${esc(x)}`).join('\n');
    if (f.errors.length) t += `\n\n❗ <b>Xatolar</b>\n` + f.errors.map((e, i) => `${i + 1}. ❌ ${esc(e.original)}\n   ✅ ${esc(e.correction)}\n   💡 ${esc(e.explanation)}`).join('\n');
    if (f.tips.length) t += `\n\n📈 <b>Tavsiyalar</b>\n` + f.tips.map((x) => `• ${esc(x)}`).join('\n');
    t += '\n\n<i>⚠️ Bu AI tomonidan berilgan taxminiy baho, rasmiy natija emas.</i>';
    await send(ctx.chat.id, t, kb([[btn('🎤 Yana mashq', `sk:${ielts ? 'I' : st.level}:speaking`)], [HOME]]));
  } catch (e) { await replyErr(ctx, e); }
  finally { ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {}); }
}

// ====================== AI TUTOR ======================
const TUTOR_MODES = {
  free: { label: '💬 Erkin savol-javob', ask: 'Ingliz tili bo‘yicha istalgan savolingizni yozing.', sys: 'You are a friendly expert English tutor for IELTS and CEFR (B1-C1) learners from Uzbekistan. Answer clearly and briefly. Explain in Uzbek (Latin script) with English examples.' },
  grammar: { label: '📘 Grammar tushuntirish', ask: 'Grammatika mavzusini (masalan: "present perfect vs past simple") yoki gapni yozing.', sys: 'You are an English grammar teacher. Explain the topic in Uzbek (Latin script): rule, 3 examples in English, common mistakes, and a 3-question mini exercise with answers at the end.' },
  vocab: { label: '🔤 Vocabulary yordam', ask: 'So‘z yoki mavzu yozing (masalan: "environment" yoki "ambitious").', sys: 'You are a vocabulary coach. For a word: meaning (Uzbek), part of speech, 3 example sentences, collocations, synonyms, IELTS-style usage. For a topic: give 10 useful words/phrases with Uzbek meanings and examples.' },
  essay: { label: '📝 Essay correction', ask: 'Tuzatish uchun matnni yuboring.', sys: 'You are an English essay corrector. Give: 1) corrected version of the text, 2) list of main mistakes with short explanations in Uzbek (Latin script), 3) 3 improvement tips.' },
};
const PLAIN = ' Use plain text only: no Markdown symbols like ** or # or backticks. Use short lines, numbers and emojis for structure. Keep the answer under 3000 characters.';
async function tutorMenu(ctx) {
  const rows = [[btn(TUTOR_MODES.free.label, 'tu:free')], [btn(TUTOR_MODES.grammar.label, 'tu:grammar'), btn(TUTOR_MODES.vocab.label, 'tu:vocab')], [btn(TUTOR_MODES.essay.label, 'tu:essay')], [btn('🗓 Shaxsiy o‘quv reja', 'tu:plan')], [HOME]];
  return show(ctx, '🤖 <b>AI English Tutor</b>\nRejimni tanlang:', kb(rows));
}
async function handleTutor(ctx, st, text) {
  if (text.length > 4000) return ctx.reply('⚠️ Matn juda uzun (maksimum 4000 belgi).');
  const wait = await ctx.reply('⏳ Gemini javob tayyorlamoqda...');
  try {
    const hist = st.history || [];
    const contents = [...hist, { role: 'user', parts: [{ text }] }];
    const ans = await callAI({ userId: ctx.from.id, kind: 'tutor_' + st.mode, system: TUTOR_MODES[st.mode].sys + PLAIN, contents });
    const nh = [...contents, { role: 'model', parts: [{ text: clip(ans, 1500) }] }].slice(-6);
    setState(ctx.from.id, { ...st, history: nh });
    await send(ctx.chat.id, esc(ans), kb([[btn('⬅️ Tutor menyusi', 'm:tutor'), HOME]]));
  } catch (e) { await replyErr(ctx, e); }
  finally { ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {}); }
}
async function studyPlan(ctx) {
  const uid = ctx.from.id;
  const wait = await ctx.reply('⏳ Shaxsiy reja tuzilmoqda...');
  try {
    const u = await one('SELECT target FROM users WHERE id=$1', [uid]);
    const prog = await all('SELECT skill, attempts, avg_percent FROM user_progress WHERE user_id=$1', [uid]);
    const res = await all('SELECT test_title, percent, estimate FROM results WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5', [uid]);
    const wr = await all('SELECT exam, estimate, feedback FROM writing_submissions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 3', [uid]);
    const sp = await all('SELECT exam, estimate FROM speaking_submissions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 3', [uid]);
    const data = { target: u?.target || 'not set', progress: prog, recent_tests: res, writing: wr.map((w) => ({ exam: w.exam, estimate: w.estimate, errors: (w.feedback?.errors || []).slice(0, 3) })), speaking: sp };
    const ans = await callAI({ userId: uid, kind: 'plan', system: `You are an expert IELTS/CEFR study coach. Create a personal 7-day study plan from the student's data. Mention weakest skills first, give daily 45-60 minute tasks and 3 resources types. Write in Uzbek (Latin script).${PLAIN}`, contents: textContents(JSON.stringify(data)) });
    await send(ctx.chat.id, '🗓 <b>Shaxsiy o‘quv reja</b>\n\n' + esc(ans), kb([[btn('⬅️ Tutor menyusi', 'm:tutor'), HOME]]));
  } catch (e) { await replyErr(ctx, e); }
  finally { ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {}); }
}

// ====================== TEST ENGINE ======================
async function testCard(ctx, id) {
  const t = await one(`${TEST_SQL} AND t.id=$1`, [id]);
  if (!t) return show(ctx, '❌ Test topilmadi yoki yopilgan.', kb([[HOME]]));
  const label = t.exam === 'IELTS' ? 'IELTS' : `Multi-Level ${t.level}`;
  return show(ctx, `📝 <b>${esc(t.title)}</b>\n${label} · ${esc(t.skill)}\n❓ Savollar: <b>${t.n}</b>\n⏱ Vaqt: <b>${t.duration_min} daqiqa</b>\n\nBoshlagach taymer ishlaydi, javoblar avtomatik saqlanadi. Vaqt tugasa test o‘zi yakunlanadi.`,
    kb([[btn('▶️ Boshlash', `go:${t.id}`)], [HOME]]));
}
async function startTest(ctx, testId) {
  const uid = ctx.from.id;
  const t = await one(`${TEST_SQL} AND t.id=$1`, [testId]);
  if (!t) return show(ctx, '❌ Test topilmadi yoki yopilgan.', kb([[HOME]]));
  if (!t.n) return show(ctx, '⚠️ Bu testda hali savollar yo‘q.', kb([[HOME]]));
  let s = await one("SELECT * FROM test_sessions WHERE user_id=$1 AND test_id=$2 AND status='active'", [uid, testId]);
  if (s && new Date(s.deadline) <= new Date()) { const r = await finishSession(s.id, 'expired'); if (r) await sendResultMsg(uid, r, true); s = null; }
  if (!s) {
    try { s = await one("INSERT INTO test_sessions(user_id,test_id,deadline) VALUES($1,$2, now() + ($3 || ' minutes')::interval) RETURNING *", [uid, testId, String(t.duration_min)]); }
    catch (e) { if (e.code !== '23505') throw e; s = await one("SELECT * FROM test_sessions WHERE user_id=$1 AND test_id=$2 AND status='active'", [uid, testId]); }
  }
  return renderQuestion(ctx, s.id, s.cur);
}
const getQ = (testId, idx) => one(`SELECT q.*, a.file_id, a.kind AS akind, a.title AS atitle FROM test_questions tq JOIN questions q ON q.id=tq.question_id LEFT JOIN audio_files a ON a.id=q.audio_id WHERE tq.test_id=$1 ORDER BY tq.position, q.id OFFSET $2 LIMIT 1`, [testId, idx]);
async function sendAudioById(chatId, a) {
  const extra = { caption: a.atitle || a.title || undefined };
  if (a.akind === 'voice' || a.kind === 'voice') return bot.telegram.sendVoice(chatId, a.file_id || a.file_id, extra);
  if (a.akind === 'document' || a.kind === 'document') return bot.telegram.sendDocument(chatId, a.file_id, extra);
  return bot.telegram.sendAudio(chatId, a.file_id, extra);
}
async function loadActive(ctx, sid) {
  const s = await one('SELECT s.*, t.title FROM test_sessions s JOIN tests t ON t.id=s.test_id WHERE s.id=$1 AND s.user_id=$2', [sid, ctx.from.id]);
  if (!s) { await show(ctx, '❌ Sessiya topilmadi.', kb([[HOME]])); return null; }
  if (s.status !== 'active') { await show(ctx, 'ℹ️ Bu test allaqachon yakunlangan.', kb([[btn('📊 Natijalarim', 'm:results')], [HOME]])); return null; }
  if (new Date(s.deadline) <= new Date()) {
    const r = await finishSession(sid, 'expired'); if (r) await sendResultMsg(ctx.from.id, r, true); return null;
  }
  return s;
}
async function renderQuestion(ctx, sid, idx) {
  const s = await loadActive(ctx, sid);
  if (!s) return;
  const total = (await one('SELECT count(*)::int c FROM test_questions WHERE test_id=$1', [s.test_id])).c;
  if (!total) return show(ctx, '⚠️ Testda savollar yo‘q.', kb([[HOME]]));
  idx = Math.max(0, Math.min(Number(idx) || 0, total - 1));
  const qq = await getQ(s.test_id, idx);
  await q('UPDATE test_sessions SET cur=$2, touched=now() WHERE id=$1', [sid, idx]);
  const prevA = await one('SELECT answer FROM test_answers WHERE session_id=$1 AND question_id=$2', [sid, qq.id]);
  const left = Math.max(0, Math.floor((new Date(s.deadline) - Date.now()) / 1000));
  let t = `📝 <b>${esc(s.title)}</b>\n❓ ${idx + 1}/${total}   ⏱ ${fmtTime(left)}\n`;
  if (qq.passage) t += `\n📄 ${esc(qq.passage)}\n`;
  t += `\n<b>${idx + 1}.</b> ${esc(qq.prompt)}\n`;
  const opts = Array.isArray(qq.options) ? qq.options : [];
  const rows = [];
  if (qq.qtype === 'completion') t += '\n✍️ <i>Javobni matn ko‘rinishida yuboring.</i>';
  else {
    opts.forEach((o, i) => { t += `\n<b>${LET[i]})</b> ${esc(o)}`; });
    const bs = opts.map((o, i) => btn(`${prevA && norm(prevA.answer) === norm(o) ? '✅ ' : ''}${LET[i]}`, `an:${sid}:${idx}:${i}`));
    for (let i = 0; i < bs.length; i += 4) rows.push(bs.slice(i, i + 4));
  }
  if (prevA) t += `\n\n✅ Sizning javobingiz: <b>${esc(prevA.answer)}</b>`;
  if (idx === total - 1) t += '\n\n<i>Oxirgi savol. Tugatgach "Yakunlash" tugmasini bosing.</i>';
  if (qq.audio_id) rows.push([btn('🔁 Audioni qayta eshitish', `au:${qq.audio_id}`)]);
  const nav = [];
  if (idx > 0) nav.push(btn('⬅️ Oldingi', `nv:${sid}:${idx - 1}`));
  if (idx < total - 1) nav.push(btn('Keyingi ➡️', `nv:${sid}:${idx + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([btn('🏁 Yakunlash', `fin:${sid}`)]);
  // audio faqat yangi audio boshlanganda avtomatik yuboriladi
  if (qq.file_id) {
    let changed = idx === 0;
    if (idx > 0) { const pq = await getQ(s.test_id, idx - 1); changed = !pq || pq.audio_id !== qq.audio_id; }
    if (changed) await sendAudioById(ctx.chat.id, qq).catch((e) => console.error('Audio yuborilmadi:', e.message));
  }
  return show(ctx, t, kb(rows));
}
async function saveAnswer(sid, qq, given) {
  let ok;
  if (qq.qtype === 'completion') ok = String(qq.answer || '').split('|').map(norm).includes(norm(given));
  else ok = norm(qq.answer) === norm(given);
  await q(`INSERT INTO test_answers(session_id,question_id,answer,is_correct) VALUES($1,$2,$3,$4)
           ON CONFLICT (session_id,question_id) DO UPDATE SET answer=EXCLUDED.answer, is_correct=EXCLUDED.is_correct, answered_at=now()`, [sid, qq.id, given, ok]);
}
async function handleOptionAnswer(ctx, sid, idx, opt) {
  const s = await loadActive(ctx, sid);
  if (!s) return;
  const qq = await getQ(s.test_id, idx);
  if (!qq || qq.qtype === 'completion') return renderQuestion(ctx, sid, idx);
  const o = (qq.options || [])[opt];
  if (o == null) return renderQuestion(ctx, sid, idx);
  await saveAnswer(sid, qq, o);
  const total = (await one('SELECT count(*)::int c FROM test_questions WHERE test_id=$1', [s.test_id])).c;
  return renderQuestion(ctx, sid, idx + 1 < total ? idx + 1 : idx);
}
async function handleCompletion(ctx, text) {
  const s = await one("SELECT s.* FROM test_sessions s WHERE s.user_id=$1 AND s.status='active' AND s.deadline>now() ORDER BY s.touched DESC LIMIT 1", [ctx.from.id]);
  if (!s) return false;
  const qq = await getQ(s.test_id, s.cur);
  if (!qq || qq.qtype !== 'completion') return false;
  if (text.length > 200) { await ctx.reply('⚠️ Javob juda uzun.'); return true; }
  await saveAnswer(s.id, qq, text.trim());
  const total = (await one('SELECT count(*)::int c FROM test_questions WHERE test_id=$1', [s.test_id])).c;
  await renderQuestion(ctx, s.id, s.cur + 1 < total ? s.cur + 1 : s.cur);
  return true;
}
async function finishSession(sid, status = 'finished') {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const s = (await c.query("UPDATE test_sessions SET status=$2, finished_at=now() WHERE id=$1 AND status='active' RETURNING *", [sid, status])).rows[0];
    if (!s) { await c.query('ROLLBACK'); return null; }
    const t = (await c.query('SELECT * FROM tests WHERE id=$1', [s.test_id])).rows[0];
    const rows = (await c.query(`SELECT q.id, q.prompt, q.answer, q.explanation, ta.answer AS given, COALESCE(ta.is_correct,false) AS ok
      FROM test_questions tq JOIN questions q ON q.id=tq.question_id
      LEFT JOIN test_answers ta ON ta.question_id=q.id AND ta.session_id=$1
      WHERE tq.test_id=$2 ORDER BY tq.position, q.id`, [sid, s.test_id])).rows;
    const total = rows.length, correct = rows.filter((r) => r.ok).length;
    const percent = total ? +(correct * 100 / total).toFixed(2) : 0;
    const estimate = estimateScore(t, percent);
    const details = rows.map((r) => ({ id: r.id, q: clip(r.prompt, 160), given: r.given, answer: r.answer, ok: r.ok, exp: clip(r.explanation, 300) }));
    const res = (await c.query('INSERT INTO results(session_id,user_id,test_id,test_title,skill,correct,total,percent,estimate,details) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
      [sid, s.user_id, t.id, t.title, t.skill, correct, total, percent, estimate, JSON.stringify(details)])).rows[0];
    await c.query(`INSERT INTO user_progress(user_id,skill,attempts,avg_percent) VALUES($1,$2,1,$3)
      ON CONFLICT (user_id,skill) DO UPDATE SET avg_percent=(user_progress.avg_percent*user_progress.attempts+EXCLUDED.avg_percent)/(user_progress.attempts+1), attempts=user_progress.attempts+1, updated_at=now()`, [s.user_id, t.skill, percent]);
    await c.query('COMMIT');
    return res;
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
}
async function sendResultMsg(chatId, r, expired = false) {
  const det = Array.isArray(r.details) ? r.details : [];
  let t = `🏁 <b>${expired ? 'Vaqt tugadi — test avtomatik yakunlandi' : 'Test yakunlandi'}</b>\n📝 ${esc(r.test_title)}\n\n✅ To‘g‘ri: <b>${r.correct}/${r.total}</b> (${Number(r.percent).toFixed(1)}%)\n📊 Natija: <b>${esc(r.estimate)}</b>\n<i>⚠️ Bu taxminiy hisob — rasmiy imtihon bali emas.</i>`;
  const wrong = det.filter((d) => !d.ok);
  if (wrong.length) {
    t += `\n\n❌ <b>Xatolar tahlili</b> (${wrong.length} ta):`;
    wrong.slice(0, 15).forEach((d, i) => { t += `\n\n${i + 1}. ${esc(d.q)}\n   Sizniki: <b>${esc(d.given ?? 'javob berilmagan')}</b>\n   To‘g‘ri: <b>${esc(d.answer)}</b>${d.exp ? `\n   💡 ${esc(d.exp)}` : ''}`; });
    if (wrong.length > 15) t += `\n\n… va yana ${wrong.length - 15} ta xato.`;
  } else t += '\n\n🎉 Barcha javoblar to‘g‘ri!';
  const rows = [];
  if (wrong.length) rows.push([btn('🤖 AI tahlil va tavsiya', `rai:${r.id}`)]);
  rows.push([btn('📊 Natijalarim', 'm:results'), HOME]);
  return send(chatId, t, kb(rows));
}
async function aiResultAnalysis(ctx, id) {
  const r = await one('SELECT * FROM results WHERE id=$1 AND user_id=$2', [id, ctx.from.id]);
  if (!r) return ctx.reply('❌ Natija topilmadi.');
  const wait = await ctx.reply('⏳ Gemini tahlil qilmoqda...');
  try {
    const wrong = (r.details || []).filter((d) => !d.ok).slice(0, 25).map((d) => ({ q: d.q, given: d.given, correct: d.answer }));
    const ans = await callAI({ userId: ctx.from.id, kind: 'result_analysis', system: `You are an IELTS/CEFR coach. Analyse the student's mistakes: find patterns (grammar topics, question types, vocabulary), explain why answers were wrong, and give 5 concrete recommendations. Write in Uzbek (Latin script).${PLAIN}`,
      contents: textContents(JSON.stringify({ test: r.test_title, percent: r.percent, mistakes: wrong })) });
    await send(ctx.chat.id, '🤖 <b>AI tahlil</b>\n\n' + esc(ans), kb([[HOME]]));
  } catch (e) { await replyErr(ctx, e); }
  finally { ctx.telegram.deleteMessage(ctx.chat.id, wait.message_id).catch(() => {}); }
}

// ====================== PROFILE / RESULTS ======================
async function profileView(ctx) {
  const uid = ctx.from.id;
  const u = await one('SELECT * FROM users WHERE id=$1', [uid]);
  const prog = await all('SELECT skill, attempts, avg_percent FROM user_progress WHERE user_id=$1 ORDER BY skill', [uid]);
  const cnt = await one('SELECT (SELECT count(*)::int FROM results WHERE user_id=$1) tests, (SELECT count(*)::int FROM writing_submissions WHERE user_id=$1) w, (SELECT count(*)::int FROM speaking_submissions WHERE user_id=$1) s', [uid]);
  let t = `👤 <b>My Profile</b>\n\n🆔 ID: <code>${uid}</code>\n👤 Ism: ${esc(u.first_name)}${u.username ? ` (@${esc(u.username)})` : ''}\n📅 Ro‘yxatdan o‘tgan: ${fmtDate(u.created_at)}\n🎯 Maqsad: <b>${esc(u.target || 'belgilanmagan')}</b>\n\n📝 Testlar: <b>${cnt.tests}</b> · ✍️ Writing: <b>${cnt.w}</b> · 🎤 Speaking: <b>${cnt.s}</b>`;
  if (prog.length) t += `\n\n📈 <b>Progress (o‘rtacha %)</b>\n` + prog.map((p) => `• ${esc(p.skill)}: ${Number(p.avg_percent).toFixed(1)}% (${p.attempts} marta)`).join('\n');
  const vals = ['5.5', '6.0', '6.5', '7.0', '7.5', '8.0'].map((v) => btn(`IELTS ${v}`, `tg:${v}`));
  return show(ctx, t + '\n\n🎯 Maqsadni tanlang:', kb([vals.slice(0, 3), vals.slice(3), [btn('B1', 'tg:B1'), btn('B2', 'tg:B2'), btn('C1', 'tg:C1')], [HOME]]));
}
async function resultsView(ctx) {
  const uid = ctx.from.id;
  const rs = await all('SELECT id, test_title, percent, estimate, created_at FROM results WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10', [uid]);
  const ws = await all('SELECT estimate, exam, created_at FROM writing_submissions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 3', [uid]);
  const ss = await all('SELECT estimate, part, created_at FROM speaking_submissions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 3', [uid]);
  let t = '📊 <b>My Results</b>\n';
  t += rs.length ? '\n📝 <b>So‘nggi testlar</b>\n' + rs.map((r) => `• ${esc(clip(r.test_title, 30))} — ${Number(r.percent).toFixed(0)}% · ${esc(r.estimate)} · ${fmtDate(r.created_at).slice(0, 10)}`).join('\n') : '\nHali test yechilmagan.';
  if (ws.length) t += '\n\n✍️ <b>Writing</b>\n' + ws.map((w) => `• ${esc(w.estimate)} · ${fmtDate(w.created_at).slice(0, 10)}`).join('\n');
  if (ss.length) t += '\n\n🎤 <b>Speaking</b>\n' + ss.map((w) => `• Part ${w.part}: ${esc(w.estimate)} · ${fmtDate(w.created_at).slice(0, 10)}`).join('\n');
  const rows = rs.slice(0, 5).map((r) => [btn(`🔎 ${clip(r.test_title, 25)} (${Number(r.percent).toFixed(0)}%)`, `rv:${r.id}`)]);
  rows.push([HOME]);
  return show(ctx, t, kb(rows));
}

// ====================== USER CALLBACK ROUTER ======================
async function userCb(ctx, data) {
  const p = data.split(':');
  const uid = ctx.from.id;
  switch (p[0]) {
    case 'm':
      switch (p[1]) {
        case 'home': return sendHome(ctx);
        case 'ielts': return scopeMenu(ctx, 'I');
        case 'ml': return show(ctx, '🇺🇿 <b>Multi-Level</b>\nDarajani tanlang:', kb([[btn('B1', 'sc:B1'), btn('B2', 'sc:B2'), btn('C1', 'sc:C1')], [HOME]]));
        case 'mock': return show(ctx, '📚 <b>Full Mock Exams</b>\nTuri:', kb([[btn('IELTS', 'mk:I')], [btn('B1', 'mk:B1'), btn('B2', 'mk:B2'), btn('C1', 'mk:C1')], [HOME]]));
        case 'tutor': clearState(uid); return tutorMenu(ctx);
        case 'vocab': return show(ctx, '🔤 <b>Vocabulary & Grammar</b>', kb([[btn('📝 Vocab/Grammar testlar', 'vt')], [btn(TUTOR_MODES.vocab.label, 'tu:vocab')], [btn(TUTOR_MODES.grammar.label, 'tu:grammar')], [HOME]]));
        case 'profile': return profileView(ctx);
        case 'results': return resultsView(ctx);
      }
      return;
    case 'x': return show(ctx, `${SKILLS[p[1]] || ''}\nTuri / darajani tanlang:`, kb(scopeButtons(p[1])));
    case 'sc': return scopeMenu(ctx, p[1]);
    case 'sk': return skillMenu(ctx, p[1], p[2]);
    case 'vt': {
      const tests = await all(`${TEST_SQL} AND t.skill='vocab' ORDER BY t.id DESC LIMIT 20`);
      return listTests(ctx, '🔤 <b>Vocabulary & Grammar</b>', tests, 'm:vocab');
    }
    case 'mk': {
      const s = scopeInfo(p[1]);
      const tests = await all(`${TEST_SQL} AND t.skill='full' AND t.exam=$1 AND t.level IS NOT DISTINCT FROM $2::text ORDER BY t.id DESC LIMIT 20`, [s.exam, s.level]);
      return listTests(ctx, `📚 <b>Full Mock · ${esc(s.label)}</b>`, tests, 'm:mock');
    }
    case 'wr': return startWriting(ctx, p[1], p[2]);
    case 'sp': return startSpeaking(ctx, p[1], p[2]);
    case 'ts': return testCard(ctx, Number(p[1]));
    case 'go': return startTest(ctx, Number(p[1]));
    case 'rs': return renderQuestion(ctx, Number(p[1]), (await one('SELECT cur FROM test_sessions WHERE id=$1 AND user_id=$2', [Number(p[1]), uid]))?.cur || 0);
    case 'an': return handleOptionAnswer(ctx, Number(p[1]), Number(p[2]), Number(p[3]));
    case 'nv': return renderQuestion(ctx, Number(p[1]), Number(p[2]));
    case 'fin': {
      const s = await loadActive(ctx, Number(p[1]));
      if (!s) return;
      const tot = (await one('SELECT count(*)::int c FROM test_questions WHERE test_id=$1', [s.test_id])).c;
      const ans = (await one('SELECT count(*)::int c FROM test_answers WHERE session_id=$1', [s.id])).c;
      return show(ctx, `🏁 Testni yakunlaysizmi?\nJavob berilgan: <b>${ans}/${tot}</b>`, kb([[btn('✅ Ha, yakunlash', `fy:${s.id}`)], [btn('↩️ Davom etish', `nv:${s.id}:${s.cur}`)]]));
    }
    case 'fy': {
      const r = await finishSession(Number(p[1]), 'finished');
      const own = r && Number(r.user_id) === uid;
      if (!r) return show(ctx, 'ℹ️ Test allaqachon yakunlangan.', kb([[btn('📊 Natijalarim', 'm:results')], [HOME]]));
      if (!own) return;
      try { await ctx.deleteMessage(); } catch { /* ignore */ }
      return sendResultMsg(uid, r, false);
    }
    case 'au': {
      const a = await one('SELECT * FROM audio_files WHERE id=$1', [Number(p[1])]);
      if (a) await sendAudioById(ctx.chat.id, { ...a, akind: a.kind, atitle: a.title }).catch(() => {});
      return;
    }
    case 'tu':
      if (p[1] === 'plan') return studyPlan(ctx);
      if (TUTOR_MODES[p[1]]) {
        setState(uid, { type: 'tutor', mode: p[1], history: [] });
        return show(ctx, `${TUTOR_MODES[p[1]].label}\n\n${TUTOR_MODES[p[1]].ask}`, kb([[btn('⬅️ Tutor menyusi', 'm:tutor'), HOME]]));
      }
      return;
    case 'tg': {
      if (!['5.5', '6.0', '6.5', '7.0', '7.5', '8.0', 'B1', 'B2', 'C1'].includes(p[1])) return;
      await q('UPDATE users SET target=$2 WHERE id=$1', [uid, /^\d/.test(p[1]) ? `IELTS ${p[1]}` : `Multi-Level ${p[1]}`]);
      return profileView(ctx);
    }
    case 'rv': {
      const r = await one('SELECT * FROM results WHERE id=$1 AND user_id=$2', [Number(p[1]), uid]);
      if (r) return sendResultMsg(ctx.chat.id, r, false);
      return;
    }
    case 'rai': return aiResultAnalysis(ctx, Number(p[1]));
  }
}

// ====================== ADMIN ======================
const adminHomeKb = kb([
  [btn('📊 Dashboard', 'a:dash'), btn('👥 Foydalanuvchilar', 'a:users:0')],
  [btn('❓ Savollar', 'a:q'), btn('📝 Testlar', 'a:t')],
  [btn('🎧 Audio', 'a:au'), btn('📈 Statistika', 'a:st')],
  [btn('📣 Broadcast', 'a:bc'), btn('💾 Backup', 'a:bk')],
  [btn('🤖 AI sozlamalari', 'a:ai'), btn('🧾 Loglar', 'a:lg')],
  [btn('🏠 User menyu', 'm:home')],
]);
const ADM_HOME = btn('⬅️ Admin menyu', 'a:home');
const adminHome = (ctx) => { clearState(ctx.from.id); return show(ctx, '🛠 <b>Admin panel</b>\nBo‘limni tanlang:', adminHomeKb); };
function pagerRow(prefix, page, total, per) {
  const pages = Math.max(1, Math.ceil(total / per)); const r = [];
  if (page > 0) r.push(btn('⬅️', `${prefix}:${page - 1}`));
  r.push(btn(`${page + 1}/${pages}`, 'a:noop'));
  if (page + 1 < pages) r.push(btn('➡️', `${prefix}:${page + 1}`));
  return r;
}
const NEW_Q_TEMPLATE = `➕ <b>Yangi savol</b>\nQuyidagi shaklda <b>bitta xabar</b> yuboring (ortiqcha qatorlar kerak emas):\n\n<code>exam: IELTS
level: -
skill: reading
type: mcq
section: 1
audio: 
passage: (ixtiyoriy matn)
q: Savol matni
options: A) birinchi | B) ikkinchi | C) uchinchi | D) to‘rtinchi
answer: B
explain: Izoh</code>\n\nexam: IELTS | ML (ML uchun level: B1/B2/C1)\nskill: listening | reading | writing | speaking | vocab\ntype: mcq | tfng | matching | completion (writing/speaking uchun avtomatik)\nsection: writing=Task raqami, speaking=Part raqami\ncompletion javoblari: <code>colour|color</code> (variantlar | bilan)\naudio: audio ID (ixtiyoriy)`;

const OPT_RE = /^\s*[A-Ha-h][).:]\s+/;
function normQuestion(o) {
  const t = (v) => (v == null ? '' : String(v)).trim();
  const exRaw = t(o.exam).toUpperCase();
  const exam = exRaw === 'IELTS' ? 'IELTS' : (exRaw === 'ML' || exRaw.startsWith('MULTI')) ? 'ML' : null;
  if (!exam) return { err: 'exam: IELTS yoki ML bo‘lishi kerak' };
  let level = t(o.level).toUpperCase();
  if (exam === 'IELTS') level = null; else if (!['B1', 'B2', 'C1'].includes(level)) return { err: 'level: B1/B2/C1 bo‘lishi kerak' };
  const skill = t(o.skill).toLowerCase();
  if (!SKILLS[skill]) return { err: 'skill noto‘g‘ri' };
  let qtype = t(o.qtype).toLowerCase() || (['writing', 'speaking'].includes(skill) ? 'prompt' : 'mcq');
  if (!QTYPES.includes(qtype)) return { err: 'type noto‘g‘ri (mcq/tfng/matching/completion)' };
  if (['writing', 'speaking'].includes(skill)) qtype = 'prompt'; else if (qtype === 'prompt') return { err: 'prompt turi faqat writing/speaking uchun' };
  const section = t(o.section) ? parseInt(t(o.section), 10) : 1;
  if (!Number.isInteger(section) || section < 1 || section > 20) return { err: 'section 1..20 bo‘lishi kerak' };
  const prompt = t(o.prompt);
  if (!prompt || prompt.length > 2000) return { err: 'savol matni bo‘sh yoki 2000 belgidan uzun' };
  const passage = t(o.passage) || null;
  if (passage && passage.length > 8000) return { err: 'passage 8000 belgidan uzun' };
  const explanation = t(o.explanation) || null;
  if (explanation && explanation.length > 2000) return { err: 'explanation juda uzun' };
  let options = Array.isArray(o.options) ? o.options.map(String) : t(o.options) ? t(o.options).split('|') : [];
  options = options.map((x) => x.trim().replace(OPT_RE, '').trim()).filter(Boolean);
  if (qtype === 'tfng') options = ['True', 'False', 'Not Given'];
  if (['completion', 'prompt'].includes(qtype)) options = [];
  if (['mcq', 'matching'].includes(qtype) && (options.length < 2 || options.length > 8)) return { err: 'variantlar soni 2..8 bo‘lishi kerak' };
  let answer = t(o.answer);
  if (qtype === 'prompt') answer = null;
  else {
    if (!answer) return { err: 'answer kerak' };
    if (qtype === 'tfng') answer = { T: 'True', TRUE: 'True', F: 'False', FALSE: 'False', NG: 'Not Given', 'NOT GIVEN': 'Not Given' }[answer.toUpperCase()] || answer;
    else if (options.length && /^[A-Ha-h]$/.test(answer)) { const i = LET.indexOf(answer.toUpperCase()); if (i < options.length) answer = options[i]; }
    if (options.length && !options.some((x) => norm(x) === norm(answer))) return { err: 'answer variantlar ichida yo‘q' };
  }
  let audio_id = null;
  if (o.audio_id != null && t(o.audio_id) !== '' && t(o.audio_id).toLowerCase() !== 'none') {
    audio_id = parseInt(t(o.audio_id), 10);
    if (!Number.isInteger(audio_id)) return { err: 'audio ID raqam bo‘lishi kerak' };
  }
  return { q: { exam, level, skill, qtype, section, passage, prompt, options, answer, explanation, audio_id } };
}
function parseKV(text) {
  const keys = ['exam', 'level', 'skill', 'type', 'section', 'audio', 'passage', 'q', 'options', 'answer', 'explain'];
  const o = {}; let cur = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([a-zA-Z_]+)\s*:\s*(.*)$/);
    if (m && keys.includes(m[1].toLowerCase())) { cur = m[1].toLowerCase(); o[cur] = m[2]; } else if (cur) o[cur] += '\n' + line;
  }
  return { exam: o.exam, level: o.level, skill: o.skill, qtype: o.type, section: o.section, audio_id: o.audio, passage: o.passage, prompt: o.q, options: o.options, answer: o.answer, explanation: o.explain };
}
function parseCSV(text) {
  const rows = []; let row = [], f = '', inq = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inq) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else inq = false; } else f += ch; }
    else if (ch === '"') inq = true;
    else if (ch === ',' || ch === ';') { row.push(f); f = ''; }
    else if (ch === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (ch !== '\r') f += ch;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim()));
}
const INSERT_Q = 'INSERT INTO questions(exam,level,skill,qtype,section,passage,prompt,options,answer,explanation,audio_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id';
const qArgs = (x) => [x.exam, x.level, x.skill, x.qtype, x.section, x.passage, x.prompt, JSON.stringify(x.options), x.answer, x.explanation, x.audio_id];
function qView(x) {
  let t = `❓ <b>Savol #${x.id}</b>\n${esc(x.exam)}${x.level ? ' ' + x.level : ''} · ${esc(x.skill)} · ${esc(x.qtype)} · section ${x.section}${x.audio_id ? ` · 🎧 audio #${x.audio_id}` : ''}\n`;
  if (x.passage) t += `\n📄 ${esc(clip(x.passage, 600))}\n`;
  t += `\n<b>Q:</b> ${esc(x.prompt)}`;
  if ((x.options || []).length) t += '\n' + x.options.map((o, i) => `${LET[i]}) ${esc(o)}`).join('\n');
  if (x.answer) t += `\n\n✅ <b>Javob:</b> ${esc(x.answer)}`;
  if (x.explanation) t += `\n💡 ${esc(x.explanation)}`;
  return t;
}
const EDIT_FIELDS = { exam: 'exam', level: 'level', skill: 'skill', type: 'qtype', section: 'section', audio: 'audio_id', passage: 'passage', q: 'prompt', options: 'options', answer: 'answer', explain: 'explanation' };

async function userCard(ctx, id) {
  const u = await one('SELECT u.*, (b.user_id IS NOT NULL) AS blocked FROM users u LEFT JOIN blocked_users b ON b.user_id=u.id WHERE u.id=$1', [id]);
  if (!u) return show(ctx, '❌ Foydalanuvchi topilmadi.', kb([[btn('⬅️ Orqaga', 'a:users:0'), ADM_HOME]]));
  const c = await one('SELECT (SELECT count(*)::int FROM results WHERE user_id=$1) tests, (SELECT round(avg(percent),1) FROM results WHERE user_id=$1) avgp, (SELECT count(*)::int FROM writing_submissions WHERE user_id=$1) w, (SELECT count(*)::int FROM speaking_submissions WHERE user_id=$1) s, (SELECT count(*)::int FROM ai_usage WHERE user_id=$1 AND ok) ai', [id]);
  const last = await all('SELECT test_title, percent, estimate, created_at FROM results WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5', [id]);
  let t = `👤 <b>Foydalanuvchi</b>\n🆔 <code>${u.id}</code>\nIsm: ${esc(u.first_name)}${u.username ? ' @' + esc(u.username) : ''}\nHolat: ${u.blocked ? '🚫 bloklangan' : '✅ faol'}\nRo‘yxatdan: ${fmtDate(u.created_at)}\nOxirgi faollik: ${fmtDate(u.last_active)}\nMaqsad: ${esc(u.target || '—')}\n\nTestlar: <b>${c.tests}</b> (o‘rtacha ${c.avgp ?? '—'}%) · Writing: <b>${c.w}</b> · Speaking: <b>${c.s}</b> · AI: <b>${c.ai}</b>`;
  if (last.length) t += '\n\n<b>So‘nggi natijalar</b>\n' + last.map((r) => `• ${esc(clip(r.test_title, 28))} — ${Number(r.percent).toFixed(0)}% · ${esc(r.estimate)} · ${fmtDate(r.created_at).slice(0, 10)}`).join('\n');
  const rows = [[u.blocked ? btn('✅ Blokdan chiqarish', `a:uu:${id}`) : btn('🚫 Bloklash', `a:ub:${id}`)], [btn('⬅️ Ro‘yxat', 'a:users:0'), ADM_HOME]];
  return show(ctx, t, kb(rows));
}
async function testAdminCard(ctx, id) {
  const t = await one('SELECT t.*, (SELECT count(*)::int FROM test_questions WHERE test_id=t.id) n FROM tests t WHERE t.id=$1', [id]);
  if (!t) return show(ctx, '❌ Test topilmadi.', kb([[btn('⬅️ Testlar', 'a:t'), ADM_HOME]]));
  const txt = `📝 <b>Test #${t.id}</b>\n${esc(t.title)}\n${esc(t.exam)}${t.level ? ' ' + t.level : ''} · ${esc(t.skill)}\n⏱ ${t.duration_min} min · ❓ ${t.n} savol\nHolat: ${t.active ? '🟢 faol' : '⚪️ yopiq'}`;
  return show(ctx, txt, kb([
    [btn(t.active ? '⏸ Yopish' : '▶️ Faollashtirish', `a:tt:${id}`)],
    [btn('⏱ Vaqtni o‘zgartirish', `a:tm:${id}`), btn('🔗 Savol biriktirish', `a:ta:${id}`)],
    [btn('🧹 Savollarni ajratish', `a:tx:${id}`), btn('🗑 O‘chirish', `a:td:${id}`)],
    [btn('⬅️ Testlar', 'a:tl:0'), ADM_HOME]]));
}

async function dashboard(ctx) {
  const t0 = Date.now(); await q('SELECT 1'); const ping = Date.now() - t0;
  const d = await one(`SELECT
    (SELECT count(*)::int FROM users) total,
    (SELECT count(*)::int FROM users WHERE (created_at AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date) today_new,
    (SELECT count(*)::int FROM users WHERE (last_active AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date) today_active,
    (SELECT count(*)::int FROM users WHERE last_active > now() - interval '7 days') active7,
    (SELECT count(*)::int FROM tests) tests, (SELECT count(*)::int FROM tests WHERE active) tests_active,
    (SELECT count(*)::int FROM questions) questions, (SELECT count(*)::int FROM results) results,
    (SELECT count(*)::int FROM test_sessions WHERE status='active') sessions,
    (SELECT count(*)::int FROM blocked_users) blocked, (SELECT count(*)::int FROM audio_files) audios`, [TZ]);
  const up = Math.floor((Date.now() - START_TIME) / 1000);
  const t = `📊 <b>Dashboard</b>\n\n👥 Jami foydalanuvchilar: <b>${d.total}</b>\n🆕 Bugun yangi: <b>${d.today_new}</b>\n🟢 Bugun faol: <b>${d.today_active}</b> · 7 kunda: <b>${d.active7}</b>\n🚫 Bloklangan: <b>${d.blocked}</b>\n\n📝 Testlar: <b>${d.tests}</b> (faol ${d.tests_active})\n❓ Savollar: <b>${d.questions}</b> · 🎧 Audio: <b>${d.audios}</b>\n✅ Natijalar: <b>${d.results}</b> · ▶️ Faol sessiyalar: <b>${d.sessions}</b>\n\n🤖 Bot: <b>ishlayapti</b> (@${esc(bot.botInfo?.username || '?')}), uptime ${Math.floor(up / 3600)}h ${Math.floor((up % 3600) / 60)}m\n🗄 Database: <b>OK</b> (${ping} ms)\n🧠 AI: ${S('ai_enabled') === '1' ? 'yoqilgan' : 'o‘chirilgan'} · ${esc(S('gemini_model'))}\n💾 RAM: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`;
  return show(ctx, t, kb([[btn('🔄 Yangilash', 'a:dash'), ADM_HOME]]));
}
async function statistics(ctx) {
  const days = await all(`SELECT d::date AS day,
      (SELECT count(*)::int FROM users WHERE (created_at AT TIME ZONE $1)::date = d::date) nu,
      (SELECT count(*)::int FROM users WHERE (last_active AT TIME ZONE $1)::date = d::date) au,
      (SELECT count(*)::int FROM results WHERE (created_at AT TIME ZONE $1)::date = d::date) tr
    FROM generate_series(((now() AT TIME ZONE $1)::date - 6)::timestamp, (now() AT TIME ZONE $1)::date::timestamp, interval '1 day') d ORDER BY d`, [TZ]);
  const months = await all(`SELECT to_char(date_trunc('month', created_at AT TIME ZONE $1),'YYYY-MM') m, count(*)::int c FROM users GROUP BY 1 ORDER BY 1 DESC LIMIT 6`, [TZ]);
  const mres = await all(`SELECT to_char(date_trunc('month', created_at AT TIME ZONE $1),'YYYY-MM') m, count(*)::int c, round(avg(percent),1) a FROM results GROUP BY 1 ORDER BY 1 DESC LIMIT 6`, [TZ]);
  const top = await all('SELECT u.id, u.first_name, count(r.id)::int c, round(avg(r.percent),1) a FROM results r JOIN users u ON u.id=r.user_id GROUP BY u.id, u.first_name ORDER BY c DESC LIMIT 10');
  const tt = await all('SELECT test_title, count(*)::int c, round(avg(percent),1) a FROM results GROUP BY test_title ORDER BY c DESC LIMIT 8');
  const m = await one("SELECT (SELECT count(*)::int FROM writing_submissions WHERE created_at>now()-interval '30 days') w, (SELECT count(*)::int FROM speaking_submissions WHERE created_at>now()-interval '30 days') s, (SELECT count(*)::int FROM ai_usage WHERE created_at>now()-interval '30 days' AND ok) ai");
  let t = '📈 <b>Statistika</b>\n\n<b>Kunlik (oxirgi 7 kun)</b>\n' + days.map((x) => `${String(x.day).slice(0, 10)} · yangi ${x.nu} · faol ${x.au} · test ${x.tr}`).join('\n');
  t += '\n\n<b>Oylik</b>\n' + (months.map((x) => `${x.m} · yangi foydalanuvchi ${x.c}`).join('\n') || '—') + '\n' + (mres.map((x) => `${x.m} · test ${x.c} · o‘rt. ${x.a}%`).join('\n') || '');
  t += `\n\n<b>30 kun:</b> Writing ${m.w} · Speaking ${m.s} · AI so‘rov ${m.ai}`;
  t += '\n\n<b>Eng faol foydalanuvchilar</b>\n' + (top.map((x, i) => `${i + 1}. ${esc(x.first_name)} (<code>${x.id}</code>) — ${x.c} test, o‘rt. ${x.a}%`).join('\n') || '—');
  t += '\n\n<b>Test natijalari</b>\n' + (tt.map((x) => `• ${esc(clip(x.test_title, 28))} — ${x.c} ta, o‘rt. ${x.a}%`).join('\n') || '—');
  return show(ctx, t, kb([[btn('🔄 Yangilash', 'a:st'), ADM_HOME]]));
}
async function aiSettings(ctx) {
  const t = `🤖 <b>AI sozlamalari</b>\n\nHolat: <b>${S('ai_enabled') === '1' ? 'yoqilgan 🟢' : 'o‘chirilgan 🔴'}</b>\nAPI kalit: ${GEMINI_API_KEY ? 'o‘rnatilgan ✅' : 'yo‘q ❌'}\nModel: <code>${esc(S('gemini_model'))}</code>\nTemperature: <b>${esc(S('ai_temperature'))}</b>\nVoice maks. hajmi: <b>${esc(S('max_audio_mb'))} MB</b>\nKunlik limit (1 foydalanuvchi): <b>${esc(S('daily_ai_limit'))}</b>`;
  return show(ctx, t, kb([
    [btn(S('ai_enabled') === '1' ? '🔴 O‘chirish' : '🟢 Yoqish', 'a:aie'), btn('🧪 Test', 'a:aitest')],
    [btn('🧠 Model', 'a:aim'), btn('🌡 Temperature', 'a:ait')],
    [btn('🎙 Audio MB', 'a:aia'), btn('📏 Kunlik limit', 'a:aid')],
    [ADM_HOME]]));
}
const SETTING_RULES = {
  gemini_model: { ask: 'Yangi model nomini yuboring (masalan: gemini-3.5-flash-lite)', ok: (v) => /^[A-Za-z0-9._-]{3,60}$/.test(v) },
  ai_temperature: { ask: 'Temperature (0 dan 2 gacha, masalan 0.4)', ok: (v) => Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= 2 },
  max_audio_mb: { ask: 'Voice/audio maksimal hajmi MB (1–20)', ok: (v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 20 },
  daily_ai_limit: { ask: 'Bir foydalanuvchi uchun kunlik AI limiti (1–1000)', ok: (v) => /^\d+$/.test(v) && Number(v) >= 1 && Number(v) <= 1000 },
};
const BACKUP_TABLES = ['users', 'blocked_users', 'audio_files', 'questions', 'tests', 'test_questions', 'test_sessions', 'test_answers', 'results', 'writing_submissions', 'speaking_submissions', 'user_progress', 'admin_logs', 'ai_usage', 'settings'];

let broadcasting = false;
async function runBroadcast(fromChat, msgId) {
  if (broadcasting) return;
  broadcasting = true; let ok = 0, fail = 0;
  try {
    const users = await all('SELECT u.id FROM users u LEFT JOIN blocked_users b ON b.user_id=u.id WHERE b.user_id IS NULL');
    for (const u of users) {
      try { await bot.telegram.copyMessage(u.id, fromChat, msgId); ok++; }
      catch (e) {
        const ra = e?.response?.parameters?.retry_after;
        if (ra) { await sleep((ra + 1) * 1000); try { await bot.telegram.copyMessage(u.id, fromChat, msgId); ok++; } catch { fail++; } } else fail++;
      }
      await sleep(50);
    }
  } finally { broadcasting = false; }
  await adminLog('broadcast', `ok=${ok} fail=${fail}`);
  await send(ADMIN_ID, `📣 <b>Broadcast tugadi</b>\n✅ Yuborildi: ${ok}\n❌ Xato: ${fail}`).catch(() => {});
}

async function adminCb(ctx, data) {
  if (!isAdmin(ctx)) return ctx.reply('⛔ Ruxsat yo‘q.');
  const [cmd, ...a] = data.split(':');
  const id = Number(a[0]);
  switch (cmd) {
    case 'noop': return;
    case 'home': return adminHome(ctx);
    case 'dash': return dashboard(ctx);
    case 'st': return statistics(ctx);

    // ---- users ----
    case 'users': {
      const page = Number(a[0]) || 0;
      const total = (await one('SELECT count(*)::int c FROM users')).c;
      const rows = await all('SELECT u.id, u.first_name, (b.user_id IS NOT NULL) AS blocked FROM users u LEFT JOIN blocked_users b ON b.user_id=u.id ORDER BY u.created_at DESC LIMIT 10 OFFSET $1', [page * 10]);
      const kbRows = rows.map((u) => [btn(`${u.blocked ? '🚫' : '👤'} ${clip(u.first_name || 'user', 22)} · ${u.id}`, `a:u:${u.id}`)]);
      kbRows.push(pagerRow('a:users', page, total, 10), [btn('🔎 ID bo‘yicha qidirish', 'a:usearch')], [ADM_HOME]);
      return show(ctx, `👥 <b>Foydalanuvchilar</b> (${total})`, kb(kbRows));
    }
    case 'usearch': setState(ctx.from.id, { type: 'a_usearch' }); return show(ctx, '🔎 Foydalanuvchi ID raqamini yuboring:', kb([[ADM_HOME]]));
    case 'u': return userCard(ctx, id);
    case 'ub': case 'uu': {
      if (id === ADMIN_ID) return ctx.reply('⚠️ Adminni bloklab bo‘lmaydi.');
      if (cmd === 'ub') { await q('INSERT INTO blocked_users(user_id,reason) VALUES($1,$2) ON CONFLICT DO NOTHING', [id, 'admin']); blockedSet.add(id); await adminLog('block_user', String(id)); }
      else { await q('DELETE FROM blocked_users WHERE user_id=$1', [id]); blockedSet.delete(id); await adminLog('unblock_user', String(id)); }
      return userCard(ctx, id);
    }

    // ---- questions ----
    case 'q': {
      const c = await one('SELECT count(*)::int c FROM questions');
      return show(ctx, `❓ <b>Savollar bazasi</b> (${c.c})`, kb([[btn('➕ Savol qo‘shish', 'a:qadd'), btn('📋 Ro‘yxat', 'a:ql:0')], [btn('📥 JSON/CSV import', 'a:qi')], [ADM_HOME]]));
    }
    case 'ql': {
      const page = Number(a[0]) || 0;
      const total = (await one('SELECT count(*)::int c FROM questions')).c;
      const rows = await all('SELECT id, exam, level, skill, prompt FROM questions ORDER BY id DESC LIMIT 10 OFFSET $1', [page * 10]);
      const kbRows = rows.map((r) => [btn(`#${r.id} ${r.exam}${r.level ? r.level : ''} ${r.skill} · ${clip(r.prompt, 24)}`, `a:qv:${r.id}`)]);
      kbRows.push(pagerRow('a:ql', page, total, 10), [btn('⬅️ Savollar', 'a:q'), ADM_HOME]);
      return show(ctx, `📋 <b>Savollar ro‘yxati</b> (${total})`, kb(kbRows));
    }
    case 'qv': {
      const x = await one('SELECT * FROM questions WHERE id=$1', [id]);
      if (!x) return show(ctx, '❌ Savol topilmadi.', kb([[btn('⬅️ Ro‘yxat', 'a:ql:0'), ADM_HOME]]));
      return show(ctx, qView(x), kb([[btn('✏️ Tahrirlash', `a:qe:${id}`), btn('🗑 O‘chirish', `a:qd:${id}`)], [btn('⬅️ Ro‘yxat', 'a:ql:0'), ADM_HOME]]));
    }
    case 'qadd': setState(ctx.from.id, { type: 'a_qadd' }); return show(ctx, NEW_Q_TEMPLATE, kb([[btn('⬅️ Savollar', 'a:q'), ADM_HOME]]));
    case 'qe': {
      const rows = Object.keys(EDIT_FIELDS).map((k) => btn(k, `a:qef:${id}:${k}`));
      const kbRows = []; for (let i = 0; i < rows.length; i += 3) kbRows.push(rows.slice(i, i + 3));
      kbRows.push([btn('⬅️ Savol', `a:qv:${id}`), ADM_HOME]);
      return show(ctx, `✏️ <b>Savol #${id}</b> — qaysi maydonni o‘zgartiramiz?`, kb(kbRows));
    }
    case 'qef': {
      if (!EDIT_FIELDS[a[1]]) return;
      setState(ctx.from.id, { type: 'a_qedit', id, field: a[1] });
      return show(ctx, `✏️ <b>${esc(a[1])}</b> uchun yangi qiymatni yuboring.\n(options: <code>A) x | B) y</code>, audio: ID yoki <code>none</code>)`, kb([[btn('⬅️ Bekor', `a:qv:${id}`)]]));
    }
    case 'qd': return show(ctx, `🗑 Savol #${id} o‘chirilsinmi? (testlardan ham chiqariladi)`, kb([[btn('✅ Ha, o‘chirish', `a:qdy:${id}`)], [btn('❌ Yo‘q', `a:qv:${id}`)]]));
    case 'qdy': await q('DELETE FROM questions WHERE id=$1', [id]); await adminLog('question_delete', String(id)); return show(ctx, '✅ Savol o‘chirildi.', kb([[btn('⬅️ Ro‘yxat', 'a:ql:0'), ADM_HOME]]));
    case 'qi':
      setState(ctx.from.id, { type: 'a_qimport' });
      return show(ctx, '📥 <b>Import</b>\n<b>.json</b> yoki <b>.csv</b> faylni yuboring (yoki JSON matnini xabar qilib yuboring).\n\nJSON: massiv, har bir element:\n<code>{"exam":"IELTS","level":null,"skill":"reading","type":"mcq","section":1,"passage":"...","q":"...","options":["a","b","c"],"answer":"B","explain":"...","audio":null}</code>\n\nCSV sarlavhasi: <code>exam,level,skill,type,section,audio,passage,q,options,answer,explain</code> (options — | bilan ajratiladi).\nMaks. 500 ta savol, fayl ≤ 2 MB.', kb([[btn('⬅️ Savollar', 'a:q'), ADM_HOME]]));

    // ---- tests ----
    case 't': return show(ctx, '📝 <b>Test boshqaruvi</b>', kb([[btn('➕ Mock yaratish', 'a:tc'), btn('📋 Ro‘yxat', 'a:tl:0')], [ADM_HOME]]));
    case 'tl': {
      const page = Number(a[0]) || 0;
      const total = (await one('SELECT count(*)::int c FROM tests')).c;
      const rows = await all('SELECT t.id, t.title, t.active, t.skill, (SELECT count(*)::int FROM test_questions WHERE test_id=t.id) n FROM tests t ORDER BY t.id DESC LIMIT 10 OFFSET $1', [page * 10]);
      const kbRows = rows.map((r) => [btn(`${r.active ? '🟢' : '⚪️'} #${r.id} ${clip(r.title, 22)} (${r.n})`, `a:tv:${r.id}`)]);
      kbRows.push(pagerRow('a:tl', page, total, 10), [btn('⬅️ Testlar', 'a:t'), ADM_HOME]);
      return show(ctx, `📋 <b>Testlar</b> (${total})`, kb(kbRows));
    }
    case 'tc':
      setState(ctx.from.id, { type: 'a_tcreate' });
      return show(ctx, '➕ <b>Yangi test</b>\nFormat (bitta qator):\n<code>Sarlavha | exam | level | skill | daqiqa</code>\n\nMisol:\n<code>Reading Mock 1 | IELTS | - | reading | 60</code>\n<code>Full Mock B2 | ML | B2 | full | 120</code>\n\nskill: listening | reading | vocab | full', kb([[btn('⬅️ Testlar', 'a:t'), ADM_HOME]]));
    case 'tv': return testAdminCard(ctx, id);
    case 'tt': {
      const t = await one('SELECT t.active, (SELECT count(*)::int FROM test_questions WHERE test_id=t.id) n FROM tests t WHERE t.id=$1', [id]);
      if (!t) return;
      if (!t.active && !t.n) return ctx.reply('⚠️ Avval testga savollar biriktiring.');
      await q('UPDATE tests SET active=NOT active WHERE id=$1', [id]); await adminLog('test_toggle', String(id));
      return testAdminCard(ctx, id);
    }
    case 'tm': setState(ctx.from.id, { type: 'a_ttime', id }); return show(ctx, '⏱ Yangi vaqtni daqiqada yuboring (1–300):', kb([[btn('⬅️ Bekor', `a:tv:${id}`)]]));
    case 'ta': setState(ctx.from.id, { type: 'a_tattach', id }); return show(ctx, `🔗 <b>Test #${id}</b> ga savol biriktirish\n\n• ID lar: <code>12,13,14</code>\n• Avtomatik: <code>auto 40</code> (testning exam/level/skill bo‘yicha bazadan ${'`'}40${'`'} tagacha savol)\n\nWriting/speaking savollari testga biriktirilmaydi.`, kb([[btn('⬅️ Bekor', `a:tv:${id}`)]]));
    case 'tx': await q('DELETE FROM test_questions WHERE test_id=$1', [id]); await q("UPDATE tests SET active=false WHERE id=$1", [id]); await adminLog('test_detach_all', String(id)); return testAdminCard(ctx, id);
    case 'td': return show(ctx, `🗑 Test #${id} o‘chirilsinmi? (sessiyalar ham o‘chadi, natijalar saqlanadi)`, kb([[btn('✅ Ha', `a:tdy:${id}`)], [btn('❌ Yo‘q', `a:tv:${id}`)]]));
    case 'tdy': await q('DELETE FROM tests WHERE id=$1', [id]); await adminLog('test_delete', String(id)); return show(ctx, '✅ Test o‘chirildi.', kb([[btn('⬅️ Testlar', 'a:tl:0'), ADM_HOME]]));

    // ---- audio ----
    case 'au': return show(ctx, '🎧 <b>Audio boshqaruvi</b>', kb([[btn('⬆️ Audio yuklash', 'a:aup'), btn('📋 Ro‘yxat', 'a:aul:0')], [ADM_HOME]]));
    case 'aup': setState(ctx.from.id, { type: 'a_aupload' }); return show(ctx, `⬆️ Audio fayl yuboring (mp3/ogg/wav, audio yoki fayl sifatida). Sarlavha uchun izoh (caption) yozing. Maks. 50 MB.`, kb([[btn('⬅️ Audio', 'a:au'), ADM_HOME]]));
    case 'aul': {
      const page = Number(a[0]) || 0;
      const total = (await one('SELECT count(*)::int c FROM audio_files')).c;
      const rows = await all('SELECT id, title FROM audio_files ORDER BY id DESC LIMIT 10 OFFSET $1', [page * 10]);
      const kbRows = rows.map((r) => [btn(`🎧 #${r.id} ${clip(r.title, 30)}`, `a:auv:${r.id}`)]);
      kbRows.push(pagerRow('a:aul', page, total, 10), [btn('⬅️ Audio', 'a:au'), ADM_HOME]);
      return show(ctx, `🎧 <b>Audio fayllar</b> (${total})`, kb(kbRows));
    }
    case 'auv': {
      const x = await one('SELECT a.*, (SELECT count(*)::int FROM questions WHERE audio_id=a.id) n FROM audio_files a WHERE a.id=$1', [id]);
      if (!x) return show(ctx, '❌ Audio topilmadi.', kb([[btn('⬅️ Ro‘yxat', 'a:aul:0'), ADM_HOME]]));
      await sendAudioById(ctx.chat.id, { ...x, akind: x.kind, atitle: x.title }).catch(() => {});
      return send(ctx.chat.id, `🎧 <b>Audio #${x.id}</b>\n${esc(x.title)}\nHajm: ${x.size_bytes ? (x.size_bytes / 1048576).toFixed(1) + ' MB' : '—'} · Davomiyligi: ${x.duration ? x.duration + ' s' : '—'}\nBog‘langan savollar: <b>${x.n}</b>`,
        kb([[btn('🔗 Savollarga bog‘lash', `a:aulk:${id}`)], [btn('🗑 O‘chirish', `a:aud:${id}`)], [btn('⬅️ Ro‘yxat', 'a:aul:0'), ADM_HOME]]));
    }
    case 'aulk': setState(ctx.from.id, { type: 'a_alink', id }); return show(ctx, `🔗 Audio #${id} ga bog‘lanadigan savol ID larini yuboring (masalan: <code>5,6,7</code>):`, kb([[btn('⬅️ Bekor', 'a:au')]]));
    case 'aud': return show(ctx, `🗑 Audio #${id} o‘chirilsinmi? (savollardan bog‘lanish olinadi)`, kb([[btn('✅ Ha', `a:audy:${id}`)], [btn('❌ Yo‘q', 'a:aul:0')]]));
    case 'audy': await q('DELETE FROM audio_files WHERE id=$1', [id]); await adminLog('audio_delete', String(id)); return show(ctx, '✅ Audio o‘chirildi.', kb([[btn('⬅️ Ro‘yxat', 'a:aul:0'), ADM_HOME]]));

    // ---- broadcast / backup / logs ----
    case 'bc': setState(ctx.from.id, { type: 'a_bcast' }); return show(ctx, '📣 <b>Broadcast</b>\nBarcha foydalanuvchilarga yuboriladigan xabarni (matn, rasm, hujjat — istalgan) yuboring.', kb([[ADM_HOME]]));
    case 'bcy': {
      const st = getState(ctx.from.id);
      if (!st || st.type !== 'a_bcast_ok') return ctx.reply('⚠️ Avval xabar yuboring.');
      if (broadcasting) return ctx.reply('⏳ Boshqa broadcast ishlayapti.');
      clearState(ctx.from.id);
      runBroadcast(st.chatId, st.msgId).catch((e) => console.error('Broadcast xato:', e.message));
      return show(ctx, '🚀 Broadcast boshlandi. Tugagach xabar beraman.', kb([[ADM_HOME]]));
    }
    case 'bk': {
      await ctx.reply('⏳ Backup tayyorlanmoqda...');
      const dump = { created_at: new Date().toISOString(), tables: {} };
      for (const t of BACKUP_TABLES) dump.tables[t] = await all(`SELECT * FROM ${t}`);
      const buf = Buffer.from(JSON.stringify(dump));
      if (buf.length > 49 * 1048576) return ctx.reply('⚠️ Backup 50 MB dan katta, Telegram orqali yuborib bo‘lmaydi. pg_dump ishlating.');
      const name = `backup-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
      await ctx.replyWithDocument({ source: buf, filename: name }, { caption: '💾 Database backup (JSON)' });
      await adminLog('backup', name);
      return;
    }
    case 'lg': {
      const rows = await all('SELECT action, details, created_at FROM admin_logs ORDER BY id DESC LIMIT 25');
      return show(ctx, '🧾 <b>Admin loglari</b>\n\n' + (rows.map((r) => `${fmtDate(r.created_at)} · <b>${esc(r.action)}</b> ${esc(clip(r.details, 80))}`).join('\n') || 'Bo‘sh'), kb([[ADM_HOME]]));
    }

    // ---- AI settings ----
    case 'ai': return aiSettings(ctx);
    case 'aie': await setSetting('ai_enabled', S('ai_enabled') === '1' ? '0' : '1'); await adminLog('ai_toggle', S('ai_enabled')); return aiSettings(ctx);
    case 'aim': case 'ait': case 'aia': case 'aid': {
      const key = { aim: 'gemini_model', ait: 'ai_temperature', aia: 'max_audio_mb', aid: 'daily_ai_limit' }[cmd];
      setState(ctx.from.id, { type: 'a_set', key });
      return show(ctx, `⚙️ ${SETTING_RULES[key].ask}\nJoriy qiymat: <code>${esc(S(key))}</code>`, kb([[btn('⬅️ AI sozlamalari', 'a:ai')]]));
    }
    case 'aitest': {
      try { const r = await callAI({ userId: ADMIN_ID, kind: 'admin_test', system: 'Reply briefly.', contents: textContents('Reply with the single word: OK') }); await ctx.reply('🧪 Gemini javobi: ' + clip(r, 100)); }
      catch (e) { await ctx.reply('❌ ' + (e.message || 'Xato')); }
      return;
    }
  }
}

async function adminText(ctx, st, text) {
  if (!isAdmin(ctx)) return;
  const back = kb([[ADM_HOME]]);
  switch (st.type) {
    case 'a_usearch': {
      if (!/^\d{3,15}$/.test(text.trim())) return ctx.reply('⚠️ ID faqat raqamlardan iborat bo‘lsin.');
      clearState(ctx.from.id); return userCard(ctx, Number(text.trim()));
    }
    case 'a_qadd': {
      const r = normQuestion(parseKV(text));
      if (r.err) return ctx.reply('⚠️ ' + r.err + '\nTuzatib qayta yuboring yoki /cancel.');
      try { const row = await one(INSERT_Q, qArgs(r.q)); clearState(ctx.from.id); await adminLog('question_add', `#${row.id}`); return send(ctx.chat.id, `✅ Savol qo‘shildi: <b>#${row.id}</b>`, kb([[btn('➕ Yana qo‘shish', 'a:qadd'), btn('👁 Ko‘rish', `a:qv:${row.id}`)], [ADM_HOME]])); }
      catch (e) { return ctx.reply(e.code === '23503' ? '⚠️ Bunday audio ID mavjud emas.' : '⚠️ Saqlashda xato.'); }
    }
    case 'a_qedit': {
      const x = await one('SELECT * FROM questions WHERE id=$1', [st.id]);
      if (!x) { clearState(ctx.from.id); return ctx.reply('❌ Savol topilmadi.'); }
      const o = { exam: x.exam, level: x.level, skill: x.skill, qtype: x.qtype, section: x.section, passage: x.passage, prompt: x.prompt, options: x.options, answer: x.answer, explanation: x.explanation, audio_id: x.audio_id };
      const keyMap = { exam: 'exam', level: 'level', skill: 'skill', qtype: 'qtype', section: 'section', audio_id: 'audio_id', passage: 'passage', prompt: 'prompt', options: 'options', answer: 'answer', explanation: 'explanation' };
      o[keyMap[EDIT_FIELDS[st.field]]] = text.trim().toLowerCase() === 'none' && ['passage', 'explanation', 'audio_id'].includes(EDIT_FIELDS[st.field]) ? null : text;
      const r = normQuestion(o);
      if (r.err) return ctx.reply('⚠️ ' + r.err);
      try {
        await q('UPDATE questions SET exam=$2,level=$3,skill=$4,qtype=$5,section=$6,passage=$7,prompt=$8,options=$9,answer=$10,explanation=$11,audio_id=$12 WHERE id=$1', [st.id, ...qArgs(r.q)]);
        clearState(ctx.from.id); await adminLog('question_edit', `#${st.id} ${st.field}`);
        return send(ctx.chat.id, '✅ Yangilandi.', kb([[btn('👁 Ko‘rish', `a:qv:${st.id}`), ADM_HOME]]));
      } catch (e) { return ctx.reply(e.code === '23503' ? '⚠️ Bunday audio ID mavjud emas.' : '⚠️ Saqlashda xato.'); }
    }
    case 'a_qimport': {
      let items;
      try { items = parseImportText(text); } catch (e) { return ctx.reply('⚠️ ' + e.message); }
      return doImport(ctx, items);
    }
    case 'a_tcreate': {
      const p = text.split('|').map((x) => x.trim());
      if (p.length < 5) return ctx.reply('⚠️ Format: Sarlavha | exam | level | skill | daqiqa');
      const exRaw = p[1].toUpperCase(); const exam = exRaw === 'IELTS' ? 'IELTS' : (exRaw === 'ML' || exRaw.startsWith('MULTI')) ? 'ML' : null;
      const level = exam === 'ML' ? p[2].toUpperCase() : null; const skill = p[3].toLowerCase(); const mins = parseInt(p[4], 10);
      if (!p[0] || p[0].length > 100) return ctx.reply('⚠️ Sarlavha 1–100 belgi bo‘lsin.');
      if (!exam) return ctx.reply('⚠️ exam: IELTS yoki ML'); if (exam === 'ML' && !['B1', 'B2', 'C1'].includes(level)) return ctx.reply('⚠️ ML uchun level B1/B2/C1');
      if (!['listening', 'reading', 'vocab', 'full'].includes(skill)) return ctx.reply('⚠️ skill: listening | reading | vocab | full');
      if (!(mins >= 1 && mins <= 300)) return ctx.reply('⚠️ Daqiqa 1–300 oralig‘ida bo‘lsin.');
      const row = await one('INSERT INTO tests(title,exam,level,skill,duration_min) VALUES($1,$2,$3,$4,$5) RETURNING id', [p[0], exam, level, skill, mins]);
      clearState(ctx.from.id); await adminLog('test_create', `#${row.id} ${p[0]}`);
      return send(ctx.chat.id, `✅ Test yaratildi: <b>#${row.id}</b>\nEndi savollarni biriktiring va faollashtiring.`, kb([[btn('🔗 Savol biriktirish', `a:ta:${row.id}`)], [btn('📝 Test', `a:tv:${row.id}`), ADM_HOME]]));
    }
    case 'a_ttime': {
      const m = parseInt(text, 10);
      if (!(m >= 1 && m <= 300)) return ctx.reply('⚠️ 1–300 oralig‘ida son yuboring.');
      await q('UPDATE tests SET duration_min=$2 WHERE id=$1', [st.id, m]); clearState(ctx.from.id); await adminLog('test_time', `#${st.id} ${m}`);
      return testAdminCard(ctx, st.id);
    }
    case 'a_tattach': {
      const t = await one('SELECT * FROM tests WHERE id=$1', [st.id]);
      if (!t) { clearState(ctx.from.id); return ctx.reply('❌ Test topilmadi.'); }
      let ids;
      const m = text.trim().match(/^auto(?:\s+(\d+))?$/i);
      if (m) {
        const lim = Math.min(Number(m[1] || 40), 200);
        const skills = t.skill === 'full' ? ['listening', 'reading', 'vocab'] : [t.skill];
        ids = (await all("SELECT id FROM questions WHERE exam=$1 AND level IS NOT DISTINCT FROM $2::text AND skill = ANY($3::text[]) AND qtype<>'prompt' ORDER BY skill, section, id LIMIT $4", [t.exam, t.level, skills, lim])).map((r) => r.id);
      } else {
        ids = [...new Set(text.split(/[,\s]+/).filter(Boolean).map(Number))];
        if (!ids.length || ids.length > 200 || ids.some((x) => !Number.isInteger(x) || x < 1)) return ctx.reply('⚠️ ID larni vergul bilan yuboring (maks. 200) yoki "auto 40".');
        ids = (await all("SELECT id FROM questions WHERE id = ANY($1::int[]) AND qtype<>'prompt'", [ids])).map((r) => r.id).sort((x, y) => ids.indexOf(x) - ids.indexOf(y));
      }
      if (!ids.length) return ctx.reply('⚠️ Mos savollar topilmadi.');
      const c = await pool.connect();
      let added = 0;
      try {
        await c.query('BEGIN');
        let pos = (await c.query('SELECT COALESCE(MAX(position),0) p FROM test_questions WHERE test_id=$1', [st.id])).rows[0].p;
        for (const qid of ids) { const r = await c.query('INSERT INTO test_questions(test_id,question_id,position) VALUES($1,$2,$3) ON CONFLICT DO NOTHING', [st.id, qid, ++pos]); added += r.rowCount; }
        await c.query('COMMIT');
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { c.release(); }
      clearState(ctx.from.id); await adminLog('test_attach', `#${st.id} +${added}`);
      await ctx.reply(`✅ ${added} ta savol biriktirildi.`);
      return testAdminCard(ctx, st.id);
    }
    case 'a_alink': {
      const ids = [...new Set(text.split(/[,\s]+/).filter(Boolean).map(Number))];
      if (!ids.length || ids.length > 200 || ids.some((x) => !Number.isInteger(x) || x < 1)) return ctx.reply('⚠️ ID larni vergul bilan yuboring.');
      const r = await q("UPDATE questions SET audio_id=$1 WHERE id = ANY($2::int[]) AND skill='listening'", [st.id, ids]);
      clearState(ctx.from.id); await adminLog('audio_link', `#${st.id} -> ${r.rowCount} q`);
      return send(ctx.chat.id, `✅ ${r.rowCount} ta listening savoliga bog‘landi.\n<i>(Faqat skill=listening savollar bog‘lanadi.)</i>`, kb([[btn('⬅️ Audio', 'a:au'), ADM_HOME]]));
    }
    case 'a_bcast': {
      setState(ctx.from.id, { type: 'a_bcast_ok', chatId: ctx.chat.id, msgId: ctx.message.message_id });
      const n = (await one('SELECT count(*)::int c FROM users u LEFT JOIN blocked_users b ON b.user_id=u.id WHERE b.user_id IS NULL')).c;
      return send(ctx.chat.id, `📣 Ushbu xabar <b>${n}</b> ta foydalanuvchiga yuboriladi. Tasdiqlaysizmi?`, kb([[btn('✅ Yuborish', 'a:bcy')], [ADM_HOME]]));
    }
    case 'a_set': {
      const v = text.trim(); const rule = SETTING_RULES[st.key];
      if (!rule.ok(v)) return ctx.reply('⚠️ Noto‘g‘ri qiymat. ' + rule.ask);
      await setSetting(st.key, v); clearState(ctx.from.id); await adminLog('setting', `${st.key}=${v}`);
      return aiSettings(ctx);
    }
    default: return ctx.reply('ℹ️ Bu amal uchun tugmadan foydalaning.', back);
  }
}
function parseImportText(text) {
  const tt = text.trim();
  if (tt.startsWith('[') || tt.startsWith('{')) {
    let j; try { j = JSON.parse(tt); } catch { throw new Error('JSON noto‘g‘ri formatda.'); }
    const arr = Array.isArray(j) ? j : j.questions;
    if (!Array.isArray(arr)) throw new Error('JSON massiv bo‘lishi kerak.');
    return arr.map((x) => ({ exam: x.exam, level: x.level, skill: x.skill, qtype: x.type ?? x.qtype, section: x.section, audio_id: x.audio ?? x.audio_id, passage: x.passage, prompt: x.q ?? x.prompt, options: x.options, answer: x.answer, explanation: x.explain ?? x.explanation }));
  }
  const rows = parseCSV(tt);
  if (rows.length < 2) throw new Error('CSV da kamida sarlavha va 1 ta qator bo‘lishi kerak.');
  const head = rows[0].map((h) => h.trim().toLowerCase());
  return rows.slice(1).map((r) => { const x = {}; head.forEach((h, i) => { x[h] = r[i]; }); return { exam: x.exam, level: x.level, skill: x.skill, qtype: x.type ?? x.qtype, section: x.section, audio_id: x.audio ?? x.audio_id, passage: x.passage, prompt: x.q ?? x.prompt, options: x.options, answer: x.answer, explanation: x.explain ?? x.explanation }; });
}
async function doImport(ctx, items) {
  if (!items.length) return ctx.reply('⚠️ Fayl bo‘sh.');
  if (items.length > 500) return ctx.reply('⚠️ Maksimum 500 ta savol.');
  const good = [], errs = [];
  items.forEach((it, i) => { const r = normQuestion(it); if (r.err) errs.push(`#${i + 1}: ${r.err}`); else good.push(r.q); });
  let added = 0;
  if (good.length) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      for (const g of good) { await c.query(INSERT_Q, qArgs(g)); added++; }
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      return ctx.reply(e.code === '23503' ? '⚠️ Importda mavjud bo‘lmagan audio ID bor. Hech narsa saqlanmadi.' : '⚠️ Import vaqtida xato. Hech narsa saqlanmadi.');
    } finally { c.release(); }
  }
  clearState(ctx.from.id); await adminLog('question_import', `ok=${added} err=${errs.length}`);
  return send(ctx.chat.id, `📥 <b>Import tugadi</b>\n✅ Qo‘shildi: ${added}\n❌ Xato: ${errs.length}${errs.length ? '\n\n' + errs.slice(0, 10).map(esc).join('\n') : ''}`, kb([[btn('📋 Ro‘yxat', 'a:ql:0'), ADM_HOME]]));
}
async function adminFile(ctx, st) {
  const m = ctx.message;
  if (st.type === 'a_qimport') {
    const d = m.document;
    if (!d) return ctx.reply('⚠️ .json yoki .csv fayl yuboring.');
    if (!/\.(json|csv)$/i.test(d.file_name || '')) return ctx.reply('⚠️ Faqat .json yoki .csv.');
    if (d.file_size > 2 * 1048576) return ctx.reply('⚠️ Fayl 2 MB dan katta.');
    try {
      const link = await ctx.telegram.getFileLink(d.file_id);
      const res = await fetch(link.href); if (!res.ok) throw new Error('Faylni yuklab bo‘lmadi.');
      return doImport(ctx, parseImportText(await res.text()));
    } catch (e) { return ctx.reply('⚠️ ' + e.message); }
  }
  if (st.type === 'a_aupload') {
    let f = null, kind = 'audio';
    if (m.audio) f = m.audio; else if (m.voice) { f = m.voice; kind = 'voice'; }
    else if (m.document && String(m.document.mime_type || '').startsWith('audio/')) { f = m.document; kind = 'document'; }
    if (!f) return ctx.reply('⚠️ Audio fayl yuboring (mp3/ogg/wav).');
    if (f.file_size && f.file_size > 50 * 1048576) return ctx.reply('⚠️ Audio 50 MB dan katta.');
    const title = clip(m.caption || f.title || f.file_name || `Audio ${new Date().toISOString().slice(0, 10)}`, 100);
    const row = await one('INSERT INTO audio_files(title,file_id,kind,size_bytes,duration) VALUES($1,$2,$3,$4,$5) RETURNING id', [title, f.file_id, kind, f.file_size || null, f.duration || null]);
    clearState(ctx.from.id); await adminLog('audio_upload', `#${row.id} ${title}`);
    return send(ctx.chat.id, `✅ Audio saqlandi: <b>#${row.id}</b> — ${esc(title)}`, kb([[btn('🔗 Savollarga bog‘lash', `a:aulk:${row.id}`)], [btn('⬅️ Audio', 'a:au'), ADM_HOME]]));
  }
  if (st.type === 'a_bcast') {
    setState(ctx.from.id, { type: 'a_bcast_ok', chatId: ctx.chat.id, msgId: m.message_id });
    return send(ctx.chat.id, '📣 Ushbu xabar barcha foydalanuvchilarga yuboriladi. Tasdiqlaysizmi?', kb([[btn('✅ Yuborish', 'a:bcy')], [ADM_HOME]]));
  }
  return ctx.reply('ℹ️ Hozir fayl kutilmayapti.');
}

// ====================== BOT WIRING ======================
bot.use(async (ctx, next) => {
  if (!ctx.from || ctx.chat?.type !== 'private') return;
  const uid = ctx.from.id;
  if (uid !== ADMIN_ID && rateLimited(uid)) {
    if (ctx.callbackQuery) ctx.answerCbQuery('⏳ Sekinroq...').catch(() => {});
    return;
  }
  await q(`INSERT INTO users(id,username,first_name) VALUES($1,$2,$3)
    ON CONFLICT (id) DO UPDATE SET username=EXCLUDED.username, first_name=EXCLUDED.first_name, last_active=now()
    WHERE users.last_active < now() - interval '60 seconds' OR users.username IS DISTINCT FROM EXCLUDED.username OR users.first_name IS DISTINCT FROM EXCLUDED.first_name`,
  [uid, ctx.from.username || null, clip(ctx.from.first_name || '', 100)]);
  if (blockedSet.has(uid) && uid !== ADMIN_ID) {
    if (ctx.callbackQuery) return ctx.answerCbQuery('🚫 Siz bloklangansiz.', { show_alert: true }).catch(() => {});
    return ctx.reply('🚫 Siz bloklangansiz.');
  }
  if (ctx.callbackQuery) ctx.answerCbQuery().catch(() => {});
  return next();
});

bot.start((ctx) => sendHome(ctx));
bot.command('menu', (ctx) => sendHome(ctx));
bot.command('cancel', async (ctx) => { clearState(ctx.from.id); await ctx.reply('✅ Bekor qilindi.'); return sendHome(ctx); });
bot.command('help', (ctx) => ctx.reply('ℹ️ /start — bosh menyu\n/menu — menyu\n/cancel — joriy amalni bekor qilish\n\nTestlar, Writing, Speaking va AI Tutor menyudan ishlaydi. Natijalar taxminiy bo‘lib, rasmiy imtihon bali emas.'));
bot.command('admin', (ctx) => {
  if (!isAdmin(ctx)) return ctx.reply('⛔ Bu buyruq faqat administrator uchun.');
  return adminHome(ctx);
});

bot.on('callback_query', async (ctx) => {
  const data = ctx.callbackQuery.data || '';
  if (data.startsWith('a:')) return adminCb(ctx, data.slice(2));
  return userCb(ctx, data);
});

bot.on('text', async (ctx) => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;
  const uid = ctx.from.id;
  const st = getState(uid);
  if (st) {
    if (st.type.startsWith('a_')) return isAdmin(ctx) ? adminText(ctx, st, text) : undefined;
    if (st.type === 'writing') return handleWriting(ctx, st, text);
    if (st.type === 'speaking') return handleSpeaking(ctx, st, { text });
    if (st.type === 'tutor') return handleTutor(ctx, st, text);
  }
  if (await handleCompletion(ctx, text)) return;
  return sendHome(ctx);
});

bot.on(['voice', 'audio', 'document', 'photo', 'video'], async (ctx) => {
  const uid = ctx.from.id;
  const st = getState(uid);
  if (st && st.type.startsWith('a_') && isAdmin(ctx)) return adminFile(ctx, st);
  const m = ctx.message;
  if (st && st.type === 'speaking') {
    if (m.voice) return handleSpeaking(ctx, st, { audio: { file_id: m.voice.file_id, file_size: m.voice.file_size, duration: m.voice.duration, mime: 'audio/ogg' } });
    if (m.audio) return handleSpeaking(ctx, st, { audio: { file_id: m.audio.file_id, file_size: m.audio.file_size, duration: m.audio.duration, mime: m.audio.mime_type || 'audio/mpeg' } });
    return ctx.reply('⚠️ Voice xabar yoki matn yuboring.');
  }
  return ctx.reply('ℹ️ Menyudan foydalaning: /menu');
});

bot.catch((e, ctx) => {
  console.error(`Bot xatosi [${ctx?.updateType}]:`, e?.message || e);
  ctx?.reply?.('⚠️ Kutilmagan xatolik. Qayta urinib ko‘ring yoki /menu.').catch(() => {});
});

// ====================== BACKGROUND / HTTP ======================
let sweeping = false;
const sweeper = setInterval(async () => {
  if (sweeping) return; sweeping = true;
  try {
    const ex = await all("SELECT id, user_id FROM test_sessions WHERE status='active' AND deadline < now() LIMIT 50");
    for (const s of ex) {
      try { const r = await finishSession(s.id, 'expired'); if (r) await sendResultMsg(Number(s.user_id), r, true).catch(() => {}); }
      catch (e) { console.error('Sweeper xato:', e.message); }
    }
  } catch (e) { console.error('Sweeper xato:', e.message); } finally { sweeping = false; }
}, 30000);

const server = http.createServer(async (req, res) => {
  if (req.url === '/health') {
    try { await q('SELECT 1'); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, uptime: Math.floor((Date.now() - START_TIME) / 1000) })); }
    catch { res.writeHead(503); res.end('db error'); }
  } else { res.writeHead(200); res.end('IELTS & MULTI-LEVEL 2004 ULTIMATE AI'); }
});

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return; shuttingDown = true;
  console.log(`\n${sig} — to‘xtatilmoqda...`);
  clearInterval(sweeper); clearInterval(hitsCleaner);
  try { bot.stop(sig); } catch { /* bot ishga tushmagan bo‘lishi mumkin */ }
  server.close();
  try { await pool.end(); } catch { /* ignore */ }
  process.exit(0);
}
process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => console.error('UnhandledRejection:', e?.message || e));

(async function main() {
  try {
    await initDb();
    await loadSettings();
    await loadBlocked();
    await q('INSERT INTO users(id,first_name) VALUES($1,$2) ON CONFLICT (id) DO NOTHING', [ADMIN_ID, 'Admin']);
    server.listen(PORT, () => console.log(`🌐 Health server: ${PORT}`));
    await bot.telegram.setMyCommands([{ command: 'start', description: 'Bosh menyu' }, { command: 'menu', description: 'Menyu' }, { command: 'cancel', description: 'Bekor qilish' }, { command: 'help', description: 'Yordam' }]);
    bot.launch({ dropPendingUpdates: false }).catch((e) => { console.error('Bot ishga tushmadi:', e.message); process.exit(1); });
    console.log('✅ IELTS & MULTI-LEVEL 2004 ULTIMATE AI ishga tushdi. Model:', S('gemini_model'));
  } catch (e) {
    console.error('❌ Ishga tushishda xato:', e.message);
    process.exit(1);
  }
})();
