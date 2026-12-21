import axios from 'axios'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)
const cheerio = require('cheerio')

const RSS_DIR = path.resolve('lib/system/tmp/rss-notify')
const RSS_DB_PATH = path.join(RSS_DIR, 'feeds.json')
const RSS_BAK_PATH = path.join(RSS_DIR, 'feeds.json.bak')
fs.mkdirSync(RSS_DIR, { recursive: true })
try { fs.chmodSync(RSS_DIR, 0o700) } catch {}
let rssDb = null
let rssDbBlocked = false

function readDbFile(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('formato inválido')
  return parsed
}

function loadRssDb() {
  if (rssDb) return rssDb
  try {
    rssDb = readDbFile(RSS_DB_PATH)
  } catch (e) {
    // Antes: cualquier error de lectura arrancaba vacío y el siguiente
    // guardado borraba todos los feeds ("desaparecen de la nada").
    try {
      rssDb = readDbFile(RSS_BAK_PATH)
      console.warn(`[RSS] feeds.json ilegible (${e.message}); recuperado desde feeds.json.bak`)
      try { fs.copyFileSync(RSS_BAK_PATH, RSS_DB_PATH) } catch {}
    } catch {
      if (fs.existsSync(RSS_DB_PATH)) {
        const quarantine = `${RSS_DB_PATH}.corrupto-${Date.now()}`
        try { fs.renameSync(RSS_DB_PATH, quarantine) } catch {}
        console.error(`[RSS] feeds.json corrupto sin respaldo; apartado en ${quarantine}`)
        // Sin recuperación no se escribe nada: guardar {} borraría los feeds.
        rssDbBlocked = true
      }
      rssDb = {}
    }
  }
  return rssDb
}

function saveRssDb() {
  if (rssDbBlocked) throw new Error('base RSS corrupta sin respaldo; guardado bloqueado')
  const temp = `${RSS_DB_PATH}.tmp-${process.pid}`
  fs.writeFileSync(temp, JSON.stringify(loadRssDb(), null, 2), 'utf8')
  try { fs.chmodSync(temp, 0o600) } catch {}
  // Respaldo solo si el principal actual es válido: nunca pisar el .bak
  // bueno con un archivo corrupto.
  try { readDbFile(RSS_DB_PATH); fs.copyFileSync(RSS_DB_PATH, RSS_BAK_PATH) } catch {}
  fs.renameSync(temp, RSS_DB_PATH)
}

const POLL_INTERVAL_MS    = 10 * 60 * 1000
const MAX_FEEDS_PER_CHAT  = 10
const MAX_SEEN_GUIDS      = 300
const REQUEST_TIMEOUT     = 20_000
const MAX_SEND_PER_TICK   = 3
const SEND_DELAY_MS       = 1_500
const TRANSLATE_TIMEOUT   = 8_000
const TRANSLATE_CACHE_MAX = 500
const TRANSLATE_MIN_GAP   = 120
const VER_LIMIT           = 5
const MAX_DESC_LEN        = 400
const MAX_HEADER_LEN      = 40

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

  const extractGuid = (el, link) => {
    const guid = txt($(el).find('guid').first())
    // El link es lo más estable entre lecturas; el guid solo si no hay link.
    return link || guid || ''
  }
  const extractDate = el => {
    const raw     = $.html(el)
    const pubDate = txt($(el).find('pubDate').first())
    if (pubDate) return pubDate
    const m = raw.match(new RegExp(`<${dcPrefix}:date[^>]*>([^<]+)<\\/${dcPrefix}:date>`, 'i'))
    return m ? m[1].trim() : ''
  }

  const items = []

  $('item').each((_, el) => {
    const title   = txt($(el).find('title').first())
    const link    = extractLink(el)
    const guid    = extractGuid(el, link) || link
    const altGuid = txt($(el).find('guid').first())
    const pubDate = extractDate(el)
    const descTxt = txt($(el).find('description').first())
    const desc    = extractDesc(el, descTxt)
    const { img, images, video } = extractMedia(el, descTxt)
    if (title && guid) items.push({ title, link, guid, altGuid, pubDate, img, images, video, desc })
  })

  if (!items.length) {
    $('entry').each((_, el) => {
      const title   = txt($(el).find('title').first())
      const link    = $(el).find('link[rel="alternate"]').attr('href') ||
                      $(el).find('link').first().attr('href') || extractLink(el)
      const altGuid = txt($(el).find('id').first())
      const guid    = link || altGuid
      const pubDate = txt($(el).find('published').first()) || txt($(el).find('updated').first())
      const content = txt($(el).find('content').first()) || txt($(el).find('summary').first())
      const desc    = extractDesc(el, content)
      const { img, images, video } = extractMedia(el, content)
      if (title && guid) items.push({ title, link, guid, altGuid, pubDate, img, images, video, desc })
    })
  }

  return { items, channelTitle }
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

  lines.push('')
  lines.push(`*✨ Fuente:*`)
  lines.push('')
  lines.push(item.link)

  return lines.join('\n')
}

async function sendItem(conn, chatId, feed, item, index = 0, total = 0) {
  const translatedLabel = await translateText(feed.label || 'RSS')
  const translatedTitle = await translateText(item.title)

  let descClean = cleanDesc(item.desc || '')
  descClean = stripTitlePrefix(descClean, item.title)
  descClean = trimDesc(descClean)
  const translatedDesc = descClean ? await translateText(descClean) : ''

  const text = buildMessage(feed, item, translatedLabel, translatedTitle, translatedDesc, index, total)

  if (item.video) {
    await conn.sendMessage(chatId, { video: { url: item.video }, caption: text, mimetype: 'video/mp4' })
  } else if (item.img) {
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
        console.warn(`[RSS Imagen] no se pudo descargar ${candidate}: ${error.message}`)
      }
    }

    if (imageBuffer) {
      await conn.sendMessage(chatId, { image: imageBuffer, caption: text })
    } else {
      await conn.sendMessage(chatId, { image: { url: imageUrl }, caption: text })
    }
  } else {
    await conn.sendMessage(chatId, { text })
  }
}

if (!global._rssPoller) global._rssPoller = { started: false, timer: null, initTimer: null, running: false }

async function checkAllFeeds() {
  if (global._rssPoller.running) return 'already-running'
  global._rssPoller.running = true
  let dbDirty = false

  try {
    const conn = global.sock
    const db   = getDB()
    if (!conn || !db) return

    const urlMap = {}
    for (const [chatId, feeds] of Object.entries(db)) {
      if (!Array.isArray(feeds) || !feeds.length) continue
      for (const feed of feeds) {
        if (!feed?.url || feed.paused) continue
        if (!urlMap[feed.url]) urlMap[feed.url] = []
        urlMap[feed.url].push({ chatId, feed })
      }
    }

    for (const [url, subscribers] of Object.entries(urlMap)) {
      let items
      try {
        ;({ items } = await fetchFeed(url))
        if (!items.length) continue
      } catch (e) {
        if (e.code !== 'ECONNRESET') console.error(`[RSS Error] ${url}:`, e.message)
        for (const { feed } of subscribers) {
          feed.lastCheckAt = Date.now()
          feed.lastError = e.message
        }
        dbDirty = true
        continue
      }

      for (const { chatId, feed } of subscribers) {
        feed.lastCheckAt = Date.now()
        feed.lastError = ''
        if (!Array.isArray(feed.seenGuids) || !feed.seenGuids.length) {
          // Primera vez (o estado perdido): sembrar sin enviar el historial.
          feed.seenGuids = items.map(i => i.guid).slice(0, MAX_SEEN_GUIDS)
          dbDirty = true
          continue
        }

        const seen     = new Set(feed.seenGuids)
        const aliases  = i => [i.guid, i.altGuid, i.link].filter(Boolean)
        const isSeen   = i => aliases(i).some(a => seen.has(a))
        // Pendientes primero (fusionados con la versión actual del feed),
        // luego novedades; deduplicado por guid/altGuid/link.
        const byAlias  = new Map()
        for (const i of items) for (const a of aliases(i)) byAlias.set(a, i)
        const pending  = (Array.isArray(feed.pendingItems) ? feed.pendingItems : [])
          .map(p => ({ ...(byAlias.get(p.guid) || byAlias.get(p.altGuid) || byAlias.get(p.link) || p), attempts: p.attempts || 0, nextRetryAt: p.nextRetryAt || 0 }))
        const fresh    = items.filter(i => !isSeen(i))
        const queuedAliases = new Set()
        const queue    = []
        for (const i of [...pending, ...fresh]) {
          if (isSeen(i) || aliases(i).some(a => queuedAliases.has(a))) continue
          aliases(i).forEach(a => queuedAliases.add(a))
          queue.push(i)
        }
        if (!queue.length) { feed.pendingItems = []; dbDirty = true; continue }

        // Los que aún esperan reintento no bloquean a los demás.
        const now    = Date.now()
        const due    = queue.filter(i => !i.nextRetryAt || i.nextRetryAt <= now)
        const toSend = due.slice(0, MAX_SEND_PER_TICK)
        const rest   = queue.filter(i => !toSend.includes(i))
        const sent   = []
        const failed = []

        for (let k = 0; k < toSend.length; k++) {
          // Pausar o borrar el feed durante la revisión lo detiene ya.
          if (feed.paused || !feedsOf(chatId).includes(feed)) { rest.unshift(...toSend.slice(k)); break }
          try {
            await sendItem(conn, chatId, feed, toSend[k], k + 1, toSend.length)
            sent.push(toSend[k].guid)
            feed.lastSendError = ''
            await new Promise(r => setTimeout(r, SEND_DELAY_MS))
          } catch (e) {
            console.error(`[RSS Send] ${chatId}:`, e.message)
            feed.lastSendError = e.message
            const attempts = (toSend[k].attempts || 0) + 1
            failed.push({ ...toSend[k], attempts, nextRetryAt: Date.now() + Math.min(60, 2 ** attempts) * 60_000 })
          }
        }

        // Solo lo enviado bien se marca visto. Lo que falló y el excedente
        // quedan en cola sin corte: ya no se pierden noticias.
        feed.pendingItems = [...rest, ...failed]
        feed.seenGuids = [...sent, ...feed.seenGuids].slice(0, MAX_SEEN_GUIDS)
        dbDirty = true
        // Guardar ya, no al final de todos los feeds: si el bot se cae a
        // mitad del tick, lo enviado no se repite al volver.
        try { saveRssDb() } catch (e) { console.error('[RSS] save error:', e.message) }
      }
    }
  } finally {
    global._rssPoller.running = false
    if (dbDirty) {
      try { saveRssDb() } catch (e) { console.error('[RSS] save error:', e.message) }
    }
  }
}

function startPoller() {
  if (global._rssPoller.started) return
  global._rssPoller.started = true
  console.log('[RSS] Poller activo ✓')

  global._rssPoller.initTimer = setTimeout(
    () => checkAllFeeds().catch(e => console.error('[RSS Poller init]', e.message)),
    30_000
  )

  global._rssPoller.timer = setInterval(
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
async function doAdd(m, feeds, canManage, usedPrefix, url) {
  const chatId = m.chat
  while (_addLocks.get(chatId)) await _addLocks.get(chatId)
  let release
  _addLocks.set(chatId, new Promise(r => { release = r }))
  try { return await doAddLocked(m, feeds, canManage, usedPrefix, url) }
  finally { _addLocks.delete(chatId); release() }
}

function normalizeFeedUrl(u) {
  try { const x = new URL(u); x.hash = ''; return x.href.replace(/\/+$/, '').toLowerCase() } catch { return String(u).toLowerCase() }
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
    feeds.push({ url, label, seenGuids: items.map(i => i.guid).slice(0, MAX_SEEN_GUIDS), paused: false })
    saveRssDb()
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
      msg += `*${i + 1}.* ${capitalize(f.label)}${f.paused ? ' ⏸️' : ''}\n   🔗 ${f.url}\n`
      if (pending) msg += `   📬 ${pending} noticia(s) en cola\n`
      if (f.lastError) msg += `   ⚠️ Error de lectura: ${f.lastError}\n`
      if (f.lastSendError) msg += `   ⚠️ Error de envío: ${f.lastSendError}\n`
    })
    return m.reply(msg)
  }

  if (sub === 'ver') return showLatest(m, conn, chatId, feeds, rest[0])

  if (sub === 'del') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    const p = pickFeed(feeds, rest[0])
    if (!p) return m.reply('❌ Número inválido. Mira *.rss list*')
    feeds.splice(p.idx, 1)
    saveRssDb()
    return m.reply(`🗑️ Eliminado: *${p.feed.label}*`)
  }

  if (sub === 'pause' || sub === 'resume') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    const p = pickFeed(feeds, rest[0])
    if (!p) return m.reply('❌ Número inválido. Mira *.rss list*')
    const isPause = sub === 'pause'
    p.feed.paused = isPause
    saveRssDb()
    return m.reply(`${isPause ? '⏸️ Pausado' : '▶️ Reanudado'}: *${p.feed.label}*`)
  }

  if (sub === 'check') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    await m.reply('🔄 Buscando novedades...')
    const result = await checkAllFeeds()
    if (result === 'already-running') return m.reply('⏳ Ya había una revisión en curso; espera a que termine.')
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
