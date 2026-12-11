import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const IMAGE_PATH = path.join(REPO_ROOT, 'assets', 'rem-host.png')

const BAR_LENGTH = 10
const CPU_SAMPLE_MS = 500
const WA_PING_TIMEOUT_MS = 5000
const TEMP_CACHE_MS = 15_000
const MAX_TEMP_FILES = 5000
const MAX_TEMP_DEPTH = 6
const GB = 1024 ** 3
const MB = 1024 ** 2

const cache = { temp: null, tempAt: 0, baileys: null }

// ───────────── Utilidades ─────────────

const clamp = (value, min, max) => Math.max(min, Math.min(max, value))
const readText = async file => (await fs.readFile(file, 'utf8')).trim()
const gb = bytes => (bytes / GB).toFixed(1)

function percent(value, total) {
  return total > 0 ? clamp(Math.round(value / total * 100), 0, 100) : 0
}

function bar(value) {
  const filled = clamp(Math.round(value / 100 * BAR_LENGTH), 0, BAR_LENGTH)
  return '▰'.repeat(filled) + '▱'.repeat(BAR_LENGTH - filled)
}

// Semáforo para porcentajes de uso (CPU / RAM / disco).
function usageDot(value) {
  return value >= 90 ? '🔴' : value >= 70 ? '🟡' : '🟢'
}

// Semáforo para latencia en ms.
function pingDot(ms) {
  if (ms === null) return '🔴'
  return ms < 300 ? '🟢' : ms < 1000 ? '🟡' : '🔴'
}

function formatUptime(seconds) {
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const parts = []
  if (days) parts.push(`${days}d`)
  if (hours || days) parts.push(`${hours}h`)
  parts.push(`${minutes}m`)
  return parts.join(' ')
}

// ───────────── Ping real contra WhatsApp ─────────────

// Mide un IQ ping al servidor de WhatsApp (el mismo que usa Baileys como keep-alive).
// Devuelve null si el socket no soporta query o si no responde a tiempo.
async function whatsappPing(sock) {
  if (typeof sock?.query !== 'function') return null
  const started = performance.now()
  try {
    await sock.query({
      tag: 'iq',
      attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'w:p' },
      content: [{ tag: 'ping', attrs: {} }],
    }, WA_PING_TIMEOUT_MS)
    return Math.round(performance.now() - started)
  } catch {
    return null
  }
}

// ───────────── CPU ─────────────

// Uso de CPU del contenedor (bot + yt-dlp + ffmpeg + aria2c) desde cgroup v2.
async function readCgroupCpu() {
  try {
    const stat = await fs.readFile('/sys/fs/cgroup/cpu.stat', 'utf8')
    const match = stat.match(/^usage_usec\s+(\d+)/m)
    if (!match) return null
    let cores = os.cpus().length
    try {
      const [rawQuota, rawPeriod] = (await readText('/sys/fs/cgroup/cpu.max')).split(/\s+/)
      const quota = Number(rawQuota) // "max" => NaN => sin límite
      const period = Number(rawPeriod)
      if (Number.isFinite(quota) && quota > 0 && Number.isFinite(period) && period > 0) cores = quota / period
    } catch {}
    return { usageUsec: Number(match[1]), cores: Math.max(0.1, cores) }
  } catch {
    return null
  }
}

// Fallback sin cgroup: delta de os.cpus() (todo el host).
function snapshotHostCpu() {
  let idle = 0
  let total = 0
  for (const { times } of os.cpus()) {
    idle += times.idle
    total += times.user + times.nice + times.sys + times.idle + times.irq
  }
  return { idle, total }
}

async function cpuPercent() {
  const beforeCgroup = await readCgroupCpu()
  const beforeHost = snapshotHostCpu()
  const start = performance.now()
  await new Promise(resolve => setTimeout(resolve, CPU_SAMPLE_MS))
  const elapsedMs = Math.max(1, performance.now() - start)

  if (beforeCgroup) {
    const after = await readCgroupCpu()
    if (after) {
      const usedMs = Math.max(0, after.usageUsec - beforeCgroup.usageUsec) / 1000
      return clamp(Math.round(usedMs / elapsedMs * 100 / after.cores), 0, 100)
    }
  }

  const afterHost = snapshotHostCpu()
  const totalDelta = afterHost.total - beforeHost.total
  const idleDelta = afterHost.idle - beforeHost.idle
  return totalDelta > 0 ? clamp(Math.round((1 - idleDelta / totalDelta) * 100), 0, 100) : 0
}

// ───────────── RAM ─────────────

const MEMORY_SOURCES = [
  {
    current: '/sys/fs/cgroup/memory.current',
    limit: '/sys/fs/cgroup/memory.max',
    stat: '/sys/fs/cgroup/memory.stat',
    inactiveKey: 'inactive_file',
  },
  {
    current: '/sys/fs/cgroup/memory/memory.usage_in_bytes',
    limit: '/sys/fs/cgroup/memory/memory.limit_in_bytes',
    stat: '/sys/fs/cgroup/memory/memory.stat',
    inactiveKey: 'total_inactive_file',
  },
]

// RAM del contenedor SIN page cache (inactive_file), para que se parezca a `free`
// y no se infle tras descargas largas con ffmpeg/aria2c.
async function memoryStats() {
  const hostTotal = os.totalmem()
  for (const source of MEMORY_SOURCES) {
    try {
      const [rawCurrent, rawLimit] = await Promise.all([readText(source.current), readText(source.limit)])
      const current = Number(rawCurrent)
      if (!Number.isFinite(current)) continue
      const limit = Number(rawLimit) // "max" o valores gigantes => sin límite
      const total = Number.isFinite(limit) && limit > 0 ? Math.min(limit, hostTotal) : hostTotal

      let inactive = 0
      try {
        const stat = await fs.readFile(source.stat, 'utf8')
        const match = stat.match(new RegExp(`^${source.inactiveKey}\\s+(\\d+)`, 'm'))
        if (match) inactive = Number(match[1])
      } catch {}

      return { used: clamp(current - inactive, 0, total), total }
    } catch {}
  }
  return { used: hostTotal - os.freemem(), total: hostTotal }
}

// ───────────── Disco ─────────────

async function diskStats() {
  const { bavail, bsize, blocks } = await fs.statfs(REPO_ROOT)
  const total = Number(blocks) * Number(bsize)
  const free = Number(bavail) * Number(bsize)
  const used = Math.max(0, total - free)
  return { total, used, free, percent: percent(used, total) }
}

// ───────────── Temporales del bot ─────────────

async function addTreeSize(root, includeFile, result, maxDepth = MAX_TEMP_DEPTH) {
  const pending = [{ dir: root, depth: 0 }]
  while (pending.length && result.files < MAX_TEMP_FILES) {
    const { dir, depth } = pending.pop()
    let entries
    try { entries = await fs.readdir(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (result.files >= MAX_TEMP_FILES) break
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < maxDepth) pending.push({ dir: fullPath, depth: depth + 1 })
        continue
      }
      if (!entry.isFile() || !includeFile(fullPath)) continue
      try {
        const stat = await fs.stat(fullPath)
        result.bytes += stat.size
        result.files++
      } catch {}
    }
  }
}

async function scanTemp() {
  const result = { bytes: 0, files: 0 }
  const tempRoot = os.tmpdir()
  try {
    const entries = await fs.readdir(tempRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('rembot-dw4-')) {
        await addTreeSize(path.join(tempRoot, entry.name), () => true, result)
      }
    }
  } catch {}
  const exifTempRoot = path.join(REPO_ROOT, 'lib', 'system', path.basename(tempRoot))
  await addTreeSize(exifTempRoot, filePath => ['.jpg', '.webp'].includes(path.extname(filePath).toLowerCase()), result)
  return result
}

// Cacheado unos segundos para que spamear .host no recorra el disco cada vez.
async function tempStats() {
  const now = Date.now()
  if (cache.temp && now - cache.tempAt < TEMP_CACHE_MS) return cache.temp
  cache.temp = await scanTemp()
  cache.tempAt = now
  return cache.temp
}

// ───────────── Versión de Baileys ─────────────

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function baileysVersion() {
  if (cache.baileys) return cache.baileys
  const candidates = ['baileys', '@whiskeysockets/baileys']
  for (const name of candidates) {
    try {
      const pkg = await readJson(path.join(REPO_ROOT, 'node_modules', ...name.split('/'), 'package.json'))
      if (pkg.version) return (cache.baileys = pkg.version)
    } catch {}
  }
  try {
    const pkg = await readJson(path.join(REPO_ROOT, 'package.json'))
    const declared = candidates.map(name => pkg.dependencies?.[name]).find(Boolean)
    if (declared) return (cache.baileys = declared.replace(/^[^0-9]*/, ''))
  } catch {}
  return 'N/D'
}

// ───────────── Comandos ─────────────

async function sendHost({ msg, sock }) {
  try {
    const [cpu, memory, disk, temp, baileys, ping, image] = await Promise.all([
      cpuPercent(),
      memoryStats(),
      diskStats(),
      tempStats(),
      baileysVersion(),
      whatsappPing(sock),
      fs.readFile(IMAGE_PATH).catch(() => null),
    ])

    const ramPercent = percent(memory.used, memory.total)
    const pluginsCount = Object.keys(global.plugins || {}).length
    const tempMb = (temp.bytes / MB).toFixed(1)
    const tempFiles = temp.files >= MAX_TEMP_FILES ? `${MAX_TEMP_FILES}+` : temp.files
    const botRam = (process.memoryUsage().rss / MB).toFixed(0)
    const connection = ping === null ? '⚠️ *Sin respuesta*' : '*Estable* 🩵'
    const pingText = ping === null ? '*N/D*' : `*${ping} ms*`

    const statusMessage = `*💙 𝗥𝗘𝗠 𝗛𝗢𝗦𝗧 · 𝗗𝗶𝗮𝗴𝗻ó𝘀𝘁𝗶𝗰𝗼 🧸*
━━━━━━━━━━━━━━━━━━━━
🔮 *𝗘𝗦𝗧𝗔𝗗𝗢*
📡 ᴄᴏɴᴇxɪóɴ  · ${connection}
⚡ ᴘɪɴɢ      · ${pingText} ${pingDot(ping)}
⏳ ᴀᴄᴛɪᴠᴏ    · *${formatUptime(process.uptime())}*

☕ *𝗥𝗘𝗖𝗨𝗥𝗦𝗢𝗦*
⚙️ ᴄᴘᴜ   · ${bar(cpu)} *${cpu}%* ${usageDot(cpu)}
🧊 ʀᴀᴍ   · ${bar(ramPercent)} *${ramPercent}%* ${usageDot(ramPercent)} (${gb(memory.used)}/${gb(memory.total)} GB)
💾 ᴅɪsᴄᴏ · ${bar(disk.percent)} *${disk.percent}%* ${usageDot(disk.percent)} (${gb(disk.used)}/${gb(disk.total)} GB usados; ${gb(disk.free)} GB libres)
🗑️ ᴛᴇᴍᴘ  · *${tempMb} MB* (${tempFiles} archivos temporales del bot)
🪄 ʀᴇᴍ   · *${botRam} MB*

🔮 *𝗦𝗜𝗦𝗧𝗘𝗠𝗔*
🔌 ᴘʟᴜɢɪɴs   · *${pluginsCount}*
⚙️ ᴍᴏᴅᴏ      · *Público*
📦 ᴄᴏʀᴇ      · *Baileys v${baileys}*
━━━━━━━━━━━━━━━━━━━━
_💙 ʀᴇᴍ ᴇsᴛá ʟɪsᴛᴀ ᴘᴀʀᴀ sᴇʀᴠɪʀᴛᴇ._`

    // Si falta la imagen, se envía solo el texto en lugar de fallar.
    if (image && sock?.sendMessage) {
      await sock.sendMessage(msg.chat, { image, caption: statusMessage })
    } else {
      await msg.reply(statusMessage)
    }
  } catch (error) {
    console.error('[host] error:', error?.stack || error)
    await msg.reply(`❎ No pude generar el diagnóstico del host.\n_${error?.message || 'Error desconocido'}_`)
  }
}

// Un solo mensaje: la latencia se mide antes de responder.
// Primero el ping real al servidor de WhatsApp; si no está disponible,
// se usa la diferencia entre la hora del mensaje y la actual (precisión de 1 s).
async function messageLatency(msg) {
  const seconds = Number(msg?.messageTimestamp?.low ?? msg?.messageTimestamp)
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  return Math.max(0, Date.now() - seconds * 1000)
}

async function sendPing({ msg, sock }) {
  try {
    const ping = (await whatsappPing(sock)) ?? (await messageLatency(msg))
    const value = ping === null ? 'N/D' : `${Math.round(ping)} ms`
    await msg.reply(`> *❀ ᴘᴏɴɢ*
> *❏ ʀᴇsᴘᴜᴇsᴛᴀ* · \`${value}\`
> *♡ ʀᴇᴍ ᴇsᴛá ᴀǫᴜí*`)
  } catch (error) {
    console.error('[ping] error:', error?.stack || error)
    await msg.reply('❎ No pude medir el tiempo de respuesta de WhatsApp.')
  }
}

export default {
  command: ['host', 'p'],
  category: 'general',
  description: 'host muestra el diagnóstico del servidor; p mide la respuesta de WhatsApp.',
  run: async context => context.command === 'p' ? sendPing(context) : sendHost(context),
}
