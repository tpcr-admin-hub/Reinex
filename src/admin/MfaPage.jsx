import React from 'react';
import { useNavigate } from 'react-router-dom';
import ErrorMessageText from '@/components/ui/ErrorMessageText.jsx';
import {
  disconnectAuthenticator, finishAuthenticator, isSecondFactorPassed, listAuthenticators, startAuthenticator, verifyCode,
} from '@/auth/mfa.js';
import { getAuthClient } from '@/lib/supabase-manager.js';
import { adminAuthProvider } from './authProvider.js';

const BUTTON = 'rounded-lg px-4 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-60';
const PRIMARY = `${BUTTON} bg-slate-900 text-white hover:bg-slate-700`;
const SECONDARY = `${BUTTON} border border-slate-300 text-slate-700 hover:bg-slate-50`;
const FIELD = 'mt-2 block w-full rounded-lg border border-slate-300 px-3 py-2 text-base outline-none transition focus:border-slate-500 focus:ring-2 focus:ring-slate-200';

const messageOf = (error) => (error?.code === 'mfa_verification_failed'
  ? 'That code is not right. Enter the current code from the app.'
  : error?.message || 'Something went wrong. Please try again.');

function qrImage(raw) {
  return raw.startsWith('<svg') ? `data:image/svg+xml;utf8,${encodeURIComponent(raw)}` : raw;
}

function CodeField({ value, onChange, disabled }) {
  return (
    <label className="block">
      <span className="text-sm font-medium text-slate-700">Authentication code</span>
      <input
        className={`${FIELD} tracking-[0.16em]`}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        value={value}
        onChange={(event) => onChange(event.target.value.replace(/\D/g, '').slice(0, 6))}
        placeholder="123456"
        disabled={disabled}
      />
    </label>
  );
}

/**
 * The second factor of a system admin. Modes:
 *   challenge  an app is connected and this sign-in did not enter a code
 *   manage     the code was entered: connect another app, or disconnect one while another stays
 *   name       naming the app about to be connected
 *   enroll     scanning the QR code of a new app and entering its first code
 * A lost app is never replaced here without a code: that would open the console to whoever has the password.
 */
export default function MfaPage() {
  const navigate = useNavigate();
  const [mode, setMode] = React.useState('loading');
  const [apps, setApps] = React.useState([]);
  const [pending, setPending] = React.useState(null);
  const [name, setName] = React.useState('');
  const [code, setCode] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');

  const open = React.useCallback(async () => {
    if (!await adminAuthProvider.getPermissions()) {
      navigate('/dashboard', { replace: true });
      return;
    }
    const authClient = getAuthClient();
    const connected = (await listAuthenticators(authClient)).filter((app) => app.verified);
    setApps(connected);
    setPending(null);
    setCode('');
    if (connected.length === 0) setMode('name');
    else setMode(await isSecondFactorPassed(authClient) ? 'manage' : 'challenge');
  }, [navigate]);

  const run = React.useCallback(async (action) => {
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      setCode('');
      setError(messageOf(failure));
      setMode((current) => (current === 'loading' ? 'failed' : current));
    } finally {
      setBusy(false);
    }
  }, []);

  React.useEffect(() => { void run(open); }, [open, run]);

  const submit = (action) => (event) => {
    event.preventDefault();
    void run(action);
  };

  const enter = submit(async () => {
    await verifyCode(getAuthClient(), code);
    const result = await adminAuthProvider.check();
    navigate(result?.redirectTo || '/system-admin', { replace: true });
  });
  const start = submit(async () => {
    setPending(await startAuthenticator(getAuthClient(), name.trim()));
    setCode('');
    setMode('enroll');
  });
  const finish = submit(async () => {
    await finishAuthenticator(getAuthClient(), pending.id, code);
    setName('');
    await open();
  });
  const disconnect = (app) => {
    if (!window.confirm(`Disconnect "${app.name}"? Its codes will stop working.`)) return;
    void run(async () => {
      await disconnectAuthenticator(getAuthClient(), app.id);
      await open();
    });
  };

  return (
    <section className="mx-auto max-w-2xl rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
      <h2 className="text-xl font-semibold text-slate-900">Multi-Factor Authentication</h2>
      <p className="mt-2 text-sm leading-6 text-slate-600">
        The system admin console opens only with a code from an authenticator app.
      </p>

      {error ? (
        <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700" role="alert">
          <ErrorMessageText error={error} className="text-sm text-rose-700" supportClassName="text-rose-700" />
        </div>
      ) : null}

      {mode === 'loading' ? <p className="mt-6 text-sm text-slate-500">Loading...</p> : null}
      {mode === 'failed' ? (
        <button type="button" className={`mt-6 ${SECONDARY}`} disabled={busy} onClick={() => run(open)}>Try again</button>
      ) : null}

      {mode === 'challenge' ? (
        <form onSubmit={enter} className="mt-6 space-y-4">
          <CodeField value={code} onChange={setCode} disabled={busy} />
          <button type="submit" className={PRIMARY} disabled={busy || code.length !== 6}>{busy ? 'Verifying...' : 'Verify code'}</button>
          <details className="text-sm text-slate-600">
            <summary className="cursor-pointer font-medium text-slate-700">Lost your authenticator app?</summary>
            <p className="mt-2 leading-6">
              A code from any connected app works, so use your second one. If none is left, remove the factors in the
              Supabase dashboard (Authentication → Users → the user → Remove MFA factors) and connect a new app here
              right away. It cannot be done from this page, so that a password alone never opens the console.
            </p>
          </details>
        </form>
      ) : null}

      {mode === 'manage' ? (
        <div className="mt-6 space-y-4">
          <ul className="space-y-2">
            {apps.map((app) => (
              <li key={app.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 px-3 py-2 text-sm">
                <div>
                  <p className="font-medium text-slate-900">{app.name}</p>
                  {app.createdAt ? <p className="text-xs text-slate-500">Connected {new Date(app.createdAt).toLocaleDateString()}</p> : null}
                </div>
                {apps.length > 1 ? (
                  <button type="button" className={SECONDARY} disabled={busy} onClick={() => disconnect(app)}>Disconnect</button>
                ) : null}
              </li>
            ))}
          </ul>
          {apps.length === 1 ? (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
              Connect a second app on another device, so that losing one does not lock you out. To replace an app,
              connect the new one first and then disconnect the old one.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-3">
            <button type="button" className={PRIMARY} disabled={busy} onClick={() => { setError(''); setMode('name'); }}>Connect another app</button>
            <button type="button" className={SECONDARY} disabled={busy} onClick={() => navigate('/system-admin')}>Go to the console</button>
          </div>
        </div>
      ) : null}

      {mode === 'name' ? (
        <form onSubmit={start} className="mt-6 space-y-4">
          <label className="block">
            <span className="text-sm font-medium text-slate-700">Name of the app or device</span>
            <input className={FIELD} value={name} maxLength={60} onChange={(event) => setName(event.target.value)} placeholder="e.g. My phone" disabled={busy} />
          </label>
          <div className="flex flex-wrap gap-3">
            <button type="submit" className={PRIMARY} disabled={busy || !name.trim()}>Continue</button>
            {apps.length ? <button type="button" className={SECONDARY} disabled={busy} onClick={() => run(open)}>Cancel</button> : null}
          </div>
        </form>
      ) : null}

      {mode === 'enroll' && pending ? (
        <form onSubmit={finish} className="mt-6 space-y-4">
          <p className="text-sm text-slate-700">Scan the QR code with the authenticator app, then enter its first code.</p>
          <div className="inline-flex rounded-xl border border-slate-200 bg-white p-3">
            <img src={qrImage(pending.qrCode)} alt="QR code for the authenticator app" className="h-48 w-48" />
          </div>
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3">
            <p className="text-xs text-slate-500">Or type this key into the app</p>
            <p className="mt-1 break-all font-mono text-sm text-slate-800">{pending.secret}</p>
          </div>
          <CodeField value={code} onChange={setCode} disabled={busy} />
          <div className="flex flex-wrap gap-3">
            <button type="submit" className={PRIMARY} disabled={busy || code.length !== 6}>{busy ? 'Verifying...' : 'Connect'}</button>
            {apps.length ? <button type="button" className={SECONDARY} disabled={busy} onClick={() => run(open)}>Cancel</button> : null}
          </div>
        </form>
      ) : null}
    </section>
  );
}
