/**
 * ghost-chat-proxy — shared four-provider proxy for the ghost chat pages.
 *
 * Contract
 *   GET  /                      -> { ok, service, order, configured, streaming }
 *   POST /                      -> { reply, provider }            (unchanged)
 *   POST / { "stream": true }   -> text/event-stream, or Accept: text/event-stream
 *                                  event: meta  {"provider":"gemini"}
 *                                  event: delta {"text":"..."}
 *                                  event: done  {"provider":"gemini","chars":123}
 *                                  event: error {"error":"..."}   (only on failure)
 *
 * Providers in order: gemini, groq, openrouter, cloudflare.
 * Every provider is called with streaming upstream. A provider that has not
 * produced its first token within 2.5s is abandoned and the next one starts;
 * the last provider in the chain gets the full budget instead, so a slow but
 * working provider still answers when nothing else is left.
 *
 * Secrets (untouched): GEMINI_KEY, GROQ_KEY, OPENROUTER_KEY, ALLOWED_ORIGINS.
 * Binding: AI (Workers AI).
 */

const BASE_CORS = {
  'access-control-allow-headers': 'content-type',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-max-age': '86400',
  vary: 'origin'
};

function corsFor(request, env) {
  const origin = request.headers.get('origin');
  const allow = String(env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
  const any = allow.includes('*');
  const ok = any || (origin && allow.includes(origin));
  return { ...BASE_CORS, 'access-control-allow-origin': ok ? (any ? '*' : origin) : 'https://invalid.invalid' };
}

const ORDER = ['gemini', 'groq', 'openrouter', 'cloudflare'];
const FIRST_TOKEN_MS = 2500;
const PROVIDER_CAP_MS = 45000;

function json(obj, status = 200, cors = BASE_CORS) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...cors }
  });
}

function normMessages(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const m of input) {
    if (!m || typeof m.content !== 'string') continue;
    const role = m.role === 'assistant' || m.role === 'model' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
    out.push({ role, content: m.content.slice(0, 4000) });
  }
  return out.slice(-24);
}

class ProviderError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 0;
  }
}

/* ---------- upstream SSE reader ---------- */
async function* ssePayloads(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line.startsWith('data:')) {
          const payload = line.slice(5).trim();
          if (payload && payload !== '[DONE]') yield payload;
        }
      }
    }
  } finally {
    try { reader.cancel(); } catch (e) { /* already gone */ }
  }
}

async function* textFromJsonOrSse(res, pick) {
  const ct = res.headers.get('content-type') || '';
  if (!ct.includes('text/event-stream')) {
    const j = await res.json();
    const t = pick(j);
    if (t) yield t;
    return;
  }
  for await (const payload of ssePayloads(res)) {
    let j;
    try { j = JSON.parse(payload); } catch (e) { continue; }
    const t = pick(j);
    if (t) yield t;
  }
}

/* ---------- providers ---------- */
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest'];
const GROQ_MODELS = ['openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'qwen/qwen3.8-27b'];
const OPENROUTER_PREFERRED = ['nvidia/nemotron-3.5-lightning:free', 'google/gemma-4-31b-it:free', 'z-ai/glm-5.3:free', 'liquid/lfm-3-1.7b:free'];
const CF_MODELS = ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-4-scout-17b-16e-instruct', '@cf/meta/llama-3.1-8b-instruct'];

let cachedOpenRouterModel = null;
let cachedCfModel = null;

async function* geminiStream(env, messages, model, signal) {
  const sys = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n').trim();
  const contents = messages.filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
  const r = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_KEY },
      body: JSON.stringify({
        contents,
        ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
        generationConfig: { temperature: 0.9, maxOutputTokens: 1200 }
      }),
      signal
    }
  );
  if (!r.ok) throw new ProviderError(`${model} ${r.status} ${(await r.text()).slice(0, 160)}`, r.status);
  yield* textFromJsonOrSse(r, (j) => {
    const parts = (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
    return parts.map((p) => p.text || '').join('');
  });
}

async function* groqStream(env, messages, model, signal) {
  const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${env.GROQ_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages, temperature: 0.9, max_completion_tokens: 1200, stream: true }),
    signal
  });
  if (!r.ok) throw new ProviderError(`${model} ${r.status} ${(await r.text()).slice(0, 160)}`, r.status);
  yield* textFromJsonOrSse(r, (j) => {
    const c = j && j.choices && j.choices[0];
    if (!c) return '';
    return (c.delta && c.delta.content) || (c.message && c.message.content) || '';
  });
}

async function openRouterFreeModels(env, signal) {
  const r = await fetch('https://openrouter.ai/api/v1/models', { signal });
  const j = await r.json();
  return ((j && j.data) || []).map((m) => m.id).filter((id) => typeof id === 'string' && id.endsWith(':free'));
}

async function* openRouterStream(env, messages, model, signal) {
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.OPENROUTER_KEY}`,
      'content-type': 'application/json',
      'HTTP-Referer': 'https://tomdev920.github.io/lost-expenses/',
      'X-Title': 'ghost chat'
    },
    body: JSON.stringify({ model, messages, temperature: 0.9, stream: true }),
    signal
  });
  if (!r.ok) throw new ProviderError(`${model} ${r.status} ${(await r.text()).slice(0, 160)}`, r.status);
  yield* textFromJsonOrSse(r, (j) => {
    const c = j && j.choices && j.choices[0];
    if (!c) return '';
    return (c.delta && c.delta.content) || (c.message && c.message.content) || '';
  });
}

async function* cloudflareStream(env, messages, model, signal) {
  const out = await env.AI.run(model, { messages, temperature: 0.9, stream: true }, signal ? { signal } : undefined);
  if (out && typeof out.getReader === 'function') {
    for await (const payload of ssePayloads({ body: out })) {
      let j;
      try { j = JSON.parse(payload); } catch (e) { continue; }
      const t = (typeof j.response === 'string' && j.response) ||
        (j.choices && j.choices[0] && j.choices[0].delta && j.choices[0].delta.content) || '';
      if (t) yield t;
    }
    return;
  }
  const text = (out && typeof out.response === 'string') ? out.response : '';
  if (text) yield text;
}

const PROVIDERS = {
  gemini: {
    has: (env) => !!env.GEMINI_KEY,
    models: () => GEMINI_MODELS,
    open: geminiStream
  },
  groq: {
    has: (env) => !!env.GROQ_KEY,
    models: () => GROQ_MODELS,
    open: groqStream
  },
  openrouter: {
    has: (env) => !!env.OPENROUTER_KEY,
    models: () => {
      const list = cachedOpenRouterModel ? [cachedOpenRouterModel, ...OPENROUTER_PREFERRED] : OPENROUTER_PREFERRED.slice();
      return [...new Set(list)];
    },
    open: openRouterStream,
    refresh: async (env, signal, seen) => {
      try {
        const live = await openRouterFreeModels(env, signal);
        const extra = live.filter((id) => !seen.includes(id)).slice(0, 3);
        if (!extra.length) return [];
        seen.push(...extra);
        return extra;
      } catch (e) {
        return [];
      }
    },
    remember: (model) => { cachedOpenRouterModel = model; }
  },
  cloudflare: {
    has: (env) => !!env.AI,
    models: () => (cachedCfModel ? [cachedCfModel, ...CF_MODELS.filter((m) => m !== cachedCfModel)] : CF_MODELS.slice()),
    open: cloudflareStream,
    remember: (model) => { cachedCfModel = model; }
  }
};

/* One provider, model by model, until it yields its first delta or runs out of
   time. Yields deltas. Throws the last error when nothing worked. */
async function* providerDeltas(name, env, messages, deadline, signal) {
  const p = PROVIDERS[name];
  const seen = [];
  let lastErr = null;
  let produced = 0;

  const attempt = async function* (model) {
    seen.push(model);
    for await (const delta of p.open(env, messages, model, signal)) {
      produced += 1;
      if (produced === 1 && p.remember) p.remember(model);
      yield delta;
    }
  };

  const models = p.models();
  for (const model of models) {
    if (Date.now() > deadline) break;
    try {
      yield* attempt(model);
      return;
    } catch (e) {
      lastErr = e;
      if (produced > 0) return; /* partial answer already handed over */
    }
  }

  if (p.refresh && Date.now() < deadline) {
    const extra = await p.refresh(env, signal, seen);
    for (const model of extra) {
      if (Date.now() > deadline) break;
      try {
        yield* attempt(model);
        return;
      } catch (e) {
        lastErr = e;
        if (produced > 0) return;
      }
    }
  }

  throw lastErr || new Error(`${name} failed`);
}

/* Pull the first delta, giving up after `ms`. */
function firstDelta(iterator, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timeout: true });
    }, ms);
    iterator.next().then(
      (r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timeout: false, result: r });
      },
      (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ timeout: false, error: e });
      }
    );
  });
}

function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function runChain(env, messages, order, onFirstToken, onDelta) {
  const errors = [];
  for (let i = 0; i < order.length; i++) {
    const name = order[i];
    const p = PROVIDERS[name];
    if (!p || !p.has(env)) {
      errors.push({ provider: name, error: 'not configured' });
      continue;
    }
    const last = i === order.length - 1;
    const budget = last ? PROVIDER_CAP_MS : FIRST_TOKEN_MS;
    const deadline = Date.now() + budget;
    const ctl = new AbortController();
    const iterator = providerDeltas(name, env, messages, deadline, ctl.signal)[Symbol.asyncIterator]();
    const first = await firstDelta(iterator, budget);

    if (first.timeout) {
      try { ctl.abort(); } catch (e) { /* ignore */ }
      errors.push({ provider: name, error: `no first token in ${budget}ms` });
      continue;
    }
    if (first.error) {
      errors.push({ provider: name, error: String(first.error && first.error.message || first.error).slice(0, 300) });
      continue;
    }
    if (!first.result || first.result.done || !first.result.value) {
      errors.push({ provider: name, error: 'empty reply' });
      continue;
    }

    onFirstToken(name);
    let chars = onDelta(first.result.value) || 0;
    let ended = false;
    try {
      for (;;) {
        const r = await iterator.next();
        if (r.done) { ended = true; break; }
        chars += onDelta(r.value) || 0;
      }
    } catch (e) {
      errors.push({ provider: name, error: String(e && e.message || e).slice(0, 300) });
    }
    if (chars > 0) return { provider: name, chars, complete: ended, errors };
    errors.push({ provider: name, error: 'empty reply' });
  }
  return { provider: null, chars: 0, complete: false, errors };
}

export default {
  async fetch(request, env) {
    const cors = corsFor(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    const origin = request.headers.get('origin');
    const allow = String(env.ALLOWED_ORIGINS || '*').split(',').map((s) => s.trim()).filter(Boolean);
    if (origin && !allow.includes('*') && !allow.includes(origin)) {
      return json({ error: 'origin not allowed' }, 403, cors);
    }

    const configured = {
      gemini: !!env.GEMINI_KEY,
      groq: !!env.GROQ_KEY,
      openrouter: !!env.OPENROUTER_KEY,
      cloudflare: !!env.AI
    };

    if (request.method === 'GET') {
      return json({ ok: true, service: 'ghost-chat-proxy', order: ORDER, configured, streaming: true }, 200, cors);
    }
    if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405, cors);

    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: 'invalid json' }, 400, cors);
    }

    const messages = normMessages(body && body.messages);
    if (!messages.length) return json({ error: 'messages required' }, 400, cors);

    const only = typeof body.provider === 'string' ? body.provider.toLowerCase() : null;
    const order = only && PROVIDERS[only] ? [only] : ORDER;
    const wantsStream = body.stream === true || (request.headers.get('accept') || '').includes('text/event-stream');

    if (!wantsStream) {
      let text = '';
      const run = await runChain(
        env, messages, order,
        () => {},
        (delta) => { text += delta; return delta.length; }
      );
      if (run.provider && text.trim()) return json({ reply: text.trim(), provider: run.provider }, 200, cors);
      return json({ error: 'all providers failed', errors: run.errors }, 502, cors);
    }

    /* ---- SSE ---- */
    const stream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder();
        const send = (event, data) => controller.enqueue(enc.encode(sseFrame(event, data)));
        let chars = 0;
        const run = await runChain(
          env, messages, order,
          (name) => send('meta', { provider: name }),
          (delta) => { chars += delta.length; send('delta', { text: delta }); return delta.length; }
        );
        if (run.provider) send('done', { provider: run.provider, chars: run.chars });
        else send('error', { error: 'all providers failed', errors: run.errors });
        controller.close();
      }
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
        ...cors
      }
    });
  }
};
