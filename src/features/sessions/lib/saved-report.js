/**
 * What the signed-in user may do with a saved session report, as the server allows it
 * (PATCH /api/session-reports/{id}): who wrote it and the office correct its answers, and only the
 * office voids it. A locked or voided report is read only, and one with no saved questions (imported
 * from another system) cannot be corrected.
 */
export function reportActions(report, { userId = '', isOffice = false } = {}) {
  if (!report || report.voided_at || report.locked_at) return { canCorrect: false, canVoid: false };
  const isAuthor = Boolean(userId) && report.metadata?.authored_by === userId;
  return {
    canCorrect: Boolean(report.metadata?.form_schema_snapshot) && (isOffice || isAuthor),
    canVoid: isOffice,
  };
}
