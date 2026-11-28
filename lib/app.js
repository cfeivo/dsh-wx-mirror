/**
 * DSH_WX_MIRROR_V1
 *
 * Single-line mirror for DSH Web over WeChat iLink. WeChat is ONLY a remote
 * keyboard and a remote screen for the CURRENT web session:
 *
 *   WeChat text/attachment -> sessionController.prompt() into the web session
 *   web session assistant/message on turn/end -> same text back to WeChat
 *
 * This is the WeChat twin of dsh-tg-mirror. The web-session core is copied
 * byte-for-byte from the proven mirror-v1 runtime; only the transport layer
 * (iLink getupdates/sendmessage instead of Telegram getUpdates/sendMessage)
 * is different. No topics, no model selection, no separate agents, no
 * dsh-im session routing. The bot never selects a provider/model itself.
 */
import { randomUUID, randomBytes } from 'node:crypto'
import https from 'node:https'
import { access, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const MAX_MEDIA_BYTES = 25 * 1024 * 1024
const ILINK_BASE = 'https://ilinkai.weixin.qq.com/'
const MAX_WX_TEXT = 1600
const POLL_TIMEOUT = 30
const WX_API_REL = join('profiles', 'web', 'node_modules', '@xmanrui', 'dsh-im', 'src', 'channels', 'weixin', 'weixin-api.mjs')

function resolveDshHome(config) {
  const value = config?.dshHome ?? process.env.DSH_HOME
  return typeof value === 'string' && value.trim().length > 0
    ? resolve(value)
    : join(homedir(), '.dsh')
}

// WeChat iLink media (images/files/video) are AES-128-ECB encrypted and served
// from a CDN. dsh-im already ships battle-tested extractors that download and
// decrypt them; reuse those instead of reimplementing the crypto. The path is
// resolved from DSH_HOME / config, never baked into the package.
async function resolveWxApi(config, dshHome) {
  const candidates = []
  for (const value of [config?.weixinApiPath, process.env.DSH_WX_IM_API_PATH]) {
    if (typeof value === 'string' && value.trim().length > 0) candidates.push(resolve(value))
  }
  candidates.push(join(dshHome, WX_API_REL))
  candidates.push(join(process.cwd(), 'node_modules', '@xmanrui', 'dsh-im', 'src', 'channels', 'weixin', 'weixin-api.mjs'))
  for (const path of candidates) {
    try { await access(path); return path } catch { /* try next */ }
  }
  throw new Error('dsh-im weixin media helpers not found; set config.weixinApiPath')
}

let wxApiPromise
async function wxApi(config, dshHome) {
  if (!wxApiPromise) {
    wxApiPromise = resolveWxApi(config, dshHome)
      .then((path) => import(pathToFileURL(path).href))
      .catch((error) => { wxApiPromise = undefined; throw error })
  }
  return wxApiPromise
}

const messageOf = (error) => error?.message ?? String(error)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function splitText(text, limit = MAX_WX_TEXT) {
  if (text.length <= limit) return [text]
  const chunks = []
  let rest = text
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < Math.floor(limit / 2)) cut = limit
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks
}

/**
 * The Web UI renders DSH's Markdown (bold / italic / code / headings) into
 * visual formatting, so the user sees clean text with no asterisks. The same
 * raw bytes sent to WeChat as plain text expose the `**` markers as literal
 * stars ("blank becomes a star"). Strip the common Markdown markers before
 * sending so WeChat mirrors what the Web UI actually displays.
 * No-op for plain text; never touches attachment handling.
 */
function toPlainText(text) {
  if (typeof text !== 'string') return text
  return text
    .replace(/^```[^\n]*$/gm, '')            // fenced code markers
    .replace(/\*\*([^*\n]+?)\*\*/g, '$1')    // **bold**
    .replace(/__([^_\n]+?)__/g, '$1')        // __bold__
    .replace(/^(\s*)\*[ \t]/gm, '$1· ')      // "* " bullet -> dot
    .replace(/\*([^*\n]+?)\*/g, '$1')        // *italic*
    .replace(/`([^`\n]+?)`/g, '$1')          // `inline code`
    .replace(/^(\s*)#{1,6}[ \t]+/gm, '$1')   // ### heading
}

/**
 * WeChat layout v10: fill every line to a measured pixel width (default 40,
 * i.e. 20 full-width Chinese characters). Ported from the standalone
 * standalone wx_wrap.py push helper, so the mirror needs no external script
 * or host-specific path.
 * Half-width: ASCII letters/digits and the four symbols WeChat renders narrow
 * (+ / … ÷). Everything else counts as one full-width Chinese character.
 * Closing punctuation that would start the next line is pulled back (max 3).
 */
const WX_HALF = new Set(['+', '/', '…', '÷'])
const WX_CLOSING = new Set(Array.from(
  '，。、；：？！）】》」』〉〕,.!?;:)]}"\'\u201d\u2019',
))

function wxCharWidth(ch) {
  if (/[A-Za-z0-9]/.test(ch) || WX_HALF.has(ch)) return 1
  return 2
}

export function wrapWeixinText(text, width = 40) {
  if (typeof text !== 'string') return text
  if (text.length === 0) return text
  const lines = []
  for (const para of text.split('\n')) {
    const rest = Array.from(para)
    if (rest.length === 0) {
      lines.push('')
      continue
    }
    while (rest.length > 0) {
      const line = []
      let used = 0
      while (rest.length > 0 && used + wxCharWidth(rest[0]) <= width) {
        const ch = rest.shift()
        line.push(ch)
        used += wxCharWidth(ch)
      }
      let pulled = 0
      while (rest.length > 0 && WX_CLOSING.has(rest[0]) && pulled < 3) {
        line.push(rest.shift())
        pulled += 1
      }
      lines.push(line.join(''))
    }
  }
  return lines.join('\n')
}

/**
 * Mount the minimal WeChat iLink mirror runtime.
 * @param ctx - Host plugin context.
 * @param config - live plugin configuration.
 */
export function apply(ctx, config) {
  const logger = ctx.logger
  const info = (message) => logger?.info?.(`[weixin-mirror] ${message}`)
  const warn = (message) => logger?.warn?.(`[weixin-mirror] ${message}`)

  const dshHome = resolveDshHome(config)
  const dataDir = resolve(config?.dataDir ?? join(dshHome, 'weixin'))
  const STATUS_PATH = join(dataDir, 'mirror-status.json')
  const MIRROR_PATH = join(dataDir, 'mirror-state.json')
  const PROJCACHE = join(dshHome, 'storages', 'session_projcache', 'sessions')
  const WORKSPACE_JSON = join(dshHome, 'storages', 'workspace.json')
  const CRED_PATH = join(dshHome, '.credentials.yaml')
  const PUBLIC_TOKEN_REF = config?.tokenRef ?? process.env.DSH_WX_MIRROR_TOKEN_REF ?? 'DSH_WEIXIN_BOT_TOKEN'
  let activeTokenRef = PUBLIC_TOKEN_REF

  let stopped = false
  let getUpdatesBuf = ''
  let lastUser = null
  let lastContextToken = ''
  let lastSessionId = null
  const seenMessages = new Set()
  const turnStartIndex = new Map()
  const turnTexts = new Map()
  const handledTurns = new Set()

  /* ---------------------------------------------------------------- config */

  function allowedUsers() {
    const cfg = config?.allowedUsers
    if (Array.isArray(cfg) && cfg.length > 0) return cfg.map(String)
    const env = process.env.DSH_WX_MIRROR_ALLOWED_USERS
    if (typeof env === 'string' && env.trim().length > 0) {
      return env.split(',').map((value) => value.trim()).filter(Boolean)
    }
    // Trust-on-first-use: the persisted last sender is the implicit owner.
    return typeof lastUser === 'string' && lastUser.length > 0 ? [lastUser] : []
  }

  async function token() {
    try {
      const credentials = ctx.get?.('credentials')
      const resolved = await credentials?.resolve?.(activeTokenRef)
      if (typeof resolved?.value === 'string' && resolved.value.length > 0) return resolved.value
    } catch { /* credentials file / env fallback below */ }
    try {
      for (const line of (await readFile(CRED_PATH, 'utf8')).split('\n')) {
        const match = line.match(/^\s*([A-Za-z0-9_]*WEIXIN_BOT_TOKEN[A-Za-z0-9_]*)\s*:\s*(.*)$/)
        if (match === null || match[2].trim().length === 0) continue
        const value = match[2].trim().replace(/^["']|["']$/g, '')
        if (value.length > 0) {
          activeTokenRef = match[1]
          return value
        }
      }
    } catch { /* fall through to env */ }
    const ambient = process.env[activeTokenRef]
    return typeof ambient === 'string' && ambient.length > 0 ? ambient : undefined
  }

  /* --------------------------------------------------------------- status */

  // Keep status in memory. Merging an on-disk file written by the retired
  // runtime would drag stale fields (and its "token is not configured" error)
  // back into every new status frame.
  let statusState = {
    state: 'starting',
    detail: '',
    username: '',
    lastPollAt: 0,
    lastMessageAt: 0,
    lastUser: null,
    lastOutcome: null,
    sessionId: null,
  }

  async function publishStatus(patch) {
    try { await mkdir(dataDir, { recursive: true }) } catch { /* best effort */ }
    statusState = { ...statusState, ...patch, updatedAt: new Date().toISOString() }
    const next = {
      ...statusState,
      transport: 'ilink',
      agentBridge: 'mirror-v1',
      codeRevision: 'DSH_WX_MIRROR_V1',
      tokenRef: PUBLIC_TOKEN_REF,
    }
    try { await writeFile(STATUS_PATH, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }) } catch { /* best effort */ }
  }

  async function saveMirror() {
    try {
      await mkdir(dataDir, { recursive: true })
      await writeFile(MIRROR_PATH, `${JSON.stringify({ getUpdatesBuf, user: lastUser, contextToken: lastContextToken, sessionId: lastSessionId }, null, 2)}\n`, { mode: 0o600 })
    } catch { /* best effort */ }
  }

  async function loadMirror() {
    try {
      const state = JSON.parse(await readFile(MIRROR_PATH, 'utf8'))
      if (typeof state.getUpdatesBuf === 'string') getUpdatesBuf = state.getUpdatesBuf
      if (typeof state.user === 'string' && state.user.length > 0) lastUser = state.user
      if (typeof state.contextToken === 'string' && state.contextToken.length > 0) lastContextToken = state.contextToken
      if (typeof state.sessionId === 'string') lastSessionId = state.sessionId
    } catch { /* first run */ }
  }

  /* --------------------------------------------------------------- iLink */

  function ilinkHeaders(token) {
    return {
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': String((2 << 16) | (4 << 8) | 6),
      'content-type': 'application/json',
      AuthorizationType: 'ilink_bot_token',
      'X-WECHAT-UIN': Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64'),
      Authorization: `Bearer ${token}`,
    }
  }

  function baseInfo() {
    return { channel_version: '2.4.6', bot_agent: 'DeepSeekHarness/1.1.0' }
  }

  async function ilink(endpoint, body, timeoutMs = 40_000) {
    const botToken = await token()
    if (botToken === undefined) throw new Error(`${PUBLIC_TOKEN_REF} is not configured`)
    const payload = JSON.stringify(body)
    return new Promise((resolve, reject) => {
      const req = https.request({
        host: new URL(ILINK_BASE).hostname,
        port: 443,
        method: 'POST',
        path: new URL(endpoint.replace(/^\//, ''), ILINK_BASE).pathname,
        headers: { ...ilinkHeaders(botToken), 'content-length': Buffer.byteLength(payload) },
      }, (response) => {
        let data = ''
        response.on('data', (chunk) => { data += chunk })
        response.on('end', () => {
          try {
            const parsed = JSON.parse(data)
            const code = parsed?.ret ?? parsed?.errcode
            if (code !== undefined && Number(code) !== 0) reject(new Error(`${endpoint}: ret=${code} ${data.slice(0, 160)}`))
            else resolve(parsed)
          } catch (error) { reject(error) }
        })
      })
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`${endpoint} timed out`)))
      req.on('error', reject)
      req.end(payload)
    })
  }

  async function getUpdates(timeoutMs) {
    return ilink('ilink/bot/getupdates', {
      get_updates_buf: getUpdatesBuf,
      base_info: baseInfo(),
    }, timeoutMs)
  }

  async function sendAnswer(text) {
    const plain = toPlainText(text)
    const width = Number.isSafeInteger(config?.wrapWidth) && config.wrapWidth > 0
      ? config.wrapWidth
      : 40
    const prepared = config?.wrapEnabled === false ? plain : wrapWeixinText(plain, width)
    for (const chunk of splitText(prepared)) {
      const body = {
        msg: {
          from_user_id: '',
          to_user_id: lastUser,
          client_id: 'dsh-wx-mirror-' + randomUUID(),
          message_type: 2,
          message_state: 2,
          item_list: [{ type: 1, text_item: { text: chunk } }],
          ...(lastContextToken ? { context_token: lastContextToken } : {}),
        },
        base_info: baseInfo(),
      }
      await ilink('ilink/bot/sendmessage', body)
      await sleep(150)
    }
  }

  function mediaTypeOfImage(bytes, fallback = 'image/jpeg') {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
    if (bytes.length >= 6 && bytes.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
    if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
    return fallback
  }

  function extOfMediaType(mediaType, fallback = 'img') {
    return ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/bmp': 'bmp' })[mediaType] || fallback
  }

  // Download a WeChat CDN media item with a hard byte cap. Mirrors dsh-im's
  // fetchWeixinFileCiphertext: GET, no redirects, reject non-2xx.
  async function fetchCdn(url) {
    const response = await fetch(new URL(url), { method: 'GET', redirect: 'manual' })
    if (!response?.ok) {
      await response?.body?.cancel?.().catch?.(() => undefined)
      throw new Error(`CDN download failed (HTTP ${response?.status ?? 'unknown'})`)
    }
    const declared = Number(response.headers.get('content-length'))
    if (Number.isFinite(declared) && declared > MAX_MEDIA_BYTES) throw new Error(`media too large (${declared} bytes)`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length > MAX_MEDIA_BYTES) throw new Error(`media too large (${bytes.length} bytes)`)
    return bytes
  }

  // Turn one WeChat iLink message into DSH content parts: text + every image,
  // file, voice-transcript and video we can extract. Uses the same attachment
  // store + content shapes as dsh-tg-mirror, so the web session sees identical
  // items whether the input came from Telegram or WeChat.
  async function attachmentParts(message) {
    const content = []
    const text = textOfIncoming(message)
    if (text.length > 0 && !text.startsWith('/')) content.push({ type: 'text', text })

    const store = ctx.get?.('attachments')
    if (store === undefined) {
      if (Array.isArray(message?.item_list) && message.item_list.some((i) => i?.image_item || i?.file_item || i?.video_item)) {
        warn('attachment store unavailable; media skipped')
      }
      return content
    }

    let api
    try { api = await wxApi(config, dshHome) } catch (error) {
      warn(`attachment helpers unavailable: ${messageOf(error)}`)
      return content
    }

    // --- images (type 2 / image_item): fetch + decrypt + saveImage
    try {
      for (const image of api.extractWeixinImages(message)) {
        try {
          const bytes = await image.load({ maxBytes: MAX_MEDIA_BYTES })
          const mediaType = mediaTypeOfImage(bytes)
          const name = `${image.name || 'image'}.${extOfMediaType(mediaType)}`
          if (typeof store.saveImage !== 'function') throw new Error('attachment store has no saveImage()')
          content.push({ type: 'image', attachment: await store.saveImage({ data: bytes, mediaType, name }) })
          info(`image attached: ${name} (${bytes.length} bytes)`)
        } catch (error) { warn(`image failed: ${messageOf(error)}`) }
      }
    } catch (error) { warn(`image extraction failed: ${messageOf(error)}`) }

    // --- files (type 4 / file_item): any extension, fetch + decrypt + saveFile
    try {
      for (const file of api.extractWeixinFiles(message)) {
        try {
          const bytes = await file.load()
          const rawName = String(file.name || 'file').replace(/[\r\n]+/g, ' ').trim() || 'file'
          if (typeof store.saveFile !== 'function') throw new Error('attachment store has no saveFile()')
          content.push({ type: 'file', attachment: await store.saveFile({ data: bytes, name: rawName }) })
          info(`file attached: ${rawName} (${bytes.length} bytes)`)
        } catch (error) { warn(`file failed: ${messageOf(error)}`) }
      }
    } catch (error) { warn(`file extraction failed: ${messageOf(error)}`) }

    // --- video (type 5 / video_item): same encrypted media shape as images,
    // but stored verbatim as a file (models consume video as a file artifact).
    try {
      for (const item of message?.item_list ?? []) {
        const video = item?.video_item
        if (!video || typeof video !== 'object') continue
        try {
          const key = api.parseWeixinImageAesKey(video)
          const url = api.weixinImageDownloadUrl(video.media)
          const bytes = api.decryptWeixinImage(await fetchCdn(url), key)
          const name = `video-${Date.now()}.mp4`
          content.push({ type: 'file', attachment: await store.saveFile({ data: bytes, name }) })
          info(`video attached: ${name} (${bytes.length} bytes)`)
        } catch (error) { warn(`video failed: ${messageOf(error)}`) }
      }
    } catch (error) { warn(`video extraction failed: ${messageOf(error)}`) }

    return content
  }

  function sessionQuery() {
    return ctx.sessionQuery ?? ctx.get?.('sessionQuery')
  }

  async function archivedIds() {
    const fromCtx = ctx.get?.('workspaceRegistry')?.archivedSessionIds
    if (Array.isArray(fromCtx)) return new Set(fromCtx)
    try {
      const workspace = JSON.parse(await readFile(WORKSPACE_JSON, 'utf8'))
      return new Set(workspace.global?.archivedSessionIds ?? [])
    } catch { return new Set() }
  }

  async function candidateSessions() {
    const ids = new Set()
    try {
      const records = await sessionQuery()?.listSessions?.(new AbortController().signal)
      for (const record of records ?? []) {
        if (typeof record?.header?.id === 'string') ids.add(record.header.id)
      }
    } catch (error) { warn(`listSessions failed: ${messageOf(error)}`) }
    try {
      const workspace = JSON.parse(await readFile(WORKSPACE_JSON, 'utf8'))
      for (const entry of Object.values(workspace.tables?.workspaces ?? {})) {
        for (const id of entry?.sessionIds ?? []) if (typeof id === 'string') ids.add(id)
      }
    } catch { /* workspace file is optional */ }
    return [...ids]
  }

  async function activityOf(sessionId) {
    try {
      const info = await stat(join(PROJCACHE, `${sessionId}.json`))
      return info.mtimeMs
    } catch { return 0 }
  }

  function defaultCwd() {
    try {
      const entries = ctx.get?.('workspaceRegistry')?.list?.() ?? []
      const preferred = entries.find((entry) => basename(entry?.path ?? '') === 'default-workspace') ?? entries[0]
      if (typeof preferred?.path === 'string' && preferred.path.length > 0) return preferred.path
    } catch { /* fall through */ }
    return process.cwd()
  }

  async function attachToWorkspace(sessionId, cwd) {
    const registry = ctx.get?.('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return
    try {
      let workspace = (registry.list() ?? []).find((entry) => entry?.path === cwd)
      if (workspace === undefined && typeof registry.create === 'function') workspace = await registry.create(cwd)
      if (typeof workspace?.attachSession === 'function') await workspace.attachSession(sessionId)
    } catch (error) { warn(`workspace attach failed: ${messageOf(error)}`) }
  }

  /** The "current web session" = the non-archived session with the latest input/output. */
  async function currentWebSession() {
    const archived = await archivedIds()
    const ids = (await candidateSessions()).filter((id) => !archived.has(id))
    let best
    let bestTime = 0
    for (const id of ids) {
      const time = await activityOf(id)
      if (time > bestTime) { bestTime = time; best = id }
    }
    if (typeof best === 'string') return best
    if (typeof lastSessionId === 'string' && !archived.has(lastSessionId)) return lastSessionId

    const controller = ctx.get?.('sessionController')
    if (typeof controller?.createSession !== 'function') throw new Error('sessionController is unavailable')
    const cwd = defaultCwd()
    const created = await controller.createSession({ cwd })
    const agent = created?.agent ?? created
    const sessionId = agent?.session?.id ?? agent?.id
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new Error('sessionController.createSession returned no session id')
    }
    await attachToWorkspace(sessionId, cwd)
    info(`created shared web session ${sessionId}`)
    return sessionId
  }

  async function liveAgent(sessionId) {
    const live = ctx.get?.('agents')?.get(sessionId)
    if (live !== undefined) return live
    const controller = ctx.get?.('sessionController')
    if (typeof controller?.resume === 'function') {
      const resumed = await controller.resume(sessionId)
      return resumed?.agent ?? resumed
    }
    throw new Error(`session ${sessionId} is not live`)
  }

  /**
   * Deliver one user message into the current web session through the same
   * official call the Web input field uses. File attachments fall back to the
   * session's own live agent (prompt() requires staged receipt ids for files),
   * still inside the SAME session - no new topic, agent, or model call.
   */
  async function deliver(sessionId, content, requestId) {
    const controller = ctx.get?.('sessionController')
    const hasFile = content.some((part) => part?.type === 'file')
    if (!hasFile && typeof controller?.prompt === 'function') {
      // ctx.get('sessionController') is the GATEWAY-facing controller:
      //   async prompt(request, signal) { signal.throwIfAborted(); ... }
      // The second argument MUST be a real AbortSignal. Passing a plain
      // source object throws immediately, before the prompt is ever queued
      // (this was the "signal.throwIfAborted is not a function" failure).
      // The gateway builds { kind: 'user', rpcId: request.requestId }
      // itself, exactly like the Web input field's RPC call.
      const signal = new AbortController().signal
      await controller.prompt(
        { sessionId, requestId, mode: 'queue', content },
        signal,
      )
      return
    }
    const agent = await liveAgent(sessionId)
    if (typeof agent?.followup !== 'function') throw new Error('session agent has no followup()')
    agent.followup({ id: randomUUID(), role: 'user', content, source: { kind: 'user', rpcId: requestId } })
  }

  /* ------------------------------------------------- web output -> WeChat */

  /** Extract visible assistant text from a session event, whatever shape it uses. */
  function textOfEvent(event) {
    const data = event?.data
    const message = data?.message ?? data
    const candidates = [message?.content, data?.content, message?.sections, data?.sections]
    for (const content of candidates) {
      if (!Array.isArray(content)) continue
      const text = content
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
        .trim()
      if (text.length > 0) return text
    }
    if (typeof message?.text === 'string' && message.text.trim().length > 0) return message.text.trim()
    return ''
  }

  function recordAssistant(sessionId, event) {
    const text = textOfEvent(event)
    if (text.length === 0) return
    const state = turnTexts.get(sessionId) ?? { final: [], chunks: [], seen: new Set() }
    const key = `${event?.type}:${event?.seq ?? event?.time ?? ''}`
    if (state.seen.has(key)) return
    state.seen.add(key)
    if (event?.type === 'assistant/message') state.final.push(text)
    else state.chunks.push(text)
    turnTexts.set(sessionId, state)
  }

  async function onSessionEvent(session, event) {
    const sessionId = session?.id
    if (typeof sessionId !== 'string') return

    if (event?.type === 'turn/start') {
      turnTexts.set(sessionId, { final: [], chunks: [], seen: new Set() })
      try {
        const signal = new AbortController().signal
        const surface = await sessionQuery()?.readSurface?.(sessionId, signal)
        turnStartIndex.set(sessionId, surface?.events?.length ?? 0)
      } catch { turnStartIndex.set(sessionId, 0) }
      return
    }

    if (event?.type === 'assistant/message' || event?.type === 'assistant/live-chunk') {
      recordAssistant(sessionId, event)
      return
    }
    if (event?.type !== 'turn/end') return

    const key = `${sessionId}:${event.time ?? 0}:${event.data?.turn ?? ''}`
    if (handledTurns.has(key)) return
    handledTurns.add(key)
    if (handledTurns.size > 400) handledTurns.delete(handledTurns.values().next().value)

    // Session projections are committed just after the event is emitted.
    await sleep(180)

    // 1) Preferred: the same events the Web UI renders, captured live.
    const captured = turnTexts.get(sessionId)
    let texts = (captured?.final.length ?? 0) > 0
      ? [...captured.final]
      : [...(captured?.chunks ?? [])]
    turnTexts.delete(sessionId)

    // 2) Fallback: replay the committed surface when the live stream gave
    //    nothing (cold session, replacement-only events, or a missed event).
    if (texts.length === 0) {
      let events = []
      try {
        const signal = new AbortController().signal
        const surface = await sessionQuery()?.readSurface?.(sessionId, signal)
        events = surface?.events ?? []
      } catch (error) { warn(`readSurface failed: ${messageOf(error)}`) }
      const from = Math.max(0, turnStartIndex.get(sessionId) ?? 0)
      for (let index = from; index < events.length; index += 1) {
        if (events[index]?.type !== 'assistant/message') continue
        const text = textOfEvent(events[index])
        if (text.length > 0) texts.push(text)
      }
      if (texts.length === 0 && events.length > 0) {
        for (let index = events.length - 1; index >= 0; index -= 1) {
          if (events[index]?.type === 'user/message') break
          const text = textOfEvent(events[index])
          if (text.length > 0) { texts.unshift(text); break }
        }
      }
    }
    turnStartIndex.delete(sessionId)

    const answer = texts.join('\n\n').trim()
    if (answer.length === 0) {
      await publishStatus({ lastOutcome: 'no-text', lastTurnReason: event?.data?.reason?.kind ?? null })
      return
    }
    if (typeof lastUser !== 'string' || lastUser.length === 0) {
      await publishStatus({ lastOutcome: 'no-wechat-user', sessionId })
      return
    }
    try {
      await sendAnswer(answer)
      await publishStatus({ state: 'running', detail: '', lastOutcome: 'mirrored', sessionId, lastMessageAt: Date.now() })
    } catch (error) {
      warn(`sendAnswer failed: ${messageOf(error)}`)
      await publishStatus({ state: 'running', lastOutcome: 'send-failed', detail: messageOf(error) })
    }
  }

  ctx.on('session/event', (session, event) => {
    void onSessionEvent(session, event).catch((error) => warn(`session event: ${messageOf(error)}`))
  }, { global: true })

  /* -------------------------------------------------------------- polling */

  function textOfIncoming(message) {
    for (const item of message?.item_list ?? []) {
      if (item?.type === 1 && typeof item.text_item?.text === 'string') {
        const text = item.text_item.text.trim()
        if (text) return text
      }
      if (item?.type === 3 && typeof item.voice_item?.text === 'string') {
        const text = item.voice_item.text.trim()
        if (text) return text
      }
    }
    return ''
  }

  async function handleMessage(message) {
    // message_type 2 = bot's own outbound message; ignore to avoid echo loops.
    if (message?.message_type === 2) return
    const from = typeof message?.from_user_id === 'string' ? message.from_user_id.trim() : ''
    if (!from) return
    const allowed = allowedUsers()
    if (allowed.length > 0 && !allowed.includes(from)) {
      warn(`ignored message from ${from}: not in allowedUsers`)
      return
    }
    const messageId = String(message?.message_id ?? message?.client_id ?? randomUUID())
    if (seenMessages.has(messageId)) return
    seenMessages.add(messageId)
    if (seenMessages.size > 500) seenMessages.delete(seenMessages.values().next().value)

    const content = await attachmentParts(message)
    if (content.length === 0) return

    // Remember the freshest context token: WeChat requires it on replies.
    if (typeof message?.context_token === 'string' && message.context_token.length > 0) {
      lastContextToken = message.context_token
    }
    lastUser = from

    const sessionId = await currentWebSession()
    lastSessionId = sessionId
    await saveMirror()

    const requestId = `weixin:${from}:${messageId}`
    await deliver(sessionId, content, requestId)
    await publishStatus({
      state: 'running',
      detail: '',
      lastOutcome: 'allowed',
      lastMessageAt: Date.now(),
      lastUser: from,
      sessionId,
    })
  }

  async function start() {
    await loadMirror()
    if (config?.enabled === false) {
      await publishStatus({ state: 'disabled', detail: 'weixin mirror disabled in config' })
      return
    }
    const botToken = await token()
    if (botToken === undefined) {
      await publishStatus({ state: 'idle', detail: `${PUBLIC_TOKEN_REF} is not configured` })
      return
    }
    await publishStatus({ state: 'running', detail: '', user: lastUser ?? '', startupStage: 'polling' })
    stopped = false
    let failures = 0
    while (!stopped) {
      try {
        const response = await getUpdates(POLL_TIMEOUT * 1000)
        failures = 0
        const msgs = Array.isArray(response?.msgs) ? response.msgs : []
        // order by seq / create_time_ms, like dsh-im's orderWeixinMessages
        const orderField = ['seq', 'create_time_ms'].find((f) => msgs.every((m) =>
          (typeof m?.[f] === 'number' && Number.isFinite(m[f])) ||
          (typeof m?.[f] === 'string' && m[f].trim() && Number.isFinite(Number(m[f])))))
        let ordered = msgs.map((message, index) => ({ message, index, order: orderField ? Number(message[orderField]) : 0 }))
        ordered.sort((a, b) => a.order - b.order || a.index - b.index)
        for (const { message } of ordered) {
          try { await handleMessage(message) } catch (error) {
            warn(`message: ${messageOf(error)}`)
            await publishStatus({ lastOutcome: 'message-failed', detail: messageOf(error) })
          }
        }
        if (typeof response?.get_updates_buf === 'string' && response.get_updates_buf) {
          getUpdatesBuf = response.get_updates_buf
        }
        await saveMirror()
        await publishStatus({ state: 'running', lastPollAt: Date.now() })
      } catch (error) {
        failures += 1
        await publishStatus({ state: failures > 3 ? 'error' : 'running', detail: messageOf(error) })
        await sleep(Math.min(30_000, 1000 * failures))
      }
    }
  }

  ctx.effect(() => {
    void start().catch((error) => warn(`start failed: ${messageOf(error)}`))
    return () => { stopped = true }
  }, 'dsh-wx-mirror: runtime')
}
