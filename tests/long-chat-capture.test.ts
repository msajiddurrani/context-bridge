import { describe, expect, it } from "vitest"
import { JSDOM } from "jsdom"
import { ChatGPTAdapter } from "../src/adapters/chatgpt"
import { ClaudeAdapter } from "../src/adapters/claude"
import { handleAutoSave } from "../src/background"
import { clearAllData, getStoredContexts } from "../src/utils/storage-manager"
import { mergeTurnsForSameChat } from "../src/utils/local-mode"
import { extractConversationFromNextJsChunk, parseInterceptedPayload } from "../src/utils/network-interceptor"
import * as instantCapture from "../src/utils/instant-capture"
import * as navMonitor from "../src/contents/navigation-monitor"
import type { MessageTurn } from "../src/types"

describe("Long Chat Full-History Capture Regressions (Pre-Fix Failing -> Post-Fix Passing)", () => {
  it("prepends earlier non-overlapping turns chronologically when scrolling up in a virtualized chat", () => {
    const bottomWindow: MessageTurn[] = Array.from({ length: 10 }, (_, i) => ({
      id: `turn-${40 + i}`,
      role: (40 + i) % 2 === 0 ? "user" : "assistant",
      text: `Message ${40 + i}`,
      codeBlocks: [],
      timestamp: 1000 + (40 + i) * 100,
      chatId: "c-long-1"
    }))

    const earlierScrolledWindow: MessageTurn[] = Array.from({ length: 10 }, (_, i) => ({
      id: `turn-${10 + i}`,
      role: (10 + i) % 2 === 0 ? "user" : "assistant",
      text: `Message ${10 + i}`,
      codeBlocks: [],
      timestamp: 1000 + (10 + i) * 100,
      chatId: "c-long-1"
    }))

    // Pass prepend hint or rely on timestamps when scrolling upward
    const merged = (mergeTurnsForSameChat as any)(
      bottomWindow,
      earlierScrolledWindow,
      "prepend"
    ) as MessageTurn[]

    expect(merged).toHaveLength(20)
    // Earlier window (10..19) MUST come BEFORE bottom window (40..49)
    expect(merged[0].id).toBe("turn-10")
    expect(merged[9].id).toBe("turn-19")
    expect(merged[10].id).toBe("turn-40")
    expect(merged[19].id).toBe("turn-49")
  })

  it("captures an entire 60-turn virtualized long chat via scroll sweep when network interception missed", async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <body>
          <main>
            <div id="scroller" style="overflow-y: auto; height: 500px;"></div>
            <div id="prompt-textarea" contenteditable="true"></div>
          </main>
        </body>
      </html>`,
      { url: "https://chatgpt.com/c/c-virt-60" }
    )
    const doc = dom.window.document
    const scroller = doc.getElementById("scroller") as HTMLElement

    // Total 60 messages; virtualizer only mounts ~12 messages at a time around current scrollTop!
    const allMessages = Array.from({ length: 60 }, (_, i) => ({
      id: `virt-msg-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Long chat turn number ${i}`
    }))

    let currentScrollTop = 2500
    Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true })
    Object.defineProperty(scroller, "scrollHeight", { value: 3000, configurable: true })

    const renderWindow = (top: number) => {
      // Map scrollTop [0..2500] to window of 12 messages out of 60
      const ratio = Math.max(0, Math.min(1, top / 2500))
      const start = Math.floor(ratio * (allMessages.length - 12))
      const slice = allMessages.slice(start, start + 12)
      scroller.innerHTML = slice
        .map(
          (m) => `
          <article data-testid="conversation-turn-${m.id}" data-message-id="${m.id}" data-chatgpt-search-conversation-id="c-virt-60">
            <div data-message-author-role="${m.role}">${m.text}</div>
          </article>
        `
        )
        .join("")
    }

    Object.defineProperty(scroller, "scrollTop", {
      get: () => currentScrollTop,
      set: (val: number) => {
        currentScrollTop = Math.max(0, Math.min(2500, val))
        renderWindow(currentScrollTop)
      },
      configurable: true
    })

    // Start at bottom (scrollTop = 2500 -> only turns 48..59 mounted!)
    renderWindow(2500)

    const adapter = new ChatGPTAdapter()
    // Prove baseline synchronous DOM-only capture misses earlier 48 turns:
    expect(adapter.getMessages(doc)).toHaveLength(12)

    // Scroll sweep helper must exist and capture all 60 turns cleanly, then restore scrollTop!
    const sweepFn = (instantCapture as any).captureFullHistoryWithScrollSweep
    expect(typeof sweepFn).toBe("function")

    const progressUpdates: Array<{ count: number; pct: number; phase: string }> = []
    let scrollEventsDispatched = 0
    scroller.addEventListener("scroll", () => {
      scrollEventsDispatched++
    })

    const result = await sweepFn({
      adapter,
      doc,
      chatId: "c-virt-60",
      chatTitle: "Virtualized 60-Turn Chat",
      sourceUrl: "https://chatgpt.com/c/c-virt-60",
      stepDelayMs: 5,
      onProgress: (count: number, pct?: number, phase?: string) => {
        progressUpdates.push({ count, pct: pct || 0, phase: phase || "" })
      }
    })

    expect(result.success).toBe(true)
    expect(result.turns).toHaveLength(60)
    expect(result.turns[0].text).toBe("Long chat turn number 0")
    expect(result.turns[59].text).toBe("Long chat turn number 59")
    expect(result.completeness).toBe("complete")
    expect(scrollEventsDispatched).toBeGreaterThan(2)
    expect(progressUpdates.length).toBeGreaterThan(2)
    expect(progressUpdates[0].pct).toBeGreaterThanOrEqual(8)
    expect(progressUpdates[progressUpdates.length - 1].pct).toBe(99)
    expect(progressUpdates[progressUpdates.length - 1].phase).toBe("finalizing")
    // Must restore user's original scroll position!
    expect(scroller.scrollTop).toBe(2500)
  }, 15000)

  it("accumulates multiple intercepted payloads for the same chat without overwriting earlier chunks", () => {
    const chunk1 = {
      platform: "gemini",
      rawRpcText: `)]}'\n[["wrb.fr","hNvQHb","[[\\\"rc_u1\\\",[\\\"Turn 1 question\\\"]],[\\\"rc_a1\\\",[\\\"Turn 1 answer\\\"]]]",null,null,null,"generic"]]`
    }
    const chunk2 = {
      platform: "gemini",
      rawRpcText: `)]}'\n[["wrb.fr","hNvQHb","[[\\\"rc_u2\\\",[\\\"Turn 2 question\\\"]],[\\\"rc_a2\\\",[\\\"Turn 2 answer\\\"]]]",null,null,null,"generic"]]`
    }

    const result = parseInterceptedPayload(
      { payloads: [chunk1, chunk2] },
      "gemini",
      "gem-multi-chunk"
    )

    expect(result.success).toBe(true)
    expect(result.turns).toHaveLength(4)
    expect(result.turns[0].text).toBe("Turn 1 question")
    expect(result.turns[3].text).toBe("Turn 2 answer")
  })

  it("extracts Claude active leaf branch only and preserves tool_use Artifact code blocks", () => {
    const claudeTreePayload = {
      uuid: "claude-tree-1",
      name: "Artifact Refactor",
      current_leaf_message_uuid: "msg-active-2",
      chat_messages: [
        {
          uuid: "msg-1",
          parent_message_uuid: null,
          sender: "human",
          text: "Build a TypeScript parser"
        },
        {
          uuid: "msg-abandoned-branch",
          parent_message_uuid: "msg-1",
          sender: "assistant",
          text: "Old rejected draft response"
        },
        {
          uuid: "msg-active-2",
          parent_message_uuid: "msg-1",
          sender: "assistant",
          text: "",
          content: [
            { type: "text", text: "Here is the updated parser:" },
            {
              type: "tool_use",
              name: "artifacts",
              input: {
                id: "parser-ts",
                type: "application/vnd.ant.code",
                language: "typescript",
                title: "parser.ts",
                content: "export function parse(s: string) { return s.trim() }"
              }
            }
          ]
        }
      ]
    }

    const result = parseInterceptedPayload(claudeTreePayload, "claude", "claude-tree-1")
    expect(result.success).toBe(true)
    expect(result.turns).toHaveLength(2)
    expect(result.turns.some((t) => t.text.includes("Old rejected draft"))).toBe(false)
    expect(result.turns[1].codeBlocks).toHaveLength(1)
    expect(result.turns[1].codeBlocks![0].code).toContain("export function parse")
  })

  it("buffers pre-navigation fetched chat payloads so SPA URL race does not drop full history", () => {
    const createBufferFn = (navMonitor as any).createChatPayloadBuffer
    expect(typeof createBufferFn).toBe("function")

    const buffer = createBufferFn(5)
    const fullChatPayload = {
      conversation_id: "chat-race-123",
      title: "Race Condition Chat",
      mapping: {}
    }

    // Fetch resolves BEFORE URL changes (URL is still '/')
    buffer.store("chatgpt", "chat-race-123", fullChatPayload)

    // Unvisited chat is not flushed
    expect(buffer.take("wrong-chat")).toEqual([])

    // Moment pushState updates URL to /c/chat-race-123, buffered payload is flushed!
    const flushed = buffer.take("chat-race-123")
    expect(flushed).toHaveLength(1)
    expect(flushed[0].payload.conversation_id).toBe("chat-race-123")
  })

  it("QA Defect 1.1: findScrollableChatContainer ignores <pre>/<textarea> and picks the actual root thread scroller", () => {
    const dom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <body>
          <div id="thread-scroller" class="overflow-y-auto" style="overflow-y: auto; height: 600px;">
            <div data-testid="user-message">Show me a big code block</div>
            <div data-testid="assistant-message">
              <pre id="code-scroller" style="overflow-y: auto; max-height: 200px;">line1\nline2</pre>
            </div>
            <textarea id="prompt-box" style="overflow-y: auto; height: 100px;"></textarea>
          </div>
        </body>
      </html>`,
      { url: "https://claude.ai/chat/claude-scroll-1" }
    )
    const doc = dom.window.document
    const threadScroller = doc.getElementById("thread-scroller") as HTMLElement
    const codeScroller = doc.getElementById("code-scroller") as HTMLElement
    const promptBox = doc.getElementById("prompt-box") as HTMLElement

    Object.defineProperty(threadScroller, "clientHeight", { value: 600, configurable: true })
    Object.defineProperty(threadScroller, "scrollHeight", { value: 4000, configurable: true })
    Object.defineProperty(codeScroller, "clientHeight", { value: 200, configurable: true })
    Object.defineProperty(codeScroller, "scrollHeight", { value: 800, configurable: true })
    Object.defineProperty(promptBox, "clientHeight", { value: 100, configurable: true })
    Object.defineProperty(promptBox, "scrollHeight", { value: 300, configurable: true })

    const adapter = new ClaudeAdapter()
    const picked = instantCapture.findScrollableChatContainer(adapter, doc)
    expect(picked?.id).toBe("thread-scroller")
  })

  it("QA Defect 4.1 & 4.3: preserves distinct short identical messages by server ID and keeps bridge chronology intact", () => {
    const t4: MessageTurn = { id: "msg-4", role: "user", text: "yes", codeBlocks: [], chatId: "c1" }
    const t5: MessageTurn = { id: "msg-5", role: "assistant", text: "Turn 5", codeBlocks: [], chatId: "c1" }
    const t30: MessageTurn = { id: "msg-30", role: "user", text: "Turn 30", codeBlocks: [], chatId: "c1" }
    const t42: MessageTurn = { id: "msg-42", role: "user", text: "yes", codeBlocks: [], chatId: "c1" }

    // Disjoint window [t30, t42] and [t4, t5] share identical text "yes" with DIFFERENT server IDs:
    // Must NOT falsely overlap t4 onto t42!
    const withEarlierPrepend = mergeTurnsForSameChat([t30, t42], [t4, t5], "prepend")
    expect(withEarlierPrepend.map((t) => t.id)).toEqual(["msg-4", "msg-5", "msg-30", "msg-42"])

    // Bridging window [t25, t30] overlapping at t30 MUST insert t25 between t5 and t30 (NOT before t4!):
    const t25: MessageTurn = { id: "msg-25", role: "assistant", text: "Turn 25", codeBlocks: [], chatId: "c1" }
    const bridged = mergeTurnsForSameChat(withEarlierPrepend, [t25, t30])
    expect(bridged.map((t) => t.id)).toEqual(["msg-4", "msg-5", "msg-25", "msg-30", "msg-42"])
  })

  it("QA Defect 3A: ChatGPT current_node active branch is NOT overwritten when abandoned edits exist", () => {
    const payloadWithEdits = {
      conversation_id: "gpt-branch-1",
      title: "Branch Test",
      current_node: "active-2",
      mapping: {
        root: { id: "root", parent: null, children: ["u1"] },
        u1: {
          id: "u1",
          parent: "root",
          children: ["old-a1", "active-1"],
          message: { id: "m-u1", author: { role: "user" }, create_time: 100, content: { parts: ["Hello"] } }
        },
        "old-a1": {
          id: "old-a1",
          parent: "u1",
          children: ["old-u2"],
          message: { id: "m-old-a1", author: { role: "assistant" }, create_time: 110, content: { parts: ["Abandoned reply"] } }
        },
        "old-u2": {
          id: "old-u2",
          parent: "old-a1",
          children: ["old-a2"],
          message: { id: "m-old-u2", author: { role: "user" }, create_time: 120, content: { parts: ["Abandoned follow-up"] } }
        },
        "old-a2": {
          id: "old-a2",
          parent: "old-u2",
          children: [],
          message: { id: "m-old-a2", author: { role: "assistant" }, create_time: 130, content: { parts: ["Abandoned final"] } }
        },
        "active-1": {
          id: "active-1",
          parent: "u1",
          children: ["active-2"],
          message: { id: "m-act-1", author: { role: "assistant" }, create_time: 200, content: { parts: ["Active reply"] } }
        },
        "active-2": {
          id: "active-2",
          parent: "active-1",
          children: [],
          message: { id: "m-act-2", author: { role: "user" }, create_time: 210, content: { parts: ["Active follow-up"] } }
        }
      }
    }

    const res = parseInterceptedPayload(payloadWithEdits, "chatgpt", "gpt-branch-1")
    expect(res.success).toBe(true)
    expect(res.turns.map((t) => t.text)).toEqual(["Hello", "Active reply", "Active follow-up"])
    expect(res.turns.some((t) => t.text.includes("Abandoned"))).toBe(false)
  })

  it("QA Defect 3B: Claude keeps post-tool text with non-empty msg.text and does NOT treat markdown artifacts as code blocks", () => {
    const payload = {
      uuid: "claude-art-doc",
      name: "Docs & Code",
      chat_messages: [
        {
          uuid: "m1",
          sender: "human",
          text: "Write a design doc and Python script"
        },
        {
          uuid: "m2",
          sender: "assistant",
          text: "Intro text.",
          content: [
            { type: "text", text: "Intro text." },
            {
              type: "tool_use",
              name: "artifacts",
              input: {
                type: "text/markdown",
                title: "Design Doc",
                content: "# System Design\nOverview details here."
              }
            },
            { type: "text", text: "Post-artifact explanation." },
            {
              type: "tool_use",
              name: "artifacts",
              input: {
                type: "application/vnd.ant.code",
                language: "python",
                title: "script.py",
                content: "def run():\n    return 42"
              }
            }
          ]
        }
      ]
    }

    const res = parseInterceptedPayload(payload, "claude", "claude-art-doc")
    expect(res.success).toBe(true)
    expect(res.turns[1].text).toContain("Post-artifact explanation.")
    expect(res.turns[1].text).toContain("# System Design")
    expect(res.turns[1].codeBlocks).toHaveLength(1)
    expect(res.turns[1].codeBlocks![0].language).toBe("python")
    expect(res.turns[1].codeBlocks![0].code).toBe("def run():\n    return 42")
  })

  it("QA Defect 3C: Gemini parser rejects metadata tuples and recurses into nested envelopes", () => {
    const rpcText = `)]}'\n[["wrb.fr","hNvQHb","[\\"c_gem1\\",\\"r_resp1\\",[[\\"en\\",\\"English\\"],[\\"https://example.com\\",\\"Example Page\\"]],[\\"rc_cand1\\",[\\"Real Gemini nested answer\\"]]]",null,null,null,"generic"]]`
    const res = parseInterceptedPayload({ rawRpcText: rpcText }, "gemini", "gem1")
    expect(res.success).toBe(true)
    expect(res.turns.some((t) => t.text === "English")).toBe(false)
    expect(res.turns.some((t) => t.text === "Example Page")).toBe(false)
    expect(res.turns.some((t) => t.text === "Real Gemini nested answer")).toBe(true)
  })

  it("QA Defect 3.4: serializes concurrent handleAutoSave calls per chat so viewport save never overwrites full swept capture", async () => {
    await clearAllData()

    const fullTurns: MessageTurn[] = Array.from({ length: 30 }, (_, i) => ({
      id: `lock-t-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Turn ${i} content`,
      codeBlocks: []
    }))
    const partialTurns: MessageTurn[] = fullTurns.slice(25)

    // Launch concurrent saves without awaiting the first before starting the second
    const p1 = handleAutoSave({
      sourcePlatform: "chatgpt",
      chatId: "race-lock-1",
      chatTitle: "Lock Test",
      sourceUrl: "https://chatgpt.com/c/race-lock-1",
      rawTranscript: fullTurns.map((t) => t.text).join("\n"),
      rawCodeBlocks: [],
      turns: fullTurns,
      isImported: true
    })

    const p2 = handleAutoSave({
      sourcePlatform: "chatgpt",
      chatId: "race-lock-1",
      chatTitle: "Lock Test",
      sourceUrl: "https://chatgpt.com/c/race-lock-1",
      rawTranscript: partialTurns.map((t) => t.text).join("\n"),
      rawCodeBlocks: [],
      turns: partialTurns
    })

    await Promise.all([p1, p2])
    const saved = await getStoredContexts()
    const entry = saved.find((c) => c.id === "chatgpt:race-lock-1")
    expect(entry).toBeDefined()
    expect(entry!.turns).toHaveLength(30)
  })

  it("extractConversationFromNextJsChunk skips prose mentioning '\"mapping\"' to parse real conversation later in chunk", () => {
    const chunkWithProseBeforeRealMapping =
      `0:{"note":"The key \\"mapping\\" in chat responses can contain invalid {braces}"} ` +
      `14:["$","$L15",null,{"conversation":{"id":"rsc-prose-2","title":"Real Thread","current_node":"n2","mapping":{"n1":{"id":"n1","parent":null,"children":["n2"],"message":{"id":"m1","author":{"role":"user"},"content":{"parts":["Question 1"]}}},"n2":{"id":"n2","parent":"n1","children":[],"message":{"id":"m2","author":{"role":"assistant"},"content":{"parts":["Answer 1"]}}}}}}]`

    const extracted = extractConversationFromNextJsChunk(chunkWithProseBeforeRealMapping)
    expect(extracted).not.toBeNull()
    expect(extracted.id).toBe("rsc-prose-2")
    const parsed = parseInterceptedPayload(extracted, "chatgpt", "rsc-prose-2")
    expect(parsed.success).toBe(true)
    expect(parsed.turns.map((t) => t.text)).toEqual(["Question 1", "Answer 1"])
  })

  it("Audit Fix 1: never skips mid-context when lazy-loaded older batch prepends above scrollTop=0", async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <body>
          <main>
            <div id="scroller" style="overflow-y: auto; height: 500px;"></div>
            <div id="prompt-textarea" contenteditable="true"></div>
          </main>
        </body>
      </html>`,
      { url: "https://chatgpt.com/c/c-prepend-mid-120" }
    )
    const doc = dom.window.document
    const scroller = doc.getElementById("scroller") as HTMLElement

    // 120 total messages (50px each => 6000px total).
    // Initially only the latest 60 messages (60..119) are loaded in the virtual list (scrollHeight = 3000px).
    // When scrollTop reaches 0, the host prepends older batch 0..59 above and anchors scrollTop at 3000px!
    const allMessages = Array.from({ length: 120 }, (_, i) => ({
      id: `prep-msg-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Message number ${i}`
    }))

    let loadedStartIndex = 60
    let currentScrollHeight = 3000
    let currentScrollTop = 2500

    Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true })
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => currentScrollHeight,
      configurable: true
    })

    const renderWindow = () => {
      const loadedMessages = allMessages.slice(loadedStartIndex)
      const firstVisible = Math.max(0, Math.floor(currentScrollTop / 50))
      // Virtualizer mounts ONLY 12 messages around currentScrollTop!
      const slice = loadedMessages.slice(firstVisible, firstVisible + 12)
      scroller.innerHTML = slice
        .map(
          (m) => `
          <article data-testid="conversation-turn-${m.id}" data-message-id="${m.id}" data-chatgpt-search-conversation-id="c-prepend-mid-120">
            <div data-message-author-role="${m.role}">${m.text}</div>
          </article>
        `
        )
        .join("")
    }

    Object.defineProperty(scroller, "scrollTop", {
      get: () => currentScrollTop,
      set: (val: number) => {
        const maxTop = Math.max(0, currentScrollHeight - 500)
        currentScrollTop = Math.max(0, Math.min(maxTop, val))
        renderWindow()
        if (currentScrollTop === 0 && loadedStartIndex > 0) {
          // Real-world ASYNC older-batch fetch triggered when scrollTop hits 0!
          // Fires ~40ms later while sweep is awaiting top pagination settle,
          // shifting scrollTop from 0 to 3000 via browser scroll anchoring.
          setTimeout(() => {
            if (loadedStartIndex > 0) {
              loadedStartIndex = 0
              currentScrollHeight = 6000
              currentScrollTop = 3000
              renderWindow()
            }
          }, 40)
        }
      },
      configurable: true
    })

    renderWindow()
    const adapter = new ChatGPTAdapter()

    const result = await instantCapture.captureFullHistoryWithScrollSweep({
      adapter,
      doc,
      chatId: "c-prepend-mid-120",
      chatTitle: "Prepend Batch 120",
      sourceUrl: "https://chatgpt.com/c/c-prepend-mid-120",
      stepDelayMs: 2
    })

    expect(result.success).toBe(true)
    expect(result.completeness).toBe("complete")
    expect(result.turns).toHaveLength(120)
    // Verify mid-context (messages 15..45 inside the prepended batch!) was NOT skipped and sequence is exact:
    expect(result.turns.map((t) => t.text)).toEqual(allMessages.map((m) => m.text))
  }, 15000)

  it("Audit Fix 2: captures all 200 turns in exact sequence on reload at top with dynamic downward height growth (no manual scroll down)", async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <body>
          <main>
            <div id="scroller" style="overflow-y: auto; height: 500px;"></div>
            <div id="prompt-textarea" contenteditable="true"></div>
          </main>
        </body>
      </html>`,
      { url: "https://chatgpt.com/c/c-reload-200" }
    )
    const doc = dom.window.document
    const scroller = doc.getElementById("scroller") as HTMLElement

    // 200 messages, 100px each => 20,000px full height.
    // On page reload, initial DOM starts near bottom of an early partial height (loadedCount=40, scrollTop=3500)
    // so reachedBottom was prematurely true, AND more messages exist below (40..199) that only render when scrolling down!
    const allMessages = Array.from({ length: 200 }, (_, i) => ({
      id: `r200-msg-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Reload Turn ${i}`
    }))

    let loadedCount = 40
    let currentScrollTop = 3500

    Object.defineProperty(scroller, "clientHeight", { value: 500, configurable: true })
    Object.defineProperty(scroller, "scrollHeight", {
      get: () => loadedCount * 100,
      configurable: true
    })

    const renderWindow = () => {
      const firstVisible = Math.max(0, Math.floor(currentScrollTop / 100))
      const slice = allMessages.slice(firstVisible, Math.min(loadedCount, firstVisible + 10))
      scroller.innerHTML = slice
        .map(
          (m) => `
          <article data-testid="conversation-turn-${m.id}" data-message-id="${m.id}" data-chatgpt-search-conversation-id="c-reload-200">
            <div data-message-author-role="${m.role}">${m.text}</div>
          </article>
        `
        )
        .join("")
    }

    Object.defineProperty(scroller, "scrollTop", {
      get: () => currentScrollTop,
      set: (val: number) => {
        const maxTop = Math.max(0, loadedCount * 100 - 500)
        currentScrollTop = Math.max(0, Math.min(maxTop, val))
        // As scroll reaches top or nears current bottom, host dynamically expands remaining virtualized messages
        if (currentScrollTop === 0 && loadedCount < 80) {
          loadedCount = 80
        } else if (currentScrollTop >= maxTop - 600 && loadedCount < allMessages.length) {
          loadedCount = Math.min(allMessages.length, loadedCount + 40)
        }
        renderWindow()
      },
      configurable: true
    })

    renderWindow()
    const adapter = new ChatGPTAdapter()

    const result = await instantCapture.captureFullHistoryWithScrollSweep({
      adapter,
      doc,
      chatId: "c-reload-200",
      chatTitle: "Reload 200 Turns",
      sourceUrl: "https://chatgpt.com/c/c-reload-200",
      stepDelayMs: 1
    })

    expect(result.success).toBe(true)
    expect(result.completeness).toBe("complete")
    expect(result.turns).toHaveLength(200)
    expect(result.turns[0].text).toBe("Reload Turn 0")
    expect(result.turns[100].text).toBe("Reload Turn 100")
    expect(result.turns[199].text).toBe("Reload Turn 199")
  }, 20000)

  it("Audit Fix 3: same-chat hydration replaceState on reload does NOT wipe intercepted cache or mark SPA navigated", () => {
    const createTracker = (navMonitor as any).createNavigationStateTracker
    expect(typeof createTracker).toBe("function")

    const tracker = createTracker("https://chatgpt.com/c/chat-reload-abc")
    // Initial hydration replaceState on the SAME chat (e.g. adding query param ?model=auto):
    const sameChatNav = tracker.onNavigate("https://chatgpt.com/c/chat-reload-abc?model=auto")
    expect(sameChatNav.chatChanged).toBe(false)
    expect(sameChatNav.shouldClearCache).toBe(false)
    expect(tracker.hasSpaNavigated()).toBe(false)

    // Real SPA navigation to a DIFFERENT chat:
    const otherChatNav = tracker.onNavigate("https://chatgpt.com/c/chat-other-xyz")
    expect(otherChatNav.chatChanged).toBe(true)
    expect(otherChatNav.shouldClearCache).toBe(true)
    expect(tracker.hasSpaNavigated()).toBe(true)
  })

  it("Audit Fix 4: extractConversationFromNextJsChunks recovers 100-message payload split across multiple __next_f chunks", () => {
    const mapping: Record<string, any> = {
      root: { id: "root", parent: null, children: ["n-0"] }
    }
    for (let i = 0; i < 100; i++) {
      mapping[`n-${i}`] = {
        id: `n-${i}`,
        parent: i === 0 ? "root" : `n-${i - 1}`,
        children: i === 99 ? [] : [`n-${i + 1}`],
        message: {
          id: `msg-${i}`,
          author: { role: i % 2 === 0 ? "user" : "assistant" },
          create_time: 1700000000 + i,
          content: { parts: [`Multi-chunk turn ${i}`] }
        }
      }
    }
    const fullPayload = JSON.stringify({
      conversation: {
        id: "rsc-split-100",
        title: "Split 100 Chat",
        current_node: "n-99",
        mapping
      }
    })
    const fullStream = `14:["$","$L15",null,${fullPayload}]\n`
    // Split right through the middle of the mapping object into 3 streaming chunks!
    const cut1 = Math.floor(fullStream.length / 3)
    const cut2 = Math.floor((fullStream.length * 2) / 3)
    const chunks = [
      fullStream.slice(0, cut1),
      fullStream.slice(cut1, cut2),
      fullStream.slice(cut2)
    ]

    const extractChunksFn = (navMonitor as any).extractConversationFromChunks
    expect(typeof extractChunksFn).toBe("function")
    const extracted = extractChunksFn(chunks)
    expect(extracted).not.toBeNull()
    expect(extracted.id).toBe("rsc-split-100")

    const parsed = parseInterceptedPayload(extracted, "chatgpt", "rsc-split-100")
    expect(parsed.success).toBe(true)
    expect(parsed.turns).toHaveLength(100)
    expect(parsed.turns[0].text).toBe("Multi-chunk turn 0")
    expect(parsed.turns[50].text).toBe("Multi-chunk turn 50")
    expect(parsed.turns[99].text).toBe("Multi-chunk turn 99")
  })

  it("Audit Fix 5: mergeTurnsForSameChat deduplicates earlier already-merged turns and fills mid-gaps without duplication", () => {
    const makeTurn = (i: number): MessageTurn => ({
      id: `seq-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `Sequence message ${i}`,
      codeBlocks: [],
      chatId: "chat-seq"
    })
    // Simulate out-of-order fragmented prior state where T10 appeared BEFORE T1,
    // and now a clean full sweep [T0..T24] arrives:
    const fragmented: MessageTurn[] = [makeTurn(0), makeTurn(10), makeTurn(1), makeTurn(20), makeTurn(21)]
    const fullSweep: MessageTurn[] = Array.from({ length: 25 }, (_, i) => makeTurn(i))

    const merged = mergeTurnsForSameChat(fragmented, fullSweep)
    // Must contain all 25 unique turns with zero duplicate seq-10!
    const ids = merged.map((t) => t.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(merged).toHaveLength(25)
    expect(ids[0]).toBe("seq-0")
    expect(ids[24]).toBe("seq-24")
  })
})
