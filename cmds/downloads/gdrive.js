// gdrive.js — Descargar un archivo o una carpeta de Google Drive.
// Autor: Jhon 𝗖𝗜𝗗. Archivos: descarga directa con varios fallbacks
// (uc + página de confirmación de virus, usercontent, página del
// archivo). El endpoint POST antiguo de Drive ya no devuelve JSON,
// por eso el comando fallaba diciendo que el archivo no era público
// aunque sí lo fuera.
//
// Carpetas: con better-gdrive (sin OAuth, sin dependencias) solo para
// LISTAR la carpeta pública y pedir la metadata de cada entrada
// (nombre, tamaño, y si es subcarpeta o documento de Google). La
// descarga de los bytes NO usa better-gdrive: su getFile lee la
// respuesta con res.text() y la reconstruye (fetchDownload.ts), lo
// que corrompe cualquier binario (bytes inválidos en UTF-8 se vuelven
// U+FFFD; verificado: un mp4 de 2,5 MB llegó como 4,6 MB con más de
// un millón de secuencias EF BF BD y el docx quedó ilegible). Cada
// archivo se baja con gdriveDownload (el mismo código probado de los
// archivos individuales, que usa arrayBuffer y no toca el texto).
// Los archivos llegan sin caption (individuales y carpetas). Límites: 20 archivos
// por carpeta, 2 GB por archivo; las subcarpetas y los documentos de
// Google (Docs/Sheets/Slides) no se descargan y se cuentan al final.
// Reacciones como torrent (⏳/📥/📤/✅/❌) y mensaje de estado: la carpeta
// manda un primer mensaje con cuántos archivos hay y el peso total, y
// se edita con el progreso (archivos enviados y peso) hasta quedar en
// "Completado"; si nada se pudo enviar, ese mismo mensaje pasa a ser
// el error, sin mandar otro. El mensaje final incluye la causa del
// primer fallo claro (cuota de Drive, no público...); sin ella el
// usuario solo vería "N archivo(s) fallaron" sin saber por qué.
//
// Fallos que se detectan por separado:
// - Archivo no público / necesita permiso (pide iniciar sesión o
//   "Solicitar acceso").
// - Cuota de descargas superada ("Too many users have viewed...").
// - Archivo de Google Docs/Sheets/Slides (no es binario; no se puede
//   bajar por uc, necesita exportar).
// - Archivo muy grande para WhatsApp (límite de WhatsApp para documentos: 2 GB).

import { listFiles, getFileMetadata } from 'better-gdrive'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

const MAX_SIZE = 2 * 1024 * 1024 * 1024 // 2 GB: máximo que WhatsApp acepta por documento
const MAX_FOLDER_FILES = 20 // Máximo de archivos que se envían de una carpeta.
const FOLDER_MIME = 'application/vnd.google-apps.folder'

// Extrae el ID del archivo de cualquier forma de enlace de Drive.
// OJO: la versión anterior usaba /id=(.+)/ y se tragaba "&usp=sharing",
// por eso Drive respondía que el archivo no existía / no era público.
function extractId(input) {
  const url = String(input || '').trim()
  if (!url) return null
  try {
    const parsed = new URL(url.startsWith('http') ? url : `https://${url}`)
    const byPath = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]+)/)
    if (byPath?.[1]) return byPath[1]
    const byQuery = parsed.searchParams.get('id')
    if (byQuery && /^[a-zA-Z0-9_-]+$/.test(byQuery)) return byQuery
  } catch {}
  const loose = url.match(/\/d\/([a-zA-Z0-9_-]+)/) || url.match(/[?&]id=([a-zA-Z0-9_-]+)/)
  return loose?.[1] || null
}

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

function parseFileSize(text) {
  if (!text) return null
  const raw = String(text).trim()
  const match = raw.match(/([\d.,]+)\s*(bytes?|b|kb|kib|mb|mib|gb|gib)/i)
  if (!match) return null
  let valueText = match[1]
  if (valueText.includes(',') && valueText.includes('.')) valueText = valueText.replace(/,/g, '')
  else valueText = valueText.replace(',', '.')
  const value = Number(valueText)
  if (!Number.isFinite(value) || value <= 0) return null
  const mult = { b: 1, byte: 1, bytes: 1, kb: 1024, kib: 1024, mb: 1024 ** 2, mib: 1024 ** 2, gb: 1024 ** 3, gib: 1024 ** 3 }
  return Math.round(value * (mult[match[2].toLowerCase()] || 1))
}

function formatBytes(bytes = 0) {
  if (!bytes || Number.isNaN(bytes)) return 'Desconocido'
  const units = ['B', 'KB', 'MB', 'GB']
  let size = Number(bytes)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++ }
  return `${size.toFixed(unit === 0 ? 0 : 2)} ${units[unit]}`
}

// Nombre/tamaño desde la página de aviso ("Nombre (356M)").
function parseWarningPage(html) {
  const nameSize = html.match(/uc-name-size">[\s\S]{0,300}?>([^<]+)<\/a>\s*\(([^)]+)\)/)
  const name = nameSize?.[1] ? decodeHtmlEntities(nameSize[1].trim()) : null
  const size = nameSize?.[2] ? parseFileSize(nameSize[2]) : null
  // Formulario de descarga: action + inputs ocultos (id, export, confirm, uuid).
  const form = html.match(/<form[^>]*id="download-form"[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i)
    || html.match(/<form[^>]*action="([^"]+)"[^>]*>([\s\S]*?)<\/form>/i)
  let confirmUrl = null
  if (form) {
    const action = decodeHtmlEntities(form[1])
    const inputs = [...form[2].matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/gi)]
    const params = new URLSearchParams()
    for (const [, name, value] of inputs) params.set(name, decodeHtmlEntities(value))
    if (params.get('id')) {
      const base = action.startsWith('http') ? action : `https://drive.google.com${action}`
      confirmUrl = `${base}${base.includes('?') ? '&' : '?'}${params.toString()}`
    }
  }
  return { name, size, confirmUrl }
}

function detectDriveError(html) {
  const text = String(html || '')
  if (/Too many users have viewed or downloaded this file/i.test(text)) {
    return 'Se superó la cuota de descargas de ese archivo. Inténtalo más tarde.'
  }
  if (/Request access|Solicitar acceso|You need access|Necesitas acceso/i.test(text)) {
    return 'Ese archivo no es público o no permite descargarlo con el enlace. Revisa que esté compartido como "Cualquier persona con el enlace".'
  }
  if (/Sign in - Google Accounts|Inicia sesión/i.test(text) && /drive\.google\.com/i.test(text)) {
    return 'Drive pide iniciar sesión para ese archivo: no es público.'
  }
  if ((/Google Docs|Google Sheets|Google Slides/i.test(text) && /export/i.test(text))
    || /application\/vnd\.google-apps\.(document|spreadsheet|presentation)/i.test(text)) {
    return 'Ese es un documento de Google (Docs/Sheets/Slides), no un archivo para descargar.'
  }
  return null
}

async function fetchBuffer(url, maxSize) {
  const res = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow' })
  const contentType = res.headers.get('content-type') || ''
  const contentLength = Number(res.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > maxSize) {
    throw new Error(`El archivo pesa ${formatBytes(contentLength)} y supera el límite de WhatsApp para documentos (2 GB).`)
  }
  if (!res.ok) throw new Error(`Drive respondió HTTP ${res.status}.`)
  if (contentType.includes('text/html')) {
    const html = await res.text()
    const problem = detectDriveError(html)
    if (problem) throw new Error(problem)
    return { html, res }
  }
  const buffer = Buffer.from(await res.arrayBuffer())
  if (!buffer.length) throw new Error('Drive devolvió el archivo vacío.')
  if (buffer.length > maxSize) throw new Error(`El archivo pesa ${formatBytes(buffer.length)} y supera el límite de WhatsApp para documentos (2 GB).`)
  return { buffer, res }
}

// Repara nombres con caracteres no ASCII que llegaron como mojibake
// (bytes UTF-8 leídos como Latin-1: "EspaÃ±ol", "Ð¢ÐµÑÑ...").
// Pasa en la metadata de better-gdrive y en la cabecera de descarga.
// Solo se aplica si el nombre tiene firma de mojibake (un byte alto
// seguido de un byte de continuación) y el resultado sale sin U+FFFD:
// un nombre ya correcto ("Español", "Ñandú", o con símbolos y emoji)
// no cambia. Sin la firma, nombres como "Āā" se romperían al convertir.
const MOJIBAKE_RE = /[\u00C0-\u00FF][\u0080-\u00FF]/
function fixMojibake(name) {
  if (!name || !MOJIBAKE_RE.test(name)) return name
  const fixed = Buffer.from(name, 'latin1').toString('utf8')
  return fixed.includes('\uFFFD') ? name : fixed
}

// Causa corta y clara de un fallo de descarga, para el mensaje final
// de la carpeta (si no, el usuario solo ve "N archivo(s) fallaron").
// Devuelve null si el error es genérico y no dice la causa.
function shortCause(message) {
  const text = String(message || '')
  if (/cuota/i.test(text)) return 'Se superó la cuota de descargas de Drive para estos archivos. Inténtalo más tarde (puede tardar hasta 24 horas)'
  if (/no es público/i.test(text)) return 'Esos archivos no son públicos o no permiten descargarlos con el enlace'
  if (/documento de Google/i.test(text)) return 'Son documentos de Google (Docs/Sheets/Slides), no archivos para descargar'
  if (/pesa/i.test(text)) return 'Esos archivos pesan más de 2 GB, el límite de WhatsApp para documentos'
  return null
}

function filenameFromHeaders(res, fallback) {
  const cd = res.headers.get('content-disposition') || ''
  const match = cd.match(/filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i)
  const name = match?.[1] || match?.[2]
  if (name) {
    try { return fixMojibake(decodeURIComponent(name)) } catch { return fixMojibake(name) }
  }
  return fixMojibake(fallback) || 'archivo'
}

async function gdriveDownload(url) {
  const id = extractId(url)
  if (!id) throw new Error('No encontré el ID del archivo en ese enlace.')
  const directUrl = `https://drive.google.com/uc?export=download&id=${id}`
  const errors = []

  // Intento 1: descarga directa (archivos pequeños van directo).
  try {
    const first = await fetchBuffer(directUrl, MAX_SIZE)
    if (first.buffer) {
      return {
        buffer: first.buffer,
        fileName: filenameFromHeaders(first.res, null),
        mimetype: first.res.headers.get('content-type') || 'application/octet-stream',
        fileSize: first.buffer.length,
      }
    }
    // Página HTML: aviso de virus (archivo grande) u otro.
    const { name, size, confirmUrl } = parseWarningPage(first.html)
    if (confirmUrl) {
      const second = await fetchBuffer(confirmUrl, MAX_SIZE)
      if (second.buffer) {
        return {
          buffer: second.buffer,
          fileName: filenameFromHeaders(second.res, name),
          mimetype: second.res.headers.get('content-type') || 'application/octet-stream',
          fileSize: second.buffer.length,
        }
      }
      if (second.html) {
        const problem = detectDriveError(second.html)
        if (problem) throw new Error(problem)
      }
    }
    if (size && size > MAX_SIZE) {
      throw new Error(`El archivo pesa ${formatBytes(size)} y supera el límite de WhatsApp para documentos (2 GB).`)
    }
    const problem = detectDriveError(first.html)
    if (problem) throw new Error(problem)
    errors.push('la descarga directa devolvió una página sin enlace de descarga')
  } catch (error) {
    errors.push(`directa: ${error.message}`)
    if (/no es público|cuota|documento de Google|pesa/i.test(error.message)) throw error
  }

  // Intento 2: usercontent directo (nuevo dominio de descarga de Drive).
  try {
    const second = await fetchBuffer(`https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, MAX_SIZE)
    if (second.buffer) {
      return {
        buffer: second.buffer,
        fileName: filenameFromHeaders(second.res, null),
        mimetype: second.res.headers.get('content-type') || 'application/octet-stream',
        fileSize: second.buffer.length,
      }
    }
    const problem = detectDriveError(second.html)
    if (problem) throw new Error(problem)
    errors.push('usercontent devolvió una página sin archivo')
  } catch (error) {
    errors.push(`usercontent: ${error.message}`)
    if (/no es público|cuota|documento de Google|pesa/i.test(error.message)) throw error
  }

  // Intento 3: página del archivo (nombre real + enlace de descarga).
  try {
    const res = await fetch(`https://drive.google.com/file/d/${id}/view`, { headers: { 'user-agent': UA }, redirect: 'follow' })
    const html = await res.text()
    const problem = detectDriveError(html)
    if (problem) throw new Error(problem)
    const title = html.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i)?.[1]
      || html.match(/<title>([^<]+) - Google Drive<\/title>/i)?.[1]
    const { confirmUrl } = parseWarningPage(html)
    if (confirmUrl) {
      const third = await fetchBuffer(confirmUrl, MAX_SIZE)
      if (third.buffer) {
        return {
          buffer: third.buffer,
          fileName: filenameFromHeaders(third.res, title ? decodeHtmlEntities(title) : null),
          mimetype: third.res.headers.get('content-type') || 'application/octet-stream',
          fileSize: third.buffer.length,
        }
      }
    }
    errors.push('la página del archivo no trae enlace de descarga')
  } catch (error) {
    errors.push(`página: ${error.message}`)
    if (/no es público|cuota|documento de Google|pesa/i.test(error.message)) throw error
  }

  throw new Error(`No pude descargar ese archivo de Drive (${errors.join(' | ')}). Revisa que el enlace sea público.`)
}

function isFolderUrl(url) {
  return /drive\.google\.com\/drive\/folders\/[a-zA-Z0-9_-]+/i.test(String(url || ''))
}

function extractFolderId(url) {
  const m = String(url || '').match(/drive\.google\.com\/drive\/folders\/([a-zA-Z0-9_-]+)/i)
  return m?.[1] || null
}

// Nombre de la carpeta desde su página (<title>Nombre - Google Drive</title>).
// getFileMetadata de una carpeta da 404, así que no se puede sacar de ahí.
// Si la página no se puede leer, devuelve null y se usa "Carpeta de Drive".
async function getFolderName(folderId) {
  try {
    const res = await fetch(`https://drive.google.com/drive/folders/${folderId}`, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(10000) })
    if (!res.ok) return null
    const html = await res.text()
    const name = html.match(/<title>([^<]+) - Google Drive<\/title>/i)?.[1]
    return name ? decodeHtmlEntities(name.trim()) : null
  } catch { return null }
}

// Descarga una carpeta pública: lista, filtra subcarpetas y archivos
// muy grandes, baja cada archivo y lo envía como documento sin caption.
async function sendFolder({ msg, sock, url }) {
  const folderId = extractFolderId(url)
  if (!folderId) throw new Error('No encontré el ID de la carpeta en ese enlace.')

  let entries
  try {
    entries = await listFiles(folderId)
  } catch (error) {
    if (error?.code === 'QUOTA_EXCEEDED') {
      throw new Error('Se superó la cuota de descargas de esa carpeta. Inténtalo más tarde.')
    }
    throw new Error('No pude listar esa carpeta. Revisa que esté compartida como "Cualquier persona con el enlace".')
  }
  if (!entries?.length) {
    throw new Error('Esa carpeta está vacía o no es pública. Revisa que esté compartida como "Cualquier persona con el enlace".')
  }

  const extra = Math.max(0, entries.length - MAX_FOLDER_FILES)
  const files = []
  let skippedFolders = 0
  let docsSkipped = 0
  let skippedBig = 0
  for (const entry of entries.slice(0, MAX_FOLDER_FILES)) {
    let meta = null
    try {
      meta = await getFileMetadata(entry.id, { signal: AbortSignal.timeout(30000) })
    } catch {}
    const name = fixMojibake(meta?.filename || entry.name || entry.id)
    if (meta?.mimeType === FOLDER_MIME) { skippedFolders++; continue }
    if (meta?.mimeType?.startsWith('application/vnd.google-apps.')) { docsSkipped++; continue }
    const size = Number(meta?.size)
    if (Number.isFinite(size) && size > MAX_SIZE) { skippedBig++; continue }
    files.push({ id: entry.id, name, size: Number.isFinite(size) ? size : null })
  }

  let sent = 0
  let failed = 0
  let docsFailed = 0
  let failCause = null // Causa clara del primer fallo (cuota, no público...).
  let reactedDl = false // 📥 solo al empezar la primera descarga.
  let reactedUp = false // 📤 solo al enviar el primer documento.
  const skipReasons = () => {
    const reasons = []
    if (skippedFolders > 0) reasons.push(`${skippedFolders} subcarpeta(s) no descargadas`)
    if (docsSkipped > 0) reasons.push(`${docsSkipped} documento(s) de Google (Docs/Sheets/Slides, no se bajan como archivo)`)
    if (docsFailed > 0) reasons.push(`${docsFailed} documento(s) de Google (Docs/Sheets/Slides, no se bajan como archivo)`)
    if (skippedBig > 0) reasons.push(`${skippedBig} archivo(s) de más de 2 GB`)
    if (extra > 0) reasons.push(`${extra} archivo(s) más del límite de ${MAX_FOLDER_FILES} por carpeta`)
    if (failed > 0) reasons.push(`${failed} archivo(s) fallaron`)
    return reasons
  }

  // Sin archivos descargables no hay mensaje de estado: el error sale
  // como respuesta normal en run() (un solo mensaje, como antes).
  if (!files.length) {
    const reasons = skipReasons()
    throw new Error(`No pude descargar ningún archivo de esa carpeta.${reasons.length ? ` ${reasons.join('; ')}.` : ''}`)
  }

  const folderName = (await getFolderName(folderId)) || 'Carpeta de Drive'
  const totalBytes = files.reduce((acc, f) => acc + (Number.isFinite(f.size) ? f.size : 0), 0)
  let sentBytes = 0
  let statusMsg = null
  let statusEditOk = true

  // Texto del primer mensaje: tarjeta ✦ con cuántos archivos hay y el
  // peso total; se edita con el progreso (igual que torrent).
  const statusText = (current) => {
    let progress = `${sent}/${files.length} archivos`
    if (totalBytes > 0) progress += ` · ${sentBytes > 0 ? formatBytes(sentBytes) : '0 B'} de ${formatBytes(totalBytes)}`
    else if (sentBytes > 0) progress += ` · ${formatBytes(sentBytes)}`
    let text = `*「✦」 𝗚𝗢𝗢𝗚𝗟𝗘 𝗗𝗥𝗜𝗩𝗘*\n> ❀ ᴄᴀʀᴘᴇᴛᴀ » *${folderName}*\n> ❒ ᴀʀᴄʜɪᴠᴏs » *${files.length}*\n> ❒ ᴘᴇsᴏ ᴛᴏᴛᴀʟ » *${totalBytes > 0 ? formatBytes(totalBytes) : 'Desconocido'}*\n> ✐ ᴘʀᴏɢʀᴇsᴏ » *${progress}*`
    if (current) text += `\n> ✐ ʙᴀᴊᴀɴᴅᴏ » _${current}_`
    return text
  }
  const editStatus = (text) => {
    if (statusEditOk && statusMsg?.key) {
      sock.sendMessage(msg.chat, { text, edit: statusMsg.key })
        .catch(() => { statusEditOk = false })
    }
  }
  try {
    statusMsg = await sock.sendMessage(msg.chat, { text: statusText() }, { quoted: msg })
  } catch { statusMsg = null }

  for (const file of files) {
    editStatus(statusText(file.name))
    try {
      // La descarga usa el mismo código probado de los archivos
      // individuales (no el getFile de better-gdrive, que corrompe).
      if (!reactedDl) { reactedDl = true; await msg.react?.('📥').catch(() => {}) }
      const { buffer, fileName, mimetype } = await gdriveDownload(`https://drive.google.com/file/d/${file.id}/view`)
      if (!reactedUp) { reactedUp = true; await msg.react?.('📤').catch(() => {}) }
      await sock.sendMessage(msg.chat, {
        document: buffer,
        mimetype,
        fileName: fileName && fileName !== 'archivo' ? fileName : file.name,
      }, { quoted: msg })
      sent++
      sentBytes += buffer.length
      editStatus(statusText())
    } catch (error) {
      if (/documento de Google/i.test(error?.message || '')) docsFailed++
      else {
        failed++
        if (!failCause) failCause = shortCause(error?.message)
      }
      console.error('[gdrive] carpeta: no se pudo bajar', file.name, error?.message || error)
    }
  }
  const reasons = skipReasons()
  if (failCause) reasons.push(failCause)
  if (!sent) {
    // El mismo mensaje de estado pasa a ser el error: no se manda otro.
    editStatus(`*「✦」 𝗚𝗢𝗢𝗚𝗟𝗘 𝗗𝗥𝗜𝗩𝗘*\n> ✖ ᴇʀʀᴏʀ » *No pude descargar ningún archivo de esa carpeta.${reasons.length ? ` ${reasons.join('; ')}.` : ''}*`)
    return 0
  }
  let done = `*「✦」 𝗚𝗢𝗢𝗚𝗟𝗘 𝗗𝗥𝗜𝗩𝗘*\n> ❀ ᴄᴀʀᴘᴇᴛᴀ » *${folderName}*\n> ✐ ᴄᴏᴍᴘʟᴇᴛᴀᴅᴏ » *${sent} de ${files.length} archivos · ${formatBytes(sentBytes)}*`
  if (reasons.length) done += `\n> ✖ ᴇʀʀᴏʀ » *${reasons.join('; ')}.*`
  editStatus(done)
  return sent
}

export default {
  command: ['drive', 'gdrive'],
  category: 'downloads',
  description: 'Descarga un archivo o una carpeta de Google Drive. Uso: `gdrive <enlace de Drive>`.',
  run: async ({ msg, sock, args, usedPrefix }) => {
    if (!args[0]) {
      return msg.reply(`*「✦」 𝗚𝗢𝗢𝗚𝗟𝗘 𝗗𝗥𝗜𝗩𝗘*\n> ✐ ᴜsᴏ » *${usedPrefix}gdrive <enlace de Google Drive>*\n> ❝ ᴇᴊᴇᴍᴘʟᴏ » _${usedPrefix}gdrive https://drive.google.com/file/d/ABC123/view_\n> ❝ ᴇᴊᴇᴍᴘʟᴏ » _${usedPrefix}gdrive https://drive.google.com/drive/folders/ABC123_`)
    }
    const url = args[0]
    if (!/drive\.google\.com\/(file\/d\/|open\?id=|uc\?id=|drive\/folders\/)|drive\.usercontent\.google\.com\/download/i.test(url)) {
      return msg.reply('*「✦」 𝗚𝗢𝗢𝗚𝗟𝗘 𝗗𝗥𝗜𝗩𝗘*\n> ✖ ᴇʀʀᴏʀ » *Ese enlace no parece de Google Drive. Revisa que sea un archivo o una carpeta compartidos.*')
    }
    await msg.react?.('⏳').catch(() => {})
    try {
      if (isFolderUrl(url)) {
        const sent = await sendFolder({ msg, sock, url })
        if (sent > 0) await msg.react?.('✅').catch(() => {})
        else await msg.react?.('❌').catch(() => {})
        return
      }
      await msg.react?.('📥').catch(() => {})
      const { buffer, fileName, mimetype } = await gdriveDownload(url)
      await msg.react?.('📤').catch(() => {})
      await sock.sendMessage(msg.chat, { document: buffer, mimetype, fileName }, { quoted: msg })
      await msg.react?.('✅').catch(() => {})
    } catch (error) {
      console.error('[gdrive] error:', error?.stack || error)
      await msg.react?.('❌').catch(() => {})
      await msg.reply(`*「✦」 𝗚𝗢𝗢𝗚𝗟𝗘 𝗗𝗥𝗜𝗩𝗘*\n> ✖ ᴇʀʀᴏʀ » *${error?.message || 'No pude descargar ese archivo de Drive. Inténtalo más tarde.'}*`)
    }
  },
}
