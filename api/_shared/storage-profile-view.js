// The storage settings as the browser may see them. The access keys never leave the server: a stored
// key is shown as STORED_SECRET_MASK, and the mask sent back keeps the stored key.

export const STORED_SECRET_MASK = '********';

export function toPublicStorageProfile(profile) {
  if (!profile || profile.mode !== 'byos' || !profile.byos) return profile ?? null;
  const { provider, endpoint, region, bucket, validated_at, _credentials, access_key_id, secret_access_key } = profile.byos;
  const hasKeys = Boolean(_credentials || (access_key_id && secret_access_key));
  return {
    ...profile,
    byos: {
      provider,
      endpoint,
      region,
      bucket,
      validated_at,
      ...(hasKeys ? { access_key_id: STORED_SECRET_MASK, secret_access_key: STORED_SECRET_MASK } : {}),
    },
  };
}

export function hasMaskedKeys(profile) {
  return [profile?.byos?.access_key_id, profile?.byos?.secret_access_key].includes(STORED_SECRET_MASK);
}

/**
 * The profile with the stored keys in place of the mask, or null when the stored keys do not fit it:
 * they are kept only for the same provider, address and bucket, so they are never sent elsewhere.
 * `stored` is the decrypted stored profile.
 */
export function restoreMaskedKeys(profile, stored) {
  if (!hasMaskedKeys(profile)) return profile;
  const kept = stored?.mode === 'byos' ? stored.byos : null;
  const sameTarget = kept && ['provider', 'endpoint', 'bucket'].every((field) => kept[field] === profile.byos[field]);
  if (!sameTarget || !kept.access_key_id || !kept.secret_access_key) return null;
  const pick = (field) => (profile.byos[field] === STORED_SECRET_MASK ? kept[field] : profile.byos[field]);
  return {
    ...profile,
    byos: { ...profile.byos, access_key_id: pick('access_key_id'), secret_access_key: pick('secret_access_key') },
  };
}
