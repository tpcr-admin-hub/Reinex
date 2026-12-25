import { useCallback, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';

import { useMediaQuery } from './use-media-query.js';

/**
 * A list and the details of its chosen item. Side by side they are both shown; when the screen is too
 * narrow for that (`narrowQuery`) they take turns: the list, or the details with a way back.
 *
 * The open item is in the address (`param`), so the phone's back gesture returns to the list and a
 * reload stays on the same item. The page keeps its own selection and starts it from `openId`.
 *
 * `shown(found)` says what to render; an item that is no longer in the list returns to the list.
 *
 *   const detail = useListDetail('employee', NARROW_SCREEN_QUERY);
 *   const { list, details } = detail.shown(selected?.id === detail.openId);
 */
export function useListDetail(param, narrowQuery) {
  const narrow = useMediaQuery(narrowQuery);
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const openId = params.get(param) || '';
  const openedHere = useRef(false);
  const lastRow = useRef(null);

  const open = useCallback((id) => {
    if (!window.matchMedia(narrowQuery).matches) return;
    lastRow.current = document.activeElement;
    openedHere.current = true;
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set(param, id);
      return next;
    });
  }, [narrowQuery, param, setParams]);

  const close = useCallback(() => {
    if (openedHere.current) {
      navigate(-1);
      return;
    }
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.delete(param);
      return next;
    }, { replace: true });
  }, [navigate, param, setParams]);

  // Back on the list, the item that was open is in view again.
  useEffect(() => {
    if (openId) return;
    openedHere.current = false;
    if (narrow && lastRow.current?.isConnected) {
      lastRow.current.scrollIntoView({ block: 'center' });
      lastRow.current.focus({ preventScroll: true });
    }
    lastRow.current = null;
  }, [openId, narrow]);

  const shown = (found) => {
    const details = narrow && Boolean(openId) && found;
    return { list: !details, details: !narrow || details, back: details };
  };

  return { openId, narrow, shown, open, close };
}
