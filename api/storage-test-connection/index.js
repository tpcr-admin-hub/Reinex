/* eslint-env node */
import { respondTrackedError } from '../_shared/error-events.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import {
  ensureMembership,
  isAdminRole,
  parseRequestBody,
  readEnv,
  resolveOrgId,
  respond,
} from '../_shared/org-bff.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { validateStorageProfile } from '../cross-platform/storage-config/index.js';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';

/**
 * Test storage connection by attempting to upload and delete a lightweight test file
 * POST /api/storage-test-connection
 * 
 * Body: { storage_profile: { mode, byos?, managed? } }
 * Returns: { success: true } or error details
 */
export default async function handler(context, req) {
  if (req.method !== 'POST') {
    return respond(context, 405, { error: 'method_not_allowed' });
  }

  const env = readEnv(context);
  const adminConfig = readSupabaseAdminConfig(env);
  if (!adminConfig.supabaseUrl || !adminConfig.serviceRoleKey) {
    return respondTrackedError(context, req, null, { status: 500, message: 'server_misconfigured' });
  }

  const authorization = resolveBearerAuthorization(req);
  if (!authorization?.token) {
    return respond(context, 401, { message: 'missing_bearer' });
  }

  const supabase = createSupabaseAdminClient(adminConfig);
  let userId;
  try {
    const { data, error } = await supabase.auth.getUser(authorization.token);
    if (error || !data?.user?.id) {
      return respond(context, 401, { message: 'invalid_or_expired_token' });
    }
    userId = data.user.id;
  } catch {
    return respond(context, 401, { message: 'invalid_or_expired_token' });
  }

  const body = parseRequestBody(req);
  const orgId = resolveOrgId(req, body);
  if (!orgId) {
    return respond(context, 400, { message: 'invalid_org_id' });
  }

  let role;
  try {
    role = await ensureMembership(supabase, orgId, userId);
  } catch (membershipError) {
    return respondTrackedError(context, req, supabase, {
      status: 500, message: 'failed_to_verify_membership', error: membershipError, orgId, userId,
    });
  }
  if (!role) {
    return respond(context, 403, { message: 'not_a_member' });
  }
  if (!isAdminRole(role)) {
    return respond(context, 403, { message: 'admin_or_owner_required' });
  }

  const { storage_profile: storageProfile } = body;
  if (!storageProfile) {
    return respond(context, 400, { error: 'storage_profile_required' });
  }

  // Validate storage profile structure
  const validation = validateStorageProfile(storageProfile);
  if (!validation.valid) {
    return respond(context, 400, {
      error: 'invalid_storage_profile',
      details: validation.errors,
    });
  }

  const { mode } = storageProfile;

  try {
    // Get configuration based on mode
    let config;
    if (mode === 'managed') {
      config = storageProfile.managed;
    } else if (mode === 'byos') {
      config = storageProfile.byos;
    } else {
      return respond(context, 400, { error: 'invalid_mode', mode });
    }

    // Create storage driver
    const driver = getStorageDriver(mode, config, env);

    // Create test file content (lightweight JSON)
    const testFileName = `test-connection-${orgId}-${Date.now()}.txt`;
    const testContent = `Reinex Storage Connection Test\nOrganization: ${orgId}\nTimestamp: ${new Date().toISOString()}`;
    const testBuffer = Buffer.from(testContent, 'utf-8');

    // Build test path
    const testPath = mode === 'managed'
      ? `managed/${orgId}/_test/${testFileName}`
      : `${orgId}/_test/${testFileName}`;

    // Test 1: Upload file
    context.log(`Testing upload to path: ${testPath}`);
    await driver.uploadFile(testPath, testBuffer, 'text/plain');
    context.log('Upload successful');

    // Test 2: Verify file exists (optional, but confirms upload worked)
    const fileUrl = await driver.getPresignedUrl(testPath, 60); // 1 minute expiry
    if (!fileUrl) {
      throw new Error('Failed to generate presigned URL after upload');
    }
    context.log('Presigned URL generation successful');

    // Test 3: Delete test file (cleanup)
    await driver.deleteFile(testPath);
    context.log('Cleanup successful');

    return respond(context, 200, {
      success: true,
      message: 'storage_connection_test_passed',
      details: {
        mode,
        provider: mode === 'byos' ? config.provider : 'managed_r2',
        test_path: testPath,
      },
    });
  } catch (error) {
    context.log.error('Storage connection test failed:', error);

    // Provide helpful error messages
    let errorMessage = error.message || 'Unknown error occurred';
    let errorCode = 'connection_test_failed';

    if (errorMessage.includes('credentials')) {
      errorCode = 'invalid_credentials';
      errorMessage = 'Invalid storage credentials. Please verify your access keys.';
    } else if (errorMessage.includes('bucket') || errorMessage.includes('container')) {
      errorCode = 'bucket_not_found';
      errorMessage = 'Storage bucket/container not found. Please verify it exists and is accessible.';
    } else if (errorMessage.includes('endpoint') || errorMessage.includes('ENOTFOUND')) {
      errorCode = 'invalid_endpoint';
      errorMessage = 'Cannot connect to storage endpoint. Please verify the URL.';
    } else if (errorMessage.includes('permission') || errorMessage.includes('Access Denied')) {
      errorCode = 'insufficient_permissions';
      errorMessage = 'Insufficient permissions. Ensure credentials have upload/delete access.';
    }

    return respond(context, 400, {
      error: errorCode,
      message: errorMessage,
      details: process.env.NODE_ENV === 'development' ? error.message : undefined,
    });
  }
}
