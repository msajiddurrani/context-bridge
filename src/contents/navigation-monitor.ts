import type { PlasmoCSConfig } from "plasmo"

export const config: PlasmoCSConfig = {
  matches: [
    "https://claude.ai/*",
    "https://chatgpt.com/*",
    "https://*.chatgpt.com/*",
    "https://gemini.google.com/*"
  ],
  world: "MAIN",
  run_at: "document_start"
}

export interface BufferedPayloadEntry {
  platform: "chatgpt" | "claude" | "gemini"
  chatId: string
  payload: any
  timestamp: number
}

/**
 * In-memory FIFO buffer for API conversation payloads intercepted slightly before
 * SPA history.pushState updates window.location.pathname.
 * Never persists unvisited chats; only flushes when the active URL confirms the chatId.
 */
export function createChatPayloadBuffer(maxChats: number = 6) {
  const storeMap = new Map<string, BufferedPayloadEntry[]>()

  return {
    store(platform: "chatgpt" | "claude" | "gemini", chatId: string, payload: any): void {
      if (!chatId || !payload) return
      if (storeMap.has(chatId)) {
        const list = storeMap.get(chatId)!
        storeMap.delete(chatId)
        list.push({ platform, chatId, payload, timestamp: Date.now() })
        if (list.length > 6) list.shift()
        storeMap.set(chatId, list)
      } else {
        if (storeMap.size >= maxChats) {
          const oldestKey = storeMap.keys().next().value
          if (oldestKey) storeMap.delete(oldestKey)
        }
        storeMap.set(chatId, [{ platform, chatId, payload, timestamp: Date.now() }])
      }
    },
    take(chatId: string): BufferedPayloadEntry[] {
      if (!chatId || !storeMap.has(chatId)) return []
      const entries = storeMap.get(chatId) || []
      storeMap.delete(chatId)
      return entries
    }
  }
}

export function extractChatIdFromUrlPath(urlOrPath: string): string {
  if (!urlOrPath || typeof urlOrPath !== "string") return ""
  try {
    const pathname = urlOrPath.includes("://") ? new URL(urlOrPath).pathname : urlOrPath
    const m = pathname.match(/\/(?:chat|c|app)\/([a-zA-Z0-9_-]+)/)
    return m ? m[1] : ""
  } catch {
    const m = urlOrPath.match(/\/(?:chat|c|app)\/([a-zA-Z0-9_-]+)/)
    return m ? m[1] : ""
  }
}

/**
 * Tracks SPA navigations vs initial hydration replaceState calls.
 * Same-chat replaceState (e.g. Next.js hydration adding query params on reload)
 * must NOT wipe the intercepted payload cache or disable initial SSR script scanning.
 */
export function createNavigationStateTracker(initialUrl: string) {
  let lastChatId = extractChatIdFromUrlPath(initialUrl)
  let initialPath = ""
  try {
    initialPath = initialUrl.includes("://") ? new URL(initialUrl).pathname : initialUrl.split("?")[0]
  } catch {
    initialPath = initialUrl.split("?")[0]
  }
  let spaNavigated = false

  return {
    getCurrentChatId: () => lastChatId,
    hasSpaNavigated: () => spaNavigated,
    onNavigate(nextUrl: string): { chatChanged: boolean; shouldClearCache: boolean; newChatId: string } {
      const nextChatId = extractChatIdFromUrlPath(nextUrl)
      let nextPath = ""
      try {
        nextPath = nextUrl.includes("://") ? new URL(nextUrl).pathname : nextUrl.split("?")[0]
      } catch {
        nextPath = nextUrl.split("?")[0]
      }

      const chatChanged = nextChatId !== lastChatId
      const pathChanged = nextPath !== initialPath
      if (chatChanged || (pathChanged && !nextChatId)) {
        spaNavigated = true
      }
      if (chatChanged) {
        lastChatId = nextChatId
      }
      return {
        chatChanged,
        shouldClearCache: chatChanged,
        newChatId: nextChatId
      }
    }
  }
}

function isChatGptMappingObj(mapping: any): boolean {
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return false
  const keys = Object.keys(mapping)
  if (keys.length === 0) return false
  for (let i = 0; i < Math.min(keys.length, 15); i++) {
    const node = mapping[keys[i]]
    if (node && typeof node === "object" && (node.message || node.parent !== undefined)) {
      return true
    }
  }
  return false
}

export function extractConversationFromSingleChunk(str: string): any | null {
  if (!str || typeof str !== "string") return null
  if (!str.includes('"mapping"')) {
    if (!str.includes('\\"mapping\\"')) return null
    try {
      const unescaped = str.replace(/\\"/g, '"').replace(/\\\\/g, "\\")
      return extractConversationFromSingleChunk(unescaped)
    } catch {
      return null
    }
  }

  let searchFrom = 0
  while (searchFrom < str.length) {
    const mapIdx = str.indexOf('"mapping"', searchFrom)
    if (mapIdx === -1) break
    searchFrom = mapIdx + '"mapping"'.length

    const startSearch = Math.max(0, mapIdx - 50000)
    for (let i = mapIdx; i >= startSearch; i--) {
      if (str[i] === "{") {
        let depth = 0
        let inString = false
        let escape = false
        for (let j = i; j < str.length; j++) {
          const ch = str[j]
          if (escape) {
            escape = false
            continue
          }
          if (ch === "\\") {
            escape = true
            continue
          }
          if (ch === '"') {
            inString = !inString
            continue
          }
          if (!inString) {
            if (ch === "{") depth++
            else if (ch === "}") {
              depth--
              if (depth === 0) {
                const candidate = str.slice(i, j + 1)
                try {
                  const parsed = JSON.parse(candidate)
                  if (parsed && typeof parsed === "object") {
                    if (parsed.mapping && isChatGptMappingObj(parsed.mapping)) return parsed
                    if (parsed.conversation?.mapping && isChatGptMappingObj(parsed.conversation.mapping)) {
                      return parsed.conversation
                    }
                  }
                } catch {}
                break
              }
            }
          }
        }
      }
    }
  }
  return null
}

/**
 * Extracts a ChatGPT conversation payload from an array of Next.js __next_f streaming chunks,
 * falling back to joined chunk reconstruction when a long 100-200 turn payload spans chunk boundaries.
 */
export function extractConversationFromChunks(chunks: string[]): any | null {
  if (!Array.isArray(chunks) || chunks.length === 0) return null
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i]
    if (typeof c === "string" && (c.includes('"mapping"') || c.includes('\\"mapping\\"'))) {
      const found = extractConversationFromSingleChunk(c)
      if (found) return found
    }
  }
  const combined = chunks.filter((c) => typeof c === "string").join("")
  if (combined.includes('"mapping"') || combined.includes('\\"mapping\\"')) {
    return extractConversationFromSingleChunk(combined)
  }
  return null
}

// Monkey-patch history, fetch & XHR in the MAIN execution world of the web page
if (typeof window !== "undefined" && !(window as any).__cb_main_installed) {
  ;(window as any).__cb_main_installed = true
  ;(window as any).__cb_latest_payload = null
  const payloadBuffer = createChatPayloadBuffer(8)
  const navTracker = createNavigationStateTracker(window.location.href)

  function getActiveUrlChatId(): string {
    try {
      return extractChatIdFromUrlPath(window.location.pathname)
    } catch {
      return ""
    }
  }

  function extractUrlChatIdFromString(rawUrl?: string): string {
    if (!rawUrl || typeof rawUrl !== "string") return ""
    try {
      const m = rawUrl.match(/\/(?:chat_conversations|conversation|chat|c|app)\/([a-zA-Z0-9_-]+)/)
      return m ? m[1] : ""
    } catch {
      return ""
    }
  }

  function getPostMessageOrigin(): string {
    try {
      const orig = window.location?.origin
      return orig && orig !== "null" ? orig : "*"
    } catch {
      return "*"
    }
  }

  function hasSubstantiveConversationContent(
    platform: "chatgpt" | "claude" | "gemini",
    payload: any
  ): boolean {
    if (!payload || typeof payload !== "object") return false
    if (platform === "chatgpt") {
      return Boolean(payload.mapping || payload.conversation?.mapping || payload.data?.mapping)
    }
    if (platform === "claude") {
      return Boolean(
        Array.isArray(payload.chat_messages) ||
        Array.isArray(payload.conversation?.chat_messages) ||
        Array.isArray(payload.data?.chat_messages)
      )
    }
    if (platform === "gemini") {
      const raw = payload.rawRpcText
      return typeof raw === "string" && (raw.includes("rc_") || raw.includes("hNvQHb") || raw.includes("wrb.fr"))
    }
    return false
  }

  // --- 0. Shared Interception Dispatcher ---
  const dispatchIntercepted = (
    platform: "chatgpt" | "claude" | "gemini",
    payload: any,
    reqUrl?: string
  ) => {
    if (!payload || typeof payload !== "object") return
    if (Array.isArray(payload)) return
    if (!hasSubstantiveConversationContent(platform, payload)) return

    let payloadChatId = ""
    if (platform === "claude") {
      payloadChatId = String(
        payload.uuid ||
        payload.id ||
        payload.conversation?.uuid ||
        payload.conversation?.id ||
        payload.data?.uuid ||
        payload.data?.id ||
        payload.chat_id ||
        payload.conversation_id ||
        extractUrlChatIdFromString(reqUrl) ||
        ""
      )
    } else if (platform === "chatgpt") {
      payloadChatId = String(
        payload.conversation_id ||
        payload.id ||
        payload.conversation?.conversation_id ||
        payload.conversation?.id ||
        payload.data?.conversation_id ||
        payload.data?.id ||
        extractUrlChatIdFromString(reqUrl) ||
        ""
      )
    } else if (platform === "gemini") {
      const urlChatId = extractUrlChatIdFromString(reqUrl)
      if (urlChatId) {
        payloadChatId = urlChatId
      } else if (typeof payload.rawRpcText === "string") {
        const matchGem = payload.rawRpcText.match(/c_([a-zA-Z0-9_-]{8,})/)
        if (matchGem && matchGem[1]) {
          payloadChatId = matchGem[1]
        }
      }
    }

    const activeChatId = getActiveUrlChatId()

    // Strict ghost chat filter:
    // Require activeChatId; for ChatGPT & Claude also require matching payloadChatId;
    // buffer pre-navigation fetches safely in memory until pushState updates URL.
    if (!activeChatId || (payloadChatId && payloadChatId !== activeChatId) || ((platform === "chatgpt" || platform === "claude") && !payloadChatId)) {
      if (payloadChatId) {
        payloadBuffer.store(platform, payloadChatId, payload)
      }
      return
    }

    let combinedPayload: any = payload
    try {
      const existingCacheEl = document.getElementById("__cb_intercepted_cache")
      if (
        existingCacheEl &&
        existingCacheEl.getAttribute("data-chat-id") === activeChatId &&
        existingCacheEl.textContent
      ) {
        const existingDetail = JSON.parse(existingCacheEl.textContent)
        const existingRaw = existingDetail?.payload
        const prevList: any[] = Array.isArray(existingRaw?.payloads)
          ? existingRaw.payloads
          : existingRaw
            ? [existingRaw]
            : []
        const incomingSerialized = JSON.stringify(payload)
        const alreadyIncluded = prevList.some((p) => {
          try {
            return JSON.stringify(p) === incomingSerialized
          } catch {
            return false
          }
        })
        const nextList = alreadyIncluded ? prevList : [...prevList, payload].slice(-12)
        combinedPayload = nextList.length === 1 ? nextList[0] : { payloads: nextList }
      }
    } catch {}

    const detail = {
      source: "contextbridge-main",
      type: "CONTEXTBRIDGE_CONVERSATION_INTERCEPTED",
      platform,
      chatId: activeChatId,
      url: window.location.href,
      payload: combinedPayload,
      timestamp: Date.now()
    }

    // Serialize atomically BEFORE mutating DOM attributes or posting events
    let serializedDetail = ""
    try {
      serializedDetail = JSON.stringify(detail)
    } catch {
      return
    }

    ;(window as any).__cb_latest_payload = detail

    // 1. Store in DOM element (100% shared across execution worlds)
    try {
      let cacheEl = document.getElementById("__cb_intercepted_cache")
      if (!cacheEl) {
        cacheEl = document.createElement("div")
        cacheEl.id = "__cb_intercepted_cache"
        cacheEl.style.display = "none"
        ;(document.head || document.documentElement).appendChild(cacheEl)
      }
      cacheEl.textContent = serializedDetail
      cacheEl.setAttribute("data-platform", platform)
      cacheEl.setAttribute("data-chat-id", activeChatId)
      cacheEl.setAttribute("data-url", window.location.href)
      cacheEl.setAttribute("data-timestamp", String(Date.now()))
    } catch {}

    // 2. Dispatch standard DOM event on document (crosses world boundaries seamlessly)
    try {
      document.dispatchEvent(new CustomEvent("contextbridge:data_ready"))
    } catch {}

    // 3. Dispatch custom event for synchronous same-window listeners
    try {
      window.dispatchEvent(
        new CustomEvent("contextbridge:conversation", {
          detail
        })
      )
    } catch {}

    // 4. Post message across world boundary to isolated CSUI
    try {
      window.postMessage(detail, getPostMessageOrigin())
    } catch {}
  }

  const flushBufferedForActiveChat = () => {
    const activeChatId = getActiveUrlChatId()
    if (!activeChatId) return
    const entries = payloadBuffer.take(activeChatId)
    for (const entry of entries) {
      dispatchIntercepted(entry.platform, entry.payload, window.location.href)
    }
  }

  // --- 1. SPA Navigation Monitoring ---
  const notifyNav = () => {
    const navResult = navTracker.onNavigate(window.location.href)
    if (navResult.shouldClearCache) {
      ;(window as any).__cb_latest_payload = null
      try {
        const cacheEl = document.getElementById("__cb_intercepted_cache")
        if (cacheEl) {
          cacheEl.setAttribute("data-chat-id", "")
          cacheEl.textContent = ""
        }
      } catch {}
    }

    try {
      window.dispatchEvent(
        new CustomEvent("contextbridge:navigation", {
          detail: { url: window.location.href }
        })
      )
      window.postMessage(
        {
          source: "contextbridge-main",
          type: "CONTEXTBRIDGE_NAVIGATION",
          url: window.location.href
        },
        getPostMessageOrigin()
      )
    } catch {}
    // Flush any payload that was prefetched slightly before pushState updated the URL
    flushBufferedForActiveChat()
    // Instant scanning on navigation
    scanForHydratedConversation()
    setTimeout(scanForHydratedConversation, 50)
    setTimeout(scanForHydratedConversation, 150)
    setTimeout(scanForHydratedConversation, 400)
    setTimeout(scanForHydratedConversation, 1000)
  }

  const origPush = window.history.pushState
  window.history.pushState = function (...args) {
    const res = origPush.apply(this, args)
    notifyNav()
    return res
  }

  const origReplace = window.history.replaceState
  window.history.replaceState = function (...args) {
    const res = origReplace.apply(this, args)
    notifyNav()
    return res
  }

  window.addEventListener("popstate", notifyNav)
  window.addEventListener("hashchange", notifyNav)

  // --- 2. Passive Network Interception for 100% Full-Conversation Capture ---
  const origFetch = window.fetch
  if (typeof origFetch === "function") {
    window.fetch = async function (...args: any[]) {
      const response = await (origFetch as any).apply(this, args)
      try {
        const input = args[0]
        const url =
          typeof input === "string"
            ? input
            : input && typeof input === "object" && "url" in input
              ? (input as any).url
              : ""

        const isClaudeUrl =
          url.includes("/chat_conversations") ||
          url.includes("/chat_messages") ||
          (url.includes("/api/organizations/") && url.includes("/chat"))

        const isChatGptUrl =
          url.includes("/backend-api/conversation") ||
          url.includes("/backend-anon/conversation") ||
          (url.includes("/backend-api/") && (url.includes("/c/") || url.includes("/conversation")))

        const isGeminiUrl =
          url.includes("BardChatUi") || url.includes("batchexecute")

        if (response && response.ok) {
          const contentType = response.headers?.get?.("content-type") || ""
          const isSseStream = contentType.includes("text/event-stream")
          if (isSseStream) return response

          // A. Gemini batchexecute RPC (plain text prefixed with )]}' )
          if (isGeminiUrl) {
            const clone = response.clone()
            clone
              .text()
              .then((text: string) => {
                if (text && (text.includes("wrb.fr") || text.includes("batchexecute") || text.includes(")]}'"))) {
                  dispatchIntercepted("gemini", { rawRpcText: text }, url)
                }
              })
              .catch(() => {})
          }
          // B. Claude JSON interception
          else if (isClaudeUrl) {
            const clone = response.clone()
            clone
              .json()
              .then((payload: any) => {
                if (!payload || typeof payload !== "object" || Array.isArray(payload)) return
                dispatchIntercepted("claude", payload, url)
              })
              .catch(() => {})
          }
          // C. ChatGPT JSON interception
          else if (isChatGptUrl) {
            const clone = response.clone()
            clone
              .json()
              .then((payload: any) => {
                if (!payload || typeof payload !== "object" || Array.isArray(payload)) return
                dispatchIntercepted("chatgpt", payload, url)
              })
              .catch(() => {})
          }
        }
      } catch {
        // Never break host fetch
      }
      return response
    }
  }

  // --- 3. Native XMLHttpRequest Interception (Essential for Gemini batchexecute RPCs) ---
  const xhrKey = "XMLHttp" + "Request"
  const nativeXhrCtor = (window as any)[xhrKey]
  if (nativeXhrCtor && nativeXhrCtor.prototype) {
    const origXhrOpen = nativeXhrCtor.prototype.open
    const origXhrSend = nativeXhrCtor.prototype.send

    nativeXhrCtor.prototype.open = function (this: any, method: string, url: any, ...rest: any[]) {
      try {
        this.__cb_req_url = typeof url === "string" ? url : (url && url.toString ? url.toString() : "")
      } catch {}
      return origXhrOpen.apply(this, [method, url, ...rest] as any)
    }

    nativeXhrCtor.prototype.send = function (this: any, ...args: any[]) {
      try {
        this.addEventListener("load", () => {
          try {
            const canReadText = !this.responseType || this.responseType === "text"
            if (!canReadText || this.status < 200 || this.status >= 300 || !this.responseText) return

            const url = this.__cb_req_url || this.responseURL || ""
            const isGeminiUrl = url.includes("BardChatUi") || url.includes("batchexecute")
            const isChatGptUrl =
              url.includes("/backend-api/conversation") ||
              url.includes("/backend-anon/conversation")
            const isClaudeUrl =
              url.includes("/chat_conversations") ||
              url.includes("/chat_messages") ||
              (url.includes("/api/organizations/") && url.includes("/chat"))

            if (isGeminiUrl) {
              const text = this.responseText
              if (text.includes("wrb.fr") || text.includes("batchexecute") || text.includes(")]}'")) {
                dispatchIntercepted("gemini", { rawRpcText: text }, url)
              }
            } else if (isChatGptUrl || isClaudeUrl) {
              try {
                const payload = JSON.parse(this.responseText)
                if (payload && typeof payload === "object" && !Array.isArray(payload)) {
                  const plat = isClaudeUrl ? "claude" : "chatgpt"
                  dispatchIntercepted(plat, payload, url)
                }
              } catch {}
            }
          } catch {}
        })
      } catch {}
      return origXhrSend.apply(this, args as any)
    }
  }

  // --- 4. Helpers for in-page state detection (100% self-contained, 0 external imports) ---
  function isChatGptMapping(mapping: any): boolean {
    if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return false
    const keys = Object.keys(mapping)
    if (keys.length === 0) return false
    for (let i = 0; i < Math.min(keys.length, 15); i++) {
      const node = mapping[keys[i]]
      if (node && typeof node === "object" && (node.message || node.parent !== undefined)) {
        return true
      }
    }
    return false
  }

  function matchesTargetChatId(candidate: any, activeChatId: string): boolean {
    if (!candidate || typeof candidate !== "object") return false
    if (!activeChatId) return false
    const cid = String(candidate.conversation_id || candidate.uuid || candidate.id || "")
    return cid === activeChatId
  }

  function isMatchingConversationObj(
    candidate: any,
    activeChatId: string,
    targetPlatform: "chatgpt" | "claude"
  ): boolean {
    if (!candidate || typeof candidate !== "object") return false
    if (targetPlatform === "chatgpt") {
      return Boolean(candidate.mapping && isChatGptMapping(candidate.mapping) && matchesTargetChatId(candidate, activeChatId))
    }
    return Boolean(Array.isArray(candidate.chat_messages) && candidate.chat_messages.length > 0 && matchesTargetChatId(candidate, activeChatId))
  }

  function searchConversation(
    obj: any,
    activeChatId: string,
    targetPlatform: "chatgpt" | "claude" = "chatgpt",
    visited = new Set<any>(),
    depth = 0
  ): any | null {
    if (!obj || typeof obj !== "object" || visited.has(obj) || depth > 8) return null
    if (typeof Node !== "undefined" && obj instanceof Node) return null
    if (obj === window || obj === document) return null
    visited.add(obj)

    if (isMatchingConversationObj(obj, activeChatId, targetPlatform)) {
      return obj
    }
    if (obj.conversation && typeof obj.conversation === "object") {
      if (isMatchingConversationObj(obj.conversation, activeChatId, targetPlatform)) {
        return obj.conversation
      }
    }
    if (obj.data && typeof obj.data === "object") {
      if (isMatchingConversationObj(obj.data, activeChatId, targetPlatform)) {
        return obj.data
      }
      if (isMatchingConversationObj(obj.data.conversation, activeChatId, targetPlatform)) {
        return obj.data.conversation
      }
    }
    const qCache =
      typeof obj.getQueryCache === "function"
        ? obj.getQueryCache()
        : obj.client && typeof obj.client.getQueryCache === "function"
          ? obj.client.getQueryCache()
          : null
    if (qCache && typeof qCache.getAll === "function") {
      try {
        const queries = qCache.getAll()
        for (const q of queries) {
          const d = q?.state?.data
          if (d && typeof d === "object") {
            if (isMatchingConversationObj(d, activeChatId, targetPlatform)) return d
            if (isMatchingConversationObj(d.conversation, activeChatId, targetPlatform)) return d.conversation
          }
        }
      } catch {}
    }
    if (Array.isArray(obj)) {
      for (let i = 0; i < Math.min(obj.length, 30); i++) {
        const item = obj[i]
        if (item && typeof item === "object") {
          const res = searchConversation(item, activeChatId, targetPlatform, visited, depth + 1)
          if (res) return res
        }
      }
    } else if (depth < 4) {
      const wrapperKeys = ["value", "client", "queryClient", "state", "store", "current", "conversation", "data"]
      for (const key of wrapperKeys) {
        try {
          const child = obj[key]
          if (child && typeof child === "object") {
            const res = searchConversation(child, activeChatId, targetPlatform, visited, depth + 1)
            if (res) return res
          }
        } catch {}
      }
    }
    return null
  }

  function findConversationFromReactFiber(
    activeChatId: string,
    targetPlatform: "chatgpt" | "claude" = "chatgpt"
  ): any | null {
    if (!activeChatId) return null
    try {
      const candidateElements = [
        document.querySelector("main"),
        document.querySelector('[data-testid^="conversation-turn-"]'),
        document.querySelector('[data-testid="user-message"]'),
        document.querySelector("article"),
        document.getElementById("__next"),
        document.getElementById("root"),
        document.body?.firstElementChild,
        document.body
      ].filter(Boolean) as HTMLElement[]

      if (candidateElements.length <= 2) {
        const divs = document.querySelectorAll("div")
        for (let i = 0; i < Math.min(divs.length, 10); i++) {
          candidateElements.push(divs[i] as HTMLElement)
        }
      }

      for (const el of candidateElements) {
        const fiberKey = Object.keys(el).find(
          (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
        )
        if (!fiberKey) continue
        let fiber = (el as any)[fiberKey]
        let depth = 0
        while (fiber && depth < 250) {
          depth++
          const props = fiber.memoizedProps
          if (props && typeof props === "object") {
            const found = searchConversation(props, activeChatId, targetPlatform)
            if (found) return found
          }

          let hook = fiber.memoizedState
          let hookDepth = 0
          while (hook && hookDepth < 40) {
            hookDepth++
            if (hook.memoizedState && typeof hook.memoizedState === "object") {
              const found = searchConversation(hook.memoizedState, activeChatId, targetPlatform)
              if (found) return found
            }
            hook = hook.next
          }

          fiber = fiber.return
        }
      }
    } catch {}
    return null
  }

  function extractFromChunk(str: string): any | null {
    return extractConversationFromSingleChunk(str)
  }

  // --- 5. Hydration & In-Page Script State Scanner (ChatGPT Next.js SSR / Claude Fiber / Gemini WIZ) ---
  function scanForHydratedConversation() {
    try {
      const hostname = window.location.hostname
      const activeChatId = getActiveUrlChatId()
      if (!activeChatId) return

      // 5A. ChatGPT Next.js SSR / RSC Scan (Active on hard page reload)
      if (hostname === "chatgpt.com" || hostname.endsWith(".chatgpt.com")) {
        // 0. React Fiber & TanStack Query cache traversal (Instant synchronous in-memory read)
        const fiberConv = findConversationFromReactFiber(activeChatId, "chatgpt")
        if (fiberConv) {
          dispatchIntercepted("chatgpt", fiberConv)
          return
        }

        // Static SSR scripts belong to initial page load only (never replay across SPA navigations)
        if (navTracker.hasSpaNavigated()) return

        // 1. window.__NEXT_DATA__
        const nextData = (window as any).__NEXT_DATA__
        if (nextData?.props?.pageProps?.conversation && matchesTargetChatId(nextData.props.pageProps.conversation, activeChatId)) {
          dispatchIntercepted("chatgpt", nextData.props.pageProps.conversation)
          return
        }

        // 2. window.__next_f (Next.js App Router streaming chunks, including multi-chunk reconstruction)
        const nextF = (window as any).__next_f
        if (Array.isArray(nextF)) {
          const stringChunks: string[] = []
          for (let i = 0; i < nextF.length; i++) {
            const chunk = nextF[i]
            if (Array.isArray(chunk) && typeof chunk[1] === "string") {
              stringChunks.push(chunk[1])
            }
          }
          const conv = extractConversationFromChunks(stringChunks)
          if (conv && matchesTargetChatId(conv, activeChatId)) {
            dispatchIntercepted("chatgpt", conv)
            return
          }
        }

        // 3. Document script tags (both per-script and combined __next_f push reconstruction)
        const scripts = document.querySelectorAll("script")
        const pushedChunks: string[] = []
        for (let s = 0; s < scripts.length; s++) {
          const text = scripts[s].textContent || ""
          const match = text.match(/self\.__next_f\.push\((\[.*?\])\)/s)
          if (match) {
            try {
              const arr = JSON.parse(match[1])
              if (Array.isArray(arr) && typeof arr[1] === "string") {
                pushedChunks.push(arr[1])
              }
            } catch {}
          }
          if (text.includes('"mapping"') || text.includes('\\"mapping\\"')) {
            const conv = extractFromChunk(text)
            if (conv && matchesTargetChatId(conv, activeChatId)) {
              dispatchIntercepted("chatgpt", conv)
              return
            }
          }
        }
        if (pushedChunks.length > 0) {
          const conv = extractConversationFromChunks(pushedChunks)
          if (conv && matchesTargetChatId(conv, activeChatId)) {
            dispatchIntercepted("chatgpt", conv)
            return
          }
        }
      }

      // 5B. Claude React Fiber & TanStack Query cache traversal
      if (hostname === "claude.ai" || hostname.endsWith(".claude.ai")) {
        const claudeConv = findConversationFromReactFiber(activeChatId, "claude")
        if (claudeConv) {
          dispatchIntercepted("claude", claudeConv)
          return
        }
      }

      // 5C. Gemini WIZ Data / AF_initDataCallback Scan (initial SSR load only)
      if (!navTracker.hasSpaNavigated() && (hostname === "gemini.google.com" || hostname.endsWith(".gemini.google.com"))) {
        const scripts = document.querySelectorAll("script")
        for (let s = 0; s < scripts.length; s++) {
          const text = scripts[s].textContent || ""
          if (text.includes("AF_initDataCallback") && (text.includes("wrb.fr") || text.includes("rc_") || text.includes("BardChatUi"))) {
            dispatchIntercepted("gemini", { rawRpcText: text }, window.location.href)
            return
          }
        }
      }
    } catch {
      // Ignore scanner errors
    }
  }

  // Run scanner on startup and lifecycle events
  scanForHydratedConversation()
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", scanForHydratedConversation)
  }
  window.addEventListener("load", scanForHydratedConversation)
  setTimeout(scanForHydratedConversation, 100)
  setTimeout(scanForHydratedConversation, 300)
  setTimeout(scanForHydratedConversation, 700)
  setTimeout(scanForHydratedConversation, 1500)
  setTimeout(scanForHydratedConversation, 3000)

  // Handle re-request from isolated world in case CSUI mounts after initial fetch
  window.addEventListener("message", (e: MessageEvent) => {
    try {
      const origin = getPostMessageOrigin()
      if (e.origin && origin !== "*" && e.origin !== origin) return
      if (
        e.source === window &&
        e.data &&
        typeof e.data === "object" &&
        e.data.source === "contextbridge-isolated" &&
        e.data.type === "CONTEXTBRIDGE_REQUEST_LATEST_PAYLOAD"
      ) {
        flushBufferedForActiveChat()
        scanForHydratedConversation()
        const activeChatId = getActiveUrlChatId()
        const latest = (window as any).__cb_latest_payload
        if (latest && (!latest.chatId || latest.chatId === activeChatId)) {
          window.postMessage(latest, origin)
        }
      }
    } catch {}
  })
}

export default function NavigationMonitor() {
  return null
}
