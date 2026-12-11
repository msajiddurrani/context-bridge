import type { MessageTurn, PlatformId, StoredContext } from "../types"
import { isObjectSafeFromPollution } from "./import-validator"
import {
  buildLocalStateMemory,
  computeConversationStatistics,
  mergeTurnsForSameChat
} from "./local-mode"
import { extractFencedCodeBlocks } from "./official-export-importer"

export interface InterceptedPayloadParseResult {
  success: boolean
  platform: PlatformId
  chatId: string
  chatTitle: string
  turns: MessageTurn[]
  storedContext?: StoredContext
  error?: string
}

/**
 * Parses intercepted network response payloads from ChatGPT or Claude's internal web API.
 * Captures 100% of historical conversation turns instantaneously on page load
 * with zero DOM scrolling and zero network requests.
 */
export function parseInterceptedPayload(
  payload: unknown,
  hintPlatform?: PlatformId,
  hintChatId?: string
): InterceptedPayloadParseResult {
  if (!payload || typeof payload !== "object") {
    return {
      success: false,
      platform: hintPlatform || "chatgpt",
      chatId: hintChatId || "",
      chatTitle: "",
      turns: [],
      error: "Payload is not a valid object"
    }
  }

  if (!isObjectSafeFromPollution(payload)) {
    return {
      success: false,
      platform: hintPlatform || "chatgpt",
      chatId: hintChatId || "",
      chatTitle: "",
      turns: [],
      error: "Security rejection: Payload contains forbidden prototype pollution properties"
    }
  }

  const obj = payload as Record<string, any>

  // 0. Accumulated multi-payload batch for the same chat (e.g. paginated RPC chunks)
  if (Array.isArray(obj.payloads) && obj.payloads.length > 0) {
    let combinedTurns: MessageTurn[] = []
    let resolvedPlatform: PlatformId = hintPlatform || "chatgpt"
    let resolvedChatId = hintChatId || ""
    let resolvedTitle = ""
    const now = Date.now()

    for (const subPayload of obj.payloads) {
      const subRes = parseInterceptedPayload(subPayload, resolvedPlatform, resolvedChatId)
      if (subRes.success && subRes.turns.length > 0) {
        if (resolvedChatId && subRes.chatId && subRes.chatId !== resolvedChatId) {
          continue
        }
        resolvedPlatform = subRes.platform
        if (subRes.chatId && !resolvedChatId) resolvedChatId = subRes.chatId
        if (subRes.chatTitle && !resolvedTitle) resolvedTitle = subRes.chatTitle
        combinedTurns = mergeTurnsForSameChat(combinedTurns, subRes.turns)
      }
    }

    if (combinedTurns.length > 0) {
      combinedTurns = combinedTurns.map((t, idx) => ({ ...t, sequence: idx + 1 }))
      const allCodeBlocks = combinedTurns.flatMap((t) => t.codeBlocks || [])
      const chatTitle = resolvedTitle || `${resolvedPlatform} Conversation`
      const stats = computeConversationStatistics(combinedTurns, allCodeBlocks, "complete")
      const stateMemory = buildLocalStateMemory(combinedTurns, allCodeBlocks, chatTitle, "standard")
      return {
        success: true,
        platform: resolvedPlatform,
        chatId: resolvedChatId,
        chatTitle,
        turns: combinedTurns,
        storedContext: resolvedChatId
          ? {
              id: `${resolvedPlatform}:${resolvedChatId}`,
              sourcePlatform: resolvedPlatform,
              chatId: resolvedChatId,
              chatTitle,
              sourceUrl:
                resolvedPlatform === "gemini"
                  ? `https://gemini.google.com/app/${resolvedChatId}`
                  : resolvedPlatform === "claude"
                    ? `https://claude.ai/chat/${resolvedChatId}`
                    : `https://chatgpt.com/c/${resolvedChatId}`,
              createdAt: now,
              updatedAt: now,
              expiresAt: now + 24 * 60 * 60 * 1000,
              turns: combinedTurns,
              rawCodeBlocks: allCodeBlocks,
              statistics: stats,
              completeness: "complete",
              snapshotVersion: 1,
              isPinned: false,
              contentHash: `${combinedTurns.length}_${resolvedChatId.slice(0, 8)}`,
              stateMemory
            }
          : undefined
      }
    }
  }

  // 1. Detect Gemini batchexecute RPC payload
  if ("rawRpcText" in obj && typeof obj.rawRpcText === "string") {
    return parseGeminiIntercepted(obj.rawRpcText, hintChatId)
  }

  // 1b. Detect Next.js RSC Flight text (ChatGPT initial page payload)
  if ("rawRscText" in obj && typeof obj.rawRscText === "string") {
    const extracted = extractConversationFromNextJsChunk(obj.rawRscText)
    if (extracted) {
      return parseChatGptIntercepted(extracted, hintChatId)
    }
  }

  // 2. Detect ChatGPT payload (has mapping at root or in .conversation / .data)
  if ("mapping" in obj && typeof obj.mapping === "object") {
    return parseChatGptIntercepted(obj, hintChatId)
  }
  if (obj.conversation && typeof obj.conversation === "object" && "mapping" in obj.conversation) {
    return parseChatGptIntercepted(obj.conversation, hintChatId)
  }
  if (obj.data && typeof obj.data === "object" && "mapping" in obj.data) {
    return parseChatGptIntercepted(obj.data, hintChatId)
  }

  // 3. Detect Claude payload (has chat_messages and uuid or name)
  if ("chat_messages" in obj && Array.isArray(obj.chat_messages)) {
    return parseClaudeIntercepted(obj, hintChatId)
  }
  if (obj.conversation && typeof obj.conversation === "object" && Array.isArray(obj.conversation.chat_messages)) {
    return parseClaudeIntercepted(obj.conversation, hintChatId)
  }
  if (obj.data && typeof obj.data === "object" && Array.isArray(obj.data.chat_messages)) {
    return parseClaudeIntercepted(obj.data, hintChatId)
  }

  return {
    success: false,
    platform: hintPlatform || "chatgpt",
    chatId: hintChatId || "",
    chatTitle: "",
    turns: [],
    error: "Unrecognized conversation payload format"
  }
}

/**
 * Parses internal ChatGPT GET /backend-api/conversation/<id> response.
 */
function parseChatGptIntercepted(
  item: Record<string, any>,
  hintChatId?: string
): InterceptedPayloadParseResult {
  const chatId = String(
    item.conversation_id || item.id || hintChatId || ""
  ).trim()
  if (!chatId) {
    return {
      success: false,
      platform: "chatgpt",
      chatId: "",
      chatTitle: "",
      turns: [],
      error: "No chatId found in ChatGPT payload"
    }
  }

  const chatTitle = String(item.title || "ChatGPT Conversation").trim()
  const now = Date.now()
  const createdAt =
    typeof item.create_time === "number"
      ? Math.floor(item.create_time * 1000)
      : now
  const updatedAt =
    typeof item.update_time === "number"
      ? Math.floor(item.update_time * 1000)
      : createdAt

  const mapping = item.mapping
  if (!mapping || typeof mapping !== "object") {
    return {
      success: false,
      platform: "chatgpt",
      chatId,
      chatTitle,
      turns: [],
      error: "No mapping object found in ChatGPT payload"
    }
  }
  const turns: MessageTurn[] = []

  // Traverse DAG mapping:
  // Prefer backward path from current_node if available for the active branch;
  // otherwise forward traversal from root node.
  let pathNodeIds: string[] = []

  if (item.current_node && Object.hasOwn(mapping, item.current_node) && mapping[item.current_node]) {
    let curr: string | null = item.current_node
    const visited = new Set<string>()
    while (curr && Object.hasOwn(mapping, curr) && mapping[curr] && !visited.has(curr)) {
      visited.add(curr)
      pathNodeIds.unshift(curr)
      curr = mapping[curr].parent || null
    }
    // If mapping is flat/disconnected (no parent or children tree pointers anywhere in mapping)
    // and backward walk only saw current_node, fall back to collecting all message nodes.
    if (pathNodeIds.length <= 1 && Object.keys(mapping).length > 1) {
      const hasDagLinks = Object.values(mapping).some((n: any) => {
        if (!n || typeof n !== "object") return false
        const hasParent = typeof n.parent === "string" && n.parent.length > 0 && Object.hasOwn(mapping, n.parent)
        const hasChildren = Array.isArray(n.children) && n.children.length > 0
        return hasParent || hasChildren
      })
      if (!hasDagLinks) {
        pathNodeIds = []
      }
    }
  } else {
    // Find root node
    let currentId: string | null = null
    for (const [key, node] of Object.entries(mapping)) {
      if (node && typeof node === "object") {
        if (!(node as any).parent || !Object.hasOwn(mapping, (node as any).parent) || !mapping[(node as any).parent]) {
          currentId = key
          break
        }
      }
    }
    const visited = new Set<string>()
    while (currentId && Object.hasOwn(mapping, currentId) && mapping[currentId] && !visited.has(currentId)) {
      visited.add(currentId)
      pathNodeIds.push(currentId)
      const node = mapping[currentId]
      const children = Array.isArray(node.children) ? node.children : []
      currentId = children.length > 0 ? children[0] : null
    }
  }

  // Fall back to chronological sorting ONLY if tree walking found nothing
  if (pathNodeIds.length === 0) {
    pathNodeIds = Object.entries(mapping)
      .filter(([_, n]: [string, any]) => n && n.message)
      .sort((a: [string, any], b: [string, any]) => {
        const tA = a[1].message?.create_time || 0
        const tB = b[1].message?.create_time || 0
        return tA - tB
      })
      .map(([id]) => id)
  }

  for (const nodeId of pathNodeIds) {
    const node = mapping[nodeId]
    if (!node || !node.message) continue
    const msg = node.message
    const author = msg.author
    if (!author) continue

    const role = author.role
    if (role !== "user" && role !== "assistant") continue

    const content = msg.content
    if (!content) continue

    let text = ""
    if (Array.isArray(content.parts)) {
      text = content.parts
        .map((p: any) => {
          if (typeof p === "string") return p
          if (p && typeof p === "object") {
            if (typeof p.text === "string") return p.text
            if (typeof p.content === "string") return p.content
          }
          return ""
        })
        .filter(Boolean)
        .join("\n")
        .trim()
    } else if (typeof content.text === "string") {
      text = content.text.trim()
    } else if (typeof content === "string") {
      text = content.trim()
    } else if (typeof msg.text === "string") {
      text = msg.text.trim()
    }

    if (text.length === 0) continue

    const codeBlocks = extractFencedCodeBlocks(text, turns.length)
    turns.push({
      id: msg.id || nodeId,
      role,
      text,
      codeBlocks,
      timestamp:
        typeof msg.create_time === "number"
          ? Math.floor(msg.create_time * 1000)
          : undefined,
      sequence: turns.length + 1,
      chatId,
      captureSource: "network_interception",
      capturedAt: now
    })
  }

  if (turns.length === 0) {
    return {
      success: false,
      platform: "chatgpt",
      chatId,
      chatTitle,
      turns: [],
      error: "No valid user or assistant turns extracted from ChatGPT mapping"
    }
  }

  const allCodeBlocks = turns.flatMap((t) => t.codeBlocks || [])
  const stats = computeConversationStatistics(turns, allCodeBlocks, "complete")
  const stateMemory = buildLocalStateMemory(
    turns,
    allCodeBlocks,
    chatTitle,
    "standard"
  )

  const storedContext: StoredContext = {
    id: `chatgpt:${chatId}`,
    sourcePlatform: "chatgpt",
    chatId,
    chatTitle,
    sourceUrl: `https://chatgpt.com/c/${chatId}`,
    createdAt,
    updatedAt,
    expiresAt: now + 24 * 60 * 60 * 1000,
    turns,
    rawCodeBlocks: allCodeBlocks,
    statistics: stats,
    completeness: "complete",
    snapshotVersion: 1,
    isPinned: false,
    contentHash: `${turns.length}_${chatId.slice(0, 8)}`,
    stateMemory
  }

  return {
    success: true,
    platform: "chatgpt",
    chatId,
    chatTitle,
    turns,
    storedContext
  }
}

/**
 * Parses internal Claude GET /api/organizations/.../chat_conversations/<id> response.
 */
function parseClaudeIntercepted(
  item: Record<string, any>,
  hintChatId?: string
): InterceptedPayloadParseResult {
  const chatId = String(item.uuid || item.id || hintChatId || "").trim()
  if (!chatId) {
    return {
      success: false,
      platform: "claude",
      chatId: "",
      chatTitle: "",
      turns: [],
      error: "No chatId found in Claude payload"
    }
  }

  const chatTitle = String(item.name || "Claude Conversation").trim()
  const now = Date.now()
  const createdAt = item.created_at
    ? new Date(item.created_at).getTime()
    : now
  const updatedAt = item.updated_at
    ? new Date(item.updated_at).getTime()
    : createdAt

  const rawMsgs: any[] = item.chat_messages || []
  let orderedMsgs = rawMsgs

  // If Claude provides an active leaf UUID and parent links, walk the active branch
  // chronologically so rejected/old regenerated branches are excluded.
  if (typeof item.current_leaf_message_uuid === "string" && rawMsgs.length > 0) {
    const byUuid = new Map<string, any>()
    for (const m of rawMsgs) {
      if (m && typeof m === "object" && typeof m.uuid === "string") {
        byUuid.set(m.uuid, m)
      }
    }
    const branch: any[] = []
    const visited = new Set<string>()
    let currId: string | null = item.current_leaf_message_uuid
    while (currId && byUuid.has(currId) && !visited.has(currId)) {
      visited.add(currId)
      const node = byUuid.get(currId)
      branch.unshift(node)
      currId = typeof node.parent_message_uuid === "string" ? node.parent_message_uuid : null
    }
    if (branch.length > 0) {
      orderedMsgs = branch
    }
  }

  const turns: MessageTurn[] = []

  for (const msg of orderedMsgs) {
    if (!msg || typeof msg !== "object") continue
    const rawRole =
      msg.sender === "human"
        ? "user"
        : msg.sender === "assistant"
          ? "assistant"
          : null
    if (!rawRole) continue

    let text = String(msg.text || "").trim()
    const directArtifactBlocks: import("../types").VerbatimCodeBlock[] = []
    const artifactProseSections: string[] = []

    const CODE_ARTIFACT_TYPES = new Set([
      "application/vnd.ant.code",
      "application/vnd.ant.react",
      "text/html",
      "image/svg+xml",
      "application/vnd.ant.mermaid"
    ])
    const CODE_TOOL_NAMES = new Set(["repl", "bash", "code_execution", "python", "javascript"])

    if (Array.isArray(msg.content)) {
      const contentTexts: string[] = []
      let hasToolUse = false
      for (const c of msg.content) {
        if (typeof c === "string") {
          contentTexts.push(c)
        } else if (c && typeof c === "object") {
          if ((!c.type || c.type === "text") && typeof c.text === "string" && c.text.trim()) {
            contentTexts.push(c.text.trim())
          }
          if (c.type === "tool_use" && c.input && typeof c.input === "object") {
            hasToolUse = true
            const toolName = String(c.name || "").toLowerCase()
            const inputType = String(c.input.type || "").toLowerCase()
            const isArtifact = toolName === "artifacts"
            const isMarkdownArtifact = isArtifact && (inputType === "text/markdown" || inputType === "text/plain")
            const isCodeArtifact =
              (isArtifact && !isMarkdownArtifact && (CODE_ARTIFACT_TYPES.has(inputType) || Boolean(c.input.language))) ||
              CODE_TOOL_NAMES.has(toolName)

            const rawContent =
              typeof c.input.content === "string"
                ? c.input.content
                : typeof c.input.code === "string"
                  ? c.input.code
                  : ""

            if (isMarkdownArtifact && rawContent.trim()) {
              const titleLine = c.input.title ? `### ${String(c.input.title).trim()}\n` : ""
              artifactProseSections.push(`${titleLine}${rawContent.trim()}`)
            } else if (isCodeArtifact && rawContent.trim()) {
              const lang = String(c.input.language || (inputType.includes("react") ? "tsx" : inputType === "text/html" ? "html" : "text")).trim()
              const title = typeof c.input.title === "string" ? c.input.title.trim() : undefined
              directArtifactBlocks.push({
                id: `${chatId}-art-${turns.length}-${directArtifactBlocks.length}`,
                language: lang,
                filePath: title,
                code: rawContent.replace(/^\r?\n+|\r?\n+$/g, ""),
                turnIndex: turns.length
              })
            }
          }
        }
      }
      if (contentTexts.length > 0) {
        const joined = contentTexts.join("\n\n").trim()
        if (!text || hasToolUse || joined.length > text.length) {
          text = joined
        }
      }
    }

    if (artifactProseSections.length > 0) {
      text = text ? `${text}\n\n${artifactProseSections.join("\n\n")}` : artifactProseSections.join("\n\n")
    }

    const fencedCodeBlocks = extractFencedCodeBlocks(text, turns.length)
    const codeBlocks = [...fencedCodeBlocks, ...directArtifactBlocks]

    if (text.length === 0 && codeBlocks.length === 0) continue

    turns.push({
      id: msg.uuid || `${chatId}:turn:${turns.length}`,
      role: rawRole,
      text,
      codeBlocks,
      timestamp: msg.created_at
        ? new Date(msg.created_at).getTime()
        : undefined,
      sequence: turns.length + 1,
      chatId,
      captureSource: "network_interception",
      capturedAt: now
    })
  }

  if (turns.length === 0) {
    return {
      success: false,
      platform: "claude",
      chatId,
      chatTitle,
      turns: [],
      error: "No valid user or assistant turns extracted from Claude messages"
    }
  }

  const allCodeBlocks = turns.flatMap((t) => t.codeBlocks || [])
  const stats = computeConversationStatistics(turns, allCodeBlocks, "complete")
  const stateMemory = buildLocalStateMemory(
    turns,
    allCodeBlocks,
    chatTitle,
    "standard"
  )

  const storedContext: StoredContext = {
    id: `claude:${chatId}`,
    sourcePlatform: "claude",
    chatId,
    chatTitle,
    sourceUrl: `https://claude.ai/chat/${chatId}`,
    createdAt,
    updatedAt,
    expiresAt: now + 24 * 60 * 60 * 1000,
    turns,
    rawCodeBlocks: allCodeBlocks,
    statistics: stats,
    completeness: "complete",
    snapshotVersion: 1,
    isPinned: false,
    contentHash: `${turns.length}_${chatId.slice(0, 8)}`,
    stateMemory
  }

  return {
    success: true,
    platform: "claude",
    chatId,
    chatTitle,
    turns,
    storedContext
  }
}

/**
 * Extracts a ChatGPT conversation mapping object from Next.js RSC flight strings
 * or script tag contents.
 */
export function extractConversationFromNextJsChunk(str: string): any | null {
  if (!str || typeof str !== "string") return null

  let searchFrom = 0
  while (searchFrom < str.length) {
    const mapIdx = str.indexOf('"mapping"', searchFrom)
    if (mapIdx === -1) return null
    searchFrom = mapIdx + '"mapping"'.length

    // Find candidate opening braces before this "mapping" occurrence
    const openBraces: number[] = []
    const startSearch = Math.max(0, mapIdx - 50000)
    for (let i = startSearch; i < mapIdx; i++) {
      if (str[i] === "{") openBraces.push(i)
    }

    // Check candidate opening braces from closest backwards
    for (let k = openBraces.length - 1; k >= 0; k--) {
      const start = openBraces[k]
      let depth = 0
      let inString = false
      let escape = false

      for (let j = start; j < str.length; j++) {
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
          if (ch === "{") {
            depth++
          } else if (ch === "}") {
            depth--
            if (depth === 0) {
              const candidate = str.slice(start, j + 1)
              try {
                const parsed = JSON.parse(candidate)
                if (parsed && typeof parsed === "object") {
                  if (parsed.mapping && typeof parsed.mapping === "object") {
                    return parsed
                  }
                  if (parsed.conversation && parsed.conversation.mapping) {
                    return parsed.conversation
                  }
                }
              } catch {
                // Not valid JSON at this boundary, continue
              }
              break
            }
          }
        }
      }
    }
  }

  return null
}

/**
 * Parses internal Gemini batchexecute response text.
 */
function parseGeminiIntercepted(
  rawText: string,
  hintChatId?: string
): InterceptedPayloadParseResult {
  const chatId = (hintChatId || "").trim()
  if (!rawText || !chatId) {
    return {
      success: false,
      platform: "gemini",
      chatId,
      chatTitle: "",
      turns: [],
      error: !chatId ? "No chatId found for Gemini payload" : "Empty Gemini RPC text"
    }
  }

  try {
    let jsonText = rawText.trim()
    if (jsonText.startsWith(")]}'")) {
      jsonText = jsonText.slice(4).trim()
    }

    const turns: MessageTurn[] = []
    const now = Date.now()
    const envelopes: any[] = []
    let hasDirectParsedArray = false

    if (rawText.includes("AF_initDataCallback")) {
      const match =
        rawText.match(/data:\s*(\[[\s\S]*?\])\s*,\s*sideChannel:/) ||
        rawText.match(/data:\s*(\[[\s\S]*?\])\s*\}\s*\);?/)
      if (match && match[1]) {
        try {
          const parsedData = JSON.parse(match[1])
          if (Array.isArray(parsedData)) {
            envelopes.push(parsedData)
            hasDirectParsedArray = true
          }
        } catch {}
      }
    }

    try {
      const parsed = JSON.parse(jsonText)
      if (Array.isArray(parsed)) {
        envelopes.push(...parsed)
      }
    } catch {
      // Chunked format (lines with chunk byte lengths)
      const lines = jsonText.split(/\r?\n/)
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed || /^\d+$/.test(trimmed)) continue
        if (trimmed.startsWith("[[") || trimmed.startsWith("[")) {
          try {
            const parsed = JSON.parse(trimmed)
            if (Array.isArray(parsed)) {
              if (Array.isArray(parsed[0])) {
                envelopes.push(...parsed)
              } else {
                envelopes.push(parsed)
              }
            }
          } catch {}
        }
      }
    }

    const seenTurnIds = new Set<string>()
    for (const env of envelopes) {
      if (Array.isArray(env)) {
        let unpackedString = false
        for (const item of env) {
          if (typeof item === "string" && (item.startsWith("[") || item.startsWith("{"))) {
            try {
              const inner = JSON.parse(item)
              if (Array.isArray(inner)) {
                findGeminiTurnsInArray(inner, turns, chatId, now, seenTurnIds)
                unpackedString = true
              }
            } catch {}
          }
        }
        if (hasDirectParsedArray && !unpackedString) {
          findGeminiTurnsInArray(env, turns, chatId, now, seenTurnIds)
        }
      }
    }

    if (turns.length > 0) {
      const allCodeBlocks = turns.flatMap((t) => t.codeBlocks || [])
      const stats = computeConversationStatistics(turns, allCodeBlocks, "complete")
      const stateMemory = buildLocalStateMemory(
        turns,
        allCodeBlocks,
        "",
        "standard"
      )

      return {
        success: true,
        platform: "gemini",
        chatId,
        chatTitle: "",
        turns,
        storedContext: {
          id: `gemini:${chatId}`,
          sourcePlatform: "gemini",
          chatId,
          chatTitle: "",
          sourceUrl: `https://gemini.google.com/app/${chatId}`,
          createdAt: now,
          updatedAt: now,
          expiresAt: now + 24 * 60 * 60 * 1000,
          turns,
          rawCodeBlocks: allCodeBlocks,
          statistics: stats,
          completeness: "complete",
          snapshotVersion: 1,
          isPinned: false,
          contentHash: `${turns.length}_${chatId.slice(0, 8)}`,
          stateMemory
        }
      }
    }
  } catch {
    // Ignore RPC parse failures
  }

  return {
    success: false,
    platform: "gemini",
    chatId,
    chatTitle: "",
    turns: [],
    error: "No Gemini turns could be extracted from RPC payload"
  }
}

function isGeminiMetadataOrUrl(value: string): boolean {
  const s = value.trim()
  if (!s) return true
  if (/^(?:https?:\/\/|\/\/|data:|blob:)/i.test(s)) return true
  if (/^[a-z]{2}(?:-[a-zA-Z]{2})?$/i.test(s)) return true
  if (/^(?:rc_|r_|c_)[a-zA-Z0-9_-]{3,}$/.test(s)) return true
  return false
}

function isValidGeminiTurnId(id: string): boolean {
  if (!id || id.length < 3 || id.length > 120) return false
  if (/^(?:https?:\/\/|\/\/|data:)/i.test(id)) return false
  if (/^[a-z]{2}(?:-[a-zA-Z]{2})?$/i.test(id)) return false
  return /^(?:rc_|user|model_|turn_)/i.test(id)
}

function findGeminiTurnsInArray(
  arr: any[],
  turns: MessageTurn[],
  chatId: string,
  now: number,
  seenIds: Set<string>
): void {
  for (let i = 0; i < arr.length; i++) {
    const item = arr[i]
    if (!Array.isArray(item)) continue

    let matchedThisTuple = false
    if (
      item.length >= 2 &&
      typeof item[0] === "string" &&
      isValidGeminiTurnId(item[0]) &&
      Array.isArray(item[1]) &&
      typeof item[1][0] === "string"
    ) {
      const text = item[1][0].trim()
      if (!isGeminiMetadataOrUrl(text) && !seenIds.has(item[0])) {
        seenIds.add(item[0])
        const idLower = item[0].toLowerCase()
        const role: "user" | "assistant" =
          idLower.includes("user") || idLower.startsWith("rc_u")
            ? "user"
            : idLower.includes("asst") || idLower.startsWith("rc_a") || idLower.startsWith("rc_cand")
              ? "assistant"
              : i % 2 === 0
                ? "user"
                : "assistant"
        const codeBlocks = extractFencedCodeBlocks(text, turns.length)
        turns.push({
          id: item[0],
          role,
          text,
          codeBlocks,
          sequence: turns.length + 1,
          chatId,
          captureSource: "network_interception",
          capturedAt: now
        })
        matchedThisTuple = true
      }
    } else if (
      item.length >= 2 &&
      typeof item[0] === "string" &&
      isValidGeminiTurnId(item[0]) &&
      typeof item[1] === "string"
    ) {
      const text = item[1].trim()
      if (text.length > 1 && !isGeminiMetadataOrUrl(text) && !seenIds.has(item[0])) {
        seenIds.add(item[0])
        const idLower = item[0].toLowerCase()
        const role: "user" | "assistant" =
          idLower.includes("user") || idLower.startsWith("rc_u")
            ? "user"
            : idLower.includes("asst") || idLower.startsWith("rc_a") || idLower.startsWith("rc_cand")
              ? "assistant"
              : i % 2 === 0
                ? "user"
                : "assistant"
        const codeBlocks = extractFencedCodeBlocks(text, turns.length)
        turns.push({
          id: item[0],
          role,
          text,
          codeBlocks,
          sequence: turns.length + 1,
          chatId,
          captureSource: "network_interception",
          capturedAt: now
        })
        matchedThisTuple = true
      }
    }

    // Always recurse into nested elements (starting from index 2 if tuple already matched, else all items)
    const nestedStart = matchedThisTuple ? 2 : 0
    for (let k = nestedStart; k < item.length; k++) {
      if (Array.isArray(item[k])) {
        findGeminiTurnsInArray(item[k], turns, chatId, now, seenIds)
      }
    }
  }
}
