import { Clock, MessageSquare, Plus, Search, Trash2, X } from 'lucide-react';
import type { AgentThreadSummary } from '../../../shared/types';
import { getProviderMonogram } from './ModelSelectorPopover';

function formatRelativeTime(ts: number, locale: 'zh' | 'en'): string {
  const diff = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return locale === 'zh' ? '刚刚' : 'Just now';
  if (mins < 60) return locale === 'zh' ? `${mins} 分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return locale === 'zh' ? `${hrs} 小时前` : `${hrs}h ago`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

export interface AgentHistoryViewProps {
  locale: 'zh' | 'en';
  threads: AgentThreadSummary[];
  totalCount: number;
  activeThreadId: string | null;
  query: string;
  onChangeQuery: (q: string) => void;
  isThreadRunning: (threadId: string) => boolean;
  onSelectThread: (threadId: string) => void;
  onDeleteThread: (threadId: string) => void;
  onNewThread: () => void;
}

export function AgentHistoryView({
  locale,
  threads,
  totalCount,
  activeThreadId,
  query,
  onChangeQuery,
  isThreadRunning,
  onSelectThread,
  onDeleteThread,
  onNewThread,
}: AgentHistoryViewProps) {
  return (
    <div className="agent-history-pane">
      <div className="agent-history-toolbar">
        <div className="agent-model-search">
          <Search size={13} className="agent-model-search-ic" />
          <input
            type="text"
            className="agent-model-search-input"
            placeholder={locale === 'zh' ? '搜索历史对话标题或内容…' : 'Search conversations…'}
            value={query}
            onChange={(e) => onChangeQuery(e.target.value)}
          />
          {query && (
            <button
              type="button"
              className="agent-model-search-clear"
              onClick={() => onChangeQuery('')}
            >
              <X size={11} />
            </button>
          )}
        </div>
        <button type="button" className="agent-history-new-btn" onClick={onNewThread}>
          <Plus size={12} />
          <span>{locale === 'zh' ? '新对话' : 'New'}</span>
        </button>
      </div>

      <div className="agent-history-list">
        {threads.length === 0 ? (
          <div className="agent-history-empty">
            <MessageSquare size={20} />
            <span>
              {totalCount === 0
                ? locale === 'zh'
                  ? '还没有历史对话记录，发起一次 AI 协作后会自动保存在本地 SQLite 中'
                  : 'No conversation history yet'
                : locale === 'zh'
                  ? '没有匹配的历史对话'
                  : 'No matching conversations'}
            </span>
          </div>
        ) : (
          threads.map((th) => {
            const isCurrent = th.id === activeThreadId;
            const isRunning = isThreadRunning(th.id);
            return (
              <div
                key={th.id}
                className={`agent-history-item ${isCurrent ? 'active' : ''}`}
                onClick={() => onSelectThread(th.id)}
              >
                <div className="agent-history-item-top">
                  <span className={`agent-mini-badge brand-${th.provider}`}>
                    {getProviderMonogram(th.provider)}
                  </span>
                  <strong className="agent-history-item-title">{th.title}</strong>
                  {isRunning ? (
                    <span className="agent-session-pill">
                      <span className="agent-session-dot" />
                      <span>{locale === 'zh' ? '运行中' : 'Running'}</span>
                    </span>
                  ) : (
                    <span className="agent-history-time">
                      <Clock size={10} />
                      {formatRelativeTime(th.updated_at, locale)}
                    </span>
                  )}
                </div>
                {th.last_preview && (
                  <div className="agent-history-preview">{th.last_preview}</div>
                )}
                <div className="agent-history-item-foot">
                  <span className="agent-history-meta-tag">
                    {locale === 'zh' ? `${th.run_count} 轮` : `${th.run_count} turn(s)`}
                  </span>
                  {th.target_title && (
                    <span className="agent-history-meta-tag page" title={th.target_title}>
                      {th.target_title}
                    </span>
                  )}
                  {!isRunning && (
                    <button
                      type="button"
                      className="agent-history-del"
                      title={locale === 'zh' ? '删除对话' : 'Delete conversation'}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteThread(th.id);
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
