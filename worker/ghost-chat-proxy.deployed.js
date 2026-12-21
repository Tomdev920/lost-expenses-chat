var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/index.js
var BASE_CORS = {
  "access-control-allow-headers": "content-type",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-max-age": "86400",
  vary: "origin"
};
function corsFor(request, env) {
  const origin = request.headers.get("origin");
  const allow = String(env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim()).filter(Boolean);
  const any = allow.includes("*");
  const ok = any || origin && allow.includes(origin);
  return { ...BASE_CORS, "access-control-allow-origin": ok ? any ? "*" : origin : "https://invalid.invalid" };
}
__name(corsFor, "corsFor");
var ORDER = ["gemini", "groq", "openrouter", "cloudflare"];
function json(obj, status = 200, cors = BASE_CORS) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...cors }
  });
}
__name(json, "json");
function normMessages(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const m of input) {
    if (!m || typeof m.content !== "string") continue;
    const role = m.role === "assistant" || m.role === "model" ? "assistant" : m.role === "system" ? "system" : "user";
    out.push({ role, content: m.content.slice(0, 4e3) });
  }
  return out.slice(-24);
}
__name(normMessages, "normMessages");
async function timed(fn, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    return await fn(ctl.signal);
  } finally {
    clearTimeout(t);
  }
}
__name(timed, "timed");
var cachedOpenRouterModel = null;
var cachedCfModel = null;
async function callGemini(env, messages) {
  if (!env.GEMINI_KEY) throw new Error("no gemini key");
  const sys = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n").trim();
  const contents = messages.filter((m) => m.role !== "system").map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
  const models = ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-flash-lite-latest", "gemini-flash-latest"];
  let lastErr = "gemini failed";
  for (const model of models) {
    try {
      const r = await timed((signal) => fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": env.GEMINI_KEY },
          body: JSON.stringify({
            contents,
            ...sys ? { systemInstruction: { parts: [{ text: sys }] } } : {},
            generationConfig: { temperature: 0.9, maxOutputTokens: 1200 }
          }),
          signal
        }
      ), 2e4);
      if (!r.ok) {
        lastErr = `${model} ${r.status} ${(await r.text()).slice(0, 160)}`;
        continue;
      }
      const j = await r.json();
      const text = (j && j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || []).map((p) => p.text || "").join("").trim();
      if (text) return text;
      lastErr = `${model} empty`;
    } catch (e) {
      lastErr = `${model} ${String(e).slice(0, 120)}`;
    }
  }
  throw new Error(lastErr);
}
__name(callGemini, "callGemini");
async function callGroq(env, messages) {
  if (!env.GROQ_KEY) throw new Error("no groq key");
  const models = ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "qwen/qwen3.8-27b"];
  let lastErr = "groq failed";
  for (const model of models) {
    try {
      const r = await timed((signal) => fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${env.GROQ_KEY}`, "content-type": "application/json" },
        body: JSON.stringify({ model, messages, temperature: 0.9, max_completion_tokens: 1200 }),
        signal
      }), 2e4);
      if (!r.ok) {
        lastErr = `${model} ${r.status} ${(await r.text()).slice(0, 160)}`;
        continue;
      }
      const j = await r.json();
      const text = j && j.choices && j.choices[0] && j.choices[0].message ? (j.choices[0].message.content || "").trim() : "";
      if (text) return text;
      lastErr = `${model} empty`;
    } catch (e) {
      lastErr = `${model} ${String(e).slice(0, 120)}`;
    }
  }
  throw new Error(lastErr);
}
__name(callGroq, "callGroq");
async function openRouterFreeModels(env, signal) {
  const r = await fetch("https://openrouter.ai/api/v1/models", { signal });
  const j = await r.json();
  return (j && j.data || []).map((m) => m.id).filter((id) => typeof id === "string" && id.endsWith(":free"));
}
__name(openRouterFreeModels, "openRouterFreeModels");
async function callOpenRouter(env, messages) {
  if (!env.OPENROUTER_KEY) throw new Error("no openrouter key");
  const preferred = ["nvidia/nemotron-3.5-lightning:free", "google/gemma-4-31b-it:free", "z-ai/glm-5.3:free", "liquid/lfm-3-1.7b:free"];
  let candidates = cachedOpenRouterModel ? [cachedOpenRouterModel, ...preferred] : preferred.slice();
  candidates = [...new Set(candidates)];
  let lastErr = "openrouter failed";
  for (let round = 0; round < 2; round++) {
    for (const model of candidates) {
      try {
        const r = await timed((signal) => fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${env.OPENROUTER_KEY}`,
            "content-type": "application/json",
            "HTTP-Referer": "https://tomdev920.github.io/lost-expenses/",
            "X-Title": "ghost chat"
          },
          body: JSON.stringify({ model, messages, temperature: 0.9 }),
          signal
        }), 25e3);
        if (!r.ok) {
          lastErr = `${model} ${r.status} ${(await r.text()).slice(0, 160)}`;
          continue;
        }
        const j = await r.json();
        const text = j && j.choices && j.choices[0] && j.choices[0].message ? (j.choices[0].message.content || "").trim() : "";
        if (text) {
          cachedOpenRouterModel = model;
          return text;
        }
        lastErr = `${model} empty`;
      } catch (e) {
        lastErr = `${model} ${String(e).slice(0, 120)}`;
      }
    }
    if (round === 0) {
      try {
        const live = await timed((signal) => openRouterFreeModels(env, signal), 8e3);
        candidates = live.filter((id) => !candidates.includes(id)).slice(0, 4);
        if (!candidates.length) break;
      } catch (e) {
        break;
      }
    }
  }
  throw new Error(lastErr);
}
__name(callOpenRouter, "callOpenRouter");
async function callCloudflare(env, messages) {
  if (!env.AI) throw new Error("no AI binding");
  const models = cachedCfModel ? [cachedCfModel] : [
    "@cf/meta/llama-3.1-8b-instruct",
    "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    "@cf/meta/llama-3.2-3b-instruct"
  ];
  let lastErr = "cloudflare failed";
  for (const model of models) {
    try {
      const j = await timed(() => env.AI.run(model, { messages, temperature: 0.9 }), 25e3);
      let text = "";
      if (j && typeof j.response === "string") text = j.response;
      else if (j && j.choices && j.choices[0] && j.choices[0].message) text = j.choices[0].message.content || "";
      text = String(text || "").trim();
      if (text) {
        cachedCfModel = model;
        return text;
      }
      lastErr = `${model} empty`;
    } catch (e) {
      lastErr = `${model} ${String(e).slice(0, 160)}`;
    }
  }
  throw new Error(lastErr);
}
__name(callCloudflare, "callCloudflare");
var RUNNERS = {
  gemini: callGemini,
  groq: callGroq,
  openrouter: callOpenRouter,
  cloudflare: callCloudflare
};
var index_default = {
  async fetch(request, env) {
    const cors = corsFor(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const origin = request.headers.get("origin");
    const allow = String(env.ALLOWED_ORIGINS || "*").split(",").map((s) => s.trim()).filter(Boolean);
    if (origin && !allow.includes("*") && !allow.includes(origin)) {
      return json({ error: "origin not allowed" }, 403, cors);
    }
    const url = new URL(request.url);
    const configured = {
      gemini: !!env.GEMINI_KEY,
      groq: !!env.GROQ_KEY,
      openrouter: !!env.OPENROUTER_KEY,
      cloudflare: !!env.AI
    };
    if (request.method === "GET") {
      return json({ ok: true, service: "ghost-chat-proxy", order: ORDER, configured }, 200, cors);
    }
    if (request.method !== "POST") return json({ error: "method not allowed" }, 405, cors);
    let body;
    try {
      body = await request.json();
    } catch (e) {
      return json({ error: "invalid json" }, 400, cors);
    }
    const messages = normMessages(body && body.messages);
    if (!messages.length) return json({ error: "messages required" }, 400, cors);
    const only = typeof body.provider === "string" ? body.provider.toLowerCase() : null;
    const order = only && RUNNERS[only] ? [only] : ORDER;
    const errors = [];
    for (const name of order) {
      try {
        const reply = await RUNNERS[name](env, messages);
        if (reply && reply.trim()) return json({ reply: reply.trim(), provider: name }, 200, cors);
        errors.push({ provider: name, error: "empty reply" });
      } catch (e) {
        errors.push({ provider: name, error: String(e && e.message ? e.message : e).slice(0, 300) });
      }
    }
    return json({ error: "all providers failed", errors }, 502, cors);
  }
};
export {
  index_default as default
};
//# sourceMappingURL=index.js.map
