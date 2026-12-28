import React from 'react';
import ReactDOM from 'react-dom/client';
import { DirectionProvider } from '@radix-ui/react-direction';
import { HashRouter, Routes, Route, Navigate } from 'react-router-dom';
// The app font, bundled with the app (no request to an outside font server): the weights in use, 400-700.
import '@fontsource/assistant/400.css';
import '@fontsource/assistant/500.css';
import '@fontsource/assistant/600.css';
import '@fontsource/assistant/700.css';
// The accessibility "readable font" mode (Arimo: Arial's open twin, Hebrew and Latin). The browser downloads it only when the mode is on.
import '@fontsource/arimo/400.css';
import '@fontsource/arimo/500.css';
import '@fontsource/arimo/600.css';
import '@fontsource/arimo/700.css';
import './index.css';
import { installNumberInputWheelGuard } from './lib/number-input-wheel-guard.js';
import { installLeavePrompt } from './lib/leave-prompt.js';
import { installBackGuard } from './lib/back-guard.js';
import { lazyPage } from './lib/lazy-page.jsx';
import AppErrorBoundary from './components/AppErrorBoundary.jsx';
import AppShell from './components/layout/AppShell.jsx';
import { Toaster } from './components/ui/sonner.jsx';
import { RuntimeConfigProvider } from './runtime/RuntimeConfigContext.jsx';
import { SupabaseProvider } from './context/SupabaseContext.jsx';
import { isAuthClientInitialized } from './lib/supabase-manager.js';
import Login from './pages/Login.jsx';
import { AuthProvider } from './auth/AuthContext.jsx';
import AuthGuard from './auth/AuthGuard.jsx';
import { AccountProvider } from './account/AccountContext.jsx';
import { OrgProvider } from './org/OrgContext.jsx';
import { bootstrapSupabaseCallback } from './auth/bootstrapSupabaseCallback.js';
import { initPostHog } from './lib/analytics/posthog.js';

bootstrapSupabaseCallback();
initPostHog();

// Every page is a file of its own, loaded when it is first opened. Login ships with the app.
const CalendarPage = lazyPage(() => import('./features/calendar/pages/CalendarPage.jsx'));
const TemplateManagerPage = lazyPage(() => import('./features/calendar/pages/TemplateManagerPage.jsx'));
const EmployeesPage = lazyPage(() => import('./pages/EmployeesPage.jsx'));
const ServicesPage = lazyPage(() => import('./pages/ServicesPage.jsx'));
const ServiceProfilePage = lazyPage(() => import('./pages/ServiceProfilePage.jsx'));
const FinancialsPage = lazyPage(() => import('./pages/FinancialsPage.jsx'));
const StudentsPage = lazyPage(() => import('./features/students/pages/StudentsPage.jsx'));
const StudentDetailPage = lazyPage(() => import('./features/students/pages/StudentDetailPage.jsx'));
const WaitingListPage = lazyPage(() => import('./features/waiting-list/pages/WaitingListPage.jsx'));
const OneTimeCustomersPage = lazyPage(() => import('./features/clients/pages/OneTimeCustomersPage.jsx'));
const Settings = lazyPage(() => import('./pages/Settings.jsx'));
const Diagnostics = lazyPage(() => import('./runtime/Diagnostics.jsx'));
const ForgotPassword = lazyPage(() => import('./pages/ForgotPassword.jsx'), { fullScreen: true });
const UpdatePassword = lazyPage(() => import('./pages/UpdatePassword.jsx'), { fullScreen: true });
const VerifyEmail = lazyPage(() => import('./pages/VerifyEmail.jsx'), { fullScreen: true });
const CompleteRegistrationPage = lazyPage(() => import('./components/pages/CompleteRegistrationPage.jsx'), { fullScreen: true });
const AcceptInvitePage = lazyPage(() => import('./components/pages/AcceptInvitePage.jsx'), { fullScreen: true });
const OrgSelection = lazyPage(() => import('./pages/OrgSelection.jsx'), { fullScreen: true });
const AccountSetupPage = lazyPage(() => import('./pages/AccountSetupPage.jsx'), { fullScreen: true });
const AccountPage = lazyPage(() => import('./pages/AccountPage.jsx'));
const AccountReactivationPage = lazyPage(() => import('./pages/AccountReactivationPage.jsx'), { fullScreen: true });
const LandingPage = lazyPage(() => import('./pages/LandingPage.jsx'), { fullScreen: true });
const PendingReportsPage = lazyPage(() => import('./features/sessions/pages/PendingReportsPage.jsx'));
const FormsListPage = lazyPage(() => import('./features/forms/pages/FormsListPage.jsx'));
const FormBuilderPage = lazyPage(() => import('./features/forms/pages/FormBuilderPage.jsx'));
const FormPreviewPage = lazyPage(() => import('./features/forms/pages/FormPreviewPage.jsx'));
const FormBlocksPage = lazyPage(() => import('./features/forms/pages/FormBlocksPage.jsx'));
const ImportWorkspacesListPage = lazyPage(() => import('./features/import-workspaces/pages/ImportWorkspacesListPage.jsx'));
const ImportWorkspaceDashboard = lazyPage(() => import('./features/import-workspaces/pages/ImportWorkspaceDashboard.jsx'));
const SubmitFormPage = lazyPage(() => import('./pages/SubmitFormPage.jsx'), { fullScreen: true });
const GuidePage = lazyPage(() => import('./features/guide/pages/GuidePage.jsx'));
const LegalPage = lazyPage(() => import('./pages/LegalPage.jsx'), { fullScreen: true });
const AdminApp = lazyPage(() => import('./admin/AdminApp.jsx'), { fullScreen: true });

function App({ config = null }) {
  return (
    <DirectionProvider dir="rtl">
      <RuntimeConfigProvider config={config}>
      <SupabaseProvider>
        <AuthProvider>
          <AccountProvider>
          <OrgProvider>
            <HashRouter>
              <Routes>
                <Route path="/" element={<LandingPage />} />
                <Route path="/login" element={<Login />} />
                <Route path="/forgot-password" element={<ForgotPassword />} />
                <Route path="/update-password" element={<UpdatePassword />} />
                <Route path="/verify-email" element={<VerifyEmail />} />
                <Route path="/complete-registration" element={<CompleteRegistrationPage />} />
                <Route path="/accept-invite" element={<AcceptInvitePage />} />
                <Route path="/submit" element={<SubmitFormPage />} />
                <Route path="/legal" element={<LegalPage />} />
                <Route path="/legal/:slug" element={<LegalPage />} />
                <Route element={<AuthGuard />}>
                  <Route path="/account/setup" element={<AccountSetupPage />} />
                  <Route path="/account/reactivate" element={<AccountReactivationPage />} />
                  <Route path="/select-org" element={<OrgSelection />} />
                  <Route path="/system-admin/*" element={<AdminApp />} />
                  <Route element={<AppShell />}>
                    {/* הגדרת כל העמודים */}
                    <Route path="/calendar" element={<CalendarPage />} />
                    <Route path="/calendar/templates" element={<TemplateManagerPage />} />
                    <Route path="/employees" element={<EmployeesPage />} />
                    <Route path="/Employees" element={<Navigate to="/employees" replace />} />
                    <Route path="/services" element={<ServicesPage />} />
                    <Route path="/services/:id" element={<ServiceProfilePage />} />
                    <Route path="/waiting-list" element={<WaitingListPage />} />
                    <Route path="/one-time-customers" element={<OneTimeCustomersPage />} />
                    <Route path="/one-time-customers/:clientProfileId/:tab?" element={<OneTimeCustomersPage />} />
                    <Route path="/students-list" element={<StudentsPage />} />
                    <Route path="/admin/students" element={<Navigate to="/students-list" replace />} />
                    <Route path="/my-students" element={<Navigate to="/students-list" replace />} />
                    <Route path="/instructors" element={<Navigate to="/employees" replace />} />
                    <Route path="/financials" element={<FinancialsPage />} />
                    <Route path="/account" element={<AccountPage />} />
                    <Route path="/guide/:topicId?" element={<GuidePage />} />
                    <Route path="/forms" element={<FormsListPage />} />
                    <Route path="/forms/shared-blocks" element={<FormBlocksPage />} />
                    <Route path="/forms/shared-blocks/:blockId" element={<FormBlocksPage />} />
                    <Route path="/forms/:formId" element={<FormBuilderPage />} />
                    <Route path="/forms/:formId/preview" element={<FormPreviewPage />} />
                    <Route path="/pending-reports" element={<PendingReportsPage />} />
                    <Route path="/admin/pending-reports" element={<Navigate to="/pending-reports" replace />} />
                    <Route path="/students/:id/:tab?" element={<StudentDetailPage />} />
                    <Route path="/Settings" element={<Settings />} />
                    <Route path="/diagnostics" element={<Diagnostics />} />
                    <Route path="/import-workspaces" element={<ImportWorkspacesListPage />} />
                    <Route path="/import-workspaces/:id" element={<ImportWorkspaceDashboard />} />
                  </Route>
                </Route>
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
              {/* At the root, so login, public pages and the admin console show messages too. */}
              <Toaster richColors position="top-center" closeButton />
            </HashRouter>
          </OrgProvider>
          </AccountProvider>
        </AuthProvider>
      </SupabaseProvider>
    </RuntimeConfigProvider>
    </DirectionProvider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function renderApp(config = null) {
  if (!isAuthClientInitialized()) {
    throw new Error(
      'renderApp was invoked before initializeAuthClient completed. Ensure bootstrap initializes Supabase first.'
    );
  }

  installNumberInputWheelGuard();
  installLeavePrompt();
  installBackGuard();
  const root = ReactDOM.createRoot(document.getElementById('root'));

  root.render(
    <React.StrictMode>
      <AppErrorBoundary scope="root">
        <App config={config} />
      </AppErrorBoundary>
    </React.StrictMode>,
  );
}

export default App;
