# المصاريف الضايعة — نسخة الشات بوت

نسخة طبق الأصل من صفحة «المصاريف الضايعة» (نفس الشبح، نفس المقاطع، نفس الألوان والمسافات)، بس التفاعل بقى شات: هو بيتكلم أو بيكتب، والشبح بيرد.

- اللايف: https://tomdev920.github.io/lost-expenses-chat/
- الأصل (لسه شغال زي ما هو): https://tomdev920.github.io/lost-expenses/
- المايك زي ما هو: Speech Recognition بتاع المتصفح، الكلام يتحول نص ويتبعت. الخانة المكتوبة هي البديل.
- الشبح بيغيّر مزاجه حسب الكلام (neutral / happy / surprised / sad) — نفس الأربع مقاطع، ونفس محرك التبديل بالحرف.
- المحادثة بتتحفظ في المتصفح (localStorage).

## المفاتيح والباك-إند

الصفحة مبتكلمش أي مزوّد على طول. بتكلم Worker واحد:

```
POST https://lost-expenses-chat.tom-salawat.workers.dev
{ "messages": [ {"role":"user","content":"..."} ] }
-> { "reply": "...", "mood": "happy", "provider": "gemini" }
```

الـ Worker (`worker/worker.mjs`) شايل المفاتيح كـ secrets، وبيجرّب المزوّدين بالترتيب ده ولو واحد وقع أو خلصت حصته يروح للتاني لوحده:

1. Gemini (Google AI Studio) — `GEMINI_API_KEY`
2. Groq — `GROQ_API_KEY`
3. OpenRouter — `OPENROUTER_API_KEY`
4. Cloudflare Workers AI — binding `AI` (من غير مفتاح)

`GET /` بيرجّع أي مزوّد متظبط وأي لأ (من غير ما يبان أي مفتاح).

### النشر

```bash
cd worker
npx wrangler deploy
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
```

### إعدادات التجربة على الجهاز

اضغط مطول على الشبح جوه الصفحة، هتلاقي شاشة فيها رابط الباك-إند ومفتاح API للتجربة من غير سيرفر. المفتاح بيتحفظ على المتصفح بس.
