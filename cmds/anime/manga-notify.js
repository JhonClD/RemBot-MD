import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import os from 'node:os'
const require = createRequire(import.meta.url)
const cheerio = require('cheerio')

// Notificador de mangas desde ZonaTMO (dominio actual de TuMangaOnline).
// Revisa https://zonatmo.org/ultimas-subidas y avisa capítulos nuevos por chat.
// Si una serie sube en lote (capítulos viejos), solo avisa el capítulo más alto.

const BOT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const DATA_DIR = path.resolve(process.env.MANGA_DATA_DIR || path.join(BOT_ROOT, 'lib', 'system', 'tmp', 'manga-notify'))
const DB_PATH = path.join(DATA_DIR, 'state.json')
fs.mkdirSync(DATA_DIR, { recursive: true })

const G = (global._mangaPoller ??= { started: false, timer: null, initTimer: null, running: false, db: null })
const MODULE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

const POLL_INTERVAL_MS = 20 * 60 * 1000
const MAX_SEEN = 600
const MAX_SEND_PER_TICK = 5
const SEND_DELAY_MS = 1_500
const BASE = 'https://zonatmo.org'

function loadDb() {
  if (G.db) return G.db
  try {
    const parsed = JSON.parse(fs.readFileSync(DB_PATH, 'utf8'))
    G.db = parsed && typeof parsed === 'object' ? parsed : {}
  } catch { G.db = {} }
  if (!G.db.chats) G.db.chats = {}
  return G.db
}

function persist() {
  try {
    const temp = `${DB_PATH}.tmp-${process.pid}`
    fs.writeFileSync(temp, JSON.stringify(loadDb(), null, 2), 'utf8')
    fs.renameSync(temp, DB_PATH)
    return true
  } catch (e) { console.error('[Manga] no se pudo guardar:', e.message); return false }
}

const chatCfg = chatId => loadDb().chats[chatId] || null

let _impit = null
async function getImpit() {
  if (_impit) return _impit
  const { Impit } = await import('impit')
  _impit = new Impit({ browser: 'chrome' })
  return _impit
}

async function fetchHtml(url, marker) {
  // ZonaTMO devuelve 403 desde IPs de datacenter; impit imita el TLS de Chrome.
  // Si la IP igual está bloqueada (smolmachines), cae a Firecrawl.
  let data = null
  console.log('[Manga] leyendo', url)
  if (!url.includes('zonatmo.org')) {
    try {
      const impit = await getImpit()
      const res = await impit.fetch(url, { timeout: 20_000 })
      if (res.ok) data = await res.text()
    } catch {}
  }
  if (!data || (marker && !data.includes(marker))) {
    const r = await fetch('https://api.firecrawl.dev/v2/scrape', {
      method: 'POST',
      signal: AbortSignal.timeout(60_000),
      headers: { 'Content-Type': 'application/json', ...(process.env.FIRECRAWL_API_KEY ? { Authorization: `Bearer ${process.env.FIRECRAWL_API_KEY}` } : {}) },
      body: JSON.stringify({ url, formats: ['html'] }),
    })
    const j = await r.json().catch(() => null)
    data = j?.data?.html || null
    console.log('[Manga] Firecrawl', r.status, data ? data.length : 0)
    if (!data) throw new Error(`ZonaTMO bloqueó la IP y Firecrawl falló (${r.status})`)
  }
  return data
}

async function fetchLatest() {
  const data = await fetchHtml(`${BASE}/ultimas-subidas`, 'view_uploads')
  const $ = cheerio.load(data)
  const items = []
  $('.upload-file-row').each((_, el) => {
    const $el = $(el)
    const a = $el.find('a.upc').first()
    const href = a.attr('href') || ''
    const id = (href.match(/view_uploads\/(\d+)/) || [])[1]
    const label = a.attr('aria-label') || ''
    // "Título, capítulo 25, subido por Scan"
    const m = label.match(/^(.*),\s*cap[ií]tulo\s+([\d.]+),\s*subido por\s+(.+)$/i)
    if (!id || !m) return
    items.push({
      id,
      title: m[1].trim(),
      chapter: parseFloat(m[2]),
      chapterText: m[2],
      scan: m[3].trim(),
      type: ($el.attr('data-zt-type') || 'manga').toUpperCase(),
      adult: $el.attr('data-zt-adult') === '1',
      cover: $el.find('img.upc__img').first().attr('src') || null,
      url: href.startsWith('http') ? href : `${BASE}${href}`,
    })
  })
  return items
}

// De una tanda, deja solo el capítulo más alto por serie (evita inundar con lotes viejos).
function highestPerSeries(items) {
  const byTitle = new Map()
  for (const it of items) {
    const prev = byTitle.get(it.title)
    if (!prev || it.chapter > prev.chapter) byTitle.set(it.title, it)
  }
  return [...byTitle.values()]
}

function caption(it) {
  return [
    `> 📚 *Nuevo capítulo*`,
    `> *${it.title}*`,
    `> Capítulo ${it.chapterText} · ${it.type}`,
    `> Scan: ${it.scan}`,
    `> Leer: ${it.url}`,
  ].join('\n')
}


// --- PDF del capítulo ---
const execFileP = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout: 120_000 }, (e, stdout, stderr) => e ? reject(new Error(stderr || e.message)) : resolve(stdout)))

function jpegSize(buf) {
  let i = 2
  while (i < buf.length - 9) {
    if (buf[i] !== 0xFF) { i++; continue }
    const marker = buf[i + 1]
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
    }
    i += 2 + buf.readUInt16BE(i + 2)
  }
  return { width: 800, height: 1200 }
}

function buildPdf(jpegs) {
  const objects = []
  const add = body => { objects.push(body); return objects.length }
  const pagesId = 2
  const pageIds = []
  const chunks = []
  // Reservamos 1=Catalog, 2=Pages; cada página: Page, Content, Image
  let nextId = 3
  const pageObjs = []
  for (const jpg of jpegs) {
    const { width, height } = jpegSize(jpg)
    const imgId = nextId++, contentId = nextId++, pageId = nextId++
    pageIds.push(pageId)
    pageObjs.push({ imgId, contentId, pageId, jpg, width, height })
  }
  const bodies = new Map()
  bodies.set(1, Buffer.from(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`))
  bodies.set(pagesId, Buffer.from(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`))
  for (const { imgId, contentId, pageId, jpg, width, height } of pageObjs) {
    bodies.set(imgId, Buffer.concat([
      Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>
stream
`),
      jpg, Buffer.from('\nendstream')]))
    const content = `q ${width} 0 0 ${height} 0 0 cm /Im0 Do Q`
    bodies.set(contentId, Buffer.from(`<< /Length ${content.length} >>
stream
${content}
endstream`))
    bodies.set(pageId, Buffer.from(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${width} ${height}] /Resources << /XObject << /Im0 ${imgId} 0 R >> >> /Contents ${contentId} 0 R >>`))
  }
  let out = Buffer.from('%PDF-1.4\n')
  const offsets = [0]
  for (let id = 1; id < nextId; id++) {
    offsets[id] = out.length
    out = Buffer.concat([out, Buffer.from(`${id} 0 obj
`), bodies.get(id), Buffer.from('\nendobj\n')])
  }
  const xrefAt = out.length
  let xref = `xref
0 ${nextId}
0000000000 65535 f 
`
  for (let id = 1; id < nextId; id++) xref += `${String(offsets[id]).padStart(10, '0')} 00000 n 
`
  out = Buffer.concat([out, Buffer.from(`${xref}trailer
<< /Size ${nextId} /Root 1 0 R >>
startxref
${xrefAt}
%%EOF`)])
  return out
}

async function chapterPdf(it) {
  const html = await fetchHtml(it.url, 'storage')
  const urls = [...new Set([...html.matchAll(/https:\/\/storage\d*\.zonatmo\.org\/chapters\/\d+\/(\d+)\.(?:webp|jpg|png)/g)]
    .map(m => ({ n: parseInt(m[1], 10), url: m[0] })))]
    .sort((a, b) => a.n - b.n).slice(0, 150)
  console.log('[Manga] páginas encontradas:', urls.length)
  if (!urls.length) throw new Error('no encontré páginas del capítulo')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manga-'))
  try {
    const slots = new Array(urls.length)
    let cursor = 0
    async function worker() {
      while (cursor < urls.length) {
        const idx = cursor++
        const { n, url } = urls[idx]
        let buf = null
        try { const r = await fetch(url, { signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://zonatmo.org/' } }); if (r.ok) buf = Buffer.from(await r.arrayBuffer()) } catch {}
        if (!buf) { try { const impit = await getImpit(); const r = await impit.fetch(url, { timeout: 20_000 }); if (r.ok) buf = Buffer.from(await r.arrayBuffer()) } catch {} }
        if (!buf) continue
        const src = path.join(dir, `${n}.img`), dst = path.join(dir, `${n}.jpg`)
        fs.writeFileSync(src, buf)
        await execFileP('ffmpeg', ['-y', '-v', 'error', '-i', src, '-q:v', '3', dst])
        slots[idx] = fs.readFileSync(dst)
      }
    }
    await Promise.all(Array.from({ length: 6 }, worker))
    const jpegs = slots.filter(Boolean)
    if (!jpegs.length) throw new Error('no pude descargar las páginas')
    return buildPdf(jpegs)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

async function sendItem(conn, chatId, it) {
  // Portada + PDF del capítulo; si el PDF falla, queda la tarjeta con enlace.
  if (it.cover) {
    try { await conn.sendMessage(chatId, { image: { url: it.cover }, caption: caption(it) }) } catch {}
  } else {
    await conn.sendMessage(chatId, { text: caption(it) })
  }
  try {
    const pdf = await chapterPdf(it)
    const fileName = `${it.title} - Capítulo ${it.chapterText}.pdf`.replace(/[\\/:*?"<>|]/g, '')
    // Miniatura de portada en el documento, como la vista previa de WhatsApp.
    let jpegThumbnail
    if (it.cover) {
      try {
        const impit = await getImpit()
        let buf = null
        try { const r = await impit.fetch(it.cover); if (r.ok) buf = Buffer.from(await r.arrayBuffer()) } catch {}
        if (!buf) { const r = await fetch(it.cover); if (r.ok) buf = Buffer.from(await r.arrayBuffer()) }
        if (buf) {
          const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'manga-thumb-'))
          try {
            const src = path.join(dir, 'cover.img'), dst = path.join(dir, 'cover.jpg')
            fs.writeFileSync(src, buf)
            await execFileP('ffmpeg', ['-y', '-v', 'error', '-i', src, '-vf', 'scale=300:-1', '-q:v', '5', dst])
            jpegThumbnail = fs.readFileSync(dst)
          } finally { fs.rmSync(dir, { recursive: true, force: true }) }
        }
      } catch {}
    }
    await conn.sendMessage(chatId, { document: pdf, mimetype: 'application/pdf', fileName, jpegThumbnail, caption: `> 📄 ${fileName}` })
  } catch (e) {
    console.error('[Manga PDF]', e.message)
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const isSockOpen = conn => !!(conn?.ws?.readyState === 1 || conn?.user)

async function checkAll() {
  if (G.running) return 'busy'
  G.running = true
  try {
    const conn = global.sock
    if (!conn || !isSockOpen(conn)) return 'offline'
    const db = loadDb()
    const active = Object.entries(db.chats).filter(([, c]) => c?.enabled)
    if (!active.length) return 'ok'
    let items
    try { items = await fetchLatest() } catch (e) {
      console.error('[Manga] lectura ZonaTMO:', e.message)
      return 'error'
    }
    if (!items.length) return 'error'
    for (const [chatId, cfg] of active) {
      const seen = new Set(cfg.seen || [])
      const fresh = items.filter(it => !seen.has(it.id) && (cfg.adult || !it.adult))
      const toSend = highestPerSeries(fresh).slice(0, MAX_SEND_PER_TICK)
      let sent = 0
      for (const it of toSend) {
        try { await sendItem(conn, chatId, it); sent++; await sleep(SEND_DELAY_MS) }
        catch (e) { console.error(`[Manga Send] ${chatId}:`, e.message); break }
      }
      // Marca visto todo lo detectado (también lo no enviado del lote) para no repetir.
      cfg.seen = [...items.map(i => i.id), ...(cfg.seen || [])].filter((v, i, a) => a.indexOf(v) === i).slice(0, MAX_SEEN)
      cfg.lastCheckAt = Date.now()
      persist()
      if (sent) console.log(`[Manga] ${chatId}: ${sent} capítulo(s) avisado(s)`)
    }
    return 'ok'
  } finally { G.running = false }
}

function startPoller() {
  if (G.timer) clearInterval(G.timer)
  if (G.initTimer) clearTimeout(G.initTimer)
  G.started = true
  G.owner = MODULE_ID
  console.log('[Manga] Poller activo ✓ (ZonaTMO cada 20 min)')
  G.initTimer = setTimeout(() => checkAll().catch(e => console.error('[Manga init]', e.message)), 30_000)
  G.timer = setInterval(() => checkAll().catch(e => console.error('[Manga tick]', e.message)), POLL_INTERVAL_MS)
}

async function canManageGroup(conn, m, isOwner) {
  if (isOwner) return true
  if (!m.chat.endsWith('@g.us')) return true
  try {
    const meta = await conn.groupMetadata(m.chat)
    const sender = m.sender
    return meta.participants.some(p => (p.id === sender || p.lid === sender) && (p.admin === 'admin' || p.admin === 'superadmin'))
  } catch { return false }
}

function menu(prefix) {
  return [
    `📚 *Notificador de mangas (ZonaTMO)*`,
    `━━━━━━━━━━━━━━━━`,
    `*${prefix}manga on* → activar en este chat`,
    `*${prefix}manga off* → desactivar`,
    `*${prefix}manga status* → estado`,
    `*${prefix}manga test* → enviar el último capítulo aquí`,
    `*${prefix}manga check* → buscar novedades ahora`,
    `*${prefix}manga adulto on/off* → incluir contenido +18`,
  ].join('\n')
}

let handler = async ({ msg: m, sock: conn, text, usedPrefix, isOwner }) => {
  const chatId = m.chat
  const raw = (text || '').trim().toLowerCase()
  if (!raw) return m.reply(menu(usedPrefix))
  const [sub, arg] = raw.split(/\s+/)
  const canManage = await canManageGroup(conn, m, isOwner)
  const db = loadDb()

  if (sub === 'on' || sub === 'activar') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    await m.reply('⏳ Activando...')
    let items = []
    try { items = await fetchLatest() } catch {}
    db.chats[chatId] = {
      enabled: true,
      adult: db.chats[chatId]?.adult || false,
      seen: items.map(i => i.id).slice(0, MAX_SEEN),
      lastCheckAt: Date.now(),
    }
    if (!persist()) return m.reply('❌ No pude guardar en disco.')
    return m.reply('✅ Notificador de mangas activado. Avisará solo capítulos nuevos de ZonaTMO.')
  }

  if (sub === 'off' || sub === 'desactivar') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    if (db.chats[chatId]) db.chats[chatId].enabled = false
    persist()
    return m.reply('⏸️ Notificador de mangas desactivado en este chat.')
  }

  if (sub === 'status' || sub === 'estado') {
    const cfg = chatCfg(chatId)
    if (!cfg?.enabled) return m.reply(`❌ No está activo aquí. Actívalo con *${usedPrefix}manga on*`)
    const ago = cfg.lastCheckAt ? `${Math.max(0, Math.round((Date.now() - cfg.lastCheckAt) / 60000))} min` : '—'
    return m.reply(`📚 *Mangas ZonaTMO*\n✅ Activo · +18: ${cfg.adult ? 'sí' : 'no'}\n🕒 Última revisión hace ${ago}`)
  }

  if (sub === 'adulto') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    const cfg = db.chats[chatId] || (db.chats[chatId] = { enabled: false, seen: [] })
    cfg.adult = arg === 'on'
    persist()
    return m.reply(cfg.adult ? '🔞 Contenido +18 incluido.' : '✅ Contenido +18 excluido.')
  }

  if (sub === 'test' || sub === 'probar') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    await m.reply('⏳ Buscando el último capítulo y armando el PDF...')
    try {
      const items = await fetchLatest()
      if (!items.length) return m.reply('❌ ZonaTMO no devolvió capítulos.')
      await sendItem(conn, chatId, items[0])
      return
    } catch (e) { return m.reply(`❌ ${e.message}`) }
  }

  if (sub === 'check' || sub === 'buscar') {
    if (!canManage) return m.reply('⛔ Solo administradores.')
    await m.reply('🔄 Buscando capítulos nuevos...')
    const r = await checkAll()
    if (r === 'busy') return m.reply('⏳ Ya hay una revisión en curso.')
    if (r === 'offline') return m.reply('⚠️ WhatsApp no está conectado ahora mismo.')
    if (r === 'error') return m.reply('⚠️ No pude leer ZonaTMO ahora; se reintenta solo.')
    return m.reply('✅ Listo. Solo se avisaron capítulos nuevos.')
  }

  return m.reply(menu(usedPrefix))
}

setTimeout(() => startPoller(), 10_000).unref?.()

handler.command = 'manga'
handler.category = 'anime'
handler.description = 'Avisa capítulos nuevos de manga desde ZonaTMO.'
handler.run = handler

export default handler
