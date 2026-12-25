import React, { useCallback, useEffect, useRef, useState } from 'react';
import { authenticatedFetch } from '@/lib/api-client.js';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { EnhancedDialogHeader } from '@/components/ui/DialogHeader';
import { Sparkles, ShieldCheck, Tag, EyeOff, HardDrive, FileText, Briefcase, History, CalendarClock } from 'lucide-react';
import LocalExportImportManager from '@/components/settings/LocalExportImportManager.jsx';
import LogoManager from '@/components/settings/LogoManager.jsx';
import TagsManager from '@/components/settings/TagsManager.jsx';
import StudentVisibilitySettings from '@/components/settings/StudentVisibilitySettings.jsx';
import StorageSettingsCard from '@/components/settings/StorageSettingsCard.jsx';
import DocumentRulesManager from '@/components/settings/DocumentRulesManager.jsx';
import MyInstructorDocuments from '@/components/settings/MyInstructorDocuments.jsx';
import OrgDocumentsManager from '@/components/settings/OrgDocumentsManager.jsx';
import AuditLogViewer from '@/components/settings/AuditLogViewer.jsx';
import BillingSettingsWorkspace from '@/features/finance/components/BillingSettingsWorkspace.jsx';
import LeaveDefaultSettings from '@/features/finance/components/LeaveDefaultSettings.jsx';
import { fetchSettingsValue } from '@/features/settings/api/settings.js';
import { upsertSetting } from '@/features/settings/api/settings.js';
import { useBillingPolicies } from '@/features/finance/hooks/useBillingPolicies.js';
import { OnboardingCard } from '@/features/onboarding/components/OnboardingCard.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import PageLayout from '@/components/ui/PageLayout.jsx';

export default function Settings() {
  const { activeOrg, activeOrgId, orgSettings, refreshOrganizations } = useOrg();
  const { authClient, user, loading, session } = useSupabase();
  const orgReady = Boolean(session && activeOrgId);
  const membershipRole = activeOrg?.membership?.role ?? null;
  const normalizedRole = typeof membershipRole === 'string' ? membershipRole.trim().toLowerCase() : '';
  const canManageSessionForm = normalizedRole === 'admin' || normalizedRole === 'owner';
  const orgIdSyncCompletedRef = useRef(new Set());
  const orgIdSyncInFlightRef = useRef(new Set());
  const [selectedModule, setSelectedModule] = useState(null); // 'localExport' | 'logo' | 'tags' | 'studentVisibility' | 'storage' | 'documents' | 'orgDocuments' | 'myDocuments' | 'auditLogs' | 'billingSettings' | 'leaveDefault'
  const [orgDocsVisibility, setOrgDocsVisibility] = useState(false);
  const [isInstructor, setIsInstructor] = useState(false);
  // Dated settings: read and saved as versions from a date (dated-settings.js on the server).
  const billingPolicies = useBillingPolicies({
    session,
    orgId: activeOrgId,
    enabled: canManageSessionForm,
  });

  const orgPermissions = orgSettings.permissions;
  const localExportEnabled = orgPermissions.backup_local_enabled === true;
  const logoEnabled = orgPermissions.logo_enabled === true;
  // storage_access_level is false, or one of byos_only, managed_only, all
  const storageEnabled = Boolean(orgPermissions.storage_access_level);

  // Adds the permissions the organisation does not have yet; the ones already set keep their value.
  const addMissingPermissions = useCallback(async () => {
    await authenticatedFetch('organizations', {
      method: 'PATCH',
      body: { org_id: activeOrgId, add_default_permissions: true },
    });
    await refreshOrganizations({ keepSelection: true });
  }, [activeOrgId, refreshOrganizations]);

  useEffect(() => {
    if (!activeOrgId || !canManageSessionForm) return;
    addMissingPermissions().catch((error) => {
      console.error('Failed to add missing permissions', error);
    });
  }, [activeOrgId, canManageSessionForm, addMissingPermissions]);

  // Check if current user is an instructor (with caching)
  useEffect(() => {
    if (!user?.id || !orgReady) {
      setIsInstructor(false);
      return;
    }

    let isCancelled = false;
    const checkInstructorStatus = async () => {
      const cacheKey = `instructor_status_${activeOrgId}_${user.id}`;
      
      // Check cache first (valid for 5 minutes)
      try {
        const cached = localStorage.getItem(cacheKey);
        if (cached) {
          const { isInstructor: cachedValue, timestamp } = JSON.parse(cached);
          const age = Date.now() - timestamp;
          if (age < 5 * 60 * 1000) { // 5 minutes
            if (!isCancelled) setIsInstructor(cachedValue);
            return;
          }
        }
      } catch (e) {
        console.warn('[Settings] Cache read error:', e);
      }

      try {
        const response = await fetch(`/api/instructors?org_id=${activeOrgId}`, {
          headers: {
            'Authorization': `Bearer ${session.access_token}`,
            'X-Supabase-Authorization': `Bearer ${session.access_token}`,
            'x-supabase-authorization': `Bearer ${session.access_token}`,
            'x-supabase-auth': `Bearer ${session.access_token}`,
          },
        });

        if (isCancelled) return;
        if (response.ok) {
          const instructors = await response.json();
          // Check if current user exists in the instructors list
          const isInstructorRecord = Array.isArray(instructors) && 
            instructors.some(instructor => instructor.id === user.id);
          if (!isCancelled) setIsInstructor(isInstructorRecord);
          
          // Cache the result
          try {
            localStorage.setItem(cacheKey, JSON.stringify({
              isInstructor: isInstructorRecord,
              timestamp: Date.now()
            }));
          } catch (e) {
            console.warn('[Settings] Cache write error:', e);
          }
        } else {
          if (!isCancelled) setIsInstructor(false);
        }
      } catch (error) {
        console.error('[Settings] Error checking instructor status:', error);
        if (!isCancelled) setIsInstructor(false);
      }
    };

    checkInstructorStatus();
    return () => { isCancelled = true; };
  }, [user?.id, session, activeOrgId, orgReady]);

  // Fetch org documents visibility setting
  useEffect(() => {
    const isAdmin = normalizedRole === 'admin' || normalizedRole === 'owner';
    
    if (!session || !activeOrgId || isAdmin) {
      // Admins always see the card, so set to true for them
      setOrgDocsVisibility(isAdmin);
      return;
    }

    let isCancelled = false;
    const loadVisibility = async () => {
      try {
        const response = await fetchSettingsValue({
          session,
          orgId: activeOrgId,
          key: 'org_documents_member_visibility',
        });
        if (!isCancelled) setOrgDocsVisibility(response?.value === true || response?.value === 'true');
      } catch (error) {
        console.error('Failed to load org docs visibility:', error);
        if (!isCancelled) setOrgDocsVisibility(false);
      }
    };

    loadVisibility();
    return () => { isCancelled = true; };
  }, [session, activeOrgId, normalizedRole]);

  // Save org_id to Settings table for migration script
  useEffect(() => {
    if (!session || !activeOrgId) return;

    const completedSet = orgIdSyncCompletedRef.current;
    const inFlightSet = orgIdSyncInFlightRef.current;

    if (completedSet.has(activeOrgId) || inFlightSet.has(activeOrgId)) {
      return;
    }

    inFlightSet.add(activeOrgId);
    let isCancelled = false;

    const saveOrgId = async () => {
      try {
        const existingOrgIdSetting = await fetchSettingsValue({
          session,
          orgId: activeOrgId,
          key: '_system_org_id',
        });

        if (isCancelled) {
          return;
        }

        const existingValue = typeof existingOrgIdSetting?.value === 'string'
          ? existingOrgIdSetting.value.trim()
          : existingOrgIdSetting?.value;

        const shouldUpsert = !existingOrgIdSetting?.exists || existingValue !== activeOrgId;

        if (shouldUpsert) {
          await upsertSetting({
            session,
            orgId: activeOrgId,
            key: '_system_org_id',
            value: activeOrgId,
          });

          if (!isCancelled) {
            console.log('[Settings] Org ID saved to Settings table:', activeOrgId);
          }
        } else {
          console.log('[Settings] Org ID already synced in Settings table:', activeOrgId);
        }

        if (!isCancelled) {
          completedSet.add(activeOrgId);
        }
      } catch (error) {
        // Silently fail - this is a helper for migration, not critical for app functionality
        console.warn('[Settings] Failed to save org_id to Settings:', error);
      } finally {
        inFlightSet.delete(activeOrgId);
      }
    };

    saveOrgId();

    return () => {
      isCancelled = true;
      inFlightSet.delete(activeOrgId);
    };
  }, [session, activeOrgId]);

  const handleModuleDialogChange = (open) => {
    if (!open) {
      setSelectedModule(null);
    }
  };

  if (loading || !authClient) {
    return (
      <div className="p-6 text-center text-slate-500">
        טוענים את ההגדרות...
      </div>
    );
  }

  if (!user) {
    return (
      <div className="p-6 text-center text-slate-500">
        יש להתחבר כדי להגדיר את הארגון.
      </div>
    );
  }

  return (
    <PageLayout
      title="הגדרות הארגון"
      description="ההגדרות של הארגון הפעיל: חיוב, חופשה, מסמכים, תגיות, אחסון וייצוא."
      contentClassName="space-y-md md:space-y-lg"
    >

        {/* Onboarding Tour Card - Available to all users */}
        <div className="settings-tiles w-full">
          <OnboardingCard />
        </div>

        {/* Selector grid - only visible to admin/owner */}
        {canManageSessionForm && (
        <div className="settings-tiles grid w-full gap-2 sm:gap-5 md:grid-cols-2 lg:grid-cols-3">
          {/* Student Visibility Card */}
          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02] flex flex-col">
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className="rounded-lg bg-sky-100 p-2 text-sky-600 transition-colors group-hover:bg-sky-600 group-hover:text-white">
                  <EyeOff className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className="text-lg font-bold text-slate-900">
                  תצוגת תלמידים לא פעילים
                </CardTitle>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[2.5rem]">
                הגדרת הגישה של מדריכים לתלמידים שסומנו כלא פעילים במערכת.
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button
                size="sm"
                className="w-full gap-2"
                onClick={() => setSelectedModule('studentVisibility')}
                disabled={!canManageSessionForm || !orgReady}
                variant={(!canManageSessionForm || !orgReady) ? 'secondary' : 'default'}
              >
                <EyeOff className="h-4 w-4" /> ניהול תצוגת תלמידים
              </Button>
            </CardContent>
          </Card>

          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02] flex flex-col">
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className="rounded-lg bg-indigo-100 p-2 text-indigo-600 transition-colors group-hover:bg-indigo-600 group-hover:text-white">
                  <Briefcase className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className="text-lg font-bold text-slate-900">
                  חיובים וגורמים מממנים
                </CardTitle>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[2.5rem]">
                מדיניות חיוב שיעורים, הגדרת גורמים מממנים ומסלולי מימון קבועים.
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button
                size="sm"
                className="w-full gap-2"
                onClick={() => setSelectedModule('billingSettings')}
                disabled={!canManageSessionForm || !orgReady}
                variant={(!canManageSessionForm || !orgReady) ? 'secondary' : 'default'}
              >
                <Briefcase className="h-4 w-4" /> פתיחת הגדרות חיוב
              </Button>
            </CardContent>
          </Card>

          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02] flex flex-col">
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className="rounded-lg bg-emerald-100 p-2 text-emerald-600 transition-colors group-hover:bg-emerald-600 group-hover:text-white">
                  <CalendarClock className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className="text-lg font-bold text-slate-900">
                  חופשה
                </CardTitle>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[2.5rem]">
                כמה ימי חופשה מגיעים לעובדים בשנה, וכמה משלמים על יום חופשה.
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button
                size="sm"
                className="w-full gap-2"
                onClick={() => setSelectedModule('leaveDefault')}
                disabled={!canManageSessionForm || !orgReady}
                variant={(!canManageSessionForm || !orgReady) ? 'secondary' : 'default'}
              >
                <CalendarClock className="h-4 w-4" /> פתיחת הגדרות חופשה
              </Button>
            </CardContent>
          </Card>

          {/* Local Export & Import Card */}
          <Card className={`group relative w-full overflow-hidden border-0 shadow-md transition-all duration-200 flex flex-col ${
            localExportEnabled ? 'bg-white/80 hover:shadow-xl hover:scale-[1.02]' : 'bg-slate-50 opacity-75'
          }`}>
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className={`rounded-lg p-2 transition-colors ${
                  localExportEnabled 
                    ? 'bg-slate-100 text-slate-700 group-hover:bg-slate-700 group-hover:text-white' 
                    : 'bg-slate-200 text-slate-400'
                }`}>
                  <ShieldCheck className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className={`text-lg font-bold ${localExportEnabled ? 'text-slate-900' : 'text-slate-500'}`}>
                  ייצוא וייבוא מקומי
                </CardTitle>
              </div>
              <p className={`text-sm leading-relaxed min-h-[2.5rem] ${localExportEnabled ? 'text-slate-600' : 'text-slate-500'}`}>
                {localExportEnabled 
                  ? 'כלי עזר לייצוא JSON מקומי ולייבוא לא הרסני של נתוני הארגון'
                  : 'ייצוא/ייבוא מקומי אינו זמין. נא לפנות לתמיכה על מנת לבחון הפעלת הפונקציה'
                }
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button 
                size="sm" 
                className="w-full gap-2" 
                onClick={() => setSelectedModule('localExport')} 
                disabled={!canManageSessionForm || !localExportEnabled}
                variant={(!canManageSessionForm || !localExportEnabled) ? 'secondary' : 'default'}
              >
                <ShieldCheck className="h-4 w-4" /> ניהול ייצוא/ייבוא
              </Button>
            </CardContent>
          </Card>

          {/* Custom Logo Card */}
          <Card className={`group relative w-full overflow-hidden border-0 shadow-md transition-all duration-200 flex flex-col ${
            logoEnabled ? 'bg-white/80 hover:shadow-xl hover:scale-[1.02]' : 'bg-slate-50 opacity-75'
          }`}>
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className={`rounded-lg p-2 transition-colors ${
                  logoEnabled 
                    ? 'bg-pink-100 text-pink-600 group-hover:bg-pink-600 group-hover:text-white' 
                    : 'bg-slate-200 text-slate-400'
                }`}>
                  <Sparkles className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className={`text-lg font-bold ${logoEnabled ? 'text-slate-900' : 'text-slate-500'}`}>
                  לוגו מותאם אישית
                </CardTitle>
              </div>
              <p className={`text-sm leading-relaxed min-h-[2.5rem] ${logoEnabled ? 'text-slate-600' : 'text-slate-500'}`}>
                {logoEnabled 
                  ? 'הגדרת כתובת URL של לוגו מותאם אישית שיוצג ברחבי האפליקציה'
                  : 'לוגו מותאם אישית אינו זמין. נא לפנות לתמיכה'
                }
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button 
                size="sm" 
                className="w-full gap-2" 
                onClick={() => setSelectedModule('logo')} 
                disabled={!canManageSessionForm || !logoEnabled}
                variant={(!canManageSessionForm || !logoEnabled) ? 'secondary' : 'default'}
              >
                <Sparkles className="h-4 w-4" /> ניהול לוגו
              </Button>
            </CardContent>
          </Card>

          {/* Tags and Types Manager Card */}
          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02] flex flex-col">
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className="rounded-lg bg-teal-100 p-2 text-teal-600 transition-colors group-hover:bg-teal-600 group-hover:text-white">
                  <Tag className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className="text-lg font-bold text-slate-900">
                  ניהול תגיות וסיווגים
                </CardTitle>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[2.5rem]">
                ניהול תגיות לתלמידים וסיווגים למדריכים
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button 
                size="sm" 
                className="w-full gap-2" 
                onClick={() => setSelectedModule('tags')} 
                disabled={!canManageSessionForm || !orgReady}
                variant={(!canManageSessionForm || !orgReady) ? 'secondary' : 'default'}
              >
                <Tag className="h-4 w-4" /> ניהול תגיות וסיווגים
              </Button>
            </CardContent>
          </Card>

          {/* Storage Settings Card */}
          <Card className={`group relative w-full overflow-hidden border-0 shadow-md transition-all duration-200 flex flex-col ${
            storageEnabled ? 'bg-white/80 hover:shadow-xl hover:scale-[1.02]' : 'bg-slate-50 opacity-75'
          }`}>
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className={`rounded-lg p-2 transition-colors ${
                  storageEnabled 
                    ? 'bg-cyan-100 text-cyan-600 group-hover:bg-cyan-600 group-hover:text-white' 
                    : 'bg-slate-200 text-slate-400'
                }`}>
                  <HardDrive className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className={`text-lg font-bold ${storageEnabled ? 'text-slate-900' : 'text-slate-500'}`}>
                  הגדרות אחסון
                </CardTitle>
              </div>
              <p className={`text-sm leading-relaxed min-h-[2.5rem] ${storageEnabled ? 'text-slate-600' : 'text-slate-500'}`}>
                {storageEnabled 
                  ? 'הגדרת מצב אחסון קבצים - אחסון מנוהל או BYOS (אחסון משלך)'
                  : 'הגדרות אחסון אינן זמינות. נא לפנות לתמיכה'
                }
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button 
                size="sm" 
                className="w-full gap-2" 
                onClick={() => setSelectedModule('storage')} 
                disabled={!canManageSessionForm || !storageEnabled}
                variant={(!canManageSessionForm || !storageEnabled) ? 'secondary' : 'default'}
              >
                <HardDrive className="h-4 w-4" /> ניהול אחסון
              </Button>
            </CardContent>
          </Card>

          {/* Audit Log Card */}
          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02] flex flex-col">
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className="rounded-lg bg-indigo-100 p-2 text-indigo-600 transition-colors group-hover:bg-indigo-600 group-hover:text-white">
                  <History className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className="text-lg font-bold text-slate-900">
                  יומן ביקורת
                </CardTitle>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[2.5rem]">
                צפייה ביומן פעולות ארגוני לצורכי בקרה, אבטחה ומעקב שינויים.
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button
                size="sm"
                className="w-full gap-2"
                onClick={() => setSelectedModule('auditLogs')}
                disabled={!activeOrgId || !session}
                variant={(!activeOrgId || !session) ? 'secondary' : 'default'}
              >
                <History className="h-4 w-4" /> צפייה ביומן ביקורת
              </Button>
            </CardContent>
          </Card>

          {/* Document Rules Manager Card */}
          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02] flex flex-col">
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className="rounded-lg bg-amber-100 p-2 text-amber-600 transition-colors group-hover:bg-amber-600 group-hover:text-white">
                  <FileText className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className="text-lg font-bold text-slate-900">
                  ניהול מסמכים נדרשים
                </CardTitle>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[2.5rem]">
                הגדרת רשימת מסמכים תקניים ומחויבים עבור תלמידים ומדריכים
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button 
                size="sm" 
                className="w-full gap-2" 
                onClick={() => setSelectedModule('documents')} 
                disabled={!canManageSessionForm || !orgReady}
                variant={(!canManageSessionForm || !orgReady) ? 'secondary' : 'default'}
              >
                <FileText className="h-4 w-4" /> ניהול מסמכים נדרשים
              </Button>
            </CardContent>
          </Card>

          {/* Organization Documents Card - Show to admins always, or to members if visibility enabled */}
          {(storageEnabled && orgDocsVisibility) && (
          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02] flex flex-col">
            <CardHeader className="space-y-2 pb-3 flex-1">
              <div className="flex items-start gap-2">
                <div className="rounded-lg bg-blue-100 p-2 text-blue-600 transition-colors group-hover:bg-blue-600 group-hover:text-white">
                  <Briefcase className="h-5 w-5" aria-hidden="true" />
                </div>
                <CardTitle className="text-lg font-bold text-slate-900">
                  מסמכי הארגון
                </CardTitle>
              </div>
              <p className="text-sm text-slate-600 leading-relaxed min-h-[2.5rem]">
                העלאה וניהול מסמכים ארגוניים כלליים (רישיונות, אישורים וכדומה)
              </p>
            </CardHeader>
            <CardContent className="pt-0 mt-auto">
              <Button 
                size="sm" 
                className="w-full gap-2" 
                onClick={() => setSelectedModule('orgDocuments')} 
                disabled={!orgReady}
                variant={(!orgReady) ? 'secondary' : 'default'}
              >
                <Briefcase className="h-4 w-4" /> ניהול מסמכי ארגון
              </Button>
            </CardContent>
          </Card>
          )}

        </div>
        )}

        {/* Instructor Documents Card - visible to any user who is an instructor (outside admin-only section) */}
        {isInstructor && orgReady && (
          <Card className="group relative w-full overflow-hidden border-0 bg-white/80 shadow-md transition-all duration-200 hover:shadow-xl hover:scale-[1.02]">
            <CardHeader className="space-y-2 pb-3">
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="rounded-lg bg-blue-100 p-2 text-blue-600 transition-colors group-hover:bg-blue-600 group-hover:text-white">
                    <FileText className="h-5 w-5" aria-hidden="true" />
                  </div>
                  <div>
                    <CardTitle className="text-lg font-bold text-slate-900">המסמכים שלי</CardTitle>
                    <p className="text-sm text-slate-600 mt-1">
                      צפייה והעלאת מסמכים אישיים
                    </p>
                  </div>
                </div>
              </div>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-slate-600 leading-relaxed">
                צפייה והעלאה של מסמכים נדרשים ומסמכים נוספים.
              </p>
              <Button
                size="sm"
                className="w-full gap-2"
                onClick={() => {
                  console.log('[Settings] Opening myDocuments modal');
                  setSelectedModule('myDocuments');
                }}
                disabled={!orgReady}
                variant={(!orgReady) ? 'secondary' : 'default'}
              >
                <FileText className="h-4 w-4" />
                ניהול המסמכים שלי
              </Button>
            </CardContent>
          </Card>
        )}

        {/* Floating dialog for the selected module */}
        <Dialog open={Boolean(selectedModule)} onOpenChange={handleModuleDialogChange}>
          <DialogContent hideDefaultClose className="max-w-5xl max-h-[90vh] p-0 gap-0 overflow-hidden bg-white border border-slate-200 shadow-2xl">
            <EnhancedDialogHeader
              icon={
                selectedModule === 'localExport' ? <ShieldCheck /> :
                selectedModule === 'logo' ? <Sparkles /> :
                selectedModule === 'tags' ? <Tag /> :
                selectedModule === 'studentVisibility' ? <EyeOff /> :
                selectedModule === 'storage' ? <HardDrive /> :
                selectedModule === 'billingSettings' ? <Briefcase /> :
                selectedModule === 'leaveDefault' ? <CalendarClock /> :
                selectedModule === 'documents' ? <FileText /> :
                selectedModule === 'orgDocuments' ? <Briefcase /> :
                selectedModule === 'myDocuments' ? <FileText /> :
                selectedModule === 'auditLogs' ? <History /> :
                null
              }
              title={
                selectedModule === 'localExport' ? 'ייצוא וייבוא מקומי' :
                selectedModule === 'logo' ? 'לוגו מותאם אישית' :
                selectedModule === 'tags' ? 'ניהול תגיות וסיווגים' :
                selectedModule === 'studentVisibility' ? 'תצוגת תלמידים לא פעילים' :
                selectedModule === 'storage' ? 'הגדרות אחסון' :
                selectedModule === 'billingSettings' ? 'חיובים וגורמים מממנים' :
                selectedModule === 'leaveDefault' ? 'חופשה' :
                selectedModule === 'documents' ? 'ניהול מסמכים' :
                selectedModule === 'orgDocuments' ? 'מסמכי הארגון' :
                selectedModule === 'myDocuments' ? 'המסמכים שלי' :
                selectedModule === 'auditLogs' ? 'יומן ביקורת' :
                ''
              }
              onClose={() => setSelectedModule(null)}
            />
            
            <DialogHeader className="sr-only">
              <DialogTitle>ניהול הגדרות מערכת</DialogTitle>
              <DialogDescription>ניהול הגדרות מערכת</DialogDescription>
            </DialogHeader>

            {/* Content area with padding and scroll */}
            <div className="overflow-y-auto px-6 py-6 max-h-[calc(90vh-80px)] bg-slate-50/30">
              <div className="mx-auto max-w-4xl">
                {selectedModule === 'localExport' && (
                  <LocalExportImportManager session={session} orgId={activeOrgId} />
                )}
                {selectedModule === 'logo' && (
                  <LogoManager session={session} orgId={activeOrgId} />
                )}
                {selectedModule === 'tags' && (
                  <TagsManager />
                )}
                {selectedModule === 'studentVisibility' && (
                  <StudentVisibilitySettings
                    session={session}
                    orgId={activeOrgId}
                  />
                )}
                {selectedModule === 'storage' && (
                  <StorageSettingsCard session={session} orgId={activeOrgId} />
                )}
                {selectedModule === 'billingSettings' && (
                  <BillingSettingsWorkspace
                    policies={billingPolicies}
                    canMutateBillingPolicy={canManageSessionForm}
                  />
                )}
                {selectedModule === 'leaveDefault' && (
                  <LeaveDefaultSettings
                    session={session}
                    orgId={activeOrgId}
                    canEdit={canManageSessionForm && orgReady}
                    onClose={() => setSelectedModule(null)}
                  />
                )}
                {selectedModule === 'documents' && (
                  <DocumentRulesManager session={session} orgId={activeOrgId} />
                )}
                {selectedModule === 'orgDocuments' && (
                  <OrgDocumentsManager session={session} orgId={activeOrgId} membershipRole={membershipRole} />
                )}
                {selectedModule === 'myDocuments' && (
                  <MyInstructorDocuments session={session} orgId={activeOrgId} userId={user?.id} />
                )}
                {selectedModule === 'auditLogs' && (
                  <AuditLogViewer session={session} orgId={activeOrgId} />
                )}
              </div>
            </div>
          </DialogContent>
        </Dialog>
    </PageLayout>
  );
}
