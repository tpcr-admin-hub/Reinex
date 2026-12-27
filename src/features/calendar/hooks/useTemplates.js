import { useState, useEffect, useCallback, useRef } from 'react';
import { useOrg } from '@/org/OrgContext';
import { authenticatedFetch } from '@/lib/api-client.js';
import { readMissingLessonRate } from '../utils/lessonDialogModel.js';
import { useCalendarRows } from './useCalendar.js';

/**
 * Hook for fetching all lesson templates (Template Manager grid view)
 * @param {{ showInactive?: boolean, instructorId?: string }} options
 */
export function useTemplates({ showInactive = false, instructorId = null } = {}) {
  const { activeOrgId } = useOrg();

  const load = useCallback(() => authenticatedFetch('lesson-templates', {
    params: {
      org_id: activeOrgId,
      all: 'true',
      ...(showInactive ? { show_inactive: 'true' } : {}),
      ...(instructorId ? { instructor_id: instructorId } : {}),
    },
  }), [activeOrgId, showInactive, instructorId]);

  const { rows, ...status } = useCalendarRows({
    loadKey: activeOrgId ? `${activeOrgId}:${showInactive}:${instructorId || ''}` : null,
    load,
    fallback: 'טעינת השיעורים הקבועים נכשלה.',
  });
  return { templates: rows, ...status };
}

/**
 * The counts of a 409 'future_lessons_choice_required': the change touches lessons that were already
 * generated, nothing was saved, and the user has to choose. Null for any other error.
 */
export function readFutureLessonsChoice(error) {
  if (error?.data?.message !== 'future_lessons_choice_required') return null;
  return {
    affected: Number(error.data.future_lessons?.affected_lesson_count) || 0,
    kept: Number(error.data.future_lessons?.kept_lesson_count) || 0,
  };
}

/**
 * Hook for template CRUD operations. A failed call returns `error` (its text) and `cause` (the error
 * itself, for resolveUserErrorMessage and readFutureLessonsChoice).
 * `futureLessons` ('keep' or 'apply') answers 'future_lessons_choice_required'.
 */
export function useTemplateMutations() {
  const { activeOrgId } = useOrg();
  const [isSubmitting, setIsSubmitting] = useState(false);
  const pendingCountRef = useRef(0);

  const beginSubmitting = useCallback(() => {
    pendingCountRef.current += 1;
    setIsSubmitting(true);
  }, []);

  const finishSubmitting = useCallback(() => {
    pendingCountRef.current = Math.max(0, pendingCountRef.current - 1);
    if (pendingCountRef.current === 0) {
      setIsSubmitting(false);
    }
  }, []);

  const createTemplate = useCallback(
    async (templateData) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch('lesson-templates', {
          method: 'POST',
          body: {
            ...templateData,
            org_id: activeOrgId,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to create template', cause: err, missingRate: readMissingLessonRate(err) };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  const updateTemplate = useCallback(
    async (templateId, updates) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch(`lesson-templates/${templateId}`, {
          method: 'PUT',
          body: {
            ...updates,
            template_id: templateId,
            org_id: activeOrgId,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to update template', cause: err, missingRate: readMissingLessonRate(err) };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  const deleteTemplate = useCallback(
    async (templateId, { futureLessons } = {}) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch(`lesson-templates/${templateId}`, {
          method: 'DELETE',
          body: {
            template_id: templateId,
            org_id: activeOrgId,
            future_lessons: futureLessons,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to delete template', cause: err };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  const createTemplateOverride = useCallback(
    async (overrideData) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch('lesson-template-overrides', {
          method: 'POST',
          body: {
            ...overrideData,
            org_id: activeOrgId,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to create template override', cause: err };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  const deleteTemplateOverride = useCallback(
    async (overrideId) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch(`lesson-template-overrides/${overrideId}`, {
          method: 'DELETE',
          body: {
            override_id: overrideId,
            org_id: activeOrgId,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to delete template override', cause: err };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  const addTemplateParticipant = useCallback(
    async (templateId, studentId, { futureLessons } = {}) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch(`lesson-templates/${templateId}`, {
          method: 'PUT',
          body: {
            template_id: templateId,
            org_id: activeOrgId,
            add_student_ids: [studentId],
            future_lessons: futureLessons,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to add participant', cause: err };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  const removeTemplateParticipant = useCallback(
    async (templateId, studentId, { futureLessons } = {}) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch(`lesson-templates/${templateId}`, {
          method: 'PUT',
          body: {
            template_id: templateId,
            org_id: activeOrgId,
            remove_student_ids: [studentId],
            future_lessons: futureLessons,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to remove participant', cause: err };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  const matchWaitingEntryToTemplate = useCallback(
    async (templateId, waitingListEntryId, { futureLessons } = {}) => {
      beginSubmitting();
      try {
        const data = await authenticatedFetch(`lesson-templates/${templateId}`, {
          method: 'PUT',
          body: {
            template_id: templateId,
            org_id: activeOrgId,
            waiting_list_entry_id: waitingListEntryId,
            future_lessons: futureLessons,
          },
        });
        return { data, error: null };
      } catch (err) {
        return { data: null, error: err?.message || 'Failed to assign waiting list entry', cause: err };
      } finally {
        finishSubmitting();
      }
    },
    [activeOrgId, beginSubmitting, finishSubmitting],
  );

  return {
    createTemplate,
    updateTemplate,
    deleteTemplate,
    createTemplateOverride,
    deleteTemplateOverride,
    addTemplateParticipant,
    removeTemplateParticipant,
    matchWaitingEntryToTemplate,
    isSubmitting,
  };
}

/**
 * Hook for loading date-specific overrides for a single template.
 * @param {string|null} templateId
 * @param {{ enabled?: boolean }} options
 */
export function useTemplateOverrides(templateId, { enabled = true } = {}) {
  const { activeOrgId } = useOrg();
  const [overrides, setOverrides] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [refetchTrigger, setRefetchTrigger] = useState(0);

  const refetch = useCallback(() => {
    setRefetchTrigger((prev) => prev + 1);
  }, []);

  useEffect(() => {
    if (!enabled || !activeOrgId || !templateId) {
      setOverrides([]);
      setError(null);
      setIsLoading(false);
      return;
    }

    let cancelled = false;

    async function fetchOverrides() {
      setIsLoading(true);
      setError(null);

      try {
        const data = await authenticatedFetch('lesson-template-overrides', {
          params: {
            org_id: activeOrgId,
            template_id: templateId,
          },
        });

        if (!cancelled) {
          setOverrides(Array.isArray(data) ? data : []);
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Error fetching template overrides:', err);
          setError(err?.message || 'Failed to load template overrides');
          setOverrides([]);
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    }

    fetchOverrides();

    return () => {
      cancelled = true;
    };
  }, [activeOrgId, templateId, enabled, refetchTrigger]);

  return { overrides, isLoading, error, refetch };
}
