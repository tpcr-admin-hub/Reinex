import React from 'react';
import { RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button.jsx';
import { ChunkLoadError } from '@/lib/chunk-reload.js';
import { reportCrash } from '@/lib/crash-report.js';

const TEXTS = {
  crash: {
    title: 'משהו השתבש בעמוד',
    text: 'רענון העמוד בדרך כלל פותר את הבעיה. אם היא חוזרת, כדאי לפנות לתמיכה.',
  },
  missingFile: {
    title: 'העמוד לא נטען',
    text: 'ייתכן שיצאה גרסה חדשה של המערכת, או שאין חיבור לאינטרנט. יש לרענן את העמוד.',
  },
};

/**
 * Shows a Hebrew message and a reload button instead of a blank page. `scope="root"` wraps the whole
 * app; `scope="page"` wraps the page inside a shell, so the menu stays, and a new `resetKey` (the
 * path) recovers by itself.
 */
export default class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { failed: false, error: null };
  }

  static getDerivedStateFromError(error) {
    return { failed: true, error };
  }

  // The error itself is not logged here: it can hold what was on the screen.
  componentDidCatch(error) {
    reportCrash(error, this.props.scope);
  }

  componentDidUpdate(previous) {
    if (this.state.failed && previous.resetKey !== this.props.resetKey) {
      this.setState({ failed: false, error: null });
    }
  }

  render() {
    if (!this.state.failed) return this.props.children;

    const { title, text } = this.state.error instanceof ChunkLoadError ? TEXTS.missingFile : TEXTS.crash;
    return (
      <div
        role="alert"
        dir="rtl"
        className={this.props.scope === 'root'
          ? 'flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center'
          : 'flex flex-col items-center gap-3 px-6 py-16 text-center'}
      >
        <h1 className="text-xl font-semibold text-neutral-900">{title}</h1>
        <p className="max-w-md text-sm text-neutral-600">{text}</p>
        <Button type="button" onClick={() => window.location.reload()}>
          <RefreshCw aria-hidden="true" />
          רענון העמוד
        </Button>
      </div>
    );
  }
}
