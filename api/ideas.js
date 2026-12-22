function decodeEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/gi, '&')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;|&#039;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function stripTags(str) {
  return decodeEntities(str)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(xmlBlock, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*?(?<!/))?>([\\s\\S]*?)</${tagName}>`, 'i');
  const match = xmlBlock.match(re);
  return match ? match[1] : '';
}

function extractLink(xmlBlock) {
  const inner = decodeEntities(extractTag(xmlBlock, 'link')).trim();
  if (/^https?:\/\//i.test(inner)) return inner;

  const hrefMatch = xmlBlock.match(/<link[^>]*\bhref=["']([^"']+)["'][^>]*>/i);
  if (hrefMatch) {
    const href = decodeEntities(hrefMatch[1]).trim();
    if (/^https?:\/\//i.test(href)) return href;
  }
  return '';
}

function parseFeedItems(xml, sourceLabel, maxItems = 4) {
  const items = [];
  const rssBlocks = xml.match(/<item[\s\S]*?<\/item>/gi) || [];
  const atomBlocks = rssBlocks.length > 0 ? [] : (xml.match(/<entry[\s\S]*?<\/entry>/gi) || []);
  const blocks = rssBlocks.length > 0 ? rssBlocks : atomBlocks;

  for (const block of blocks) {
    if (items.length >= maxItems) break;
    const title = stripTags(extractTag(block, 'title'));
    const link = extractLink(block);
    const pubDate = stripTags(
      extractTag(block, 'pubDate') || extractTag(block, 'updated') || extractTag(block, 'published')
    );
    const desc = stripTags(
      extractTag(block, 'description') || extractTag(block, 'summary') || extractTag(block, 'content')
    ).slice(0, 220);

    if (title) {
      items.push({ title, link, pubDate, desc, sourceLabel });
    }
  }
  return items;
}

async function fetchRss(url, sourceLabel, maxItems) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept': 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7'
      }
    });

    if (!res.ok) {
      return { items: [], diag: `${sourceLabel}: HTTP ${res.status}` };
    }

    const xml = await res.text();
    const items = parseFeedItems(xml, sourceLabel, maxItems);

    if (items.length === 0) {
      const snippet = xml.replace(/\s+/g, ' ').trim().slice(0, 70);
      return {
        items: [],
        diag: `${sourceLabel}: HTTP 200 tapi 0 item (panjang ${xml.length} kar, awal: "${snippet}")`
      };
    }

    return { items, diag: `${sourceLabel}: OK (${items.length} item)` };
  } catch (err) {
    const reason = err?.name === 'AbortError'
      ? 'timeout (>5 dtk)'
      : `${err?.name || 'Error'}: ${err?.message || 'gagal fetch'}`;
    return { items: [], diag: `${sourceLabel}: ${reason}` };
  } finally {
    clearTimeout(timeout);
  }
}

function buildRawRssFallback(items) {
  const picked = [];
  const usedIdx = new Set();
  const seenSources = new Set();

  // Utamakan 1 berita terbaru dari tiap sumber agar variatif
  for (let i = 0; i < items.length && picked.length < 3; i++) {
    const src = items[i].sourceLabel;
    if (!seenSources.has(src)) {
      seenSources.add(src);
      usedIdx.add(i);
      picked.push(items[i]);
    }
  }

  // Lengkapi hingga 3 item jika sumber yang aktif kurang dari 3
  for (let i = 0; i < items.length && picked.length < 3; i++) {
    if (!usedIdx.has(i)) {
      picked.push(items[i]);
    }
  }

  return picked.map((it) => {
    const isOfficial = it.sourceLabel === 'Blog Resmi Pi';
    const meta = [it.pubDate, it.desc].filter(Boolean).join(' — ');
    return {
      judul: it.title,
      kategori: isOfficial ? 'Resmi' : 'Berita',
      alasan: meta || `Berita terbaru dari ${it.sourceLabel}.`,
      sudut_konten: isOfficial ? 'edukasi' : 'cek_fakta',
      ringkasan_bahan: `${it.title}${it.desc ? `\n${it.desc}` : ''}`,
      sumber_label: it.sourceLabel,
      sumber_link: it.link || ''
    };
  });
}

function extractJsonObject(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  if (!cleaned) {
    return { ok: false, reason: 'respons teks kosong' };
  }

  try {
    return { ok: true, value: JSON.parse(cleaned) };
  } catch (err) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        return { ok: true, value: JSON.parse(cleaned.slice(start, end + 1)) };
      } catch (err2) {
        return { ok: false, reason: err2.message };
      }
    }
    return { ok: false, reason: err.message };
  }
}

async function callGeminiWithRetry({ apiKey, models, systemPrompt, userPrompt }) {
 let lastStatus = 500;
  let lastError = 'Tidak diketahui';
  const errorTrail = [];

  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx];
    const hasNextModel = mIdx < models.length - 1;
    const maxAttempts = hasNextModel ? 1 : 2;
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 14000);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
            generationConfig: {
              temperature: 0.5,
              maxOutputTokens: 8192,
              responseMimeType: 'application/json'
            }
          })
        });

        const data = await res.json().catch(() => ({}));
        if (res.ok) {
          return { ok: true, data, modelUsed: model };
        }

       const apiMsg = data?.error?.message || `HTTP ${res.status}`;
        lastStatus = res.status;
        lastError = apiMsg;
        errorTrail.push(`${model} (${res.status})`);

        const isTemporary = [500, 502, 503, 504].includes(res.status);
        const isQuota = res.status === 429;

        if (isTemporary && attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        if (hasNextModel && (isTemporary || isQuota || res.status === 404)) {
          break;
        }

        return { ok: false, status: res.status, error: apiMsg, modelUsed: model, errorTrail };
      } catch (err) {
        lastStatus = 504;
        lastError = err?.name === 'AbortError' ? 'timeout (>14 dtk)' : (err?.message || 'gagal fetch Gemini');
        errorTrail.push(`${model} (${lastStatus})`);
        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  }

 return { ok: false, status: lastStatus, error: lastError, errorTrail };
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Metode harus GET atau POST.' });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const primaryModel = (process.env.GEMINI_MODEL || '').trim().replace(/^models\//, '');
  const fallbackModel = (process.env.GEMINI_FALLBACK_MODEL || '').trim().replace(/^models\//, '');
  const models = [...new Set([primaryModel, fallbackModel].filter(Boolean))];

  if (!apiKey || models.length === 0) {
    return res.status(500).json({ error: 'GEMINI_API_KEY atau GEMINI_MODEL belum dipasang di Vercel.' });
  }

 const feeds = [
    { url: 'https://minepi.com/blog/feed/', label: 'Blog Resmi Pi', max: 4 },
    { url: 'https://news.google.com/rss/search?q=Pi+Network&hl=id&gl=ID&ceid=ID:id', label: 'Google News ID', max: 4 },
    { url: 'https://news.google.com/rss/search?q=Pi+Network&hl=en-US&gl=US&ceid=US:en', label: 'Google News Global', max: 4 }
  ];

  const settled = await Promise.allSettled(
    feeds.map((f) => fetchRss(f.url, f.label, f.max))
  );

  const rawItems = [];
  const diags = [];

  for (const s of settled) {
    if (s.status === 'fulfilled') {
      rawItems.push(...s.value.items);
      diags.push(s.value.diag);
    } else {
      diags.push(`Fetch gagal: ${s.reason?.message || 'tidak diketahui'}`);
    }
  }

  const seenTitles = new Set();
  const items = [];
  for (const item of rawItems) {
    const key = item.title.toLowerCase();
    if (!seenTitles.has(key)) {
      seenTitles.add(key);
      items.push(item);
    }
  }

  if (items.length === 0) {
    return res.status(502).json({
      error: `Sumber RSS Pi Network belum bisa dibaca dari Vercel.\n\nDetail tiap sumber:\n- ${diags.join('\n- ')}\n\nSementara ini kamu tetap bisa tempel teks postingan/berita secara manual di kolom input.`
    });
  }

  const allowedLinks = new Set(items.map((i) => i.link).filter(Boolean));
  const allowedAngles = new Set(['cek_fakta', 'edukasi', 'tutorial']);
  const listText = items
    .slice(0, 12)
    .map((it, idx) => `${idx + 1}. [${it.sourceLabel}] ${it.title}${it.pubDate ? ` (${it.pubDate})` : ''}\n   Ringkasan: ${it.desc || '-'}\n   Link: ${it.link || '-'}`)
    .join('\n');

  const systemPrompt = `Kamu adalah kurator ide konten video pendek Pi Network berbahasa Indonesia.
Dari daftar berita RSS di bawah, pilih TEPAT 3 ide paling potensial untuk video 1 menit FB Pro & Reels.
Aturan wajib:
1. Jawab HANYA JSON valid sesuai skema.
2. Gunakan hanya fakta dari daftar berita yang diberikan — jangan mengarang berita baru.
3. Beri label kategori yang jujur: "Resmi" jika berasal dari Blog Resmi Pi, "Berita" jika media berita umum, atau "Perlu Verifikasi" jika bernada rumor/spekulasi harga.
4. Salin sumber_link PERSIS dari daftar di bawah jika ada, atau kosongkan "".`;

  const userPrompt = `Daftar sumber RSS terbaru:\n${listText}\n\nFormat JSON:\n{
  "ringkasan_sumber": "catatan singkat jumlah berita yang dianalisis",
  "ide": [
    {
      "judul": "judul ide video yang menarik (maks 12 kata)",
      "kategori": "Resmi | Berita | Perlu Verifikasi",
      "alasan": "kenapa menarik dibahas hari ini (1-2 kalimat)",
      "sudut_konten": "cek_fakta | edukasi | tutorial",
      "ringkasan_bahan": "bahan 2-4 kalimat siap ditempel ke form generator naskah",
      "sumber_label": "label sumber",
      "sumber_link": "URL persis dari daftar atau kosong"
    }
  ]
}`;

  const aiResult = await callGeminiWithRetry({ apiKey, models, systemPrompt, userPrompt });

if (!aiResult.ok) {
    res.setHeader('Cache-Control', 'no-store');
    const modelNote = Array.isArray(aiResult.errorTrail) && aiResult.errorTrail.length > 0
      ? aiResult.errorTrail.join(' -> ')
      : `${aiResult.modelUsed || 'model tidak diketahui'} (${aiResult.status})`;
    if ([429, 500, 502, 503, 504].includes(aiResult.status)) {
      return res.status(200).json({
        ok: true,
        ringkasan_sumber: `Gemini sedang sibuk [${modelNote}] — menampilkan 3 judul RSS terbaru langsung (${items.length} berita terpindai). Coba lagi sebentar untuk kurasi AI:`,
        ide: buildRawRssFallback(items)
      });
    }
    return res.status(aiResult.status).json({
      error: `Gagal meracik ide [${modelNote}]: ${aiResult.error}`
    });
  }
  
  const candidate = aiResult.data?.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  const rawText = parts
    .filter((p) => !p.thought && typeof p.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
  const finishReason = candidate?.finishReason || aiResult.data?.promptFeedback?.blockReason || 'UNKNOWN';
  const thoughtsTokens = aiResult.data?.usageMetadata?.thoughtsTokenCount;
  const extracted = extractJsonObject(rawText);

  if (!extracted.ok || !Array.isArray(extracted.value?.ide) || extracted.value.ide.length === 0) {
    res.setHeader('Cache-Control', 'no-store');
    const detail = [
      `finish=${finishReason}`,
      `panjang=${rawText.length}`,
      typeof thoughtsTokens === 'number' ? `thoughtTokens=${thoughtsTokens}` : null,
      extracted.ok ? 'ide=kosong' : `parse=${extracted.reason}`
    ].filter(Boolean).join(', ');

    return res.status(200).json({
      ok: true,
      ringkasan_sumber: `Respons ${aiResult.modelUsed} belum bisa dirangkai jadi JSON (${detail}) — menampilkan 3 judul RSS terbaru langsung:`,
      ide: buildRawRssFallback(items)
    });
  }

  const curated = extracted.value.ide.slice(0, 3).map((item) => {
    const rawAngle = String(item?.sudut_konten || '').trim();
    return {
      judul: String(item?.judul || 'Ide Pi Network'),
      kategori: String(item?.kategori || 'Berita'),
      alasan: String(item?.alasan || ''),
      sudut_konten: allowedAngles.has(rawAngle) ? rawAngle : 'edukasi',
      ringkasan_bahan: String(item?.ringkasan_bahan || item?.judul || ''),
      sumber_label: String(item?.sumber_label || ''),
      sumber_link: allowedLinks.has(item?.sumber_link) ? item.sumber_link : ''
    };
  });

  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=900');
  }

  return res.status(200).json({
    ok: true,
    ringkasan_sumber: extracted.value.ringkasan_sumber || `${items.length} judul berhasil dipindai (${aiResult.modelUsed})`,
    ide: curated
  });
}
