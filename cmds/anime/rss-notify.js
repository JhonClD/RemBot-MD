import axios from 'axios'
import dns from 'node:dns/promises'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as cheerio from 'cheerio'

// Raíz del bot según la ubicación de este archivo (no según el cwd): el estado no "cambia de
// carpeta" si el bot se arranca desde otro directorio. RSS_DATA_DIR permite moverlo a un disco
// persistente (igual que CR_DATA_DIR en crunchyroll-notify). Ojo: lib/system/tmp está en
// .gitignore; un `git clean -fdx` o recrear la máquina borra esa carpeta.
const BOT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const RSS_DIR = path.resolve(process.env.RSS_DATA_DIR || path.join(BOT_ROOT, 'lib', 'system', 'tmp', 'rss-notify'))
const RSS_DB_PATH = path.join(RSS_DIR, 'feeds.json')
const RSS_BAK_PATH = path.join(RSS_DIR, 'feeds.json.bak')
fs.mkdirSync(RSS_DIR, { recursive: true })
try { fs.chmodSync(RSS_DIR, 0o700) } catch {}

// cmdsloader reimporta este archivo (?v=mtime) cada vez que cambia (por ejemplo con un git pull).
// Si cada instancia tuviera su propia BD, caché, locks o poller en memoria, la vieja pisaba a la
// nueva. Por eso todo el estado compartido vive en global.
const G = (global._rssPoller ??= {
  started: false,
  timer: null,
  initTimer: null,
  bootTimer: null,
  running: false,
  owner: null,
  latestModuleId: null,
  lastMetaFlushAt: 0,
})
const translateCache = (G.translateCache ??= new Map())
const translateFailCache = (G.translateFailCache ??= new Map())
const addLocks = (G.addLocks ??= new Map())
G.translateChain ??= Promise.resolve()

const MODULE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
G.latestModuleId = MODULE_ID
if (G.bootTimer) {
  clearTimeout(G.bootTimer)
  G.bootTimer = null
}

const POLL_INTERVAL_MS    = 10 * 60 * 1000
const META_FLUSH_MS       = 60 * 60 * 1000 // evita reescribir feeds.json cada 10 min solo por lastCheckAt
const MAX_FEEDS_PER_CHAT  = 10
const MAX_SEEN_GUIDS      = 300
const REQUEST_TIMEOUT     = 20_000
const MAX_FEED_BYTES      = 5 * 1024 * 1024
const MAX_IMAGE_BYTES     = 10 * 1024 * 1024
const MAX_REDIRECTS       = 5
const MAX_SEND_PER_TICK   = 3           // por revisión y feed; el resto espera en la cola
const SEND_DELAY_MS       = 1_500
const TRANSLATE_TIMEOUT   = 6_000
const TRANSLATE_RETRIES   = 2
const TRANSLATE_CACHE_MAX = 500
const TRANSLATE_FAIL_TTL  = 5 * 60 * 1000
const TRANSLATE_MIN_GAP   = 120
const VER_LIMIT           = 5
const MAX_DESC_LEN        = 400
const MAX_HEADER_LEN      = 40
const MAX_PENDING         = 60          // noticias en cola por feed
const MAX_ATTEMPTS        = 5           // intentos por noticia antes de descartarla (el último, sin multimedia)
const SEND_TIMEOUT_MS     = 180_000     // tope por envío (con AbortSignal real)
const MAX_ERR_LEN         = 140
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36'

const sleepSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {} }
const countFeeds = db => Object.values(db || {}).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0)

function parseDbContent(raw) {
  const parsed = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('formato inválido')
  return parsed
}

function readDbFile(file) {
  return parseDbContent(fs.readFileSync(file, 'utf8'))
}

// Un fallo de E/S pasajero (EIO, EMFILE, EBUSY…) no es un archivo corrupto: se reintenta antes de rendirse.
function readDbFileRetry(file) {
  let last
  for (let i = 0; i < 3; i++) {
    try { return readDbFile(file) } catch (e) {
      last = e
      if (e.code === 'ENOENT' || e instanceof SyntaxError || e.message === 'formato inválido') break
      sleepSync(80)
    }
  }
  throw last
}

// Aparta un archivo dañado (se conserva para poder revisarlo) en vez de dejar que se sobrescriba.
function quarantine(file) {
  if (!fs.existsSync(file)) return null
  const dest = `${file}.corrupto-${Date.now()}`
  try { fs.renameSync(file, dest); return dest } catch { return null }
}

function writeAtomic(file, content) {
  const temp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 6)}`
  try {
    const fd = fs.openSync(temp, 'w', 0o600)
    try { fs.writeFileSync(fd, content, 'utf8'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    fs.renameSync(temp, file)
  } catch (e) {
    try { fs.unlinkSync(temp) } catch {}
    throw e
  }
}

function loadRssDb() {
  if (G.db) return G.db
  let db
  try {
    db = readDbFileRetry(RSS_DB_PATH)
  } catch (e) {
    const missing = e.code === 'ENOENT'
    try {
      db = readDbFileRetry(RSS_BAK_PATH)
      const moved = missing ? null : quarantine(RSS_DB_PATH)
      console.warn(`[RSS] feeds.json ${missing ? 'no existe' : `ilegible (${e.message})`}; recuperado desde feeds.json.bak (${countFeeds(db)} feed(s))${moved ? `; el dañado quedó en ${path.basename(moved)}` : ''}`)
      try { writeAtomic(RSS_DB_PATH, JSON.stringify(db, null, 2)) } catch (we) { console.error('[RSS] no se pudo restaurar feeds.json:', we.message) }
    } catch {
      if (!missing) {
        const moved = quarantine(RSS_DB_PATH)
        console.error(`[RSS] feeds.json ilegible (${e.message}) y sin respaldo usable; ${moved ? `apartado en ${path.basename(moved)}` : 'no se pudo apartar'}. Se arranca vacío.`)
      }
      db = {}
      if (!missing) G.dbBlocked = true
    }
  }
  G.db = db
  return db
}

function saveRssDb() {
  if (G.dbBlocked) throw new Error('base RSS corrupta sin respaldo; guardado bloqueado')
  const json = JSON.stringify(loadRssDb(), null, 2)
  // Respaldo = la versión anterior validada, escrito de forma atómica.
  try {
    const prevRaw = fs.readFileSync(RSS_DB_PATH, 'utf8')
    parseDbContent(prevRaw)
    writeAtomic(RSS_BAK_PATH, prevRaw)
  } catch {}
  writeAtomic(RSS_DB_PATH, json)
  G.lastMetaFlushAt = Date.now()
}

function persist() {
  try { saveRssDb(); return true } catch (e) { console.error('[RSS] no se pudo guardar:', e.message); return false }
}

function getDB() {
  return loadRssDb()
}

// Lectura sin mutar la BD (evita crear claves vacías [] por cada chat que usa .rss list).
function readFeedsOf(chatId) {
  const db = getDB()
  return Array.isArray(db[chatId]) ? db[chatId] : []
}

function ensureFeedsOf(chatId) {
  const db = getDB()
  if (!Array.isArray(db[chatId])) db[chatId] = []
  return db[chatId]
}

function cleanupEmptyChat(chatId) {
  const db = getDB()
  if (Array.isArray(db[chatId]) && db[chatId].length === 0) delete db[chatId]
}

// ── Utilidades de URL y protección SSRF ──────────────────────────────────────

function isHttpUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u.trim())
}

const SENSITIVE_PARAM = /token|key|secret|pass|auth|sig|session|credential/i
function safeUrl(u = '') {
  try {
    const x = new URL(u)
    if (!x.search && !x.username && !x.password) return String(u)
    if (x.username) x.username = '***'
    if (x.password) x.password = '***'
    for (const k of [...x.searchParams.keys()]) {
      if (SENSITIVE_PARAM.test(k)) x.searchParams.set(k, '***')
    }
    return x.toString()
  } catch { return String(u) }
}

const errText = e => String(e?.message || e || 'error')
  .replace(/\s+/g, ' ')
  .replace(/https?:\/\/[^\s"'<>]+/gi, u => safeUrl(u))
  .trim()
  .slice(0, MAX_ERR_LEN)

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(n => parseInt(n, 10))
  if (parts.length !== 4 || parts.some(n => Number.isNaN(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && (b === 0 || b === 168)) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function expandIpv6(ip) {
  let clean = ip.toLowerCase()
  const v4Match = clean.match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (v4Match) {
    const octets = v4Match[2].split('.').map(n => parseInt(n, 10))
    if (octets.some(n => Number.isNaN(n) || n < 0 || n > 255)) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    clean = `${v4Match[1]}${hi}:${lo}`
  }
  const halves = clean.split('::')
  if (halves.length > 2) return null
  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = 8 - left.length - right.length
  if ((halves.length === 1 && missing !== 0) || missing < 0) return null
  const full = [...left, ...Array(missing).fill('0'), ...right]
  const groups = full.map(h => parseInt(h, 16))
  return groups.some(n => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : groups
}

function isPrivateIp(rawIp) {
  const ip = String(rawIp || '').replace(/^\[|\]$/g, '').toLowerCase()
  const family = net.isIP(ip)
  if (family === 4) return isPrivateIpv4(ip)
  if (family !== 6) return true
  const g = expandIpv6(ip)
  if (!g) return true
  const tailIpv4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`
  const first5Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0
  if (first5Zero && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true // :: y ::1
  if (first5Zero && (g[5] === 0xffff || g[5] === 0)) return isPrivateIpv4(tailIpv4) // ::ffff:0:0/96 y ::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4(tailIpv4) // NAT64 64:ff9b::/96
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 (ULA)
  if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10 (link-local)
  if ((g[0] & 0xff00) === 0xff00) return true // ff00::/8 (multicast)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true // 2001:db8::/32 (documentación)
  return false
}

const BLOCKED_HOSTS = /(?:^|\.)(?:localhost|local|internal|home\.arpa|test|invalid|example)$|^metadata(?:\.google\.internal)?$/i

async function assertSafeExternalUrl(rawUrl) {
  let parsed
  try {
    parsed = new URL(String(rawUrl || '').trim())
  } catch {
    throw new Error('URL inválida')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Solo se permiten URLs HTTP/HTTPS')
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '')
  if (!host || BLOCKED_HOSTS.test(host)) {
    throw new Error('Host interno o no permitido')
  }
  if (net.isIP(host)) {
    if (isPrivateIp(host)) throw new Error('Dirección IP privada o reservada no permitida')
    return parsed.href
  }
  let records
  try {
    records = await dns.lookup(host, { all: true, verbatim: true })
  } catch {
    throw new Error(`No se pudo resolver el host ${host}`)
  }
  if (!records.length || records.some(r => isPrivateIp(r.address))) {
    throw new Error('El host resuelve a una dirección privada o no permitida')
  }
  return parsed.href
}

async function safeAxiosGet(url, axiosOptions = {}, { maxRedirects = MAX_REDIRECTS, maxBytes = MAX_FEED_BYTES } = {}) {
  let current = String(url || '').trim()
  for (let hop = 0; hop <= maxRedirects; hop++) {
    current = await assertSafeExternalUrl(current)
    const res = await axios.get(current, {
      ...axiosOptions,
      maxRedirects: 0,
      maxContentLength: maxBytes,
      maxBodyLength: maxBytes,
      validateStatus: status => status >= 200 && status < 400,
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.location
      if (!location) throw new Error(`Redirección HTTP ${res.status} sin cabecera Location`)
      if (hop === maxRedirects) throw new Error('Demasiadas redirecciones')
      current = new URL(location, current).href
      continue
    }
    return { res, finalUrl: current }
  }
  throw new Error('Demasiadas redirecciones')
}

// ── Async / tiempo ───────────────────────────────────────────────────────────

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason || new Error('cancelado'))
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || new Error('cancelado'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function withTimeout(fn, ms) {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error('tiempo de espera agotado al enviar'))
  }, ms)
  const abortPromise = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => {
      reject(controller.signal.reason || new Error('tiempo de espera agotado al enviar'))
    }, { once: true })
  })
  return Promise.race([Promise.resolve().then(() => fn(controller.signal)), abortPromise]).finally(() => {
    clearTimeout(timer)
  })
}

function isAbortError(e) {
  return e?.name === 'AbortError' || e?.name === 'CanceledError' || e?.code === 'ERR_CANCELED'
}

function scheduleTranslateSlot(signal) {
  const task = G.translateChain.then(async () => {
    const gap = Date.now() - (G.lastTranslateAt || 0)
    if (gap < TRANSLATE_MIN_GAP) await sleep(TRANSLATE_MIN_GAP - gap, signal)
    G.lastTranslateAt = Date.now()
  })
  G.translateChain = task.catch(() => {})
  return task
}

function cacheSet(map, key, value, max = TRANSLATE_CACHE_MAX) {
  if (map.size >= max) map.delete(map.keys().next().value)
  map.set(key, value)
}

function looksSpanish(text) {
  const s = ` ${String(text || '').toLowerCase()} `
  if (/[¿¡ñ]/.test(s)) return true
  const hits = (s.match(/\b(?:el|la|los|las|del|de|en|un|una|para|por|con|sobre|tras|este|esta|nuevo|nueva|anuncio|estreno|temporada|episodio|cap[ií]tulo|anime|pel[ií]cula|m[aá]s)\b/g) || []).length
  return hits >= 2
}

async function translateText(text, { retries = TRANSLATE_RETRIES, signal } = {}) {
  if (!text) return text
  const input = String(text).trim()
  if (!input || input.length <= 2 || !/[a-zA-ZÀ-ÿ]/.test(input)) return text

  const cached = translateCache.get(input)
  if (cached) return cached

  const failUntil = translateFailCache.get(input)
  if (failUntil && failUntil > Date.now()) return text

  for (let i = 0; i <= retries; i++) {
    if (signal?.aborted) return text
    try {
      await scheduleTranslateSlot(signal)
      const res = await axios.get('https://translate.googleapis.com/translate_a/single', {
        params: {
          client: 'gtx',
          sl: 'auto',
          tl: 'es',
          hl: 'es',
          dt: 't',
          q: input,
        },
        timeout: TRANSLATE_TIMEOUT,
        signal,
        headers: {
          'User-Agent': UA,
          'Accept': 'application/json,text/plain,*/*',
          'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8',
        },
      })

      const payload = typeof res.data === 'string' ? JSON.parse(res.data) : res.data
      const chunks = payload?.[0]
      if (Array.isArray(chunks) && chunks.length) {
        let translated = ''
        for (const chunk of chunks) {
          if (Array.isArray(chunk) && typeof chunk[0] === 'string') {
            translated += chunk[0]
          }
        }
        translated = translated.trim()
        if (translated) {
          cacheSet(translateCache, input, translated)
          translateFailCache.delete(input)
          return translated
        }
      }
    } catch (e) {
      if (isAbortError(e) || signal?.aborted) return text
      const status = e?.response?.status
      if (status && status >= 400 && status < 500 && status !== 429) break
      if (i < retries) {
        try { await sleep(500 * (i + 1), signal) } catch { return text }
      }
    }
  }

  // Respaldo MyMemory solo cuando el texto no parece español y entra en su límite (~500 chars).
  if (!signal?.aborted && !looksSpanish(input) && input.length <= 480) {
    try {
      await scheduleTranslateSlot(signal)
      const fallback = await axios.get('https://api.mymemory.translated.net/get', {
        params: { q: input, langpair: 'en|es' },
        timeout: TRANSLATE_TIMEOUT,
        signal,
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      })
      const translated = fallback.data?.responseData?.translatedText?.trim()
      if (
        fallback.data?.responseStatus === 200
        && translated
        && !/MYMEMORY WARNING|INVALID LANGUAGE/i.test(translated)
      ) {
        cacheSet(translateCache, input, translated)
        translateFailCache.delete(input)
        return translated
      }
    } catch (error) {
      if (!isAbortError(error)) {
        console.warn(`[RSS Traducción] Google y MyMemory no respondieron: ${errText(error)}`)
      }
    }
  }

  cacheSet(translateFailCache, input, Date.now() + TRANSLATE_FAIL_TTL, 200)
  return text
}

// ── Permisos ─────────────────────────────────────────────────────────────────

async function canManageGroup(sock, m, isOwner) {
  if (isOwner) return true
  if (!m?.isGroup || !m?.sender) return false
  const metadata = await sock?.groupMetadata?.(m.chat).catch(() => null)
  const senderBase = String(m.sender).split('@')[0].split(':')[0]
  const participant = metadata?.participants?.find((p) => [p.id, p.lid, p.phoneNumber]
    .filter(Boolean)
    .some((jid) => String(jid).split('@')[0].split(':')[0] === senderBase))
  return participant?.admin === 'admin' || participant?.admin === 'superadmin'
}

// ── Parsing XML / HTML / Media ───────────────────────────────────────────────

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
}

function decodeEntities(value = '') {
  return String(value).replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (match, ent) => {
    const lower = ent.toLowerCase()
    if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower]
    if (lower.startsWith('#')) {
      const code = lower.startsWith('#x') ? parseInt(lower.slice(2), 16) : parseInt(lower.slice(1), 10)
      if (Number.isInteger(code) && code >= 32 && code <= 0x10FFFF && (code < 0xD800 || code > 0xDFFF)) {
        return String.fromCodePoint(code)
      }
      return ''
    }
    return match
  })
}

// Una sola pasada: protege CDATA escapándolo como texto XML válido (conservando las
// etiquetas internas como texto para extraer imágenes y descripciones sin romper xmlMode)
// y sanea "&" sueltas y "&nbsp;" únicamente fuera de CDATA.
function prepareXml(raw) {
  return String(raw || '')
    .replace(/^\uFEFF/, '')
    .replace(
      /<!\[CDATA\[([\s\S]*?)\]\]>|&nbsp;|&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);)/gi,
      (match, cdata) => {
        if (cdata !== undefined) {
          return cdata
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
        }
        return match.toLowerCase() === '&nbsp;' ? '&#160;' : '&amp;'
      }
    )
}

function parseSrcsetUrls(srcset = '') {
  const urls = []
  const re = /(?:^|,\s*)(\S+)(?:\s+\d+(?:\.\d+)?[wx])?(?=\s*(?:,|$))/g
  for (const m of String(srcset).matchAll(re)) {
    if (m[1]) urls.push(m[1])
  }
  return urls
}

function extractHtmlImageUrls(html = '') {
  if (!html) return []
  const urls = []
  const add = value => {
    const url = decodeEntities(value).trim()
    if (url && !urls.includes(url)) urls.push(url)
  }
  try {
    const $frag = cheerio.load(String(html), null, false)
    $frag('img').each((_, el) => {
      for (const attr of ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-image']) {
        const val = $frag(el).attr(attr)
        if (val) add(val)
      }
      const srcset = $frag(el).attr('srcset') || $frag(el).attr('data-srcset')
      if (srcset) {
        for (const u of parseSrcsetUrls(srcset)) add(u)
      }
    })
  } catch {
    for (const m of String(html).matchAll(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) {
      add(m[1])
    }
  }
  return urls
}

function cleanTitle(raw) {
  if (!raw) return ''
  const s = String(raw)
    .replace(/<\/?(?:b|i|em|strong|span|a|p|br|div|font|h\d|img|small|sup|sub|u|s|code)\b[^>]*>/gi, ' ')
  return decodeEntities(s).replace(/\s+/g, ' ').trim()
}

function cleanDesc(raw) {
  if (!raw) return ''
  let s = String(raw)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/h\d|\/tr)\b[^>]*>/gi, ' ')
  try {
    s = cheerio.load(s, null, false).text()
  } catch {
    s = decodeEntities(s.replace(/<[^>]+>/g, ' '))
  }
  return s.replace(/[\u00a0\s]+/g, ' ').trim()
}

function trimDesc(s, max = MAX_DESC_LEN) {
  if (!s) return ''
  if (s.length <= max) return s
  return s.slice(0, max).replace(/\s+\S*$/, '').trimEnd() + '…'
}

function stripTitlePrefix(desc, title) {
  if (!desc || !title) return desc
  const dl = desc.toLowerCase()
  const tl = title.toLowerCase()
  if (dl === tl) return ''
  if (dl.startsWith(tl)) {
    return desc.slice(title.length).replace(/^[\s\-–—:|.]+/, '').trim()
  }
  return desc
}

function localName(tagName = '') {
  const parts = String(tagName).split(':')
  return parts[parts.length - 1].toLowerCase()
}

function isTrackingImage(url) {
  return /feedburner\.com\/~|(?:^|[/?&._-])(?:1x1|pixel|spacer|blank)\.(?:gif|png)(?:[?#]|$)/i.test(url)
}

function sanitizeWaInline(text, stripChars) {
  let out = String(text || '').replace(/[\r\n]+/g, ' ')
  if (stripChars) out = out.replace(stripChars, ' ')
  return out.replace(/\s+/g, ' ').trim()
}

// Identidad estable de una noticia: su link sin lo que cambia entre lecturas
// (http/https, www, #fragmento, barra final, utm_*, fbclid…).
const TRACKING_PARAM = /^(utm_.+|fbclid|gclid|yclid|msclkid|igshid|mc_cid|mc_eid|ref_src|_ga|_gl)$/i
function linkKey(u) {
  if (!isHttpUrl(u)) return ''
  try {
    const x = new URL(u)
    const params = [...x.searchParams.entries()]
      .filter(([k]) => !TRACKING_PARAM.test(k))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    const qs = params.length ? '?' + params.map(([k, v]) => `${k}=${v}`).join('&') : ''
    return `${x.hostname.toLowerCase().replace(/^www\./, '')}${x.pathname.replace(/\/+$/, '')}${qs}`
  } catch { return String(u).trim() }
}

function finalizeItems(raw) {
  const count = new Map()
  for (const it of raw) {
    const k = linkKey(it.link)
    if (k) count.set(k, (count.get(k) || 0) + 1)
  }
  const out = []
  for (const { rawGuid, ...it } of raw) {
    const k = linkKey(it.link)
    const unique = !!k && count.get(k) === 1
    const guid = unique ? k : (rawGuid || (k ? `${k}#${it.title}` : ''))
    if (!guid) continue
    const aliases = [...new Set([rawGuid, unique ? it.link : ''].filter(a => a && a !== guid))]
    out.push({ ...it, guid, aliases })
  }
  return out
}

const VIDEO_EXT_RE = /\.(?:mp4|webm|mov)(?:[?#]|$)/i
const IMAGE_EXT_RE = /\.(?:jpe?g|png|gif|webp|avif)(?:[?#]|$)/i
const NON_MEDIA_EXT_RE = /\.(?:mp3|m4a|ogg|wav|flac|aac|pdf|zip|rar|7z|epub)(?:[?#]|$)/i

async function fetchFeed(url, { signal } = {}) {
  const { res, finalUrl } = await safeAxiosGet(url, {
    timeout: REQUEST_TIMEOUT,
    responseType: 'text',
    transformResponse: [data => data],
    signal,
    headers: {
      'User-Agent': UA,
      'Accept': 'application/rss+xml,application/atom+xml,application/xml,text/xml,*/*',
      'Cache-Control': 'no-cache',
    },
  }, { maxBytes: MAX_FEED_BYTES })

  const rawData = Buffer.isBuffer(res.data) ? res.data.toString('utf8') : res.data
  if (typeof rawData !== 'string') {
    throw new Error('La respuesta del feed no es texto XML válido')
  }

  const xml = prepareXml(rawData)
  const $ = cheerio.load(xml, { xmlMode: true })

  // Conserva HTML interno tanto si venía en CDATA/escapado (.text()) como si venía inline (.html()).
  const rawContentOf = node => {
    if (!node || !node.length) return ''
    return node.children().length > 0 ? (node.html() || '') : node.text()
  }

  const findByLocal = (el, name) => {
    const target = name.toLowerCase()
    const matches = []
    $(el).children().each((_, child) => {
      if (localName(child.tagName) === target) matches.push(child)
    })
    return matches
  }

  const channelTitle = cleanTitle(
    $('channel > title').first().text() || $('feed > title').first().text() || ''
  )

  const extractLink = el => {
    const links = findByLocal(el, 'link')
    for (const ln of links) {
      const text = $(ln).text().trim()
      if (isHttpUrl(text)) return text
    }
    for (const ln of links) {
      const rel = ($(ln).attr('rel') || '').toLowerCase()
      const href = ($(ln).attr('href') || '').trim()
      if (rel === 'alternate' && isHttpUrl(href)) return href
    }
    for (const ln of links) {
      const rel = ($(ln).attr('rel') || '').toLowerCase()
      const href = ($(ln).attr('href') || '').trim()
      if (rel !== 'enclosure' && rel !== 'self' && isHttpUrl(href)) return href
    }
    return ''
  }

  const extractMedia = (el, htmlSources = []) => {
    const images = []
    const videos = []
    const add = (list, value, { allowTracking = false } = {}) => {
      const cleaned = decodeEntities(value).trim()
      if (!cleaned) return
      let resolved = cleaned
      try { resolved = new URL(cleaned, finalUrl || url).href } catch {}
      if (!isHttpUrl(resolved)) return
      if (!allowTracking && isTrackingImage(resolved)) return
      if (!list.includes(resolved)) list.push(resolved)
    }

    $(el).find('*').each((_, node) => {
      const name = localName(node.tagName)
      const isAtomEnclosure = name === 'link' && ($(node).attr('rel') || '').toLowerCase() === 'enclosure'
      if (!['enclosure', 'content', 'thumbnail', 'image', 'img'].includes(name) && !isAtomEnclosure) return

      const mediaUrl = $(node).attr('url') || $(node).attr('src') || $(node).attr('href') || ''
      if (!mediaUrl) return

      const type = ($(node).attr('type') || '').toLowerCase()
      const medium = ($(node).attr('medium') || '').toLowerCase()
      const isNonMedia = type.startsWith('audio/') || type.startsWith('application/') || NON_MEDIA_EXT_RE.test(mediaUrl)
      if (isNonMedia) return

      const isVideo = type.startsWith('video/') || medium === 'video' || VIDEO_EXT_RE.test(mediaUrl)
      const isImage = type.startsWith('image/') || medium === 'image' || IMAGE_EXT_RE.test(mediaUrl)
        || name === 'thumbnail' || name === 'image'

      if (isVideo) add(videos, mediaUrl, { allowTracking: true })
      else if (isImage) add(images, mediaUrl)
    })

    for (const srcHtml of htmlSources) {
      for (const imgUrl of extractHtmlImageUrls(srcHtml)) add(images, imgUrl)
    }

    return { img: images[0] || null, images, video: videos[0] || null }
  }

  const extractDate = el => {
    const pubDate = findByLocal(el, 'pubDate')[0]
    if (pubDate) {
      const t = $(pubDate).text().trim()
      if (t) return t
    }
    const dcDate = findByLocal(el, 'date')[0]
    if (dcDate) {
      const t = $(dcDate).text().trim()
      if (t) return t
    }
    return ''
  }

  const pickDesc = (primaryRaw, encodedRaw) => {
    const desc1 = cleanDesc(primaryRaw)
    const desc2 = cleanDesc(encodedRaw)
    if (desc1.length >= 40) return desc1
    if (desc2.length >= 40) return desc2
    return desc1 || desc2
  }

  const raw = []

  $('item').each((_, el) => {
    const title = cleanTitle($(findByLocal(el, 'title')[0]).text())
    const link = extractLink(el)
    const rawGuid = $(findByLocal(el, 'guid')[0]).text().trim()
    const pubDate = extractDate(el)
    const descRaw = rawContentOf($(findByLocal(el, 'description')[0]))
    const encodedRaw = rawContentOf($(findByLocal(el, 'encoded')[0]))
    const desc = pickDesc(descRaw, encodedRaw)
    const { img, images, video } = extractMedia(el, [encodedRaw, descRaw])
    if (title && (link || rawGuid)) raw.push({ title, link, rawGuid, pubDate, img, images, video, desc })
  })

  if (!raw.length) {
    $('entry').each((_, el) => {
      const title = cleanTitle($(findByLocal(el, 'title')[0]).text())
      const link = extractLink(el)
      const rawGuid = $(findByLocal(el, 'id')[0]).text().trim()
      const pubDate = $(findByLocal(el, 'published')[0]).text().trim() || $(findByLocal(el, 'updated')[0]).text().trim()
      const contentRaw = rawContentOf($(findByLocal(el, 'content')[0]))
      const summaryRaw = rawContentOf($(findByLocal(el, 'summary')[0]))
      const desc = pickDesc(contentRaw, summaryRaw)
      const { img, images, video } = extractMedia(el, [contentRaw, summaryRaw])
      if (title && (link || rawGuid)) raw.push({ title, link, rawGuid, pubDate, img, images, video, desc })
    })
  }

  return { items: finalizeItems(raw), channelTitle }
}

// ── Formato y envío ──────────────────────────────────────────────────────────

function formatDate(pubDate) {
  if (!pubDate) return ''
  const d = new Date(pubDate)
  if (isNaN(d)) return ''
  try {
    return new Intl.DateTimeFormat('es-MX', { day: '2-digit', month: 'short', year: 'numeric' }).format(d)
  } catch {
    return d.toISOString().slice(0, 10)
  }
}

function capitalize(s = '') {
  return s.charAt(0).toUpperCase() + s.slice(1)
}

function buildMessage(feed, item, translatedLabel, translatedTitle, translatedDesc, index = 0, total = 0) {
  const dateStr = formatDate(item.pubDate)
  const counter = total > 0 ? ` | ${index}/${total}` : ''
  const header = sanitizeWaInline(translatedLabel || feed.label || 'RSS', /\*/g).toUpperCase().slice(0, MAX_HEADER_LEN) || 'RSS'
  const safeTitle = sanitizeWaInline(translatedTitle || item.title || '', /[_*~]/g)

  const lines = [
    `*[ 📰 ${header}${counter} ]*`,
    ``,
    ` _📍${safeTitle}_`,
    ``,
    `• *Fecha:* \`${dateStr || '—'}\``,
  ]

  if (translatedDesc) {
    lines.push('')
    lines.push(`> ${translatedDesc}`)
  }

  if (item.link) {
    lines.push('')
    lines.push(`*✨ Fuente:*`)
    lines.push('')
    lines.push(item.link)
  }

  return lines.join('\n')
}

// Errores de conexión de WhatsApp (no de la noticia): no deben gastar intentos de ninguna noticia.
function isConnError(e) {
  const code = e?.output?.statusCode ?? e?.statusCode
  if ([408, 428, 503, 515].includes(code)) return true
  return /connection (closed|lost|terminated)|timed out|not open|stream errored|socket closed/i.test(String(e?.message || ''))
}

function videoMimeFromUrl(url = '') {
  const clean = String(url).split(/[?#]/)[0].toLowerCase()
  if (clean.endsWith('.webm')) return 'video/webm'
  if (clean.endsWith('.mov')) return 'video/quicktime'
  return 'video/mp4'
}

function isSockOpen(conn) {
  const ws = conn?.ws
  if (!ws) return true
  if (typeof ws.isOpen === 'boolean') return ws.isOpen
  if (typeof ws.readyState === 'number') return ws.readyState === 1
  return true
}

async function sendItem(conn, chatId, feed, item, index = 0, total = 0, signal = undefined) {
  let descClean = cleanDesc(item.desc || '')
  descClean = stripTitlePrefix(descClean, item.title)
  descClean = trimDesc(descClean)

  const [translatedLabel, translatedTitle, translatedDesc] = await Promise.all([
    translateText(feed.label || 'RSS', { signal }),
    translateText(item.title, { signal }),
    descClean ? translateText(descClean, { signal }) : Promise.resolve(''),
  ])

  if (signal?.aborted) throw signal.reason || new Error('tiempo de espera agotado al enviar')
  if (!isSockOpen(conn)) throw new Error('WhatsApp connection closed')

  const text = buildMessage(feed, item, translatedLabel, translatedTitle, translatedDesc, index, total)
  const sendText = () => {
    if (signal?.aborted) throw signal.reason || new Error('tiempo de espera agotado al enviar')
    return conn.sendMessage(chatId, { text })
  }

  const sendMedia = async () => {
    if (item.video) {
      await assertSafeExternalUrl(item.video)
      if (signal?.aborted) throw signal.reason || new Error('tiempo de espera agotado al enviar')
      await conn.sendMessage(chatId, {
        video: { url: item.video },
        caption: text,
        mimetype: videoMimeFromUrl(item.video),
      })
      return
    }
    const candidates = [...new Set([...(item.images || []), item.img].filter(isHttpUrl))]
    for (const candidate of candidates) {
      if (signal?.aborted) throw signal.reason || new Error('tiempo de espera agotado al enviar')
      try {
        const { res: imageResponse } = await safeAxiosGet(candidate, {
          responseType: 'arraybuffer',
          timeout: REQUEST_TIMEOUT,
          signal,
          headers: {
            'User-Agent': UA,
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
        }, { maxBytes: MAX_IMAGE_BYTES })
        const contentType = String(imageResponse.headers['content-type'] || '').toLowerCase()
        if (contentType && (!contentType.startsWith('image/') || contentType.includes('svg'))) {
          throw new Error(`content-type ${contentType}`)
        }
        const buffer = Buffer.from(imageResponse.data)
        if (!buffer.length) throw new Error('respuesta vacía')
        if (signal?.aborted) throw signal.reason || new Error('tiempo de espera agotado al enviar')
        await conn.sendMessage(chatId, { image: buffer, caption: text })
        return
      } catch (error) {
        if (isAbortError(error) || signal?.aborted) throw error
        console.warn(`[RSS Imagen] no se pudo descargar ${safeUrl(candidate)}: ${errText(error)}`)
      }
    }
    throw new Error('No se pudo descargar ninguna imagen válida')
  }

  if (!item.video && !item.img) return sendText()
  try {
    await sendMedia()
  } catch (e) {
    if (isAbortError(e) || signal?.aborted || isConnError(e)) throw e
    console.warn(`[RSS] multimedia falló (${errText(e)}); se envía solo el texto`)
    await sendText()
  }
}

// ── Cola y entrega ───────────────────────────────────────────────────────────

function ago(ts) {
  if (!ts) return ''
  const min = Math.max(0, Math.round((Date.now() - ts) / 60000))
  if (min < 1) return 'hace menos de 1 min'
  if (min < 60) return `hace ${min} min`
  if (min < 1440) return `hace ${Math.round(min / 60)} h`
  return `hace ${Math.round(min / 1440)} d`
}

function markSeen(feed, ids) {
  feed.seenGuids = [...new Set([...ids, ...(Array.isArray(feed.seenGuids) ? feed.seenGuids : [])])].slice(0, MAX_SEEN_GUIDS)
}

function slimItem(it) {
  return {
    title: String(it.title || '').slice(0, 300),
    link: it.link || '',
    guid: it.guid,
    aliases: Array.isArray(it.aliases) ? it.aliases.slice(0, 4) : (it.altGuid ? [it.altGuid] : []),
    pubDate: it.pubDate || '',
    img: it.img || null,
    images: Array.isArray(it.images) ? it.images.slice(0, 4) : [],
    video: it.video || null,
    desc: trimDesc(String(it.desc || ''), 800),
    attempts: it.attempts || 0,
    ...(it.nextRetryAt ? { nextRetryAt: it.nextRetryAt } : {}),
    ...(it.lastError ? { lastError: it.lastError } : {}),
  }
}

function loadPending(feed) {
  const out = []
  const ids = new Set()
  for (const p of Array.isArray(feed.pendingItems) ? feed.pendingItems : []) {
    if (!p || typeof p !== 'object' || !p.guid || !p.title || ids.has(p.guid)) continue
    ids.add(p.guid)
    out.push(slimItem(p))
  }
  return out
}

function oldestFirst(list) {
  const t = list.map(i => Date.parse(i.pubDate))
  if (t.every(Number.isFinite)) return list.map((i, n) => [i, t[n]]).sort((a, b) => a[1] - b[1]).map(x => x[0])
  return [...list].reverse()
}

async function deliverFeed(conn, chatId, feed, items, fetchError) {
  feed.lastCheckAt = Date.now()
  let tickError = fetchError || ''
  let errKind = fetchError ? 'read' : ''
  let sentCount = 0
  let down = false
  let changed = false

  if (items && !(Array.isArray(feed.seenGuids) && feed.seenGuids.length)) {
    markSeen(feed, items.map(i => i.guid))
    feed.pendingItems = []
    if (!tickError && feed.lastErrorKind !== 'drop') {
      if (feed.lastError) changed = true
      feed.lastError = ''; feed.lastErrorAt = 0; feed.lastErrorKind = ''
    }
    return { status: 'ok', changed: true, sent: 0, pending: 0, error: tickError }
  }

  const seen = new Set(feed.seenGuids || [])
  const pending = loadPending(feed).filter(p => !seen.has(p.guid))
  const pendingIds = new Set(pending.map(p => p.guid))
  const migrated = []
  let fresh = []
  if (items) {
    fresh = items.filter(i => {
      if (seen.has(i.guid) || pendingIds.has(i.guid)) return false
      if (i.aliases.some(a => seen.has(a))) { migrated.push(i.guid); return false }
      return true
    })
    if (migrated.length) markSeen(feed, migrated)
  }

  const prevPendingLen = Array.isArray(feed.pendingItems) ? feed.pendingItems.length : 0
  const queue = [...pending, ...oldestFirst(fresh)].slice(0, MAX_PENDING)
  feed.pendingItems = queue.map(slimItem)
  if (fresh.length || migrated.length || feed.pendingItems.length !== prevPendingLen) {
    changed = true
    persist()
  }

  const batch = feed.pendingItems.filter(p => !p.nextRetryAt || p.nextRetryAt <= Date.now()).slice(0, MAX_SEND_PER_TICK)
  for (let k = 0; k < batch.length; k++) {
    if (!getDB()[chatId]?.includes(feed)) break
    if (!isSockOpen(conn)) {
      down = true
      tickError = 'WhatsApp desconectado; se reintenta en la siguiente revisión'
      errKind = 'send'
      break
    }
    const it = batch[k]
    const toSend = it.attempts >= MAX_ATTEMPTS - 1 ? { ...it, img: null, images: [], video: null } : it
    try {
      await withTimeout(
        signal => sendItem(conn, chatId, feed, toSend, k + 1, batch.length, signal),
        SEND_TIMEOUT_MS
      )
      feed.pendingItems = feed.pendingItems.filter(p => p !== it)
      markSeen(feed, [it.guid])
      sentCount++
      changed = true
      persist()
      await sleep(SEND_DELAY_MS)
    } catch (e) {
      console.error(`[RSS Send] ${chatId}:`, errText(e))
      if (isConnError(e)) {
        down = true
        tickError = `Envío interrumpido: ${errText(e)}`
        errKind = 'send'
        break
      }
      it.attempts = (it.attempts || 0) + 1
      it.nextRetryAt = Date.now() + Math.min(60, 2 ** it.attempts) * 60_000
      it.lastError = errText(e)
      tickError = `Envío falló: ${it.lastError}`
      errKind = 'send'
      if (it.attempts >= MAX_ATTEMPTS) {
        feed.pendingItems = feed.pendingItems.filter(p => p !== it)
        markSeen(feed, [it.guid])
        tickError = `Descartada tras ${MAX_ATTEMPTS} intentos: «${it.title.slice(0, 50)}» (${it.lastError})`
        errKind = 'drop'
      } else {
        feed.pendingItems = [...feed.pendingItems.filter(p => p !== it), it]
      }
      changed = true
      persist()
    }
  }

  if (tickError) {
    if (feed.lastError !== tickError || feed.lastErrorKind !== errKind) changed = true
    feed.lastError = tickError
    feed.lastErrorAt = Date.now()
    feed.lastErrorKind = errKind
  } else if (feed.lastError) {
    const k = feed.lastErrorKind || 'send'
    const clear = k === 'read' ? !!items : k === 'drop' ? sentCount > 0 : (!feed.pendingItems.length || sentCount > 0)
    if (clear) {
      feed.lastError = ''; feed.lastErrorAt = 0; feed.lastErrorKind = ''
      changed = true
    }
  }
  if (sentCount || feed.pendingItems.length) {
    console.log(`[RSS] ${feed.label}: ${sentCount} enviada(s), ${feed.pendingItems.length} en cola`)
  }
  return {
    status: down ? 'down' : 'ok',
    changed,
    sent: sentCount,
    pending: feed.pendingItems.length,
    error: tickError,
  }
}

async function checkAllFeeds({ chatId = null } = {}) {
  if (G.running) return { status: 'busy', checked: 0, sent: 0, pending: 0, errors: 0, sampleError: '' }
  G.running = true
  let dirty = false
  let checked = 0
  let sent = 0
  let pending = 0
  let errors = 0
  let sampleError = ''

  try {
    const conn = global.sock
    const db = getDB()
    if (!conn || !db || !isSockOpen(conn)) {
      return { status: 'offline', checked: 0, sent: 0, pending: 0, errors: 0, sampleError: '' }
    }

    const entries = chatId ? [[chatId, readFeedsOf(chatId)]] : Object.entries(db)
    const urlMap = new Map()
    for (const [cid, feeds] of entries) {
      if (!Array.isArray(feeds) || !feeds.length) continue
      for (const feed of feeds) {
        if (!feed?.url || feed.paused) continue
        if (!urlMap.has(feed.url)) urlMap.set(feed.url, [])
        urlMap.get(feed.url).push({ chatId: cid, feed })
      }
    }

    outer: for (const [url, subscribers] of urlMap.entries()) {
      let items = null
      let fetchError = ''
      try {
        ;({ items } = await fetchFeed(url))
        if (!items.length) fetchError = 'El feed no devolvió noticias'
      } catch (e) {
        items = null
        fetchError = `Lectura: ${errText(e)}`
        if (e.code !== 'ECONNRESET') console.error(`[RSS Error] ${safeUrl(url)}:`, errText(e))
      }

      for (const { chatId: cid, feed } of subscribers) {
        if (!db[cid]?.includes(feed)) continue
        const res = await deliverFeed(conn, cid, feed, items, fetchError)
        checked++
        sent += res.sent
        pending += res.pending
        if (res.error) {
          errors++
          if (!sampleError) sampleError = `${feed.label}: ${res.error}`
        }
        if (res.changed) dirty = true
        if (res.status === 'down') break outer
      }
    }
  } finally {
    G.running = false
    const metaDue = checked > 0 && Date.now() - (G.lastMetaFlushAt || 0) >= META_FLUSH_MS
    if (dirty || metaDue) persist()
  }
  return { status: 'ok', checked, sent, pending, errors, sampleError }
}

function startPoller() {
  if (G.latestModuleId !== MODULE_ID) return
  const reloaded = G.started
  if (G.timer) clearInterval(G.timer)
  if (G.initTimer) clearTimeout(G.initTimer)
  G.started = true
  G.owner = MODULE_ID
  console.log(reloaded ? '[RSS] Poller activo ✓ (relevado tras recarga del plugin)' : '[RSS] Poller activo ✓')
  const db = loadRssDb()
  console.log(`[RSS] Datos en ${RSS_DIR}: ${Object.keys(db).length} chat(s), ${countFeeds(db)} feed(s)`)

  G.initTimer = setTimeout(() => {
    if (G.owner !== MODULE_ID) return
    checkAllFeeds().catch(e => console.error('[RSS Poller init]', errText(e)))
  }, 30_000)

  G.timer = setInterval(() => {
    if (G.owner !== MODULE_ID) return
    checkAllFeeds().catch(e => console.error('[RSS Poller tick]', errText(e)))
  }, POLL_INTERVAL_MS)
}

// ── Comandos ─────────────────────────────────────────────────────────────────

const ALIASES = {
  add: 'add', agregar: 'add', a: 'add', '+': 'add',
  del: 'del', delete: 'del', borrar: 'del', eliminar: 'del', quitar: 'del', d: 'del', '-': 'del',
  list: 'list', lista: 'list', ls: 'list', l: 'list',
  ver: 'ver', info: 'ver', ultimas: 'ver', 'últimas': 'ver', ultima: 'ver', 'última': 'ver', v: 'ver',
  pause: 'pause', pausar: 'pause', p: 'pause',
  resume: 'resume', reanudar: 'resume', reanuda: 'resume', r: 'resume',
  check: 'check', buscar: 'check', actualizar: 'check', actualiza: 'check', c: 'check',
  test: 'test', probar: 'test', prueba: 'test', t: 'test',
  all: 'all', todos: 'all', global: 'all', g: 'all',
}

function menu(prefix) {
  return [
    `📡 *Comandos RSS*`,
    `━━━━━━━━━━━━━━━━`,
    `*${prefix}rss* → este menú`,
    `*${prefix}rss <url>* → agregar feed`,
    `*${prefix}rss list* → ver feeds`,
    `*${prefix}rss ver [n]* → últimas ${VER_LIMIT} noticias (imagen + descripción)`,
    `*${prefix}rss del <n>* → borrar feed`,
    `*${prefix}rss pause <n>* → pausar`,
    `*${prefix}rss resume <n>* → reanudar`,
    `*${prefix}rss check* → buscar novedades en este chat`,
    `*${prefix}rss check all* → revisar todos los chats (owner)`,
    `*${prefix}rss test [n]* → enviar último item aquí`,
    `*${prefix}rss all* → enviar último a todos (owner)`,
    ``,
    `_El [n] es el número del feed (mira_ *${prefix}rss list*_)_.`,
  ].join('\n')
}

function pickFeed(feeds, arg) {
  const n = parseInt(arg || '1', 10) - 1
  if (isNaN(n) || !feeds[n]) return null
  return { idx: n, feed: feeds[n] }
}

function normalizeFeedUrl(u) {
  try {
    const x = new URL(u)
    x.hash = ''
    return x.href.replace(/\/+$/, '').toLowerCase()
  } catch { return String(u).toLowerCase() }
}

async function doAdd(m, canManage, usedPrefix, url) {
  while (addLocks.get(m.chat)) await addLocks.get(m.chat)
  let release
  addLocks.set(m.chat, new Promise(r => { release = r }))
  try { return await doAddLocked(m, canManage, usedPrefix, url) }
  finally { addLocks.delete(m.chat); release() }
}

async function doAddLocked(m, canManage, usedPrefix, url) {
  if (!canManage) return m.reply('⛔ Solo administradores.')
  if (!isHttpUrl(url)) return m.reply(`Ejemplo: *${usedPrefix}rss <url>*`)
  try {
    await assertSafeExternalUrl(url)
  } catch (e) {
    return m.reply(`⛔ URL no permitida: ${errText(e)}`)
  }
  const currentFeeds = readFeedsOf(m.chat)
  if (currentFeeds.some(f => normalizeFeedUrl(f.url) === normalizeFeedUrl(url))) return m.reply('⚠️ Ya está en la lista.')
  if (currentFeeds.length >= MAX_FEEDS_PER_CHAT) return m.reply(`⚠️ Límite alcanzado (${MAX_FEEDS_PER_CHAT}).`)
  await m.reply('⏳ Verificando...')
  try {
    const { items, channelTitle } = await fetchFeed(url)
    if (!items.length) return m.reply('❌ No se encontraron noticias en ese feed.')
    const label = channelTitle || new URL(url).hostname
    const feeds = ensureFeedsOf(m.chat)
    feeds.push({ url, label, seenGuids: items.map(i => i.guid).slice(0, MAX_SEEN_GUIDS), pendingItems: [], paused: false })
    if (!persist()) {
      feeds.pop()
      cleanupEmptyChat(m.chat)
      return m.reply('❌ No pude guardar el feed en disco, así que no se agregó. Revisa los logs del bot.')
    }
    return m.reply(`✅ Agregado: *${capitalize(label)}*\n📌 ${items.length} items. Notificará solo los nuevos.`)
  } catch (e) {
    return m.reply(`❌ No se pudo conectar: ${errText(e)}`)
  }
}

async function showLatest(m, conn, chatId, feeds, arg) {
  if (!feeds.length) return m.reply('❌ No hay feeds. Agrega uno con *.rss <url>*')
  const p = pickFeed(feeds, arg)
  if (!p) return m.reply('❌ Número inválido. Mira *.rss list*')
  if (!isSockOpen(conn)) return m.reply('⚠️ WhatsApp no está conectado ahora mismo.')
  await m.reply(`⏳ Enviando últimas ${VER_LIMIT} de *${p.feed.label}*...`)
  let items
  try {
    ;({ items } = await fetchFeed(p.feed.url))
  } catch (e) {
    return m.reply(`❌ Error al conectar: ${errText(e)}`)
  }
  if (!items.length) return m.reply('❌ El feed no tiene items.')
  const top = items.slice(0, VER_LIMIT)
  for (let k = 0; k < top.length; k++) {
    if (!isSockOpen(conn)) return m.reply('⚠️ Conexión interrumpida; envío detenido.')
    try {
      await withTimeout(
        signal => sendItem(conn, chatId, p.feed, top[k], k + 1, top.length, signal),
        SEND_TIMEOUT_MS
      )
      await sleep(SEND_DELAY_MS)
    } catch (e) {
      console.error(`[rss ver send] ${chatId}:`, errText(e))
      await conn.sendMessage(chatId, { text: `⚠️ Error al enviar item ${k + 1}: ${errText(e)}` }).catch(() => {})
    }
  }
  return m.reply('✅ Listo.')
}

async function testHere(m, conn, chatId, feeds, arg) {
  if (!feeds.length) return m.reply('❌ No hay feeds.')
  if (!isSockOpen(conn)) return m.reply('⚠️ WhatsApp no está conectado ahora mismo.')
  if (arg) {
    const p = pickFeed(feeds, arg)
    if (!p) return m.reply('❌ Número inválido.')
    try {
      const { items } = await fetchFeed(p.feed.url)
      if (!items.length) return m.reply('❌ Sin items.')
      await withTimeout(
        signal => sendItem(conn, chatId, p.feed, items[0], 1, 1, signal),
        SEND_TIMEOUT_MS
      )
      return m.reply('✅ Enviado.')
    } catch (e) {
      return m.reply(`❌ ${errText(e)}`)
    }
  }
  const active = feeds.filter(f => !f.paused)
  if (!active.length) return m.reply('❌ Todos los feeds están pausados.')
  await m.reply(`📡 Enviando último item de *${active.length}* feed(s)...`)
  for (const feed of active) {
    if (!isSockOpen(conn)) return m.reply('⚠️ Conexión interrumpida; envío detenido.')
    try {
      const { items } = await fetchFeed(feed.url)
      if (!items.length) continue
      await withTimeout(
        signal => sendItem(conn, chatId, feed, items[0], 1, 1, signal),
        SEND_TIMEOUT_MS
      )
      await sleep(SEND_DELAY_MS)
    } catch (e) {
      await conn.sendMessage(chatId, { text: `⚠️ Error en *${feed.label}*: ${errText(e)}` }).catch(() => {})
    }
  }
  return m.reply('✅ Listo.')
}

async function testAll(conn, isOwner) {
  if (!isOwner) return { ok: false, msg: '⛔ Solo el dueño puede usar esto.' }
  if (!isSockOpen(conn)) return { ok: false, msg: '⚠️ WhatsApp no está conectado ahora mismo.' }
  const db = getDB()
  if (!db) return { ok: false, msg: '❌ Sin datos RSS.' }
  const urlMap = new Map()
  for (const [cid, cfeeds] of Object.entries(db)) {
    if (!Array.isArray(cfeeds)) continue
    for (const feed of cfeeds) {
      if (!feed?.url || feed.paused) continue
      if (!urlMap.has(feed.url)) urlMap.set(feed.url, [])
      urlMap.get(feed.url).push({ chatId: cid, feed })
    }
  }
  let sent = 0
  let failed = 0
  for (const [url, subscribers] of urlMap.entries()) {
    let items
    try {
      ;({ items } = await fetchFeed(url))
      if (!items.length) continue
    } catch (e) {
      failed += subscribers.length
      console.error(`[rss all] ${safeUrl(url)}:`, errText(e))
      continue
    }
    for (const { chatId, feed } of subscribers) {
      if (!isSockOpen(conn)) return { ok: false, msg: `⚠️ Conexión perdida (${sent} enviado(s), ${failed} fallo(s)).` }
      try {
        await withTimeout(
          signal => sendItem(conn, chatId, feed, items[0], 1, 1, signal),
          SEND_TIMEOUT_MS
        )
        sent++
        await sleep(SEND_DELAY_MS)
      } catch (e) {
        failed++
        console.error(`[rss all] ${chatId}:`, errText(e))
      }
    }
  }
  return { ok: true, msg: `✅ Enviados: *${sent}*${failed ? ` · Fallos: *${failed}*` : ''}.` }
}

let handler = async ({ msg: m, sock: conn, text, usedPrefix, isOwner }) => {
  const chatId = m.chat
  const feeds = readFeedsOf(chatId)
  const canManage = await canManageGroup(conn, m, isOwner)

  const raw = (text || '').trim()
  if (!raw) return m.reply(menu(usedPrefix))

  const parts = raw.split(/\s+/)
  const first = parts[0]
  const rest = parts.slice(1)

  if (isHttpUrl(first)) return doAdd(m, canManage, usedPrefix, first)

  const sub = ALIASES[first.toLowerCase()]
  if (!sub) return m.reply(`❌ No entendí *${first}*.\n\n${menu(usedPrefix)}`)

  if (sub === 'add') return doAdd(m, canManage, usedPrefix, rest[0])

  if (sub === 'list') {
    if (!feeds.length) return m.reply(`❌ No hay feeds.\nAgrega uno con *${usedPrefix}rss <url>*`)
    let msg = `📋 *Feeds (${feeds.length}/${MAX_FEEDS_PER_CHAT})*\n━━━━━━━━━━━━━━━━\n`
    feeds.forEach((f, i) => {
      const pending = Array.isArray(f.pendingItems) ? f.pendingItems.length : 0
      msg += `*${i + 1}.* ${capitalize(f.label)}${f.paused ? ' ⏸️' : ''}\n   🔗 ${safeUrl(f.url)}\n`
      msg += `   📬 En cola: ${pending}\n`
      if (f.lastCheckAt) msg += `   🕒 Revisado ${ago(f.lastCheckAt)}\n`
      msg += f.lastError
        ? `   ⚠️ Último error${f.lastErrorAt ? ` (${ago(f.lastErrorAt)})` : ''}: ${f.lastError}\n`
        : `   ✅ Sin errores\n`
    })
    return m.reply(msg)
  }

  if (sub === 'ver') return showLatest(m, conn, chatId, feeds, rest[0])

  if (sub === 'del') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    const p = pickFeed(feeds, rest[0])
    if (!p) return m.reply('❌ Número inválido. Mira *.rss list*')
    const dbFeeds = ensureFeedsOf(chatId)
    dbFeeds.splice(p.idx, 1)
    cleanupEmptyChat(chatId)
    if (!persist()) {
      ensureFeedsOf(chatId).splice(p.idx, 0, p.feed)
      return m.reply('❌ No pude guardar el cambio en disco; el feed sigue en la lista. Revisa los logs del bot.')
    }
    return m.reply(`🗑️ Eliminado: *${p.feed.label}*`)
  }

  if (sub === 'pause' || sub === 'resume') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    const p = pickFeed(feeds, rest[0])
    if (!p) return m.reply('❌ Número inválido. Mira *.rss list*')
    const isPause = sub === 'pause'
    p.feed.paused = isPause
    if (!persist()) {
      p.feed.paused = !isPause
      return m.reply('❌ No pude guardar el cambio en disco. Revisa los logs del bot.')
    }
    return m.reply(`${isPause ? '⏸️ Pausado' : '▶️ Reanudado'}: *${p.feed.label}*`)
  }

  if (sub === 'check') {
    const scope = (rest[0] || '').toLowerCase()
    const checkGlobal = scope === 'all' || scope === 'global' || scope === 'todos'
    if (checkGlobal && !isOwner) return m.reply('⛔ Solo el dueño puede revisar todos los chats.')
    if (!checkGlobal && !canManage) return m.reply('⛔ Solo administradores.')
    if (!checkGlobal && !feeds.length) return m.reply(`❌ No hay feeds.\nAgrega uno con *${usedPrefix}rss <url>*`)
    await m.reply(checkGlobal ? '🔄 Buscando novedades en todos los chats...' : '🔄 Buscando novedades en este chat...')
    const r = await checkAllFeeds({ chatId: checkGlobal ? null : chatId })
    if (r.status === 'busy') return m.reply('⏳ Ya hay una revisión en curso; mira *.rss list* en un momento.')
    if (r.status === 'offline') return m.reply('⚠️ WhatsApp no está conectado ahora mismo; se reintentará solo.')
    const lines = [
      r.errors ? `⚠️ *Revisión completada con errores*` : `✅ *Revisión completada*`,
      `• Revisados: *${r.checked}*`,
      `• Enviados: *${r.sent}*`,
      `• En cola: *${r.pending}*`,
    ]
    if (r.errors) {
      lines.push(`• Errores: *${r.errors}*`)
      if (r.sampleError) lines.push(`> ${r.sampleError}`)
    }
    return m.reply(lines.join('\n'))
  }

  if (sub === 'test') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    return testHere(m, conn, chatId, feeds, rest[0])
  }

  if (sub === 'all') {
    const r = await testAll(conn, isOwner)
    return m.reply(r.msg)
  }

  return m.reply(menu(usedPrefix))
}

// RemBot-MD carga los comandos antes de crear el socket; arrancamos el sondeo de forma diferida.
G.bootTimer = setTimeout(() => {
  G.bootTimer = null
  startPoller()
}, 10_000)
G.bootTimer.unref?.()

handler.command = 'rss'
handler.category = 'tools'
handler.description = 'Administra feeds RSS y recibe sus novedades automáticamente.'
handler.run = handler

export default handler
