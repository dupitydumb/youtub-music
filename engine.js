// ytm-engine: stream resolution for the Audion YouTube Music plugin.
// Built on youtubei.js (InnerTube client, player-JS sig/nsig solving) and
// bgutils-js (BotGuard -> PO tokens). Bundled to an IIFE exposing
// globalThis-visible `__YTM_ENGINE__` (see build.mjs).
//
// Design rules:
//  * ONE persistent identity (visitorData) reused across sessions; never reset on failure.
//  * Few requests: per-video de-dup, negative cache, per-client + global cooldowns.
//  * PO tokens are optional. If BotGuard can't run, token-free clients (TV, ANDROID_VR) still work.
//  * Every returned URL is probed (tiny Range request) so a bad/expired/pot-less URL is
//    rejected here instead of failing later inside the Rust player.

import { Innertube, Platform, UniversalCache, Constants } from 'youtubei.js/web';
import { BotGuardClient, getChallenge } from 'bgutils-js/botguard';
import { WebPoMinter } from 'bgutils-js/webpo';
import { buildURL, getHeaders } from 'bgutils-js/utils';

const BG_REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo'; // YouTube web BotGuard request key (may change; see README)
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';

// Order matters. TV / ANDROID_VR normally need no PO token and return direct URLs;
// web-family clients need one (and may be SABR-only, in which case they yield no URL).
const DEFAULT_CLIENT_ORDER = ['TV', 'YTMUSIC', 'ANDROID_VR', 'WEB', 'MWEB', 'TV_EMBEDDED', 'IOS'];
const POT_CLIENTS = new Set(['WEB', 'MWEB', 'YTMUSIC', 'WEB_EMBEDDED']);

const SESSION_TTL_MS = 5 * 60 * 60 * 1000;
const NEG_CACHE_MS = 2 * 60 * 1000;
const CLIENT_COOLDOWN_MS = 5 * 60 * 1000;
const GLOBAL_COOLDOWN_BASE_MS = 20 * 1000;
const GLOBAL_COOLDOWN_MAX_MS = 10 * 60 * 1000;

const log = (...a) => console.log('[YTMusic/engine]', ...a);
const warn = (...a) => console.warn('[YTMusic/engine]', ...a);

// ---------------------------------------------------------------- fetch adapter
// youtubei.js and bgutils-js call fetch(Request | URL | string, init). The plugin's
// host fetch (Tauri/native, no CORS) wants (url, opts). Normalise between the two.
function makeFetch(apiFetch, hooks) {
  return async function adaptedFetch(input, init = {}) {
    let url, method = 'GET', body, headers = {};
    const addHeaders = (h) => {
      if (!h) return;
      if (typeof Headers !== 'undefined' && h instanceof Headers) h.forEach((v, k) => { headers[k] = v; });
      else if (Array.isArray(h)) h.forEach(([k, v]) => { headers[k] = v; });
      else Object.assign(headers, h);
    };
    if (typeof Request !== 'undefined' && input instanceof Request) {
      url = input.url;
      method = input.method || 'GET';
      addHeaders(input.headers);
      if (method !== 'GET' && method !== 'HEAD') {
        try { body = await input.clone().text(); } catch { /* no body */ }
      }
    } else {
      url = typeof input === 'string' ? input : String(input?.href || input);
    }
    if (init.method) method = init.method;
    addHeaders(init.headers);
    if (init.body != null) body = init.body;
    if (hooks?.decorate) hooks.decorate(url, headers);
    const opts = { method, headers };
    if (body != null && method !== 'GET' && method !== 'HEAD') opts.body = body;
    if (init.signal) opts.signal = init.signal;
    return apiFetch(url, opts);
  };
}

// ---------------------------------------------------------------- JS evaluator
// youtubei.js v18 ships no evaluator: we must run the extracted player-JS snippet
// that solves `sig` / `n`. It runs in a sandboxed, opaque-origin iframe so Google's
// script can't touch the plugin's globals (cookie, OAuth tokens, storage).
// Falls back to in-realm `new Function` only if the iframe can't start (e.g. strict CSP).
function createEvaluator() {
  let sandbox = null;
  let sandboxFailed = false;
  let seq = 0;
  const pending = new Map();

  function ensureSandbox() {
    if (sandbox || sandboxFailed) return sandbox;
    if (typeof document === 'undefined' || !document.body) { sandboxFailed = true; return null; }
    try {
      const frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.style.cssText = 'display:none;width:0;height:0;border:0;position:absolute;';
      let readyResolve;
      const ready = new Promise((r) => { readyResolve = r; });
      window.addEventListener('message', (e) => {
        if (!frame.contentWindow || e.source !== frame.contentWindow) return;
        const d = e.data || {};
        if (d.ready) { readyResolve(true); return; }
        const p = pending.get(d.id);
        if (!p) return;
        pending.delete(d.id);
        d.ok ? p.resolve(d.out) : p.reject(new Error(d.err || 'sandbox eval failed'));
      });
      frame.srcdoc =
        '<!doctype html><script>' +
        'addEventListener("message",async function(e){var d=e.data||{};try{' +
        'var out=await (new Function(d.code))();' +
        'parent.postMessage({id:d.id,ok:true,out:out},"*");' +
        '}catch(err){parent.postMessage({id:d.id,ok:false,err:String(err&&err.message||err)},"*");}});' +
        'parent.postMessage({ready:true},"*");' +
        '<\/script>';
      document.body.appendChild(frame);
      sandbox = { frame, ready };
    } catch (e) {
      warn('sandbox iframe unavailable:', e?.message || e);
      sandboxFailed = true;
      sandbox = null;
    }
    return sandbox;
  }

  async function runInSandbox(code) {
    const sb = ensureSandbox();
    if (!sb) throw new Error('no sandbox');
    const up = await Promise.race([sb.ready, new Promise((r) => setTimeout(() => r(false), 2500))]);
    if (!up) { sandboxFailed = true; throw new Error('sandbox did not start'); }
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { pending.delete(id); reject(new Error('sandbox eval timeout')); }, 8000);
      pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      sb.frame.contentWindow.postMessage({ id, code }, '*');
    });
  }

  // Contract (youtubei.js v18 Player.decipher): data.output is a script that ends in
  // `return process(n, sp, s)` and yields { sig?, n? }.
  return async function evaluate(data /* , env */) {
    const code = data.output;
    if (!sandboxFailed) {
      try { return await runInSandbox(code); }
      catch (e) {
        if (!sandboxFailed) throw e; // real eval error: don't retry in the unsandboxed realm
        warn('falling back to in-realm eval:', e?.message || e);
      }
    }
    return new Function(code)();
  };
}

// ---------------------------------------------------------------- PO tokens (BotGuard)
function createPoTokenSource(fetchFn) {
  let state = null;       // { minter, expiresAt }
  let initPromise = null;
  let failedUntil = 0;

  async function init() {
    const challenge = await getChallenge({ requestKey: BG_REQUEST_KEY, fetchFunction: fetchFn, useYouTubeAPI: false });
    const script = challenge.interpreterJavascript?.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (!script || !challenge.program || !challenge.globalName) throw new Error('BotGuard challenge incomplete');
    // BotGuard must run in the real webview realm (it fingerprints window/document).
    new Function(script)();
    const bg = await BotGuardClient.create({
      program: challenge.program,
      globalName: challenge.globalName,
      globalObject: globalThis,
    });
    const webPoSignalOutput = [];
    const botguardResponse = await bg.snapshot({ webPoSignalOutput });
    const res = await fetchFn(buildURL('GenerateIT', false), {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify([BG_REQUEST_KEY, botguardResponse]),
    });
    if (!res.ok) throw new Error(`GenerateIT HTTP ${res.status}`);
    const [integrityToken, ttlSecs, refreshThreshold, websafeFallbackToken] = await res.json();
    const minter = await WebPoMinter.create(
      { integrityToken, estimatedTtlSecs: ttlSecs, mintRefreshThreshold: refreshThreshold, websafeFallbackToken },
      webPoSignalOutput,
    );
    const ttl = Math.max(600, Number(ttlSecs) || 21600);
    state = { minter, expiresAt: Date.now() + (ttl - Math.min(600, ttl / 4)) * 1000 };
    log('BotGuard minter ready (ttl ~' + ttl + 's)');
  }

  async function ensure() {
    if (state && state.expiresAt > Date.now()) return state.minter;
    if (Date.now() < failedUntil) return null;
    if (!initPromise) {
      initPromise = init()
        .catch((e) => { failedUntil = Date.now() + 5 * 60 * 1000; state = null; warn('PO token unavailable:', e?.message || e); })
        .finally(() => { initPromise = null; });
    }
    await initPromise;
    return state?.minter || null;
  }

  return {
    async mint(contentBinding) {
      const minter = await ensure();
      if (!minter) return null;
      try { return await minter.mintAsWebsafeString(contentBinding); }
      catch (e) { state = null; warn('mint failed:', e?.message || e); return null; }
    },
    get available() { return Boolean(state && state.expiresAt > Date.now()); },
  };
}

// ---------------------------------------------------------------- engine
function create(opts = {}) {
  const apiFetchRaw = opts.apiFetch;
  if (typeof apiFetchRaw !== 'function') throw new Error('engine.create: apiFetch required');
  const storage = opts.storage || null;           // { get(key), set(key, val) } (Audion api.storage)
  const clientOrder = opts.clientOrder || DEFAULT_CLIENT_ORDER;

  let authHeader = null; // per-attempt Authorization (OAuth Bearer), set around a single client call
  const fetchFn = makeFetch(apiFetchRaw, {
    decorate(url, headers) {
      if (authHeader && /youtube\.com\/youtubei\//.test(url)) headers['Authorization'] = authHeader;
    },
  });

  Platform.shim.eval = createEvaluator();
  const pot = createPoTokenSource(fetchFn);

  let yt = null;
  let ytCreatedAt = 0;
  let ytCookie = '';
  let ytPromise = null;
  let sessionPot = null;
  let visitorData = null;

  const inflight = new Map();      // videoId -> Promise
  const negCache = new Map();      // videoId -> { exp, error }
  const clientCooldown = new Map();// client -> until
  let globalFails = 0;
  let globalCooldownUntil = 0;
  let lastWorkingClient = null;

  async function loadVisitorData() {
    if (visitorData) return visitorData;
    try { visitorData = (await storage?.get?.('ytm_visitor_data')) || null; } catch { /* ignore */ }
    return visitorData;
  }

  async function ensureSession({ force = false, cookie = '' } = {}) {
    const stale = !yt || force || (Date.now() - ytCreatedAt) > SESSION_TTL_MS || cookie !== ytCookie;
    if (!stale) return yt;
    if (ytPromise) return ytPromise;
    ytPromise = (async () => {
      const vd = await loadVisitorData();
      const next = await Innertube.create({
        fetch: fetchFn,
        cache: new UniversalCache(false),
        retrieve_player: true,
        generate_session_locally: false,
        enable_session_cache: false,
        ...(vd ? { visitor_data: vd } : {}),
        ...(cookie ? { cookie } : {}),
      });
      const newVd = next.session?.context?.client?.visitorData;
      if (newVd && newVd !== visitorData) {
        visitorData = newVd;
        try { await storage?.set?.('ytm_visitor_data', visitorData); } catch { /* ignore */ }
      }
      // Session-bound token (visitorData binding). Also applied to deciphered URLs by youtubei.js.
      sessionPot = visitorData ? await pot.mint(visitorData) : null;
      if (sessionPot) {
        next.session.po_token = sessionPot;
        if (next.session.player) next.session.player.po_token = sessionPot;
      }
      yt = next; ytCreatedAt = Date.now(); ytCookie = cookie;
      log(`session ready (player ${next.session.player?.player_id || 'n/a'}, pot ${sessionPot ? 'yes' : 'no'}, vd ${visitorData ? 'persisted' : 'none'})`);
      return yt;
    })().finally(() => { ytPromise = null; });
    return ytPromise;
  }

  function clientUserAgent(client) {
    const key = { YTMUSIC: 'YTMUSIC', TV: 'TV', ANDROID_VR: 'ANDROID_VR', IOS: 'IOS', ANDROID: 'ANDROID' }[client];
    return (key && Constants.CLIENTS?.[key]?.USER_AGENT) || WEB_UA;
  }

  async function probe(url, ua) {
    try {
      const res = await fetchFn(url, { method: 'GET', headers: { Range: 'bytes=0-1', 'User-Agent': ua } });
      return res.status === 200 || res.status === 206;
    } catch (e) {
      warn('probe error:', e?.message || e);
      return false;
    }
  }

  function toLegacyFormat(f, url) {
    return {
      url,
      itag: f.itag,
      mimeType: f.mime_type,
      bitrate: f.bitrate,
      averageBitrate: f.average_bitrate,
      contentLength: f.content_length,
      audioQuality: f.audio_quality,
      xtags: f.xtags,
    };
  }

  // One client attempt. Returns { formats, hlsManifestUrl, duration, client, headers } or throws Error(reason).
  async function attempt(videoId, client, { oauthToken }) {
    const wantsPot = POT_CLIENTS.has(client);
    const contentPot = wantsPot ? await pot.mint(videoId) : null;
    authHeader = (client === 'TV' && oauthToken) ? `Bearer ${oauthToken}` : null;
    let info;
    try {
      info = await yt.getBasicInfo(videoId, { client, ...(contentPot ? { po_token: contentPot } : {}) });
    } finally { authHeader = null; }

    const status = info.playability_status?.status;
    if (status && status !== 'OK') {
      const reason = info.playability_status?.reason || '';
      const e = new Error(`${status} ${reason}`.trim());
      e.status = status;
      e.botCheck = /not a bot|sign in to confirm/i.test(reason);
      throw e;
    }
    const sd = info.streaming_data;
    if (!sd) throw new Error('no streaming data');

    const ua = clientUserAgent(client);
    const raw = [...(sd.adaptive_formats || []), ...(sd.formats || [])];
    const formats = [];
    for (const f of raw) {
      try {
        const url = await f.decipher(yt.session.player);
        if (url) formats.push({ f, url });
      } catch (e) { /* skip undecipherable format */ }
    }
    if (!formats.length && !sd.hls_manifest_url) {
      throw new Error(sd.server_abr_streaming_url ? 'SABR-only (no direct URLs)' : 'no direct audio url');
    }

    // PO-token variants to try for `pot=` on the URL: content-bound, then session-bound.
    const potVariants = wantsPot ? [contentPot, sessionPot].filter(Boolean) : [null];
    if (wantsPot && !potVariants.length) potVariants.push(null);

    const legacy = (pv) => formats.map(({ f, url }) => {
      if (!pv) return toLegacyFormat(f, url);
      const u = new URL(url);
      u.searchParams.set('pot', pv);
      return toLegacyFormat(f, u.toString());
    });

    // Probe the best-looking audio format per variant (use plugin's picker via callback).
    for (const pv of potVariants) {
      const candidates = legacy(pv);
      const picked = opts.pickBestAudio ? opts.pickBestAudio(candidates) : candidates.find((c) => /^audio\//.test(c.mimeType));
      if (!picked) continue;
      if (opts.probe === false || await probe(picked.url, ua)) {
        return {
          formats: candidates,
          hlsManifestUrl: sd.hls_manifest_url || null,
          duration: Number(info.basic_info?.duration) || 0,
          client,
          headers: { 'User-Agent': ua },
        };
      }
    }
    if (sd.hls_manifest_url && client === 'IOS') {
      return { formats: [], hlsManifestUrl: sd.hls_manifest_url, duration: Number(info.basic_info?.duration) || 0, client, headers: { 'User-Agent': ua } };
    }
    throw new Error('stream URL rejected by googlevideo (probe failed)');
  }

  async function doResolve(videoId, o) {
    const errors = [];
    await ensureSession({ force: o.force, cookie: o.cookie || '' });

    const order = lastWorkingClient
      ? [lastWorkingClient, ...clientOrder.filter((c) => c !== lastWorkingClient)]
      : clientOrder;

    let sawBotCheck = false;
    let videoSpecific = false;
    for (const client of order) {
      if ((clientCooldown.get(client) || 0) > Date.now()) { errors.push(`${client}: cooling down`); continue; }
      try {
        const out = await attempt(videoId, client, { oauthToken: o.oauthToken });
        lastWorkingClient = client;
        globalFails = 0;
        return out;
      } catch (e) {
        const msg = e?.message || String(e);
        errors.push(`${client}: ${msg}`);
        if (e?.botCheck) { sawBotCheck = true; clientCooldown.set(client, Date.now() + CLIENT_COOLDOWN_MS); }
        // Embedded clients fail on embed-restricted videos that other clients play fine, so
        // only a non-embedded client saying "unavailable" means the video itself is gone.
        if (!client.includes('EMBEDDED') && /video is unavailable|video unavailable|has been removed|private video|not available in your country|no longer available/i.test(msg)) {
          videoSpecific = true;
          break;
        }
      }
    }
    // Only back off globally on bot-check signals. A dead/blocked video must not stop
    // the plugin from trying the next search candidate (resolveByQuery).
    if (!videoSpecific) lastWorkingClient = null;
    if (sawBotCheck && !videoSpecific) {
      globalFails += 1;
      globalCooldownUntil = Date.now() + Math.min(GLOBAL_COOLDOWN_MAX_MS, GLOBAL_COOLDOWN_BASE_MS * 2 ** (globalFails - 1));
    }
    const err = new Error(`No stream resolved for ${videoId}\n${errors.join('\n')}`);
    err.errors = errors;
    throw err;
  }

  return {
    // opts: { force, cookie, oauthToken }
    async resolve(videoId, o = {}) {
      const neg = negCache.get(videoId);
      if (!o.force && neg && neg.exp > Date.now()) throw new Error(neg.error);
      if (!o.force && Date.now() < globalCooldownUntil) {
        throw new Error(`YouTube is rate-limiting this device; pausing stream lookups for ${Math.ceil((globalCooldownUntil - Date.now()) / 1000)}s`);
      }
      if (inflight.has(videoId)) return inflight.get(videoId);
      const p = doResolve(videoId, o)
        .catch((e) => { negCache.set(videoId, { exp: Date.now() + NEG_CACHE_MS, error: e.message }); throw e; })
        .finally(() => inflight.delete(videoId));
      inflight.set(videoId, p);
      return p;
    },
    // For a "test connection" button: tries every client once, no cooldown logic.
    async diagnose(videoId = 'dQw4w9WgXcQ', o = {}) {
      await ensureSession({ force: true, cookie: o.cookie || '' });
      const report = { potAvailable: pot.available, sessionPot: Boolean(sessionPot), clients: {} };
      for (const client of clientOrder) {
        try {
          const r = await attempt(videoId, client, { oauthToken: o.oauthToken });
          report.clients[client] = `ok (${r.formats.length} formats${r.hlsManifestUrl ? ', hls' : ''})`;
        } catch (e) { report.clients[client] = e?.message || String(e); }
      }
      return report;
    },
    reset() { yt = null; negCache.clear(); clientCooldown.clear(); globalFails = 0; globalCooldownUntil = 0; lastWorkingClient = null; },
  };
}

export { create, DEFAULT_CLIENT_ORDER };
