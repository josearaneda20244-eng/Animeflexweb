import { ANIME, META } from "@consumet/extensions";
import { createDecipheriv } from "crypto";
import { getJkAnimeWatch } from "../lib/jkanime.js";
import { getAnimeflexStream, ENGINE_HOP_HEADER, providerStability, recordProviderPlayback, getProviderHealthSnapshot, PROVIDER_NAMES, extractMp4UploadDirectUrl, extractOkRuDirectStreams, extractLuluvidDirectHls } from "../lib/spanishStreamEngine.js";
import { Readable } from "stream";
import { probeProviders, relayConfig, getScrapeRouteStats } from "../lib/scrapeRelay.js";
import { Router, type IRouter, type Request, type Response, type NextFunction } from "express";
import jwt from "jsonwebtoken";
import pool from "../db.js";

const JWT_SECRET = (process.env.JWT_SECRET || process.env.SESSION_SECRET)!;

// Helper function to get admin config from database
async function getAdminConfig(key: string, defaultValue: string = ""): Promise<string> {
  try {
    const { rows } = await pool.query(
      `SELECT value FROM admin_config WHERE key = $1`,
      [key]
    );
    return rows[0]?.value ?? defaultValue;
  } catch (err) {
    console.error(`Error getting admin config ${key}:`, err);
    return defaultValue;
  }
}

// Helper function to get daily limit as number
async function getDailyLimit(): Promise<number> {
  const limitStr = await getAdminConfig("daily_limit", "5");
  return parseInt(limitStr, 10) || 5;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

interface AuthReq extends Request { userId?: number; }

function optAuth(req: AuthReq, _res: Response, next: NextFunction) {
  const h = req.headers.authorization;
  if (h?.startsWith("Bearer ")) {
    try {
      const p = jwt.verify(h.slice(7), JWT_SECRET) as { userId: number };
      req.userId = p.userId;
    } catch {}
  }
  next();
}

const router: IRouter = Router();

let anilist: InstanceType<typeof META.Anilist>;
let animeKai: InstanceType<typeof ANIME.AnimeKai>;
let anilistWithKai: InstanceType<typeof META.Anilist>;
let hianime: InstanceType<typeof ANIME.Hianime>;
let animePahe: InstanceType<typeof ANIME.AnimePahe>;
let kickAssAnime: InstanceType<typeof ANIME.KickAssAnime>;

function getAnilist() {
  if (!anilist) anilist = new META.Anilist();
  return anilist;
}

function getAnimeKai() {
  if (!animeKai) animeKai = new ANIME.AnimeKai();
  return animeKai;
}

function getHianime() {
  if (!hianime) hianime = new ANIME.Hianime();
  return hianime;
}

function getAnimePahe() {
  if (!animePahe) animePahe = new ANIME.AnimePahe();
  return animePahe;
}

function getKickAssAnime() {
  if (!kickAssAnime) kickAssAnime = new ANIME.KickAssAnime();
  return kickAssAnime;
}

/**
 * AniList wrapper that uses AnimeKai as the streaming provider.
 * This leverages AniList's ID-to-AnimeKai mapping, giving us access to
 * AnimeKai's full library without unreliable title-based search.
 */
function getAnilistWithKai() {
  if (!anilistWithKai) anilistWithKai = new META.Anilist(new ANIME.AnimeKai());
  return anilistWithKai;
}

function titleVariants(title: string): string[] {
  const variants: string[] = [title];
  const specificSeasonIntent = hasSpecificSeasonIntent(title);
  const colonIdx = title.indexOf(":");
  if (specificSeasonIntent && colonIdx > 0) {
    const beforeColon = title.slice(0, colonIdx).trim();
    if (beforeColon && !variants.includes(beforeColon)) variants.push(beforeColon);
  }
  const noPunct = title.replace(/[!?]/g, "").trim();
  if (noPunct !== title && !variants.includes(noPunct)) variants.push(noPunct);
  if (specificSeasonIntent) return [...new Set(variants)];
  const noPart = title.replace(/[\s:,\-–]+Part\s+\d+\s*$/i, "").trim();
  if (noPart !== title) variants.push(noPart);
  const noSeason = title
    .replace(/[\s:,\-–]+(Season\s+\d+|\d+(st|nd|rd|th)\s+Season)\s*$/i, "")
    .trim();
  if (noSeason !== title && noSeason !== noPart) variants.push(noSeason);
  if (colonIdx > 0) {
    const beforeColon = title.slice(0, colonIdx).trim();
    if (!variants.includes(beforeColon)) variants.push(beforeColon);
  }
  const words3 = title.split(" ").slice(0, 3).join(" ");
  if (!variants.includes(words3) && words3.length > 3) variants.push(words3);
  const words4 = title.split(" ").slice(0, 4).join(" ");
  if (!variants.includes(words4) && words4.length > 3) variants.push(words4);
  const firstWord = title.split(/[\s:]/)[0].trim();
  if (firstWord.length >= 4 && !variants.includes(firstWord)) variants.push(firstWord);
  return [...new Set(variants)];
}

function normalizeComparableTitle(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const ORDINAL_WORDS: Record<string, number> = {
  first: 1,
  second: 2,
  third: 3,
  fourth: 4,
  fifth: 5,
  sixth: 6,
  seventh: 7,
  eighth: 8,
  ninth: 9,
  tenth: 10,
};

function extractSeasonNumber(title: string): number | null {
  const match =
    title.match(/\b(\d+)(?:st|nd|rd|th|ra|da|ta|ma|a|o)?\s+(?:season|temporada)\b/i) ??
    title.match(/\b(?:season|temporada)\s+(\d+)\b/i);
  if (match?.[1]) return parseInt(match[1], 10);
  const wordMatch = title.match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|primera|segunda|tercera|cuarta|quinta)\s+(?:season|temporada)\b/i);
  if (wordMatch?.[1]) {
    const sp: Record<string, number> = { primera: 1, segunda: 2, tercera: 3, cuarta: 4, quinta: 5 };
    const lower = wordMatch[1].toLowerCase();
    return ORDINAL_WORDS[lower] ?? sp[lower] ?? null;
  }
  const trailingNum = title.trim().match(/\s+([2-9])$/);
  if (trailingNum?.[1]) return parseInt(trailingNum[1], 10);
  const romanMatch = title.trim().match(/\s+(II|III|IV|V)(?:\b|:|$)/);
  if (romanMatch?.[1]) {
    const romanMap: Record<string, number> = { II: 2, III: 3, IV: 4, V: 5 };
    return romanMap[romanMatch[1]] ?? null;
  }
  return null;
}

function extractPartNumber(title: string): number | null {
  const m = title.match(/\b(?:part|parte|cour)\s+(\d+)\b/i) ?? title.match(/\b(\d+)(?:st|nd|rd|th|ra|da)\s+(?:part|parte|cour)\b/i);
  return m ? parseInt(m[1], 10) : null;
}

function hasSpecificSeasonIntent(title: string): boolean {
  return (
    (extractSeasonNumber(title) ?? 1) > 1 ||
    (extractPartNumber(title) ?? 1) > 1 ||
    /\bfinal\s+season\b|\bthe\s+final\b|\bkanketsu-hen\b/i.test(title) ||
    /\b(second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\s+year\b/i.test(title) ||
    /:\s*\S.+/.test(title)
  );
}

function getAllTitleTexts(title: unknown): string[] {
  if (!title) return [];
  if (typeof title === "string") return [title];
  const t = title as { english?: string; romaji?: string; userPreferred?: string; native?: string };
  return [t.english, t.romaji, t.userPreferred, t.native].filter((v): v is string => !!v);
}

function titleMatchesRequestedSeason(requestedTitle: string, candidateTitles: unknown): boolean {
  const requested = normalizeComparableTitle(requestedTitle);
  const candidates = getAllTitleTexts(candidateTitles);
  if (candidates.length === 0) return !hasSpecificSeasonIntent(requestedTitle);

  const requestedSeason = extractSeasonNumber(requestedTitle) ?? 1;
  const requestedPart = extractPartNumber(requestedTitle) ?? 1;
  const requestedFinal = /\bfinal\s+season\b|\bkanketsu-hen\b/i.test(requestedTitle);
  const requestedMovie = /\b(?:movie|film|pel[ií]cula|gekijouban)\b/i.test(requestedTitle);
  const requestedOva = /\b(?:ova|oad|specials?|especiales?)\b/i.test(requestedTitle);
  const colonSuffix = requestedTitle.includes(":")
    ? normalizeComparableTitle(requestedTitle.split(":").slice(1).join(" "))
    : "";
  const suffixTokens = colonSuffix.split(" ").filter((w) => w.length > 2);

  for (const candidateTitle of candidates) {
    const candidate = normalizeComparableTitle(candidateTitle);
    if (!candidate) continue;
    if (candidate === requested) return true;

    const candidateMovie = /\b(?:movie|film|pel[ií]cula|gekijouban)\b/i.test(candidateTitle);
    const candidateOva = /\b(?:ova|oad|specials?|especiales?)\b/i.test(candidateTitle);
    if (requestedMovie !== candidateMovie || requestedOva !== candidateOva) continue;

    const candidateSeason = extractSeasonNumber(candidateTitle) ?? 1;
    const candidatePart = extractPartNumber(candidateTitle) ?? 1;
    const candidateFinal = /\bfinal\s+season\b|\bkanketsu-hen\b/i.test(candidateTitle);

    if (candidatePart !== requestedPart) continue;
    if (candidateFinal !== requestedFinal) {
      const matchesLate = (candidateFinal && requestedSeason >= 4) || (requestedFinal && candidateSeason >= 4);
      if (!matchesLate) continue;
    } else if (candidateSeason !== requestedSeason) {
      continue;
    }

    if (hasSpecificSeasonIntent(requestedTitle)) {
      if (suffixTokens.length > 0) {
        const commonSuffixTokens = suffixTokens.filter((token) => candidate.includes(token)).length;
        const required = Math.min(3, Math.ceil(suffixTokens.length / 2));
        if (commonSuffixTokens < required && computeTitleSimilarity(candidate, requested) < 0.78) continue;
      }
      if (computeTitleSimilarity(candidate, requested) >= 0.5) return true;
      continue;
    }

    if (computeTitleSimilarity(candidate, requested) >= 0.65) return true;
  }

  return false;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";

function buildProxyHeaders(referer?: string): Record<string, string> {
  const headers: Record<string, string> = { "User-Agent": DEFAULT_UA };
  if (referer) {
    headers["Referer"] = referer;
    try {
      headers["Origin"] = new URL(referer).origin;
    } catch {
      headers["Origin"] = referer;
    }
  }
  return headers;
}

// Simple in-memory key cache (keys are small, 16 bytes each)
const keyCache = new Map<string, Buffer>();

async function fetchKey(keyUrl: string, referer?: string): Promise<Buffer> {
  const cacheKey = `${keyUrl}|${referer ?? ""}`;
  if (keyCache.has(cacheKey)) return keyCache.get(cacheKey)!;
  const resp = await fetch(keyUrl, { headers: buildProxyHeaders(referer) });
  if (!resp.ok) throw new Error(`Key fetch failed: ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  keyCache.set(keyUrl, buf);
  if (keyCache.size > 200) {
    const firstKey = keyCache.keys().next().value;
    if (firstKey) keyCache.delete(firstKey);
  }
  return buf;
}

function makeIV(seq: number): Buffer {
  const iv = Buffer.alloc(16, 0);
  iv.writeUInt32BE(seq, 12);
  return iv;
}

/**
 * HLS Proxy — serves m3u8 playlists and decrypts AES-128 segments on the fly.
 */
router.get("/anime/hls-proxy", async (req, res) => {
  const rawUrl = req.query.url as string;
  if (!rawUrl) {
    res.status(400).json({ error: "url is required" });
    return;
  }

  // Express ya decodifica la query; solo se decodifica otra vez si sigue codificada
  // (decodificar dos veces rompe tokens con %2B / %2F de algunos CDN).
  const safeDecode = (v: string) => (/^https?%3A/i.test(v) ? decodeURIComponent(v) : v);
  let targetUrl: string;
  try {
    targetUrl = safeDecode(rawUrl);
    new URL(targetUrl);
  } catch {
    res.status(400).json({ error: "Invalid url" });
    return;
  }
  res.set("Access-Control-Allow-Origin", "*");

  const rawKey = req.query.key as string | undefined;
  const seq = parseInt((req.query.seq as string) || "0", 10);

  const rawReferer = req.query.referer as string | undefined;
  let proxyReferer: string | undefined;
  try { proxyReferer = rawReferer ? safeDecode(rawReferer) : undefined; } catch { proxyReferer = rawReferer; }
  const proxyHeaders = buildProxyHeaders(proxyReferer);

  // Forward Range header so MP4 seeking works (browser sends Range for partial content)
  const rangeHeader = req.headers["range"];
  if (rangeHeader) proxyHeaders["Range"] = rangeHeader;

  try {
    // Si el CDN no responde en 20 s se corta: el reproductor pasa a otra fuente
    // en vez de quedarse "Cargando..." indefinidamente.
    const upstreamCtrl = new AbortController();
    const upstreamTimer = setTimeout(() => upstreamCtrl.abort(), 20_000);
    res.on("close", () => upstreamCtrl.abort());
    let upstream: Awaited<ReturnType<typeof fetch>>;
    try {
      upstream = await fetch(targetUrl, { headers: proxyHeaders, signal: upstreamCtrl.signal });
    } finally {
      clearTimeout(upstreamTimer);
    }
    if (!upstream.ok && upstream.status !== 206) {
      res.set("Cache-Control", "no-store");
      res.status(upstream.status).send(`Upstream error: ${upstream.status}`);
      return;
    }

    const contentType = upstream.headers.get("content-type") ?? "";
    const finalUrl = upstream.url || targetUrl;
    const isM3U8 =
      /\.m3u8(?:$|[?#])/i.test(targetUrl) || targetUrl.includes(".m3u8") ||
      contentType.includes("mpegurl") ||
      contentType.includes("x-mpegURL");

    res.set("Cache-Control", "public, max-age=300");

    if (isM3U8) {
      res.set("Content-Type", "application/vnd.apple.mpegurl");
      res.set("Cache-Control", "no-store");
      const text = await upstream.text();
      const resolve = (u: string) => { try { return new URL(u, finalUrl).href; } catch { return u; } };

      const clientBase = req.query.base as string | undefined;
      const selfBase = clientBase
        ? decodeURIComponent(clientBase)
        : (() => {
            const proto =
              (req.headers["x-forwarded-proto"] as string) ||
              req.protocol ||
              "https";
            const host =
              (req.headers["x-forwarded-host"] as string) ||
              req.headers.host ||
              "localhost";
            return `${proto}://${host}/api/anime/hls-proxy`;
          })();

      let currentKeyUrl = "";
      let mediaSeq = 0;
      let segCount = 0;

      const seqMatch = text.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/);
      if (seqMatch) mediaSeq = parseInt(seqMatch[1], 10);

      const rewritten = text
        .split("\n")
        .map((line) => {
          const trimmed = line.trim();
          if (trimmed === "") return line;

          if (trimmed.startsWith("#EXT-X-KEY")) {
            const uriMatch = trimmed.match(/URI="([^"]+)"/);
            const ivMatch = trimmed.match(/IV=(0x[0-9a-f]+)/i);
            const method = trimmed.match(/METHOD=([A-Z0-9-]+)/i)?.[1] ?? "";
            // Con IV explícito o un método que no sea AES-128 (o NONE), hls.js descifra:
            // se deja la etiqueta con la clave pasada por el proxy.
            if (uriMatch && (ivMatch || !/^AES-128$/i.test(method))) {
              const keyProxied = `${selfBase}?url=${encodeURIComponent(resolve(uriMatch[1]))}${proxyReferer ? `&referer=${encodeURIComponent(proxyReferer)}` : ""}`;
              return trimmed.replace(uriMatch[0], `URI="${keyProxied}"`);
            }
            currentKeyUrl = uriMatch ? resolve(uriMatch[1]) : "";
            return "";
          }

          if (trimmed.startsWith("#")) {
            // Pistas de audio/subtítulos, segmento de inicio (fMP4) e iframes también
            // deben pasar por el proxy, o el navegador las bloquea (CORS / Referer).
            return line.replace(/URI="([^"]+)"/g, (_m, u: string) => {
              let proxied = `${selfBase}?url=${encodeURIComponent(resolve(u))}`;
              if (proxyReferer) proxied += `&referer=${encodeURIComponent(proxyReferer)}`;
              return `URI="${proxied}"`;
            });
          }

          const absSegUrl = resolve(trimmed);
          const segSeq = mediaSeq + segCount;
          segCount++;

          let newUrl = `${selfBase}?url=${encodeURIComponent(absSegUrl)}&seq=${segSeq}`;
          if (proxyReferer) {
            newUrl += `&referer=${encodeURIComponent(proxyReferer)}`;
          }
          if (currentKeyUrl) {
            newUrl += `&key=${encodeURIComponent(currentKeyUrl)}`;
            newUrl += `&base=${encodeURIComponent(selfBase)}`;
          }
          return newUrl;
        })
        .join("\n");

      res.send(rewritten);
    } else if (rawKey) {
      const keyUrl = decodeURIComponent(rawKey);
      const [key, encryptedBuf] = await Promise.all([
        fetchKey(keyUrl, proxyReferer),
        upstream.arrayBuffer().then((b) => Buffer.from(b)),
      ]);

      const iv = makeIV(seq);
      try {
        const decipher = createDecipheriv("aes-128-cbc", key, iv);
        const decrypted = Buffer.concat([
          decipher.update(encryptedBuf),
          decipher.final(),
        ]);
        res.set("Content-Type", "video/MP2T");
        res.set("Content-Length", String(decrypted.length));
        res.send(decrypted);
      } catch {
        res.set("Content-Type", "video/MP2T");
        res.send(encryptedBuf);
      }
    } else {
      const cl = upstream.headers.get("content-length");
      const cr = upstream.headers.get("content-range");
      const ar = upstream.headers.get("accept-ranges");
      if (cl) res.set("Content-Length", cl);
      if (cr) res.set("Content-Range", cr);
      res.set("Accept-Ranges", ar ?? "bytes");
      // Force video/MP2T: CDNs disguise HLS segments with fake extensions (.gif, .png, etc.)
      // HLS.js rejects segments with wrong MIME types, causing silent playback failure
      const isMp4 = /\.mp4(?:$|[?#])/i.test(targetUrl) || contentType.includes("mp4");
      res.set("Content-Type", isMp4 ? "video/mp4" : "video/MP2T");
      res.status(upstream.status); // preserve 206 Partial Content for range requests
      const nodeStream = Readable.fromWeb(upstream.body as any);
      // Si el usuario cambia de episodio o adelanta, la conexión se corta a mitad
      // del segmento. Sin este manejo el error del stream tumbaba la API completa.
      nodeStream.on("error", () => {
        if (!res.writableEnded) res.destroy();
      });
      res.on("close", () => nodeStream.destroy());
      nodeStream.pipe(res);
    }
  } catch (err) {
    if (!res.headersSent) {
      res.set("Cache-Control", "no-store");
      res.status(504).json({ error: "Proxy failed" });
    }
  }
});

/**
 * Embedded HLS player page.
 */
router.get("/anime/player-embed", (req, res) => {
  const rawM3u8 = req.query.m3u8 as string;
  if (!rawM3u8) {
    res.status(400).send("m3u8 param required");
    return;
  }

  let m3u8Url: string;
  try {
    m3u8Url = decodeURIComponent(rawM3u8);
  } catch {
    res.status(400).send("Invalid m3u8 param");
    return;
  }

  const title = (req.query.title as string | undefined) ?? "AnimeFLEX";

  res.set("Content-Type", "text/html; charset=utf-8");
  res.set("Access-Control-Allow-Origin", "*");
  res.set("X-Frame-Options", "ALLOWALL");
  res.set("Cache-Control", "no-cache");

  res.send(`<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1"/>
  <title>${escapeHtml(title)}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; height: 100%; background: #000; overflow: hidden; user-select: none; }
    #wrap { position: relative; width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }
    video { width: 100%; height: 100%; object-fit: contain; outline: none; }
    #overlay {
      position: absolute; inset: 0;
      display: flex; flex-direction: column;
      align-items: center; justify-content: center;
      gap: 14px; color: #fff; font-family: system-ui, sans-serif;
      font-size: 14px; text-align: center; padding: 24px;
      pointer-events: none;
      transition: opacity .3s;
      background: rgba(0,0,0,0.7);
    }
    #overlay.hidden { opacity: 0; pointer-events: none; }
    .spinner {
      width: 48px; height: 48px;
      border: 3px solid rgba(255,255,255,.15);
      border-top-color: #7c3aed;
      border-radius: 50%;
      animation: spin .7s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    #loadMsg { color: rgba(255,255,255,0.7); font-size: 13px; }
    #errIcon { font-size: 36px; }
    #errMsg { color: #f87171; font-weight: 600; font-size: 15px; }
    #retryBtn {
      display: none; pointer-events: all;
      background: #7c3aed; color: #fff; border: none;
      padding: 10px 28px; border-radius: 10px;
      cursor: pointer; font-size: 14px; font-weight: 700;
      transition: background .15s;
    }
    #retryBtn:hover { background: #6d28d9; }
    #skipFb {
      position: absolute; top: 50%; left: 50%; transform: translate(-50%,-50%);
      background: rgba(0,0,0,.55); color: #fff;
      font-family: system-ui, sans-serif; font-size: 15px; font-weight: 700;
      padding: 10px 22px; border-radius: 24px;
      opacity: 0; transition: opacity .2s; pointer-events: none;
      white-space: nowrap;
    }
    #skipFb.show { opacity: 1; }
  </style>
</head>
<body>
<div id="wrap">
  <video id="v" controls playsinline></video>
  <div id="skipFb" aria-hidden="true"></div>
  <div id="overlay">
    <div class="spinner" id="spinner"></div>
    <span id="loadMsg">Cargando episodio...</span>
    <span id="errIcon" style="display:none">⚠️</span>
    <span id="errMsg"></span>
    <button id="retryBtn" onclick="load()">Reintentar</button>
  </div>
</div>
<script src="https://cdn.jsdelivr.net/npm/hls.js@1.5.18/dist/hls.min.js"></script>
<script>
  const SRC = ${JSON.stringify(m3u8Url)};
  const video = document.getElementById('v');
  const overlay = document.getElementById('overlay');
  const spinner = document.getElementById('spinner');
  const loadMsg = document.getElementById('loadMsg');
  const errIcon = document.getElementById('errIcon');
  const errMsg = document.getElementById('errMsg');
  const retryBtn = document.getElementById('retryBtn');
  const skipFb = document.getElementById('skipFb');
  let hls;
  let skipTimer;

  window.addEventListener('keydown', function(e) {
    const nav = ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Backspace'];
    if (nav.includes(e.key)) {
      e.stopPropagation();
      if (!video.paused || video.currentTime > 0) {
        if (e.key === 'ArrowRight') { video.currentTime = Math.min(video.duration || 0, video.currentTime + 10); showSkip('+10s'); }
        if (e.key === 'ArrowLeft')  { video.currentTime = Math.max(0, video.currentTime - 10); showSkip('-10s'); }
        if (e.key === 'ArrowUp')    { video.volume = Math.min(1, video.volume + 0.1); }
        if (e.key === 'ArrowDown')  { video.volume = Math.max(0, video.volume - 0.1); }
        if (e.key !== 'Backspace') e.preventDefault();
      }
    }
    if (e.key === ' ') {
      e.preventDefault();
      video.paused ? video.play() : video.pause();
    }
  }, true);

  function showSkip(text) {
    skipFb.textContent = text;
    skipFb.classList.add('show');
    clearTimeout(skipTimer);
    skipTimer = setTimeout(() => skipFb.classList.remove('show'), 800);
  }

  function showError(text) {
    spinner.style.display = 'none';
    loadMsg.style.display = 'none';
    errIcon.style.display = '';
    errMsg.textContent = text;
    retryBtn.style.display = 'inline-block';
  }

  function hideOverlay() {
    overlay.classList.add('hidden');
  }

  function load() {
    errMsg.textContent = '';
    errIcon.style.display = 'none';
    retryBtn.style.display = 'none';
    spinner.style.display = '';
    loadMsg.style.display = '';
    loadMsg.textContent = 'Cargando episodio...';
    overlay.classList.remove('hidden');

    if (hls) { hls.destroy(); hls = null; }

    if (Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 60,
        maxMaxBufferLength: 180,
        startLevel: -1,
        abrEwmaDefaultEstimate: 1500000,
        fragLoadingTimeOut: 30000,
        manifestLoadingTimeOut: 30000,
      });
      hls.loadSource(SRC);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        hideOverlay();
        video.play().catch(() => {});
      });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) {
          switch (data.type) {
            case Hls.ErrorTypes.NETWORK_ERROR:
              hls.startLoad();
              break;
            case Hls.ErrorTypes.MEDIA_ERROR:
              hls.recoverMediaError();
              break;
            default:
              showError('Error al reproducir. Intenta de nuevo.');
              break;
          }
        }
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = SRC;
      video.addEventListener('loadedmetadata', () => {
        hideOverlay();
        video.play().catch(() => {});
      }, { once: true });
    } else {
      showError('Tu navegador no soporta reproducción HLS.');
    }
  }

  document.addEventListener('click', () => window.focus(), { once: true });
  window.focus();
  load();
</script>
</body>
</html>`);
});

// Only show proper anime formats — exclude manga, novels and other non-anime
const ANIME_FORMATS = ["TV", "MOVIE", "OVA", "ONA", "SPECIAL", "MUSIC"];

function isAnimeFormat(type: string | undefined | null): boolean {
  if (!type) return true; // unknown → allow through
  return ANIME_FORMATS.includes(type.toUpperCase());
}

// ── Stale-while-revalidate cache for slow AniList endpoints ──
// Avoids users waiting 10-40s for trending/popular/recent on cold requests.
type CacheEntry<T> = { data: T; expires: number; refreshing: boolean };
const swrCache = new Map<string, CacheEntry<any>>();
const SWR_TTL_MS = 5 * 60 * 1000; // 5 min fresh window

async function serveSwr<T>(
  cacheKey: string,
  loader: () => Promise<T>,
  res: any,
  log: any,
  errorLabel: string
) {
  const now = Date.now();
  const cached = swrCache.get(cacheKey);

  // Allow CDN/browser to cache too: fresh for 5 min, can serve stale for an hour while revalidating.
  res.set("Cache-Control", "public, max-age=300, s-maxage=300, stale-while-revalidate=3600");

  // Hit (fresh): instant response
  if (cached && cached.expires > now) {
    res.json(cached.data);
    return;
  }

  // Stale hit: respond instantly with stale data, refresh in background
  if (cached) {
    res.json(cached.data);
    if (!cached.refreshing) {
      cached.refreshing = true;
      loader()
        .then((fresh) => {
          swrCache.set(cacheKey, { data: fresh, expires: Date.now() + SWR_TTL_MS, refreshing: false });
        })
        .catch((err) => {
          log.warn({ err, cacheKey }, `${errorLabel} (background refresh failed, keeping stale cache)`);
          cached.refreshing = false;
          // Extend stale TTL a bit so we don't hammer the upstream
          cached.expires = Date.now() + 30 * 1000;
        });
    }
    return;
  }

  // Cold: must wait for upstream
  try {
    const fresh = await loader();
    swrCache.set(cacheKey, { data: fresh, expires: now + SWR_TTL_MS, refreshing: false });
    res.json(fresh);
  } catch (err) {
    log.error({ err }, errorLabel);
    res.status(500).json({ error: errorLabel });
  }
}

async function loadTrending() {
  const data = await getAnilist().fetchTrendingAnime(1, 28);
  const results = (data.results || []).filter((a: any) => isAnimeFormat(a.type));
  return { currentPage: data.currentPage, hasNextPage: data.hasNextPage, results };
}

async function loadPopular() {
  const data = await getAnilist().fetchPopularAnime(1, 28);
  const results = (data.results || []).filter((a: any) => isAnimeFormat(a.type));
  return { currentPage: data.currentPage, hasNextPage: data.hasNextPage, results };
}

async function loadRecent() {
  const now = Math.floor(Date.now() / 1000);
  const weekAgo = now - 7 * 24 * 60 * 60;
  const gqlResp = await fetch("https://graphql.anilist.co", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query: `query($from:Int,$to:Int){Page(page:1,perPage:28){airingSchedules(airingAt_greater:$from,airingAt_lesser:$to,sort:[TIME_DESC]){episode airingAt media{id title{romaji english userPreferred}coverImage{extraLarge large}format status episodes averageScore genres type}}}}`,
      variables: { from: weekAgo, to: now },
    }),
  });
  if (!gqlResp.ok) throw new Error("AniList " + gqlResp.status);
  const gql: any = await gqlResp.json();
  const schedules: any[] = gql.data?.Page?.airingSchedules ?? [];
  const seen = new Set<string>();
  const results: any[] = [];
  for (const s of schedules) {
    const m = s.media;
    if (!m || seen.has(String(m.id))) continue;
    seen.add(String(m.id));
    results.push({
      id: String(m.id),
      title: m.title,
      image: m.coverImage?.extraLarge ?? m.coverImage?.large ?? "",
      currentEpisode: s.episode,
      type: m.format ?? m.type ?? "TV",
      status: m.status ?? "",
      totalEpisodes: m.episodes ?? 0,
      rating: m.averageScore ?? 0,
      genres: m.genres ?? [],
    });
  }
  return { currentPage: 1, hasNextPage: false, results };
}

// Pre-warm cache at module load so the very first user request is instant.
// We do this lazily (no top-level await) to avoid blocking server startup.
function prewarm() {
  loadTrending()
    .then((d) => swrCache.set("trending", { data: d, expires: Date.now() + SWR_TTL_MS, refreshing: false }))
    .catch(() => {});
  loadPopular()
    .then((d) => swrCache.set("popular", { data: d, expires: Date.now() + SWR_TTL_MS, refreshing: false }))
    .catch(() => {});
  loadRecent()
    .then((d) => swrCache.set("recent", { data: d, expires: Date.now() + SWR_TTL_MS, refreshing: false }))
    .catch(() => {});
}
prewarm();

router.get("/anime/trending", async (req, res) => {
  await serveSwr("trending", loadTrending, res, req.log, "Failed to fetch trending anime");
});

router.get("/anime/popular", async (req, res) => {
  await serveSwr("popular", loadPopular, res, req.log, "Failed to fetch popular anime");
});

router.get("/anime/recent", async (req, res) => {
  await serveSwr("recent", loadRecent, res, req.log, "Failed to fetch recent episodes");
});

router.get("/anime/search", async (req, res) => {
  const query = req.query.q as string;
  const page = Number(req.query.page) || 1;
  if (!query) {
    res.status(400).json({ error: "Query param 'q' is required" });
    return;
  }
  try {
    const data = await getAnilist().search(query, page, 24);
    const results = (data.results || []).filter((a: any) => isAnimeFormat(a.type));
    res.json({ currentPage: data.currentPage, hasNextPage: data.hasNextPage, results });
  } catch (err) {
    req.log.error({ err }, "Failed to search anime");
    res.status(500).json({ error: "Failed to search anime" });
  }
});

/**
 * Fetch anime by Anilist format (MOVIE, OVA, ONA, SPECIAL), sorted by popularity.
 * Uses AniList GraphQL API directly for reliability.
 * GET /api/anime/by-format?format=MOVIE&page=1
 */
const byFormatCache = new Map<string, { data: unknown; expires: number }>();

// Cache for AniList anime info — prevents rate-limiting (AniList: 90 req/min)
const anilistInfoCache = new Map<string, { data: unknown; expires: number; stale: unknown }>();
const ANILIST_INFO_CACHE_TTL = 20 * 60 * 1000; // 20 minutes

const ANILIST_GQL = "https://graphql.anilist.co";

const ANILIST_INFO_FIELDS = `
  id idMal
  title { romaji english native userPreferred }
  description(asHtml: false)
  coverImage { extraLarge large medium color }
  bannerImage genres status format episodes duration season seasonYear
  averageScore popularity
  nextAiringEpisode { episode airingAt }
  studios(isMain: true) { nodes { name } }
  streamingEpisodes { title thumbnail url site }
  trailer { id site }
  characters(sort: [ROLE, RELEVANCE], perPage: 16) {
    edges { role node { id name { full } image { medium } } }
  }
  recommendations(sort: RATING_DESC, perPage: 10) {
    nodes {
      mediaRecommendation {
        id title { userPreferred english romaji }
        coverImage { large medium } averageScore format episodes
      }
    }
  }
  relations {
    edges {
      relationType
      node { id title { userPreferred } coverImage { medium } format episodes }
    }
  }
`;

/**
 * Query AniList GraphQL by numeric ID.
 * Retries on 429 (rate limit) with exponential backoff.
 */
async function queryAnilistById(numId: number, field: "idMal" | "id" = "id"): Promise<any | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const gql = `query ($id: Int) { Media(${field}: $id, type: ANIME) { ${ANILIST_INFO_FIELDS} } }`;
      const resp = await fetch(ANILIST_GQL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ query: gql, variables: { id: numId } }),
      });
      if (resp.status === 429) {
        const retryAfter = parseInt(resp.headers.get("retry-after") ?? "0", 10) || 0;
        const wait = Math.max(retryAfter * 1000, (attempt + 1) * 2000);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      if (!resp.ok) return null;
      const json = await resp.json() as { data?: { Media?: any }; errors?: unknown[] };
      if (json.errors?.length || !json.data?.Media) return null;
      return json.data.Media;
    } catch {
      if (attempt < 2) await new Promise(r => setTimeout(r, (attempt + 1) * 1000));
    }
  }
  return null;
}

async function anilistByFormat(format: string, page: number, perPage = 24) {
  const query = `
    query ($format: MediaFormat, $page: Int, $perPage: Int) {
      Page(page: $page, perPage: $perPage) {
        pageInfo { currentPage hasNextPage }
        media(type: ANIME, format: $format, sort: POPULARITY_DESC, isAdult: false) {
          id
          title { romaji english native userPreferred }
          coverImage { extraLarge large }
          averageScore
          format
          episodes
          status
          genres
        }
      }
    }
  `;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(ANILIST_GQL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables: { format, page, perPage } }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!resp.ok) throw new Error(`AniList GQL error ${resp.status}`);
    const json: any = await resp.json();
    if (json.errors?.length) throw new Error(json.errors[0].message);
    return json.data.Page;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

async function anilistByFormatFallback(format: string, page: number, perPage = 24) {
  // Fallback A: consumet's Anilist advancedSearch with format as 5th param
  const anilistMeta = getAnilist();
  const data: any = await (anilistMeta as any).advancedSearch(
    undefined,  // query
    "ANIME",    // type
    page,       // page
    perPage,    // perPage
    format      // format — 5th parameter
  );
  const results = ((data?.results) || []).map((m: any) => ({
    id: String(m.id),
    title: m.title ?? { romaji: String(m.title), english: String(m.title) },
    image: m.image ?? "",
    rating: m.rating ?? 0,
    type: m.type ?? format,
    totalEpisodes: m.totalEpisodes ?? 0,
    status: m.status ?? "",
    genres: m.genres ?? [],
  }));
  return {
    media: results,
    pageInfo: { currentPage: page, hasNextPage: data?.hasNextPage ?? false },
    _fromFallback: true,
  };
}

async function anilistByFormatDirect(format: string, page: number, perPage = 24) {
  // Fallback B: public Consumet REST API as last resort
  const url = `https://api.consumet.org/meta/anilist/advanced-search?type=ANIME&format=${format}&page=${page}&perPage=${perPage}&sort=%5B%22POPULARITY_DESC%22%5D`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const resp = await fetch(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    clearTimeout(timer);
    if (!resp.ok) throw new Error(`consumet.org API error ${resp.status}`);
    const json: any = await resp.json();
    const results = ((json?.results) || []).map((m: any) => ({
      id: String(m.id),
      title: m.title ?? {},
      image: m.image ?? "",
      rating: m.rating ?? 0,
      type: m.type ?? format,
      totalEpisodes: m.totalEpisodes ?? 0,
      status: m.status ?? "",
      genres: m.genres ?? [],
    }));
    return {
      media: results,
      pageInfo: { currentPage: page, hasNextPage: json?.hasNextPage ?? false },
      _fromFallback: true,
    };
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
}

router.get("/anime/by-format", async (req, res) => {
  const ALLOWED = ["MOVIE", "OVA", "ONA", "SPECIAL"];
  const format = ((req.query.format as string) || "MOVIE").toUpperCase();
  const page = Math.max(1, Number(req.query.page) || 1);
  if (!ALLOWED.includes(format)) {
    res.status(400).json({ error: `Invalid format. Use: ${ALLOWED.join(", ")}` });
    return;
  }
  const cacheKey = `${format}-${page}`;
  const cached = byFormatCache.get(cacheKey);
  if (cached && cached.expires > Date.now()) {
    res.json(cached.data);
    return;
  }
  try {
    let page_data: any;
    let usedFallback = false;

    // Attempt 1: direct AniList GraphQL
    try {
      page_data = await anilistByFormat(format, page);
    } catch (err1) {
      req.log.warn({ err1 }, "AniList GQL failed, trying consumet advancedSearch");
      // Attempt 2: consumet Anilist advancedSearch
      try {
        page_data = await anilistByFormatFallback(format, page);
        usedFallback = true;
      } catch (err2) {
        req.log.warn({ err2 }, "consumet advancedSearch failed, trying consumet.org REST API");
        // Attempt 3: public consumet.org REST API
        try {
          page_data = await anilistByFormatDirect(format, page);
          usedFallback = true;
        } catch (err3) {
          req.log.error({ err1, err2, err3 }, "All three methods failed for by-format");
          throw err1;
        }
      }
    }

    const rawItems: any[] = page_data.media || [];
    const results = usedFallback
      ? rawItems  // already normalized in fallback functions
      : rawItems.map((m: any) => ({
          id: String(m.id),
          title: m.title,
          image: m.coverImage?.extraLarge ?? m.coverImage?.large ?? "",
          rating: m.averageScore ?? 0,
          type: m.format ?? format,
          totalEpisodes: m.episodes ?? 0,
          status: m.status,
          genres: m.genres ?? [],
        }));

    const payload = {
      results,
      currentPage: page_data.pageInfo?.currentPage ?? page,
      hasNextPage: page_data.pageInfo?.hasNextPage ?? false,
    };
    byFormatCache.set(cacheKey, { data: payload, expires: Date.now() + 15 * 60 * 1000 });
    res.json(payload);
  } catch (err) {
    req.log.error({ err }, "Failed to fetch anime by format");
    res.status(500).json({ error: "Failed to fetch anime" });
  }
});

router.get("/anime/info", async (req, res) => {
  const id = req.query.id as string;
  if (!id) {
    res.status(400).json({ error: "Query param 'id' is required" });
    return;
  }
  try {
    const data = await getAnimeKai().fetchAnimeInfo(id);
    res.json(data);
  } catch (err) {
    req.log.error({ err }, "Failed to fetch anime info from AnimeKai");
    res.status(500).json({ error: "Failed to fetch anime info" });
  }
});

/**
 * Compute a rough title similarity score between two strings (0–1).
 * Used to detect when AnimeKai maps an AniList ID to the wrong anime.
 */
function computeTitleSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const na = normalizeComparableTitle(a);
  const nb = normalizeComparableTitle(b);
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.85;
  const wa = na.split(/\s+/);
  const wb = nb.split(/\s+/);
  const common = wa.filter(w => w.length > 1 && wb.includes(w)).length;
  return common / Math.max(wa.length, wb.length);
}

/**
 * Fetch minimal AniList metadata: titles, episode count, streaming episodes.
 */
async function fetchAnilistBasicMeta(anilistId: string): Promise<{
  title: { romaji?: string; english?: string; native?: string };
  episodes: number | null;
  nextAiringEpisode: { episode: number } | null;
  streamingEpisodes: Array<{ title?: string; thumbnail?: string }>;
} | null> {
  try {
    const resp = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: `query ($id: Int) {
          Media(id: $id, type: ANIME) {
            title { romaji english native userPreferred }
            episodes
            nextAiringEpisode { episode }
            streamingEpisodes { title thumbnail }
          }
        }`,
        variables: { id: parseInt(anilistId, 10) },
      }),
    });
    if (!resp.ok) return null;
    const json = await resp.json() as any;
    const m = json?.data?.Media;
    if (!m) return null;
    return {
      title: m.title ?? {},
      episodes: m.episodes ?? null,
      nextAiringEpisode: m.nextAiringEpisode ?? null,
      streamingEpisodes: m.streamingEpisodes ?? [],
    };
  } catch {
    return null;
  }
}

/**
 * Build a numbered episode list from AniList metadata.
 * IDs use the stable format "{anilistId}-episode-{num}" so they match
 * what /anime/anilist-info produces.
 */
function buildEpisodesFromAnilistMeta(
  anilistId: string,
  meta: Awaited<ReturnType<typeof fetchAnilistBasicMeta>>,
): Array<{ id: string; number: number; title: string; image: string | null }> {
  if (!meta) return [];
  const airedCount =
    meta.nextAiringEpisode?.episode != null
      ? Math.max(0, meta.nextAiringEpisode.episode - 1)
      : null;
  // For currently airing anime, prefer airedCount over meta.episodes
  // (meta.episodes is the planned season total, not what's actually out yet).
  const count =
    airedCount != null
      ? airedCount
      : (meta.episodes ?? meta.streamingEpisodes.length ?? 0);
  return Array.from({ length: count }, (_, i) => {
    const num = i + 1;
    const streaming = meta.streamingEpisodes.find((e) => {
      const m = e.title?.match(/Episode\s+(\d+)/i);
      return m ? parseInt(m[1]) === num : false;
    });
    return {
      id: `${anilistId}-episode-${num}`,
      number: num,
      title: streaming?.title ?? `Episodio ${num}`,
      image: streaming?.thumbnail ?? null,
    };
  });
}

/**
 * Fetch episodes for an anime using its AniList ID.
 * Tries AnimeKai first (via META.Anilist wrapper) for richer metadata.
 * Validates the returned anime title against AniList's canonical title —
 * if AnimeKai maps the ID to the wrong anime (title mismatch), we fall back
 * to building a numbered episode list directly from AniList data so the
 * player always shows the correct anime's episodes.
 */
type AniZipEpisodeMeta = {
  title?: Record<string, string | undefined>;
  overview?: string | null;
  summary?: string | null;
  image?: string | null;
};

/** AniZip: títulos e imágenes por episodio de ESA temporada (mapeado por AniList id). */
async function fetchAniZipEpisodes(anilistId: string): Promise<{ count: number; byNumber: Map<number, AniZipEpisodeMeta> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6_000);
  try {
    const resp = await fetch(`https://api.ani.zip/mappings?anilist_id=${encodeURIComponent(anilistId)}`, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!resp.ok) return { count: 0, byNumber: new Map() };
    const json = await resp.json() as { episodes?: Record<string, AniZipEpisodeMeta>; episodeCount?: number };
    const byNumber = new Map<number, AniZipEpisodeMeta>();
    for (const [key, value] of Object.entries(json.episodes ?? {})) {
      // Solo episodios numerados ("1", "2"…); se ignoran especiales ("S1", "C1"…)
      if (!/^\d+$/.test(key)) continue;
      const n = Number(key);
      if (n > 0) byNumber.set(n, value);
    }
    return { count: Number(json.episodeCount) || 0, byNumber };
  } catch {
    return { count: 0, byNumber: new Map() };
  } finally {
    clearTimeout(timer);
  }
}

const episodesCache = new Map<string, { at: number; body: unknown }>();
const EPISODES_CACHE_MS = 20 * 60 * 1000;

/**
 * Lista de episodios de un anime por AniList id.
 * - Cantidad: AniList (episodios emitidos si está en emisión).
 * - Títulos/imágenes: AniZip, que separa bien cada temporada.
 *   (Antes se usaban AnimeKai y `streamingEpisodes` de AniList, que en series como
 *   Jujutsu Kaisen T2 traen los episodios de la T1 y vienen desordenados.)
 * - Siempre ordenada 1, 2, 3…
 */
router.get("/anime/episodes", async (req, res) => {
  const anilistId = String(req.query.anilistId ?? "").trim();
  if (!/^\d+$/.test(anilistId)) {
    res.status(400).json({ error: "Query param 'anilistId' is required" });
    return;
  }
  const cached = episodesCache.get(anilistId);
  if (cached && Date.now() - cached.at < EPISODES_CACHE_MS) {
    res.json(cached.body);
    return;
  }
  try {
    const [metaResult, aniZip] = await Promise.all([
      fetchAnilistBasicMeta(anilistId).catch(() => null),
      fetchAniZipEpisodes(anilistId),
    ]);
    const meta = metaResult;

    const airedCount = meta?.nextAiringEpisode?.episode != null
      ? Math.max(0, meta.nextAiringEpisode.episode - 1)
      : null;
    let count = airedCount ?? meta?.episodes ?? 0;
    if (!count) count = aniZip.count || Math.max(0, ...aniZip.byNumber.keys());

    // Último recurso: AnimeKai solo para saber CUÁNTOS episodios hay
    if (!count) {
      try {
        const kai = await getAnilistWithKai().fetchAnimeInfo(anilistId);
        count = Array.isArray((kai as any)?.episodes) ? (kai as any).episodes.length : 0;
      } catch { /* sin datos */ }
    }

    if (!meta && !count) {
      res.status(500).json({ error: "Failed to fetch episode list" });
      return;
    }

    count = Math.min(count, 3000);
    const episodes = Array.from({ length: count }, (_, i) => {
      const num = i + 1;
      const z = aniZip.byNumber.get(num);
      const title = z?.title?.es || z?.title?.en || z?.title?.["x-jat"] || `Episodio ${num}`;
      return {
        id: `${anilistId}-episode-${num}`,
        number: num,
        title,
        image: z?.image ?? null,
        description: z?.overview || z?.summary || undefined,
      };
    });

    const body = { id: anilistId, title: meta?.title ?? {}, episodes, totalEpisodes: episodes.length };
    episodesCache.set(anilistId, { at: Date.now(), body });
    if (episodesCache.size > 2000) episodesCache.delete(episodesCache.keys().next().value as string);
    res.json(body);
  } catch (err) {
    req.log.error({ err }, "Failed to fetch episodes");
    res.status(500).json({ error: "Failed to fetch episode list" });
  }
});

router.get("/anime/anilist-info", async (req, res) => {
  const id = req.query.id as string;
  if (!id) {
    res.status(400).json({ error: "Query param 'id' is required" });
    return;
  }
  const numId = parseInt(id, 10);
  if (isNaN(numId)) {
    res.status(400).json({ error: "Invalid id — must be a numeric AniList ID" });
    return;
  }

  // Serve from cache if available and not expired
  const cacheKey = `anilist-info:${numId}`;
  const cached = anilistInfoCache.get(cacheKey);
  if (cached && Date.now() < cached.expires) {
    res.json(cached.data);
    return;
  }

  try {
    const media = await queryAnilistById(numId, "id");

    if (!media) {
      // Return stale cache data rather than an error when AniList is unavailable
      if (cached?.stale) {
        req.log.warn({ id }, "AniList unavailable — serving stale cache");
        res.json(cached.stale);
        return;
      }
      res.status(404).json({ error: "Anime not found" });
      return;
    }

    const streamingEps: { title?: string; thumbnail?: string }[] = media.streamingEpisodes ?? [];

    // For airing anime, media.episodes may be null (total not yet known) OR
    // it may already contain the planned season total (e.g. 13) even though
    // only some have aired (e.g. 4). Prefer the actual aired count when
    // nextAiringEpisode is set — that means the show is still airing.
    const airedCount: number | null =
      media.nextAiringEpisode?.episode != null
        ? Math.max(0, media.nextAiringEpisode.episode - 1)
        : null;
    const episodeCount: number =
      airedCount != null
        ? airedCount
        : (media.episodes ?? streamingEps.length ?? 0);
    const episodes = Array.from({ length: episodeCount }, (_, i) => {
      const num = i + 1;
      const meta = streamingEps.find((e) => {
        const m = e.title?.match(/Episode\s+(\d+)/i);
        return m ? parseInt(m[1]) === num : false;
      });
      return {
        id: `${id}-episode-${num}`,
        number: num,
        title: meta?.title ?? `Episodio ${num}`,
        image: (meta as any)?.thumbnail ?? null,
        url: (meta as any)?.url ?? null,
      };
    });

    const characters = (media.characters?.edges ?? []).map((e: any) => ({
      id: String(e.node?.id),
      name: e.node?.name?.full ?? "",
      image: e.node?.image?.medium ?? "",
      role: e.role ?? "SUPPORTING",
    }));

    const recommendations = (media.recommendations?.nodes ?? [])
      .filter((n: any) => n.mediaRecommendation)
      .map((n: any) => {
        const m = n.mediaRecommendation;
        return {
          id: String(m.id),
          title: m.title?.english || m.title?.userPreferred || m.title?.romaji || "",
          image: m.coverImage?.large ?? m.coverImage?.medium ?? "",
          rating: m.averageScore,
          type: m.format,
          totalEpisodes: m.episodes,
        };
      });

    const trailer = media.trailer?.id
      ? { id: media.trailer.id as string, site: (media.trailer.site ?? "") as string }
      : null;

    const payload = {
      id: String(media.id),
      title: media.title,
      image: media.coverImage?.extraLarge ?? media.coverImage?.large ?? "",
      cover: media.bannerImage ?? "",
      description: media.description ?? "",
      genres: media.genres ?? [],
      status: media.status,
      type: media.format,
      totalEpisodes: episodeCount,
      duration: media.duration,
      rating: media.averageScore,
      color: media.coverImage?.color,
      studios: (media.studios?.nodes ?? []).map((s: any) => s.name),
      trailer,
      characters,
      recommendations,
      episodes,
    };

    anilistInfoCache.set(cacheKey, {
      data: payload,
      expires: Date.now() + ANILIST_INFO_CACHE_TTL,
      stale: payload,
    });

    res.json(payload);
  } catch (err) {
    req.log.error({ err }, "Failed to fetch anilist anime info");
    // Serve stale cache rather than returning an error
    if (cached?.stale) {
      req.log.warn({ id }, "AniList error — serving stale cache");
      res.json(cached.stale);
      return;
    }
    res.status(500).json({ error: "Failed to fetch anime info" });
  }
});

/**
 * Search on AnimeKai directly.
 */
router.get("/anime/search-pahe", async (req, res) => {
  const query = req.query.q as string;
  if (!query) {
    res.status(400).json({ error: "Query param 'q' is required" });
    return;
  }
  try {
    const data = await getAnimeKai().search(query);
    res.json(data);
  } catch (err) {
    req.log.error({ err }, "Failed to search on AnimeKai");
    res.status(500).json({ error: "Failed to search on AnimeKai" });
  }
});

/**
 * Find anime episodes on AnimeKai by title.
 * Fallback for when the AniList ID is not available.
 */
router.get("/anime/info-by-title", async (req, res) => {
  const title = req.query.title as string;
  if (!title || !title.trim()) {
    res.status(400).json({ error: "Query param 'title' is required" });
    return;
  }

  const variants = titleVariants(title.trim());
  req.log.info({ title, variants }, "Looking up anime by title on AnimeKai");

  for (const variant of variants) {
    try {
      const searchResults = await getAnimeKai().search(variant);
      const candidates = (searchResults.results ?? []).slice(0, 5);
      for (const candidate of candidates) {
        if (!candidate?.id) continue;
        const data = await getAnimeKai().fetchAnimeInfo(candidate.id as string);
        if (!titleMatchesRequestedSeason(title, data.title ?? candidate.title)) continue;
        req.log.info({ variant, id: candidate.id }, "Found anime info on AnimeKai");
        res.json(data);
        return;
      }
    } catch {
      // try next variant
    }
  }

  res.status(404).json({ error: `Anime not found: "${title}"` });
});

/**
 * Fetch streaming sources for an episode via AnimeKai.
 * Episode IDs are in AnimeKai format: slug$ep=N$token=xxx
 */
async function retryFetch<T>(fn: () => Promise<T>, attempts = 4, baseDelayMs = 600): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await new Promise(r => setTimeout(r, baseDelayMs * Math.pow(2, i)));
    }
  }
  throw lastErr;
}

router.get("/anime/watch", optAuth, async (req: AuthReq, res) => {
  const episodeId  = req.query.episodeId  as string;
  const animeTitle = (req.query.animeTitle as string | undefined)?.trim() ?? "";
  const episodeNum = (req.query.episodeNum as string | undefined)?.trim() ?? "";
  const animeId = (req.query.animeId as string | undefined)?.trim() ?? "";
  if (!episodeId || !episodeId.trim()) {
    res.status(400).json({ error: "Query param 'episodeId' is required" });
    return;
  }
  const id = episodeId.trim();

  // ── Verificar límite diario si el usuario está autenticado ─────────────
  if (req.userId) {
    try {
      const memberResult = await pool.query(
        `SELECT membership_tier, is_active FROM users WHERE id = $1`,
        [req.userId]
      );
      const row = memberResult.rows[0];
      if (row?.is_active === false) {
        res.status(403).json({ error: "Cuenta desactivada" });
        return;
      }
      const tier = row?.membership_tier ?? "free";
      if (tier !== "megafan") {
        const today = new Date().toISOString().slice(0, 10);
        const { rows } = await pool.query(
          `SELECT COUNT(DISTINCT episode_id) as count FROM user_daily_views WHERE user_id = $1 AND view_date = $2`,
          [req.userId, today]
        );
        const count = parseInt(rows[0]?.count ?? "0", 10);
        const dailyLimit = await getDailyLimit();
        if (count >= dailyLimit) {
          res.status(403).json({ error: "Límite diario alcanzado", limitReached: true, remaining: 0 });
          return;
        }
      }
    } catch { /* no bloquear por error DB */ }
  }
  const fetchAnimeKaiSources = async (sourceId: string) => {
    try {
      // Reduced retries (was 4): we now race AnimeKai against other providers,
      // so we want it to fail fast if it can't deliver quickly.
      return await retryFetch(() => getAnimeKai().fetchEpisodeSources(sourceId), 2, 400);
    } catch (directErr) {
      const servers = await retryFetch(() => getAnimeKai().fetchEpisodeServers(sourceId), 2, 400);
      if (!servers || servers.length === 0) throw directErr;
      let lastServerErr: unknown = directErr;
      for (const server of servers.slice(0, 2)) {
        try {
          const data = await retryFetch(() => getAnimeKai().fetchEpisodeSources(server.url), 2, 400);
          req.log.info({ server: server.name }, "AnimeKai fallback server succeeded");
          return data;
        } catch (err) {
          lastServerErr = err;
        }
      }
      throw lastServerErr;
    }
  };

  const animeKaiTokenMatch = id.match(/\$token=([^$&]+)/);
  const animeKaiToken = animeKaiTokenMatch?.[1] ?? "";
  const hasValidToken = animeKaiToken.length >= 12;
  const syntheticAnilistMatch = id.match(/^(\d+)-episode-\d+$/);
  const anilistCandidates = [...new Set([animeId, syntheticAnilistMatch?.[1]].filter(Boolean))] as string[];

  /* Helper: returns true if the data has at least one playable M3U8 source.
   * We treat anything else as a failed attempt so we keep racing other providers. */
  const isPlayable = (data: any): boolean => {
    if (!data) return false;
    const sources = (data.sources ?? []) as any[];
    return sources.some(
      (s) => s.isM3U8 === true || (typeof s.url === "string" && s.url.includes(".m3u8")),
    );
  };

  /* Wrap a result: rejects if not playable, so Promise.any keeps waiting for
   * a real winner. */
  const requirePlayable = (name: string, dataPromise: Promise<any>): Promise<any> =>
    dataPromise.then((data) => {
      if (!isPlayable(data)) {
        throw new Error(`${name}: no playable sources`);
      }
      return data;
    });

  /* ── Build all provider attempts as independent promises ─────────────
   * They race via Promise.any: the first PLAYABLE response wins. This is
   * dramatically faster than the previous sequential cascade where a slow
   * AnimeKai retry-storm (~5-15s) blocked the fallbacks entirely. */
  const attempts: Promise<any>[] = [];

  // ── Branch 0: Unified Spanish Streaming Engine (TioAnime, JKAnime, AnimeFLV, AnimeAV1) ──
  // Shared directly with Mobile and PC Desktop architectures for Sub Español HD.
  // Se omite si la petición viene del propio motor (evita recursión) o si el
  // cliente ya consulta /anime/sources (skipEngine=1) para no ejecutarlo dos veces.
  const skipEngine = !!req.headers[ENGINE_HOP_HEADER] || req.query.skipEngine === "1";
  if (animeTitle && episodeNum && !skipEngine) {
    attempts.push(
      (async () => {
        let extraTitles: string[] = [];
        if (animeId && /^\d+$/.test(animeId)) {
          try { extraTitles = await fetchAnilistTitles(animeId); } catch {}
        }
        const epNumber = parseInt(episodeNum, 10);
        const streamData = await getAnimeflexStream({
          anilistId: animeId || "0",
          episodeNumber: isNaN(epNumber) ? 1 : epNumber,
          animeTitle,
          animeTitles: [animeTitle, ...extraTitles],
        });
        const vSources = streamData.videoSources ?? [];
        if (vSources.length === 0) throw new Error("spanish-engine: no sources found");

        const sources = vSources.map((s: any) => {
          const isM3U8 = s.type === "m3u8" || (typeof s.url === "string" && s.url.includes(".m3u8"));
          const referer = s.headers?.Referer || s.headers?.referer || "";
          const proxiedUrl = referer || isM3U8
            ? `/api/anime/hls-proxy?url=${encodeURIComponent(s.url)}${referer ? `&referer=${encodeURIComponent(referer)}` : ""}`
            : s.url;
          return {
            url: proxiedUrl,
            quality: s.quality || "1080p",
            isM3U8,
            server: s.server,
            headers: s.headers,
          };
        });

        req.log.info({ provider: "spanish-engine", animeTitle, episodeNum, count: sources.length }, "Spanish Engine race hit");
        return {
          sources,
          subtitles: vSources.flatMap((s: any) => s.subtitles ?? []),
          headers: { Referer: "https://jkanime.net/" },
        };
      })(),
    );
  }

  // ── Branch 1: AnimeKai with the existing token (fastest path) ──────
  if (hasValidToken) {
    attempts.push(
      requirePlayable("animekai-direct", fetchAnimeKaiSources(id)).then((d) => {
        req.log.info({ provider: "AnimeKai-direct", episodeId: id }, "AnimeKai direct hit");
        return d;
      }),
    );
  }

  // ── Branch 2: AnimeKai via AniList ID lookup ──────────────────────
  if (episodeNum && anilistCandidates.length > 0) {
    attempts.push(
      (async () => {
        for (const candidateAnilistId of anilistCandidates) {
          try {
            const info = await retryFetch(
              () => getAnilistWithKai().fetchAnimeInfo(candidateAnilistId),
              1,
              400,
            ) as any;
            if (animeTitle && !titleMatchesRequestedSeason(animeTitle, info?.title)) continue;
            const ep = (info.episodes ?? []).find((e: any) => String(e.number) === episodeNum);
            if (!ep?.id) continue;
            const data = await fetchAnimeKaiSources(ep.id as string);
            if (!isPlayable(data)) continue;
            req.log.info(
              { provider: "AnimeKai-anilist", animeId: candidateAnilistId, episodeNum },
              "AnimeKai AniList lookup hit",
            );
            return data;
          } catch { /* try next */ }
        }
        throw new Error("animekai-anilist exhausted");
      })(),
    );
  }

  // ── Branch 3: AnimeKai via title search (slowest AnimeKai path) ────
  if (animeTitle && episodeNum) {
    attempts.push(
      (async () => {
        const variants = titleVariants(animeTitle).slice(0, 2);
        for (const variant of variants) {
          try {
            const searchData = await retryFetch(() => getAnimeKai().search(variant), 1, 300) as any;
            const candidates = (searchData.results ?? []).slice(0, 3);
            for (const candidate of candidates) {
              if (!candidate?.id) continue;
              try {
                const info = await retryFetch(
                  () => getAnimeKai().fetchAnimeInfo(candidate.id as string),
                  1,
                  300,
                ) as any;
                if (!titleMatchesRequestedSeason(animeTitle, info?.title ?? candidate.title)) continue;
                const ep = (info.episodes ?? []).find((e: any) => String(e.number) === episodeNum);
                if (!ep?.id) continue;
                const data = await fetchAnimeKaiSources(ep.id as string);
                if (!isPlayable(data)) continue;
                req.log.info(
                  { provider: "AnimeKai-search", variant, episodeNum },
                  "AnimeKai search hit",
                );
                return data;
              } catch { /* try next */ }
            }
          } catch { /* try next */ }
        }
        throw new Error("animekai-search exhausted");
      })(),
    );
  }

  // ── Branches 4-6: HiAnime / AnimePahe / KickAssAnime in parallel ───
  if (animeTitle && episodeNum) {
    const tryProvider = async (
      name: string,
      searcher: (q: string) => Promise<any>,
      infoFetcher: (id: string) => Promise<any>,
      sourcesFetcher: (id: string) => Promise<any>,
    ): Promise<any> => {
      const variants = titleVariants(animeTitle).slice(0, 2);
      for (const variant of variants) {
        let searchData: any;
        try { searchData = await searcher(variant); } catch { continue; }
        const candidates = (searchData?.results ?? []).slice(0, 3);
        for (const candidate of candidates) {
          if (!candidate?.id) continue;
          let info: any;
          try { info = await infoFetcher(String(candidate.id)); } catch { continue; }
          if (!titleMatchesRequestedSeason(animeTitle, info?.title ?? candidate.title)) continue;
          const ep = (info?.episodes ?? []).find((e: any) => String(e.number) === episodeNum);
          if (!ep?.id) continue;
          try {
            const data = await sourcesFetcher(String(ep.id));
            if (!isPlayable(data)) continue;
            req.log.info(
              { provider: name, variant, episodeNum },
              `${name} race hit`,
            );
            return data;
          } catch { continue; }
        }
      }
      throw new Error(`${name} exhausted`);
    };

    attempts.push(
      tryProvider("hianime", q => getHianime().search(q), id => getHianime().fetchAnimeInfo(id), id => getHianime().fetchEpisodeSources(id)),
      tryProvider("animepahe", q => getAnimePahe().search(q), id => getAnimePahe().fetchAnimeInfo(id), id => getAnimePahe().fetchEpisodeSources(id)),
      tryProvider("kickassanime", q => getKickAssAnime().search(q), id => getKickAssAnime().fetchAnimeInfo(id), id => getKickAssAnime().fetchEpisodeSources(id)),
    );
  }

  // ── Branch 7: JKAnime (wide Spanish-language coverage) ─────────────
  if (animeTitle && episodeNum) {
    attempts.push(
      (async () => {
        let extraTitles: string[] = [];
        if (animeId && /^\d+$/.test(animeId)) {
          try { extraTitles = await fetchAnilistTitles(animeId); } catch {}
        }
        const jkData = await getJkAnimeWatch(animeTitle, parseInt(episodeNum, 10), extraTitles, animeId);
        if (!isPlayable(jkData)) throw new Error("jkanime: no playable sources");
        req.log.info({ provider: "jkanime", animeTitle, episodeNum }, "JKAnime race hit");
        return jkData;
      })(),
    );
  }

  if (attempts.length === 0) {
    res.status(400).json({ error: "Insufficient parameters to fetch sources" });
    return;
  }

  /* Race them all. First playable response wins — typical p50 should
   * drop from ~5-15s to ~1-3s because we no longer block on AnimeKai
   * retries before starting the cheap providers. */
  try {
    const result = await Promise.any(attempts);
    res.json(result);
    return;
  } catch (err) {
    req.log.error(
      { err, episodeId: id, animeTitle, episodeNum, attempted: attempts.length },
      "All streaming providers failed for this episode",
    );
    res.status(503).json({ error: "All streaming providers failed for this episode" });
  }
});

/**
 * OpenSubtitles subtitle search
 * GET /api/anime/subtitles?title=...&episode=...&lang=es
 */
router.get("/anime/subtitles", async (req, res) => {
  const title = (req.query.title as string | undefined)?.trim();
  const episode = (req.query.episode as string | undefined)?.trim();
  const lang = (req.query.lang as string | undefined)?.trim() ?? "es";

  if (!title) {
    res.status(400).json({ error: "Query param 'title' is required" });
    return;
  }

  const apiKey = process.env.OPENSUBTITLES_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: "OPENSUBTITLES_API_KEY is not configured" });
    return;
  }

  try {
    const params = new URLSearchParams({
      query: title,
      languages: lang,
      type: "episode",
      order_by: "download_count",
    });
    if (episode) params.set("episode_number", episode);

    const searchRes = await fetch(
      `https://api.opensubtitles.com/api/v1/subtitles?${params.toString()}`,
      {
        headers: {
          "Api-Key": apiKey,
          "User-Agent": "AnimeFLEX v1.0",
          Accept: "application/json",
        },
      }
    );

    if (!searchRes.ok) {
      const errText = await searchRes.text().catch(() => "");
      req.log.error({ status: searchRes.status, body: errText }, "OpenSubtitles search failed");
      res.status(searchRes.status).json({ error: "OpenSubtitles search failed", data: [] });
      return;
    }

    const json = (await searchRes.json()) as {
      data: Array<{
        id: string;
        attributes: {
          language: string;
          release: string;
          download_count: number;
          files: Array<{ file_id: number; file_name: string }>;
        };
      }>;
    };

    const results = (json.data ?? [])
      .filter((item) => item.attributes.files?.[0]?.file_id)
      .slice(0, 5)
      .map((item) => ({
        id: item.id,
        lang: item.attributes.language,
        release: item.attributes.release ?? "",
        downloadCount: item.attributes.download_count ?? 0,
        fileId: item.attributes.files?.[0]?.file_id ?? null,
        fileName: item.attributes.files?.[0]?.file_name ?? "",
      }));

    res.json({ data: results });
  } catch (err) {
    req.log.error({ err }, "Failed to search subtitles on OpenSubtitles");
    res.status(500).json({ error: "Failed to search subtitles" });
  }
});

/**
 * Download subtitle URL from OpenSubtitles (returns a temporary download URL)
 * POST /api/anime/subtitles/download  body: { fileId }
 */
router.post("/anime/subtitles/download", async (req, res) => {
  const { fileId } = req.body as { fileId?: number };
  if (!fileId) {
    res.status(400).json({ error: "fileId is required" });
    return;
  }

  const apiKey = process.env.OPENSUBTITLES_API_KEY;
  if (!apiKey) {
    res.status(500).json({ error: "OPENSUBTITLES_API_KEY is not configured" });
    return;
  }

  try {
    const dlRes = await fetch("https://api.opensubtitles.com/api/v1/download", {
      method: "POST",
      headers: {
        "Api-Key": apiKey,
        "User-Agent": "AnimeFLEX v1.0",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ file_id: fileId, sub_format: "webvtt" }),
    });

    if (!dlRes.ok) {
      const errText = await dlRes.text().catch(() => "");
      req.log.error({ status: dlRes.status, body: errText }, "OpenSubtitles download failed");
      res.status(dlRes.status).json({ error: "Download request failed" });
      return;
    }

    const json = (await dlRes.json()) as { link?: string; message?: string };
    if (!json.link) {
      res.status(502).json({ error: json.message ?? "No download link returned" });
      return;
    }

    res.json({ url: json.link });
  } catch (err) {
    req.log.error({ err }, "Failed to get subtitle download link");
    res.status(500).json({ error: "Failed to get subtitle download link" });
  }
});

/**
 * Subtitle proxy: fetches and re-serves a subtitle file (srt/vtt) to avoid CORS issues.
 * GET /api/anime/subtitle-proxy?url=...
 */
router.get("/anime/subtitle-proxy", async (req, res) => {
  const rawUrl = req.query.url as string | undefined;
  const rawReferer = req.query.referer as string | undefined;
  if (!rawUrl) {
    res.status(400).send("url param required");
    return;
  }

  let targetUrl: string;
  let referer: string | undefined;
  try {
    targetUrl = decodeURIComponent(rawUrl);
    referer = rawReferer ? decodeURIComponent(rawReferer) : undefined;
  } catch {
    res.status(400).send("Invalid url param");
    return;
  }

  try {
    const fetchHeaders: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    };
    if (referer) fetchHeaders["Referer"] = referer;

    const upstream = await fetch(targetUrl, { headers: fetchHeaders });

    if (!upstream.ok) {
      res.status(upstream.status).send("Upstream error");
      return;
    }

    const text = await upstream.text();

    // Convert SRT → WebVTT if needed
    let body = text;
    if (!text.trimStart().startsWith("WEBVTT")) {
      body = "WEBVTT\n\n" + text
        .replace(/\r\n/g, "\n")
        .replace(/(\d+:\d+:\d+),(\d+)/g, "$1.$2"); // SRT comma → VTT dot
    }

    res.set("Access-Control-Allow-Origin", "*");
    res.set("Content-Type", "text/vtt; charset=utf-8");
    res.set("Cache-Control", "public, max-age=3600");
    res.send(body);
  } catch (err) {
    req.log.error({ err }, "Subtitle proxy failed");
    res.status(500).send("Subtitle proxy failed");
  }
});

/**
 * Download proxy — fetches any video/subtitle URL server-side to bypass CORS
 * GET /api/anime/download-proxy?url=...&filename=...&referer=...
 */
router.get("/anime/download-proxy", async (req, res) => {
  const rawUrl      = req.query.url      as string | undefined;
  const rawFilename = req.query.filename as string | undefined;
  const rawReferer  = req.query.referer  as string | undefined;

  if (!rawUrl) {
    res.status(400).send("url param required");
    return;
  }

  let targetUrl: string;
  let filename: string;
  let referer: string | undefined;
  try {
    targetUrl = decodeURIComponent(rawUrl);
    filename  = rawFilename ? decodeURIComponent(rawFilename) : "episode.mp4";
    referer   = rawReferer  ? decodeURIComponent(rawReferer)  : undefined;
  } catch {
    res.status(400).send("Invalid params");
    return;
  }

  try {
    const fetchHeaders: Record<string, string> = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      "Accept": "*/*",
    };
    if (referer) {
      fetchHeaders["Referer"]        = referer;
      fetchHeaders["Origin"]         = new URL(referer).origin;
    }

    const upstream = await fetch(targetUrl, { headers: fetchHeaders });
    if (!upstream.ok) {
      res.status(upstream.status).send(`Upstream error ${upstream.status}`);
      return;
    }

    const contentType = upstream.headers.get("content-type") ?? "application/octet-stream";
    const contentLength = upstream.headers.get("content-length");

    res.set("Content-Disposition", `attachment; filename="${filename}"`);
    res.set("Content-Type", contentType);
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "no-store");
    if (contentLength) res.set("Content-Length", contentLength);

    // Stream the body directly to the client
    if (!upstream.body) {
      res.status(502).send("No body from upstream");
      return;
    }
    const reader = upstream.body.getReader();
    const pump = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    };
    pump().catch((err) => {
      req.log.warn({ err }, "Download proxy stream error");
      res.end();
    });
  } catch (err) {
    req.log.error({ err }, "Download proxy failed");
    res.status(500).send("Download proxy failed");
  }
});

/**
 * Fetch all title variants for an AniList anime ID (romaji, english, native).
 * Used to improve JKAnime search coverage.
 */
async function fetchAnilistTitles(anilistId: string): Promise<string[]> {
  try {
    const resp = await fetch("https://graphql.anilist.co", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        query: `query ($id: Int) { Media(id: $id, type: ANIME) { title { romaji english native } synonyms } }`,
        variables: { id: parseInt(anilistId, 10) },
      }),
    });
    if (!resp.ok) return [];
    const json = await resp.json() as any;
    const media = json?.data?.Media;
    if (!media) return [];
    const t = media.title ?? {};
    const synonyms: string[] = Array.isArray(media.synonyms) ? media.synonyms : [];
    return [t.romaji, t.english, t.native, ...synonyms].filter((s): s is string => !!s && typeof s === "string");
  } catch {
    return [];
  }
}

/**
 * JKAnime — subtítulos en español (modo LAT del frontend)
 * GET /api/anime/animeflv-watch?title=...&episode=N&animeId=ANILIST_ID
 */
router.get("/anime/animeflv-watch", optAuth, async (req: AuthReq, res) => {
  const title = (req.query.title as string | undefined)?.trim();
  const episode = parseInt(req.query.episode as string);
  const animeId = (req.query.animeId as string | undefined)?.trim();
  if (!title || !episode || isNaN(episode)) {
    res.status(400).json({ error: "Query params 'title' and 'episode' are required" });
    return;
  }
  try {
    let extraTitles: string[] = [];
    if (animeId && /^\d+$/.test(animeId)) {
      try {
        const anilistTitles = await fetchAnilistTitles(animeId);
        extraTitles = anilistTitles.filter(t => t.toLowerCase().trim() !== title.toLowerCase().trim());
      } catch {}
    }

    if (!req.headers[ENGINE_HOP_HEADER]) try {
      const streamData = await getAnimeflexStream({
        anilistId: animeId || "0",
        episodeNumber: episode,
        animeTitle: title,
        animeTitles: [title, ...extraTitles],
      });
      const vSources = streamData.videoSources ?? [];
      if (vSources.length > 0) {
        const sources = vSources.map((s: any) => {
          const isM3U8 = s.type === "m3u8" || (typeof s.url === "string" && s.url.includes(".m3u8"));
          const referer = s.headers?.Referer || s.headers?.referer || "";
          const proxiedUrl = referer || isM3U8
            ? `/api/anime/hls-proxy?url=${encodeURIComponent(s.url)}${referer ? `&referer=${encodeURIComponent(referer)}` : ""}`
            : s.url;
          return {
            url: proxiedUrl,
            quality: s.quality || "1080p",
            isM3U8,
            server: s.server,
            headers: s.headers,
          };
        });
        res.json({
          sources,
          subtitles: vSources.flatMap((s: any) => s.subtitles ?? []),
          headers: { Referer: "https://jkanime.net/" },
        });
        return;
      }
    } catch (engineErr) {
      req.log.warn({ engineErr, title, episode }, "Unified Spanish stream engine had no hit, trying JKAnime fallback");
    }

    const data = await getJkAnimeWatch(title, episode, extraTitles, animeId);
    res.json(data);
  } catch (err) {
    req.log.warn({ err, title, episode, animeId }, "JKAnime (LAT/español) watch failed");
    res.status(404).json({ error: "No se encontró el episodio subtitulado en español" });
  }
});

/**
 * Fuentes unificadas — MISMO motor que usa la app móvil/PC (spanishStreamEngine):
 * AnimeFLV, JKAnime, AnimeAV1, Anipub, TioAnime, AnimeFenix y LatAnime, con
 * extractores directos (ok.ru, mp4upload, luluvid) y ranking de calidad.
 *
 * GET /api/anime/sources?animeId=ANILIST_ID&episode=N&title=...&dub=1
 *   dub=1 → español latino (doblaje). Sin dub → subtitulado en español.
 * Respuesta: { sources: [{ url, quality, isM3U8, server, referer }], subtitles, dub }
 */
type DirectSource = { url: string; quality: string; isM3U8: boolean; isMp4: boolean; isEmbed: false; server: string; referer?: string; provider?: string };

const EXTRACT_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

async function fetchText(url: string, referer: string | undefined, signal: AbortSignal): Promise<string> {
  const r = await fetch(url, {
    headers: { "User-Agent": EXTRACT_UA, Accept: "text/html,application/xhtml+xml,*/*", ...(referer ? { Referer: referer } : {}) },
    redirect: "follow",
    signal,
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

/** VOE: el video viene cifrado en un JSON (rot13 → limpiar → base64 → -3 → invertir → base64). */
function voeDecode(encoded: string): { source?: string; direct_access_url?: string } | null {
  try {
    const rot = encoded.replace(/[a-zA-Z]/g, (c) => {
      const base = c <= "Z" ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    });
    let cleaned = rot;
    for (const pat of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) cleaned = cleaned.split(pat).join("");
    const step = Buffer.from(cleaned, "base64").toString("latin1");
    const shifted = Array.from(step, (c) => String.fromCharCode(c.charCodeAt(0) - 3)).join("");
    const reversed = shifted.split("").reverse().join("");
    return JSON.parse(Buffer.from(reversed, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

async function extractVoe(embedUrl: string, signal: AbortSignal): Promise<{ url: string; isM3U8: boolean; referer: string } | null> {
  let url = embedUrl;
  let html = await fetchText(url, undefined, signal);
  // VOE suele redirigir por JavaScript a un dominio espejo
  const redirect = html.match(/window\.location\.href\s*=\s*['"]([^'"]+)['"]/);
  if (redirect && /^https?:\/\//.test(redirect[1])) {
    url = redirect[1];
    html = await fetchText(url, embedUrl, signal);
  }
  const origin = new URL(url).origin + "/";
  const json = html.match(/<script[^>]*type=["']application\/json["'][^>]*>\s*(\[?\s*"[^<]+)<\/script>/i);
  if (json) {
    let payload = json[1].trim();
    try { const arr = JSON.parse(payload); payload = Array.isArray(arr) ? arr[0] : arr; } catch { payload = payload.replace(/^\[?"|"\]?$/g, ""); }
    const data = typeof payload === "string" ? voeDecode(payload) : null;
    const src = data?.source || data?.direct_access_url;
    if (src) return { url: src, isM3U8: /\.m3u8/i.test(src), referer: origin };
  }
  // Formato antiguo
  const hls = html.match(/['"]hls['"]\s*:\s*['"]([^'"]+)['"]/);
  if (hls) {
    let v = hls[1];
    if (!/^https?:/.test(v)) { try { v = Buffer.from(v, "base64").toString("utf8"); } catch { /* */ } }
    if (/^https?:/.test(v)) return { url: v, isM3U8: true, referer: origin };
  }
  return null;
}

/** Zilla (AnimeAV1): /play/<id> → /m3u8/<id> */
function extractZilla(embedUrl: string): { url: string; referer: string } | null {
  let u = embedUrl;
  try {
    const parsed = new URL(u);
    const inner = parsed.searchParams.get("url");
    if (inner && inner.includes("zilla-networks")) u = inner;
  } catch { return null; }
  const m = u.match(/^(https?:\/\/[^/]*zilla-networks\.com)\/(?:play|embed)\/([A-Za-z0-9]+)/);
  return m ? { url: `${m[1]}/m3u8/${m[2]}`, referer: `${m[1]}/` } : null;
}

async function resolveDirectSources(embeds: Array<{ url: string; referer?: string; server: string; provider?: string }>): Promise<DirectSource[]> {
  const proxied = (u: string, referer?: string) =>
    `/api/anime/hls-proxy?url=${encodeURIComponent(u)}${referer ? `&referer=${encodeURIComponent(referer)}` : ""}`;
  const tasks = embeds.slice(0, 8).map(async (e): Promise<DirectSource[]> => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6_000);
    try {
      const host = new URL(e.url).hostname;
      if (host.includes("mp4upload.com")) {
        const mp4 = await extractMp4UploadDirectUrl(e.url, ctrl.signal);
        return mp4 ? [{ url: proxied(mp4, "https://www.mp4upload.com/"), quality: "1080p", isM3U8: false, isMp4: true, isEmbed: false, server: "Mp4Upload · Directo" }] : [];
      }
      if (host.includes("ok.ru") || host.includes("odnoklassniki")) {
        const streams = await extractOkRuDirectStreams(e.url, ctrl.signal);
        return streams.slice(0, 2).map((st) => ({ url: proxied(st.url, "https://ok.ru/"), quality: st.quality, isM3U8: false, isMp4: true, isEmbed: false as const, server: `OK.ru · ${st.quality}` }));
      }
      if (host.includes("luluvid") || host.includes("lulustream")) {
        const hls = await extractLuluvidDirectHls(e.url, ctrl.signal);
        return hls ? [{ url: proxied(hls, e.url), quality: "auto", isM3U8: true, isMp4: false, isEmbed: false, server: "Luluvid · HLS" }] : [];
      }
      if (e.url.includes("zilla-networks")) {
        const z = extractZilla(e.url);
        if (!z) return [];
        // Comprobar que la lista exista antes de ofrecerla
        const check = await fetch(z.url, { headers: { "User-Agent": EXTRACT_UA, Referer: z.referer }, signal: ctrl.signal });
        const body = check.ok ? await check.text() : "";
        return body.includes("#EXTM3U") ? [{ url: proxied(z.url, z.referer), quality: "auto", isM3U8: true, isMp4: false, isEmbed: false, server: "Zilla · HLS" }] : [];
      }
      if (/voe\.sx|voe\.|voeunblock|launchreliantcleaverriver|v-o-e/i.test(host)) {
        const v = await extractVoe(e.url, ctrl.signal);
        return v ? [{ url: proxied(v.url, v.referer), quality: "auto", isM3U8: v.isM3U8, isMp4: !v.isM3U8, isEmbed: false, server: "VOE · Directo" }] : [];
      }
      return [];
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  });
  const settled = await Promise.allSettled(tasks);
  return settled.flatMap((r, i) => {
    if (r.status !== "fulfilled") return [];
    const e = embeds[i];
    const prov = e?.provider || "";
    return r.value.map((d) => ({ ...d, provider: prov, server: prov && !d.server.startsWith(prov) ? `${prov} · ${d.server}` : d.server }));
  });
}

type EngineCacheEntry = { at: number; data: unknown };
const engineCache = new Map<string, EngineCacheEntry>();
const engineInflight = new Map<string, Promise<unknown>>();
const ENGINE_CACHE_MS = 4 * 60 * 1000;
const ENGINE_CACHE_MAX = 300;

/** Ordena: primero el proveedor más estable (lo que más reproduce), luego HLS antes que MP4. */
function rankByStability(data: unknown) {
  const d = data as { sources?: Array<{ provider?: string; isM3U8?: boolean }> };
  if (!d?.sources) return data;
  const typeScore = (s: { isM3U8?: boolean }) => (s.isM3U8 ? 0.05 : 0);
  const sources = d.sources
    .map((s, i) => ({ s, i, score: providerStability(s.provider || "") + typeScore(s) }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((x) => x.s);
  return { ...d, sources };
}

// El reproductor informa si un servidor reprodujo o falló → aprende cuál es el más estable
/** Últimos fallos de reproducción reportados por los navegadores (diagnóstico). */
const recentPlaybackFailures: Array<{ at: string; provider: string; server: string; reason: string }> = [];
router.post("/anime/source-report", (req, res) => {
  const provider = String(req.body?.provider ?? "");
  const ok = req.body?.ok === true;
  if (PROVIDER_NAMES.includes(provider)) recordProviderPlayback(provider, ok);
  if (!ok) {
    recentPlaybackFailures.unshift({
      at: new Date().toISOString(),
      provider: provider.slice(0, 40),
      server: String(req.body?.server ?? "").slice(0, 80),
      reason: String(req.body?.reason ?? "").slice(0, 160),
    });
    recentPlaybackFailures.length = Math.min(recentPlaybackFailures.length, 40);
  }
  res.status(204).end();
});

// Estado de los proveedores (los mismos de la app), ordenados por estabilidad
let probeCache: { at: number; data: unknown } | null = null;
/** Diagnóstico: ¿qué proveedores bloquean la IP del servidor? (cache 60 s) */
router.get("/anime/providers-probe", async (_req, res) => {
  try {
    if (!probeCache || Date.now() - probeCache.at > 60_000) {
      probeCache = { at: Date.now(), data: await probeProviders() };
    }
    res.set("Cache-Control", "no-store");
    res.json({ checkedAt: new Date(probeCache.at).toISOString(), routes: relayConfig(), stats: getScrapeRouteStats(), providers: probeCache.data });
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "probe failed" });
  }
});

router.get("/anime/providers-status", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ providers: getProviderHealthSnapshot(), recentFailures: recentPlaybackFailures });
});

router.get("/anime/sources", async (req, res) => {
  if (req.headers[ENGINE_HOP_HEADER]) {
    res.status(508).json({ error: "Loop detected" });
    return;
  }
  const animeId = String(req.query.animeId ?? req.query.id ?? "").trim();
  const title = String(req.query.title ?? req.query.animeTitle ?? "").trim();
  const episode = parseInt(String(req.query.episode ?? req.query.episodeNum ?? ""), 10);
  const dub = req.query.dub === "1" || req.query.dub === "true";
  if (!title || !Number.isFinite(episode) || episode < 0) {
    res.status(400).json({ error: "Query params 'title' and 'episode' are required" });
    return;
  }

  const key = `${animeId || title.toLowerCase()}:${episode}:${dub ? "lat" : "sub"}`;
  // fresh=… → el reproductor pide enlaces nuevos tras fallar (tokens caducados)
  const fresh = Boolean(req.query.fresh);
  if (fresh) engineCache.delete(key);
  const hit = engineCache.get(key);
  if (!fresh && hit && Date.now() - hit.at < ENGINE_CACHE_MS) {
    res.setHeader("X-Cache", "HIT");
    res.json(rankByStability(hit.data));
    return;
  }

  try {
    let job = engineInflight.get(key);
    if (!job) {
      job = (async () => {
        let extraTitles: string[] = [];
        if (/^\d+$/.test(animeId)) {
          try { extraTitles = await fetchAnilistTitles(animeId); } catch { /* opcional */ }
        }
        const stream = await getAnimeflexStream({
          anilistId: animeId || "0",
          episodeNumber: episode,
          animeTitle: title,
          animeTitles: [title, ...extraTitles],
          dubbed: dub,
          collectWindowMs: 3_000,
        });
        const seen = new Set<string>();
        const sources = (stream.videoSources ?? [])
          .filter((s) => { if (!s?.url || seen.has(s.url)) return false; seen.add(s.url); return true; })
          .map((s) => {
            const isM3U8 = s.type === "m3u8" || /\.m3u8(?:$|[?#])/i.test(s.url);
            const isMp4 = s.type === "mp4" || /\.mp4(?:$|[?#])/i.test(s.url);
            const referer = s.headers?.Referer || s.headers?.referer || "";
            // Las fuentes "unknown" (mp4upload, voe, byselapuix, zilla…) son páginas de
            // reproductor: la app las abre en un WebView y la web en un iframe. NO se
            // pueden pasar por el proxy HLS ni reproducir en <video>.
            const isEmbed = !isM3U8 && !isMp4;
            return {
              url: isEmbed
                ? s.url
                : isM3U8 || referer
                  ? `/api/anime/hls-proxy?url=${encodeURIComponent(s.url)}${referer ? `&referer=${encodeURIComponent(referer)}` : ""}`
                  : s.url,
              quality: s.quality || "auto",
              isM3U8,
              isMp4,
              isEmbed,
              server: s.server || s.label || "Servidor",
              referer: referer || undefined,
              provider: s.provider || "",
            };
          });
        if (sources.length === 0) throw new Error("no sources");

        // Igual que la app: de los reproductores web (con anuncios) se extrae el video
        // directo cuando se puede (Mp4Upload, OK.ru, Luluvid) → se reproduce en nuestro
        // reproductor, sin anuncios. Los iframes quedan solo como respaldo.
        const direct = await resolveDirectSources(sources.filter((s) => s.isEmbed).map((s) => ({ url: s.url, referer: s.referer, server: s.server, provider: s.provider })));
        // Sin anuncios: nunca se envían páginas de reproductor (iframes) al cliente.
        const playable = [...direct, ...sources.filter((s) => !s.isEmbed)];
        if (playable.length === 0) throw new Error("no direct sources");
        const data = { sources: playable, subtitles: (stream.videoSources ?? []).flatMap((s) => s.subtitles ?? []), dub, provider: "engine" };
        engineCache.set(key, { at: Date.now(), data });
        if (engineCache.size > ENGINE_CACHE_MAX) {
          const oldest = engineCache.keys().next().value;
          if (oldest) engineCache.delete(oldest);
        }
        return data;
      })().finally(() => engineInflight.delete(key));
      engineInflight.set(key, job);
    }
    const data = await job;
    res.setHeader("X-Cache", "MISS");
    res.json(rankByStability(data));
  } catch (err) {
    req.log.warn({ err, title, episode, animeId, dub }, "Unified engine (/anime/sources) failed");
    res.status(404).json({ error: dub ? "No hay episodios en español latino para este anime" : "No se encontraron fuentes para este episodio" });
  }
});

/**
 * AnimeFLV — Search Spanish anime
 * GET /api/anime/animeflv-search?q=...
 */
router.get("/anime/animeflv-search", async (req, res) => {
  const query = (req.query.q as string | undefined)?.trim();
  if (!query) {
    res.status(400).json({ error: "Query param 'q' is required" });
    return;
  }
  try {
    const { searchAnimeFLV } = await import("../lib/animeflv.js");
    const results = await searchAnimeFLV(query);
    res.json({ results });
  } catch (err) {
    req.log.error({ err }, "AnimeFLV search failed");
    res.status(500).json({ error: "AnimeFLV search failed" });
  }
});

export default router;
