import { useEffect } from 'react';
import { CheckCircle2, CloudOff, Loader2 } from 'lucide-react';
import { useWorkspaceStore } from './store/workspaceStore';
import { Sidebar } from './components/Sidebar';
import { SearchModal } from './components/SearchModal';
import { PageEditor } from './editor/PageEditor';
import { DatabaseView } from './components/DatabaseView';

export function App() {
  const init = useWorkspaceStore((s) => s.init);
  const activeId = useWorkspaceStore((s) => s.activeId);
  const activeType = useWorkspaceStore((s) => s.activeType);
  const saveStatus = useWorkspaceStore((s) => s.saveStatus);
  const lastOpCount = useWorkspaceStore((s) => s.lastOpCount);
  const navItems = useWorkspaceStore((s) => s.navItems);
  const toastMessage = useWorkspaceStore((s) => s.toastMessage);

  useEffect(() => {
    void init();
  }, [init]);

  const activeNav = navItems.find((n) => n.id === activeId);

  return (
    <div className="app-shell">
      <Sidebar />

      <main className="main-pane">
        <header className="topbar">
          <div className="topbar-breadcrumb">
            {activeNav ? (
              <>
                <span>{activeNav.icon}</span>
                <span>{activeNav.title}</span>
              </>
            ) : (
              <span>Private Notion</span>
            )}
          </div>

          <div className="topbar-status">
            {saveStatus === 'saving' && (
              <span className="status-pill saving">
                <Loader2 size={12} className="spin" /> 事务落盘中...
              </span>
            )}
            {saveStatus === 'dirty' && (
              <span className="status-pill dirty">待同步（150ms 防抖）</span>
            )}
            {saveStatus === 'saved' && (
              <span className="status-pill saved">
                <CheckCircle2 size={12} /> 已存入本地 SQLite
                {lastOpCount > 0 ? ` (${lastOpCount} ops)` : ''}
              </span>
            )}
            {saveStatus === 'error' && (
              <span className="status-pill error">
                <CloudOff size={12} /> 落盘失败，保留快照重试中
              </span>
            )}
          </div>
        </header>

        <div className="workspace-content">
          {!activeId ? (
            <div className="center-state">点击左侧新建一个页面或数据库开始使用</div>
          ) : activeType === 'database' ? (
            <DatabaseView key={activeId} dbId={activeId} />
          ) : (
            <PageEditor pageId={activeId} />
          )}
        </div>
      </main>

      <SearchModal />
      {toastMessage && <div className="toast-banner">{toastMessage}</div>}
    </div>
  );
}
