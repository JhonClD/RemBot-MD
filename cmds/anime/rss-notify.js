import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const cheerio = require('cheerio')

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
// Si cada instancia tuviera su propia BD en memoria, la vieja pisaba en disco lo que la nueva
// guardaba. Por eso la BD y el poller viven en global: una sola copia para todas las instancias.
const G = (global._rssPoller ??= { started: false, timer: null, initTimer: null, running: false })
const MODULE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

const sleepSync = ms => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {} }
const countFeeds = db => Object.values(db || {}).reduce((n, v) => n + (Array.isArray(v) ? v.length : 0), 0)

function readDbFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('formato inválido')
  return parsed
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
  const temp = `${file}.tmp-${process.pid}`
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
    // Antes: cualquier error de lectura arrancaba vacío y el siguiente guardado borraba todos los feeds.
    const missing = e.code === 'ENOENT'
    try {
      db = readDbFileRetry(RSS_BAK_PATH)
      const moved = missing ? null : quarantine(RSS_DB_PATH)
      console.warn(`[RSS] feeds.json ${missing ? 'no existe' : `ilegible (${e.message})`}; recuperado desde feeds.json.bak (${countFeeds(db)} feed(s))${moved ? `; el dañado quedó en ${path.basename(moved)}` : ''}`)
      // Restaurar ya el principal con el contenido bueno.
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
  const temp = `${RSS_DB_PATH}.tmp-${process.pid}`
  try {
    const fd = fs.openSync(temp, 'w', 0o600)
    try { fs.writeFileSync(fd, json, 'utf8'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
    // Respaldo = la versión anterior, pero solo si se puede leer: un archivo dañado nunca
    // se copia encima del respaldo bueno. Se copia a un temporal y se renombra (atómico).
    try {
      readDbFile(RSS_DB_PATH)
      const bakTemp = `${RSS_BAK_PATH}.tmp-${process.pid}`
      fs.copyFileSync(RSS_DB_PATH, bakTemp)
      fs.renameSync(bakTemp, RSS_BAK_PATH)
    } catch {}
    fs.renameSync(temp, RSS_DB_PATH)
  } catch (e) {
    try { fs.unlinkSync(temp) } catch {}
    throw e
  }
}

function persist() {
  try { saveRssDb(); return true } catch (e) { console.error('[RSS] no se pudo guardar:', e.message); return false }
}

const POLL_INTERVAL_MS    = 10 * 60 * 1000
const MAX_FEEDS_PER_CHAT  = 10
const MAX_SEEN_GUIDS      = 300
const REQUEST_TIMEOUT     = 20_000
const MAX_SEND_PER_TICK   = 3           // por revisión y feed; el resto espera en la cola (ya no se descarta)
const SEND_DELAY_MS       = 1_500
const TRANSLATE_TIMEOUT   = 8_000
const TRANSLATE_CACHE_MAX = 500
const TRANSLATE_MIN_GAP   = 120
const VER_LIMIT           = 5
const MAX_DESC_LEN        = 400
const MAX_HEADER_LEN      = 40
const MAX_PENDING         = 60          // noticias en cola por feed; lo que sobre se vuelve a detectar en el feed
const MAX_ATTEMPTS        = 5           // intentos por noticia antes de descartarla (el último, sin multimedia)
const SEND_TIMEOUT_MS     = 180_000     // tope por envío para que una noticia colgada no frene el poller
const MAX_ERR_LEN         = 140

const _translateCache = new Map()
let _lastTranslateAt = 0

async function translateText(text, retries = 3) {
  if (!text) return text
  const input = String(text).trim()
  if (!input) return text

  const cached = _translateCache.get(input)
  if (cached) return cached

  for (let i = 0; i <= retries; i++) {
    try {
      const gap = Date.now() - _lastTranslateAt
      if (gap < TRANSLATE_MIN_GAP) {
        await new Promise(r => setTimeout(r, TRANSLATE_MIN_GAP - gap))
      }
      _lastTranslateAt = Date.now()

      const res = await axios.get('https://translate.googleapis.com/translate_a/single', {
        params: {
          client: 'gtx',
          sl: 'auto',
          tl: 'es',
          hl: 'es',
          dt: 't',
          q: input
        },
        timeout: TRANSLATE_TIMEOUT,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'application/json,text/plain,*/*',
          'Accept-Language': 'es-MX,es;q=0.9,en;q=0.8'
        }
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
          if (_translateCache.size >= TRANSLATE_CACHE_MAX) {
            _translateCache.delete(_translateCache.keys().next().value)
          }
          _translateCache.set(input, translated)
          return translated
        }
      }
    } catch {
      if (i < retries) await new Promise(r => setTimeout(r, 800 * (i + 1)))
    }
  }

  // Respaldo para cuando Google Translate limita temporalmente las consultas.
  try {
    const fallback = await axios.get('https://api.mymemory.translated.net/get', {
      // Los feeds que se traducen aquí son principalmente noticias en inglés.
      params: { q: input, langpair: 'en|es' },
      timeout: TRANSLATE_TIMEOUT,
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    })
    const translated = fallback.data?.responseData?.translatedText?.trim()
    if (fallback.data?.responseStatus === 200 && translated) {
      if (_translateCache.size >= TRANSLATE_CACHE_MAX) {
        _translateCache.delete(_translateCache.keys().next().value)
      }
      _translateCache.set(input, translated)
      return translated
    }
  } catch (error) {
    console.warn(`[RSS Traducción] Google y MyMemory no respondieron: ${error.message}`)
  }
  return text
}

function getDB() {
  return loadRssDb()
}

function feedsOf(chatId) {
  const db = getDB()
  if (!Array.isArray(db[chatId])) db[chatId] = []
  return db[chatId]
}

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

function isHttpUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u)
}

function decodeXmlEntities(value = '') {
  return String(value)
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .trim()
}

function extractHtmlImageUrls(html = '') {
  const urls = []
  const add = value => {
    const url = decodeXmlEntities(value)
    if (url && !urls.includes(url)) urls.push(url)
  }
  for (const match of String(html).matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0]
    for (const attr of ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-image']) {
      const found = tag.match(new RegExp(`\\b${attr}\\s*=\\s*["']([^"']+)`, 'i'))
      if (found) add(found[1])
    }
    const srcset = tag.match(/\bsrcset\s*=\s*["']([^"']+)/i)
    if (srcset) add(srcset[1].split(',')[0].trim().split(/\s+/)[0])
  }
  return urls
}

function cleanDesc(raw) {
  if (!raw) return ''
  let s = String(raw)
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ')
       .replace(/<style[\s\S]*?<\/style>/gi, ' ')
       .replace(/<[^>]+>/g, ' ')
       .replace(/&nbsp;/gi, ' ')
       .replace(/&amp;/gi, '&')
       .replace(/&lt;/gi, '<')
       .replace(/&gt;/gi, '>')
       .replace(/&quot;/gi, '"')
       .replace(/&#39;|&#x27;/gi, "'")
       .replace(/&#(\d+);/g, (_, n) => {
         const c = parseInt(n, 10)
         return c >= 32 && c <= 0xFFFF ? String.fromCharCode(c) : ''
       })
       .replace(/&#x([\da-f]+);/gi, (_, n) => {
         const c = parseInt(n, 16)
         return c >= 32 && c <= 0xFFFF ? String.fromCharCode(c) : ''
       })
  return s.replace(/\s+/g, ' ').trim()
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

const errText = e => String(e?.message || e || 'error').replace(/\s+/g, ' ').trim().slice(0, MAX_ERR_LEN)

// Para logs y para `.rss list`: oculta el valor de parámetros que parecen claves (feeds privados con token/passkey).
const SENSITIVE_PARAM = /token|key|secret|pass|auth|sig|session|credential/i
function safeUrl(u = '') {
  try {
    const x = new URL(u)
    if (!x.search && !x.username && !x.password) return String(u)
    if (x.username) x.username = '***'
    if (x.password) x.password = '***'
    for (const k of [...x.searchParams.keys()]) if (SENSITIVE_PARAM.test(k)) x.searchParams.set(k, '***')
    return x.toString()
  } catch { return String(u) }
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
    // Si varios ítems del mismo feed comparten link (todos apuntan a la portada), el link no los
    // distingue: en ese caso se usa el guid, que es lo que se usaba antes.
    const unique = !!k && count.get(k) === 1
    const guid = unique ? k : (rawGuid || (k ? `${k}#${it.title}` : ''))
    if (!guid) continue
    // Identidades anteriores (guid del feed y link tal cual) para reconocer lo ya visto
    // y no reenviar el historial la primera vez tras el cambio.
    const aliases = [...new Set([rawGuid, unique ? it.link : ''].filter(a => a && a !== guid))]
    out.push({ ...it, guid, aliases })
  }
  return out
}

async function fetchFeed(url) {
  const { data } = await axios.get(url, {
    timeout: REQUEST_TIMEOUT,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Accept': 'application/rss+xml,application/atom+xml,application/xml,text/xml,*/*',
      'Cache-Control': 'no-cache',
    }
  })

  const nsMap = {}
  for (const [, prefix, uri] of data.matchAll(/xmlns:(\w+)=["']([^"']+)["']/g)) {
    nsMap[uri] = prefix
  }
  const mediaPrefix   = nsMap['http://search.yahoo.com/mrss/']            || 'media'
  const contentPrefix = nsMap['http://purl.org/rss/1.0/modules/content/'] || 'content'
  const dcPrefix      = nsMap['http://purl.org/dc/elements/1.1/']         || 'dc'

  const xml = data
    .replace(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);)/gi, '&amp;')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, c) => c.trim())

  const $ = cheerio.load(xml, { xmlMode: true })
  const txt = el => $(el).text().replace(/<[^>]+>/g, '').trim()

  const channelTitle = txt($('channel > title').first()) ||
                       txt($('feed > title').first())    || ''

  const extractLink = el => {
    const byText = $(el).find('link').first().text().trim()
    if (isHttpUrl(byText)) return byText
    const byHref = $(el).find('link[rel="alternate"]').attr('href') ||
                   $(el).find('link').first().attr('href')
    if (isHttpUrl(byHref)) return byHref
    const m = $.html(el).match(/<link[^>]*?>([^<]+)<\/link>/)
    return (m && isHttpUrl(m[1].trim())) ? m[1].trim() : ''
  }

  const extractMedia = (el, desc = '') => {
    const raw = $.html(el)
    const images = []
    const videos = []
    const add = (list, value) => {
      const rawUrl = decodeXmlEntities(value)
      if (!rawUrl) return
      let resolved = rawUrl
      try { resolved = new URL(rawUrl, url).href } catch {}
      if (resolved && !list.includes(resolved)) list.push(resolved)
    }
    const tags = [...raw.matchAll(/<(?:[\w-]+:)?(?:enclosure|content|thumbnail|image|img)\b[^>]*>/gi)]
    for (const match of tags) {
      const tag = match[0]
      const url = tag.match(/\burl\s*=\s*["']([^"']+)/i)?.[1]
        || tag.match(/\bsrc\s*=\s*["']([^"']+)/i)?.[1]
        || tag.match(/\bhref\s*=\s*["']([^"']+)/i)?.[1]
      if (!url) continue
      const type = (tag.match(/\btype\s*=\s*["']([^"']+)/i)?.[1] || '').toLowerCase()
      const medium = (tag.match(/\bmedium\s*=\s*["']([^"']+)/i)?.[1] || '').toLowerCase()
      const isVideo = type.startsWith('video/') || medium === 'video' || /\.(?:mp4|webm|mov)(?:[?#]|$)/i.test(url)
      const isImage = type.startsWith('image/') || medium === 'image' || /\.(?:jpe?g|png|gif|webp|avif)(?:[?#]|$)/i.test(url)
      if (isVideo) add(videos, url)
      else if (isImage || /enclosure|thumbnail|image/i.test(tag)) add(images, url)
    }
    if (!videos.length) {
      const m = raw.match(new RegExp(`<${mediaPrefix}:content[^>]+medium=["']video["'][^>]+url=["']([^"']+)["']`, 'i'))
             || raw.match(new RegExp(`<${mediaPrefix}:content[^>]+url=["']([^"']+\\.(?:mp4|webm|mov))[^"']*["']`, 'i'))
      if (m) add(videos, m[1])
    }
    const encoded = raw.match(new RegExp(`<${contentPrefix}:encoded[^>]*>([\\s\\S]*?)<\\/${contentPrefix}:encoded>`, 'i'))?.[1] || ''
    for (const url of [...extractHtmlImageUrls(encoded), ...extractHtmlImageUrls(desc)]) add(images, url)
    const imageHref = raw.match(/<(?:itunes:)?image\b[^>]+href=["']([^"']+)/i)?.[1]
    if (imageHref) add(images, imageHref)
    const video = videos.find(isHttpUrl) || null
    const validImages = images.filter(isHttpUrl)
    return { img: validImages[0] || null, images: validImages, video }
  }

  const extractDesc = (el, primaryText) => {
    const desc1 = cleanDesc(primaryText)
    const raw = $.html(el)
    const m = raw.match(new RegExp(`<${contentPrefix}:encoded[^>]*>([\\s\\S]*?)<\\/${contentPrefix}:encoded>`, 'i'))
    const desc2 = m ? cleanDesc(m[1]) : ''
    if (desc1.length >= 40) return desc1
    if (desc2.length >= 40) return desc2
    return desc1 || desc2
  }

  const extractDate = el => {
    const raw     = $.html(el)
    const pubDate = txt($(el).find('pubDate').first())
    if (pubDate) return pubDate
    const m = raw.match(new RegExp(`<${dcPrefix}:date[^>]*>([^<]+)<\\/${dcPrefix}:date>`, 'i'))
    return m ? m[1].trim() : ''
  }

  const raw = []

  $('item').each((_, el) => {
    const title   = txt($(el).find('title').first())
    const link    = extractLink(el)
    const rawGuid = txt($(el).find('guid').first())
    const pubDate = extractDate(el)
    const descTxt = txt($(el).find('description').first())
    const desc    = extractDesc(el, descTxt)
    const { img, images, video } = extractMedia(el, descTxt)
    if (title && (link || rawGuid)) raw.push({ title, link, rawGuid, pubDate, img, images, video, desc })
  })

  if (!raw.length) {
    $('entry').each((_, el) => {
      const title   = txt($(el).find('title').first())
      const link    = $(el).find('link[rel="alternate"]').attr('href') ||
                      $(el).find('link').first().attr('href') || extractLink(el)
      const rawGuid = txt($(el).find('id').first())
      const pubDate = txt($(el).find('published').first()) || txt($(el).find('updated').first())
      const content = txt($(el).find('content').first()) || txt($(el).find('summary').first())
      const desc    = extractDesc(el, content)
      const { img, images, video } = extractMedia(el, content)
      if (title && (link || rawGuid)) raw.push({ title, link, rawGuid, pubDate, img, images, video, desc })
    })
  }

  return { items: finalizeItems(raw), channelTitle }
}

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
  const header  = (translatedLabel || feed.label || 'RSS').toUpperCase().slice(0, MAX_HEADER_LEN)

  const lines = [
    `*[ 📰 ${header}${counter} ]*`,
    ``,
    ` _📍${translatedTitle}_`,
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

async function sendItem(conn, chatId, feed, item, index = 0, total = 0) {
  const translatedLabel = await translateText(feed.label || 'RSS')
  const translatedTitle = await translateText(item.title)

  let descClean = cleanDesc(item.desc || '')
  descClean = stripTitlePrefix(descClean, item.title)
  descClean = trimDesc(descClean)
  const translatedDesc = descClean ? await translateText(descClean) : ''

  const text = buildMessage(feed, item, translatedLabel, translatedTitle, translatedDesc, index, total)

  const sendText = () => conn.sendMessage(chatId, { text })

  const sendMedia = async () => {
    if (item.video) {
      await conn.sendMessage(chatId, { video: { url: item.video }, caption: text, mimetype: 'video/mp4' })
      return
    }
    const candidates = [...new Set([...(item.images || []), item.img].filter(isHttpUrl))]
    let imageBuffer = null
    let imageUrl = item.img
    for (const candidate of candidates) {
      try {
        const imageResponse = await axios.get(candidate, {
          responseType: 'arraybuffer',
          timeout: REQUEST_TIMEOUT,
          maxRedirects: 5,
          headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8' },
          validateStatus: status => status >= 200 && status < 400,
        })
        const contentType = String(imageResponse.headers['content-type'] || '').toLowerCase()
        if (contentType && !contentType.startsWith('image/')) throw new Error(`content-type ${contentType}`)
        const buffer = Buffer.from(imageResponse.data)
        if (!buffer.length) throw new Error('respuesta vacía')
        imageBuffer = buffer
        imageUrl = candidate
        break
      } catch (error) {
        console.warn(`[RSS Imagen] no se pudo descargar ${safeUrl(candidate)}: ${error.message}`)
      }
    }

    if (imageBuffer) {
      await conn.sendMessage(chatId, { image: imageBuffer, caption: text })
    } else {
      await conn.sendMessage(chatId, { image: { url: imageUrl }, caption: text })
    }
  }

  if (!item.video && !item.img) return sendText()
  try {
    await sendMedia()
  } catch (e) {
    if (isConnError(e)) throw e
    // La multimedia falló (enlace caído, archivo muy grande…): mejor la noticia sin imagen que perderla.
    console.warn(`[RSS] multimedia falló (${errText(e)}); se envía solo el texto`)
    await sendText()
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

function withTimeout(promise, ms) {
  let t
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error('tiempo de espera agotado al enviar')), ms) })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t))
}

function isSockOpen(conn) {
  const ws = conn?.ws
  if (!ws) return true // no se puede saber: asumir abierto
  if (typeof ws.isOpen === 'boolean') return ws.isOpen
  if (typeof ws.readyState === 'number') return ws.readyState === 1
  return true
}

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

// Lo que se guarda en la cola: solo lo necesario para enviar (la descripción completa de
// decenas de noticias inflaba feeds.json, que se reescribe en cada envío).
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

// De la más vieja a la más nueva, para que lleguen en orden cronológico aunque haya cola.
function oldestFirst(list) {
  const t = list.map(i => Date.parse(i.pubDate))
  if (t.every(Number.isFinite)) return list.map((i, n) => [i, t[n]]).sort((a, b) => a[1] - b[1]).map(x => x[0])
  return [...list].reverse()
}

// Procesa un feed de un chat. items = null si no se pudo leer el feed: igual se vacía la cola
// de pendientes, que ya está guardada y no depende de que el feed responda.
// Devuelve 'down' si WhatsApp se desconectó (se corta la revisión), 'ok' en otro caso.
async function deliverFeed(conn, chatId, feed, items, fetchError) {
  feed.lastCheckAt = Date.now()
  let tickError = fetchError || ''
  let errKind = fetchError ? 'read' : ''   // read | send | drop: decide cuándo se limpia el error
  let sentCount = 0
  let down = false

  if (items && !(Array.isArray(feed.seenGuids) && feed.seenGuids.length)) {
    // Primera vez (o estado perdido): sembrar sin enviar el historial.
    markSeen(feed, items.map(i => i.guid))
    feed.pendingItems = []
    if (!tickError && feed.lastErrorKind !== 'drop') { feed.lastError = ''; feed.lastErrorAt = 0; feed.lastErrorKind = '' }
    return 'ok'
  }

  const seen = new Set(feed.seenGuids || [])
  const pending = loadPending(feed).filter(p => !seen.has(p.guid))
  const pendingIds = new Set(pending.map(p => p.guid))
  const migrated = []
  let fresh = []
  if (items) {
    fresh = items.filter(i => {
      if (seen.has(i.guid) || pendingIds.has(i.guid)) return false
      // Ya visto bajo su identidad anterior (guid/link viejo): se registra con la nueva y no se reenvía.
      if (i.aliases.some(a => seen.has(a))) { migrated.push(i.guid); return false }
      return true
    })
    if (migrated.length) markSeen(feed, migrated)
  }

  // Cola = pendientes de antes + novedades. Se guarda ANTES de enviar: si el bot se cae o la
  // noticia sale del feed mientras espera turno, sigue en la cola y no se pierde.
  const queue = [...pending, ...oldestFirst(fresh)].slice(0, MAX_PENDING)
  feed.pendingItems = queue.map(slimItem)
  if (fresh.length || migrated.length) persist()

  const batch = feed.pendingItems.filter(p => !p.nextRetryAt || p.nextRetryAt <= Date.now()).slice(0, MAX_SEND_PER_TICK)
  for (let k = 0; k < batch.length; k++) {
    if (!getDB()[chatId]?.includes(feed)) break // el feed se borró durante la revisión
    if (!isSockOpen(conn)) { down = true; tickError = 'WhatsApp desconectado; se reintenta en la siguiente revisión'; errKind = 'send'; break }
    const it = batch[k]
    // Último intento: sin multimedia, para no perder la noticia por una imagen o video imposible.
    const toSend = it.attempts >= MAX_ATTEMPTS - 1 ? { ...it, img: null, images: [], video: null } : it
    try {
      await withTimeout(sendItem(conn, chatId, feed, toSend, k + 1, batch.length), SEND_TIMEOUT_MS)
      // Solo lo enviado bien pasa a "visto", y se guarda al instante: un reinicio no lo repite.
      feed.pendingItems = feed.pendingItems.filter(p => p !== it)
      markSeen(feed, [it.guid])
      sentCount++
      persist()
      await sleep(SEND_DELAY_MS)
    } catch (e) {
      console.error(`[RSS Send] ${chatId}:`, e.message)
      if (isConnError(e)) {
        // Problema de conexión, no de la noticia: no gasta intentos; queda en cola.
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
        // Sin tope, una noticia imposible de enviar bloquearía la cola para siempre.
        feed.pendingItems = feed.pendingItems.filter(p => p !== it)
        markSeen(feed, [it.guid])
        tickError = `Descartada tras ${MAX_ATTEMPTS} intentos: «${it.title.slice(0, 50)}» (${it.lastError})`
        errKind = 'drop'
      } else {
        // Al final de la cola, para que no frene a las demás.
        feed.pendingItems = [...feed.pendingItems.filter(p => p !== it), it]
      }
      persist()
    }
  }

  if (tickError) {
    feed.lastError = tickError
    feed.lastErrorAt = Date.now()
    feed.lastErrorKind = errKind
  } else if (feed.lastError) {
    // read: se limpia cuando el feed vuelve a responder; send: cuando la cola se vacía o algo se envía
    // bien; drop (noticia descartada): se queda hasta que se envíe algo bien, para que alguien lo vea.
    const k = feed.lastErrorKind || 'send'
    const clear = k === 'read' ? !!items : k === 'drop' ? sentCount > 0 : (!feed.pendingItems.length || sentCount > 0)
    if (clear) { feed.lastError = ''; feed.lastErrorAt = 0; feed.lastErrorKind = '' }
  }
  if (sentCount || feed.pendingItems.length) {
    console.log(`[RSS] ${feed.label}: ${sentCount} enviada(s), ${feed.pendingItems.length} en cola`)
  }
  return down ? 'down' : 'ok'
}

async function checkAllFeeds() {
  if (G.running) return 'busy'
  G.running = true
  let dirty = false

  try {
    const conn = global.sock
    const db   = getDB()
    if (!conn || !db || !isSockOpen(conn)) return 'offline'

    const urlMap = {}
    for (const [chatId, feeds] of Object.entries(db)) {
      if (!Array.isArray(feeds) || !feeds.length) continue
      for (const feed of feeds) {
        if (!feed?.url || feed.paused) continue
        if (!urlMap[feed.url]) urlMap[feed.url] = []
        urlMap[feed.url].push({ chatId, feed })
      }
    }

    outer: for (const [url, subscribers] of Object.entries(urlMap)) {
      let items = null
      let fetchError = ''
      try {
        ;({ items } = await fetchFeed(url))
        if (!items.length) fetchError = 'El feed no devolvió noticias'
      } catch (e) {
        items = null
        fetchError = `Lectura: ${errText(e)}`
        if (e.code !== 'ECONNRESET') console.error(`[RSS Error] ${safeUrl(url)}:`, e.message)
      }

      for (const { chatId, feed } of subscribers) {
        if (!db[chatId]?.includes(feed)) continue
        const r = await deliverFeed(conn, chatId, feed, items, fetchError)
        dirty = true
        if (r === 'down') break outer
      }
    }
  } finally {
    G.running = false
    if (dirty) persist()
  }
  return 'ok'
}

function startPoller() {
  // Si ya había un poller (recarga en caliente del archivo), esta instancia lo releva para que
  // corra el código nuevo y no queden dos sondeos con estados distintos.
  const reloaded = G.started
  if (G.timer) clearInterval(G.timer)
  if (G.initTimer) clearTimeout(G.initTimer)
  G.started = true
  G.owner = MODULE_ID
  console.log(reloaded ? '[RSS] Poller activo ✓ (relevado tras recarga del plugin)' : '[RSS] Poller activo ✓')
  const db = loadRssDb()
  console.log(`[RSS] Datos en ${RSS_DIR}: ${Object.keys(db).length} chat(s), ${countFeeds(db)} feed(s)`)

  G.initTimer = setTimeout(
    () => checkAllFeeds().catch(e => console.error('[RSS Poller init]', e.message)),
    30_000
  )

  G.timer = setInterval(
    () => checkAllFeeds().catch(e => console.error('[RSS Poller tick]', e.message)),
    POLL_INTERVAL_MS
  )
}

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
    `*${prefix}rss check* → buscar novedades ahora`,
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

const _addLocks = new Map()
function normalizeFeedUrl(u) {
  try { const x = new URL(u); x.hash = ''; return x.href.replace(/\/+$/, '').toLowerCase() } catch { return String(u).toLowerCase() }
}
async function doAdd(m, feeds, canManage, usedPrefix, url) {
  while (_addLocks.get(m.chat)) await _addLocks.get(m.chat)
  let release
  _addLocks.set(m.chat, new Promise(r => { release = r }))
  try { return await doAddLocked(m, feeds, canManage, usedPrefix, url) }
  finally { _addLocks.delete(m.chat); release() }
}
async function doAddLocked(m, feeds, canManage, usedPrefix, url) {
  if (!canManage) return m.reply('⛔ Solo administradores.')
  if (!isHttpUrl(url)) return m.reply(`Ejemplo: *${usedPrefix}rss <url>*`)
  if (feeds.some(f => normalizeFeedUrl(f.url) === normalizeFeedUrl(url))) return m.reply('⚠️ Ya está en la lista.')
  if (feeds.length >= MAX_FEEDS_PER_CHAT) return m.reply(`⚠️ Límite alcanzado (${MAX_FEEDS_PER_CHAT}).`)
  await m.reply('⏳ Verificando...')
  try {
    const { items, channelTitle } = await fetchFeed(url)
    if (!items.length) return m.reply('❌ No se encontraron noticias en ese feed.')
    const label = channelTitle || new URL(url).hostname
    feeds.push({ url, label, seenGuids: items.map(i => i.guid).slice(0, MAX_SEEN_GUIDS), pendingItems: [], paused: false })
    if (!persist()) {
      feeds.pop()
      return m.reply('❌ No pude guardar el feed en disco, así que no se agregó. Revisa los logs del bot.')
    }
    return m.reply(`✅ Agregado: *${capitalize(label)}*\n📌 ${items.length} items. Notificará solo los nuevos.`)
  } catch (e) {
    return m.reply(`❌ No se pudo conectar: ${e.message}`)
  }
}

async function showLatest(m, conn, chatId, feeds, arg) {
  if (!feeds.length) return m.reply('❌ No hay feeds. Agrega uno con *.rss <url>*')
  const p = pickFeed(feeds, arg)
  if (!p) return m.reply('❌ Número inválido. Mira *.rss list*')
  await m.reply(`⏳ Enviando últimas ${VER_LIMIT} de *${p.feed.label}*...`)
  let items
  try {
    ;({ items } = await fetchFeed(p.feed.url))
  } catch (e) {
    return m.reply(`❌ Error al conectar: ${e.message}`)
  }
  if (!items.length) return m.reply('❌ El feed no tiene items.')
  const top = items.slice(0, VER_LIMIT)
  for (let k = 0; k < top.length; k++) {
    try {
      await sendItem(conn, chatId, p.feed, top[k], k + 1, top.length)
      await new Promise(r => setTimeout(r, SEND_DELAY_MS))
    } catch (e) {
      console.error(`[rss ver send] ${chatId}:`, e.message)
      await conn.sendMessage(chatId, { text: `⚠️ Error al enviar item ${k + 1}: ${e.message}` }).catch(() => {})
    }
  }
  return m.reply('✅ Listo.')
}

async function testHere(m, conn, chatId, feeds, arg) {
  if (!feeds.length) return m.reply('❌ No hay feeds.')
  if (arg) {
    const p = pickFeed(feeds, arg)
    if (!p) return m.reply('❌ Número inválido.')
    try {
      const { items } = await fetchFeed(p.feed.url)
      if (!items.length) return m.reply('❌ Sin items.')
      await sendItem(conn, chatId, p.feed, items[0], 1, 1)
      return m.reply('✅ Enviado.')
    } catch (e) {
      return m.reply(`❌ ${e.message}`)
    }
  }
  const active = feeds.filter(f => !f.paused)
  if (!active.length) return m.reply('❌ Todos los feeds están pausados.')
  await m.reply(`📡 Enviando último item de *${active.length}* feed(s)...`)
  for (const feed of active) {
    try {
      const { items } = await fetchFeed(feed.url)
      if (!items.length) continue
      await sendItem(conn, chatId, feed, items[0], 1, 1)
      await new Promise(r => setTimeout(r, SEND_DELAY_MS))
    } catch (e) {
      await conn.sendMessage(chatId, { text: `⚠️ Error en *${feed.label}*: ${e.message}` })
    }
  }
  return m.reply('✅ Listo.')
}

async function testAll(conn, isOwner) {
  if (!isOwner) return { ok: false, msg: '⛔ Solo el dueño puede usar esto.' }
  const db = getDB()
  if (!db) return { ok: false, msg: '❌ Sin datos RSS.' }
  const urlMap = {}
  for (const [cid, cfeeds] of Object.entries(db)) {
    if (!Array.isArray(cfeeds)) continue
    for (const feed of cfeeds) {
      if (!feed?.url || feed.paused) continue
      if (!urlMap[feed.url]) urlMap[feed.url] = []
      urlMap[feed.url].push({ chatId: cid, feed })
    }
  }
  for (const [url, subscribers] of Object.entries(urlMap)) {
    let items
    try {
      ;({ items } = await fetchFeed(url))
      if (!items.length) continue
    } catch { continue }
    for (const { chatId, feed } of subscribers) {
      try {
        await sendItem(conn, chatId, feed, items[0], 1, 1)
        await new Promise(r => setTimeout(r, SEND_DELAY_MS))
      } catch (e) { console.error(`[rss all] ${chatId}:`, e.message) }
    }
  }
  return { ok: true, msg: '✅ Enviado a todos los grupos suscritos.' }
}

let handler = async ({ msg: m, sock: conn, text, usedPrefix, isOwner }) => {
  const chatId    = m.chat
  const feeds     = feedsOf(chatId)
  const canManage = await canManageGroup(conn, m, isOwner)

  const raw = (text || '').trim()
  if (!raw) return m.reply(menu(usedPrefix))

  const parts = raw.split(/\s+/)
  const first = parts[0]
  const rest  = parts.slice(1)

  if (isHttpUrl(first)) return doAdd(m, feeds, canManage, usedPrefix, first)

  const sub = ALIASES[first.toLowerCase()]
  if (!sub) return m.reply(`❌ No entendí *${first}*.\n\n${menu(usedPrefix)}`)

  if (sub === 'add') return doAdd(m, feeds, canManage, usedPrefix, rest[0])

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
    feeds.splice(p.idx, 1)
    if (!persist()) {
      feeds.splice(p.idx, 0, p.feed)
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
    if (!canManage) return m.reply('⛔ Solo administradores.')
    await m.reply('🔄 Buscando novedades...')
    const r = await checkAllFeeds()
    if (r === 'busy') return m.reply('⏳ Ya hay una revisión en curso; mira *.rss list* en un momento.')
    if (r === 'offline') return m.reply('⚠️ WhatsApp no está conectado ahora mismo; se reintentará solo.')
    return m.reply('✅ Listo. Solo se enviaron items nuevos.')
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
setTimeout(() => startPoller(), 10_000).unref?.()

handler.command = 'rss'
handler.category = 'tools'
handler.description = 'Administra feeds RSS y recibe sus novedades automáticamente.'
handler.run = handler

export default handler
