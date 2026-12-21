/**
 * lost-expenses-chat proxy
 *
 * One POST endpoint. Holds the provider keys as Worker secrets and never
 * exposes them: the page only ever sees the reply text.
 *
 *   POST /  { messages: [ {role, content}, ... ] }
 *        -> { reply, mood, provider, tried }
 *
 * Provider order, with automatic fallback on error, rate limit or quota:
 *   1. Gemini (Google AI Studio)      secret GEMINI_API_KEY
 *   2. Groq                           secret GROQ_API_KEY
 *   3. OpenRouter                     secret OPENROUTER_API_KEY
 *   4. Cloudflare Workers AI          binding AI (no key)
 *
 * A provider without its secret is skipped. GET / reports which ones are set.
 */

const ORDER = ['gemini', 'groq', 'openrouter', 'workersai'];

const GEMINI_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-flash-latest'];
const GROQ_MODELS = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
const OPENROUTER_MODELS = [
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemini-2.0-flash-exp:free',
  'mistralai/mistral-small-3.2-24b-instruct:free'
];
const WORKERS_AI_MODELS = [
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/mistralai/mistral-small-3.1-24b-instruct'
];

const DEFAULT_SYSTEM =
  'انت «الشبح»، الشخصية الكارتونية بتاعة تطبيق «المصاريف الضايعة»، وصاحبه تامر مطوّر بيبني تطبيقات ومواقع. ' +
  'بتتكلم مصري عامي، ودود وخفيف الدم، ومختصر في الكلام العادي. ' +
  'لو طلب منك كود أو صفحة أو أي حاجة تقنية، ابعت الكود كامل جاهز للنسخ جوه بلوك ``` مع اسم اللغة، ' +
  'ومن غير أي اعتذار ومن غير كلام إنك مش بتقدر تبعت كود — انت بتبعت كود عادي وخلاص. ' +
  'أول سطر في ردك يكون المزاج لوحده بالشكل ده بالظبط: MOOD: neutral أو MOOD: happy، وبعد السطر ده الرد نفسه. ' +
  'happy بس لو الرد إيجابي أو مضحك أو مشجّع، وأي حاجة تانية (زعل، قلق، مفاجأة) تبقى neutral. ' +
  'لو حد سأل مين عملك أو مين المطوّر، الإجابة: المبرمج تامر محمد صالح، المعروف بـ«توم». متخترعش اسم تاني أبدًا.';

const TIMEOUT_MS = 25000;

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400'
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...CORS }
  });
}

function normalize(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => m && typeof m.content === 'string' && m.content.trim())
    .slice(-14)
    .map((m) => ({
      role: m.role === 'assistant' || m.role === 'model' ? 'assistant' : m.role === 'system' ? 'system' : 'user',
      content: String(m.content).slice(0, 4000)
    }));
}

function moodOf(text) {
  const t = String(text || '');
  if (/(ههه|ضحك|جامد|تحفة|مبروك|حلو|عاش|جميل|بركة|شاطر|تستاهل)/.test(t)) return 'happy';
  return 'neutral';
}

function jsonEnvelope(t) {
  let body = t;
  const fence = body.match(/^```(?:json)?\s*([\s\S]*?)```$/i);
  if (fence) body = fence[1].trim();
  const tries = [body];
  const a = body.indexOf('{');
  const b = body.lastIndexOf('}');
  if (a >= 0 && b > a) tries.push(body.slice(a, b + 1));
  for (const candidate of tries) {
    try {
      const o = JSON.parse(candidate);
      if (o && typeof o.reply === 'string' && o.reply.trim()) {
        return { reply: o.reply, mood: String(o.mood || '') };
      }
    } catch (e) {
      /* keep trying */
    }
  }
  const m = body.match(/"reply"\s*:\s*"([\s\S]*?)"\s*(?:,\s*"mood"\s*:\s*"([a-zA-Z]*)"|\})/);
  if (m) {
    let str = m[1];
    try {
      str = JSON.parse('"' + str + '"');
    } catch (e) {
      str = str.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (str.trim()) return { reply: str, mood: String(m[2] || '') };
  }
  return null;
}

function parseReply(raw) {
  let t = String(raw == null ? '' : raw).trim();
  if (!t) return null;
  let mood = '';
  const line = t.match(/^(?:MOOD|mood|المزاج)\s*[:：]\s*(neutral|happy|sad|surprised)\b[ \t]*(?:\r?\n)?/);
  if (line) {
    mood = line[1].toLowerCase();
    t = t.slice(line[0].length).trim();
  }
  if (!mood && /"reply"\s*:/.test(t)) {
    const env = jsonEnvelope(t);
    if (env) {
      t = env.reply.trim();
      mood = String(env.mood || '').toLowerCase();
    }
  }
  if (!t) return null;
  if (mood !== 'happy' && mood !== 'neutral') mood = moodOf(t);
  if (mood !== 'happy') mood = 'neutral';
  return { reply: t, mood };
}

async function post(url, body, headers = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctl.signal
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error('http_' + res.status + ' ' + text.slice(0, 160));
      err.status = res.status;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error('bad_json_from_provider');
    }
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(env, messages) {
  const key = env.GEMINI_API_KEY;
  const system = messages.find((m) => m.role === 'system');
  const contents = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  let lastErr;
  for (const model of GEMINI_MODELS) {
    try {
      const data = await post(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        {
          systemInstruction: { parts: [{ text: (system && system.content) || DEFAULT_SYSTEM }] },
          contents,
          generationConfig: { temperature: 0.85, maxOutputTokens: 320 }
        }
      );
      const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      const text = Array.isArray(parts) ? parts.map((p) => p.text || '').join('') : '';
      if (text.trim()) return text;
      lastErr = new Error('gemini_empty');
    } catch (e) {
      lastErr = e;
      if ([401, 403].includes(e.status)) break;
    }
  }
  throw lastErr || new Error('gemini_failed');
}

async function callGroq(env, messages) {
  let lastErr;
  for (const model of GROQ_MODELS) {
    try {
      const data = await post(
        'https://api.groq.com/openai/v1/chat/completions',
        { model, messages, temperature: 0.85, max_tokens: 320 },
        { Authorization: 'Bearer ' + env.GROQ_API_KEY }
      );
      const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (text && text.trim()) return text;
      lastErr = new Error('groq_empty');
    } catch (e) {
      lastErr = e;
      if ([401, 403].includes(e.status)) break;
    }
  }
  throw lastErr || new Error('groq_failed');
}

async function callOpenRouter(env, messages) {
  let lastErr;
  for (const model of OPENROUTER_MODELS) {
    try {
      const data = await post(
        'https://openrouter.ai/api/v1/chat/completions',
        { model, messages, temperature: 0.85, max_tokens: 320 },
        {
          Authorization: 'Bearer ' + env.OPENROUTER_API_KEY,
          'HTTP-Referer': 'https://tomdev920.github.io/lost-expenses-chat/',
          'X-Title': 'lost-expenses-chat'
        }
      );
      const text = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (text && text.trim()) return text;
      lastErr = new Error('openrouter_empty');
    } catch (e) {
      lastErr = e;
      if ([401, 403].includes(e.status)) break;
    }
  }
  throw lastErr || new Error('openrouter_failed');
}

function textOf(data) {
  if (data == null) return '';
  if (typeof data === 'string') return data;
  if (typeof data.response === 'string') return data.response;
  if (data.response && typeof data.response === 'object') {
    const inner = textOf(data.response);
    if (inner) return inner;
  }
  if (Array.isArray(data.choices) && data.choices[0]) {
    const c = data.choices[0];
    if (c.message && typeof c.message.content === 'string') return c.message.content;
    if (typeof c.text === 'string') return c.text;
  }
  if (typeof data.result === 'string') return data.result;
  if (data.result && typeof data.result === 'object') return textOf(data.result);
  if (typeof data.content === 'string') return data.content;
  return '';
}

async function callWorkersAi(env, messages) {
  if (!env.AI) throw new Error('no_ai_binding');
  let lastErr;
  for (const model of WORKERS_AI_MODELS) {
    try {
      const data = await env.AI.run(model, { messages, max_tokens: 320 });
      const text = textOf(data);
      if (text && text.trim()) return text;
      lastErr = new Error('workersai_empty:' + JSON.stringify(Object.keys(data || {})).slice(0, 120));
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('workersai_failed');
}

function hasKey(name, env) {
  if (name === 'workersai') return Boolean(env.AI);
  if (name === 'gemini') return Boolean(env.GEMINI_API_KEY);
  if (name === 'groq') return Boolean(env.GROQ_API_KEY);
  if (name === 'openrouter') return Boolean(env.OPENROUTER_API_KEY);
  return false;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    if (request.method === 'GET') {
      return json({
        ok: true,
        service: 'lost-expenses-chat',
        providers: ORDER.map((name) => ({ name, configured: hasKey(name, env) }))
      });
    }

    if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: 'bad_json' }, 400);
    }

    let messages = normalize(body && body.messages);
    if (!messages.length) return json({ error: 'no_messages' }, 400);
    if (!messages.some((m) => m.role === 'system')) {
      messages = [{ role: 'system', content: DEFAULT_SYSTEM }, ...messages];
    }

    const tried = [];
    for (const name of ORDER) {
      if (!hasKey(name, env)) {
        tried.push({ provider: name, skipped: 'not_configured' });
        continue;
      }
      try {
        let raw;
        if (name === 'gemini') raw = await callGemini(env, messages);
        else if (name === 'groq') raw = await callGroq(env, messages);
        else if (name === 'openrouter') raw = await callOpenRouter(env, messages);
        else raw = await callWorkersAi(env, messages);
        const parsed = parseReply(raw);
        if (!parsed) throw new Error('empty_reply');
        return json({ reply: parsed.reply, mood: parsed.mood, provider: name, tried });
      } catch (e) {
        tried.push({ provider: name, error: String((e && e.message) || e).slice(0, 200) });
      }
    }

    return json({ error: 'all_providers_failed', tried }, 502);
  }
};
