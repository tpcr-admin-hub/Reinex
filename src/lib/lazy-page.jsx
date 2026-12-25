import React, { Suspense, lazy } from 'react';
import PageLoading from '@/components/PageLoading.jsx';
import { loadPageFile } from '@/lib/chunk-reload.js';

/**
 * A page loaded from its own file when it is first opened. Every page gets its own Suspense, so
 * moving to a page that is still loading shows the loading state at once instead of the old page.
 */
export function lazyPage(importer, { fullScreen = false } = {}) {
  const Page = lazy(() => loadPageFile(importer));
  return function LazyPage(props) {
    return (
      <Suspense fallback={<PageLoading fullScreen={fullScreen} />}>
        <Page {...props} />
      </Suspense>
    );
  };
}
