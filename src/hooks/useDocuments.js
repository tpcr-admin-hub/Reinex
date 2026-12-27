/**
 * useDocuments Hook - Unified document management for students, instructors, organizations
 * Fetches documents from Documents table via /api/documents endpoint
 * Replaces prop-based file arrays from Students.files, Instructors.files
 */

import { useState, useEffect, useCallback } from 'react';
import { useAuth } from '@/auth/AuthContext.jsx';
import { useOrg } from '@/org/OrgContext.jsx';
import { useLatestRequest } from '@/hooks/useLatestRequest.js';
import { authenticatedFetch } from '@/lib/api-client.js';

// The server answers per file, so an upload that saved nothing is still a successful request.
const UPLOAD_REFUSAL_MESSAGES = {
  unsupported_file_type: 'סוג הקובץ אינו נתמך. אפשר להעלות PDF, תמונה, Word או Excel.',
  file_too_large: 'הקובץ גדול מדי.',
  invalid_document_date: 'התאריך אינו תקין. כדאי לבדוק את השנה.',
  storage_not_configured: 'האחסון עדיין לא הוגדר.',
};

/** Which files of an upload were not saved, and why: a line for each. */
export function refusedFilesText(payload) {
  return (payload?.errors || [])
    .map(({ fileName, error }) => `${fileName}: ${UPLOAD_REFUSAL_MESSAGES[error] || 'ההעלאה נכשלה.'}`)
    .join('\n');
}

/** The error to show when an upload answered 2xx and saved no file, or null. */
export function uploadRefusal(payload) {
  if (payload?.files?.length) return null;
  return new Error(UPLOAD_REFUSAL_MESSAGES[payload?.errors?.[0]?.error] || 'העלאת הקובץ נכשלה.');
}

export function useDocuments(entityType, entityId) {
  const { session } = useAuth();
  const { activeOrgId } = useOrg();
  const isSignedIn = Boolean(session);
  const [documents, setDocuments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const latest = useLatestRequest();

  /**
   * Fetch documents for the entity
   */
  const fetchDocuments = useCallback(async () => {
    const isCurrent = latest.begin();
    if (!entityId || !isSignedIn || !activeOrgId) {
      setDocuments([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const data = await authenticatedFetch('documents', {
        params: { entity_type: entityType, entity_id: entityId, org_id: activeOrgId },
      });
      if (isCurrent()) setDocuments(data?.documents || []);
    } catch (loadError) {
      if (!isCurrent()) return;
      console.error('Failed to load documents', loadError);
      setError(loadError);
      setDocuments([]);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, [isSignedIn, activeOrgId, entityType, entityId, latest]);

  const requireContext = useCallback(() => {
    if (!isSignedIn || !activeOrgId) throw new Error('יש לבחור ארגון ולהתחבר מחדש.');
  }, [isSignedIn, activeOrgId]);

  /**
   * Upload a new document
   */
  const uploadDocument = useCallback(async (file, metadata = {}) => {
    requireContext();

    const formData = new FormData();
    formData.append('file', file);
    formData.append('entity_type', entityType);
    formData.append('entity_id', entityId);
    formData.append('org_id', activeOrgId);
    for (const field of ['custom_name', 'relevant_date', 'expiration_date', 'definition_id']) {
      if (metadata[field]) formData.append(field, metadata[field]);
    }

    const data = await authenticatedFetch('documents', { method: 'POST', body: formData });
    const refusal = uploadRefusal(data);
    if (refusal) throw refusal;

    await fetchDocuments();
    return data.files[0];
  }, [requireContext, activeOrgId, entityType, entityId, fetchDocuments]);

  /**
   * Update document metadata
   */
  const updateDocument = useCallback(async (documentId, updates) => {
    requireContext();
    await authenticatedFetch(`documents/${documentId}`, { method: 'PUT', params: { org_id: activeOrgId }, body: updates });
    await fetchDocuments();
  }, [requireContext, activeOrgId, fetchDocuments]);

  /**
   * Delete a document
   */
  const deleteDocument = useCallback(async (documentId) => {
    requireContext();
    await authenticatedFetch(`documents/${documentId}`, { method: 'DELETE', params: { org_id: activeOrgId } });
    await fetchDocuments();
  }, [requireContext, activeOrgId, fetchDocuments]);

  /**
   * The url of a document's file: shown in the browser with `preview`, downloaded without it.
   */
  const getDownloadUrl = useCallback(async (documentId, preview = false) => {
    requireContext();
    const data = await authenticatedFetch('documents-download', {
      params: { document_id: documentId, org_id: activeOrgId, preview: preview ? 'true' : null },
    });
    return data.url;
  }, [requireContext, activeOrgId]);

  // Auto-fetch on mount and when dependencies change
  useEffect(() => {
    fetchDocuments();
  }, [fetchDocuments]);

  return {
    documents,
    loading,
    error,
    fetchDocuments,
    uploadDocument,
    updateDocument,
    deleteDocument,
    getDownloadUrl
  };
}
