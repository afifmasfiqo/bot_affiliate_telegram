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
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { ok: true, value: parsed };
    }
    return { ok: false, reason: 'hasil JSON bukan objek' };
  } catch (err) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try {
        const sliced = JSON.parse(cleaned.slice(start, end + 1));
        if (sliced && typeof sliced === 'object' && !Array.isArray(sliced)) {
          return { ok: true, value: sliced };
        }
      } catch (err2) {
        return { ok: false, reason: err2.message };
      }
    }
    return { ok: false, reason: err.message };
  }
}

async function callGeminiForJson({ apiKey, models, systemPrompt, userPrompt }) {
  let lastStatus = 500;
  let lastError = 'Tidak diketahui';
  let lastModel = models[0] || '';
  let fallbackRaw = '';
  let fallbackWarn = '';
  const errorTrail = [];

  for (let mIdx = 0; mIdx < models.length; mIdx++) {
    const model = models[mIdx];
    const hasNextModel = mIdx < models.length - 1;
    const maxAttempts = hasNextModel ? 1 : 2;
   const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 18000);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: JSON.stringify({
            systemInstruction: {
              parts: [{ text: systemPrompt }]
            },
            contents: [
              {
                role: 'user',
                parts: [{ text: userPrompt }]
              }
            ],
            generationConfig: {
              temperature: 0.7,
              maxOutputTokens: 8192,
              responseMimeType: 'application/json'
            }
          })
        });

        const data = await res.json().catch(() => ({}));

       if (!res.ok) {
          const apiMsg = data?.error?.message || `HTTP ${res.status}`;
          lastStatus = res.status;
          lastError = apiMsg;
          lastModel = model;
          errorTrail.push(`${model} (coba ${attempt + 1}, ${res.status}): ${apiMsg}`);

          const isTemporary = [500, 502, 503, 504].includes(res.status);
          const isQuota = res.status === 429;

         if (isTemporary && attempt < maxAttempts - 1) {
            await new Promise((r) => setTimeout(r, 2500));
            continue;
          }
          if (hasNextModel && (isTemporary || isQuota || res.status === 404)) {
            break;
          }

          if (fallbackRaw) {
            return { ok: true, raw: fallbackRaw, warning: fallbackWarn, modelUsed: lastModel };
          }
          return { ok: false, status: res.status, error: apiMsg, modelUsed: model, errorTrail };
        }

        const candidate = data?.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        const rawText = parts
          .filter((p) => !p.thought && typeof p.text === 'string')
          .map((p) => p.text)
          .join('')
          .trim();
        const finishReason = candidate?.finishReason || data?.promptFeedback?.blockReason || 'UNKNOWN';
        const thoughtsTokens = data?.usageMetadata?.thoughtsTokenCount;
        const extracted = extractJsonObject(rawText);

        if (extracted.ok) {
          return { ok: true, result: extracted.value, modelUsed: model };
        }

        const diag = [
          `model=${model}`,
          `finish=${finishReason}`,
          `panjang=${rawText.length}`,
          typeof thoughtsTokens === 'number' ? `thoughtTokens=${thoughtsTokens}` : null,
          `parse=${extracted.reason}`
        ].filter(Boolean).join(', ');

        if (rawText && !fallbackRaw) {
          fallbackRaw = rawText;
          fallbackWarn = `Output AI belum berbentuk JSON rapi (${diag}), ditampilkan sebagai teks mentah.`;
        }

       lastStatus = 502;
        lastError = `Respons kosong atau JSON tidak valid (${diag})`;
        lastModel = model;
        errorTrail.push(`${model} (coba ${attempt + 1}, 502): Respons kosong/JSON tidak valid [${diag}]`);
        
        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
        if (hasNextModel) {
          break;
        }
     } catch (err) {
        lastStatus = 504;
        lastError = err?.name === 'AbortError'
          ? 'timeout (>18 dtk)'
          : (err?.message || 'gagal fetch Gemini');
        lastModel = model;
        errorTrail.push(`${model} (coba ${attempt + 1}, 504): ${lastError}`);

        if (attempt < maxAttempts - 1) {
          await new Promise((r) => setTimeout(r, 800));
          continue;
        }
      } finally {
        clearTimeout(timeout);
      }
    }
  }

  if (fallbackRaw) {
    return { ok: true, raw: fallbackRaw, warning: fallbackWarn, modelUsed: lastModel };
  }

 return { ok: false, status: lastStatus, error: lastError, modelUsed: lastModel, errorTrail };
}

export default async function handler(req, res) {
  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Metode harus POST.' });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const primaryModel = (process.env.GEMINI_MODEL || '').trim().replace(/^models\//, '');
  const fallbackModel = (process.env.GEMINI_FALLBACK_MODEL || '').trim().replace(/^models\//, '');
  const models = [...new Set([primaryModel, fallbackModel].filter(Boolean))];

  if (!apiKey) {
    return res.status(500).json({ error: 'GEMINI_API_KEY belum dipasang di Vercel Environment Variables.' });
  }
  if (models.length === 0) {
    return res.status(500).json({ error: 'GEMINI_MODEL belum dipasang di Vercel Environment Variables.' });
  }

  let body;
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
  } catch {
    return res.status(400).json({ error: 'Format data permintaan tidak valid.' });
  }

  const mode = body.mode === 'pi' ? 'pi' : 'shopee';
  const input = String(body.input || '').trim().slice(0, 6000);

  if (!input) {
    return res.status(400).json({
      error: mode === 'pi'
        ? 'Tempel teks berita, postingan, atau pilih ide Pi Network terlebih dahulu.'
        : 'Isi detail produk & keunggulannya terlebih dahulu.'
    });
  }

  let systemPrompt = '';
  let userPrompt = '';

  if (mode === 'shopee') {
    const pricePromo = String(body.pricePromo || '').trim().slice(0, 200);
    const affiliateLink = String(body.affiliateLink || '').trim().slice(0, 500);
    const duration = body.duration === '20' ? '20' : '60';
    const toneMap = {
      review: 'Santai, natural, jujur seperti rekomendasi kreator harian (hindari klaim testimoni pribadi palsu seperti "rahasia kulit aku").',
      promo: 'Cepat, persuasif, fokus promo dan alasan segera cek keranjang oranye tanpa terdengar berlebihan.',
      edukasi: 'Masalah -> solusi -> penjelasan manfaat singkat -> ajakan cek produk.'
    };
    const toneText = toneMap[body.tone] || toneMap.review;

    const segmentInstruction = duration === '20'
      ? 'Buat TEPAT 2 segmen (Shot 1: 00:00-00:10 presenter/hook; Shot 2: 00:10-00:20 detail & manfaat produk).'
      : 'Buat TEPAT 6 segmen berdurasi masing-masing ~10 detik (00:00-00:10 Hook, 00:10-00:20 Masalah, 00:20-00:30 Kenalkan Produk, 00:30-00:40 Keunggulan/Detail, 00:40-00:50 Cocok untuk Siapa/Perbandingan, 00:50-01:00 CTA).';

    systemPrompt = `Kamu adalah asisten produksi konten video vertikal (9:16) Shopee Affiliate & FB Pro berbahasa Indonesia.
Aturan wajib:
1. Jawab HANYA dalam format JSON valid sesuai skema yang diminta, tanpa teks tambahan di luar JSON.
2. Jangan mengarang angka harga, diskon, izin BPOM, klaim medis, atau spesifikasi yang tidak ditulis pengguna.
3. Hindari kalimat testimoni palsu dari presenter AI (gunakan sudut rekomendasi/informasi produk).
4. Batasi prompt_gemini MAKSIMAL 2 klip video AI (Klip 1 Pembuka/Hook & Klip 2 Detail/Penggunaan). Wajib Bahasa Inggris, rasio 9:16 vertical, 4K photorealistic. Setiap prompt WAJIB:
   - Diawali pengunci referensi: "Strictly match the attached reference image(s)/video: preserve the exact product shape, color, material texture, proportions, height, and original markings/branding from the reference without altering, redesigning, or simplifying them."
   - Menampilkan latar & adegan nyata sesuai fungsi produk (HINDARI "clean neutral background" atau studio polos tanpa konteks), aksi fisik/penggunaan realistis, pencahayaan alami/sinematik, serta pergerakan kamera spesifik (misalnya slow low-angle push-in, smooth handheld pan, macro rack focus).
   - Menulis batasan akhir yang tidak merusak referensi: "no added watermarks, no extra third-party logos, no floating text overlays, no distorted generated text (preserve only original details from the reference)." JANGAN menulis "no logos" mentah agar detail/merek asli produk di gambar referensi tidak ikut hilang.
5. Maksimal 2 klip Gemini AI (pembuka & transisi/detail). Di catatan_rakit, arahkan agar sisa durasi diisi foto asli produk Shopee di CapCut supaya teks label 100% akurat dan export 100% bersih tanpa watermark untuk FB Pro.
6. caption_shopee WAJIB maksimal 140 karakter (termasuk spasi, emoji, tagar) dan mengajak klik keranjang oranye.
7. Pada caption_fb_ig dan komentar_pin_fb, JANGAN menulis kata "link resmi" atau mengklaim toko resmi/Official Store kecuali tertulis jelas oleh pengguna; gunakan frasa "link produk" atau "link Shopee".`;
    
    userPrompt = `Buatkan paket konten Shopee Affiliate dengan detail berikut:
- Produk & keunggulan: ${input}
- Harga/promo: ${pricePromo || '(tidak dicantumkan — jangan mengarang angka harga)'}
- Link afiliasi: ${affiliateLink || '(belum diisi — tulis placeholder [tempel link afiliasi] di komentar pin)'}
- Target durasi: ${duration === '20' ? '2-Shot Singkat (~20 detik)' : '1 Menit (60 detik)'}. ${segmentInstruction}
- Gaya bahasa: ${toneText}

Gunakan struktur JSON persis seperti ini:
{
  "hook_layar": "teks hook singkat 3 detik pertama untuk ditampilkan di layar",
  "catatan_rakit": "panduan singkat gabung klip Gemini AI + foto asli produk di CapCut dan pengingat export bersih tanpa watermark untuk FB Pro",
  "segmen_video": [
    {
      "waktu": "00:00 - 00:10",
      "bagian": "Hook",
      "visual": "arahan visual singkat (sebutkan pakai Klip Gemini AI atau Foto Asli Produk)",
      "vo": "kalimat voice-over natural Bahasa Indonesia"
    }
  ],
  "vo_lengkap": "gabungan seluruh naskah voice-over mengalir siap tempel ke TTS/CapCut",
 "prompt_gemini": [
    {
      "judul": "Klip 1 - Pembuka / Hook (9:16, 8-10 dtk)",
      "prompt": "Strictly match the attached reference image(s)/video (preserve exact shape, color, material, proportions, height, and original markings). Detailed English 9:16 vertical 4K photorealistic video prompt with real-world environment matching the product, physical action/motion, specific camera movement, realistic lighting, ending with: no added watermarks, no extra third-party logos, no floating text overlays, no distorted generated text (preserve only original details from the reference)."
    },
    {
      "judul": "Klip 2 - Detail / Penggunaan (9:16, 8-10 dtk)",
      "prompt": "Strictly match the attached reference image(s)/video (preserve exact texture, sole/construction details, color, and original markings). Detailed English 9:16 vertical 4K photorealistic close-up/action video prompt demonstrating real usage or key feature (e.g. water resistance, anti-slip grip, material flexibility), smooth macro camera movement, realistic depth of field, ending with: no added watermarks, no extra third-party logos, no floating text overlays, no distorted generated text (preserve only original details from the reference)."
    }
  ],
  "caption_shopee": "maksimal 140 karakter dengan emoji secukupnya, tagar singkat, dan CTA keranjang oranye",
  "caption_fb_ig": "caption lengkap menarik untuk Facebook Reels & Instagram Reels, ajakan komentar 'Ketik LINK', dan tepat 5 tagar global",
 "komentar_pin_fb": "teks pendek siap pin di komentar pertama FB Reels berisi tautan afiliasi (pakai frasa 'link produk' atau 'link Shopee', jangan tulis 'link resmi')"
}`;
  } else {
    const duration = body.duration === '30' ? '30' : '60';
    const angleMap = {
      cek_fakta: 'Cek Fakta vs Rumor — netral, kritis, pisahkan dengan jelas fakta yang tertulis vs rumor yang belum terbukti.',
      edukasi: 'Update & Edukasi — jelas, informatif, mudah dipahami pemula komunitas Pi Network.',
      tutorial: 'Tutorial Praktis / dApp / Pi Node — runtut langkah demi langkah tanpa istilah rumit.'
    };
    const angleText = angleMap[body.angle] || angleMap.cek_fakta;

    const segmentInstruction = duration === '30'
      ? 'Buat TEPAT 3 segmen berdurasi masing-masing ~10 detik (00:00-00:10 Hook, 00:10-00:20 Inti/Fakta, 00:20-00:30 Kesimpulan & CTA).'
      : 'Buat TEPAT 6 segmen berdurasi masing-masing ~10 detik (00:00-00:10 Hook, 00:10-00:20 Konteks Berita/Rumor, 00:20-00:30 Fakta Terkonfirmasi, 00:30-00:40 Hal yang Perlu Diwaspadai, 00:40-00:50 Dampak/Tips Praktis, 00:50-01:00 CTA Diskusi).';

    systemPrompt = `Kamu adalah asisten konten edukasi & berita Web3 (Pi Network) untuk FB Pro, Reels, dan video pendek vertikal.
Aturan wajib:
1. Jawab HANYA dalam format JSON valid sesuai skema yang diminta, tanpa teks tambahan di luar JSON.
2. Bersikap jujur dan netral: bedakan fakta resmi/data nyata dari bahan input vs rumor/spekulasi komunitas. Jangan pernah menjanjikan harga pasti, keuntungan finansial, atau membenarkan rumor tanpa bukti resmi.
3. Hindari klaim menyesatkan yang berisiko melanggar kebijakan monetisasi FB Pro.
4. Batasi prompt_gemini MAKSIMAL 2 klip video AI saja (Klip 1 Pembuka/Hook & Klip 2 B-Roll/Penutup) agar pas dengan kuota harian Gemini 2 video/hari. Wajib Bahasa Inggris, rasio 9:16 vertical, 4K photorealistic, dengan aturan visual:
   - Spesifik ke aktivitas nyata sesuai topik (HINDARI glowing network nodes, neon biru-ungu sci-fi, serta adegan stok kantor seperti "diverse group of young professionals collaborating").
   - Klip 1 dan Klip 2 WAJIB memakai lokasi/suasana dan pencahayaan yang senada agar sambungan di CapCut menyatu (misalnya sama-sama siang hari mendung di meja kafe minimalis atau ruang kerja rumah yang sama).
   - Hindari close-up lurus ke layar HP/laptop atau frasa "focusing on realistic UI details" agar tidak muncul teks rusak; gunakan sudut miring/over-the-shoulder dengan layar agak blur (soft focus).
   - Akhiri prompt dengan: "no added watermarks, no extra third-party logos, no floating text overlays, no distorted generated text." (Jangan tambahkan frasa "(preserve only original details from the reference)" kecuali prompt tersebut memang diawali instruksi gambar referensi.)
5. Pada segmen_video, gunakan "Klip Gemini AI" hanya untuk 2 segmen tersebut; segmen sisanya arahkan ke "Screenshot sumber asli / rekaman layar / gambar statis 9:16 + efek zoom/pan di CapCut" agar video tetap kredibel dan aman dari penalti konten AI berlebihan di FB Pro.
6. srt_draf harus berformat SRT standar yang valid dan sinkron dengan durasi segmen_video (format waktu: 00:00:00,000 --> 00:00:10,000).
7. deskripsi_bilingual berisi ringkasan Bahasa Indonesia dan Bahasa Inggris diikuti TEPAT 5 tagar global.
8. pinned_disclaimer WAJIB bilingual (1–2 kalimat Bahasa Indonesia + terjemahan Bahasa Inggris).`;
    
    userPrompt = `Buatkan paket konten video Pi Network dari bahan berikut:
- Bahan / teks sumber: ${input}
- Sudut pandang: ${angleText}
- Target durasi: ${duration === '30' ? 'Singkat (~30 detik)' : '1 Menit (60 detik)'}. ${segmentInstruction}

Gunakan struktur JSON persis seperti ini:
{
  "filter_fakta": {
    "status": "Resmi | Perlu Verifikasi | Rumor Komunitas | Edukasi Umum",
    "fakta_inti": "hal yang memang jelas tertulis atau bersifat edukasi dasar dari bahan input",
    "yang_perlu_hati_hati": "poin rumor, asumsi, atau klaim yang belum terverifikasi/tidak boleh dijanjikan"
  },
  "hook_layar": "teks hook singkat 3 detik pertama untuk ditampilkan di layar",
  "segmen_video": [
    {
      "waktu": "00:00 - 00:10",
      "bagian": "Hook",
      "visual": "arahan visual (klip Gemini AI / screenshot / rekaman layar)",
      "vo": "kalimat voice-over Bahasa Indonesia natural"
    }
  ],
  "vo_lengkap": "gabungan naskah voice-over utuh siap tempel ke TTS/CapCut",
  "srt_draf": "1\\n00:00:00,000 --> 00:00:10,000\\nBaris subtitle...\\n\\n2\\n...",
"prompt_gemini": [
    {
      "judul": "Klip 1 - Pembuka / Hook (9:16, 8-10 dtk)",
      "prompt": "Tulis langsung prompt Bahasa Inggris siap pakai (TANPA kalimat meta seperti 'Detailed English prompt' atau 'ending with:') yang diawali rasio 9:16 vertical 4K photorealistic, adegan & aksi nyata sesuai topik, sudut/gerakan kamera spesifik, pencahayaan alami, dan diakhiri pengaman tanpa watermark/teks rusak."
    },
    {
      "judul": "Klip 2 - B-Roll / Penutup (9:16, 8-10 dtk)",
      "prompt": "Tulis langsung prompt Bahasa Inggris siap pakai (TANPA kalimat meta seperti 'Detailed English prompt' atau 'ending with:') yang diawali rasio 9:16 vertical 4K photorealistic, pencahayaan senada dengan Klip 1, detail aksi nyata/ekspresi, gerakan kamera halus, dan diakhiri pengaman tanpa watermark/teks rusak."
    }
  ],
  "deskripsi_bilingual": "Paragraf Indonesia singkat + Paragraf Inggris singkat + tepat 5 tagar global",
  "pinned_disclaimer": "Teks komentar pin bilingual: 1-2 kalimat Bahasa Indonesia + 1-2 kalimat Bahasa Inggris (bukan nasihat keuangan & pengingat cek sumber resmi)",
  "ide_shopee_relevan": "1 saran produk Shopee Affiliate relevan (misalnya aksesori HP/PC/node) beserta alasan singkat jika ingin diselipkan"
}`;
  }

  const aiResult = await callGeminiForJson({ apiKey, models, systemPrompt, userPrompt });

 if (!aiResult.ok) {
    const trailText = Array.isArray(aiResult.errorTrail) && aiResult.errorTrail.length > 0
      ? `\n\nDetail per model:\n- ${aiResult.errorTrail.join('\n- ')}`
      : `\n\nDetail: ${aiResult.error}`;

    if (aiResult.status === 429) {
      return res.status(429).json({
        error: `Batas permintaan Gemini tercapai (429) pada model "${aiResult.modelUsed}". Tunggu 30–60 detik lalu coba lagi.${trailText}`
      });
    }
    if (aiResult.status === 400 || aiResult.status === 404) {
      return res.status(aiResult.status).json({
        error: `Gagal memanggil model "${aiResult.modelUsed}". Cek kembali GEMINI_API_KEY, GEMINI_MODEL, dan GEMINI_FALLBACK_MODEL di Vercel.${trailText}`
      });
    }
    if (aiResult.status === 502) {
      return res.status(502).json({
        error: `Gemini belum menghasilkan JSON lengkap pada model "${aiResult.modelUsed}". Coba ringkas input atau ulangi beberapa saat lagi.${trailText}`
      });
    }
    if (aiResult.status === 503 || aiResult.status === 504) {
      return res.status(aiResult.status).json({
        error: `Server Gemini sedang sibuk / timeout (${aiResult.status}) pada model "${aiResult.modelUsed}". Tunggu sebentar lalu coba lagi.${trailText}`
      });
    }
    return res.status(aiResult.status).json({
      error: `Error Gemini (${aiResult.status}) pada model "${aiResult.modelUsed}".${trailText}`
    });
  }
  
  if (aiResult.raw) {
    return res.status(200).json({
      ok: true,
      mode,
      raw: aiResult.raw,
      warning: aiResult.warning,
      modelUsed: aiResult.modelUsed
    });
  }

  const parsed = aiResult.result;
  if (mode === 'pi' && typeof parsed.srt_draf === 'string') {
    parsed.srt_draf = parsed.srt_draf.replace(/\\n/g, '\n');
  }

  return res.status(200).json({
    ok: true,
    mode,
    result: parsed,
    modelUsed: aiResult.modelUsed
  });
}
