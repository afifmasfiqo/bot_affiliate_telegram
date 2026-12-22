function decodeEntities(str) {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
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
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function stripTags(str) {
  return decodeEntities(str)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(xmlBlock, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i');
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
    const pubDate = stripTags(extractTag(block, 'pubDate') || extractTag(block, 'updated') || extractTag(block, 'published'));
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
  const timeout = setTimeout(() => controller.abort(), 6500);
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
      ? 'timeout (>6,5 dtk)'
      : `${err?.name || 'Error'}: ${err?.message || 'gagal fetch'}`;
    return { items: [], diag: `${sourceLabel}: ${reason}` };
  } finally {
    clearTimeout(timeout);
  }
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Metode harus GET atau POST.' });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const model = (process.env.GEMINI_MODEL || '').trim().replace(/^models\//, '');

  if (!apiKey || !model) {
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

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const geminiRes = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 2048,
          responseMimeType: 'application/json'
        }
      })
    });

    const data = await geminiRes.json().catch(() => ({}));
    if (!geminiRes.ok) {
      const apiMsg = data?.error?.message || `HTTP ${geminiRes.status}`;
      return res.status(geminiRes.status).json({
        error: `Gagal meracik ide (${geminiRes.status}): ${apiMsg}`
      });
    }

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const rawText = parts
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('')
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();

    const parsed = JSON.parse(rawText);
    const curated = Array.isArray(parsed.ide)
      ? parsed.ide.slice(0, 3).map((item) => ({
          ...item,
          sumber_link: allowedLinks.has(item.sumber_link) ? item.sumber_link : ''
        }))
      : [];

    if (req.method === 'GET') {
      res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=900');
    }

    return res.status(200).json({
      ok: true,
      ringkasan_sumber: parsed.ringkasan_sumber || `${items.length} judul berhasil dipindai`,
      ide: curated
    });
  } catch (err) {
    return res.status(500).json({
      error: `Gagal memproses radar ide: ${err?.message || 'Format respons tidak sesuai.'}`
    });
  }
}
