import type { RefObject } from 'react';
import {
  AlertCircle,
  ArrowUp,
  Check,
  Eye,
  FolderOpen,
  PencilLine,
  Scissors,
  Square,
  X,
} from 'lucide-react';
import type { AgentMode, AgentProbeResult, AgentProviderInfo } from '../../../shared/types';
import { BlockIcon } from '../icons/BlockIcon';
import {
  ModelSelectorPopover,
  shortProviderName,
  type ProviderVisualStatus,
} from './ModelSelectorPopover';

export interface AgentComposerProps {
  locale: 'zh' | 'en';
  textareaRef: RefObject<HTMLTextAreaElement>;
  activeId: string | null;
  activeType: 'page' | 'database';
  targetTitle: string;
  targetIcon: string;
  boundCwd: string;
  showCwdInput: boolean;
  cwdDraft: string;
  selectedText: string;
  prompt: string;
  isBusy: boolean;
  aiMode: AgentMode;
  providers: AgentProviderInfo[];
  resolvedProviderId: string;
  resolvedStatus: ProviderVisualStatus;
  readyFallback?: AgentProviderInfo;
  aiModel: string;
  aiEffort: string;
  probeResults: Record<string, AgentProbeResult>;
  probingProvider: string | null;
  onToggleCwdInput: () => void;
  onChangeCwdDraft: (val: string) => void;
  onSaveCwd: () => void;
  onCloseCwdInput: () => void;
  onClearSelectedText: () => void;
  onChangePrompt: (val: string) => void;
  onSelectModel: (providerId: string, modelId: string, effort?: string) => void;
  onChangeEffort: (effort: string) => void;
  onProbe: (providerId: string, modelId?: string) => Promise<void>;
  onRescan: () => Promise<void>;
  onOpenSettings: () => void;
  onToggleMode: () => void;
  onSend: () => void;
  onCancel: () => void;
}

export function AgentComposer({
  locale,
  textareaRef,
  activeId,
  activeType,
  targetTitle,
  targetIcon,
  boundCwd,
  showCwdInput,
  cwdDraft,
  selectedText,
  prompt,
  isBusy,
  aiMode,
  providers,
  resolvedProviderId,
  resolvedStatus,
  readyFallback,
  aiModel,
  aiEffort,
  probeResults,
  probingProvider,
  onToggleCwdInput,
  onChangeCwdDraft,
  onSaveCwd,
  onCloseCwdInput,
  onClearSelectedText,
  onChangePrompt,
  onSelectModel,
  onChangeEffort,
  onProbe,
  onRescan,
  onOpenSettings,
  onToggleMode,
  onSend,
  onCancel,
}: AgentComposerProps) {
  return (
    <div className="agent-composer-wrap">
      {(resolvedStatus.tone === 'warn' || resolvedStatus.tone === 'error') && (
        <div className={`agent-inline-alert is-${resolvedStatus.tone}`}>
          <div className="agent-inline-alert-main">
            <AlertCircle size={13} />
            <span className="agent-inline-alert-text">
              {resolvedStatus.detail ||
                (locale === 'zh'
                  ? '当前引擎尚未完成认证或不可用'
                  : 'Selected CLI needs attention')}
            </span>
          </div>
          <div className="agent-inline-alert-actions">
            {resolvedProviderId !== 'agy' && resolvedProviderId !== 'custom' && (
              <button
                type="button"
                className="agent-inline-switch-btn primary"
                onClick={onOpenSettings}
              >
                {locale === 'zh' ? '配置 API Key' : 'API Key'}
              </button>
            )}
            {readyFallback && (
              <button
                type="button"
                className="agent-inline-switch-btn"
                onClick={() => onSelectModel(readyFallback.id, '')}
              >
                {locale === 'zh'
                  ? `切到 ${shortProviderName(readyFallback.id, readyFallback.name)}`
                  : `Use ${shortProviderName(readyFallback.id, readyFallback.name)}`}
              </button>
            )}
          </div>
        </div>
      )}

      <div className="agent-composer-card">
        <div className="agent-composer-context">
          <span className="agent-ctx-pill" title={targetTitle}>
            <BlockIcon icon={targetIcon} fallback={activeType} size={12} />
            <span>{targetTitle}</span>
          </span>

          <button
            type="button"
            className={`agent-ctx-pill clickable ${boundCwd ? 'active' : ''}`}
            title={
              boundCwd
                ? `${locale === 'zh' ? '已绑定本地目录' : 'Working dir'}: ${boundCwd}`
                : locale === 'zh'
                  ? '绑定本地代码/项目目录'
                  : 'Bind local folder'
            }
            onClick={onToggleCwdInput}
          >
            <FolderOpen size={11} />
            <span>
              {boundCwd
                ? boundCwd.split('/').filter(Boolean).pop() || boundCwd
                : locale === 'zh'
                  ? '本地目录'
                  : 'Folder'}
            </span>
          </button>

          {selectedText && (
            <span className="agent-ctx-pill active" title={selectedText}>
              <Scissors size={11} />
              <span>
                {locale === 'zh' ? '已选片段' : 'Selection'} ({selectedText.length})
              </span>
              <button
                type="button"
                className="agent-ctx-pill-x"
                onClick={onClearSelectedText}
              >
                <X size={10} />
              </button>
            </span>
          )}
        </div>

        {showCwdInput && activeId && (
          <div className="agent-cwd-editor">
            <input
              type="text"
              className="agent-cwd-input"
              placeholder="/Users/.../my-project"
              value={cwdDraft}
              onChange={(e) => onChangeCwdDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  onSaveCwd();
                } else if (e.key === 'Escape') {
                  onCloseCwdInput();
                }
              }}
            />
            <button type="button" className="agent-cwd-save" onClick={onSaveCwd}>
              <Check size={12} />
            </button>
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="agent-composer-textarea"
          rows={2}
          placeholder={
            locale === 'zh'
              ? '描述要做的修改或提问…（Enter 发送，Shift+Enter 换行）'
              : 'Ask or edit with your local AI… (Enter to send)'
          }
          value={prompt}
          disabled={isBusy}
          onChange={(e) => onChangePrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              onSend();
            }
          }}
        />

        <div className="agent-composer-bar">
          <ModelSelectorPopover
            providers={providers}
            activeProviderId={resolvedProviderId}
            activeModelId={aiModel}
            activeEffort={aiEffort}
            probeResults={probeResults}
            probingProvider={probingProvider}
            disabled={isBusy}
            onSelect={onSelectModel}
            onChangeEffort={onChangeEffort}
            onProbe={onProbe}
            onRescan={onRescan}
            onOpenSettings={onOpenSettings}
          />

          <div className="agent-composer-right">
            <button
              type="button"
              className={`agent-mode-pill ${aiMode === 'edit' ? 'is-edit' : 'is-readonly'}`}
              disabled={isBusy}
              title={
                aiMode === 'edit'
                  ? locale === 'zh'
                    ? '当前：自动改库（完成后支持一键撤销），点击切换为仅建议'
                    : 'Auto Edit (1-click undo). Click for Read-only'
                  : locale === 'zh'
                    ? '当前：仅只读建议，点击切换为自动改库'
                    : 'Read-only advice. Click for Auto Edit'
              }
              onClick={onToggleMode}
            >
              {aiMode === 'edit' ? <PencilLine size={11} /> : <Eye size={11} />}
              <span>
                {aiMode === 'edit'
                  ? locale === 'zh'
                    ? '自动改库'
                    : 'Edit'
                  : locale === 'zh'
                    ? '仅建议'
                    : 'Read'}
              </span>
            </button>

            {isBusy ? (
              <button
                type="button"
                className="agent-stop-circle"
                title={locale === 'zh' ? '停止执行' : 'Stop'}
                onClick={onCancel}
              >
                <Square size={10} />
              </button>
            ) : (
              <button
                type="button"
                className="agent-send-circle"
                disabled={!prompt.trim()}
                title={locale === 'zh' ? '发送 (Enter)' : 'Send (Enter)'}
                onClick={onSend}
              >
                <ArrowUp size={14} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
