// torrent-notify.js — Notificador de torrents como tio-notify en Rikka,
// pero mirando el RSS de Nyaa en vez de una página de anime.
// Autor: Jhon 𝗖𝗜𝗗. El bot sondea el RSS de Nyaa cada 5 minutos y
// manda lo nuevo de los grupos que estén prendidos en ese chat:
// `.varyg on`, `.hub on`, `.raws on` (empiezan apagados) y `off`
// para quitarlos. Solo se toman torrents de VARYG, ToonsHub y
// Erai-raws. Cuando aparece uno nuevo, se baja con aria2c (el mismo
// motor del comando .torrent, con sus mismos límites: 2 GB por
// archivo, 20 archivos, 10 GB en total, 15 minutos, corta a los 2 min
// sin velocidad) y se manda al grupo como documento sin caption, con
// tarjeta ✦ y reacciones ⏳📥📤✅❌ sobre el mensaje de estado. Los ya
// enviados quedan en un JSON y no se repiten.
//
// Comandos para elegir a mano: `.varyg check` muestra los 10 últimos
// de VARYG en una lista nativa con botones para tocar; `.varyg check
// 3` manda el tercero más reciente directamente. Igual `.hub check` y
// `.raws check`.
//
// Filtro de idiomas: antes de bajar un torrent, el bot abre su página
// en Nyaa y lee los audios y subtítulos. Solo pasa si tiene al menos
// un audio permitido (japonés, español latino, español castellano,
// inglés) Y al menos un subtítulo permitido (español latino, español
// castellano, inglés). Si la página no dice los idiomas, se descarta.
// Ojo: casi todos los lanzamientos de estos grupos traen audio
// japonés y subtítulos en inglés/español, así que el filtro deja
// pasar la mayoría; lo que de verdad recorta el volumen son los
// grupos prendidos y que de cada episodio solo se baja la mejor
// calidad.
//
// Detalles que importan:
// - Nyaa publica el mismo episodio en varias calidades (Erai-raws
//   saca 480p/720p/1080p): de cada episodio se baja solo una, la mejor
//   (1080p > 720p > 480p); si la mejor sale después, se baja esa y no
//   la anterior. El "episodio" se reconoce por el núcleo del título
//   (título sin grupo, sin corchetes y sin calidad).
// - VARYG pone el grupo al final con guion (`...H.264-VARYG`);
//   ToonsHub y Erai-raws lo ponen al inicio entre corchetes
//   (`[Erai-raws] ...`). El filtro acepta las dos formas.
// - La primera vez que se prende un grupo NO se descarga nada: lo
//   que ya está en el RSS se marca como visto (como rss-notify).
// - Un torrent sin semillas se marca como visto y no se baja; uno
//   que falla al bajar se reintenta solo si pasaron 6 horas.
// - Los torrents dependen de semillas: sin ellas no hay descarga y el
//   aviso dirá que falló. No es un fallo del bot, es la red BitTorrent.

import * as cheerio from 'cheerio'
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { proto, generateWAMessageFromContent } from 'baileys'

const execFileAsync = promisify(execFile)

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BOT_ROOT = path.resolve(__dirname, '..')

// Solo estos grupos (constante arriba del archivo para añadir más).
const ALLOWED_GROUPS = ['VARYG', 'ToonsHub', 'Erai-raws']
// Comando -> grupo: varyg = VARYG, hub = ToonsHub, raws = Erai-raws.
const GROUP_MAP = { varyg: 'VARYG', hub: 'ToonsHub', raws: 'Erai-raws' }
const GROUP_KEY_OF = Object.fromEntries(Object.entries(GROUP_MAP).map(([k, v]) => [v, k]))
const NYAA_RSS = process.env.TN_RSS_BASE || 'https://nyaa.si/?page=rss&c=1_2&f=0&q='
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

// Límites iguales que el comando .torrent.
const MAX_SIZE = 2 * 1024 * 1024 * 1024
const MAX_TOTAL = 10 * 1024 * 1024 * 1024
const MAX_FILES = 20
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000
const FAILED_RETRY_MS = 6 * 60 * 60 * 1000
const LANG_RETRY_MS = 10 * 60 * 1000
const MAX_SEEN = 500
const MAX_CORES = 500

// Intervalo del sondeo: 5 min por defecto, entre 1 y 60 min.
const DEFAULT_INTERVAL_SEC = 30
const MIN_INTERVAL_SEC = 30
const MAX_INTERVAL_SEC = 60 * 60

const TN_DIR = path.resolve('lib/system/tmp/torrent-notify')
const STATE_PATH = path.join(TN_DIR, 'torrent-notify.json')

const runtime = globalThis.__rembotTnState ??= { storedSock: null, running: false, started: false, timer: null, initTimer: null }

const EXT_MIME = {
  '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.avi': 'video/x-msvideo',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.opus': 'audio/opus', '.wav': 'audio/wav', '.flac': 'audio/flac',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.zip': 'application/zip', '.rar': 'application/vnd.rar',
  '.7z': 'application/x-7z-compressed', '.apk': 'application/vnd.android.package-archive',
  '.txt': 'text/plain', '.srt': 'text/plain', '.ass': 'text/plain',
  '.epub': 'application/epub+zip', '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

function mimeFor(ext) {
  return EXT_MIME[String(ext || '').toLowerCase()] || 'application/octet-stream'
}

function formatBytes(bytes = 0) {
  if (!bytes || Number.isNaN(bytes)) return 'Desconocido'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = Number(bytes)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++ }
  return `${size.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`
}

function cleanText(x) {
  return String(x || '').replace(/\s+/g, ' ').trim()
}

function parseAriaSize(text) {
  if (!text) return null
  const m = String(text).trim().match(/^([\d.,]+)\s*([KMGT]?i?B)$/i)
  if (!m) return null
  const value = Number(m[1].replace(/,/g, ''))
  if (!Number.isFinite(value)) return null
  const mult = { B: 1, KB: 1024, KIB: 1024, MB: 1024 ** 2, MIB: 1024 ** 2, GB: 1024 ** 3, GIB: 1024 ** 3, TB: 1024 ** 4, TIB: 1024 ** 4 }
  return Math.round(value * (mult[m[2].toUpperCase()] || 1))
}

// --- Estado (JSON atómico, como crunchyroll-notify) ---

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_PATH, 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {}
  return {}
}

function saveState(state) {
  try {
    fs.mkdirSync(TN_DIR, { recursive: true })
    const tmp = `${STATE_PATH}.tmp.${process.pid}.${Date.now()}`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
    fs.renameSync(tmp, STATE_PATH)
  } catch (error) {
    console.error('[torrent-notify] no se pudo guardar el estado:', error?.message || error)
  }
}

function getIntervalSec(state) {
  const n = Number(state.__config?.intervalSec)
  if (Number.isFinite(n)) return Math.min(MAX_INTERVAL_SEC, Math.max(MIN_INTERVAL_SEC, Math.floor(n)))
  return DEFAULT_INTERVAL_SEC
}

// `60s` -> 60, `60m` -> 3600, `5` -> 300 (sin letra son minutos).
// Devuelve null si no es válido o está fuera de rango (30 s – 60 m).
function parseDuration(raw) {
  const m = String(raw || '').trim().toLowerCase().match(/^(\d+)\s*([sm])?$/)
  if (!m) return null
  const sec = m[2] === 's' ? Number(m[1]) : Number(m[1]) * 60
  if (sec < MIN_INTERVAL_SEC || sec > MAX_INTERVAL_SEC) return null
  return sec
}

function formatInterval(sec) {
  return sec % 60 === 0 ? `${sec / 60} min` : `${sec} s`
}

// --- Filtro por grupo, calidad y núcleo del título ---

// El grupo va al inicio entre corchetes ([Erai-raws] ...) o al final
// con guion (...H.264-VARYG). Devuelve el grupo o null.
function matchGroup(title) {
  const t = cleanText(title)
  for (const g of ALLOWED_GROUPS) {
    const esc = g.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (new RegExp(`^\\[${esc}\\]`, 'i').test(t)) return g
    if (new RegExp(`-${esc}(?:\\s|\\(|\\[|$)`, 'i').test(t)) return g
  }
  return null
}

// Calidad del título: 1080p > 720p > 480p > resto.
function qualityRank(title) {
  const t = cleanText(title)
  if (/2160p|4k/i.test(t)) return 4
  if (/1080p/i.test(t)) return 3
  if (/720p/i.test(t)) return 2
  if (/480p/i.test(t)) return 1
  return 0
}

// Núcleo del título: sin grupo, sin bloques [...] y sin calidad.
// Dos calidades del mismo episodio dan el mismo núcleo.
function titleCore(title) {
  let t = cleanText(title).toLowerCase()
  for (const g of ALLOWED_GROUPS) {
    t = t.replace(new RegExp(`^\\[${g.toLowerCase()}\\]\\s*`, 'i'), '')
    t = t.replace(new RegExp(`-${g.toLowerCase()}(?:\\s|\\(|\\[|$)`, 'i'), ' ')
  }
  t = t.replace(/\[[^\]]*\]/g, ' ')
  t = t.replace(/\b(2160p|1080p|720p|480p|4k)\b/gi, ' ')
  return t.replace(/\s+/g, ' ').trim()
}

// --- Filtro de idiomas (se lee de la página del torrent en Nyaa) ---
//
// Los tres grupos publican los idiomas en la descripción, con tres
// formatos distintos:
// - VARYG: `Audios (1): Japanese, AAC 2.0` / `Subtitles (9): English, ...`
// - ToonsHub: `Audio: Japanese` / `Subtitles: English, Chinese, ...`
// - Erai-raws: `Audio Info:` + líneas `**Japanese** ...` /
//   `Subtitles Info:` + líneas `**English** ...`
// Por eso se lee por secciones: el texto entre el encabezado de
// audios y el de subtítulos, y el de subtítulos hasta el siguiente
// encabezado (Chapters/Duration/...).

const LANG_WORDS = ['japanese', 'english', 'spanish', 'chinese', 'arabic', 'german', 'french', 'italian', 'portuguese', 'russian', 'korean', 'indonesian', 'thai', 'vietnamese', 'malay', 'polish', 'turkish', 'dutch', 'hindi']
const ALLOWED_AUDIOS = new Set(['ja', 'es-lat', 'es-eu', 'en'])
const ALLOWED_SUBS = new Set(['es-lat', 'es-eu', 'en'])

// Extrae códigos de idioma de un trozo de texto: ja/en/es-lat/es-eu/u
// otro idioma conocido (los demás se devuelven como 'other').
function langCodesOf(text) {
  const codes = new Set()
  const t = String(text || '')
  if (/japanese/i.test(t)) codes.add('ja')
  if (/\benglish\b/i.test(t)) codes.add('en')
  for (const m of t.matchAll(/spanish\s*\(([^)]*)\)/gi)) {
    const q = String(m[1] || '').toLowerCase()
    if (/latin|mexico|argentina|colombia|chile|peru|venezuela|ecuador|bolivia|paraguay|uruguay|cuba|dominican|puerto/.test(q)) codes.add('es-lat')
    else codes.add('es-eu')
  }
  // "Spanish" sin paréntesis (Erai lo usa para el europeo, que ya
  // viene aparte como "Spanish (Latin_America)").
  if (/spanish(?!\s*\()/i.test(t)) codes.add('es-eu')
  for (const w of LANG_WORDS) {
    if (w === 'japanese' || w === 'english' || w === 'spanish') continue
    if (new RegExp(`\\b${w}\\b`, 'i').test(t)) codes.add('other')
  }
  return codes
}

// Recorta la sección que empieza en el encabezado `startRe` y termina
// en el primer encabezado de `stopRes` (o al final del texto).
function sectionText(lines, startRe, stopRes) {
  const start = lines.findIndex(l => startRe.test(l))
  if (start < 0) return ''
  let end = lines.length
  for (let i = start + 1; i < lines.length; i++) {
    if (stopRes.some(re => re.test(lines[i]))) { end = i; break }
  }
  return lines.slice(start, end).join('\n')
}

function parseLanguages(descText) {
  const lines = String(descText || '').split('\n').map(l => l.trim()).filter(Boolean)
  // El encabezado puede llevar contador ("Audios (1):") o "Info"
  // ("Audio Info:") además del simple ("Audio:").
  const audioHeadRe = /audios?\s*(?:\([^)]*\)|\s*info)?\s*:/i
  const subHeadRe = /subtitles?\s*(?:\([^)]*\)|\s*info)?\s*:/i
  const audioText = sectionText(lines, audioHeadRe, [subHeadRe, /chapters?/i, /duration/i])
  const subText = sectionText(lines, subHeadRe, [/chapters?/i, /duration/i, audioHeadRe])
  if (!audioText && !subText) return null
  return { audios: langCodesOf(audioText), subs: langCodesOf(subText) }
}

// Lee los idiomas de la página del torrent. Devuelve null si la página
// cargó pero no dice los idiomas (o el torrent ya no existe). LANZA un
// error si la página no se pudo leer (red, tiempo agotado, HTTP 5xx):
// eso es transitorio y el llamador lo reintenta en vez de descartar.
async function fetchLanguages(viewUrl) {
  let res
  try {
    res = await fetch(viewUrl, {
      headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml,*/*' },
      signal: AbortSignal.timeout(30000),
    })
  } catch (error) {
    throw new Error(`No se pudo leer la página: ${error?.message || error}`)
  }
  if (res.status === 404 || res.status === 410) return null
  if (!res.ok) throw new Error(`La página respondió HTTP ${res.status}.`)
  const htmlText = await res.text()
  const $ = cheerio.load(htmlText)
  const desc = $('#torrent-description').text() || ''
  if (!desc.trim()) return null
  return parseLanguages(desc)
}

function passesLanguage(langs) {
  if (!langs) return false
  const audioOk = [...langs.audios].some(c => ALLOWED_AUDIOS.has(c))
  const subOk = [...langs.subs].some(c => ALLOWED_SUBS.has(c))
  return audioOk && subOk
}

// --- aria2c (mismo patrón que torrent.js: binario del sistema o
// descarga estática a lib/aria2c, sin sembrar) ---

const ARIA2_VERSION = '3.1.1'
const ARIA2_ASSET = process.arch === 'arm64'
  ? `aria2-next-${ARIA2_VERSION}-linux-aarch64`
  : `aria2-next-${ARIA2_VERSION}-linux-x86_64`
const ARIA2_URLS = [
  `https://github.com/AnInsomniacy/aria2-next/releases/download/v${ARIA2_VERSION}/${ARIA2_ASSET}`,
  `https://github.com/AnInsomniacy/aria2-next/releases/latest/download/${ARIA2_ASSET}`,
]
const ARIA2_PATH = path.join(BOT_ROOT, 'lib', 'aria2c')

const aria2State = globalThis.__rembotAria2State ??= { verifiedPath: null, initPromise: null }

async function ensureAria2c() {
  if (aria2State.verifiedPath) return aria2State.verifiedPath
  if (aria2State.initPromise) return aria2State.initPromise

  aria2State.initPromise = (async () => {
    for (const candidate of [ARIA2_PATH, 'aria2c']) {
      try {
        if (candidate === ARIA2_PATH) await fsp.access(candidate, fs.constants.X_OK)
        await execFileAsync(candidate, ['--version'], { timeout: 15000 })
        aria2State.verifiedPath = candidate
        return candidate
      } catch {}
    }

    let lastError = null
    for (const url of ARIA2_URLS) {
      const tmpBin = `${ARIA2_PATH}.tmp.${process.pid}.${Date.now()}`
      try {
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60000) })
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const buffer = Buffer.from(await res.arrayBuffer())
        if (buffer.length < 1_000_000 || !buffer.subarray(0, 4).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
          throw new Error('El archivo descargado no es un binario ELF válido.')
        }
        await fsp.mkdir(path.dirname(ARIA2_PATH), { recursive: true })
        await fsp.writeFile(tmpBin, buffer, { mode: 0o755 })
        await fsp.rename(tmpBin, ARIA2_PATH)
        await execFileAsync(ARIA2_PATH, ['--version'], { timeout: 15000 })
        aria2State.verifiedPath = ARIA2_PATH
        return ARIA2_PATH
      } catch (error) {
        lastError = error
        await fsp.rm(tmpBin, { force: true }).catch(() => {})
      }
    }
    throw new Error(`No pude preparar aria2c: ${lastError?.message || 'descarga fallida'}.`)
  })().finally(() => {
    aria2State.initPromise = null
  })

  return aria2State.initPromise
}

// Recorre una carpeta y devuelve sus archivos (sin controles .aria2
// ni el .torrent de origen). Comprueba que nada se salga de la carpeta.
async function walkFiles(dir) {
  const out = []
  async function walk(current) {
    let entries
    try {
      entries = await fsp.readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) { await walk(full); continue }
      if (!entry.isFile()) continue
      if (entry.name.endsWith('.aria2') || entry.name.endsWith('.torrent')) continue
      const resolved = path.resolve(full)
      if (!resolved.startsWith(path.resolve(dir) + path.sep)) continue
      try {
        const stat = await fsp.stat(resolved)
        out.push({ filePath: resolved, rel: path.relative(dir, resolved), size: stat.size })
      } catch {}
    }
  }
  await walk(dir)
  return out
}

// --- RSS de Nyaa ---

// Lee el RSS de una búsqueda y devuelve los items nuevos-viejos en
// orden (el RSS ya viene del más reciente al más viejo).
async function fetchRss(query) {
  const url = NYAA_RSS + encodeURIComponent(query)
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/rss+xml,application/xml,text/xml,*/*' },
    signal: AbortSignal.timeout(30000),
  })
  if (!res.ok) throw new Error(`Nyaa respondió HTTP ${res.status}.`)
  const xml = await res.text()
  const $ = cheerio.load(xml, { xml: true })
  const items = []
  $('item').each((_, el) => {
    const fields = {}
    $(el).children().each((_, child) => {
      const tag = String(child.tagName || '').toLowerCase().replace(/^.*:/, '')
      if (!fields[tag]) fields[tag] = $(child).text().trim()
    })
    const title = cleanText(fields.title)
    const link = cleanText(fields.link)
    if (!title || !link) return
    const seedersNum = Number(fields.seeders)
    const sizeNum = Number(fields.size)
    items.push({
      title,
      link,
      guid: cleanText(fields.guid) || link,
      pubDate: Date.parse(fields.pubdate) || 0,
      // Ojo: Number('0') es 0 y `0 || null` da null; 0 semillas es
      // un valor real y debe quedarse en 0 para poder descartarlo.
      seeders: Number.isFinite(seedersNum) ? seedersNum : null,
      size: Number.isFinite(sizeNum) ? sizeNum : null,
    })
  })
  return items
}

// --- Descarga de un torrent con aria2c (mismo patrón que torrent.js) ---

async function downloadTorrent({ source, tmpDir, onProgress }) {
  const aria2c = await ensureAria2c()
  let totalBytes = 0
  let lastPct = -1
  let child = null
  const args = [
    `--dir=${tmpDir}`,
    '--seed-time=0',
    '--bt-stop-timeout=120',
    '--summary-interval=5',
    '--file-allocation=none',
    '--allow-overwrite=true',
    '--auto-file-renaming=false',
    source,
  ]
  const exitCode = await new Promise((resolve, reject) => {
    let settled = false
    let tail = ''
    const finish = (value, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      try { child?.kill('SIGKILL') } catch {}
      finish(null, new Error('La descarga tardó más de 15 minutos, puede que tenga pocas semillas.'))
    }, DOWNLOAD_TIMEOUT_MS)

    try {
      child = spawn(aria2c, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish(null, error)
      return
    }

    const onChunk = (chunk) => {
      const text = String(chunk || '')
      tail = (tail + text).slice(-2000)
      for (const line of text.split(/[\r\n]+/)) {
        const m = line.match(/\[#[0-9a-f]+\s+([\d.]+[KMGT]?i?B)\/([\d.]+[KMGT]?i?B)\((\d+)%\)[^\]]*DL:([\d.]+[KMGT]?i?B)/i)
        if (!m) continue
        const downloaded = parseAriaSize(m[1]) ?? 0
        const total = parseAriaSize(m[2]) ?? 0
        const pct = Number(m[3]) || 0
        const speed = parseAriaSize(m[4]) ?? 0
        if (total > 0) totalBytes = total
        if (totalBytes > MAX_TOTAL) {
          try { child?.kill('SIGKILL') } catch {}
          finish(null, new Error(`Ese torrent pesa ${formatBytes(totalBytes)} y supera el tope total de 10 GB.`))
          return
        }
        if (pct >= lastPct + 20 && pct < 100) {
          lastPct = pct
          onProgress?.(pct, downloaded, totalBytes, speed)
        }
      }
    }
    child.stdout?.on('data', onChunk)
    child.stderr?.on('data', onChunk)
    child.once('error', (error) => finish(null, new Error(`No pude ejecutar aria2c: ${error?.message || error}`)))
    child.once('close', (code) => {
      if (code === 0) finish(0)
      else finish(null, new Error(`aria2c terminó con error (código ${code}). ${cleanText(tail.replace(/\[#[^\]]*\]/g, '').slice(-300)) || 'Sin más detalle.'}`))
    })
  })
  if (exitCode !== 0) throw new Error('La descarga no terminó bien.')
  return { totalBytes }
}

// --- Socket vivo y envío con reintento (como tio-notify / crunchyroll) ---

function getSock(fallback) {
  return global.sock || fallback || runtime.storedSock || null
}

function isSockReady(sock) {
  if (!sock || typeof sock.sendMessage !== 'function') return false
  if (sock.ws?.isClosed === true || sock.ws?.isClosing === true || sock.ws?.isConnecting === true) return false
  if (typeof sock.ws?.readyState === 'number' && sock.ws.readyState !== 1) return false
  if ('user' in sock && !sock.user?.id && !sock.authState?.creds?.me?.id) return false
  return true
}

const SEND_WAITS_MS = [0, 10_000, 30_000, 60_000]

async function sendWithRetry(chatId, content, opts) {
  let lastError = null
  for (let i = 0; i < SEND_WAITS_MS.length; i++) {
    if (i > 0) await new Promise(r => setTimeout(r, SEND_WAITS_MS[i]))
    const sock = getSock()
    if (!isSockReady(sock)) { lastError = new Error('socket no listo'); continue }
    try {
      return await sock.sendMessage(chatId, content, opts)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError || new Error('no se pudo enviar')
}

async function reactOn(chatId, key, emoji) {
  try {
    const sock = getSock()
    if (!isSockReady(sock) || !key) return
    await sock.sendMessage(chatId, { react: { text: emoji, key } })
  } catch {}
}

// --- Un torrent nuevo: bajar y mandar ---

function statusText({ name, group, size, pct = null, downloaded = 0, total = 0, speed = 0 }) {
  let text = `*「✦」 𝗧𝗢𝗥𝗥𝗘𝗡𝗧*\n> ❀ ɴᴏᴍʙʀᴇ » *${name}*\n> ✐ ɢʀᴜᴘᴏ » *${group}*`
  if (size) text += `\n> ❒ ᴘᴇsᴏ » *${formatBytes(size)}*`
  if (pct === null) text += `\n> ✰ ᴘʀᴏɢʀᴇsᴏ » *Empezando…*`
  else if (pct < 100) text += `\n> ✰ ᴘʀᴏɢʀᴇsᴏ » *${pct}%* │ ❒ *${formatBytes(downloaded)} / ${formatBytes(total)}*\n> ✰ ᴠᴇʟᴏᴄɪᴅᴀᴅ » *${formatBytes(speed)}/s*`
  else text += `\n> ✰ ᴘʀᴏɢʀᴇsᴏ » *Completado*`
  return text
}

async function deliverTorrent(chatId, item, group) {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rembot-tn-'))
  let statusMsg = null
  let statusEditOk = true
  const editStatus = (text) => {
    if (statusEditOk && statusMsg?.key) {
      const sock = getSock()
      if (!isSockReady(sock)) return
      sock.sendMessage(chatId, { text, edit: statusMsg.key }).catch(() => { statusEditOk = false })
    }
  }
  try {
    statusMsg = await sendWithRetry(chatId, { text: statusText({ name: item.title, group, size: item.size }) })
    await reactOn(chatId, statusMsg?.key, '⏳')
    // El .torrent se baja a un archivo y aria2c lo lee de ahí.
    const res = await fetch(item.link, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(30000) })
    if (!res.ok) throw new Error(`No pude bajar el .torrent (HTTP ${res.status}).`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf[0] !== 0x64) throw new Error('El enlace no es un archivo .torrent válido.')
    const torrentFile = path.join(tmpDir, 'fuente.torrent')
    await fsp.writeFile(torrentFile, buf)

    await reactOn(chatId, statusMsg?.key, '📥')
    await downloadTorrent({
      source: torrentFile,
      tmpDir,
      onProgress: (pct, downloaded, total, speed) => editStatus(statusText({ name: item.title, group, size: item.size, pct, downloaded, total, speed })),
    })

    const files = await walkFiles(tmpDir)
    const sendable = files.filter(f => (f.size || 0) <= MAX_SIZE).slice(0, MAX_FILES)
    if (!sendable.length) throw new Error('Se descargó, pero no quedó ningún archivo para enviar (pasan de 2 GB o del límite de 20).')
    await reactOn(chatId, statusMsg?.key, '📤')
    let sent = 0
    for (const file of sendable) {
      const name = path.basename(file.rel) || item.title
      try {
        const sock = getSock()
        if (!isSockReady(sock)) throw new Error('socket no listo')
        await sock.sendMessage(chatId, {
          document: { url: file.filePath },
          mimetype: mimeFor(path.extname(name)),
          fileName: name,
        })
        sent++
      } catch (error) {
        console.error('[torrent-notify] no se pudo enviar', name, error?.message || error)
      }
    }
    if (!sent) throw new Error('Se descargó, pero no pude enviar ningún archivo por WhatsApp.')
    editStatus(statusText({ name: item.title, group, size: item.size, pct: 100 }))
    await reactOn(chatId, statusMsg?.key, '✅')
    return sent
  } catch (error) {
    editStatus(`*「✦」 𝗧𝗢𝗥𝗥𝗘𝗡𝗧*\n> ✖ ᴇʀʀᴏʀ » *${item.title}*\n> ✖ ᴇʀʀᴏʀ » *${error?.message || 'No se pudo descargar.'}*`)
    if (statusMsg?.key) await reactOn(chatId, statusMsg.key, '❌')
    throw error
  } finally {
    try { await fsp.rm(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

// --- Sondeo ---

// Estado por chat: qué grupos están prendidos (empiezan apagados),
// y por cada grupo sus vistos, núcleos enviados, fallos y la última
// lista mostrada por el check (para los botones).
function subOf(state, chatId) {
  const sub = state[chatId]
  if (!sub || typeof sub !== 'object') return null
  if (!sub.groups || typeof sub.groups !== 'object') sub.groups = {}
  if (!sub.seen || typeof sub.seen !== 'object' || Array.isArray(sub.seen)) sub.seen = {}
  if (!sub.sentCores || typeof sub.sentCores !== 'object' || Array.isArray(sub.sentCores)) sub.sentCores = {}
  if (!sub.failed || typeof sub.failed !== 'object' || Array.isArray(sub.failed)) sub.failed = {}
  if (!sub.langFailed || typeof sub.langFailed !== 'object' || Array.isArray(sub.langFailed)) sub.langFailed = {}
  if (!sub.lists || typeof sub.lists !== 'object') sub.lists = {}
  for (const key of Object.keys(GROUP_MAP)) {
    if (typeof sub.groups[key] !== 'boolean') sub.groups[key] = false
    if (!Array.isArray(sub.seen[key])) sub.seen[key] = []
    if (!sub.sentCores[key] || typeof sub.sentCores[key] !== 'object') sub.sentCores[key] = {}
    if (!sub.failed[key] || typeof sub.failed[key] !== 'object') sub.failed[key] = {}
    if (!sub.langFailed[key] || typeof sub.langFailed[key] !== 'object') sub.langFailed[key] = {}
  }
  return sub
}

function ensureSub(state, chatId) {
  if (!state[chatId] || typeof state[chatId] !== 'object') state[chatId] = {}
  return subOf(state, chatId)
}

function markSent(state, chatId, groupKey, item, rank) {
  const sub = subOf(state, chatId)
  if (!sub) return
  const core = titleCore(item.title)
  if (!sub.seen[groupKey].includes(item.guid)) sub.seen[groupKey].push(item.guid)
  if (core) sub.sentCores[groupKey][core] = Math.max(sub.sentCores[groupKey][core] || 0, rank)
  delete sub.failed[groupKey][item.guid]
  delete sub.langFailed[groupKey][item.guid]
  if (sub.seen[groupKey].length > MAX_SEEN) sub.seen[groupKey] = sub.seen[groupKey].slice(-MAX_SEEN)
  const coreKeys = Object.keys(sub.sentCores[groupKey])
  if (coreKeys.length > MAX_CORES) {
    for (const k of coreKeys.slice(0, coreKeys.length - MAX_CORES)) delete sub.sentCores[groupKey][k]
  }
  saveState(state)
}

async function checkGroup(chatId, groupKey, state) {
  const sub = subOf(state, chatId)
  if (!sub || !sub.groups[groupKey]) return { sent: 0, skipped: 0, failed: 0 }
  const groupName = GROUP_MAP[groupKey]
  const now = Date.now()
  let items
  try {
    items = await fetchRss(groupName)
  } catch (error) {
    console.error('[torrent-notify] RSS falló para', groupName, error?.message || error)
    return { sent: 0, skipped: 0, failed: 0, rssError: error?.message || String(error) }
  }
  const seen = new Set(sub.seen[groupKey])
  const cores = sub.sentCores[groupKey]
  const isNewGroup = sub.seen[groupKey].length === 0 && Object.keys(cores).length === 0
  if (isNewGroup) {
    // Primera vez que se prende este grupo: lo que ya está en el
    // RSS se marca como visto y no se descarga nada (si no, bajaría
    // 75 torrents de golpe).
    sub.seen[groupKey] = items.map(i => i.guid).slice(0, MAX_SEEN)
    for (const item of items) {
      const core = titleCore(item.title)
      if (core) cores[core] = Math.max(cores[core] || 0, qualityRank(item.title))
    }
    saveState(state)
    console.log(`[torrent-notify] ${chatId} (${groupName}): primera vez, ${items.length} marcados como vistos`)
    return { sent: 0, skipped: items.length, failed: 0, seeded: true }
  }

  // Solo este grupo, no vistos, no fallidos recientes, con semillas.
  const candidates = []
  for (const item of items) {
    if (matchGroup(item.title) !== groupName) continue
    if (seen.has(item.guid)) continue
    if (sub.failed[groupKey][item.guid] && now - sub.failed[groupKey][item.guid] < FAILED_RETRY_MS) continue
    if (sub.langFailed[groupKey][item.guid] && now - sub.langFailed[groupKey][item.guid] < LANG_RETRY_MS) continue
    if (item.seeders === 0) { sub.seen[groupKey].push(item.guid); continue }
    candidates.push({ ...item, group: groupName })
  }
  // De cada episodio (mismo núcleo) solo la mejor calidad.
  const byCore = new Map()
  for (const item of candidates) {
    const core = titleCore(item.title)
    if (!core) continue
    const rank = qualityRank(item.title)
    const prev = byCore.get(core)
    if (!prev || rank > prev.rank) byCore.set(core, { ...item, core, rank })
  }
  const picked = [...byCore.values()]
    .filter(item => (cores[item.core] || 0) < item.rank)
    .sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0))

  let sent = 0
  let failed = 0
  for (const item of picked) {
    // Filtro de idiomas: se lee la página del torrent. Si la página no
    // se pudo leer, NO se marca como visto: se reintenta 10 min después
    // (antes se descartaba para siempre igual que un idioma no permitido).
    let langs = null
    let langReadFailed = false
    try { langs = await fetchLanguages(item.guid) } catch (error) {
      langReadFailed = true
      console.log('[torrent-notify] idiomas no leídos (reintento en 10 min):', item.title, error?.message || error)
    }
    if (langReadFailed) {
      sub.langFailed[groupKey][item.guid] = now
      saveState(state)
      continue
    }
    delete sub.langFailed[groupKey][item.guid]
    if (!passesLanguage(langs)) {
      console.log('[torrent-notify] descartado por idiomas:', item.title)
      sub.seen[groupKey].push(item.guid)
      saveState(state)
      continue
    }
    try {
      await deliverTorrent(chatId, item, item.group)
      sent++
      markSent(state, chatId, groupKey, item, item.rank)
    } catch (error) {
      failed++
      sub.failed[groupKey][item.guid] = now
      sub.seen[groupKey].push(item.guid)
      saveState(state)
      console.error('[torrent-notify] falló', item.title, error?.message || error)
    }
  }
  // Los candidatos no elegidos (peor calidad que otro del mismo
  // episodio) también se marcan para no reprocesarlos cada vez.
  // Los que fallaron por lectura de idiomas NO se marcan: se reintentan.
  for (const item of candidates) {
    if (sub.langFailed[groupKey][item.guid]) continue
    if (!sub.seen[groupKey].includes(item.guid)) sub.seen[groupKey].push(item.guid)
  }
  if (sub.seen[groupKey].length > MAX_SEEN) sub.seen[groupKey] = sub.seen[groupKey].slice(-MAX_SEEN)
  saveState(state)
  return { sent, skipped: candidates.length - picked.length, failed }
}

// Los 10 últimos de un grupo que se pueden bajar (con semillas y con
// los idiomas permitidos). Para el check manual: incluye los ya
// enviados, porque es una lista para elegir, no de novedades.
async function latestGroupItems(groupKey) {
  const groupName = GROUP_MAP[groupKey]
  const items = await fetchRss(groupName)
  const byCore = new Map()
  for (const item of items) {
    if (matchGroup(item.title) !== groupName) continue
    if (item.seeders === 0) continue
    const core = titleCore(item.title)
    if (!core) continue
    const rank = qualityRank(item.title)
    const prev = byCore.get(core)
    if (!prev || rank > prev.rank) byCore.set(core, { ...item, group: groupName, core, rank })
  }
  const picked = [...byCore.values()].sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0))
  const out = []
  for (const item of picked) {
    if (out.length >= 10) break
    let langs = null
    try { langs = await fetchLanguages(item.guid) } catch {}
    if (!passesLanguage(langs)) continue
    out.push(item)
  }
  return out
}

async function checkAll(manual = false) {
  if (runtime.running) {
    console.log('[torrent-notify] sondeo en curso, se salta este turno')
    return { skipped: true }
  }
  runtime.running = true
  const summary = { sent: 0, failed: 0, subs: 0 }
  try {
    const state = loadState()
    const chats = Object.keys(state).filter(k => {
      if (k === '__config') return false
      const sub = subOf(state, k)
      return sub && Object.values(sub.groups).some(Boolean)
    })
    summary.subs = chats.length
    for (const chatId of chats) {
      const sub = subOf(state, chatId)
      for (const groupKey of Object.keys(GROUP_MAP)) {
        if (!sub.groups[groupKey]) continue
        try {
          const r = await checkGroup(chatId, groupKey, state)
          summary.sent += r.sent || 0
          summary.failed += r.failed || 0
        } catch (error) {
          console.error('[torrent-notify] sondeo falló para', chatId, groupKey, error?.message || error)
        }
      }
    }
  } finally {
    runtime.running = false
  }
  if (manual) console.log('[torrent-notify] chequeo manual:', JSON.stringify(summary))
  return summary
}

function startPoller() {
  if (runtime.started) return
  runtime.started = true
  const schedule = () => {
    const state = loadState()
    const sec = getIntervalSec(state)
    if (runtime.timer) clearInterval(runtime.timer)
    runtime.timer = setInterval(() => {
      checkAll().catch(e => console.error('[torrent-notify] tick:', e?.message || e))
    }, sec * 1000)
    console.log(`[torrent-notify] Poller activo ✓ cada ${Math.round(sec / 60)} min`)
  }
  runtime.initTimer = setTimeout(() => {
    schedule()
    checkAll().catch(e => console.error('[torrent-notify] init:', e?.message || e))
  }, 10_000)
  runtime.reschedule = schedule
}

// --- Comandos (solo owner, como crunchyroll-notify) ---

const head = () => `*「✦」 𝗧𝗢𝗥𝗥𝗘𝗡𝗧 𝗡𝗢𝗧𝗜𝗙𝗬*`

function clip(s, n) {
  s = String(s || '')
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

function targetChat(msg, args) {
  const first = cleanText(args[0] || '')
  if (/^\d+@g\.us$/.test(first)) return first
  return msg.chat
}

function groupsText(groups) {
  return Object.keys(GROUP_MAP).map(k => `${groups[k] ? '✅' : '❌'} ${GROUP_MAP[k]}`).join(' · ')
}

// varyg/hub/raws on|off — prende o apaga ese grupo en este chat.
// Empiezan apagados; prender uno crea la suscripción del chat.
async function runToggle({ msg, args, command, isOwner }) {
  if (!isOwner) return msg.reply('⛔ Solo el dueño puede prender o apagar los grupos.')
  if (!msg.chat.endsWith('@g.us')) return msg.reply('⛔ Estos comandos solo funcionan dentro de un grupo.')
  const action = cleanText(args[0] || '').toLowerCase()
  if (action !== 'on' && action !== 'off') {
    return msg.reply(`${head()}\n> ✐ ᴜsᴏ » *${command} on* · *${command} off*\n> ✐ ɢʀᴜᴘᴏs » *Solo VARYG, ToonsHub y Erai-raws.*`)
  }
  const state = loadState()
  const sub = ensureSub(state, msg.chat)
  sub.groups[command] = action === 'on'
  saveState(state)
  if (action === 'on') {
    return msg.reply(`${head()}\n> ✅ ${GROUP_MAP[command]} » *Prendido en este grupo.*\n> ✐ ɴᴏᴛᴀ » *La primera vez marca lo que ya está en el RSS como visto; solo llegará lo nuevo.*\n> ✐ ᴀᴄᴛɪᴠᴏs » *${groupsText(sub.groups)}*`)
  }
  return msg.reply(`${head()}\n> ✅ ${GROUP_MAP[command]} » *Apagado en este grupo.*\n> ✐ ᴀᴄᴛɪᴠᴏs » *${groupsText(sub.groups)}*`)
}

// Lista nativa con botones (como ytsearch): tocar un episodio lo baja.
async function sendGroupList(msg, sock, groupKey, usedPrefix, items) {
  const groupName = GROUP_MAP[groupKey]
  const state = loadState()
  const sub = ensureSub(state, msg.chat)
  sub.lists[groupKey] = {
    at: Date.now(),
    items: items.map(i => ({ guid: i.guid, title: i.title, link: i.link, group: i.group, seeders: i.seeders, size: i.size, core: i.core, rank: i.rank, pubDate: i.pubDate })),
  }
  saveState(state)
  const sections = [{
    title: groupName,
    rows: items.map(item => ({
      id: `${usedPrefix}tndl ${item.guid}`,
      title: clip(item.title, 72),
      description: clip(`${formatBytes(item.size)} · ${groupName}`, 72),
    })),
  }]
  const text = `${head()}\n> ❀ ${groupName} » *Los ${items.length} últimos con los idiomas permitidos.*\n> ✐ ᴇʟɪɢᴇ » *Toca un episodio y se descarga.*`
  const content = {
    viewOnceMessage: {
      message: {
        messageContextInfo: { deviceListMetadata: {}, deviceListMetadataVersion: 2 },
        interactiveMessage: proto.Message.InteractiveMessage.create({
          header: proto.Message.InteractiveMessage.Header.create({ title: '', hasMediaAttachment: false }),
          body: proto.Message.InteractiveMessage.Body.create({ text }),
          footer: proto.Message.InteractiveMessage.Footer.create({ text: 'Toca un episodio y se descarga automáticamente' }),
          contextInfo: {
            stanzaId: msg.key?.id,
            participant: msg.sender,
            quotedMessage: msg.message,
            ...(msg.expiration ? { expiration: msg.expiration } : {}),
          },
          nativeFlowMessage: proto.Message.InteractiveMessage.NativeFlowMessage.create({
            buttons: [{
              name: 'single_select',
              buttonParamsJson: JSON.stringify({ title: 'Seleccionar episodio', sections }),
            }],
            messageParamsJson: '',
          }),
        }),
      },
    },
  }
  const waMsg = generateWAMessageFromContent(msg.chat, content, { userJid: sock.user?.id })
  const biz = {
    tag: 'biz',
    attrs: {},
    content: [{ tag: 'interactive', attrs: { type: 'native_flow', v: '1' }, content: [{ tag: 'native_flow', attrs: { v: '9', name: 'mixed' } }] }],
  }
  const additionalNodes = msg.isGroup ? [biz] : [biz, { tag: 'bot', attrs: { biz_bot: '1' } }]
  await sock.relayMessage(msg.chat, waMsg.message, { messageId: waMsg.key.id, additionalNodes })
}

// varyg/hub/raws check [1-10] — sin número lista con botones, con
// número manda ese de los más recientes directamente.
async function runGroupCheck({ msg, sock, args, command, isOwner, usedPrefix }) {
  if (!isOwner) return msg.reply('⛔ Solo el dueño puede pedir torrents.')
  if (!msg.chat.endsWith('@g.us')) return msg.reply('⛔ Estos comandos solo funcionan dentro de un grupo.')
  if (sock) runtime.storedSock = sock
  const n = Number(args[1])
  let items
  try {
    items = await latestGroupItems(command)
  } catch (error) {
    return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *No pude leer el RSS de ${GROUP_MAP[command]} (${error?.message || 'fallo'}).*`)
  }
  if (!items.length) {
    return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *No hay nada que se pueda bajar de ${GROUP_MAP[command]} ahora mismo (o nada con los idiomas permitidos).*`)
  }
  if (args[1] === undefined || args[1] === '') {
    try {
      await sendGroupList(msg, sock, command, usedPrefix, items)
    } catch (error) {
      return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *No pude mandar la lista (${error?.message || 'fallo'}).*`)
    }
    return
  }
  if (!Number.isInteger(n) || n < 1 || n > 10 || n > items.length) {
    return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *Pon un número del 1 al ${items.length}.*`)
  }
  const item = items[n - 1]
  try {
    await deliverTorrent(msg.chat, item, item.group)
    const state = loadState()
    markSent(state, msg.chat, command, item, item.rank)
  } catch (error) {
    return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *No se pudo descargar ${item.title} (${error?.message || 'fallo'}).*`)
  }
}

// tndl — lo que llega al tocar un botón de la lista (interno).
async function runTndl({ msg, sock, args, isOwner }) {
  if (!isOwner) return msg.reply('⛔ Solo el dueño puede bajar torrents.')
  const guid = cleanText(args[0] || '')
  if (!guid) return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *No sé qué torrent es ese.*`)
  await msg.react?.('⏳').catch(() => {})
  const state = loadState()
  const sub = subOf(state, msg.chat)
  let found = null
  let foundKey = null
  if (sub) {
    for (const key of Object.keys(GROUP_MAP)) {
      const list = sub.lists[key]
      if (!list || !Array.isArray(list.items)) continue
      const item = list.items.find(i => i.guid === guid)
      if (item) { found = item; foundKey = key; break }
    }
  }
  if (!found || Date.now() - (sub.lists[foundKey]?.at || 0) > 60 * 60 * 1000) {
    await msg.react?.('❌').catch(() => {})
    return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *Esa lista venció. Pide la lista de nuevo con ${GROUP_MAP[foundKey] ? foundKey + ' check' : 'varyg check'}.*`)
  }
  if (sock) runtime.storedSock = sock
  try {
    await deliverTorrent(msg.chat, found, found.group)
    markSent(state, msg.chat, foundKey, found, found.rank || 0)
    await msg.react?.('✅').catch(() => {})
  } catch (error) {
    await msg.react?.('❌').catch(() => {})
    return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *No se pudo descargar ${found.title} (${error?.message || 'fallo'}).*`)
  }
}

async function runStop({ msg, args, isOwner }) {
  if (!isOwner) return msg.reply('⛔ Solo el dueño puede apagar el notificador.')
  const chatId = targetChat(msg, args)
  const state = loadState()
  if (!state[chatId]) return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *Ese grupo no tiene el notificador activo.*`)
  delete state[chatId]
  saveState(state)
  return msg.reply(`${head()}\n> ✅ ᴀᴘᴀɢᴀᴅᴏ » *El grupo ya no recibe torrents.*`)
}

async function runList({ msg, isOwner }) {
  if (!isOwner) return msg.reply('⛔ Solo el dueño puede ver las suscripciones.')
  const state = loadState()
  const chats = Object.keys(state).filter(k => {
    if (k === '__config') return false
    const sub = subOf(state, k)
    return sub && (Object.values(sub.groups).some(Boolean) || Object.keys(sub.lists).length > 0)
  })
  if (!chats.length) return msg.reply(`${head()}\n> ✖ ᴇʀʀᴏʀ » *No hay ningún grupo con el notificador. Prende uno con varyg on en un grupo.*`)
  let text = `${head()}\n> ✐ ɪɴᴛᴇʀᴠᴀʟᴏ » *cada ${formatInterval(getIntervalSec(state))}*`
  for (const chatId of chats) {
    const sub = subOf(state, chatId)
    const seenCount = Object.values(sub.seen).reduce((a, arr) => a + (arr?.length || 0), 0)
    text += `\n> ❀ ${chatId}\n> ${groupsText(sub.groups)} · ${seenCount} vistos`
  }
  return msg.reply(text)
}

async function runCheck({ msg, sock, isOwner }) {
  if (!isOwner) return msg.reply('⛔ Solo el dueño puede forzar el chequeo.')
  if (sock) runtime.storedSock = sock
  await msg.reply(`${head()}\n> ✐ ᴄʜᴇǫᴜᴇᴀɴᴅᴏ » *Buscando torrents nuevos…*`)
  const summary = await checkAll(true)
  return msg.reply(`${head()}\n> ✅ ᴄʜᴇǫᴜᴇᴏ » *${summary.sent} enviado(s) · ${summary.failed} fallido(s) · ${summary.subs} grupo(s).*`)
}

async function runInterval({ msg, args, isOwner, usedPrefix }) {
  if (!isOwner) return msg.reply('⛔ Solo el dueño puede cambiar el intervalo.')
  const sec = parseDuration(args[0])
  if (sec == null) {
    return msg.reply(`${head()}\n> ✐ ᴜsᴏ » *${usedPrefix}trrval <tiempo>*\n> ❝ ᴇᴊᴇᴍᴘʟᴏ » _${usedPrefix}trrval 60s_ · _${usedPrefix}trrval 60m_\n> ✐ ʀᴀɴɢᴏ » *Entre 30 s y 60 min. Sin letra son minutos.*`)
  }
  const state = loadState()
  state.__config = { ...(state.__config || {}), intervalSec: sec }
  saveState(state)
  if (runtime.reschedule) runtime.reschedule()
  return msg.reply(`${head()}\n> ✅ ɪɴᴛᴇʀᴠᴀʟᴏ » *Sondeo cada ${formatInterval(sec)} en todos los grupos.*`)
}

export default {
  command: ['varyg', 'hub', 'raws', 'tndl', 'tnstop', 'tnlist', 'tncheck', 'trrval'],
  category: 'downloads',
  description: 'Notificador de torrents de Nyaa (solo VARYG, ToonsHub y Erai-raws). Uso: `varyg on/off`, `varyg check [1-10]`.',
  run: async (ctx) => {
    const { msg, sock, command } = ctx
    if (sock) runtime.storedSock = sock
    if (command === 'varyg' || command === 'hub' || command === 'raws') {
      if (cleanText(ctx.args?.[0] || '').toLowerCase() === 'check') return runGroupCheck(ctx)
      return runToggle(ctx)
    }
    if (command === 'tndl') return runTndl(ctx)
    if (command === 'tnstop') return runStop(ctx)
    if (command === 'tnlist') return runList(ctx)
    if (command === 'tncheck') return runCheck(ctx)
    if (command === 'trrval') return runInterval(ctx)
    return msg.reply(`${head()}\n> ✐ ᴜsᴏ » *varyg on/off · varyg check [1-10] · tnstop · tnlist · tncheck · trrval <tiempo>*`)
  },
}

setTimeout(() => startPoller(), 10_000).unref?.()
