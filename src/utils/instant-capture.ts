import type { PlatformAdapter } from "../adapters/types"
import type {
  CanonicalStatistics,
  MessageTurn,
  MissingHistoryInfo,
  PlatformId,
  StoredContext,
  VerbatimCodeBlock
} from "../types"
import {
  computeConversationStatistics,
  deduplicateCodeBlocks,
  mergeTurnsForSameChat
} from "./local-mode"
import { stripInjectedContext } from "./prompt-formatter"

export interface InstantCaptureOptions {
  adapter: PlatformAdapter
  doc: Document
  chatId: string
  chatTitle: string
  sourceUrl: string
  storedTurns?: MessageTurn[]
  storedCodeBlocks?: VerbatimCodeBlock[]
}

export interface InstantCaptureResult {
  success: boolean
  chatId: string
  sourcePlatform: PlatformId
  chatTitle: string
  sourceUrl: string
  turns: MessageTurn[]
  codeBlocks: VerbatimCodeBlock[]
  rawTranscript: string
  statistics: CanonicalStatistics
  completeness: "complete" | "viewport_only" | "partial"
  missingHistoryInfo?: MissingHistoryInfo
  durationMs: number
}

/**
 * Fast, one-operation full-conversation capture without any webpage scrolling.
 * Reads currently available DOM messages in one synchronous pass,
 * merges them with previously stored messages, calculates canonical statistics,
 * and assesses completeness honestly.
 */
export function captureCompleteConversation(
  options: InstantCaptureOptions
): InstantCaptureResult {
  const startTime = Date.now()
  const { adapter, doc, chatId, chatTitle, sourceUrl, storedTurns = [], storedCodeBlocks = [] } = options

  // 1. Instantaneous synchronous read of currently mounted DOM messages (0 scrolling)
  const currentDomTurns = adapter.getMessages(doc)
  const safeStored = storedTurns.map((t) => ({ ...t, chatId: t.chatId || chatId }))
  const safeDom = currentDomTurns.map((t) => ({ ...t, chatId: t.chatId || chatId }))

  // 2. Merge stored and DOM turns without losing earlier history
  const mergedTurns = mergeTurnsForSameChat(safeStored, safeDom)

  // 3. Extract and deduplicate all verbatim code blocks
  const allCodeBlocks: VerbatimCodeBlock[] = deduplicateCodeBlocks([
    ...storedCodeBlocks,
    ...mergedTurns.flatMap((t) => t.codeBlocks || [])
  ])

  // 4. Honest completeness assessment
  let completeness: "complete" | "viewport_only" | "partial" = "complete"
  let missingHistoryInfo: MissingHistoryInfo | undefined

  // If the conversation was never observed before and DOM only mounts a small window
  // with an indicator that earlier turns exist:
  const firstTurn = mergedTurns[0]
  const isTurnOneProbable =
    firstTurn &&
    (firstTurn.role === "user" ||
      adapter.isNewOrEmptyChat(doc) ||
      mergedTurns.length >= 10 ||
      storedTurns.length > 0)

  if (storedTurns.length === 0 && mergedTurns.length > 0 && !isTurnOneProbable) {
    completeness = "viewport_only"
    missingHistoryInfo = {
      hasMissingEarlierMessages: true,
      notice: "Captured active viewport messages. Earlier historical messages in this chat were not active in this session."
    }
  }

  // 5. Calculate canonical statistics using single shared engine
  const statistics = computeConversationStatistics(mergedTurns, allCodeBlocks, completeness)

  // 6. Build clean verbatim transcript
  const rawTranscript = mergedTurns
    .map((t) => `${t.role.toUpperCase()}:\n${stripInjectedContext(t.text || "")}`)
    .join("\n\n---\n\n")

  const durationMs = Date.now() - startTime

  return {
    success: mergedTurns.length > 0,
    chatId,
    sourcePlatform: adapter.id,
    chatTitle: chatTitle || adapter.getChatTitle(doc) || "Technical Session",
    sourceUrl,
    turns: mergedTurns,
    codeBlocks: allCodeBlocks,
    rawTranscript,
    statistics,
    completeness,
    missingHistoryInfo,
    durationMs
  }
}

export type ScrollSweepPhase = "scanning" | "loading" | "finalizing"

export interface ScrollSweepCaptureOptions extends InstantCaptureOptions {
  stepDelayMs?: number
  maxSteps?: number
  maxDurationMs?: number
  isAborted?: () => boolean
  isNavigationAborted?: () => boolean
  onProgress?: (turnsCount: number, progressPercent?: number, phase?: ScrollSweepPhase) => void
}

const EXCLUDED_SCROLLER_TAGS = new Set(["PRE", "CODE", "TEXTAREA", "INPUT", "SELECT", "NAV", "BUTTON"])

/**
 * Resolves the scrollable thread container around the adapter's chat root.
 * Excludes <pre> code viewers, <textarea> inputs, hidden elements, and clipped panels.
 */
export function findScrollableChatContainer(
  adapter: PlatformAdapter,
  doc: Document
): HTMLElement | null {
  const root = (adapter.getChatContainer?.(doc) || doc.body) as HTMLElement | null
  if (!root) return null

  const win = doc.defaultView

  const isEligibleScroller = (el: HTMLElement | null): boolean => {
    if (!el || EXCLUDED_SCROLLER_TAGS.has(el.tagName)) return false
    const clientH = el.clientHeight || 0
    const scrollH = el.scrollHeight || 0
    if (clientH <= 0 || scrollH <= clientH + 20) return false

    if (win && typeof win.getComputedStyle === "function") {
      const style = win.getComputedStyle(el)
      if (style.display === "none" || style.visibility === "hidden") return false
      if (style.overflowY === "hidden" || style.overflowY === "clip") return false
    }
    return true
  }

  const hasExplicitScrollOverflow = (el: HTMLElement): boolean => {
    const inlineOv = (el.style?.overflowY || el.style?.overflow || "").toLowerCase()
    if (inlineOv === "auto" || inlineOv === "scroll" || inlineOv === "overlay") return true
    if (win && typeof win.getComputedStyle === "function") {
      const ov = win.getComputedStyle(el).overflowY
      return ov === "auto" || ov === "scroll" || ov === "overlay"
    }
    return false
  }

  const candidates: HTMLElement[] = []
  if (isEligibleScroller(root)) {
    candidates.push(root)
  }

  const descendants = Array.from(root.querySelectorAll<HTMLElement>("*"))
  for (const el of descendants) {
    if (el.closest("pre, code, textarea, nav")) continue
    if (isEligibleScroller(el)) {
      candidates.push(el)
    }
  }

  let curr: HTMLElement | null = root.parentElement
  while (curr) {
    if (isEligibleScroller(curr) && (curr !== doc.body || hasExplicitScrollOverflow(curr))) {
      candidates.push(curr)
    }
    curr = curr.parentElement
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      const aExp = hasExplicitScrollOverflow(a) ? 1 : 0
      const bExp = hasExplicitScrollOverflow(b) ? 1 : 0
      if (aExp !== bExp) return bExp - aExp

      const aIsRootOrAncestor = a === root || a.contains(root) ? 1 : 0
      const bIsRootOrAncestor = b === root || b.contains(root) ? 1 : 0
      if (aIsRootOrAncestor !== bIsRootOrAncestor) return bIsRootOrAncestor - aIsRootOrAncestor

      return (b.scrollHeight || 0) - (a.scrollHeight || 0)
    })
    return candidates[0]
  }

  return (doc.scrollingElement as HTMLElement | null) || null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Captures complete conversation history across virtualized or lazy-loaded AI threads
 * by stepping the scroll container upward from bottom -> top (pausing for older pages to load),
 * accumulating every mounted window chronologically, and restoring the user's original scroll position.
 */
export async function captureFullHistoryWithScrollSweep(
  options: ScrollSweepCaptureOptions
): Promise<InstantCaptureResult> {
  const startTime = Date.now()
  const {
    adapter,
    doc,
    chatId,
    chatTitle,
    sourceUrl,
    storedTurns = [],
    storedCodeBlocks = [],
    stepDelayMs = 100,
    maxSteps = 600,
    maxDurationMs = 90000,
    isAborted,
    isNavigationAborted,
    onProgress
  } = options

  const readSafeDomTurns = (): MessageTurn[] =>
    adapter.getMessages(doc).map((t) => ({ ...t, chatId: t.chatId || chatId }))

  let accumulated: MessageTurn[] = storedTurns.map((t) => ({
    ...t,
    chatId: t.chatId || chatId
  }))
  accumulated = mergeTurnsForSameChat(accumulated, readSafeDomTurns())

  const scrollEl = findScrollableChatContainer(adapter, doc)
  if (!scrollEl || scrollEl.scrollHeight <= scrollEl.clientHeight + 20) {
    return captureCompleteConversation(options)
  }

  const originalScrollTop = scrollEl.scrollTop
  const initialScrollHeight = scrollEl.scrollHeight || 0
  const actualClientH = scrollEl.clientHeight || 500
  let aborted = false
  let reachedTop = false
  let reachedBottom = false

  const checkAborted = (): boolean => {
    if (aborted || isAborted?.() || Date.now() - startTime > maxDurationMs) {
      aborted = true
      return true
    }
    return false
  }

  const dispatchScrollNotification = (el: HTMLElement) => {
    try {
      const EventCtor = doc.defaultView?.Event || Event
      el.dispatchEvent(new EventCtor("scroll", { bubbles: false }))
    } catch {}
  }

  const computeUpwardPercent = (currTop: number, spanTop: number): number => {
    if (spanTop <= 0) return 45
    const traversed = Math.max(0, spanTop - currTop)
    return Math.min(48, Math.max(8, Math.round(8 + (traversed / spanTop) * 40)))
  }

  const waitForOlderBatchIfLoading = async (currentPct: number) => {
    if (!adapter.isLoadingOlderMessages) return
    let waited = 0
    while (waited < 2000 && adapter.isLoadingOlderMessages(doc)) {
      if (checkAborted()) return
      onProgress?.(accumulated.length, currentPct, "loading")
      await sleep(100)
      waited += 100
    }
  }

  try {
    // 50% viewport step (capped at 480px) ensures >=50% overlap between adjacent windows for exact sequence anchoring
    const stepSize = Math.min(480, Math.max(120, Math.floor(actualClientH * 0.5)))
    let steps = 0
    let topPaginationRetries = 0
    let stagnantUpSteps = 0
    let prevUpTop = -1
    let maxSeenUpTop = Math.max(originalScrollTop, scrollEl.scrollTop)

    // PHASE 1: Upward sweep toward scrollTop = 0 to trigger all lazy-loaded older history batches
    while (steps < maxSteps) {
      if (checkAborted()) break

      const prevScrollHeight = scrollEl.scrollHeight
      const currTop = scrollEl.scrollTop
      if (currTop > maxSeenUpTop) maxSeenUpTop = currTop
      const pct = computeUpwardPercent(currTop, maxSeenUpTop)

      const domTurns = readSafeDomTurns()
      accumulated = mergeTurnsForSameChat(accumulated, domTurns, "prepend")
      const countAfterStepMerge = accumulated.length
      onProgress?.(accumulated.length, pct, "scanning")

      if (currTop <= 0) {
        // At very top: wait in case Gemini/Claude/ChatGPT fetches an older batch at scrollTop === 0
        await sleep(Math.max(stepDelayMs, 220))
        if (checkAborted()) break
        await waitForOlderBatchIfLoading(48)
        if (checkAborted()) break

        const afterTopTurns = readSafeDomTurns()
        accumulated = mergeTurnsForSameChat(accumulated, afterTopTurns, "prepend")
        onProgress?.(accumulated.length, 49, "scanning")

        const newScrollHeight = scrollEl.scrollHeight
        const postWaitTop = scrollEl.scrollTop
        if (
          (newScrollHeight > prevScrollHeight + 20 || accumulated.length > countAfterStepMerge || postWaitTop > 0) &&
          topPaginationRetries < 40
        ) {
          topPaginationRetries++
          // NEVER teleport scrollTop back to 0 if the host anchored scrollTop > 0 after prepending older turns:
          // let the upward loop step smoothly through the newly prepended messages so mid-context is never skipped!
          stagnantUpSteps = 0
          prevUpTop = -1
          if (postWaitTop > maxSeenUpTop) maxSeenUpTop = postWaitTop
          continue
        }
        reachedTop = true
        break
      }

      if (prevUpTop !== -1 && currTop === prevUpTop) {
        stagnantUpSteps++
        if (stagnantUpSteps >= 2) {
          break
        }
      } else {
        stagnantUpSteps = 0
      }
      prevUpTop = currTop

      const nextTop = Math.max(0, currTop - stepSize)
      scrollEl.scrollTop = nextTop
      dispatchScrollNotification(scrollEl)
      steps++
      await sleep(stepDelayMs)
      if (checkAborted()) break
      await waitForOlderBatchIfLoading(computeUpwardPercent(nextTop, maxSeenUpTop))
    }

    // PHASE 2: Guaranteed full Top -> Bottom chronological sweep across the entire scrollHeight
    // Captures every turn in exact 1 -> N sequence and picks up dynamically expanding/unmounted lower turns
    // without requiring the user to manually scroll down.
    if (!aborted) {
      let downSteps = 0
      let stagnantDownSteps = 0
      let bottomExpandRetries = 0
      let prevDownTop = -1

      // Capture top window cleanly before stepping down
      if (scrollEl.scrollTop > 0 && reachedTop) {
        scrollEl.scrollTop = 0
        dispatchScrollNotification(scrollEl)
        await sleep(stepDelayMs)
      }
      if (!checkAborted()) {
        const topStartTurns = readSafeDomTurns()
        accumulated = mergeTurnsForSameChat(accumulated, topStartTurns, "append")
        onProgress?.(accumulated.length, 52, "scanning")
      }

      while (downSteps < maxSteps) {
        if (checkAborted()) break
        const currDownTop = scrollEl.scrollTop
        const currClientH = scrollEl.clientHeight || actualClientH
        const currScrollH = scrollEl.scrollHeight || 0
        const currMaxTop = Math.max(0, currScrollH - currClientH - 2)

        if (currDownTop >= currMaxTop) {
          // Wait briefly at bottom in case virtualized/lazy height expands further below
          const prevBottomHeight = currScrollH
          const countBeforeBottomWait = accumulated.length
          await sleep(Math.max(stepDelayMs, 80))
          if (checkAborted()) break

          const bottomTurns = readSafeDomTurns()
          accumulated = mergeTurnsForSameChat(accumulated, bottomTurns, "append")
          const nextScrollH = scrollEl.scrollHeight || 0
          const nextMaxTop = Math.max(0, nextScrollH - (scrollEl.clientHeight || currClientH) - 2)

          if (
            (nextScrollH > prevBottomHeight + 20 || scrollEl.scrollTop < nextMaxTop - 20 || accumulated.length > countBeforeBottomWait) &&
            bottomExpandRetries < 25
          ) {
            bottomExpandRetries++
            stagnantDownSteps = 0
            prevDownTop = -1
            continue
          }

          reachedBottom = true
          break
        }

        if (prevDownTop !== -1 && currDownTop === prevDownTop) {
          stagnantDownSteps++
          if (stagnantDownSteps >= 2) {
            reachedBottom = true
            break
          }
        } else {
          stagnantDownSteps = 0
        }
        prevDownTop = currDownTop

        const targetDownTop = Math.min(currMaxTop + 2, currDownTop + stepSize)
        scrollEl.scrollTop = targetDownTop
        dispatchScrollNotification(scrollEl)
        downSteps++
        await sleep(stepDelayMs)
        if (checkAborted()) break
        const downTurns = readSafeDomTurns()
        accumulated = mergeTurnsForSameChat(accumulated, downTurns, "append")
        const updatedMaxTop = Math.max(1, (scrollEl.scrollHeight || currScrollH) - (scrollEl.clientHeight || currClientH))
        const downPct = Math.min(98, Math.max(52, Math.round(52 + (Math.min(targetDownTop, updatedMaxTop) / updatedMaxTop) * 46)))
        onProgress?.(accumulated.length, downPct, "scanning")
      }
    }

    if (!checkAborted()) {
      onProgress?.(accumulated.length, 99, "finalizing")
    }
  } finally {
    // Restore user's original visual position only when still on the same chat
    if (!isNavigationAborted?.()) {
      try {
        const heightDelta = Math.max(0, (scrollEl.scrollHeight || 0) - initialScrollHeight)
        scrollEl.scrollTop = originalScrollTop + heightDelta
        dispatchScrollNotification(scrollEl)
      } catch {}
    }
  }

  const indexedAccumulated: MessageTurn[] = accumulated.map((turn, idx) => ({
    ...turn,
    sequence: idx + 1
  }))

  const allCodeBlocks: VerbatimCodeBlock[] = deduplicateCodeBlocks([
    ...storedCodeBlocks,
    ...indexedAccumulated.flatMap((t) => t.codeBlocks || [])
  ])

  const completeness: "complete" | "viewport_only" | "partial" =
    reachedTop && reachedBottom && !aborted ? "complete" : "partial"
  const statistics = computeConversationStatistics(indexedAccumulated, allCodeBlocks, completeness)
  const rawTranscript = indexedAccumulated
    .map((t) => `${t.role.toUpperCase()}:\n${stripInjectedContext(t.text || "")}`)
    .join("\n\n---\n\n")

  return {
    success: indexedAccumulated.length > 0,
    chatId,
    sourcePlatform: adapter.id,
    chatTitle: chatTitle || adapter.getChatTitle(doc) || "Technical Session",
    sourceUrl,
    turns: indexedAccumulated,
    codeBlocks: allCodeBlocks,
    rawTranscript,
    statistics,
    completeness,
    missingHistoryInfo:
      completeness === "complete"
        ? undefined
        : {
            hasMissingEarlierMessages: true,
            notice: "Partial conversation capture (scroll sweep interrupted before completing full thread)."
          },
    durationMs: Date.now() - startTime
  }
}

