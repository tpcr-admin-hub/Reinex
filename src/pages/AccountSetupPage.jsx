import React from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from '@/lib/toast.jsx';
import { useAccount } from '@/account/AccountContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { useAuth } from '@/auth/AuthContext.jsx';
import { Button } from '@/components/ui/button';
import AccountProfileForm from '@/features/account/components/AccountProfileForm.jsx';

function resolveFallbackPath(activeOrgId) {
  return activeOrgId ? '/calendar' : '/select-org';
}

export default function AccountSetupPage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { account, saveAccount, needsSetup, status } = useAccount();
  const { activeOrgId } = useOrg();
  const { user, signOut } = useAuth();
  const [signingOut, setSigningOut] = React.useState(false);

  const returnTo = searchParams.get('returnTo') || resolveFallbackPath(activeOrgId);

  React.useEffect(() => {
    if (status === 'ready' && !needsSetup) {
      navigate(returnTo, { replace: true });
    }
  }, [status, needsSetup, navigate, returnTo]);

  const suggested = account?.setupSuggestions;
  const formAccount = React.useMemo(() => (suggested ? {
    ...account,
    firstName: account.firstName || suggested.firstName,
    lastName: account.lastName || suggested.lastName,
    phone: account.phone || suggested.phone,
  } : account), [account, suggested]);

  const handleSubmit = async (payload) => {
    await saveAccount(payload);
    toast.success('הפרטים נשמרו בהצלחה');
    navigate(returnTo, { replace: true });
  };

  // After an invitation, signing in with the other account goes back to it.
  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
      const [pathname, search] = returnTo.split('?');
      const invited = pathname === '/accept-invite' && search;
      navigate(invited ? `/login?${search}` : '/login', {
        replace: true,
        ...(invited ? { state: { from: { pathname, search: `?${search}` } } } : {}),
      });
    } catch (error) {
      console.error('Failed to sign out of the account setup', error);
      toast.error('ההתנתקות נכשלה. אפשר לנסות שוב.');
      setSigningOut(false);
    }
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-blue-50 to-slate-100 flex items-center justify-center px-4 py-10">
      <div className="w-full max-w-3xl rounded-3xl border border-slate-200 bg-white p-8 shadow-xl">
        <AccountProfileForm
          account={formAccount}
          onSubmit={handleSubmit}
          submitLabel="שמירה והמשך"
          heading="השלמת פרטים אישיים"
          description="לפני שממשיכים, יש להשלים את פרטי המשתמש האישיים שלך. המידע נשמר בחשבון ומשמש את המערכת בכל הארגונים שלך."
          disabled={status === 'loading'}
        />
        <div className="mt-6 flex flex-wrap items-center justify-center gap-x-2 border-t border-slate-100 pt-4 text-sm text-slate-600">
          <span>החשבון המחובר: <bdi className="break-all font-medium">{user?.email}</bdi></span>
          <Button type="button" variant="link" size="sm" className="px-1" onClick={handleSignOut} disabled={signingOut}>
            {signingOut ? 'מתנתקים...' : 'זה לא החשבון שלי, התנתקות'}
          </Button>
        </div>
      </div>
    </div>
  );
}
