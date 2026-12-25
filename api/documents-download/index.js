/**
 * Unified Documents Download API - Generate download URLs for documents
 * Replaces: /api/student-files-download, /api/instructor-files-download, /api/org-documents-download
 *
 * GET /api/documents-download?document_id={uuid}&org_id={uuid}&preview={true|false}
 *
 * Query Parameters:
 * - document_id: Document ID (required)
 * - org_id: Organization ID (required)
 * - preview: If true, returns URL with inline disposition (opens in browser).
 *            If false, returns URL with attachment disposition (downloads file).
 *            Default: false
 */

import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { UUID_PATTERN, ensureMembership, withOrgScope, readEnv, respond } from '../_shared/org-bff.js';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { decryptStorageProfile } from '../_shared/storage-encryption.js';
import { respondTrackedError, respondWithTracking } from '../_shared/error-events.js';
import { logRecordAccess } from '../_shared/tenant-audit.js';
import { checkDocumentAccess } from '../_shared/document-access.js';
import { canShowInline } from '../_shared/document-file-type.js';

// The browser opens the URL right after it gets it.
const DOWNLOAD_URL_TTL_SECONDS = 300;

export default async function handler(context, req) {
  context.log?.info?.('[DOCUMENTS-DOWNLOAD] Request started', {
    method: req.method,
    url: req.url,
    query: req.query,
    headers: Object.keys(req.headers || {})
  });

  let supabase = null;
  let userId = null;
  let documentIdForTracking = null;
  let orgIdForTracking = null;
  let previewForTracking = false;

  try {
    if (req.method !== 'GET') {
      return respond(context, 405, { error: 'method_not_allowed' });
    }

    const { document_id, org_id, preview } = req.query;
    const isPreview = preview === 'true';
    documentIdForTracking = document_id || null;
    orgIdForTracking = org_id || null;
    previewForTracking = isPreview;

    context.log?.info?.('[DOCUMENTS-DOWNLOAD] Parsed parameters', {
      document_id,
      org_id,
      preview,
      isPreview
    });

    if (!document_id || !org_id) {
      return respond(context, 400, { error: 'document_id_and_org_id_required' });
    }
    if (!UUID_PATTERN.test(document_id)) {
      return respond(context, 404, { error: 'document_not_found' });
    }

    // Read environment and create Supabase admin client
    const env = readEnv(context);
    const adminConfig = readSupabaseAdminConfig(env);

    if (!adminConfig?.supabaseUrl || !adminConfig?.serviceRoleKey) {
      context.log?.error?.('documents-download missing Supabase admin credentials');
      return respondWithTracking(context, req, supabase, 500, { error: 'server_misconfigured' }, { userId });
    }

    // Auth check
    supabase = createSupabaseAdminClient(adminConfig);
    const authorization = resolveBearerAuthorization(req);
    if (!authorization?.token) {
      return respond(context, 401, { error: 'missing_auth' });
    }

    const token = authorization.token;
    const authResult = await supabase.auth.getUser(token);
    if (authResult.error || !authResult.data?.user?.id) {
      return respond(context, 401, { error: 'invalid_token' });
    }

    userId = authResult.data.user.id;

    // Membership check
    let role;
    try {
      role = await ensureMembership(supabase, org_id, userId);
    } catch (membershipError) {
      context.log?.error?.('documents-download failed to verify membership', {
        message: membershipError?.message,
        org_id,
        userId,
      });
      return respondWithTracking(context, req, supabase, 500, { error: 'failed_to_verify_membership' }, { error: membershipError, userId });
    }

    const logRefusedAccess = (refusedReason) => logRecordAccess(supabase, {
      orgId: org_id, userId, resourceType: 'document', resourceId: document_id, action: isPreview ? 'viewed' : 'downloaded', refusedReason,
    });
    if (!role) {
      await logRefusedAccess('not_member');
      return respond(context, 403, { error: 'not_member' });
    }

    const userRole = role;

    // Get storage profile
    const { data: orgSettings, error: orgSettingsError } = await supabase
      .from('organizations')
      .select('storage_profile')
      .eq('id', org_id)
      .single();

    if (orgSettingsError || !orgSettings) {
      context.log?.error?.('documents-download failed to fetch org settings', {
        error: orgSettingsError?.message,
        org_id
      });
      return respond(context, 424, { error: 'organization_settings_not_found' });
    }

    // Fetch document
    context.log?.info?.('[DOCUMENTS-DOWNLOAD] Fetching document from Documents table', {
      document_id,
      table: 'Documents',
      schema: 'public'
    });

    const { data: document, error: fetchError } = await withOrgScope(supabase, 'Documents', org_id)
      .select('*')
      .eq('id', document_id)
      .maybeSingle();

    context.log?.info?.('[DOCUMENTS-DOWNLOAD] Document fetch result', {
      found: !!document,
      hasError: !!fetchError,
      errorMessage: fetchError?.message,
      errorCode: fetchError?.code,
      documentData: document ? {
        id: document.id,
        entity_type: document.entity_type,
        entity_id: document.entity_id,
        name: document.name,
        path: document.path,
        storage_provider: document.storage_provider
      } : null
    });

    if (fetchError) {
      return respondWithTracking(context, req, supabase, 500, { error: 'failed_to_load_document' }, { error: fetchError, orgId: org_id, userId });
    }
    if (!document) {
      return respond(context, 404, { error: 'document_not_found' });
    }

    const access = await checkDocumentAccess(supabase, {
      orgId: org_id, userId, role: userRole, entityType: document.entity_type, entityId: document.entity_id, action: 'open',
    });
    if (!access.allowed) {
      if (access.status === 403) await logRefusedAccess(access.code);
      return respondWithTracking(context, req, supabase, access.status, { error: access.code });
    }

    // Load storage profile
    const storageProfile = orgSettings.storage_profile;
    context.log?.info?.('[DOCUMENTS-DOWNLOAD] Storage profile loaded', {
      hasProfile: !!storageProfile,
      mode: storageProfile?.mode,
      provider: storageProfile?.byos?.provider,
      hasCredentials: !!storageProfile?.byos?._encrypted
    });

    if (!storageProfile || !storageProfile.mode) {
      context.log?.error?.('[DOCUMENTS-DOWNLOAD] Storage not configured');
      return respond(context, 424, { error: 'storage_not_configured' });
    }

    // Decrypt BYOS credentials if present
    const decryptedProfile = decryptStorageProfile(storageProfile, env);
    context.log?.info?.('[DOCUMENTS-DOWNLOAD] Profile decrypted', {
      mode: decryptedProfile.mode,
      hasDecryptedCredentials: decryptedProfile.mode === 'byos' && !!decryptedProfile.byos?.access_key_id
    });

    // Prepare display filename
    const downloadFilename = document.name;
    const hasExtension = /\.[^.]+$/.test(downloadFilename);

    let finalFilename = downloadFilename;
    if (!hasExtension && document.original_name) {
      // Extract extension from original filename
      const extensionMatch = document.original_name.match(/\.[^.]+$/);
      if (extensionMatch) {
        finalFilename = downloadFilename + extensionMatch[0];
      }
    } else if (!hasExtension && document.path) {
      // Fallback: extract from storage path
      const extensionMatch = document.path.match(/\.[^.]+$/);
      if (extensionMatch) {
        finalFilename = downloadFilename + extensionMatch[0];
      }
    }

    context.log?.info?.('[DOCUMENTS-DOWNLOAD] Filename prepared', {
      originalName: document.name,
      finalFilename,
      hasExtension,
      path: document.path
    });

    // A preview opens in the browser only for a picture or a PDF; every other type is downloaded.
    const dispositionType = isPreview && canShowInline(document.type) ? 'inline' : 'attachment';

    context.log?.info?.('[DOCUMENTS-DOWNLOAD] About to generate URL', {
      mode: decryptedProfile.mode,
      path: document.path,
      filename: finalFilename,
      dispositionType,
      expiresIn: DOWNLOAD_URL_TTL_SECONDS
    });

    // Get storage driver and generate download URL
    let downloadUrl;
    try {
      let driver;
      if (decryptedProfile.mode === 'managed') {
        driver = getStorageDriver('managed', null, env);
      } else if (decryptedProfile.mode === 'byos') {
        if (!decryptedProfile.byos) {
          return respond(context, 400, { error: 'byos_config_missing' });
        }
        driver = getStorageDriver('byos', decryptedProfile.byos, env);
      } else {
        return respond(context, 400, { error: 'invalid_storage_mode' });
      }

      downloadUrl = await driver.getDownloadUrl(document.path, DOWNLOAD_URL_TTL_SECONDS, finalFilename, dispositionType);

      context.log?.info?.('Generated download URL via driver', {
        mode: decryptedProfile.mode,
        dispositionType,
        expiresIn: DOWNLOAD_URL_TTL_SECONDS
      });
    } catch (driverError) {
      context.log?.error?.('Failed to generate download URL', {
        message: driverError?.message,
        stack: driverError?.stack,
        mode: decryptedProfile.mode
      });
      return respondTrackedError(context, req, supabase, {
        status: 500,
        message: 'failed_to_generate_download_url',
        orgId: org_id,
        userId,
        error: driverError,
        metadata: { document_id, storage_mode: decryptedProfile.mode, disposition_type: dispositionType },
      });
    }

    context.log?.info?.('Document download URL generated', {
      documentId: document_id,
      orgId: org_id,
      entityType: document.entity_type,
      filename: finalFilename,
      mode: decryptedProfile.mode,
      dispositionType,
      isPreview,
    });

    await logRecordAccess(supabase, { orgId: org_id, userId, resourceType: 'document', resourceId: document_id, action: isPreview ? 'viewed' : 'downloaded' });

    return respond(context, 200, {
      url: downloadUrl,
      contentType: document.type || 'application/octet-stream'
    });
  } catch (error) {
    context.log?.error?.('documents-download unhandled exception', {
      message: error.message,
      stack: error.stack
    });
    return respondTrackedError(context, req, supabase, {
      status: 500,
      message: 'internal_error',
      orgId: orgIdForTracking,
      userId,
      error,
      metadata: { document_id: documentIdForTracking, preview: previewForTracking },
    });
  }
}
