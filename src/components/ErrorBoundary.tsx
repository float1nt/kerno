import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { getMessages } from '../i18n';
import { useWorkspaceStore } from '../store/workspaceStore';

interface ErrorBoundaryProps {
  resetKey?: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Kerno ErrorBoundary]', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      const locale = useWorkspaceStore.getState().locale;
      const isZh = locale === 'zh';
      const t = getMessages(locale);
      return (
        <div className="center-state" style={{ flexDirection: 'column', gap: 12, padding: 32 }}>
          <AlertTriangle size={26} color="var(--danger)" />
          <strong>{isZh ? '页面渲染出现异常' : 'Something went wrong while rendering'}</strong>
          <code
            style={{
              maxWidth: 560,
              padding: '8px 12px',
              borderRadius: 6,
              background: 'var(--bg-sidebar)',
              border: '1px solid var(--border)',
              fontSize: 12,
              wordBreak: 'break-word',
            }}
          >
            {this.state.error.message}
          </code>
          <button
            type="button"
            className="primary-btn"
            onClick={() => this.setState({ error: null })}
          >
            <RotateCcw size={13} /> {isZh ? '重新加载视图' : 'Reload view'}
          </button>
          <span className="schema-hint">{t.settingsFooterNote}</span>
        </div>
      );
    }
    return this.props.children;
  }
}
