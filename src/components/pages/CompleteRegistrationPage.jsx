import React, { useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Loader2, Lock, Mail, ShieldCheck } from 'lucide-react';
import { useSupabase } from '@/context/SupabaseContext.jsx';
import AuthLayout from '@/components/layouts/AuthLayout.jsx';
import { buildInvitationSearch, extractRegistrationTokens } from '@/lib/invite-tokens.js';
import { getInvitationByToken } from '@/api/invitations.js';
import { hebrewMessageOrFallback } from '@/lib/errorText.js';

export default function CompleteRegistrationPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const { authClient } = useSupabase();

  const { tokenHash, invitationTokenKey, invitationTokenValue } = useMemo(
    () => extractRegistrationTokens(location.search),
    [location.search],
  );

  const [inviteStatus, setInviteStatus] = useState('loading');
  const [inviteError, setInviteError] = useState('');
  const [invitationEmail, setInvitationEmail] = useState('');
  const [verifyError, setVerifyError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordError, setPasswordError] = useState('');

  useEffect(() => {
    if (!tokenHash) {
      setInviteError('הקישור להזמנה לא שלם. יש לפתוח אותו שוב מהמייל, או לבקש מהנהלת הארגון הזמנה חדשה.');
      setInviteStatus('error');
      return;
    }

    if (!invitationTokenValue) {
      setInviteError('הקישור להזמנה לא שלם. יש לפתוח אותו שוב מהמייל, או לבקש מהנהלת הארגון הזמנה חדשה.');
      setInviteStatus('error');
      return;
    }

    const controller = new AbortController();
    let isActive = true;
    setInviteStatus('loading');
    setInviteError('');
    setVerifyError('');
    setPassword('');
    setConfirmPassword('');
    setPasswordError('');

    getInvitationByToken(invitationTokenValue, { signal: controller.signal })
      .then((record) => {
        if (!isActive) {
          return;
        }
        if (record.status && record.status !== 'pending') {
          let statusMessage = 'ההזמנה הזו כבר לא זמינה. אפשר לבקש מהנהלת הארגון קישור חדש.';
          if (record.status === 'accepted') {
            statusMessage = 'ההזמנה כבר אושרה והחשבון פעיל. אפשר להיכנס למערכת עם הסיסמה.';
          } else if (record.status === 'revoked') {
            statusMessage = 'ההזמנה הזו בוטלה. אם נשלחה הזמנה חדשה יותר, יש להיכנס מהמייל האחרון. אחרת אפשר לפנות להנהלת הארגון.';
          } else if (record.status === 'expired') {
            statusMessage = 'תוקף ההזמנה פג. אפשר לבקש מהנהלת הארגון קישור חדש.';
          } else if (record.status === 'declined') {
            statusMessage = 'ההזמנה הזו נדחתה. אם זו טעות, אפשר לבקש מהנהלת הארגון הזמנה חדשה.';
          }
          setInviteError(statusMessage);
          setInviteStatus('error');
          return;
        }
        setInvitationEmail(record.email || '');
        setInviteStatus('ready');
      })
      .catch((error) => {
        if (!isActive) {
          return;
        }
        console.error('Failed to load invitation before verification', error);
        const message = error?.message || 'טעינת נתוני ההזמנה נכשלה. כדאי לנסות שוב או לבקש קישור חדש.';
        setInviteError(message);
        setInviteStatus('error');
      });

    return () => {
      isActive = false;
      controller.abort();
    };
  }, [tokenHash, invitationTokenValue]);

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (inviteStatus !== 'ready') {
      return;
    }
    if (!authClient) {
      setVerifyError('העמוד עדיין נטען. אפשר לנסות שוב בעוד רגע.');
      return;
    }
    if (!tokenHash) {
      setVerifyError('הקישור להזמנה לא שלם. אפשר לבקש מהנהלת הארגון הזמנה חדשה.');
      return;
    }
    if (isSubmitting) {
      return;
    }
    if (!password || !confirmPassword) {
      setPasswordError('יש למלא סיסמה ולאשר אותה כדי להמשיך.');
      return;
    }
    if (password.length < 6) {
      setPasswordError('הסיסמה חייבת להכיל לפחות 6 תווים.');
      return;
    }
    if (password !== confirmPassword) {
      setPasswordError('הסיסמאות אינן תואמות. יש להקליד את אותה סיסמה פעמיים.');
      return;
    }

    setPasswordError('');
    setVerifyError('');
    setIsSubmitting(true);
    try {
      const { error: verifyOtpError } = await authClient.auth.verifyOtp({ token_hash: tokenHash, type: 'invite' });
      if (verifyOtpError) {
        throw { stage: 'verify', error: verifyOtpError };
      }

      const { error: updateError } = await authClient.auth.updateUser({ password });
      if (updateError) {
        throw { stage: 'update', error: updateError };
      }
      const search = buildInvitationSearch(invitationTokenValue, invitationTokenKey);
      navigate(`/accept-invite${search}`, { replace: true });
    } catch (caught) {
      const stage = caught?.stage || 'verify';
      const error = caught?.error || caught;

      if (stage === 'update') {
        console.error('Failed to set password after verifying invitation', error);
        const message =
          error?.message === 'Password should be at least 6 characters'
            ? 'הסיסמה חייבת להכיל לפחות 6 תווים.'
            : hebrewMessageOrFallback(error?.message, 'שמירת הסיסמה נכשלה. אפשר לנסות שוב או לבחור סיסמה אחרת.');
        setPasswordError(message);
        return;
      }

      console.error('Failed to verify invitation token on demand', error);
      const status = Number(error?.status || 0);
      const linkIsDead = status === 403 || /invalid|expired|used|already/i.test(error?.message || '');
      const message = linkIsDead
        ? 'הקישור אינו בתוקף או שכבר נעשה בו שימוש. אם כבר נוצר חשבון, אפשר להתחבר או לאפס סיסמה. אחרת יש לבקש הזמנה חדשה ממנהלי הארגון.'
        : 'אימות הקישור נכשל. אפשר לנסות שוב.';

      setVerifyError(message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const renderContent = () => {
    if (inviteStatus === 'loading') {
      return (
        <div className="p-8 space-y-6">
          <div className="flex items-center gap-3 text-blue-600">
            <div className="w-10 h-10 rounded-full border-2 border-blue-200 flex items-center justify-center">
              <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
            </div>
            <div>
              <p className="text-sm text-blue-400">טוענים את פרטי ההזמנה</p>
              <p className="text-lg font-semibold text-blue-900">בודקים את הקישור המאובטח...</p>
            </div>
          </div>
          <p className="text-sm text-slate-600 leading-relaxed">
            אנו מאמתים את הקישור שקיבלת במייל כדי לוודא שהוא עדיין זמין עבורך.
          </p>
        </div>
      );
    }

    if (inviteStatus === 'error') {
      return (
        <div className="p-8 space-y-6">
          <div className="bg-red-50 border border-red-200 text-red-800 rounded-2xl px-4 py-3" role="alert">
            {inviteError}
          </div>
          <button
            type="button"
            onClick={() => navigate('/login')}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-l from-blue-600 to-indigo-500 px-4 py-3 text-base font-semibold text-white shadow-lg transition hover:shadow-xl"
          >
            כניסה למערכת
          </button>
        </div>
      );
    }

    return (
      <form className="p-8 space-y-6" onSubmit={handleSubmit}>
        <div className="space-y-2">
          <label htmlFor="invite-email" className="block text-sm font-medium text-slate-600">
            ההזמנה נשלחה ל
          </label>
          <div className="relative">
            <Mail className="w-4 h-4 absolute start-3 top-3 text-slate-400" aria-hidden="true" />
            <input
              id="invite-email"
              type="email"
              value={invitationEmail}
              dir="ltr"
              readOnly
              className="w-full rounded-xl border border-slate-200 px-4 py-3 pe-4 shadow-sm bg-slate-50 focus:outline-none"
            />
          </div>
        </div>

        <p className="text-sm text-slate-600 leading-relaxed">
          יש לבחור סיסמה כדי לאשר שהכתובת הזו שלך ולהשלים את ההצטרפות לארגון.
        </p>

        {verifyError ? (
          <div className="bg-red-50 border border-red-200 text-red-800 rounded-2xl px-4 py-3 space-y-2" role="alert">
            <p>{verifyError}</p>
            {verifyError.includes('לאפס סיסמה') ? (
              <button
                type="button"
                onClick={() => navigate('/forgot-password')}
                className="text-blue-600 hover:text-blue-800 underline text-sm font-medium"
              >
                לאיפוס הסיסמה
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-4">
          <div>
            <label htmlFor="invite-password" className="block text-sm font-medium text-slate-600">
              יצירת סיסמה
            </label>
            <div className="relative mt-1">
              <Lock className="w-4 h-4 absolute start-3 top-3 text-slate-400" aria-hidden="true" />
              <input
                id="invite-password"
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                className="w-full rounded-xl border border-slate-200 px-4 py-3 pe-4 shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                autoComplete="new-password"
                dir="ltr"
                required
              />
            </div>
          </div>

          <div>
            <label htmlFor="invite-password-confirm" className="block text-sm font-medium text-slate-600">
              אימות סיסמה
            </label>
            <input
              id="invite-password-confirm"
              type="password"
              value={confirmPassword}
              onChange={(event) => setConfirmPassword(event.target.value)}
              className="w-full rounded-xl border border-slate-200 px-4 py-3 shadow-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              autoComplete="new-password"
              dir="ltr"
              required
            />
          </div>

          {passwordError ? (
            <div className="bg-red-50 border border-red-200 text-red-800 rounded-2xl px-4 py-3" role="alert">
              {passwordError}
            </div>
          ) : null}
        </div>

        <button
          type="submit"
          className="w-full bg-gradient-to-l from-blue-600 to-indigo-500 text-white py-3 rounded-xl font-semibold shadow-lg hover:shadow-xl transition-all flex items-center justify-center gap-2 disabled:opacity-60"
          disabled={isSubmitting || !authClient || inviteStatus !== 'ready'}
        >
          {isSubmitting ? <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" /> : <ShieldCheck className="w-5 h-5" aria-hidden="true" />}
          <span>{isSubmitting ? 'שומרים...' : 'אישור, אימות וסיום'}</span>
        </button>
        {/* Nobody is signed in to this invitation yet, so there is nothing to sign out of; it stays as it is. */}
        <button
          type="button"
          onClick={() => navigate('/login', { replace: true })}
          disabled={isSubmitting}
          className="mx-auto block text-sm text-slate-500 underline hover:text-slate-700 disabled:opacity-60"
        >
          זה לא אני, מעבר לכניסה
        </button>
      </form>
    );
  };

  return (
    <AuthLayout>
      <div className="bg-gradient-to-l from-blue-500 to-indigo-500 p-6 text-white">
        <div className="flex items-center justify-center gap-3">
          <ShieldCheck className="w-10 h-10" />
          <div className="text-center">
            <h1 className="text-2xl font-bold">השלמת הרשמה מאובטחת</h1>
            <p className="text-sm text-blue-100 mt-1">צעד אחרון לפני הצטרפות לארגון</p>
          </div>
        </div>
      </div>
      {renderContent()}
    </AuthLayout>
  );
}
