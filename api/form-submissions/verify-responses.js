/**
 * The response bodies of a failed public-form verification. The wording is our own Hebrew business
 * copy, so each body carries the user-message marker (docs/project-rules/30).
 */
import { withUserMessage } from '../_shared/user-message.js';

export const INVALID_VERIFY_MESSAGE = 'מזהה או קוד אימות שגויים';
export const VERIFY_LOCKDOWN_MESSAGE = 'הגישה לטופס ננעלה זמנית אחרי כמה ניסיונות שגויים. אפשר לנסות שוב בעוד 15 דקות, או לבקש קישור חדש.';

/** 401: the id or the code does not match. */
export const invalidVerifyBody = () => withUserMessage({ message: INVALID_VERIFY_MESSAGE });
/** 429: too many wrong codes; the link is locked (claim_form_access), not deleted. */
export const verifyLockdownBody = () => withUserMessage({ message: VERIFY_LOCKDOWN_MESSAGE });
