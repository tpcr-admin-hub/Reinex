/**
 * The authenticator apps (TOTP factors) of the signed-in user. Supabase Auth keeps them, and refuses to
 * add or remove one without a code of a connected app; nothing here works around that.
 */

/** Every authenticator app of `listFactors()`: [{ id, name, verified, createdAt }]. */
export function authenticatorsOf(listData) {
  const factors = [...(listData?.totp ?? []), ...(listData?.all ?? []).filter((factor) => factor?.factor_type === 'totp')];
  return [...new Map(factors.filter((factor) => factor?.id).map((factor) => [factor.id, factor])).values()]
    .map((factor) => ({
      id: factor.id,
      name: factor.friendly_name || 'Authenticator',
      verified: factor.status === 'verified',
      createdAt: factor.created_at || '',
    }));
}

export async function listAuthenticators(authClient) {
  const { data, error } = await authClient.auth.mfa.listFactors();
  if (error) throw error;
  return authenticatorsOf(data);
}

export async function isSecondFactorPassed(authClient) {
  const { data, error } = await authClient.auth.mfa.getAuthenticatorAssuranceLevel();
  if (error) throw error;
  return data?.currentLevel === 'aal2';
}

/** Whether this sign-in still owes a code: the user has a connected app and did not enter one. */
export async function needsCode(authClient) {
  if (await isSecondFactorPassed(authClient)) return false;
  return (await listAuthenticators(authClient)).some((item) => item.verified);
}

/** Passes the second factor with a code from any of the connected apps: the user need not say which one. */
export async function verifyCode(authClient, code) {
  const connected = (await listAuthenticators(authClient)).filter((item) => item.verified);
  let refusal = new Error('No authenticator app is connected.');
  for (const { id } of connected) {
    const { error } = await authClient.auth.mfa.challengeAndVerify({ factorId: id, code });
    if (!error) return;
    refusal = error;
    if (error.code !== 'mfa_verification_failed') break;
  }
  throw refusal;
}

/** Starts connecting an app: { id, qrCode, secret }. A connection that was started and left is dropped first. */
export async function startAuthenticator(authClient, name) {
  for (const { id } of (await listAuthenticators(authClient)).filter((item) => !item.verified)) {
    await disconnectAuthenticator(authClient, id);
  }
  const { data, error } = await authClient.auth.mfa.enroll({ factorType: 'totp', friendlyName: name, issuer: 'Reinex Admin' });
  if (error) throw error;
  return { id: data.id, qrCode: data.totp?.qr_code || '', secret: data.totp?.secret || '' };
}

export async function finishAuthenticator(authClient, id, code) {
  const { error } = await authClient.auth.mfa.challengeAndVerify({ factorId: id, code });
  if (error) throw error;
}

export async function disconnectAuthenticator(authClient, id) {
  const { error } = await authClient.auth.mfa.unenroll({ factorId: id });
  if (error) throw error;
}
