import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const TIMEOUT = 30_000
const MAX_LINKS = 3
const MAX_IMAGES = 20
const MAX_VIDEOS = 20
const MAX_VIDEO_BYTES = 50 * 1024 * 1024
const GIF_MAX_SECONDS = 3
const TIMEZONE = 'UTC'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'

const TWEET_RE = /(?:https?:\/\/)?(?:www\.|mobile\.)?(?:twitter|x|fxtwitter|vxtwitter|fixupx)\.com\/(\w+)\/status(?:es)?\/(\d+)/i

const sleep = ms => new Promise(r => setTimeout(r, ms))
const kind = t => (t === 'photo' || t === 'image' ? 'image' : t === 'gif' || t === 'animated_gif' ? 'gif' : 'video')

const SOURCES = [
  {
    name: 'FxTwitter',
    endpoint: ({ user, id }) => `https://api.fxtwitter.com/${user}/status/${id}`,
    extract: res => {
      const t = res?.tweet
      const direct = t?.media?.all
      const all = direct?.length ? direct : t?.quote?.media?.all
      if (!all?.length) return null
      return {
        title: t.text || null,
        author: t.author?.name || t.author?.screen_name || null,
        date: t.created_at || null,
        likes: t.likes || null,
        comments: t.replies || null,
        retweets: t.retweets || null,
        views: t.views || null,
        quoted: !direct?.length,
        media: all
          .map(m => ({ type: kind(m.type), url: m.url, duration: m.duration ?? null }))
          .filter(m => m.url),
      }
    },
  },
  {
    name: 'VxTwitter',
    endpoint: ({ user, id }) => `https://api.vxtwitter.com/${user}/status/${id}`,
    extract: res => {
      const direct = res?.media_extended
      const list = direct?.length ? direct : res?.qrt?.media_extended
      if (!list?.length) return null
      return {
        title: res.text || null,
        author: res.user_name || res.user_screen_name || null,
        date: res.date || null,
        likes: res.likes || null,
        comments: res.replies || null,
        retweets: res.retweets || null,
        quoted: !direct?.length,
        media: list
          .map(m => ({
            type: kind(m.type),
            url: m.url,
            duration: m.duration_millis ? m.duration_millis / 1000 : null,
          }))
          .filter(m => m.url),
      }
    },
  },
  {
    name: 'Delirius',
    endpoint: ({ url }) => `https://api.delirius.online/download/twitterdl?url=${encodeURIComponent(url)}`,
    extract: res => {
      if (!res?.found || !res.media?.length) return null
      return {
        title: res.info?.text || null,
        author: res.info?.user_name || res.info?.user_screen_name || null,
        date: res.info?.date || null,
        likes: res.info?.likes || null,
        comments: res.info?.replies || null,
        retweets: res.info?.retweets || null,
        media: res.media
          .map(m => ({ type: kind(m.type || res.type || 'video'), url: m.url, duration: null }))
          .filter(m => m.url),
      }
    },
  },
  {
    name: 'Zenzxz',
    endpoint: ({ url }) => `https://api.zenzxz.my.id/download/twitter?url=${encodeURIComponent(url)}`,
    extract: res => {
      if (!res?.status || !res.result?.length) return null
      const q = x => String(x.quality || '')
      const best =
        res.result.find(x => q(x).includes('1080') || q(x).includes('HD')) ||
        res.result.find(x => q(x).includes('720')) ||
        res.result[0]
      if (!best?.url) return null
      return { media: [{ type: 'video', url: best.url, duration: null }] }
    },
  },
]

async function fetchJson(url, timeout = TIMEOUT) {
  // Sin User-Agent de navegador: VxTwitter responde 403 cuando el UA dice
  // Chrome pero la conexión es de Node (huella TLS no coincide).
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeout),
    headers: { accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function getTwitterMedia(ref) {
  for (const src of SOURCES) {
    try {
      const data = src.extract(await fetchJson(src.endpoint(ref)))
      if (data?.media?.length) return data
    } catch (error) {
      console.error(`[twitter] ${src.name} falló:`, error?.message || error)
    }
    await sleep(400)
  }
  return null
}

async function getSize(url) {
  try {
    const res = await fetch(url, { method: 'HEAD', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(15_000) })
    const len = Number(res.headers.get('content-length'))
    if (res.ok && len > 0) return len
  } catch {}
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA, range: 'bytes=0-0' }, signal: AbortSignal.timeout(15_000) })
    const total = Number(res.headers.get('content-range')?.split('/')[1])
    res.body?.cancel?.().catch?.(() => {})
    if (total > 0) return total
  } catch {}
  return null
}

async function classify(item) {
  if (item.type === 'image') return { ...item, kind: 'image' }
  const size = await getSize(item.url)
  if (size && size > MAX_VIDEO_BYTES) return { ...item, size, kind: 'document' }
  const isGif = item.type === 'gif' || (item.duration != null && item.duration <= GIF_MAX_SECONDS)
  return { ...item, size, kind: isGif ? 'gif' : 'video' }
}

const execFileP = (cmd, args) =>
  new Promise((resolve, reject) => execFile(cmd, args, (err, stdout) => (err ? reject(err) : resolve(stdout))))

// WhatsApp congela los GIF de Twitter enviados por URL (llegan quietos y no
// reproducen). Se descargan, se remuxean con faststart y se envían como buffer
// con la duración real, igual que hace el plugin de stickers.
async function prepareGif(item) {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const tmpIn = path.join(os.tmpdir(), `tw-gif-${stamp}.mp4`)
  const tmpOut = path.join(os.tmpdir(), `tw-gif-${stamp}-out.mp4`)
  try {
    const res = await fetch(item.url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(TIMEOUT) })
    if (!res.ok) return item
    await fs.writeFile(tmpIn, Buffer.from(await res.arrayBuffer()))
    await execFileP('ffmpeg', ['-y', '-v', 'error', '-i', tmpIn, '-c', 'copy', '-movflags', '+faststart', tmpOut])
    const buffer = await fs.readFile(tmpOut)
    const probe = await execFileP('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', tmpOut]).catch(() => '')
    const seconds = Number.parseFloat(probe)
    const valid = Number.isFinite(seconds) && seconds > 0
    return { ...item, buffer, seconds: valid ? Math.round(seconds) : undefined, duration: valid ? seconds : item.duration }
  } catch (error) {
    console.error('[twitter] no pude preparar el GIF, envío por URL:', error?.message || error)
    return item
  } finally {
    await fs.unlink(tmpIn).catch(() => {})
    await fs.unlink(tmpOut).catch(() => {})
  }
}

const fmtDate = raw => {
  if (!raw) return null
  const d = new Date(typeof raw === 'number' && raw < 1e12 ? raw * 1000 : raw)
  if (Number.isNaN(d.getTime())) return String(raw)
  return d
    .toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric', timeZone: TIMEZONE })
    .replace(/ (\p{L})/u, (_, c) => ` ${c.toUpperCase()}`)
}

const fmtDuration = s => {
  if (s == null) return null
  const t = Math.round(s)
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`
}

function buildCaption(data, link, items) {
  const title = data.title ? (data.title.length > 300 ? `${data.title.slice(0, 300)}…` : data.title) : null
  const single = items.length === 1 ? items[0] : null
  const duration = single && single.type !== 'image' ? fmtDuration(single.duration) : null
  const lines = [
    '*「✦」 𝗧𝗪𝗜𝗧𝗧𝗘𝗥 / 𝗫*',
    title && `> ❝ ᴛᴇxᴛᴏ » *${title}*`,
    data.author && `> ✐ ᴀᴜᴛᴏʀ » *${data.author}*`,
    fmtDate(data.date) && `> ⊞ ғᴇᴄʜᴀ » *${fmtDate(data.date)}*`,
    items.length > 1 && `> ❏ ᴍᴇᴅɪᴏs » *${items.length}*`,
    duration && `> ⴵ ᴅᴜʀᴀᴄɪóɴ » *${duration}*`,
    data.views && `> ✧ ᴠɪsᴛᴀs » *${data.views}*`,
    data.likes && `> ♡ ʟɪᴋᴇs » *${data.likes}*`,
    data.comments && `> ✎ ᴄᴏᴍᴇɴᴛᴀʀɪᴏs » *${data.comments}*`,
    data.retweets && `> ↻ ʀᴇᴛᴡᴇᴇᴛs » *${data.retweets}*`,
    data.quoted && `> ➥ ɴᴏᴛᴀ » *Media del tweet citado*`,
    `> 🜸 ʟɪɴᴋ » _${link}_`,
  ]
  return lines.filter(Boolean).join('\n')
}

function toContent(item, id, caption) {
  const cap = caption ? { caption } : {}
  switch (item.kind) {
    case 'image':
      return { image: { url: item.url }, ...cap }
    case 'gif':
      return {
        video: item.buffer || { url: item.url },
        mimetype: 'video/mp4',
        gifPlayback: true,
        ...(item.seconds ? { seconds: item.seconds } : {}),
        ...cap,
      }
    case 'document':
      return { document: { url: item.url }, mimetype: 'video/mp4', fileName: `twitter_${id}.mp4`, ...cap }
    default:
      return { video: { url: item.url }, mimetype: 'video/mp4', fileName: `twitter_${id}.mp4`, ...cap }
  }
}

async function sendMedia({ sock, msg, items, caption, id }) {
  const opts = { quoted: msg }
  // Un álbum de imágenes y uno de videos (hasta 20 de cada uno por enlace);
  // GIFs y documentos pesados van individuales.
  const albums = [items.filter(i => i.kind === 'image'), items.filter(i => i.kind === 'video')].filter(
    group => group.length > 1,
  )
  const inAlbum = new Set(albums.flat())
  const rest = items.filter(i => !inAlbum.has(i))

  let pending = caption
  const takeCaption = () => {
    const c = pending
    pending = undefined
    return c
  }

  for (const album of albums) {
    const hadCaption = pending !== undefined
    try {
      await sock.sendMessage(msg.chat, { album: album.map(it => toContent(it, id, takeCaption())) }, opts)
    } catch (error) {
      console.error('[twitter] álbum no disponible, envío individual:', error?.message || error)
      if (hadCaption) pending = caption
      for (const it of album) {
        await sock.sendMessage(msg.chat, toContent(it, id, takeCaption()), opts)
        await sleep(500)
      }
    }
  }

  for (const it of rest) {
    await sock.sendMessage(msg.chat, toContent(it, id, takeCaption()), opts)
    await sleep(500)
  }
}

async function processLink({ sock, msg, user, id }) {
  const link = `https://x.com/${user}/status/${id}`
  const data = await getTwitterMedia({ user, id, url: link })
  if (!data) {
    return msg.reply('*「✦」 𝗧𝗪𝗜𝗧𝗧𝗘𝗥 / 𝗫*\n> ✖ ᴇʀʀᴏʀ » *No pude obtener ese contenido. Puede ser privado o el post no tiene medio descargable.*')
  }
  const counts = { image: 0, video: 0, gif: 0 }
  const capped = data.media.filter(m => counts[m.type]++ < (m.type === 'image' ? MAX_IMAGES : MAX_VIDEOS))
  const classified = await Promise.all(capped.map(classify))
  const items = await Promise.all(classified.map(item => (item.kind === 'gif' ? prepareGif(item) : item)))
  await sendMedia({ sock, msg, items, caption: buildCaption(data, link, items), id })
}

export default {
  command: ['twitter', 'x'],
  category: 'downloads',
  description: 'Descarga videos, imágenes y GIFs de Twitter/X (hasta 3 enlaces). Uso: `x <enlace del post>`',
  run: async ({ msg, sock, args, usedPrefix }) => {
    if (!args[0]) {
      return msg.reply(`*「✦」 𝗧𝗪𝗜𝗧𝗧𝗘𝗥 / 𝗫*\n> ✐ ᴜsᴏ » *${usedPrefix}x <enlace de Twitter/X>*\n> ❝ ᴇᴊᴇᴍᴘʟᴏ » _${usedPrefix}x https://x.com/usuario/status/123456789_`)
    }

    const seen = new Set()
    const refs = []
    for (const a of args) {
      const m = a.match(TWEET_RE)
      if (m && !seen.has(m[2])) {
        seen.add(m[2])
        refs.push({ user: m[1], id: m[2] })
      }
    }
    if (!refs.length) {
      return msg.reply('*「✦」 𝗧𝗪𝗜𝗧𝗧𝗘𝗥 / 𝗫*\n> ✖ ᴇʀʀᴏʀ » *Ese enlace no parece de Twitter/X. Revisa que sea un post con video o imagen.*')
    }

    for (const ref of refs.slice(0, MAX_LINKS)) {
      try {
        await processLink({ sock, msg, ...ref })
      } catch (error) {
        console.error('[twitter] error:', error?.stack || error)
        await msg.reply('*「✦」 𝗧𝗪𝗜𝗧𝗧𝗘𝗥 / 𝗫*\n> ✖ ᴇʀʀᴏʀ » *No pude descargar ese contenido de Twitter/X. Inténtalo más tarde.*')
      }
    }
  },
}
