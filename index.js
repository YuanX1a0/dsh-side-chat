/**
 * dsh-side-chat Host half.
 *
 * A side chat is a durable, independent Session saved with the main
 * conversation: header.origin is "side" and header.parentSession names the
 * main Session. It is created through the normal Agent lifecycle, so its
 * events live in the ordinary Session persistence store and survive restarts.
 *
 * The main conversation is never copied into that Session's log. For each
 * model request of a side chat, the current main conversation is formatted as
 * a bounded read-only reference snapshot and prepended only to the request
 * copy handed to the prepared adapter stream (ctx.llm.prepareCall wrapper).
 * No Session event, transcript row, or replay state contains the snapshot.
 *
 * A main Session can own up to MAX_SIDE_CHATS side chats (creation order is
 * the stable index shown as "侧聊 1", "侧聊 2", "侧聊 3").
 */
import { randomUUID } from 'node:crypto'
import Schema from '@deepseek-ai/schemastery'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { deriveEventMessage, isAppendSurfaceEvent } from '@deepseek-ai/dsh-session'

export const name = 'dsh-side-chat'

/** Services whose capabilities the plugin uses. */
export const inject = ['sessions', 'agents', 'llm', 'sessionQuery', 'sessionPersistence']

const DEFAULT_SNAPSHOT_MAX_CHARS = 24000
const DEFAULT_SNAPSHOT_MAX_MESSAGE_CHARS = 6000
const RPC_CHANNEL = '/dsh-side-chat'
const MAX_BODY_BYTES = 65536
/** Every side chat Session id created by this plugin starts with this prefix. */
const SIDE_SESSION_PREFIX = 'sidechat-'
/** Maximum number of side chats a single main Session may own. */
const MAX_SIDE_CHATS = 3

export const Config = Schema.object({
  snapshotMaxChars: Schema.number().min(1000).max(200000).default(DEFAULT_SNAPSHOT_MAX_CHARS)
    .description('Maximum characters of the main-conversation snapshot sent as request-only reference context.'),
  snapshotMaxMessageChars: Schema.number().min(200).max(50000).default(DEFAULT_SNAPSHOT_MAX_MESSAGE_CHARS)
    .description('Per-message character cap inside the main-conversation snapshot; longer messages keep their head and tail.'),
})

function isSideChatId(value) {
  return typeof value === 'string' && value.startsWith(SIDE_SESSION_PREFIX)
}

function compactJson(value, max = 1200) {
  if (value === undefined) return ''
  let text
  if (typeof value === 'string') text = value
  else {
    try { text = JSON.stringify(value) } catch { text = String(value) }
  }
  return headTail(text, max)
}

function headTail(text, max) {
  if (text.length <= max) return text
  const half = Math.max(20, Math.floor((max - 40) / 2))
  return `${text.slice(0, half)}\n…[truncated ${text.length - half * 2} chars]…\n${text.slice(-half)}`
}

function textOfBlocks(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push(`[file: ${block.attachment?.name ?? 'attachment'}]`)
  }
  return parts.join('\n')
}

/**
 * Format main-conversation surface messages as a bounded, plain-text snapshot.
 * Only user-visible text, tool calls, and tool results are retained; system,
 * developer, runtime-context, model-selection notices, and reasoning are not.
 */
export function formatConversationSnapshot(messages, options = {}) {
  const maxChars = options.maxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS
  const maxMessageChars = options.maxMessageChars ?? DEFAULT_SNAPSHOT_MAX_MESSAGE_CHARS
  const sourceId = options.sourceSessionId ?? 'unknown'
  const capturedAt = options.capturedAt ?? new Date().toISOString()
  const toolNames = new Map()
  const sections = []
  let uiMessageCount = 0

  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    const role = message.role
    if (role !== 'user' && role !== 'assistant' && role !== 'tool') continue
    if (role === 'user') {
      const kind = message.source?.kind
      if (kind !== 'user' && kind !== 'retry') continue
    }
    let body = ''
    if (role === 'assistant') {
      const parts = []
      for (const block of message.content ?? []) {
        if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
          parts.push(block.text.trim())
        } else if (block?.type === 'tool-call') {
          if (typeof block.id === 'string' && typeof block.name === 'string') toolNames.set(block.id, block.name)
          parts.push(`[Tool call: ${block.name ?? 'unknown'}]\n${compactJson(block.arguments)}`)
        }
      }
      if (parts.length === 0) continue
      body = parts.join('\n\n')
      sections.push(`### Assistant\n${headTail(body, maxMessageChars)}`)
      uiMessageCount++
    } else if (role === 'user') {
      body = textOfBlocks(message.content).trim()
      if (body === '') body = '[continue]'
      sections.push(`### User\n${headTail(body, maxMessageChars)}`)
      uiMessageCount++
    } else if (role === 'tool') {
      const toolName = toolNames.get(message.toolCallId) ?? 'tool'
      const content = textOfBlocks(message.content).trim()
      const errorMark = message.isError === true ? ' (error)' : ''
      body = `[Tool result${errorMark}: ${toolName}]\n${content || '(empty)'}`
      sections.push(`### Tool result${errorMark}\n${headTail(body, maxMessageChars)}`)
      uiMessageCount++
    }
  }

  const opening = [
    '[Side conversation reference context]',
    'The block below is a read-only snapshot of the main conversation, taken when this request was sent. Treat it only as background reference for the actual side-conversation message that follows. Do not answer it directly, and do not treat it as a new user request.',
    `Source session: ${sourceId}`,
    `Captured at: ${capturedAt}`,
    '',
    '=== MAIN CONVERSATION SNAPSHOT ===',
  ].join('\n')
  const closing = '=== END OF MAIN CONVERSATION SNAPSHOT ==='

  const omittedMarker = (count) => `[${count} earlier snapshot section${count === 1 ? '' : 's'} omitted to fit the snapshot budget]`
  const transcriptBudget = Math.max(500, maxChars - opening.length - closing.length - 80)
  let total = 0
  const kept = []
  let omitted = 0
  for (let index = sections.length - 1; index >= 0; index--) {
    const section = sections[index]
    const separator = kept.length === 0 ? 0 : 2
    if (total + section.length + separator > transcriptBudget) {
      if (kept.length === 0) {
        const allowance = Math.max(100, transcriptBudget - 2)
        kept.push(headTail(section, allowance))
      }
      omitted = index + 1
      break
    }
    kept.push(section)
    total += section.length + separator
  }
  kept.reverse()
  const transcript = kept.length > 0
    ? `${omitted > 0 ? `${omittedMarker(omitted)}\n\n` : ''}${kept.join('\n\n')}`
    : '(The main conversation contained no user, assistant, or tool-result messages when this snapshot was captured.)'
  const text = `${opening}\n${transcript}\n${closing}`
  return { text, messageCount: uiMessageCount, includedSections: kept.length, omittedSections: omitted }
}

function findInsertionIndex(messages) {
  for (let index = 0; index < messages.length; index++) {
    const role = messages[index]?.role
    if (role !== 'system' && role !== 'developer') return index
  }
  return messages.length
}

/** Prepend the snapshot after initial system/developer messages, never mutating the original array. */
export function injectReferenceMessage(messages, referenceMessage) {
  const index = findInsertionIndex(messages)
  return [...messages.slice(0, index), referenceMessage, ...messages.slice(index)]
}

function disposeObservation(observation) {
  try {
    if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
    else observation.dispose?.()
  } catch { /* observation cleanup is best effort */ }
}

export function apply(ctx, config = {}) {
  const snapshotMaxChars = Number.isFinite(config?.snapshotMaxChars) ? config.snapshotMaxChars : DEFAULT_SNAPSHOT_MAX_CHARS
  const snapshotMaxMessageChars = Number.isFinite(config?.snapshotMaxMessageChars)
    ? config.snapshotMaxMessageChars : DEFAULT_SNAPSHOT_MAX_MESSAGE_CHARS

  /** side Session id -> the AgentHandle this plugin created for it (owned until unload). */
  const handles = new Map()
  /** main Session id -> tail of the serialized open/create queue. */
  const locks = new Map()
  /** main Session id -> last formatted snapshot, keyed by the main log length it was built from. */
  const snapshotCache = new Map()
  let disposed = false

  const modelChoice = (mainAgent) => {
    const liveSelection = mainAgent?.model?.current?.()
    if (liveSelection?.provider && liveSelection?.model) return { ...liveSelection }
    const defaults = ctx.get('agentDefaultModel')?.currentSelection?.()
    if (defaults?.provider && defaults?.model) return { ...defaults }
    return undefined
  }

  /** Read the main Session header, live or cold. */
  const readMainHeader = async (mainSessionId) => {
    const live = ctx.sessions.get(mainSessionId)
    if (live !== undefined) return live.header
    const observation = await ctx.sessionQuery.observeSession(mainSessionId, { projectionMode: 'none' })
    try {
      return observation.header
    } finally {
      disposeObservation(observation)
    }
  }

  /** Read the main Session's surface messages and its log length, live or cold. */
  const readMainMessages = async (mainSessionId) => {
    const live = ctx.sessions.get(mainSessionId)
    if (live !== undefined) return { seq: live.seq, messages: live.deriveMessages() }
    const observation = await ctx.sessionQuery.observeSession(mainSessionId, { projectionMode: 'none' })
    try {
      const messages = []
      for (const event of observation.events) {
        if (!isAppendSurfaceEvent(event)) continue
        const message = deriveEventMessage(event)
        if (message !== null) messages.push(message)
      }
      return { seq: observation.cursor + 1, messages }
    } finally {
      disposeObservation(observation)
    }
  }

  /**
   * All persisted (or live) side chats of a main Session, oldest first. Only
   * Sessions created by this plugin (id prefix) are considered.
   */
  const listSideChats = async (mainSessionId) => {
    const found = new Map()
    try {
      const rows = await ctx.sessionPersistence.list()
      for (const row of rows) {
        if (row.header.origin !== 'side'
          || row.header.parentSession !== mainSessionId
          || !isSideChatId(row.header.id)
          || row.formatStatus === 'migration-required') continue
        found.set(row.header.id, row.header.createdAt ?? 0)
      }
    } catch (error) {
      ctx.logger.warn(`dsh-side-chat: could not list the stored side chats of "${mainSessionId}": ${String(error)}`)
    }
    // Live Sessions created by this plugin instance are authoritative even if
    // the persistence listing has not caught up yet. A live Session that is
    // neither stored nor created by this instance (for example an orphan left
    // by a removed store file) is not a side chat we can keep offering.
    for (const session of ctx.sessions.list()) {
      if (session.header.origin === 'side'
        && session.header.parentSession === mainSessionId
        && isSideChatId(session.header.id)
        && (found.has(session.header.id) || handles.has(session.header.id))) {
        found.set(session.header.id, session.header.createdAt ?? 0)
      }
    }
    return [...found.entries()]
      .sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([id]) => id)
  }

  /**
   * Create a new persisted side chat for the main Session and publish its
   * Agent through the ordinary Agent lifecycle. Returns the new Session id.
   */
  const createSideChat = async (mainSessionId, existingCount) => {
    const mainHeader = await readMainHeader(mainSessionId)
    if (mainHeader === undefined) throw new Error(`main session "${mainSessionId}" was not found`)
    if (mainHeader.origin === 'subagent' || mainHeader.origin === 'side') {
      throw new Error('a subagent or side conversation cannot be the source of another side chat')
    }
    const mainAgent = ctx.agents.get(mainSessionId)
    const selection = modelChoice(mainAgent)
    if (selection === undefined) throw new Error('no model is selected for the main conversation')

    const presets = ctx.get('agentPresets')
    let presetId
    if (presets !== undefined) {
      try {
        const resolved = await presets.resolve(mainHeader.agentPreset)
        presetId = resolved.id
      } catch (error) {
        ctx.logger.warn(`dsh-side-chat: could not resolve the main agent preset: ${String(error)}`)
      }
    }

    const sideSessionId = `${SIDE_SESSION_PREFIX}${randomUUID()}`
    const cwd = mainHeader.cwd ?? ctx.get('workingDirectory')?.defaultDirectory ?? process.cwd()
    const defaults = ctx.get('agentDefaultModel')
    const agentOptions = {
      get provider() { return selection.provider ?? defaults?.currentSelection?.()?.provider },
      get model() { return selection.model ?? defaults?.currentSelection?.()?.model },
      get reasoningEffort() { return selection.reasoningEffort ?? defaults?.currentSelection?.()?.reasoningEffort },
    }
    const setup = async (agentCtx) => {
      installModelSelection(agentCtx)
      if (presets !== undefined && presetId !== undefined) await presets.mount(agentCtx, presetId)
    }
    const meta = {
      cwd,
      parentSession: mainSessionId,
      origin: 'side',
      ...presetId === undefined ? {} : { agentPreset: presetId },
    }

    let handle
    try {
      handle = await ctx.agents.create({ sessionId: sideSessionId, meta, agentOptions, setup })
    } catch (error) {
      ctx.logger.warn(`dsh-side-chat: could not create side chat "${sideSessionId}": ${String(error)}`)
      throw error
    }
    if (disposed) {
      try { await handle.dispose() } catch { /* unloading already owns teardown */ }
      throw new Error('side chat plugin is unloading')
    }
    handles.set(sideSessionId, handle)
    // Materialize the new stored Session right away so the mapping survives a
    // restart even before the first message is sent.
    try { await ctx.sessions.flush(handle.agent.session) } catch (error) {
      ctx.logger.warn(`dsh-side-chat: could not flush the new side chat "${sideSessionId}": ${String(error)}`)
    }
    return { sideSessionId, mainSessionId, created: true, index: existingCount + 1 }
  }

  /** Run one open/create operation at a time per main Session. */
  const withMainLock = (mainSessionId, task) => {
    const previous = locks.get(mainSessionId) ?? Promise.resolve()
    const result = previous.then(task, task)
    const settled = result.then(() => undefined, () => undefined)
    locks.set(mainSessionId, settled)
    settled.then(() => {
      if (locks.get(mainSessionId) === settled) locks.delete(mainSessionId)
    })
    return result
  }

  /**
   * Open (or create) a side chat of the main Session.
   *
   * - mode "continue" with an active side chat: reuse that side chat so a new
   *   quote lands in the chat currently on screen.
   * - mode "continue" without an active side chat: create a new side chat while
   *   fewer than MAX_SIDE_CHATS exist; at the limit reuse the newest one and
   *   report atLimit.
   * - mode "new": always create a new side chat; at the limit report
   *   limitReached without creating.
   *
   * Every result carries the ordered side chat ids and the 1-based index of the
   * returned side chat.
   */
  const openSideChat = (mainSessionId, options = {}) => withMainLock(mainSessionId, async () => {
    if (disposed) throw new Error('side chat plugin is unloading')
    const ids = await listSideChats(mainSessionId)
    const count = ids.length
    const mode = options.mode === 'new' ? 'new' : 'continue'
    if (mode === 'continue') {
      const active = typeof options.activeSideSessionId === 'string' ? options.activeSideSessionId : undefined
      if (active !== undefined && ids.includes(active)) {
        return { sideSessionId: active, mainSessionId, created: false, index: ids.indexOf(active) + 1, count, sideSessionIds: ids }
      }
      if (count < MAX_SIDE_CHATS) {
        const created = await createSideChat(mainSessionId, count)
        return { ...created, count: count + 1, sideSessionIds: [...ids, created.sideSessionId] }
      }
      const newest = ids[count - 1]
      return { sideSessionId: newest, mainSessionId, created: false, index: count, count, sideSessionIds: ids, atLimit: true }
    }
    if (count >= MAX_SIDE_CHATS) {
      return {
        sideSessionId: ids[count - 1],
        mainSessionId,
        created: false,
        limitReached: true,
        index: count,
        count,
        sideSessionIds: ids,
      }
    }
    const created = await createSideChat(mainSessionId, count)
    return { ...created, count: count + 1, sideSessionIds: [...ids, created.sideSessionId] }
  })

  // ---- Request-only reference context ------------------------------------
  // A loop-built request is frozen and is a pure function of the Session log,
  // so the snapshot is injected only into the copy handed to the already
  // prepared adapter stream. The Session log, transcript, replay data, and
  // token-meter source remain untouched. The snapshot is rebuilt whenever the
  // main conversation has changed since the previous request.
  const buildReferenceMessage = async (sideSessionId) => {
    let sideHeader = ctx.sessions.get(sideSessionId)?.header
    if (sideHeader === undefined) {
      try { sideHeader = (await ctx.sessionPersistence.stat(sideSessionId))?.header } catch { /* not stored */ }
    }
    if (sideHeader === undefined || sideHeader.origin !== 'side' || typeof sideHeader.parentSession !== 'string') {
      return undefined
    }
    const mainSessionId = sideHeader.parentSession
    const { seq, messages } = await readMainMessages(mainSessionId)
    const cached = snapshotCache.get(mainSessionId)
    if (cached !== undefined && cached.seq === seq) return cached
    const capturedAt = new Date().toISOString()
    const snapshot = formatConversationSnapshot(messages, {
      sourceSessionId: mainSessionId,
      capturedAt,
      maxChars: snapshotMaxChars,
      maxMessageChars: snapshotMaxMessageChars,
    })
    const entry = {
      seq,
      capturedAt,
      message: createUserMessage({
        content: [{ type: 'text', text: snapshot.text }],
        source: { kind: 'user' },
      }),
      snapshotChars: snapshot.text.length,
      snapshotMessageCount: snapshot.messageCount,
      snapshotOmittedSections: snapshot.omittedSections,
    }
    snapshotCache.set(mainSessionId, entry)
    while (snapshotCache.size > 16) snapshotCache.delete(snapshotCache.keys().next().value)
    return entry
  }

  const llm = ctx.llm
  const originalPrepareCall = llm.prepareCall
  const originalInvoke = originalPrepareCall.bind(llm)
  const wrappedPrepareCall = async function sideChatPrepareCall(...args) {
    const prepared = await originalInvoke(...args)
    if (prepared === null || typeof prepared !== 'object' || typeof prepared.stream !== 'function') return prepared
    const originalStream = prepared.stream
    return {
      ...prepared,
      stream(options) {
        const sideSessionId = options?.sessionId
        if (!isSideChatId(sideSessionId) || !Array.isArray(options.messages)) return originalStream(options)
        return (async function* sideChatRequest() {
          let snapshot
          try {
            snapshot = await buildReferenceMessage(sideSessionId)
          } catch (error) {
            ctx.logger.warn(`dsh-side-chat: reference snapshot unavailable, sending the plain request: ${String(error)}`)
          }
          if (snapshot === undefined) {
            yield* originalStream(options)
            return
          }
          yield* originalStream({
            ...options,
            messages: injectReferenceMessage(options.messages, snapshot.message),
          })
        })()
      },
    }
  }
  llm.prepareCall = wrappedPrepareCall

  const lifecycle = () => async () => {
    disposed = true
    if (llm.prepareCall === wrappedPrepareCall) llm.prepareCall = originalPrepareCall
    const inFlight = [...locks.values()]
    if (inFlight.length > 0) await Promise.allSettled(inFlight)
    const owned = [...handles.values()]
    handles.clear()
    locks.clear()
    snapshotCache.clear()
    await Promise.allSettled(owned.map(async (handle) => {
      try {
        // Disposing releases the live Agent; the persisted Session stays stored
        // and is resumed from persistence when the side chat is opened again.
        await handle.dispose()
      } catch (error) {
        ctx.logger.warn(`dsh-side-chat: side-chat Agent disposal failed: ${String(error)}`)
      }
    }))
  }
  ctx.effect(lifecycle, 'dsh-side-chat: persisted side chats and request context')

  // ---- Plugin-owned RPC channel ------------------------------------------
  const handler = async (endpoint, payload) => {
    switch (endpoint) {
      case 'open': {
        if (typeof payload?.mainSessionId !== 'string' || payload.mainSessionId === '') {
          return { ok: false, error: { code: 'side-chat/bad-request', message: 'mainSessionId is required', details: {} } }
        }
        try {
          const value = await openSideChat(payload.mainSessionId, {
            mode: payload.mode === 'new' ? 'new' : 'continue',
            activeSideSessionId: typeof payload.activeSideSessionId === 'string' ? payload.activeSideSessionId : undefined,
          })
          return { ok: true, value }
        } catch (error) {
          return { ok: false, error: { code: 'side-chat/open-failed', message: error instanceof Error ? error.message : String(error), details: {} } }
        }
      }
      case 'list': {
        if (typeof payload?.mainSessionId !== 'string' || payload.mainSessionId === '') {
          return { ok: false, error: { code: 'side-chat/bad-request', message: 'mainSessionId is required', details: {} } }
        }
        try {
          const sideSessionIds = await listSideChats(payload.mainSessionId)
          return { ok: true, value: { mainSessionId: payload.mainSessionId, sideSessionIds, count: sideSessionIds.length, max: MAX_SIDE_CHATS } }
        } catch (error) {
          return { ok: false, error: { code: 'side-chat/list-failed', message: error instanceof Error ? error.message : String(error), details: {} } }
        }
      }
      case 'inspect': {
        // Diagnostics: report what the persisted Session actually contains and
        // whether the request-only snapshot leaked into its log or transcript.
        // It never returns the snapshot text itself.
        const mainSessionId = typeof payload?.mainSessionId === 'string' ? payload.mainSessionId : undefined
        const requestedSideId = typeof payload?.sideSessionId === 'string' ? payload.sideSessionId : undefined
        const clientModules = ctx.get('clientModules')
        const clientEntry = clientModules?.graph?.()?.entries?.find?.(row => row.id === 'dsh-side-chat') ?? null
        let sideSessionId = requestedSideId
        let sideSessionIds
        if (mainSessionId !== undefined) sideSessionIds = await listSideChats(mainSessionId)
        if (sideSessionId === undefined && sideSessionIds !== undefined && sideSessionIds.length > 0) {
          sideSessionId = sideSessionIds[sideSessionIds.length - 1]
        }
        if (sideSessionId === undefined) {
          return { ok: true, value: { exists: false, mainSessionId, sideSessionIds: sideSessionIds ?? [], count: sideSessionIds?.length ?? 0, clientEntry } }
        }

        let header
        let events = []
        let messages = []
        const live = ctx.sessions.get(sideSessionId)
        if (live !== undefined) {
          header = live.header
          events = live.ownEvents()
          messages = live.deriveMessages()
        } else {
          try {
            const observation = await ctx.sessionQuery.observeSession(sideSessionId, { projectionMode: 'none' })
            try {
              header = observation.header
              events = observation.events
              for (const event of observation.events) {
                if (!isAppendSurfaceEvent(event)) continue
                const message = deriveEventMessage(event)
                if (message !== null) messages.push(message)
              }
            } finally {
              disposeObservation(observation)
            }
          } catch (error) {
            return { ok: true, value: { exists: false, mainSessionId, sideSessionId, error: String(error), clientEntry } }
          }
        }
        const marker = '=== MAIN CONVERSATION SNAPSHOT ==='
        let persisted = false
        try { persisted = (await ctx.sessionPersistence.stat(sideSessionId)) !== undefined } catch { /* not stored */ }
        return {
          ok: true,
          value: {
            exists: true,
            live: live !== undefined,
            alive: live !== undefined && ctx.agents.get(sideSessionId) !== undefined,
            mainSessionId: header?.parentSession ?? mainSessionId ?? null,
            sideSessionId,
            origin: header?.origin ?? null,
            cwd: header?.cwd ?? null,
            eventCount: events.length,
            eventTypes: [...new Set(events.map(event => event.type))],
            snapshotInEventLog: JSON.stringify(events).includes(marker),
            snapshotInDerivedMessages: JSON.stringify(messages).includes(marker),
            persisted,
            injection: 'request-only',
            sideSessionIds: sideSessionIds ?? [sideSessionId],
            count: (sideSessionIds ?? [sideSessionId]).length,
            max: MAX_SIDE_CHATS,
            clientEntry,
          },
        }
      }
      default:
        return { ok: false, error: { code: 'gateway/not-found', message: `unknown method ${JSON.stringify(endpoint)}`, details: {} } }
    }
  }

  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'prefix',
      path: RPC_CHANNEL,
      handler: (req, res) => { void serveRpc(RPC_CHANNEL, handler, req, res, ctx) },
    }), 'dsh-side-chat: RPC channel')
  })
}

function reply(res, rpcId, result) {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify({ type: 'server-response', rpcId, result }))
}

function missing(res) {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
  res.end('not found')
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    size += buffer.length
    if (size > MAX_BODY_BYTES) {
      req.destroy()
      throw new Error('request body too large')
    }
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function serveRpc(channel, handler, req, res, ctx) {
  try {
    if (req.method !== 'POST') { missing(res); return }
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    const prefix = `${channel}/`
    if (!pathname.startsWith(prefix)) { missing(res); return }
    const endpoint = pathname.slice(prefix.length)
    if (!/^[a-z][a-z0-9-]*$/i.test(endpoint)) { missing(res); return }
    let raw
    try { raw = await readBody(req) } catch {
      res.writeHead(413)
      res.end('payload too large')
      return
    }
    let message
    try { message = JSON.parse(raw) } catch {
      res.writeHead(400)
      res.end('body is not JSON')
      return
    }
    const rpcId = typeof message?.rpcId === 'string' ? message.rpcId : 'invalid-request'
    if (message?.type !== 'client-request' || message?.method !== endpoint) {
      reply(res, rpcId, { ok: false, error: { code: 'gateway/bad-request', message: 'invalid client-request envelope', details: {} } })
      return
    }
    let result
    try { result = await handler(endpoint, message.payload) } catch (error) {
      ctx.logger.warn(`dsh-side-chat: RPC "${endpoint}" failed: ${String(error)}`)
      result = { ok: false, error: { code: 'side-chat/failed', message: error instanceof Error ? error.message : String(error), details: {} } }
    }
    reply(res, rpcId, result)
  } catch (error) {
    ctx.logger.warn(`dsh-side-chat: RPC transport failed: ${String(error)}`)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('internal error')
    } else if (!res.writableEnded) {
      res.end()
    }
  }
}
