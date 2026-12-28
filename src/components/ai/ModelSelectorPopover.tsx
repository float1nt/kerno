import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  Brain,
  Check,
  ChevronDown,
  Loader2,
  RefreshCw,
  Search,
  Settings,
  X,
} from 'lucide-react';
import type {
  AgentModelOption,
  AgentProbeResult,
  AgentProviderInfo,
} from '../../../shared/types';
import { useI18n } from '../../i18n';

export type ProviderStatusTone = 'verified' | 'ready' | 'warn' | 'error' | 'unknown' | 'missing';

export interface ProviderVisualStatus {
  tone: ProviderStatusTone;
  label: string;
  detail?: string;
}

export function formatEffortLabel(effort: string, locale: 'zh' | 'en'): string {
  switch (effort) {
    case 'low':
      return locale === 'zh' ? '低' : 'Low';
    case 'medium':
      return locale === 'zh' ? '中' : 'Med';
    case 'high':
      return locale === 'zh' ? '高' : 'High';
    case 'xhigh':
      return locale === 'zh' ? '极高' : 'XHigh';
    default:
      return effort;
  }
}

export function resolveEffectiveEffort(
  modelOpt: AgentModelOption | undefined,
  selectedEffort: string,
): string {
  const efforts = modelOpt?.efforts ?? [];
  if (efforts.length === 0) return '';
  if (selectedEffort && efforts.includes(selectedEffort)) {
    return selectedEffort;
  }
  return modelOpt?.default_effort || efforts[0] || '';
}

export function getProviderVisualStatus(
  p: AgentProviderInfo | undefined,
  probe: AgentProbeResult | undefined,
  locale: 'zh' | 'en',
): ProviderVisualStatus {
  if (!p) {
    return { tone: 'missing', label: locale === 'zh' ? '未检测' : 'Unknown' };
  }
  if (p.id === 'custom') {
    return {
      tone: 'unknown',
      label: locale === 'zh' ? '自定义' : 'Custom',
      detail: p.auth_hint ?? undefined,
    };
  }
  if (!p.installed) {
    return {
      tone: 'missing',
      label: locale === 'zh' ? '未安装' : 'Missing',
      detail: p.auth_hint ?? undefined,
    };
  }
  if (probe) {
    if (probe.ok) {
      return {
        tone: 'verified',
        label:
          locale === 'zh'
            ? `已实测 · ${(probe.latency_ms / 1000).toFixed(1)}s`
            : `Verified · ${(probe.latency_ms / 1000).toFixed(1)}s`,
        detail: probe.detail,
      };
    }
    if (probe.auth_required) {
      return {
        tone: 'warn',
        label: locale === 'zh' ? '需登录' : 'Auth needed',
        detail: probe.detail,
      };
    }
    return {
      tone: 'error',
      label: locale === 'zh' ? '连接异常' : 'Failed',
      detail: probe.detail,
    };
  }
  if (p.auth_state === 'ready') {
    return {
      tone: 'ready',
      label: locale === 'zh' ? '已登录' : 'Signed in',
      detail: p.auth_hint ?? undefined,
    };
  }
  if (p.auth_state === 'needs_auth') {
    return {
      tone: 'warn',
      label: locale === 'zh' ? '需登录' : 'Auth needed',
      detail: p.auth_hint ?? undefined,
    };
  }
  return {
    tone: 'unknown',
    label: locale === 'zh' ? '待验证' : 'Untested',
    detail: p.auth_hint ?? undefined,
  };
}

export function shortProviderName(id: string, fallback: string): string {
  switch (id) {
    case 'agy':
      return 'Antigravity';
    case 'codex':
      return 'Codex';
    case 'dsh':
      return 'DeepSeek';
    case 'claude':
      return 'Claude';
    case 'gemini':
      return 'Gemini';
    case 'opencode':
      return 'OpenCode';
    case 'custom':
      return 'Custom';
    default:
      return fallback;
  }
}

export function getProviderMonogram(id: string): string {
  switch (id) {
    case 'agy':
      return 'AG';
    case 'codex':
      return 'CX';
    case 'dsh':
      return 'DS';
    case 'claude':
      return 'CL';
    case 'gemini':
      return 'GM';
    case 'opencode':
      return 'OC';
    default:
      return 'AI';
  }
}

export function protocolBadgeLabel(protocol: AgentProviderInfo['protocol']): string | null {
  if (protocol === 'acp') return 'ACP';
  if (protocol === 'native_jsonl') return 'JSONL';
  return null;
}

interface ModelSelectorPopoverProps {
  providers: AgentProviderInfo[];
  activeProviderId: string;
  activeModelId: string;
  activeEffort: string;
  probeResults: Record<string, AgentProbeResult>;
  probingProvider: string | null;
  disabled?: boolean;
  onSelect: (providerId: string, modelId: string, effort?: string) => void;
  onChangeEffort: (effort: string) => void;
  onProbe: (providerId: string, modelId?: string) => Promise<void>;
  onRescan: () => Promise<void>;
  onOpenSettings: () => void;
}

interface PopoverCoords {
  left: number;
  bottom?: number;
  top?: number;
  width: number;
}

export function ModelSelectorPopover({
  providers,
  activeProviderId,
  activeModelId,
  activeEffort,
  probeResults,
  probingProvider,
  disabled = false,
  onSelect,
  onChangeEffort,
  onProbe,
  onRescan,
  onOpenSettings,
}: ModelSelectorPopoverProps) {
  const { locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [rescanning, setRescanning] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const activeProvider = useMemo(
    () => providers.find((p) => p.id === activeProviderId),
    [providers, activeProviderId],
  );
  const activeStatus = getProviderVisualStatus(
    activeProvider,
    probeResults[activeProviderId],
    locale,
  );

  const activeModelOption = useMemo(() => {
    if (!activeProvider) return undefined;
    if (activeModelId) {
      const exact = activeProvider.models.find((m) => m.id === activeModelId);
      if (exact) return exact;
    }
    return activeProvider.models.find((m) => m.is_default) ?? activeProvider.models[0];
  }, [activeProvider, activeModelId]);

  const effectiveModelId = activeModelOption?.id ?? activeModelId;
  const effectiveEffort = resolveEffectiveEffort(activeModelOption, activeEffort);
  const supportedEfforts = activeModelOption?.efforts ?? [];

  const effectiveModelLabel = useMemo(() => {
    if (!activeProvider) return effectiveModelId || (locale === 'zh' ? '默认' : 'Default');
    if (activeProvider.id === 'custom') {
      return locale === 'zh' ? '自定义命令' : 'Custom CLI';
    }
    if (activeModelOption) {
      if (!activeModelOption.id) {
        return locale === 'zh' ? '默认' : 'Default';
      }
      return activeModelOption.label.replace(/\s*\(配置默认\)|\s*\(默认\)|\s*\(Default\)/gi, '');
    }
    return effectiveModelId || (locale === 'zh' ? '默认' : 'Default');
  }, [activeProvider, activeModelOption, effectiveModelId, locale]);

  const updatePosition = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.min(364, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    if (spaceAbove >= 300 || spaceAbove >= spaceBelow) {
      setCoords({ left, bottom: window.innerHeight - rect.top + 8, width });
    } else {
      setCoords({ left, top: rect.bottom + 8, width });
    }
  };

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    const raf = window.requestAnimationFrame(() => searchRef.current?.focus());
    return () => window.cancelAnimationFrame(raf);
  }, [open, providers.length]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onResize = () => updatePosition();

    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const filteredProviders = useMemo(() => {
    const q = query.trim().toLowerCase();
    const score = (p: AgentProviderInfo): number => {
      if (p.id === 'custom') return 90;
      if (!p.installed) return 80;
      const probe = probeResults[p.id];
      if (probe?.ok) return 0;
      if (p.auth_state === 'ready' && !probe) return 10;
      if (p.auth_state === 'unknown' && !probe) return 20;
      if (probe && !probe.ok && !probe.auth_required) return 40;
      if (p.auth_state === 'needs_auth' || probe?.auth_required) return 50;
      return 30;
    };

    const sorted = [...providers].sort((a, b) => score(a) - score(b));
    if (!q) return sorted;

    return sorted
      .map((p) => {
        const providerMatch =
          p.name.toLowerCase().includes(q) ||
          p.id.toLowerCase().includes(q) ||
          p.protocol.toLowerCase().includes(q);
        if (providerMatch) return p;
        const matchedModels = p.models.filter(
          (m) => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q),
        );
        if (matchedModels.length > 0) {
          return { ...p, models: matchedModels };
        }
        return null;
      })
      .filter((p): p is AgentProviderInfo => p !== null);
  }, [providers, probeResults, query]);

  const handleRescan = async () => {
    if (rescanning) return;
    setRescanning(true);
    try {
      await onRescan();
    } finally {
      setRescanning(false);
    }
  };

  const handleCycleEffort = () => {
    if (supportedEfforts.length < 2) return;
    const idx = supportedEfforts.indexOf(effectiveEffort);
    const next = supportedEfforts[(idx + 1) % supportedEfforts.length];
    onChangeEffort(next);
  };

  return (
    <div className="agent-model-controls">
      <button
        ref={triggerRef}
        type="button"
        className={`agent-model-trigger ${open ? 'open' : ''}`}
        disabled={disabled}
        title={
          activeStatus.detail
            ? `${activeProvider?.name ?? activeProviderId} · ${effectiveModelLabel} (${activeStatus.detail})`
            : `${activeProvider?.name ?? activeProviderId} · ${effectiveModelLabel}`
        }
        onClick={() => {
          setQuery('');
          setOpen((v) => !v);
        }}
      >
        <span className={`agent-status-dot is-${activeStatus.tone}`} />
        <span className="agent-model-trigger-provider">
          {shortProviderName(activeProviderId, activeProvider?.name ?? activeProviderId)}
        </span>
        <span className="agent-model-trigger-sep">·</span>
        <span className="agent-model-trigger-name">{effectiveModelLabel}</span>
        <ChevronDown size={12} className="agent-model-trigger-caret" />
      </button>

      {supportedEfforts.length > 0 && effectiveEffort && (
        <button
          type="button"
          className="agent-effort-pill"
          disabled={disabled}
          title={
            locale === 'zh'
              ? `推理强度：${formatEffortLabel(effectiveEffort, locale)}（点击循环切换，也可在模型面板中直接点选）`
              : `Reasoning effort: ${formatEffortLabel(effectiveEffort, locale)} (click to cycle)`
          }
          onClick={handleCycleEffort}
        >
          <Brain size={11} />
          <span>{formatEffortLabel(effectiveEffort, locale)}</span>
        </button>
      )}

      {open &&
        coords &&
        createPortal(
          <div
            ref={popoverRef}
            className="agent-model-popover"
            style={{
              left: coords.left,
              top: coords.top,
              bottom: coords.bottom,
              width: coords.width,
            }}
          >
            <div className="agent-model-pop-head">
              <div className="agent-model-search">
                <Search size={13} className="agent-model-search-ic" />
                <input
                  ref={searchRef}
                  type="text"
                  className="agent-model-search-input"
                  placeholder={locale === 'zh' ? '搜索外部引擎或模型…' : 'Search agent or model…'}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                {query && (
                  <button
                    type="button"
                    className="agent-model-search-clear"
                    onClick={() => setQuery('')}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
              <button
                type="button"
                className="agent-model-icon-btn"
                title={locale === 'zh' ? '重新扫描本机 CLI 与模型列表' : 'Rescan local CLIs'}
                onClick={() => void handleRescan()}
              >
                <RefreshCw size={13} className={rescanning ? 'spin' : ''} />
              </button>
            </div>

            <div className="agent-model-pop-list">
              {filteredProviders.length === 0 ? (
                <div className="agent-model-empty">
                  {locale === 'zh' ? '没有匹配的引擎或模型' : 'No matching agent or model'}
                </div>
              ) : (
                filteredProviders.map((p) => {
                  const probe = probeResults[p.id];
                  const status = getProviderVisualStatus(p, probe, locale);
                  const proto = protocolBadgeLabel(p.protocol);
                  const isProbing = probingProvider === p.id;
                  const probeModel =
                    p.id === activeProviderId
                      ? effectiveModelId || p.default_model || undefined
                      : p.default_model || undefined;

                  return (
                    <div key={p.id} className="agent-model-group">
                      <div className="agent-model-group-head">
                        <div className="agent-model-group-title">
                          <span className={`agent-mini-badge brand-${p.id}`}>
                            {getProviderMonogram(p.id)}
                          </span>
                          <span className="agent-model-group-name">{p.name}</span>
                          {proto && <span className="agent-proto-pill">{proto}</span>}
                          <span className={`agent-status-chip is-${status.tone}`}>
                            <span className={`agent-status-dot is-${status.tone}`} />
                            <span>{status.label}</span>
                          </span>
                        </div>
                        {p.installed && p.id !== 'custom' && (
                          <button
                            type="button"
                            className="agent-probe-btn"
                            disabled={Boolean(probingProvider)}
                            title={
                              locale === 'zh'
                                ? '发起真实协议/连通性实测'
                                : 'Run live connectivity probe'
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              void onProbe(p.id, probeModel);
                            }}
                          >
                            {isProbing ? (
                              <Loader2 size={11} className="spin" />
                            ) : (
                              <Activity size={11} />
                            )}
                            <span>{locale === 'zh' ? '实测' : 'Test'}</span>
                          </button>
                        )}
                      </div>

                      {status.detail && (
                        <div className={`agent-model-group-detail is-${status.tone}`}>
                          {status.detail}
                        </div>
                      )}

                      {p.id === 'custom' ? (
                        <button
                          type="button"
                          className={`agent-model-item ${activeProviderId === 'custom' ? 'active' : ''}`}
                          onClick={() => {
                            onSelect('custom', '', '');
                            setOpen(false);
                          }}
                        >
                          <span className="agent-model-item-label">
                            {locale === 'zh'
                              ? '使用设置中的自定义 CLI 命令'
                              : 'Use custom CLI command'}
                          </span>
                          {activeProviderId === 'custom' && <Check size={13} />}
                        </button>
                      ) : !p.installed ? (
                        <div className="agent-model-uninstalled">
                          {locale === 'zh' ? '未在 PATH 中检测到该 CLI' : 'CLI not found in PATH'}
                        </div>
                      ) : (
                        <div className="agent-model-items">
                          {p.models.map((m) => {
                            const isSelected =
                              activeProviderId === p.id &&
                              (effectiveModelId === m.id || (!activeModelId && m.is_default));
                            return (
                              <button
                                key={`${p.id}:${m.id}`}
                                type="button"
                                className={`agent-model-item ${isSelected ? 'active' : ''}`}
                                onClick={() => {
                                  const nextModelId =
                                    m.is_default && m.id === p.default_model ? '' : m.id;
                                  const nextEffort = resolveEffectiveEffort(m, activeEffort);
                                  onSelect(p.id, nextModelId, nextEffort);
                                  setOpen(false);
                                }}
                              >
                                <span className="agent-model-item-label">{m.label}</span>
                                {m.is_default && (
                                  <span className="agent-model-default-tag">
                                    {locale === 'zh' ? '默认' : 'Default'}
                                  </span>
                                )}
                                {isSelected && <Check size={13} className="agent-model-check" />}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {supportedEfforts.length > 0 && (
              <div className="agent-effort-bar">
                <span className="agent-effort-bar-label">
                  <Brain size={12} />
                  <span>{locale === 'zh' ? '推理强度' : 'Effort'}</span>
                </span>
                <div className="agent-effort-seg">
                  {supportedEfforts.map((lv) => (
                    <button
                      key={lv}
                      type="button"
                      className={`agent-effort-seg-btn ${effectiveEffort === lv ? 'active' : ''}`}
                      onClick={() => onChangeEffort(lv)}
                    >
                      {formatEffortLabel(lv, locale)}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="agent-model-pop-foot">
              <span className="agent-model-pop-hint">
                {locale === 'zh'
                  ? '基于 ACP / 原生 JSONL 调度本机引擎'
                  : 'Dispatches local CLIs via ACP / JSONL'}
              </span>
              <button
                type="button"
                className="agent-model-settings-btn"
                onClick={() => {
                  setOpen(false);
                  onOpenSettings();
                }}
              >
                <Settings size={12} />
                <span>{locale === 'zh' ? '引擎与 Key' : 'Keys & Settings'}</span>
              </button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
