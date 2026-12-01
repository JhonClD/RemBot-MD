// torrent-notify.js — Notificador de torrents como tio-notify en Rikka,
// pero mirando el RSS de Nyaa en vez de una página de anime.
// Autor: Jhon 𝗖𝗜𝗗. El bot sondea el RSS de Nyaa cada 30 segundos (`.trrval` lo cambia) y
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
// - Un torrent sin semillas se marca como visto y no se baja (si tiene
//   menos de 1 hora se vuelve a mirar: Nyaa tarda en contar semillas);
//   uno que falla al bajar se reintenta solo si pasaron 6 horas.
// - Si el RSS trae el peso, se descartan ANTES de bajar los que no
//   caben en los límites (más de 2 GB por episodio suelto o 10 GB en
//   total), así gana la mejor calidad que sí se puede enviar.
// - Apagar un grupo y volver a prenderlo empieza de cero (marca lo que
//   ya hay como visto): no baja lo publicado mientras estuvo apagado.
// - Los torrents dependen de semillas: sin ellas no hay descarga y el
//   aviso dirá que falló. No es un fallo del bot, es la red BitTorrent.

// Versión "solución Claude" — cambios respecto a la original:
// - El estado (JSON) ya no se pisa: cada cambio carga y guarda en el
//   momento, sin esperar descargas de por medio (mutate).
// - Los fallos sí se reintentan a las 6 h (antes quedaban como vistos).
// - El peso se lee del RSS ("1.4 GiB") y filtra antes de bajar.
// - Cola de descargas: solo una a la vez (sondeo, botones y `check N`).
// - 0 semillas en algo recién subido no se descarta para siempre.
// - `tncheck` ya no dice "undefined"; `.varyg on` tras `off` resiembra.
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
const NO_SEEDS_GRACE_MS = 60 * 60 * 1000 // 0 semillas en algo de menos de 1 h: se vuelve a mirar
const LANG_CONCURRENCY = 4 // páginas de Nyaa leídas a la vez en `check`

// Intervalo del sondeo: 30 s por defecto, entre 30 s y 60 min (se cambia
// con `.trrval`, por ejemplo `.trrval 5` = cada 5 min).
const DEFAULT_INTERVAL_SEC = 30
const MIN_INTERVAL_SEC = 30
const MAX_INTERVAL_SEC = 60 * 60

const TN_DIR = path.join(BOT_ROOT, 'lib', 'system', 'tmp', 'torrent-notify')
const STATE_PATH = path.join(TN_DIR, 'torrent-notify.json')

const runtime = globalThis.__rembotTnState ??= { storedSock: null, running: false, started: false, timer: null, queue: Promise.resolve() }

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

// Carga el JSON, aplica el cambio y lo guarda, todo seguido y SIN await
// en medio (Node es de un solo hilo, así que nada se cuela). Así un
// sondeo largo o una descarga de minutos nunca pisa con datos viejos lo
// que cambió mientras tanto (`.varyg off`, `trrval`, `tnstop`, listas).
function mutate(fn) {
  const state = loadState()
  const result = fn(state)
  saveState(state)
  return result
}

// Cola de una sola descarga a la vez: el sondeo, los botones y
// `check N` comparten el mismo carril (menos carga en el celular y sin
// envíos duplicados). Un fallo no rompe la cola.
function runExclusive(task) {
  const prev = runtime.queue || Promise.resolve()
  const run = prev.catch(() => {}).then(task)
  runtime.queue = run.catch(() => {})
  return run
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
    if (new RegExp(`-${esc}(?:\\s|\\(|\\[|\\.|$)`, 'i').test(t)) return g
  }
  return null
}

// ¿Parece un lote (varios episodios en un torrent)? Esos sí pueden pasar
// de 2 GB en total porque se mandan archivo por archivo.
function isLikelyBatch(title) {
  return /\bbatch\b|\bcomplete\b|\bS\d{1,2}\b(?!\s*E\d)/i.test(String(title || ''))
}

// Calidad del título: 2160p/4K > 1080p > 720p > 480p > resto.
function qualityRank(title) {
  const t = cleanText(title)
  if (/\b(2160p|4k)\b/i.test(t)) return 4
  if (/1080p/i.test(t)) return 3
  if (/720p/i.test(t)) return 2
  if (/480p/i.test(t)) return 1
  return 0
}

// Núcleo del título: sin grupo, sin bloques [...] y sin calidad ni
// codec. Dos calidades del mismo episodio dan el mismo núcleo, también
// si una es HEVC y la otra AVC. Una v2 sigue siendo episodio nuevo.
function titleCore(title) {
  let t = cleanText(title).toLowerCase()
  for (const g of ALLOWED_GROUPS) {
    const esc = g.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    t = t.replace(new RegExp(`^\\[${esc}\\]\\s*`, 'i'), '')
    t = t.replace(new RegExp(`-${esc}(?:\\s|\\(|\\[|\\.|$)`, 'i'), ' ')
  }
  t = t.replace(/\[[^\]]*\]/g, ' ')
  t = t.replace(/\b(2160p|1080p|720p|480p|4k)\b/gi, ' ')
  t = t.replace(/\b(hevc|x265|x264|h\.?264|h\.?265|avc|aac2\.0|aac|flac|web-?dl|webrip|bdrip|10bit|8bit|hdr)\b/gi, ' ')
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
  // Cheerio .text() pierde los <br> y los cierres de bloque: se
  // convierten a saltos de línea ANTES de sacar el texto, si no el
  // parser de secciones mezcla audios con subtítulos.
  const rawHtml = $('#torrent-description').html() || ''
  const desc = cheerio.load(rawHtml.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h\d)>/gi, '\n')).root().text() || ''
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

// ¿Quedó algún control .aria2? Entonces aria2 paró a medias y hay
// archivos parciales en la carpeta.
async function hasPartialFiles(dir) {
  let entries
  try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return false }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) { if (await hasPartialFiles(full)) return true; continue }
    if (entry.name.endsWith('.aria2')) return true
  }
  return false
}

// ¿El peso descargado coincide con el del torrent? Sin peso conocido
// no se puede comprobar y se da por bueno.
function totalIsComplete(files, expectedSize) {
  if (!expectedSize) return true
  const total = (files || []).reduce((a, f) => a + (f.size || 0), 0)
  return total >= expectedSize * 0.95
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
    // Nyaa manda el peso como texto ("1.4 GiB"), no como número.
    const sizeBytes = parseAriaSize(fields.size) ?? (fields.size && Number.isFinite(Number(fields.size)) ? Number(fields.size) : null)
    items.push({
      title,
      link,
      guid: cleanText(fields.guid) || link,
      pubDate: Date.parse(fields.pubdate) || 0,
      // Ojo: Number('0') es 0 y `0 || null` da null; 0 semillas es
      // un valor real y debe quedarse en 0 para poder descartarlo.
      seeders: Number.isFinite(seedersNum) ? seedersNum : null,
      size: sizeBytes,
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
    // Descarga parcial: si quedó algún control .aria2 o el peso no
    // coincide con el del torrent, aria2 paró a medias y el archivo
    // no está completo; no se envía como si lo estuviera.
    if (await hasPartialFiles(tmpDir)) throw new Error('La descarga quedó incompleta (archivos parciales). Se reintentará en 6 h.')
    if (!totalIsComplete(files, item.size)) throw new Error('La descarga quedó incompleta (el peso no coincide con el del torrent). Se reintentará en 6 h.')
    const sendable = files.filter(f => (f.size || 0) <= MAX_SIZE).slice(0, MAX_FILES)
    if (!sendable.length) throw new Error('Se descargó, pero no quedó ningún archivo para enviar (pasan de 2 GB o del límite de 20).')
    await reactOn(chatId, statusMsg?.key, '📤')
    let sent = 0
    for (const file of sendable) {
      const name = path.basename(file.rel) || item.title
      try {
        // Con reintento: si el socket se reconecta justo al terminar una
        // descarga larga, el archivo no se pierde.
        await sendWithRetry(chatId, {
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

function pushSeen(sub, groupKey, guid) {
  if (!sub.seen[groupKey].includes(guid)) sub.seen[groupKey].push(guid)
}

// Quita los avisos de fallo ya vencidos (no cambian nada: el filtro ya
// los ignora pasado el tiempo) para que el JSON no crezca sin fin.
function pruneExpired(sub, groupKey, now) {
  for (const [guid, at] of Object.entries(sub.failed[groupKey])) {
    if (!(now - at < FAILED_RETRY_MS)) delete sub.failed[groupKey][guid]
  }
  for (const [guid, at] of Object.entries(sub.langFailed[groupKey])) {
    if (!(now - at < LANG_RETRY_MS)) delete sub.langFailed[groupKey][guid]
  }
}

// Marca un torrent como enviado. Carga y guarda el estado al momento
// (no recibe `state`: la descarga pudo tardar minutos).
function markSent(chatId, groupKey, item, rank) {
  const state = loadState()
  const sub = subOf(state, chatId)
  if (!sub) return
  const core = titleCore(item.title)
  pushSeen(sub, groupKey, item.guid)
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

async function checkGroup(chatId, groupKey, fetchRssFn = fetchRss) {
  const groupName = GROUP_MAP[groupKey]
  const none = { sent: 0, skipped: 0, failed: 0 }
  const sub0 = subOf(loadState(), chatId)
  if (!sub0 || !sub0.groups[groupKey]) return none
  let items
  try {
    items = await fetchRssFn(groupName)
  } catch (error) {
    console.error('[torrent-notify] RSS falló para', groupName, error?.message || error)
    return { ...none, rssError: error?.message || String(error) }
  }

  // Bloque síncrono: siembra o elige candidatos con el estado recién
  // cargado (el RSS tardó y el estado pudo cambiar mientras tanto).
  const plan = mutate((state) => {
    const sub = subOf(state, chatId)
    if (!sub || !sub.groups[groupKey]) return null
    const now = Date.now()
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
      return { seeded: true, total: items.length }
    }
    pruneExpired(sub, groupKey, now)
    const seen = new Set(sub.seen[groupKey])

    // Solo este grupo, no vistos, no fallidos recientes, con semillas.
    const candidates = []
    for (const item of items) {
      if (matchGroup(item.title) !== groupName) continue
      if (seen.has(item.guid)) continue
      const failedAt = sub.failed[groupKey][item.guid]
      if (failedAt && now - failedAt < FAILED_RETRY_MS) continue
      const langFailedAt = sub.langFailed[groupKey][item.guid]
      if (langFailedAt && now - langFailedAt < LANG_RETRY_MS) continue
      if (item.seeders === 0) {
        // Nyaa tarda un rato en contar las semillas de lo recién subido:
        // si es nuevo se vuelve a mirar en el próximo sondeo.
        if (item.pubDate && now - item.pubDate < NO_SEEDS_GRACE_MS) continue
        pushSeen(sub, groupKey, item.guid)
        continue
      }
      // Lo que no cabe en los límites se descarta antes de bajarlo, para
      // que no gane un 4K de 8 GB que luego no se puede enviar.
      if (item.size && (item.size > MAX_TOTAL || (item.size > MAX_SIZE && !isLikelyBatch(item.title)))) {
        console.log('[torrent-notify] descartado por peso:', item.title, formatBytes(item.size))
        pushSeen(sub, groupKey, item.guid)
        continue
      }
      candidates.push({ ...item, group: groupName })
    }
    return { candidates, cores: { ...cores } }
  })

  if (!plan) return none // se apagó el grupo mientras se leía el RSS
  if (plan.seeded) {
    console.log(`[torrent-notify] ${chatId} (${groupName}): primera vez, ${plan.total} marcados como vistos`)
    return { sent: 0, skipped: plan.total, failed: 0, seeded: true }
  }

  const { candidates, cores } = plan
  // De cada episodio (mismo núcleo) las calidades ordenadas de mejor a
  // peor: se prueba la mejor, y si se descarta por idiomas se intenta
  // la siguiente (antes el 720p se perdía cuando su 1080p no pasaba).
  const byCore = new Map()
  for (const item of candidates) {
    const core = titleCore(item.title)
    if (!core) continue
    const rank = qualityRank(item.title)
    if (!byCore.has(core)) byCore.set(core, [])
    byCore.get(core).push({ ...item, core, rank })
  }
  for (const list of byCore.values()) list.sort((a, b) => b.rank - a.rank || (b.pubDate || 0) - (a.pubDate || 0))
  // `?? -1`: un título sin resolución (rank 0) también cuenta como nuevo.
  const picked = [...byCore.values()]
    .map(list => list[0])
    .filter(item => (cores[item.core] ?? -1) < item.rank)
    .sort((a, b) => (b.pubDate || 0) - (a.pubDate || 0))

  let sent = 0
  let failed = 0
  let aborted = false
  const queue = [...picked]
  const nextOfCore = (core, rank) => {
    const list = byCore.get(core) || []
    return list.find(it => it.rank < rank && (cores[core] ?? -1) < it.rank)
  }
  while (queue.length) {
    const item = queue.shift()
    // Filtro de idiomas: se lee la página del torrent. Si la página no
    // se pudo leer, NO se marca como visto: se reintenta 10 min después.
    let langs = null
    let langReadFailed = false
    try { langs = await fetchLanguages(item.guid) } catch (error) {
      langReadFailed = true
      console.log('[torrent-notify] idiomas no leídos (reintento en 10 min):', item.title, error?.message || error)
    }
    if (langReadFailed) {
      mutate((state) => {
        const sub = subOf(state, chatId)
        if (sub) sub.langFailed[groupKey][item.guid] = Date.now()
      })
      continue
    }
    const langOk = passesLanguage(langs)
    mutate((state) => {
      const sub = subOf(state, chatId)
      if (!sub) return
      delete sub.langFailed[groupKey][item.guid]
      if (!langOk) pushSeen(sub, groupKey, item.guid)
    })
    if (!langOk) {
      console.log('[torrent-notify] descartado por idiomas:', item.title)
      // La siguiente calidad del mismo episodio, si hay: el 720p no se
      // pierde porque su 1080p no pasara el filtro.
      const next = nextOfCore(item.core, item.rank)
      if (next) queue.push(next)
      continue
    }

    try {
      const outcome = await runExclusive(async () => {
        // Ya dentro del carril: se revisa el estado de nuevo por si
        // mientras esperaba se apagó el grupo o ya se mandó a mano.
        const sub = subOf(loadState(), chatId)
        if (!sub || !sub.groups[groupKey]) return 'off'
        if (sub.seen[groupKey].includes(item.guid) || (sub.sentCores[groupKey][item.core] ?? -1) >= item.rank) return 'dup'
        await deliverTorrent(chatId, item, item.group)
        markSent(chatId, groupKey, item, item.rank)
        return 'sent'
      })
      if (outcome === 'off') { aborted = true; break }
      if (outcome === 'sent') sent++
    } catch (error) {
      failed++
      // Se anota el fallo pero NO se marca como visto: a las 6 h se reintenta.
      mutate((state) => {
        const sub = subOf(state, chatId)
        if (sub) sub.failed[groupKey][item.guid] = Date.now()
      })
      console.error('[torrent-notify] falló', item.title, error?.message || error)
    }
  }
  if (aborted) return { sent, skipped: 0, failed }

  // Los candidatos no elegidos (peor calidad que otro del mismo
  // episodio) también se marcan para no reprocesarlos cada vez.
  // Los que fallaron (lectura de idiomas o descarga) NO se marcan: se reintentan.
  mutate((state) => {
    const sub = subOf(state, chatId)
    if (!sub) return
    for (const item of candidates) {
      if (sub.langFailed[groupKey][item.guid] || sub.failed[groupKey][item.guid]) continue
      pushSeen(sub, groupKey, item.guid)
    }
    if (sub.seen[groupKey].length > MAX_SEEN) sub.seen[groupKey] = sub.seen[groupKey].slice(-MAX_SEEN)
  })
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
  // Las páginas de Nyaa se leen de a LANG_CONCURRENCY a la vez (en vez de
  // una por una) y se conserva el orden de más reciente a más viejo.
  for (let i = 0; i < picked.length && out.length < 10; i += LANG_CONCURRENCY) {
    const batch = picked.slice(i, i + LANG_CONCURRENCY)
    const oks = await Promise.all(batch.map(async (item) => {
      try { return passesLanguage(await fetchLanguages(item.guid)) } catch { return false }
    }))
    batch.forEach((item, idx) => { if (oks[idx] && out.length < 10) out.push(item) })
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
    const sock = getSock()
    if (!isSockReady(sock)) {
      console.log('[torrent-notify] sondeo omitido: socket de WhatsApp no listo')
      return { ...summary, notReady: true }
    }
    // El RSS se pide una sola vez por grupo y turno, no una por chat
    // (antes: 4 chats × 3 grupos = 12 peticiones iguales cada 30 s).
    const rssCache = new Map()
    const fetchCached = async (q) => {
      if (!rssCache.has(q)) rssCache.set(q, await fetchRss(q))
      return rssCache.get(q)
    }
    const state = loadState()
    const chats = Object.keys(state).filter(k => {
      if (k === '__config') return false
      const sub = subOf(state, k)
      return sub && Object.values(sub.groups).some(Boolean)
    })
    summary.subs = chats.length
    for (const chatId of chats) {
      for (const groupKey of Object.keys(GROUP_MAP)) {
        try {
          const r = await checkGroup(chatId, groupKey, fetchCached)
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
  // Sin guarda de "ya iniciado": si el plugin se recarga en caliente, el
  // módulo nuevo cancela los timers del viejo y toma el control (antes el
  // sondeo seguía con el código viejo hasta reiniciar el bot).
  runtime.started = true
  if (runtime.timer) clearInterval(runtime.timer)
  const schedule = () => {
    const state = loadState()
    const sec = getIntervalSec(state)
    if (runtime.timer) clearInterval(runtime.timer)
    runtime.timer = setInterval(() => {
      checkAll().catch(e => console.error('[torrent-notify] tick:', e?.message || e))
    }, sec * 1000)
    console.log(`[torrent-notify] Poller activo ✓ cada ${formatInterval(sec)}`)
  }
  // Primer chequeo al arrancar, sin un segundo temporizador de 10 s
  // (antes el primer sondeo tardaba ~20 s: 10 s del módulo + 10 s de aquí).
  schedule()
  checkAll().catch(e => console.error('[torrent-notify] init:', e?.message || e))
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
  const wasOn = !!sub.groups[command]
  sub.groups[command] = action === 'on'
  if (action === 'on' && !wasOn) {
    // Al prender desde apagado se empieza limpio: el primer sondeo marca
    // lo que ya hay como visto y no baja lo publicado mientras estuvo off.
    sub.seen[command] = []
    sub.sentCores[command] = {}
    sub.failed[command] = {}
    sub.langFailed[command] = {}
  }
  saveState(state)
  if (action === 'on') {
    return msg.reply(`${head()}\n> ✅ ${GROUP_MAP[command]} » *Prendido en este grupo.*\n> ✐ ɴᴏᴛᴀ » *Al prender marca lo que ya está en el RSS como visto; solo llegará lo nuevo.*\n> ✐ ᴀᴄᴛɪᴠᴏs » *${groupsText(sub.groups)}*`)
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
    await runExclusive(async () => {
      await deliverTorrent(msg.chat, item, item.group)
      markSent(msg.chat, command, item, item.rank)
    })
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
    await runExclusive(async () => {
      await deliverTorrent(msg.chat, found, found.group)
      markSent(msg.chat, foundKey, found, found.rank || 0)
    })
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
  if (summary.skipped) {
    return msg.reply(`${head()}\n> ✐ ᴄʜᴇǫᴜᴇᴏ » *Ya hay un sondeo en curso. Espera a que termine y vuelve a intentar.*`)
  }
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
