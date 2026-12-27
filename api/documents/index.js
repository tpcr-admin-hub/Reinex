/**
 * Unified Documents API - Polymorphic file management for students, instructors, organizations
 * Replaces: /api/student-files, /api/instructor-files, /api/org-documents
 * 
 * GET    /api/documents?entity_type=student&entity_id={uuid} - List documents
 * POST   /api/documents - Upload document with multipart form data
 * PUT    /api/documents/{id} - Update document metadata
 * DELETE /api/documents/{id} - Delete document
 */

import { isRecordDateKey } from '../_shared/local-time.js';
import { createSupabaseAdminClient, readSupabaseAdminConfig } from '../_shared/supabase-admin.js';
import { ensureMembership, readEnv, respond, withOrgScope } from '../_shared/org-bff.js';
import { resolveBearerAuthorization } from '../_shared/http.js';
import { logAuditEvent, AUDIT_ACTIONS, AUDIT_CATEGORIES } from '../_shared/audit-log.js';
import { decryptStorageProfile } from '../_shared/storage-encryption.js';
import { respondTrackedError, respondWithTracking } from '../_shared/error-events.js';
import multipart from 'parse-multipart-data';
import { createHash } from 'crypto';
import { getStorageDriver } from '../cross-platform/storage-drivers/index.js';
import { checkDocumentAccess } from '../_shared/document-access.js';
import { detectDocumentType } from '../_shared/document-file-type.js';

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

function trackedResult(status, body, error, metadata = {}) {
  return {
    status,
    body,
    tracking: { error, metadata },
  };
}

/** The refusal of checkDocumentAccess as a handler result. */
function refusedResult(access) {
  return { status: access.status, body: { error: access.code } };
}

/**
 * GET - List documents for an entity
 */
async function handleGet(req, client, orgId, userId, userRole) {
  const { entity_type, entity_id } = req.query;

  if (!entity_type || !entity_id) {
    return { status: 400, body: { error: 'entity_type_and_entity_id_required' } };
  }

  const access = await checkDocumentAccess(client, {
    orgId, userId, role: userRole, entityType: entity_type, entityId: entity_id, action: 'read',
  });
  if (!access.allowed) return refusedResult(access);

  // Fetch documents from Documents table
  const { data: documents, error } = await withOrgScope(client, 'Documents', orgId)
    .select('*')
    .eq('entity_type', entity_type)
    .eq('entity_id', entity_id)
    .order('uploaded_at', { ascending: false });

  if (error) {
    // Check if table doesn't exist
    if (error.message?.includes('relation') && error.message?.includes('does not exist')) {
      return { 
        status: 424, 
        body: { 
          error: 'documents_table_not_found', 
          message: 'documents_table_does_not_exist_please_run_the_setup_script'
        } 
      };
    }
    
    return trackedResult(500, { error: 'fetch_failed' }, error, {
      action: 'list_documents',
      orgId,
      userId,
      entityType: entity_type,
      entityId: entity_id,
      table: 'Documents',
      operation: 'select',
    });
  }

  // The storage address stays on the server: a file is opened only through documents-download.
  return { status: 200, body: { documents: (documents || []).map((document) => ({ ...document, url: undefined })) } };
}

/** Certificates may be older than the records of the farm. */
const isDocumentDate = (value) => isRecordDateKey(value, { earliest: '1950-01-01' });

/** A Hebrew file name arrives as the bytes of its UTF-8 text. */
function decodeFileName(fileName) {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7F]/.test(fileName) ? Buffer.from(fileName, 'latin1').toString('utf8') : fileName;
}

/**
 * POST - Upload document
 */
async function handlePost(req, supabase, client, orgId, userId, userEmail, userRole, env, multipartParts = null) {
  const contentType = req.headers['content-type'] || '';
  const boundary = contentType.split('boundary=')[1];

  if (!boundary) {
    return { status: 400, body: { error: 'missing_boundary' } };
  }

  // Use pre-parsed parts if available, otherwise parse now
  let parts = multipartParts;
  if (!parts) {
    try {
      parts = multipart.parse(req.body, boundary);
    } catch (err) {
      console.error('Multipart parsing error:', err);
      return { status: 400, body: { error: 'parse_failed' } };
    }
  }

  // Extract metadata
  const entityTypePart = parts.find(p => p.name === 'entity_type');
  const entityIdPart = parts.find(p => p.name === 'entity_id');
  const fileParts = parts.filter(p => p.name === 'file' && p.filename); // Get ALL files
  const customNameParts = parts.filter(p => p.name === 'custom_name');
  const relevantDateParts = parts.filter(p => p.name === 'relevant_date');
  const expirationDateParts = parts.filter(p => p.name === 'expiration_date');
  const definitionIdParts = parts.filter(p => p.name === 'definition_id');

  if (!entityTypePart || !entityIdPart || fileParts.length === 0) {
    return { status: 400, body: { error: 'missing_required_fields' } };
  }

  const entityType = entityTypePart.data.toString('utf8');
  const entityId = entityIdPart.data.toString('utf8');

  // Checked once, for all the files; it also proves that the entity is in this org.
  const access = await checkDocumentAccess(client, { orgId, userId, role: userRole, entityType, entityId, action: 'write' });
  if (!access.allowed) return refusedResult(access);
  const { entityName } = access;

  // Arrays to collect results
  const uploadedFiles = [];
  const errors = [];

  // Cache these lookups (fetch once, reuse for all files)
  let storageProfile = null;
  let driver = null;

  // Process each file
  for (let i = 0; i < fileParts.length; i++) {
    const filePart = fileParts[i];
    const fileName = decodeFileName(filePart.filename);
    
    try {
      // Validate file
      const fileBuffer = filePart.data;

      if (fileBuffer.length > MAX_FILE_SIZE) {
        errors.push({ fileName, error: 'file_too_large', max_size: MAX_FILE_SIZE });
        continue;
      }

      const detected = detectDocumentType(fileBuffer, fileName);
      if (!detected) {
        errors.push({ fileName, error: 'unsupported_file_type' });
        continue;
      }
      const { type: fileType, extension: ext } = detected;

      // Extract per-file metadata (indexed to match file order)
      const customName = customNameParts[i] ? customNameParts[i].data.toString('utf8') : null;
      const relevantDate = relevantDateParts[i] ? relevantDateParts[i].data.toString('utf8') : null;
      const expirationDate = expirationDateParts[i] ? expirationDateParts[i].data.toString('utf8') : null;
      // One definition is the definition of every file of the request (both sides of one form).
      const definitionPart = definitionIdParts.length === 1 ? definitionIdParts[0] : definitionIdParts[i];
      const definitionId = definitionPart ? definitionPart.data.toString('utf8') : null;

      if ([relevantDate, expirationDate].some((date) => date && !isDocumentDate(date))) {
        errors.push({ fileName, error: 'invalid_document_date' });
        continue;
      }

      // Generate file hash
      const hash = createHash('md5').update(fileBuffer).digest('hex');

      // Build final file name
      const baseNameWithoutExt = fileName.replace(/\.[^.]*$/, '');
      const baseName = customName || baseNameWithoutExt;
      const finalName = entityName ? `${baseName} - ${entityName}` : baseName;

      // Get definition name if applicable
      let definitionName = null;
      if (definitionId) {
        const settingsKey = entityType === 'instructor' ? 'instructor_document_definitions' : 'document_definitions';
        const { data: settingsRow } = await withOrgScope(client, 'Settings', orgId)
          .select('settings_value')
          .eq('key', settingsKey)
          .single();

        if (settingsRow?.settings_value) {
          const definitions = Array.isArray(settingsRow.settings_value) ? settingsRow.settings_value : [];
          const definition = definitions.find(d => d.id === definitionId);
          if (definition) {
            definitionName = definition.name;
          }
        }
      }

      // Load storage profile (cache after first lookup)
      if (storageProfile === null) {
        const { data: orgSettings, error: orgSettingsError } = await supabase
          .from('organizations')
          .select('storage_profile')
          .eq('id', orgId)
          .single();
        if (orgSettingsError) throw orgSettingsError;

        if (!orgSettings?.storage_profile) {
          errors.push({ fileName, error: 'storage_not_configured' });
          continue;
        }

        storageProfile = orgSettings.storage_profile;

        // Decrypt BYOS credentials if needed
        storageProfile = decryptStorageProfile(storageProfile, env);

        // Check if storage is disconnected
        if (storageProfile.disconnected) {
          errors.push({ fileName, error: 'storage_disconnected' });
          continue;
        }

        // Initialize storage driver
        try {
          if (storageProfile.mode === 'managed') {
            driver = getStorageDriver('managed', null, env);
          } else if (storageProfile.mode === 'byos') {
            driver = getStorageDriver('byos', storageProfile.byos, env);
          } else {
            throw new Error(`Invalid storage mode: ${storageProfile.mode}`);
          }
        } catch (err) {
          console.error('Storage driver initialization error:', err);
          errors.push({ fileName, error: 'storage_init_failed' });
          continue;
        }
      }

      // Build storage path (temporary for now, will update after DB insert)
      const tempDocRecord = {
        entity_type: entityType,
        entity_id: entityId,
        name: finalName,
        original_name: fileName,
        relevant_date: relevantDate || null,
        expiration_date: expirationDate || null,
        resolved: false,
        url: null,
        path: 'temp', // Will update after we get the ID
        storage_provider: storageProfile.mode,
        uploaded_at: new Date().toISOString(),
        uploaded_by: userId,
        definition_id: definitionId || null,
        definition_name: definitionName,
        size: fileBuffer.length,
        type: fileType,
        hash,
        metadata: null
      };

      // Insert into Documents table first to get auto-generated UUID
      const { data: insertedDoc, error: insertError } = await withOrgScope(client, 'Documents', orgId)
        .insert([tempDocRecord])
        .select()
        .single();

      if (insertError || !insertedDoc) {
        console.error('Document insert error:', insertError);
        errors.push({ fileName, error: 'insert_failed' });
        continue;
      }

      const fileId = insertedDoc.id;

      // Now build the correct storage path with the real ID
      let storagePath;
      if (storageProfile.mode === 'managed') {
        storagePath = `managed/${orgId}/${entityType}s/${entityId}/${fileId}.${ext}`;
      } else {
        storagePath = `${entityType}s/${orgId}/${entityId}/${fileId}.${ext}`;
      }

      // Upload to storage
      let uploadResult;
      try {
        uploadResult = await driver.upload(storagePath, fileBuffer, fileType);
      } catch (err) {
        console.error('Storage upload error:', err);
        // Rollback: delete the document record
        await withOrgScope(client, 'Documents', orgId).delete().eq('id', fileId);
        errors.push({ fileName, error: 'upload_failed' });
        continue;
      }

      // Update the document with the correct path and URL
      const { error: updateError } = await withOrgScope(client, 'Documents', orgId)
        .update({ 
          path: storagePath,
          url: uploadResult.url 
        })
        .eq('id', fileId);

      if (updateError) {
        console.error('Document path update error:', updateError);
        // Try to clean up storage
        try {
          await driver.delete(storagePath);
        } catch (cleanupErr) {
          console.error('Cleanup error after failed path update:', cleanupErr);
        }
        await withOrgScope(client, 'Documents', orgId).delete().eq('id', fileId);
        errors.push({ fileName, error: 'path_update_failed' });
        continue;
      }

      // Audit log
      await logAuditEvent(supabase, {
        orgId,
        userId,
        userEmail,
        userRole,
        actionType: AUDIT_ACTIONS.FILE_UPLOADED,
        actionCategory: AUDIT_CATEGORIES.FILES,
        resourceType: `${entityType}_file`,
        resourceId: fileId,
        details: {
          entity_type: entityType,
          entity_id: entityId,
          file_size: fileBuffer.length,
          storage_mode: storageProfile.mode
        }
      });

      // Add to successful uploads
      uploadedFiles.push({
        id: fileId,
        name: finalName,
        original_name: fileName,
        relevant_date: relevantDate,
        expiration_date: expirationDate,
        path: storagePath,
        storage_provider: storageProfile.mode,
        uploaded_at: tempDocRecord.uploaded_at,
        uploaded_by: userId,
        definition_id: definitionId,
        definition_name: definitionName,
        size: fileBuffer.length,
        type: fileType,
        hash
      });

    } catch (err) {
      console.error(`Error processing file ${fileName}:`, err);
      errors.push({ fileName, error: 'processing_failed' });
    }
  }

  // Return multi-status response with summary
  return {
    status: 207, // Multi-Status
    body: {
      files: uploadedFiles,
      errors,
      summary: {
        total: fileParts.length,
        uploaded: uploadedFiles.length,
        failed: errors.length
      }
    }
  };
}

/**
 * PUT - Update document metadata
 */
async function handlePut(req, supabase, client, orgId, userId, userEmail, userRole) {
  let documentId = req.params?.id;
  
  // Fallback: extract from URL if params not populated
  if (!documentId && req.url) {
    const match = req.url.match(/\/documents\/([a-f0-9-]+)/i);
    if (match) {
      documentId = match[1];
    }
  }
  
  if (!documentId) {
    console.error('[ERROR] handlePut: document_id missing', {
      hasParams: !!req.params,
      paramsId: req.params?.id,
      url: req.url
    });
    return { status: 400, body: { error: 'document_id_required' } };
  }

  const { name, relevant_date, expiration_date, resolved } = req.body || {};
  if (name !== undefined && !String(name ?? '').trim()) return { status: 400, body: { error: 'document_name_required' } };
  if ([relevant_date, expiration_date].some((date) => date && !isDocumentDate(date))) {
    return { status: 400, body: { error: 'invalid_document_date' } };
  }

  // Fetch existing document
  const { data: existingDoc, error: fetchError } = await withOrgScope(client, 'Documents', orgId)
    .select('*')
    .eq('id', documentId)
    .maybeSingle();

  if (fetchError) {
    return trackedResult(500, { error: 'fetch_failed' }, fetchError, { action: 'load_document', orgId, userId, documentId });
  }
  if (!existingDoc) {
    return { status: 404, body: { error: 'document_not_found' } };
  }

  const access = await checkDocumentAccess(client, {
    orgId, userId, role: userRole, entityType: existingDoc.entity_type, entityId: existingDoc.entity_id, action: 'edit',
  });
  if (!access.allowed) return refusedResult(access);

  // Build update payload
  const updates = {};
  const updatedFields = [];

  if (name !== undefined && name !== existingDoc.name) {
    // eslint-disable-next-line no-restricted-syntax
    updates.name = name;
    updatedFields.push('name');
  }
  if (relevant_date !== undefined && relevant_date !== existingDoc.relevant_date) {
    updates.relevant_date = relevant_date || null;
    updatedFields.push('relevant_date');
  }
  if (expiration_date !== undefined && expiration_date !== existingDoc.expiration_date) {
    updates.expiration_date = expiration_date || null;
    updatedFields.push('expiration_date');
  }
  if (resolved !== undefined && resolved !== existingDoc.resolved) {
    updates.resolved = resolved;
    updatedFields.push('resolved');
  }

  if (Object.keys(updates).length === 0) {
    return { status: 200, body: { message: 'no_changes' } };
  }


  // Update document
  const { error: updateError } = await withOrgScope(client, 'Documents', orgId)
    .update(updates)
    .eq('id', documentId);

  if (updateError) {
    console.error('Document update error:', updateError);
    return trackedResult(500, { error: 'update_failed' }, updateError, {
      action: 'update_document_metadata',
      orgId,
      userId,
      documentId,
      entityType: existingDoc.entity_type,
      entityId: existingDoc.entity_id,
      table: 'Documents',
      operation: 'update',
    });
  }

  // Audit log
  await logAuditEvent(supabase, {
    orgId,
    userId,
    userEmail,
    userRole,
    actionType: AUDIT_ACTIONS.DOCUMENT_UPDATED,
    actionCategory: AUDIT_CATEGORIES.FILES,
    resourceType: `${existingDoc.entity_type}_file`,
    resourceId: documentId,
    details: {
      entity_type: existingDoc.entity_type,
      entity_id: existingDoc.entity_id,
      updated_fields: updatedFields
    }
  });

  return { status: 200, body: { message: 'updated', updated_fields: updatedFields } };
}

/**
 * DELETE - Remove document
 */
async function handleDelete(req, supabase, client, orgId, userId, userEmail, userRole, env) {
  let documentId = req.params?.id;
  
  // Fallback: extract from URL if params not populated
  if (!documentId && req.url) {
    const match = req.url.match(/\/documents\/([a-f0-9-]+)/i);
    if (match) {
      documentId = match[1];
    }
  }
  
  if (!documentId) {
    console.error('[ERROR] handleDelete: document_id missing', {
      hasParams: !!req.params,
      paramsId: req.params?.id,
      url: req.url
    });
    return { status: 400, body: { error: 'document_id_required' } };
  }

  // Fetch existing document
  const { data: existingDoc, error: fetchError } = await withOrgScope(client, 'Documents', orgId)
    .select('*')
    .eq('id', documentId)
    .maybeSingle();

  if (fetchError) {
    return trackedResult(500, { error: 'fetch_failed' }, fetchError, { action: 'load_document', orgId, userId, documentId });
  }
  if (!existingDoc) {
    return { status: 404, body: { error: 'document_not_found' } };
  }

  const access = await checkDocumentAccess(client, {
    orgId, userId, role: userRole, entityType: existingDoc.entity_type, entityId: existingDoc.entity_id, action: 'delete',
  });
  if (!access.allowed) return refusedResult(access);

  // Load storage profile
  const { data: orgSettings, error: orgSettingsError } = await supabase
    .from('organizations')
    .select('storage_profile')
    .eq('id', orgId)
    .single();

  if (orgSettingsError) {
    return trackedResult(500, { error: 'failed_to_load_storage_profile' }, orgSettingsError, { action: 'load_storage_profile', orgId, userId, documentId });
  }

  if (!orgSettings?.storage_profile) {
    return { status: 424, body: { error: 'storage_not_configured' } };
  }

  let storageProfile = orgSettings.storage_profile;

  // Decrypt BYOS credentials if needed
  storageProfile = decryptStorageProfile(storageProfile, env);

  // Initialize storage driver
  let driver;
  try {
    if (storageProfile.mode === 'managed') {
      driver = getStorageDriver('managed', null, env);
    } else if (storageProfile.mode === 'byos') {
      driver = getStorageDriver('byos', storageProfile.byos, env);
    } else {
      throw new Error(`Invalid storage mode: ${storageProfile.mode}`);
    }
  } catch (err) {
    console.error('Storage driver initialization error:', err);
    return trackedResult(500, { error: 'storage_init_failed' }, err, {
      action: 'initialize_storage_driver',
      orgId,
      userId,
      documentId,
      entityType: existingDoc.entity_type,
      entityId: existingDoc.entity_id,
      storageMode: storageProfile?.mode || null,
    });
  }

  // Delete from storage
  try {
    await driver.delete(existingDoc.path);
  } catch (err) {
    console.error('Storage deletion error:', err);
    return trackedResult(502, { error: 'storage_delete_failed' }, err, {
      action: 'delete_storage_object',
      orgId,
      userId,
      documentId,
      entityType: existingDoc.entity_type,
      entityId: existingDoc.entity_id,
      path: existingDoc.path || null,
      storageMode: storageProfile?.mode || null,
    });
  }

  // Delete from Documents table
  const { error: deleteError } = await withOrgScope(client, 'Documents', orgId)
    .delete()
    .eq('id', documentId);

  if (deleteError) {
    console.error('Document deletion error:', deleteError);
    return trackedResult(500, { error: 'delete_failed' }, deleteError, {
      action: 'delete_document_record',
      orgId,
      userId,
      documentId,
      entityType: existingDoc.entity_type,
      entityId: existingDoc.entity_id,
      table: 'Documents',
      operation: 'delete',
      storageDeleted: true,
    });
  }

  // Audit log
  await logAuditEvent(supabase, {
    orgId,
    userId,
    userEmail,
    userRole,
    actionType: AUDIT_ACTIONS.FILE_DELETED,
    actionCategory: AUDIT_CATEGORIES.FILES,
    resourceType: `${existingDoc.entity_type}_file`,
    resourceId: documentId,
    details: {
      entity_type: existingDoc.entity_type,
      entity_id: existingDoc.entity_id,
      file_size: existingDoc.size,
      storage_mode: storageProfile.mode
    }
  });

  return { status: 200, body: { message: 'deleted' } };
}

export default async function handler(context, req) {
  let trackingSupabase = null;
  let trackingOrgId = null;
  let trackingUserId = null;

  try {
    const method = req.method;

    // Parse JSON body for PUT/DELETE requests
    if ((method === 'PUT' || method === 'DELETE') && req.body) {
      try {
        // Only parse if body is a Buffer (not already parsed)
        if (Buffer.isBuffer(req.body)) {
          const bodyText = req.body.toString('utf8');
          req.body = bodyText ? JSON.parse(bodyText) : {};
        } else if (typeof req.body === 'string') {
          req.body = req.body ? JSON.parse(req.body) : {};
        }
      } catch (err) {
        console.error('Failed to parse JSON body:', err.message);
        return respond(context, 400, { error: 'invalid_json_body' });
      }
    }

    // Read environment and create Supabase admin client
    const env = readEnv(context);
    const adminConfig = readSupabaseAdminConfig(env);

    if (!adminConfig?.supabaseUrl || !adminConfig?.serviceRoleKey) {
      const errorDetails = {
        hasUrl: !!adminConfig?.supabaseUrl,
        hasKey: !!adminConfig?.serviceRoleKey
      };
      console.error('[ERROR] Missing Supabase admin credentials', errorDetails);
      context.log?.error?.('documents missing Supabase admin credentials', errorDetails);
      return respondWithTracking(context, req, trackingSupabase, 500, { error: 'server_misconfigured' });
    }

    // Auth check
    const supabase = createSupabaseAdminClient(adminConfig);
    trackingSupabase = supabase;

    const authorization = resolveBearerAuthorization(req);
    if (!authorization?.token) {
      return respond(context, 401, { error: 'missing_auth' });
    }

    const token = authorization.token;
    
    let authResult;
    try {
      authResult = await supabase.auth.getUser(token);
    } catch (err) {
      console.error('Token verification threw exception:', err.message);
      return respond(context, 401, { error: 'invalid_token' });
    }
    
    if (authResult.error || !authResult?.data?.user?.id) {
      return respond(context, 401, { error: 'invalid_token' });
    }

    const userId = authResult.data.user.id;
    trackingUserId = userId;
    const userEmail = authResult.data.user.email;
    
    // Validate email exists (required for audit logging)
    if (!userEmail) {
      console.error('[ERROR] User email missing from auth token', {
        userId
      });
      return respond(context, 401, { 
        error: 'invalid_token'
      });
    }

    // Determine org from query or body
    let orgId = req.query?.org_id;
    let multipartParts = null; // Store parsed parts to avoid double-parsing
    
    // For POST with multipart data, extract org_id from form data
    if (method === 'POST') {
      try {
        const contentType = req.headers['content-type'] || '';
        const boundary = contentType.split('boundary=')[1];
        
        if (boundary) {
          multipartParts = multipart.parse(req.body, boundary);
          const orgIdPart = multipartParts.find(p => p.name === 'org_id');
          
          if (orgIdPart) {
            orgId = orgIdPart.data.toString('utf8');
          }
        }
      } catch (err) {
        console.error('Failed to parse multipart data for org_id extraction:', err.message);
      }
    }

    if (!orgId) {
      return respond(context, 400, { error: 'org_id_required' });
    }
    trackingOrgId = orgId;

    // Step 7: Verify membership
    let role;
    try {
      role = await ensureMembership(supabase, orgId, userId);
    } catch (membershipError) {
      console.error('Membership check failed:', membershipError.message);
      context.log?.error?.('documents failed to verify membership', {
        message: membershipError?.message,
        orgId,
        userId,
      });
      return respondTrackedError(context, req, supabase, {
        status: 500,
        message: 'failed_to_verify_membership',
        orgId,
        userId,
        error: membershipError,
        metadata: {
          endpoint: 'documents',
          action: 'ensure_membership',
          orgId,
          userId,
        },
      });
    }

    if (!role) {
      console.warn('[WARN] User is not a member of organization', { orgId, userId });
      return respond(context, 403, { error: 'not_member' });
    }

    const userRole = role;

    // Route to handler
    let result;
    if (method === 'GET') {
      result = await handleGet(req, supabase, orgId, userId, userRole);
    } else if (method === 'POST') {
      result = await handlePost(req, supabase, supabase, orgId, userId, userEmail, userRole, env, multipartParts);
    } else if (method === 'PUT') {
      result = await handlePut(req, supabase, supabase, orgId, userId, userEmail, userRole);
    } else if (method === 'DELETE') {
      result = await handleDelete(req, supabase, supabase, orgId, userId, userEmail, userRole, env);
    } else {
      return respond(context, 405, { error: 'method_not_allowed' });
    }
    
    if (result.status >= 500) {
      const message = result.body?.message || result.body?.error || 'internal_server_error';
      return respondTrackedError(context, req, supabase, {
        status: result.status,
        message,
        orgId,
        userId,
        error: result.tracking?.error || new Error(message),
        metadata: {
          endpoint: 'documents',
          ...(result.tracking?.metadata || {}),
          response_body: result.body,
        },
      });
    }

    return respondWithTracking(context, req, supabase, result.status, result.body, { orgId, userId });
  } catch (error) {
    console.error('Unhandled error in documents API:', error);
    context.log?.error?.('Documents API crashed:', {
      message: error?.message,
      stack: error?.stack,
    });
    return respondTrackedError(context, req, trackingSupabase, {
      status: 500,
      message: 'internal_server_error',
      orgId: trackingOrgId,
      userId: trackingUserId,
      error,
      metadata: { endpoint: 'documents', action: 'unhandled_endpoint_failure' },
    });
  }
}
