import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Outlet, useLocation, useNavigate } from "react-router-dom"
import { cn } from "@/lib/utils"
import { CircleHelp, Megaphone, LogOut, PanelRightOpen, PanelRightClose, RefreshCw, UserCog, X } from "lucide-react"
import { toast } from "@/lib/toast.jsx"

import OrgSelectionBanner from "@/components/OrgSelectionBanner.jsx"
import ChangelogModal from "@/components/ChangelogModal"
import PageLayout from "@/components/ui/PageLayout.jsx"
import AppErrorBoundary from "@/components/AppErrorBoundary.jsx"
import { useLeaveGuard } from "@/hooks/useLeaveGuard.jsx"
import { noteHistoryEntry, setBackQuestion } from "@/lib/back-guard.js"
import { releasePageAfterNavigation } from "@/lib/release-page.js"
import { useAuth } from "@/auth/AuthContext.jsx"
import { useOrg } from "@/org/OrgContext.jsx"
import NewSessionModal from "@/features/sessions/components/NewSessionModal.jsx"
import { SessionModalContext } from "@/features/sessions/context/SessionModalContext.jsx"
import { useSessionReportsEnabled } from "@/features/sessions/config/session-reports-permission.js"
import OrgLogo from "@/components/layout/OrgLogo.jsx"
import { WelcomeTour } from "@/features/onboarding/components/WelcomeTour.jsx"
import CustomTourRenderer from "@/features/onboarding/components/CustomTourRenderer.jsx"
import { AccessibilityProvider } from "@/features/accessibility/AccessibilityProvider.jsx"
import AccessibilityButton from "@/features/accessibility/AccessibilityButton.jsx"
import SkipLink from "@/features/accessibility/SkipLink.jsx"

import Sidebar from "@/components/layout/Sidebar.jsx"
import MobileNav from "@/components/layout/MobileNav.jsx"
import { ImpersonationProvider } from "@/admin/impersonation/ImpersonationContext.jsx"
import ImpersonationBanner from "@/admin/ui/ImpersonationBanner.jsx"
import AnnouncementBanner from "@/components/AnnouncementBanner.jsx"

const INACTIVE_REFRESH_PROMPT_MS = 5 * 60 * 1000

export default function AppShell({ children }) {
  const { signOut } = useAuth()
  const { activeOrg } = useOrg()
  const navigate = useNavigate()
  const { confirmLeave, leaveDialog } = useLeaveGuard()
  const [isChangelogOpen, setIsChangelogOpen] = useState(false)
  const [isSidebarHidden, setIsSidebarHidden] = useState(() => {
    if (typeof window === 'undefined') return false
    return window.localStorage.getItem('app:sidebarHidden') === 'true'
  })
  const sessionReportsEnabled = useSessionReportsEnabled()
  const [sessionModalState, setSessionModalState] = useState({
    isOpen: false,
    lessonParticipantId: '',
    studentName: '',
    serviceName: '',
    lessonDateTime: '',
    continuationQueue: [],
    onCreated: null,
  })
  const [showRefreshSuggestion, setShowRefreshSuggestion] = useState(false)
  const hiddenAtRef = useRef(null)

  useLayoutEffect(() => {
    if (typeof window === 'undefined') return
    window.localStorage.setItem('app:sidebarHidden', isSidebarHidden ? 'true' : 'false')
  }, [isSidebarHidden])

  const openSessionReportModal = useCallback((options = {}) => {
    if (!sessionReportsEnabled) return
    const {
      lessonParticipantId = '',
      studentName = '',
      serviceName = '',
      lessonDateTime = '',
      continuationQueue = [],
      onCreated = null,
    } = options
    if (!lessonParticipantId) return
    setSessionModalState({
      isOpen: true,
      lessonParticipantId,
      studentName,
      serviceName,
      lessonDateTime,
      continuationQueue: Array.isArray(continuationQueue) ? continuationQueue : [],
      onCreated: typeof onCreated === 'function' ? onCreated : null,
    })
  }, [sessionReportsEnabled])

  const closeSessionReportModal = useCallback(() => {
    setSessionModalState({
      isOpen: false,
      lessonParticipantId: '',
      studentName: '',
      serviceName: '',
      lessonDateTime: '',
      continuationQueue: [],
      onCreated: null,
    })
  }, [])

  const continueToNextSessionReport = useCallback(() => {
    const [nextReport, ...remainingQueue] = sessionModalState.continuationQueue || []
    if (!nextReport?.lessonParticipantId) return
    openSessionReportModal({
      ...nextReport,
      continuationQueue: remainingQueue,
      onCreated: sessionModalState.onCreated,
    })
  }, [openSessionReportModal, sessionModalState.continuationQueue, sessionModalState.onCreated])

  const sessionModalContextValue = useMemo(() => ({
    openSessionReportModal,
    closeSessionReportModal,
    isSessionReportModalOpen: sessionModalState.isOpen,
    sessionReportModalContext: sessionModalState.isOpen ? {
      lessonParticipantId: sessionModalState.lessonParticipantId,
      studentName: sessionModalState.studentName,
      serviceName: sessionModalState.serviceName,
      lessonDateTime: sessionModalState.lessonDateTime,
      continuationQueue: sessionModalState.continuationQueue,
    } : null,
  }), [openSessionReportModal, closeSessionReportModal, sessionModalState])

  // The back button asks too, like the menu. The report window lives here and not in the page, so it
  // is closed with it.
  const location = useLocation()
  useEffect(() => {
    setBackQuestion((leave) => confirmLeave(() => {
      closeSessionReportModal()
      leave()
    }))
    return () => setBackQuestion(null)
  }, [closeSessionReportModal, confirmLeave])
  useEffect(() => { noteHistoryEntry() }, [location])
  useEffect(() => releasePageAfterNavigation(), [location])

  // A new screen starts from its top; a tab inside the same card keeps its place.
  const screen = location.pathname.split('/').slice(0, 3).join('/')
  useEffect(() => {
    document.getElementById('main-content')?.scrollTo({ top: 0 })
    window.scrollTo({ top: 0 })
  }, [screen])

  // The guide opens on the topics of the screen it was opened from.
  const openGuide = () => confirmLeave(() => navigate('/guide', { state: { from: location.pathname } }))

  const handleSignOut = async () => {
    try {
      await signOut()
    } catch (error) {
      console.error("Sign-out failed", error)
      toast.apiError(error, { fallback: "ההתנתקות נכשלה. אפשר לנסות שוב." })
    }
  }

  const shellRef = useRef(null)
  const headerRef = useRef(null)

  useLayoutEffect(() => {
    const shellElement = shellRef.current
    const headerElement = headerRef.current

    if (!shellElement || !headerElement) {
      return
    }

    const updateHeaderHeight = () => {
      const rect = headerElement.getBoundingClientRect()
      const height = Math.max(0, Math.round(rect.height))
      shellElement.style.setProperty("--app-shell-header-height", `${height}px`)
    }

    let frameId = null
    const scheduleUpdate = () => {
      if (frameId) {
        cancelAnimationFrame(frameId)
      }
      frameId = requestAnimationFrame(updateHeaderHeight)
    }

    scheduleUpdate()

    if (typeof ResizeObserver !== "undefined") {
      const resizeObserver = new ResizeObserver(scheduleUpdate)
      resizeObserver.observe(headerElement)
      const cleanupObserver = () => resizeObserver.disconnect()
      const cleanupResize = () => {
        if (typeof window !== "undefined") {
          window.removeEventListener("resize", scheduleUpdate)
        }
      }

      if (typeof window !== "undefined") {
        window.addEventListener("resize", scheduleUpdate)
      }

      return () => {
        if (frameId) {
          cancelAnimationFrame(frameId)
        }
        cleanupResize()
        cleanupObserver()
      }
    }

    if (typeof window !== "undefined") {
      window.addEventListener("resize", scheduleUpdate)
    }

    return () => {
      if (frameId) {
        cancelAnimationFrame(frameId)
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("resize", scheduleUpdate)
      }
    }
  }, [])

  const isCalendarPage = location.pathname === '/calendar'

  useEffect(() => {
    if (typeof document === 'undefined') {
      return undefined
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now()
        return
      }

      if (document.visibilityState !== 'visible') {
        return
      }

      if (!hiddenAtRef.current) {
        return
      }

      const hiddenDuration = Date.now() - hiddenAtRef.current
      hiddenAtRef.current = null

      if (hiddenDuration >= INACTIVE_REFRESH_PROMPT_MS) {
        setShowRefreshSuggestion(true)
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [])

  const handleRefreshSuggestion = useCallback(() => {
    if (typeof window !== 'undefined') {
      window.location.reload()
    }
  }, [])

  const content = (
    <AppErrorBoundary scope="page" resetKey={location.pathname}>
      {children ?? <Outlet />}
    </AppErrorBoundary>
  )
  const useCustomLayout = isCalendarPage

  return (
    <ImpersonationProvider>
    <SessionModalContext.Provider value={sessionModalContextValue}>
      <AccessibilityProvider>
      <div ref={shellRef} className="flex min-h-screen bg-background text-foreground overflow-x-hidden">
        <SkipLink />
        <Sidebar confirmLeave={confirmLeave} hidden={isSidebarHidden} onToggleHidden={() => setIsSidebarHidden((prev) => !prev)} />
        <div className={cn(
          "relative flex min-w-0 flex-1 flex-col pb-[calc(3.75rem+env(safe-area-inset-bottom))] md:h-screen md:overflow-hidden md:pb-0 print:!h-auto print:!overflow-visible print:!pb-0",
          // The calendar scrolls inside its own box, so on a phone it gets exactly the free height.
          isCalendarPage && "h-[100dvh] overflow-hidden",
        )}>
          <header
            ref={headerRef}
            className="sticky top-0 z-20 border-b print:!hidden border-border bg-surface/80 px-sm py-1 backdrop-blur md:border-none md:bg-transparent md:px-md md:py-sm"
          >
            <div className="flex items-center gap-xs">
              <div className="flex min-w-0 items-center gap-xs sm:gap-sm">
                <button
                  type="button"
                  onClick={() => setIsSidebarHidden((prev) => !prev)}
                  className="hidden md:inline-flex min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-full border border-border bg-surface p-2 text-neutral-600 transition hover:bg-neutral-100"
                  aria-label={isSidebarHidden ? 'הצגת סרגל הצד' : 'הסתרת סרגל הצד'}
                >
                  {isSidebarHidden ? (
                    <>
                      <PanelRightOpen className="h-5 w-5" aria-hidden="true" />
                      <span className="text-sm">תפריט</span>
                    </>
                  ) : (
                    <PanelRightClose className="h-5 w-5" aria-hidden="true" />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => confirmLeave(() => navigate('/select-org'))}
                  className="shrink-0 rounded-2xl transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30"
                  aria-label="בחירת ארגון"
                >
                  <OrgLogo />
                </button>
                <div
                  className="flex min-h-[44px] min-w-0 items-center text-sm font-semibold text-foreground md:rounded-full md:border md:border-border md:bg-surface md:px-md md:py-xs"
                  title={activeOrg?.name || undefined}
                >
                  {activeOrg?.name ? <span className="hidden shrink-0 sm:inline">ארגון:&nbsp;</span> : null}
                  <bdi className="truncate">{activeOrg?.name || "בחירת ארגון"}</bdi>
                </div>
              </div>
              <div className="flex min-w-0 flex-1 items-center justify-center sm:px-xs">
                <AnnouncementBanner />
              </div>
              <div className="flex shrink-0 items-center gap-xs">
                <AccessibilityButton />
                <button
                  type="button"
                  onClick={openGuide}
                  className="hidden min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-full border border-border bg-surface px-sm py-xs text-xs font-medium text-neutral-600 transition hover:bg-neutral-100 md:inline-flex"
                >
                  <CircleHelp className="h-4 w-4" aria-hidden="true" />
                  <span>מדריך</span>
                </button>
                <button
                  type="button"
                  onClick={() => confirmLeave(() => navigate('/account'))}
                  className="hidden min-h-[44px] min-w-[44px] items-center justify-center rounded-full border border-border bg-surface p-2 text-neutral-600 transition hover:bg-neutral-100 md:inline-flex"
                  aria-label="הגדרות אישיות"
                >
                  <UserCog className="h-5 w-5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => setIsChangelogOpen(true)}
                  aria-label="עדכונים"
                  className="hidden min-h-[44px] min-w-[44px] items-center justify-center gap-1 rounded-full border border-border px-sm py-xs text-xs font-medium text-neutral-600 transition hover:bg-neutral-100 md:inline-flex"
                >
                  <Megaphone className="h-4 w-4" aria-hidden="true" />
                  <span>עדכונים</span>
                </button>
                <button
                  type="button"
                  onClick={() => confirmLeave(handleSignOut)}
                  className="hidden min-h-[44px] min-w-[44px] items-center justify-center rounded-full bg-neutral-100 p-2 text-neutral-600 transition hover:bg-neutral-200 md:inline-flex"
                  aria-label="התנתקות"
                >
                  <LogOut className="h-5 w-5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </header>

          <ImpersonationBanner />
          <OrgSelectionBanner />
          {showRefreshSuggestion ? (
            <div className="mx-sm mt-2 rounded-2xl border border-blue-200 bg-blue-50 px-sm py-sm text-sm text-blue-950 md:mx-md">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  חזרתם אחרי כמה דקות. כדי לראות את השינויים האחרונים במערכת, מומלץ לרענן את המסך.
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleRefreshSuggestion}
                    className="inline-flex min-h-[40px] items-center gap-2 rounded-full border border-blue-300 bg-white px-3 py-2 text-xs font-semibold text-blue-900 transition hover:bg-blue-100"
                  >
                    <RefreshCw className="h-4 w-4" aria-hidden="true" />
                    רענון עכשיו
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowRefreshSuggestion(false)}
                    className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-full border border-blue-200 bg-blue-100 text-blue-800 transition hover:bg-blue-200"
                    aria-label="סגירת ההצעה לרענון"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          <main id="main-content" tabIndex={-1} className={cn("flex-1 focus:outline-none print:!overflow-visible", isCalendarPage ? "overflow-hidden flex flex-col" : "overflow-y-auto")}>
            {useCustomLayout ? (
              content
            ) : (
              <PageLayout
                fullHeight={false}
                className="min-h-full pb-0"
                contentClassName="pb-md"
                headerClassName="pb-sm"
              >
                {content}
              </PageLayout>
            )}
          </main>
        </div>
        <MobileNav confirmLeave={confirmLeave} onOpenGuide={openGuide} onOpenChangelog={() => setIsChangelogOpen(true)} onSignOut={handleSignOut} />
        {leaveDialog}
        <WelcomeTour />
        <CustomTourRenderer />

        <ChangelogModal open={isChangelogOpen} onClose={() => setIsChangelogOpen(false)} />
        {sessionReportsEnabled ? (
          <NewSessionModal
            open={sessionModalState.isOpen}
            onClose={closeSessionReportModal}
            lessonParticipantId={sessionModalState.lessonParticipantId}
            studentName={sessionModalState.studentName}
            serviceName={sessionModalState.serviceName}
            lessonDateTime={sessionModalState.lessonDateTime}
            continuationQueue={sessionModalState.continuationQueue}
            onContinueToNext={continueToNextSessionReport}
            onCreated={sessionModalState.onCreated}
          />
        ) : null}
      </div>
      </AccessibilityProvider>
    </SessionModalContext.Provider>
    </ImpersonationProvider>
  )
}
