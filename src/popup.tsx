import { useEffect, useState } from "react"
import { getAllAdapters } from "./adapters"
import {
  type AdapterHealthResult,
  type AfterInjectBehavior,
  type InjectedRecord,
  type PlatformId,
  type StoredContext,
  type SaveDecisionRecord
} from "./types"
import iconSrc from "data-base64:~assets/icon.png"
import {
  clearAllData,
  cleanupGarbageContexts,
  deleteContext,
  getInjectedRecords,
  getSaveTimeline,
  getSettings,
  getStoredContexts,
  saveSettings,
  togglePinContext
} from "./utils/storage-manager"
import { diagnoseContexts, isGenericOrNewChatId } from "./utils/context-filter"
import { computeConversationStatistics } from "./utils/local-mode"
import { buildPreviewInjectedText } from "./utils/prompt-preview"
import "./style.css"

function formatAge(timestamp: number): string {
  const elapsed = Math.max(0, Date.now() - timestamp)
  const mins = Math.floor(elapsed / 60000)
  if (mins < 1) return "just now"
  if (mins < 60) return `${mins}m ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.floor(hours / 24)}d ago`
}

function IconMessageSquare({ className = "w-4 h-4" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
    </svg>
  )
}

function IconPin({ className = "w-3 h-3", filled = false }: { className?: string; filled?: boolean }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill={filled ? "currentColor" : "none"} stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <line x1="12" y1="17" x2="12" y2="22" />
      <path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z" />
    </svg>
  )
}

function IconClose({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
    </svg>
  )
}

function IconCheck({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
    </svg>
  )
}

function IconCopy({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
    </svg>
  )
}

function IconExternal({ className = "w-3 h-3" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
    </svg>
  )
}

function IconPower({ className = "w-3.5 h-3.5" }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M5.636 5.636a9 9 0 1012.728 0M12 3v9" />
    </svg>
  )
}

export default function IndexPopup() {
  const [activeTab, setActiveTab] = useState<"contexts" | "settings">("contexts")
  const [contexts, setContexts] = useState<StoredContext[]>([])
  const [healthReports, setHealthReports] = useState<AdapterHealthResult[]>([])
  const [selectedContext, setSelectedContext] = useState<StoredContext | null>(null)
  const [saveTimeline, setSaveTimeline] = useState<SaveDecisionRecord[]>([])

  // Active Tab Info & Filter State
  const [activeTabId, setActiveTabId] = useState<number | null>(null)
  const [activeTabInfo, setActiveTabInfo] = useState<{
    platform: PlatformId | "unknown"
    chatId: string
    isNewChat: boolean
  }>({ platform: "unknown", chatId: "new", isNewChat: true })
  const [isTriggeringSweep, setIsTriggeringSweep] = useState(false)
  const [injectedRecords, setInjectedRecords] = useState<Record<string, InjectedRecord>>({})
  const appVersion =
    typeof chrome !== "undefined" && typeof chrome.runtime?.getManifest === "function"
      ? chrome.runtime.getManifest().version || "0.0.1"
      : "0.0.1"

  const contextDiagnostics = diagnoseContexts(
    contexts,
    activeTabInfo.platform,
    activeTabInfo.chatId,
    activeTabInfo.isNewChat,
    injectedRecords
  )

  // Search & Filter
  const [searchQuery, setSearchQuery] = useState("")
  const [platformFilter, setPlatformFilter] = useState<"all" | PlatformId>("all")

  // Copy Feedback State
  const [copiedContextId, setCopiedContextId] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string>("")

  // Settings State (Clean Local-First)
  const [extensionEnabled, setExtensionEnabled] = useState<boolean>(true)
  const [autoImport, setAutoImport] = useState<boolean>(true)
  const [autoExpiryHours, setAutoExpiryHours] = useState<number>(24)
  const [afterInjectAction, setAfterInjectAction] = useState<AfterInjectBehavior>("focus")
  const [customStyle, setCustomStyle] = useState<string>("Direct, technical, code-centric; omit polite filler.")
  const [customResume, setCustomResume] = useState<string>(
    'Continue this work. Don\'t re-summarize. Reply "Ready" in one word, then wait for my next message.'
  )
  const [showSwitchSuggestions, setShowSwitchSuggestions] = useState<boolean>(true)

  // Advanced Developer Section inside Settings (collapsed by default)
  const [showDevDiagnostics, setShowDevDiagnostics] = useState(false)
  const [isInvestigatorOpen, setIsInvestigatorOpen] = useState(false)
  const [marker1, setMarker1] = useState("")
  const [isGeneratingReport, setIsGeneratingReport] = useState(false)
  const [siteReportStatus, setSiteReportStatus] = useState("")
  const [activeTabHost, setActiveTabHost] = useState("")

  const loadData = async (isInitial = false) => {
    try {
      if (isInitial) {
        const cfg = await getSettings()
        setExtensionEnabled(cfg.extensionEnabled !== false)
        setAutoImport(cfg.autoImport !== false)
        setAutoExpiryHours(cfg.autoExpiryHours || 24)
        setAfterInjectAction(cfg.afterInjectAction || "focus")
        setCustomStyle(cfg.customStyle || "Direct, technical, code-centric; omit polite filler.")
        setCustomResume(
          cfg.customResume ||
            'Continue this work. Don\'t re-summarize. Reply "Ready" in one word, then wait for my next message.'
        )
        setShowSwitchSuggestions(cfg.showSwitchSuggestions !== false)
      }

      await cleanupGarbageContexts().catch(() => {})
      const ctxList = await getStoredContexts()
      setContexts(ctxList)

      const injectedRecs = await getInjectedRecords().catch(() => ({}))
      setInjectedRecords(injectedRecs)

      const timeline = await getSaveTimeline().catch(() => [])
      setSaveTimeline(timeline)

      // Query active tab for live diagnostics
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        const activeTab = tabs[0]
        setActiveTabId(activeTab?.id ?? null)
        if (activeTab?.url) {
          try {
            const urlObj = new URL(activeTab.url)
            const hostname = urlObj.hostname.toLowerCase()
            setActiveTabHost(hostname)
          } catch {}

          const matched = getAllAdapters().find((ad) => ad.matches(activeTab.url!))
          if (matched) {
            const cId = matched.getChatId(activeTab.url!, document)
            setActiveTabInfo({
              platform: matched.id,
              chatId: cId,
              isNewChat: isGenericOrNewChatId(cId)
            })

            if (isInitial && activeTab.id) {
              chrome.tabs.sendMessage(activeTab.id, { type: "REQUEST_LIVE_DOM_SCRAPE" }, async (res) => {
                if (!chrome.runtime.lastError && res?.success) {
                  if (res.chatId && !isGenericOrNewChatId(res.chatId)) {
                    setActiveTabInfo((prev) => ({
                      ...prev,
                      chatId: res.chatId,
                      isNewChat: false
                    }))
                  }
                  getStoredContexts().then(setContexts)
                }
              })
            }
          }
        }
      })
    } catch (e) {
      console.error("[ContextBridge Popup] Error loading state:", e)
    }
  }

  const runHealthCheck = async () => {
    try {
      if (typeof chrome === "undefined" || !chrome.tabs) return
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (!tab?.id || !tab?.url) return

      const matched = getAllAdapters().find((ad) => ad.matches(tab.url!))
      if (!matched) {
        setHealthReports([])
        return
      }

      chrome.tabs.sendMessage(tab.id, { type: "REQUEST_HEALTH_CHECK" }, (res) => {
        if (!chrome.runtime.lastError && res?.success && res.health) {
          setHealthReports([res.health])
        }
      })
    } catch (err: any) {
      console.error("[ContextBridge Popup] Health check error:", err)
    }
  }

  useEffect(() => {
    loadData(true)
    runHealthCheck()

    // Real-time instant storage update listener
    const onStorageChange = (_changes: any, areaName: string) => {
      if (areaName === "local") {
        loadData(false)
      }
    }
    if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
      chrome.storage.onChanged.addListener(onStorageChange)
    }

    const interval = setInterval(() => {
      loadData(false)
    }, 1000)

    return () => {
      if (typeof chrome !== "undefined" && chrome.storage?.onChanged) {
        chrome.storage.onChanged.removeListener(onStorageChange)
      }
      clearInterval(interval)
    }
  }, [])

  const handleTogglePin = async (id: string) => {
    await togglePinContext(id)
    await loadData(false)
  }

  const handleDeleteContext = async (id: string) => {
    await deleteContext(id)
    await loadData(false)
  }

  const handleQuickCopyPrompt = async (ctx: StoredContext) => {
    const target: PlatformId = ctx.sourcePlatform === "claude" ? "chatgpt" : "claude"
    const text = buildPreviewInjectedText(ctx, target, "complete", "markdown", {
      customStyle,
      customResume
    })
    try {
      await navigator.clipboard.writeText(text)
      setCopiedContextId(ctx.id)
      setStatusMessage("✓ Copied context! Paste into your next chat (Ctrl+V)")
      setTimeout(() => {
        setCopiedContextId(null)
        setStatusMessage("")
      }, 2500)
    } catch {
      setStatusMessage("Failed to copy prompt.")
      setTimeout(() => setStatusMessage(""), 2000)
    }
  }

  const handleToggleEnabled = async () => {
    const next = !extensionEnabled
    setExtensionEnabled(next)
    await saveSettings({ extensionEnabled: next })
    setStatusMessage(next ? "Context Bridge turned ON" : "Context Bridge turned OFF")
    setTimeout(() => setStatusMessage(""), 2000)
  }

  const handleSaveSettings = async () => {
    try {
      await saveSettings({
        autoImport,
        autoExpiryHours,
        afterInjectAction,
        customStyle,
        customResume,
        showSwitchSuggestions
      })
      setStatusMessage("Settings saved successfully!")
      setTimeout(() => setStatusMessage(""), 2500)
    } catch (e: any) {
      setStatusMessage(`Error saving settings: ${e.message}`)
      setTimeout(() => setStatusMessage(""), 3500)
    }
  }

  const handleClearAll = async () => {
    if (confirm("Are you sure you want to clear all saved conversations?")) {
      await clearAllData()
      await loadData(false)
      setStatusMessage("All conversation history cleared.")
      setTimeout(() => setStatusMessage(""), 2500)
    }
  }

  const handleExportData = () => {
    const exportPayload = {
      version: appVersion,
      exportedAt: new Date().toISOString(),
      contexts
    }
    const blob = new Blob([JSON.stringify(exportPayload, null, 2)], { type: "application/json" })
    const url = URL.createObjectURL(blob)
    const a = document.createElement("a")
    a.href = url
    a.download = `context-bridge-backup-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    setStatusMessage("Exported conversation backup (.json)!")
    setTimeout(() => setStatusMessage(""), 2500)
  }

  const handleSyncActiveChat = () => {
    if (!activeTabId || activeTabInfo.platform === "unknown" || activeTabInfo.isNewChat) return
    setIsTriggeringSweep(true)
    chrome.tabs.sendMessage(activeTabId, { type: "REQUEST_FULL_SWEEP" }, (res) => {
      setIsTriggeringSweep(false)
      if (!chrome.runtime.lastError && res?.success) {
        setStatusMessage("Full chat sync started on active tab...")
      } else {
        setStatusMessage("Reload the AI tab once, then try syncing again.")
      }
      setTimeout(() => setStatusMessage(""), 3000)
    })
  }

  const openDashboardTab = (chatId?: string) => {
    const baseUrl = chrome.runtime.getURL("tabs/dashboard.html")
    const targetUrl = chatId ? `${baseUrl}?chat=${encodeURIComponent(chatId)}` : baseUrl
    chrome.tabs.create({ url: targetUrl })
  }

  // Filtered & sorted contexts (pinned first, then most recently updated — matching Dashboard)
  const filteredContexts = contexts
    .filter((c) => {
      if (platformFilter === "all") return true
      return c.sourcePlatform === platformFilter
    })
    .filter((c) => {
      if (!searchQuery.trim()) return true
      const q = searchQuery.toLowerCase()
      return (
        c.chatTitle.toLowerCase().includes(q) ||
        (c.stateMemory?.objective && c.stateMemory.objective.toLowerCase().includes(q)) ||
        (c.stateMemory?.currentWork && c.stateMemory.currentWork.toLowerCase().includes(q)) ||
        c.sourcePlatform.toLowerCase().includes(q) ||
        c.turns?.some((t) => (t.text || "").toLowerCase().includes(q)) ||
        c.rawCodeBlocks?.some((b) => (b.code || "").toLowerCase().includes(q))
      )
    })
    .sort((a, b) => {
      if (a.isPinned && !b.isPinned) return -1
      if (!a.isPinned && b.isPinned) return 1
      return (b.updatedAt || 0) - (a.updatedAt || 0)
    })

  return (
    <div className="w-[410px] max-h-[540px] flex flex-col bg-slate-50 text-slate-800 font-sans select-none overflow-hidden border border-slate-200/90 shadow-2xl">
      {/* ===== Header ===== */}
      <header className="bg-white/95 backdrop-blur-md border-b border-slate-200/80 px-4 py-3 flex items-center justify-between shrink-0 shadow-sm">
        <div className="flex items-center space-x-2.5">
          <img
            src={iconSrc}
            alt="Context Bridge"
            className="w-6 h-6 object-contain shrink-0"
          />
          <div>
            <h1 className="text-[13px] font-bold text-slate-900 tracking-tight leading-none">
              Context Bridge
            </h1>
            <span className="text-[11px] text-slate-500 font-medium leading-none block mt-1">
              Cross-platform conversation sync
            </span>
          </div>
        </div>

        <div className="flex items-center space-x-2">
          {/* Master ON/OFF Switch (Hardware Segmented Control) */}
          <div className="flex items-center bg-slate-100 p-0.5 rounded-xl border border-slate-200/90 shadow-sm">
            <button
              type="button"
              onClick={() => !extensionEnabled && handleToggleEnabled()}
              className={`flex items-center space-x-1 px-2.5 py-1 text-[11px] font-bold rounded-lg transition-all cursor-pointer ${
                extensionEnabled
                  ? "bg-slate-900 text-white shadow-sm"
                  : "text-slate-500 hover:text-slate-800"
              }`}
              title="Turn extension ON">
              <IconPower className={`w-3 h-3 ${extensionEnabled ? "text-slate-200" : "text-slate-400"}`} />
              <span>ON</span>
            </button>
            <button
              type="button"
              onClick={() => extensionEnabled && handleToggleEnabled()}
              className={`px-2.5 py-1 text-[11px] font-bold rounded-lg transition-all cursor-pointer ${
                !extensionEnabled
                  ? "bg-white text-slate-900 shadow-sm border border-slate-200"
                  : "text-slate-500 hover:text-slate-800"
              }`}
              title="Turn extension OFF">
              OFF
            </button>
          </div>

          <button
            type="button"
            onClick={() => openDashboardTab()}
            className="flex items-center space-x-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-slate-800 active:scale-95 text-white font-semibold text-xs transition-all cursor-pointer shadow-sm hover:shadow"
            title="Open full-screen dashboard in a new tab">
            <span>Dashboard</span>
            <IconExternal className="w-3.5 h-3.5 text-slate-300" />
          </button>
        </div>
      </header>

      {/* Extension OFF Notification Banner */}
      {!extensionEnabled && (
        <div className="bg-slate-900 text-white px-3.5 py-2 flex items-center justify-between text-xs shrink-0 shadow-sm animate-fade-in">
          <span className="font-semibold text-[11px] text-slate-200">
            Context Bridge is OFF (capturing paused)
          </span>
          <button
            type="button"
            onClick={handleToggleEnabled}
            className="px-2.5 py-1 bg-white text-slate-900 font-bold rounded-lg text-[11px] hover:bg-slate-100 transition-colors cursor-pointer shadow-sm">
            Turn ON
          </button>
        </div>
      )}

      {/* ===== Status Toast ===== */}
      {statusMessage && (
        <div className="bg-indigo-600 text-white text-xs px-3.5 py-2 font-semibold flex items-center justify-between shadow-sm animate-fade-in shrink-0">
          <div className="flex items-center space-x-2">
            <IconCheck className="w-4 h-4 text-white" />
            <span>{statusMessage}</span>
          </div>
          <button
            onClick={() => setStatusMessage("")}
            className="text-white/80 hover:text-white p-0.5 ml-2 cursor-pointer transition-colors"
            title="Dismiss">
            <IconClose className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* ===== Segmented Navigation (Simple & Focused) ===== */}
      <nav className="bg-slate-200/70 p-1 rounded-xl flex items-center space-x-1 mx-3.5 mt-3 mb-2 shrink-0 text-xs font-semibold">
        <button
          onClick={() => setActiveTab("contexts")}
          className={`flex-1 py-1.5 px-3 rounded-lg transition-all flex items-center justify-center space-x-1.5 cursor-pointer ${
            activeTab === "contexts"
              ? "bg-white text-slate-900 shadow-sm font-bold"
              : "text-slate-600 hover:text-slate-900 hover:bg-white/40"
          }`}>
          <span>Saved Chats</span>
          {contexts.length > 0 && (
            <span
              className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold tabular-nums leading-none ${
                activeTab === "contexts"
                  ? "bg-indigo-50 text-indigo-700"
                  : "bg-slate-300/80 text-slate-700"
              }`}>
              {contexts.length}
            </span>
          )}
        </button>

        <button
          onClick={() => setActiveTab("settings")}
          className={`flex-1 py-1.5 px-3 rounded-lg transition-all cursor-pointer text-center ${
            activeTab === "settings"
              ? "bg-white text-slate-900 shadow-sm font-bold"
              : "text-slate-600 hover:text-slate-900 hover:bg-white/40"
          }`}>
          Settings
        </button>
      </nav>

      {/* ===== Main Content Area ===== */}
      <main className="flex-1 overflow-y-auto px-3.5 pb-3 space-y-2.5">
        {/* =================================================================== */}
        {/* TAB 1: SAVED CHATS */}
        {/* =================================================================== */}
        {activeTab === "contexts" && (
          <div className="space-y-2.5">
            {/* Active AI Tab Full-History Sync Strip */}
            {extensionEnabled && activeTabInfo.platform !== "unknown" && !activeTabInfo.isNewChat && activeTabId && (
              <div className="bg-indigo-50/90 border border-indigo-200/80 rounded-xl px-3 py-2 flex items-center justify-between">
                <div className="min-w-0 pr-2">
                  <p className="text-[11px] font-semibold text-indigo-950 truncate capitalize">
                    Active {activeTabInfo.platform === "chatgpt" ? "ChatGPT" : activeTabInfo.platform} thread
                  </p>
                  <p className="text-[10px] text-indigo-700/90 leading-tight">
                    Capture all messages from start to finish
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleSyncActiveChat}
                  disabled={isTriggeringSweep}
                  className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-[11px] font-semibold transition-all cursor-pointer shadow-sm disabled:opacity-50 shrink-0">
                  {isTriggeringSweep ? "Starting..." : "Sync Full Chat"}
                </button>
              </div>
            )}

            {/* Search & Platform Filter Toolbar */}
            <div className="flex items-center space-x-1.5">
              <div className="relative flex-1">
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search chats & messages..."
                  className="w-full bg-white border border-slate-200/90 rounded-xl px-3 py-1.5 text-xs text-slate-800 placeholder-slate-400 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 transition-all shadow-sm font-sans"
                />
                {searchQuery && (
                  <button
                    onClick={() => setSearchQuery("")}
                    className="absolute right-2.5 top-2 text-slate-400 hover:text-slate-600 transition-colors">
                    <IconClose className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>

              {/* Platform Selector */}
              <div className="flex items-center space-x-0.5 shrink-0 bg-slate-100 p-0.5 rounded-xl border border-slate-200">
                {(["all", "claude", "chatgpt", "gemini"] as const).map((plat) => (
                  <button
                    key={plat}
                    onClick={() => setPlatformFilter(plat)}
                    className={`px-2 py-1 text-[10px] font-bold rounded-lg uppercase transition-all cursor-pointer ${
                      platformFilter === plat
                        ? "bg-white text-indigo-700 shadow-sm border border-slate-200/80"
                        : "text-slate-600 hover:text-slate-900"
                    }`}>
                    {plat === "chatgpt" ? "GPT" : plat}
                  </button>
                ))}
              </div>

              {/* Clear All Button */}
              <button
                type="button"
                onClick={handleClearAll}
                disabled={contexts.length === 0}
                className={`px-2.5 py-1 text-[10px] font-bold rounded-xl border transition-all cursor-pointer shrink-0 shadow-sm ${
                  contexts.length > 0
                    ? "text-rose-600 hover:text-rose-700 bg-rose-50 hover:bg-rose-100 border-rose-200/90 hover:shadow active:scale-95"
                    : "text-slate-400 bg-slate-50 border-slate-200 cursor-not-allowed opacity-50"
                }`}
                title="Clear all saved conversations">
                Clear All
              </button>
            </div>

            {/* Context Cards List */}
            {filteredContexts.length === 0 ? (
              <div className="bg-white border border-dashed border-slate-200 rounded-2xl p-6 text-center space-y-2.5">
                <div className="w-10 h-10 mx-auto rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-400">
                  <IconMessageSquare className="w-5 h-5" />
                </div>
                <h3 className="text-xs font-bold text-slate-800">
                  {searchQuery ? "No matching chats found" : "No chats saved yet"}
                </h3>
                <p className="text-[11px] text-slate-500 max-w-xs mx-auto leading-relaxed">
                  Open ChatGPT, Claude, or Gemini in your browser. Context Bridge automatically
                  saves your conversations here!
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredContexts.map((ctx) => {
                  const stats =
                    ctx.statistics ||
                    computeConversationStatistics(ctx.turns || [], ctx.rawCodeBlocks || [], ctx.completeness)
                  const messageCount = stats.messageCount
                  const isPinned = ctx.isPinned
                  const isCopied = copiedContextId === ctx.id

                  const platBadge =
                    ctx.sourcePlatform === "claude"
                      ? { label: "Claude", color: "bg-amber-50 text-amber-900 border-amber-200" }
                      : ctx.sourcePlatform === "chatgpt"
                      ? { label: "ChatGPT", color: "bg-slate-100 text-slate-800 border-slate-300" }
                      : { label: "Gemini", color: "bg-blue-50 text-blue-900 border-blue-200" }

                  return (
                    <article
                      key={ctx.id}
                      className="bg-white rounded-2xl border border-slate-200/80 hover:border-slate-300 shadow-sm hover:shadow transition-all p-3.5 space-y-2.5">
                      {/* Card Header: Platform + Title + Age + Quick Actions */}
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center space-x-2 min-w-0">
                          <span
                            className={`px-2 py-0.5 rounded-md text-[10px] font-bold border shrink-0 ${platBadge.color}`}>
                            {platBadge.label}
                          </span>

                          <h2
                            className="text-[12.5px] font-bold text-slate-900 truncate"
                            title={ctx.chatTitle}>
                            {ctx.chatTitle}
                          </h2>
                        </div>

                        <div className="flex items-center space-x-1 text-[11px] text-slate-400 font-medium shrink-0">
                          {isPinned && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200 inline-flex items-center">
                              <IconPin className="w-2.5 h-2.5 text-amber-600" filled={true} />
                            </span>
                          )}
                          <span className="tabular-nums">{formatAge(ctx.updatedAt)}</span>
                          <button
                            type="button"
                            onClick={() => handleTogglePin(ctx.id)}
                            className={`p-1 rounded-md hover:bg-slate-100 transition-colors cursor-pointer ${
                              isPinned ? "text-amber-500" : "text-slate-400 hover:text-amber-500"
                            }`}
                            title={isPinned ? "Unpin chat" : "Pin chat"}>
                            <IconPin className="w-3.5 h-3.5" filled={isPinned} />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteContext(ctx.id)}
                            className="text-slate-400 hover:text-rose-600 p-1 rounded-md hover:bg-rose-50 cursor-pointer transition-colors"
                            title="Delete chat">
                            <IconClose className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Conversation Snippet: Clean User & Assistant previews */}
                      {ctx.turns && ctx.turns.length > 0 && (
                        <div className="bg-slate-50/90 border border-slate-200/70 rounded-xl p-2.5 text-xs space-y-1.5 font-sans">
                          {(() => {
                            const userTurns = ctx.turns.filter((t) => t.role === "user")
                            const lastUser = userTurns[userTurns.length - 1]
                            const assistantTurns = ctx.turns.filter((t) => t.role === "assistant")
                            const lastAssistant = assistantTurns[assistantTurns.length - 1]

                            return (
                              <>
                                {lastUser && (
                                  <div className="flex items-start space-x-1.5 min-w-0">
                                    <span className="font-semibold text-slate-700 shrink-0 text-[11.5px]">You:</span>
                                    <p className="text-slate-800 text-[11.5px] line-clamp-1 leading-snug flex-1" title={lastUser.text}>
                                      {lastUser.text}
                                    </p>
                                  </div>
                                )}
                                {lastAssistant && (
                                  <div className="flex items-start space-x-1.5 min-w-0 pt-1 border-t border-slate-200/60">
                                    <span className="font-semibold text-indigo-600 shrink-0 text-[11.5px] capitalize">
                                      {platBadge.label}:
                                    </span>
                                    <p className="text-slate-600 text-[11.5px] line-clamp-1 leading-snug flex-1" title={lastAssistant.text}>
                                      {lastAssistant.text}
                                    </p>
                                  </div>
                                )}
                              </>
                            )
                          })()}
                        </div>
                      )}

                      {/* Card Action Bar */}
                      <div className="flex items-center justify-between pt-1 border-t border-slate-100 text-xs">
                        <div className="flex items-center space-x-1.5 min-w-0">
                          <span className="text-slate-600 font-semibold text-[11px] tabular-nums">
                            {messageCount} {messageCount === 1 ? "msg" : "msgs"}
                          </span>
                          {stats.codeBlockCount > 0 && (
                            <span className="text-[10px] font-mono font-semibold text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded-md tabular-nums">
                              {stats.codeBlockCount} code
                            </span>
                          )}
                          {ctx.completeness && ctx.completeness !== "complete" && (
                            <span className="text-[10px] font-semibold text-amber-700 bg-amber-50 border border-amber-200 px-1.5 py-0.5 rounded-md">
                              Partial
                            </span>
                          )}
                        </div>

                        <div className="flex items-center space-x-1.5 shrink-0">
                          {/* Hero Action: Copy Context Button */}
                          <button
                            type="button"
                            onClick={() => handleQuickCopyPrompt(ctx)}
                            className={`px-3 py-1.5 rounded-xl font-semibold text-xs transition-all cursor-pointer flex items-center space-x-1.5 active:scale-95 shadow-sm hover:shadow ${
                              isCopied
                                ? "bg-emerald-600 text-white"
                                : "bg-indigo-600 hover:bg-indigo-700 text-white"
                            }`}
                            title="Copy conversation context to clipboard">
                            {isCopied ? (
                              <>
                                <IconCheck className="w-3.5 h-3.5" />
                                <span>Copied!</span>
                              </>
                            ) : (
                              <>
                                <IconCopy className="w-3.5 h-3.5" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>

                          {/* Secondary: Open in Dashboard */}
                          <button
                            type="button"
                            onClick={() => openDashboardTab(ctx.id)}
                            className="px-2.5 py-1.5 rounded-xl font-semibold text-xs bg-slate-100 hover:bg-slate-200 text-slate-700 transition-colors cursor-pointer flex items-center space-x-1"
                            title="View full conversation in Dashboard">
                            <span>Open</span>
                            <IconExternal className="w-3 h-3 text-slate-500" />
                          </button>
                        </div>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* =================================================================== */}
        {/* TAB 2: SETTINGS (SIMPLE, CLEAN & ACCESSIBLE) */}
        {/* =================================================================== */}
        {activeTab === "settings" && (
          <div className="space-y-3">
            {/* Master Extension Power Status */}
            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-sm p-4 flex items-center justify-between">
              <div>
                <div className="flex items-center space-x-2">
                  <h2 className="text-xs font-bold text-slate-900">
                    Extension Power
                  </h2>
                  <span
                    className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                      extensionEnabled
                        ? "bg-slate-900 text-white"
                        : "bg-slate-100 text-slate-600 border border-slate-200"
                    }`}>
                    {extensionEnabled ? "ACTIVE" : "PAUSED"}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                  {extensionEnabled
                    ? "Context Bridge is active and saving conversations across tabs."
                    : "Context Bridge is paused. Auto-saving and overlays are suspended."}
                </p>
              </div>

              {/* Modern Sliding Toggle Switch */}
              <button
                type="button"
                role="switch"
                aria-checked={extensionEnabled}
                onClick={handleToggleEnabled}
                className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ml-4 ${
                  extensionEnabled ? "bg-slate-900" : "bg-slate-200"
                }`}
                title={extensionEnabled ? "Click to turn OFF" : "Click to turn ON"}>
                <span className="sr-only">Toggle Extension Power</span>
                <span
                  aria-hidden="true"
                  className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-md ring-0 transition duration-200 ease-in-out ${
                    extensionEnabled ? "translate-x-5" : "translate-x-0"
                  }`}
                />
              </button>
            </div>

            {/* Retention Selector */}
            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-sm p-4 space-y-2.5">
              <h2 className="text-xs font-bold text-slate-900">Keep Inactive Chats For</h2>
              <div className="grid grid-cols-4 gap-2">
                {[
                  { label: "24h", hours: 24 },
                  { label: "3 Days", hours: 72 },
                  { label: "7 Days", hours: 168 },
                  { label: "Forever", hours: 0 }
                ].map((opt) => (
                  <button
                    key={opt.hours}
                    type="button"
                    onClick={async () => {
                      setAutoExpiryHours(opt.hours)
                      await saveSettings({ autoExpiryHours: opt.hours })
                      setStatusMessage(`Chat retention set to ${opt.label}`)
                      setTimeout(() => setStatusMessage(""), 2200)
                    }}
                    className={`py-1.5 text-xs font-semibold rounded-xl border text-center transition-all cursor-pointer ${
                      autoExpiryHours === opt.hours
                        ? "bg-indigo-50 border-indigo-400 text-indigo-700 shadow-sm font-bold"
                        : "bg-slate-50 border-slate-200 text-slate-600 hover:text-slate-900"
                    }`}>
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Data Management Actions */}
            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-sm p-4 space-y-3">
              <h2 className="text-xs font-bold text-slate-900">Data & Backup</h2>
              <p className="text-[11px] text-slate-500 leading-relaxed">
                All data is stored 100% locally on your computer. You can export a backup (.json) anytime.
              </p>

              <div className="pt-1">
                <button
                  type="button"
                  onClick={handleExportData}
                  className="w-full py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs rounded-xl border border-slate-200 transition-all cursor-pointer flex items-center justify-center space-x-2">
                  <span>Export Backup (.json)</span>
                </button>
              </div>
            </div>

            {/* Collapsible Diagnostics & Developer Tools */}
            <div className="bg-white rounded-2xl border border-slate-200/90 shadow-sm p-4 space-y-2.5">
              <div
                onClick={() => setShowDevDiagnostics(!showDevDiagnostics)}
                className="flex items-center justify-between cursor-pointer select-none">
                <h2 className="text-xs font-bold text-slate-700">Developer Diagnostics</h2>
                <span className="text-xs font-bold text-indigo-600">
                  {showDevDiagnostics ? "▲ Hide" : "▼ Show"}
                </span>
              </div>

              {showDevDiagnostics && (
                <div className="space-y-3 pt-2 border-t border-slate-100 text-xs">
                  <div className="flex items-center justify-between text-slate-600">
                    <span>Active Platform:</span>
                    <span className="font-bold font-mono text-slate-800 uppercase">
                      {activeTabInfo.platform}
                    </span>
                  </div>
                  <div className="flex items-center justify-between text-slate-600">
                    <span>Chat ID:</span>
                    <span className="font-mono text-slate-800 truncate max-w-[180px]">
                      {activeTabInfo.chatId || "none"}
                    </span>
                  </div>

                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={runHealthCheck}
                      className="w-full py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 font-semibold text-[11px] rounded-lg border border-slate-200 transition-all cursor-pointer">
                      Check Adapters
                    </button>
                    {healthReports.length > 0 && (
                      <div className="mt-2 space-y-1">
                        {healthReports.map((hr, idx) => (
                          <div key={idx} className="p-2 bg-slate-50 rounded border border-slate-200">
                            <div className="flex items-center justify-between text-[11px] font-semibold">
                              <span className="capitalize text-slate-700">{hr.platform}</span>
                              <span className={hr.ok ? "text-emerald-600" : "text-amber-600"}>
                                {hr.ok ? "Compatible" : "Issues Detected"}
                              </span>
                            </div>
                            {hr.issues.length > 0 && (
                              <ul className="mt-1 text-[10px] text-amber-700 list-disc list-inside space-y-0.5">
                                {hr.issues.map((issue, i) => (
                                  <li key={i}>{issue}</li>
                                ))}
                              </ul>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      {/* ===== Footer ===== */}
      <footer className="bg-white/90 border-t border-slate-200/80 px-4 py-2.5 flex items-center justify-between text-[11px] text-slate-500 font-sans shrink-0">
        <span>Context Bridge {extensionEnabled ? "Active" : "OFF"}</span>
        <span className="font-mono tabular-nums">v{appVersion}</span>
      </footer>
    </div>
  )
}
