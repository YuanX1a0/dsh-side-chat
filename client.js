window.__ModuleLoader__.load({
  id: 'dsh-side-chat',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useEffect, useState, useSyncExternalStore } = React

    const SIDE_KIND = 'dsh-side-chat'
    const SIDE_ID = 'dsh-side-chat'
    const NS = 'dshSideChat'
    const CHANNEL = '/dsh-side-chat'
    // Every side chat Session id starts with this prefix. The Host uses it to
    // recognize side chats when a persisted Session is resumed after a restart.
    const SIDE_SESSION_PREFIX = 'sidechat-'
    // A main Session may own at most this many side chats.
    const MAX_SIDE_CHATS = 3
    // A resource address (not a transient content key) so the right-sidebar
    // layout restores the tab when the main Session is opened again.
    const ADDRESS_PREFIX = 'dsh-resource://dsh-side-chat/session/'
    const ADDRESS_PATTERN = 'dsh-resource://dsh-side-chat/**'
    // The page address the right-sidebar guide card opens; its body creates a
    // new side chat and replaces itself with that chat's resource tab.
    const PAGE_ADDRESS = 'sidebar://dsh-side-chat'
    const STYLE_ATTR = 'data-dsh-side-chat-style'
    const EMPTY_IDS = []

    const zh = {
      'selection.action': '侧聊',
      'selection.opening': '打开中…',
      'selection.aria': '在右侧栏打开侧聊，并引用所选内容',
      'tab.title': '侧聊',
      'tab.titleIndexed': '侧聊 {index}',
      'bar.chatsAria': '当前主会话的侧聊',
      'bar.new': '＋ 新侧聊',
      'bar.newTitle': '新建侧聊（最多 3 个）',
      'guide.title': '新建侧聊',
      'guide.description': '在右侧栏打开一个侧聊（最多 3 个）',
      'page.loading': '正在创建侧聊…',
      'page.limit': '最多 3 个侧聊，已达上限。打开一个已有的侧聊：',
      'page.error': '无法创建侧聊，请重试。',
      'page.retry': '重试',
      'loading': '正在打开侧聊…',
      'error.open': '无法打开侧聊，请关闭此标签后重试。',
      'error.missing': '侧聊会话信息缺失，请关闭此标签后重试。',
      'toast.openFailed': '侧聊打开失败，请稍后重试。',
      'toast.insertFailed': '引用未能放入侧聊输入框，请重试。',
      'toast.limit': '最多 3 个侧聊，已达上限。',
      'toast.limitContinue': '已有 3 个侧聊，已打开最近的一个。',
      'placeholder': '基于所选内容继续追问…',
    }
    const en = {
      'selection.action': 'Side chat',
      'selection.opening': 'Opening…',
      'selection.aria': 'Open a side chat in the right sidebar with the selected text quoted',
      'tab.title': 'Side chat',
      'tab.titleIndexed': 'Side chat {index}',
      'bar.chatsAria': 'Side chats of this conversation',
      'bar.new': '+ New side chat',
      'bar.newTitle': 'New side chat (up to 3)',
      'guide.title': 'New side chat',
      'guide.description': 'Open a side chat in the right sidebar (up to 3)',
      'page.loading': 'Creating side chat…',
      'page.limit': 'You can have at most 3 side chats. Open an existing one:',
      'page.error': 'Could not create a side chat. Try again.',
      'page.retry': 'Retry',
      'loading': 'Opening side chat…',
      'error.open': 'Could not open the side chat. Close this tab and try again.',
      'error.missing': 'The side-chat session information is missing. Close this tab and try again.',
      'toast.openFailed': 'Could not open the side chat. Try again in a moment.',
      'toast.insertFailed': 'The quote could not be placed in the side-chat composer. Try again.',
      'toast.limit': 'You can have at most 3 side chats.',
      'toast.limitContinue': 'You already have 3 side chats; opened the most recent one.',
      'placeholder': 'Ask about the selected text…',
    }

    /** tab occurrence key -> last inserted quote nonce; survives tab body unmounts. */
    const seenQuotes = new Map()
    /** main Session id -> ordered side chat Session ids (oldest first). */
    const sideChatLists = new Map()
    const sideChatListListeners = new Set()
    let quoteCounter = 0
    let rpcCounter = 0

    function setSideChatList(mainSessionId, ids) {
      if (typeof mainSessionId !== 'string' || !Array.isArray(ids)) return
      const next = ids.filter(id => typeof id === 'string')
      const previous = sideChatLists.get(mainSessionId)
      if (previous !== undefined && previous.length === next.length && previous.every((id, index) => id === next[index])) return
      sideChatLists.set(mainSessionId, next)
      for (const listener of sideChatListListeners) listener()
    }
    function subscribeSideChatLists(listener) {
      sideChatListListeners.add(listener)
      return () => { sideChatListListeners.delete(listener) }
    }
    function useSideChatList(mainSessionId) {
      return useSyncExternalStore(
        subscribeSideChatLists,
        () => (typeof mainSessionId === 'string' ? sideChatLists.get(mainSessionId) ?? EMPTY_IDS : EMPTY_IDS),
        () => EMPTY_IDS,
      )
    }
    function applyOpenResult(value) {
      if (value !== null && typeof value === 'object' && Array.isArray(value.sideSessionIds)) {
        setSideChatList(value.mainSessionId, value.sideSessionIds)
      }
    }

    // ---- tiny plugin-local toast store ------------------------------------
    let toast = null
    let toastTimer
    const toastListeners = new Set()
    function publishToast(next) {
      toast = next
      for (const listener of toastListeners) listener()
    }
    function showToast(message) {
      if (toastTimer !== undefined) clearTimeout(toastTimer)
      publishToast({ id: ++quoteCounter, message })
      toastTimer = setTimeout(() => {
        toastTimer = undefined
        publishToast(null)
      }, 5000)
    }
    function subscribeToast(listener) {
      toastListeners.add(listener)
      return () => { toastListeners.delete(listener) }
    }
    function useToast() {
      return useSyncExternalStore(subscribeToast, () => toast, () => null)
    }
    function SideChatToasts({ t }) {
      const current = useToast()
      if (current === null) return null
      return h('div', { className: 'dsh-side-chat-toast', role: 'alert', 'data-dsh-side-chat-toast': '' }, current.message)
    }

    function SideChatPlaceholder({ t }) {
      return h('span', { 'data-dsh-side-chat-placeholder': '' }, t('placeholder'))
    }

    /** Guide-card glyph: a speech bubble with a plus, drawn in currentColor. */
    function SideChatGuideIcon({ size = 22, className }) {
      return h('svg', {
        viewBox: '0 0 36 36', width: size, height: size, fill: 'none', 'aria-hidden': true, className,
      },
        h('path', {
          d: 'M8 8h20a4 4 0 0 1 4 4v10a4 4 0 0 1-4 4H16.5l-5 4v-4H8a4 4 0 0 1-4-4V12a4 4 0 0 1 4-4Z',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M18 12.5v7M14.5 16h7',
          stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round',
        }))
    }

    function isSideSession(sessionId) {
      return typeof sessionId === 'string' && sessionId.startsWith(SIDE_SESSION_PREFIX)
    }

    function sideChatAddress(sideSessionId, mainSessionId) {
      const query = new URLSearchParams()
      if (typeof mainSessionId === 'string' && mainSessionId !== '') query.set('parent', mainSessionId)
      const search = query.toString()
      return `${ADDRESS_PREFIX}${encodeURIComponent(sideSessionId)}${search === '' ? '' : `?${search}`}`
    }

    function parseSideChatAddress(value) {
      let url
      try { url = new URL(value) } catch { return undefined }
      if (url.protocol !== 'dsh-resource:' || url.hostname.toLowerCase() !== 'dsh-side-chat') return undefined
      const parts = url.pathname.split('/').filter(Boolean)
      if (parts.length !== 2 || parts[0] !== 'session') return undefined
      let sideSessionId
      try { sideSessionId = decodeURIComponent(parts[1]) } catch { return undefined }
      if (!isSideSession(sideSessionId)) return undefined
      const parent = url.searchParams.get('parent') ?? undefined
      return { sideSessionId, mainSessionId: parent }
    }

    // ---- RPC to the plugin's own Host channel -----------------------------
    async function callHost(method, payload, { timeoutMs = 30000 } = {}) {
      const rpcId = `dsh-side-chat-${++rpcCounter}`
      let response
      const controller = typeof AbortController === 'function' ? new AbortController() : undefined
      const timer = controller === undefined ? undefined : setTimeout(() => controller.abort(), timeoutMs)
      try {
        response = await fetch(`${CHANNEL}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ type: 'client-request', rpcId, method, payload }),
          ...controller === undefined ? {} : { signal: controller.signal },
        })
      } catch (error) {
        if (controller?.signal.aborted === true) throw new Error(`Host request "${method}" timed out`)
        throw new Error(error instanceof Error ? error.message : String(error))
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
      if (!response.ok) throw new Error(`Host returned HTTP ${response.status}`)
      let envelope
      try { envelope = await response.json() } catch { throw new Error('Host returned a non-JSON response') }
      if (envelope?.type !== 'server-response' || envelope?.rpcId !== rpcId) {
        throw new Error('Host returned an unexpected response envelope')
      }
      if (envelope.result?.ok !== true) {
        throw new Error(envelope.result?.error?.message ?? 'The Host refused the request')
      }
      return envelope.result.value
    }

    // ---- Native selection pill entry ---------------------------------------
    function SideChatSelectionAction({
      sessionId, useSessions, readText, clearSelection, dismiss, openSideChatFromSelection, t,
    }) {
      const summary = useSessions(state => state.byId[sessionId])
      const origin = summary?.origin
      const hidden = origin === 'side' || origin === 'subagent' || isSideSession(sessionId)
      const [busy, setBusy] = useState(false)
      if (hidden) return null

      const onClick = async () => {
        if (busy) return
        const text = readText()
        if (text === null) { dismiss(); return }
        if (text.trim() === '') { dismiss(); return }
        setBusy(true)
        try {
          await openSideChatFromSelection(sessionId, text)
          clearSelection()
          dismiss()
        } catch (error) {
          console.warn('[dsh-side-chat] opening the side chat failed:', error)
          showToast(t('toast.openFailed'))
          setBusy(false)
        }
      }

      return h('button', {
        type: 'button',
        className: 'dsh-side-chat-selection-action',
        'aria-label': t('selection.aria'),
        'data-dsh-side-chat-action': '',
        disabled: busy,
        onPointerDown: (event) => { event.preventDefault() },
        onClick,
      }, busy ? t('selection.opening') : t('selection.action'))
    }

    // ---- Side-chat switcher bar (top of each side-chat tab) ----------------
    function SideChatBar({ mainId, currentSideSessionId, sideChatApi, t }) {
      const ids = useSideChatList(mainId)
      useEffect(() => {
        if (typeof mainId === 'string') void sideChatApi.refreshList(mainId)
      }, [mainId, sideChatApi])
      if (typeof mainId !== 'string') return null
      const count = ids.length
      const atLimit = count >= MAX_SIDE_CHATS
      const create = () => {
        if (atLimit) { showToast(t('toast.limit')); return }
        void sideChatApi.createNewSideChat(mainId).catch((error) => {
          console.warn('[dsh-side-chat] creating a side chat failed:', error)
          showToast(t('toast.openFailed'))
        })
      }
      return h('div', { className: 'dsh-side-chat-bar', 'data-dsh-side-chat-bar': '' },
        ids.length === 0 ? null : h('div', {
          className: 'dsh-side-chat-chips', role: 'group', 'aria-label': t('bar.chatsAria'),
        }, ids.map((id, index) => {
          const current = id === currentSideSessionId
          return h('button', {
            key: id,
            type: 'button',
            className: `dsh-side-chat-chip${current ? ' dsh-side-chat-chip-active' : ''}`,
            'data-dsh-side-chat-chip': '',
            'aria-current': current ? 'page' : undefined,
            disabled: current,
            onClick: () => { if (!current) sideChatApi.switchSideChat(mainId, id) },
          }, t('tab.titleIndexed', { index: index + 1 }))
        })),
        h('button', {
          type: 'button',
          className: 'dsh-side-chat-new',
          'data-dsh-side-chat-new': '',
          disabled: atLimit,
          title: atLimit ? t('toast.limit') : t('bar.newTitle'),
          'aria-label': t('bar.newTitle'),
          onClick: create,
        }, t('bar.new')))
    }

    // ---- Right-sidebar tab body --------------------------------------------
    function LoadingState({ t, error }) {
      return h('div', { className: 'dsh-side-chat-state', role: error ? 'alert' : 'status' },
        error === 'missing' ? t('error.missing') : error ? t('error.open') : h(React.Fragment, null,
          h('span', { className: 'dsh-side-chat-spinner', 'aria-hidden': true }),
          t('loading')))
    }

    // ---- Guide card target: create a side chat, then show it -----------------
    function SideChatCreator({ mainId, tab, sideChatApi, t }) {
      const [phase, setPhase] = useState('creating')
      const [existing, setExisting] = useState(EMPTY_IDS)
      const [attempt, setAttempt] = useState(0)
      useEffect(() => {
        if (typeof mainId !== 'string' || mainId === '') { setPhase('error'); return undefined }
        let cancelled = false
        setPhase('creating')
        void sideChatApi.createFromGuide(mainId, tab).then((value) => {
          if (cancelled) return
          if (value?.limitReached === true) {
            setExisting(Array.isArray(value.sideSessionIds) ? value.sideSessionIds : EMPTY_IDS)
            setPhase('limit')
          }
        }, (error) => {
          if (cancelled) return
          console.warn('[dsh-side-chat] creating a side chat from the guide failed:', error)
          setPhase('error')
        })
        return () => { cancelled = true }
      }, [mainId, tab, sideChatApi, attempt])

      if (phase === 'creating') {
        return h('div', { className: 'dsh-side-chat-page', role: 'status', 'data-dsh-side-chat-page': 'creating' },
          h('span', { className: 'dsh-side-chat-spinner', 'aria-hidden': true }),
          h('span', null, t('page.loading')))
      }
      if (phase === 'limit') {
        return h('div', { className: 'dsh-side-chat-page', role: 'status', 'data-dsh-side-chat-page': 'limit' },
          h('div', { className: 'dsh-side-chat-page-text' }, t('page.limit')),
          h('div', { className: 'dsh-side-chat-chips' }, existing.map((id, index) => h('button', {
            key: id,
            type: 'button',
            className: 'dsh-side-chat-chip',
            'data-dsh-side-chat-chip': '',
            onClick: () => { sideChatApi.openSideChat(mainId, id, tab) },
          }, t('tab.titleIndexed', { index: index + 1 })))))
      }
      return h('div', { className: 'dsh-side-chat-page', role: 'alert', 'data-dsh-side-chat-page': 'error' },
        h('div', { className: 'dsh-side-chat-page-text' }, t('page.error')),
        h('button', {
          type: 'button', className: 'dsh-side-chat-chip', onClick: () => setAttempt(value => value + 1),
        }, t('page.retry')))
    }

    function SideChatTab({
      useTabInfo, SessionProvider, renderSlot, sideChatApi, t, sessionId,
    }) {
      const info = useTabInfo()
      const { tab } = info
      const parsed = parseSideChatAddress(tab.contentId) ?? parseSideChatAddress(tab.navigation.address)
      const isPage = parsed === undefined
        && (tab.contentId === PAGE_ADDRESS || tab.navigation.address === PAGE_ADDRESS)
      const sideSessionId = parsed?.sideSessionId
      const mainId = parsed?.mainSessionId ?? (isPage ? sessionId : undefined)
      const params = tab.navigation.params && typeof tab.navigation.params === 'object' ? tab.navigation.params : {}
      const quote = params.quote && typeof params.quote === 'object' ? params.quote : undefined
      const [reference, setReference] = useState(null)
      const [error, setError] = useState(null)

      // Retain the persisted side Session exactly while this tab occurrence
      // lives. The conversation facet is the same one the main Conversation
      // holds, which is what makes the native transcript, tool rows, timings
      // and usage run. After a restart the Host resumes the stored Session.
      useEffect(() => {
        if (sideSessionId === undefined) { if (!isPage) setError('missing'); return undefined }
        let active = true
        let ref
        try {
          ref = sideChatApi.sessions.retain(sideSessionId, {
            source: 'dshSideChat',
            facets: { conversation: true },
            signal: tab.signal,
          })
        } catch (cause) {
          console.warn('[dsh-side-chat] side-session retain failed:', cause)
          setError('open')
          return undefined
        }
        ref.ready.then(() => {
          if (!active) return
          setReference(ref)
        }, (cause) => {
          if (!active) return
          console.warn('[dsh-side-chat] side-session open failed:', cause)
          setError('open')
          try { ref.release() } catch { /* already released */ }
        })
        return () => {
          active = false
          try { ref.release() } catch { /* already released */ }
        }
      }, [sideSessionId, isPage, tab.signal, sideChatApi])

      // Deliver each selection into the native composer as an atomic quote.
      // Quotes are queued in the draft and only become part of the next sent
      // user message; the native codec serializes them as Markdown blockquotes.
      useEffect(() => {
        if (reference === null || quote === undefined) return undefined
        if (typeof quote.text !== 'string' || quote.text.trim() === '') return undefined
        const stateKey = `${sideSessionId}:${tab.id}`
        const nonce = String(quote.nonce ?? tab.navigation.revision)
        if (seenQuotes.get(stateKey) === nonce) return undefined
        let cancelled = false
        let retryTimer
        let attempts = 0
        const insert = () => {
          if (cancelled) return
          try {
            const input = sideChatApi.conversation.input.for(reference.binding.ctx)
            if (input.insertQuote(quote.text)) {
              seenQuotes.set(stateKey, nonce)
              return
            }
          } catch (cause) {
            if (attempts >= 3) {
              seenQuotes.set(stateKey, nonce)
              showToast(t('toast.insertFailed'))
              return
            }
          }
          attempts += 1
          if (attempts > 4) {
            seenQuotes.set(stateKey, nonce)
            showToast(t('toast.insertFailed'))
            return
          }
          retryTimer = setTimeout(insert, 80)
        }
        insert()
        return () => {
          cancelled = true
          if (retryTimer !== undefined) clearTimeout(retryTimer)
        }
      }, [reference, quote, sideSessionId, tab.id, tab.navigation.revision, sideChatApi, t])

      let content
      if (isPage) content = h(SideChatCreator, { mainId, tab, sideChatApi, t })
      else if (error !== null) content = h(LoadingState, { t, error })
      else if (!sideSessionId) content = h(LoadingState, { t, error: 'missing' })
      else if (reference === null) content = h(LoadingState, { t })
      else content = h(SessionProvider, { session: reference }, renderSlot('dsh-side-chat.conversation', {}))

      return h('div', {
        className: 'dsh-side-chat-root',
        'data-dsh-side-chat': '',
        'data-dsh-side-chat-session': sideSessionId ?? '',
      },
        isPage ? null : h(SideChatBar, { mainId, currentSideSessionId: sideSessionId, sideChatApi, t }),
        h('div', { className: 'dsh-side-chat-body' }, content))
    }

    function FixedChatConversationView(props) {
      return h(React.Fragment, null, props.renderSlot('conversation.session', { view: 'chat' }))
    }

    /** Live chip text: "侧聊 1", "侧聊 2", "侧聊 3" in creation order. */
    function SideChatTabTitle({ useTabInfo, t }) {
      const { tab } = useTabInfo()
      const parsed = parseSideChatAddress(tab.contentId) ?? parseSideChatAddress(tab.navigation.address)
      const ids = useSideChatList(parsed?.mainSessionId)
      const index = parsed === undefined ? -1 : ids.indexOf(parsed.sideSessionId)
      return h(React.Fragment, null, index >= 0 ? t('tab.titleIndexed', { index: index + 1 }) : t('tab.title'))
    }

    function ConversationSlotPanel({ sessionId, useSession, renderFactorySlot, openWorkspace }) {
      const session = useSession(snapshot => snapshot)
      // A side chat always opens directly on the native docked composer. It
      // must not enter the blank Hero phase: a side Session is deliberately
      // absent from the sidebar catalog and therefore has no Workspace chip
      // that could unlock the Hero composer.
      const phase = session.openState === 'loading' ? 'settling' : 'active'
      return renderFactorySlot('conversation.content', {
        variant: 'embedded',
        phase,
        hero: false,
        onWorkspaceSelected: openWorkspace,
      }, {
        slots: { views: FixedChatConversationView },
      })
    }

    // ---- Styles (only host theme tokens; cleaned up on plugin unload) -----
    const cssText = `
.dsh-side-chat-root {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.dsh-side-chat-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  min-width: 0;
}
.dsh-side-chat-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex-wrap: wrap;
}
.dsh-side-chat-chip,
.dsh-side-chat-new {
  padding: 3px 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-xs-13);
  line-height: 1.5;
  white-space: nowrap;
  cursor: pointer;
}
.dsh-side-chat-chip-active {
  background: var(--dsw-alias-bg-layer-2);
  border-color: var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  opacity: 1;
  cursor: default;
}
.dsh-side-chat-new {
  margin-left: auto;
  color: var(--dsw-alias-label-primary);
}
.dsh-side-chat-chip:disabled:not(.dsh-side-chat-chip-active),
.dsh-side-chat-new:disabled {
  opacity: 0.45;
  cursor: default;
}
.dsh-side-chat-chip:focus-visible,
.dsh-side-chat-new:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary);
  outline-offset: 1px;
}
@media (hover: hover) {
  .dsh-side-chat-chip:not(:disabled):hover,
  .dsh-side-chat-new:not(:disabled):hover {
    background: var(--dsw-alias-button-floating-hover);
    color: var(--dsw-alias-label-primary);
  }
}
.dsh-side-chat-body {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
.dsh-side-chat-body > * {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}
.dsh-side-chat-page {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  width: 100%;
  box-sizing: border-box;
  padding: 24px;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-sm-14);
  line-height: 1.5;
  text-align: center;
}
.dsh-side-chat-page[role="alert"] { color: var(--dsw-alias-state-error-primary); }
.dsh-side-chat-page-text { max-width: 320px; overflow-wrap: anywhere; }
.dsh-side-chat-state {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  width: 100%;
  padding: 24px;
  box-sizing: border-box;
  color: var(--dsw-alias-label-secondary);
  font: var(--dsw-font-sm-14);
  line-height: 1.5;
  text-align: center;
}
.dsh-side-chat-state[role="alert"] { color: var(--dsw-alias-state-error-primary); }
.dsh-side-chat-spinner {
  width: 14px;
  height: 14px;
  flex: none;
  border: 2px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-label-secondary);
  border-radius: 999px;
  animation: dsh-side-chat-spin 0.8s linear infinite;
}
@keyframes dsh-side-chat-spin { to { transform: rotate(360deg); } }
.dsh-side-chat-selection-action {
  padding: 5px 10px;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-xs-13);
  white-space: nowrap;
  cursor: pointer;
}
.dsh-side-chat-selection-action:disabled { opacity: 0.6; cursor: default; }
.dsh-side-chat-selection-action:focus-visible { background: var(--dsw-alias-button-floating-hover); }
@media (hover: hover) {
  .dsh-side-chat-selection-action:hover:not(:disabled) { background: var(--dsw-alias-button-floating-hover); }
}
.dsh-side-chat-toast {
  position: fixed;
  left: 50%;
  bottom: 24px;
  transform: translateX(-50%);
  z-index: 60;
  max-width: min(480px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: 8px 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-elevation-panel);
  font: var(--dsw-font-sm-14);
  line-height: 1.45;
  overflow-wrap: anywhere;
}
@media (prefers-reduced-motion: reduce) {
  .dsh-side-chat-spinner { animation: none; }
}
`

    function injectStyle() {
      if (typeof document === 'undefined') return () => {}
      const existing = document.querySelector(`style[${STYLE_ATTR}]`)
      if (existing !== null) existing.remove()
      const style = document.createElement('style')
      style.setAttribute(STYLE_ATTR, '')
      style.textContent = cssText
      document.head.appendChild(style)
      return () => { style.remove() }
    }

    const inject = [
      'sessions', 'slots', 'locale', 'sidebarRight', 'sidebarRightTabs', 'conversation', 'uiWorkspace',
    ]

    function apply(ctx) {
      // Only zh/en carry translations; other built-in locales intentionally fall
      // back to English rather than leaking raw namespace keys.
      ctx.effect(() => ctx.locale.register(NS, {
        zh, en, ja: en, es: en, fr: en, de: en, ru: en, pt: en,
      }), 'dsh-side-chat: dictionaries')
      ctx.effect(injectStyle, 'dsh-side-chat: styles')
      const t = ctx.locale.bind(NS)

      const listRetryTimers = new Set()
      const refreshList = async (mainSessionId) => {
        try {
          const value = await callHost('list', { mainSessionId })
          if (Array.isArray(value?.sideSessionIds)) setSideChatList(mainSessionId, value.sideSessionIds)
        } catch (error) {
          console.warn('[dsh-side-chat] could not load the side chat list:', error)
          // The Host may still be reloading (for example right after a plugin
          // update); retry once shortly so the switcher fills in by itself.
          if (!sideChatLists.has(mainSessionId)) {
            const timer = setTimeout(() => {
              listRetryTimers.delete(timer)
              if (!sideChatLists.has(mainSessionId)) void refreshList(mainSessionId)
            }, 1500)
            listRetryTimers.add(timer)
          }
        }
      }

      const sideChatApi = {
        sessions: ctx.sessions,
        conversation: ctx.conversation,
        isSideSession,
        refreshList,
        /** Open an existing side chat, replacing the calling page tab when there is one. */
        openSideChat: (mainSessionId, sideSessionId, tab) => {
          const address = sideChatAddress(sideSessionId, mainSessionId)
          if (tab !== undefined && typeof tab.actions?.openResource === 'function') {
            tab.actions.openResource(address, { replaceTab: true })
          } else {
            ctx.sidebarRight.openResource(address, { kind: SIDE_KIND })
          }
        },
        /** Guide-card target: create a new side chat and replace the page tab with it. */
        createFromGuide: async (mainSessionId, tab) => {
          const value = await callHost('open', { mainSessionId, mode: 'new' })
          applyOpenResult(value)
          if (value?.limitReached === true) return value
          if (typeof value?.sideSessionId !== 'string') throw new Error('Host did not return a side session')
          tab.actions.openResource(sideChatAddress(value.sideSessionId, mainSessionId), { replaceTab: true })
          return value
        },
        switchSideChat: (mainSessionId, sideSessionId) => {
          ctx.sidebarRight.openResource(sideChatAddress(sideSessionId, mainSessionId), { kind: SIDE_KIND })
        },
        createNewSideChat: async (mainSessionId) => {
          const value = await callHost('open', { mainSessionId, mode: 'new' })
          applyOpenResult(value)
          if (value?.limitReached === true) { showToast(t('toast.limit')); return }
          if (typeof value?.sideSessionId !== 'string') throw new Error('Host did not return a side session')
          ctx.sidebarRight.openResource(sideChatAddress(value.sideSessionId, mainSessionId), { kind: SIDE_KIND })
        },
        openSideChatFromSelection: async (mainSessionId, text) => {
          // Continue the side chat currently on screen when there is one;
          // otherwise add a new side chat while fewer than three exist.
          let activeSideSessionId
          try {
            const active = ctx.sidebarRight.active()
            if (ctx.sidebarRight.isExpanded() && active !== undefined && active.kind === SIDE_KIND) {
              const parsed = parseSideChatAddress(active.contentId)
              if (parsed !== undefined && (parsed.mainSessionId === undefined || parsed.mainSessionId === mainSessionId)) {
                activeSideSessionId = parsed.sideSessionId
              }
            }
          } catch { /* fall back to the Host's choice */ }
          const value = await callHost('open', {
            mainSessionId,
            mode: 'continue',
            ...activeSideSessionId === undefined ? {} : { activeSideSessionId },
          })
          applyOpenResult(value)
          if (typeof value?.sideSessionId !== 'string') throw new Error('Host did not return a side session')
          if (value.atLimit === true) showToast(t('toast.limitContinue'))
          ctx.sidebarRight.openResource(sideChatAddress(value.sideSessionId, mainSessionId), {
            kind: SIDE_KIND,
            params: { quote: { text, nonce: ++quoteCounter } },
          })
        },
      }

      ctx.effect(() => ctx.sidebarRightTabs.register({
        id: SIDE_ID,
        kind: SIDE_KIND,
        patterns: [ADDRESS_PATTERN],
        priority: 'extension',
        canOpen: address => parseSideChatAddress(address) !== undefined,
        title: (address) => {
          const parsed = parseSideChatAddress(address)
          if (parsed === undefined) return t('tab.title')
          const ids = parsed.mainSessionId === undefined ? undefined : sideChatLists.get(parsed.mainSessionId)
          const index = ids === undefined ? -1 : ids.indexOf(parsed.sideSessionId)
          return index >= 0 ? t('tab.titleIndexed', { index: index + 1 }) : t('tab.title')
        },
        guide: [{
          id: 'new',
          order: 40,
          title: () => t('guide.title'),
          description: () => t('guide.description'),
          icon: SideChatGuideIcon,
        }],
      }), 'dsh-side-chat: right-sidebar tab type')

      const chatInjected = {
        openWorkspace: (workspaceId, adopt) => ctx.uiWorkspace.openWorkspace(workspaceId, adopt),
      }

      ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: SIDE_ID,
        locale: NS,
        inject: () => ({ sideChatApi }),
        children: {
          'dsh-side-chat.conversation': { kind: 'single', scope: 'session', inject: chatInjected },
        },
      }, SideChatTab))

      ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: SIDE_ID,
        locale: NS,
      }, SideChatTabTitle))

      ctx.slots.inject('dsh-side-chat.conversation', () => ctx.slots.register({
        name: 'dsh-side-chat.conversation',
      }, ConversationSlotPanel))

      ctx.slots.inject('conversation.chat.selection-actions', () => ctx.slots.register({
        name: 'conversation.chat.selection-actions',
        id: 'dsh-side-chat',
        order: 20,
        locale: NS,
        inject: () => ({ openSideChatFromSelection: sideChatApi.openSideChatFromSelection }),
      }, SideChatSelectionAction))

      ctx.slots.inject('conversation.input.placeholder', () => ctx.slots.register({
        name: 'conversation.input.placeholder',
        priority: 20,
        select: owner => isSideSession(owner.sessionId) ? { side: true } : null,
        locale: NS,
      }, SideChatPlaceholder))

      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-side-chat-toast',
        order: 1000,
        locale: NS,
      }, SideChatToasts))

      // No close handler: the side chats are saved with the main Session.
      // Closing a tab only releases the view; the Host keeps the persisted
      // Sessions, their history, and the browser drafts for the next open.
      ctx.effect(() => () => {
        for (const timer of listRetryTimers) clearTimeout(timer)
        listRetryTimers.clear()
        seenQuotes.clear()
        sideChatLists.clear()
        sideChatListListeners.clear()
        if (toastTimer !== undefined) clearTimeout(toastTimer)
        toastTimer = undefined
        publishToast(null)
      }, 'dsh-side-chat: client state')
    }

    return { inject, apply }
  },
})
