import type { LucideIcon } from 'lucide-react';
import {
  Activity,
  Archive,
  BarChart3,
  Binary,
  Blocks,
  BookMarked,
  BookOpen,
  Bookmark,
  Bot,
  Boxes,
  Braces,
  Brain,
  Bug,
  Calendar,
  Cloud,
  Code2,
  Compass,
  Cpu,
  Database,
  FileCode,
  FileText,
  Files,
  Fingerprint,
  Flag,
  Flame,
  Folder,
  Folders,
  Gauge,
  GitBranch,
  Globe,
  Heart,
  Inbox,
  Kanban,
  KeyRound,
  Layers,
  LayoutGrid,
  Lightbulb,
  ListTodo,
  Lock,
  Milestone,
  Network,
  Newspaper,
  NotebookPen,
  Palette,
  PenLine,
  PieChart,
  Plug,
  Quote,
  Radar,
  Rocket,
  ScanEye,
  ScrollText,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  StickyNote,
  Table2,
  Tag,
  Target,
  Terminal,
  Trophy,
  User,
  Users,
  Workflow,
  Wrench,
  Zap,
} from 'lucide-react';

export type IconCategoryId = 'all' | 'docs' | 'data' | 'tech' | 'security' | 'general';

export type IconColorKey =
  | 'default'
  | 'slate'
  | 'blue'
  | 'indigo'
  | 'purple'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'cyan';

export interface IconColorToken {
  key: IconColorKey;
  labelZh: string;
  labelEn: string;
  /** 亮色模式前景色 */
  light: string;
  /** 暗色模式前景色 */
  dark: string;
  /** 色板预览圆点色 */
  swatch: string;
}

export const ICON_COLORS: IconColorToken[] = [
  { key: 'default', labelZh: '默认单色', labelEn: 'Default', light: 'currentColor', dark: 'currentColor', swatch: '#787774' },
  { key: 'slate', labelZh: '石墨灰', labelEn: 'Slate', light: '#475569', dark: '#94a3b8', swatch: '#64748b' },
  { key: 'blue', labelZh: '钴蓝', labelEn: 'Blue', light: '#2563eb', dark: '#60a5fa', swatch: '#3b82f6' },
  { key: 'indigo', labelZh: '靛青', labelEn: 'Indigo', light: '#4f46e5', dark: '#818cf8', swatch: '#6366f1' },
  { key: 'purple', labelZh: '暮紫', labelEn: 'Purple', light: '#7c3aed', dark: '#a78bfa', swatch: '#8b5cf6' },
  { key: 'cyan', labelZh: '青蓝', labelEn: 'Cyan', light: '#0891b2', dark: '#22d3ee', swatch: '#06b6d4' },
  { key: 'emerald', labelZh: '翡翠绿', labelEn: 'Emerald', light: '#059669', dark: '#34d399', swatch: '#10b981' },
  { key: 'amber', labelZh: '琥珀金', labelEn: 'Amber', light: '#d97706', dark: '#fbbf24', swatch: '#f59e0b' },
  { key: 'rose', labelZh: '绯红', labelEn: 'Rose', light: '#e11d48', dark: '#fb7185', swatch: '#f43f5e' },
];

export const ICON_COLOR_MAP = new Map<IconColorKey, IconColorToken>(
  ICON_COLORS.map((c) => [c.key, c]),
);

export interface CuratedIconDef {
  id: string;
  labelZh: string;
  labelEn: string;
  category: Exclude<IconCategoryId, 'all'>;
  keywords: string;
  component: LucideIcon;
}

export const CURATED_ICONS: CuratedIconDef[] = [
  // 文档与笔记
  { id: 'file-text', labelZh: '文档', labelEn: 'Document', category: 'docs', keywords: 'doc page note 页面 文档 笔记 文本', component: FileText },
  { id: 'book-open', labelZh: '指南', labelEn: 'Guide', category: 'docs', keywords: 'book guide manual wiki 书 指南 教程 手册 知识库', component: BookOpen },
  { id: 'book-marked', labelZh: '手册', labelEn: 'Handbook', category: 'docs', keywords: 'handbook manual reference 书签 典籍 手册', component: BookMarked },
  { id: 'notebook-pen', labelZh: '随笔', labelEn: 'Notebook', category: 'docs', keywords: 'notebook journal write 笔记本 日记 写作', component: NotebookPen },
  { id: 'pen-line', labelZh: '编辑', labelEn: 'Write', category: 'docs', keywords: 'pen edit write draft 编辑 撰写 块编辑', component: PenLine },
  { id: 'scroll-text', labelZh: '规范', labelEn: 'Spec', category: 'docs', keywords: 'spec rfc scroll contract 规范 契约 提案', component: ScrollText },
  { id: 'sticky-note', labelZh: '便签', labelEn: 'Memo', category: 'docs', keywords: 'memo sticky idea 便签 灵感 速记', component: StickyNote },
  { id: 'bookmark', labelZh: '收藏', labelEn: 'Bookmark', category: 'docs', keywords: 'bookmark pin save 收藏 置顶 书签', component: Bookmark },
  { id: 'file-code', labelZh: '技术文档', labelEn: 'Code Doc', category: 'docs', keywords: 'code spec api markdown 技术 文档 代码', component: FileCode },
  { id: 'files', labelZh: '文档集', labelEn: 'Files', category: 'docs', keywords: 'files collection bundle 文档集 归档', component: Files },
  { id: 'newspaper', labelZh: '周报', labelEn: 'Digest', category: 'docs', keywords: 'news digest report weekly 周报 简报 日报', component: Newspaper },
  { id: 'quote', labelZh: '摘录', labelEn: 'Quote', category: 'docs', keywords: 'quote excerpt cite 摘录 引用 灵感', component: Quote },

  // 数据与项目
  { id: 'database', labelZh: '数据库', labelEn: 'Database', category: 'data', keywords: 'db database table storage 数据库 数据表 存储', component: Database },
  { id: 'table-2', labelZh: '多维表格', labelEn: 'Table', category: 'data', keywords: 'table sheet grid 表格 多维表 清单', component: Table2 },
  { id: 'kanban', labelZh: '看板', labelEn: 'Kanban', category: 'data', keywords: 'kanban board sprint task 看板 任务 排期', component: Kanban },
  { id: 'layout-grid', labelZh: '仪表盘', labelEn: 'Dashboard', category: 'data', keywords: 'dashboard grid overview 仪表盘 概览 矩阵', component: LayoutGrid },
  { id: 'layers', labelZh: '架构分层', labelEn: 'Layers', category: 'data', keywords: 'layers stack architecture 架构 分层 体系', component: Layers },
  { id: 'folder', labelZh: '目录', labelEn: 'Folder', category: 'data', keywords: 'folder dir category 文件夹 目录 分类', component: Folder },
  { id: 'folders', labelZh: '项目空间', labelEn: 'Projects', category: 'data', keywords: 'folders projects workspace 项目 空间 合集', component: Folders },
  { id: 'list-todo', labelZh: '待办清单', labelEn: 'Todo List', category: 'data', keywords: 'todo checklist task 待办 任务 清单', component: ListTodo },
  { id: 'calendar', labelZh: '日程排期', labelEn: 'Calendar', category: 'data', keywords: 'calendar schedule date 日历 排期 计划', component: Calendar },
  { id: 'target', labelZh: '目标路线', labelEn: 'Roadmap', category: 'data', keywords: 'target okr goal roadmap 目标 路线图 里程碑', component: Target },
  { id: 'milestone', labelZh: '里程碑', labelEn: 'Milestone', category: 'data', keywords: 'milestone version release 里程碑 版本 发布', component: Milestone },
  { id: 'flag', labelZh: '标记', labelEn: 'Flag', category: 'data', keywords: 'flag priority mark 标记 重点 旗帜', component: Flag },
  { id: 'bar-chart-3', labelZh: '指标统计', labelEn: 'Metrics', category: 'data', keywords: 'chart metrics analytics 指标 统计 图表 数据', component: BarChart3 },
  { id: 'pie-chart', labelZh: '分布分析', labelEn: 'Distribution', category: 'data', keywords: 'pie analytics ratio 占比 分析 报表', component: PieChart },

  // 研发与技术
  { id: 'terminal', labelZh: '命令行', labelEn: 'CLI', category: 'tech', keywords: 'cli terminal shell bash 命令行 终端 脚本', component: Terminal },
  { id: 'code-2', labelZh: '源码', labelEn: 'Code', category: 'tech', keywords: 'code dev engineering 代码 研发 工程', component: Code2 },
  { id: 'cpu', labelZh: '内核引擎', labelEn: 'Engine', category: 'tech', keywords: 'cpu kernel engine rust 内核 引擎 算力', component: Cpu },
  { id: 'server', labelZh: '服务端', labelEn: 'Server', category: 'tech', keywords: 'server infra backend 服务端 基础设施 节点', component: Server },
  { id: 'git-branch', labelZh: '分支演进', labelEn: 'Git Branch', category: 'tech', keywords: 'git branch version merge 分支 版本 迭代', component: GitBranch },
  { id: 'workflow', labelZh: '流水线', labelEn: 'Pipeline', category: 'tech', keywords: 'workflow pipeline flow 流水线 链路 编排', component: Workflow },
  { id: 'blocks', labelZh: '模块组件', labelEn: 'Modules', category: 'tech', keywords: 'blocks module plugin 模块 插件 组件 块', component: Blocks },
  { id: 'boxes', labelZh: '微内核', labelEn: 'Packages', category: 'tech', keywords: 'boxes packages cluster 包 容器 集群', component: Boxes },
  { id: 'plug', labelZh: '插件接入', labelEn: 'Plugin', category: 'tech', keywords: 'plug integration api mcp 插件 扩展 接入', component: Plug },
  { id: 'braces', labelZh: '契约接口', labelEn: 'API Schema', category: 'tech', keywords: 'json api schema contract 接口 契约 协议', component: Braces },
  { id: 'binary', labelZh: '协议特征', labelEn: 'Protocol', category: 'tech', keywords: 'binary feature tensor 特征 协议 二进制', component: Binary },
  { id: 'bot', labelZh: '智能体', labelEn: 'AI Agent', category: 'tech', keywords: 'ai agent bot llm 智能体 机器人 模型', component: Bot },
  { id: 'brain', labelZh: '模型推理', labelEn: 'ML Model', category: 'tech', keywords: 'brain ml model ai 推理 机器学习 大脑', component: Brain },
  { id: 'sparkles', labelZh: '智能增强', labelEn: 'AI Spark', category: 'tech', keywords: 'sparkles magic ai feature 智能 亮点 新特性', component: Sparkles },
  { id: 'network', labelZh: '网络拓扑', labelEn: 'Network', category: 'tech', keywords: 'network graph topology traffic 流量 网络 拓扑 图计算', component: Network },
  { id: 'cloud', labelZh: '云端同步', labelEn: 'Cloud Sync', category: 'tech', keywords: 'cloud sync remote s3 云 同步 远端', component: Cloud },

  // 安全与监控
  { id: 'shield', labelZh: '安全防护', labelEn: 'Security', category: 'security', keywords: 'shield safety defense security 安全 盾牌 防护', component: Shield },
  { id: 'shield-check', labelZh: '合规审计', labelEn: 'Verified', category: 'security', keywords: 'audit verify trust compliance 审计 校验 合规 信任', component: ShieldCheck },
  { id: 'shield-alert', labelZh: '风险告警', labelEn: 'Risk Alert', category: 'security', keywords: 'risk alert threat warning 风险 告警 威胁 异常', component: ShieldAlert },
  { id: 'lock', labelZh: '加密流量', labelEn: 'Encrypted', category: 'security', keywords: 'lock crypto tls e2ee encrypted 加密 密文 锁', component: Lock },
  { id: 'key-round', labelZh: '密钥凭证', labelEn: 'Credential', category: 'security', keywords: 'key auth token secret 密钥 凭证 认证 鉴权', component: KeyRound },
  { id: 'fingerprint', labelZh: '指纹识别', labelEn: 'Fingerprint', category: 'security', keywords: 'fingerprint ja4 identity browser 指纹 识别 身份', component: Fingerprint },
  { id: 'radar', labelZh: '流量探针', labelEn: 'Probe', category: 'security', keywords: 'radar probe detect monitor 探针 检测 监测 雷达', component: Radar },
  { id: 'activity', labelZh: '行为监测', labelEn: 'Telemetry', category: 'security', keywords: 'activity telemetry signal pulse 行为 信号 监控 活跃', component: Activity },
  { id: 'scan-eye', labelZh: '研判取证', labelEn: 'Inspect', category: 'security', keywords: 'scan inspect forensics evidence 研判 取证 证据 透视', component: ScanEye },
  { id: 'bug', labelZh: '缺陷追踪', labelEn: 'Bug', category: 'security', keywords: 'bug issue vuln fix 缺陷 漏洞 故障', component: Bug },
  { id: 'flame', labelZh: '高危热点', labelEn: 'Hotspot', category: 'security', keywords: 'flame critical hot 高危 热点 紧急', component: Flame },
  { id: 'gauge', labelZh: '性能压测', labelEn: 'Benchmark', category: 'security', keywords: 'gauge perf benchmark latency 性能 压测 吞吐 指标', component: Gauge },

  // 通用与协作
  { id: 'user', labelZh: '用户身份', labelEn: 'Identity', category: 'general', keywords: 'user identity person account 用户 身份 账号 个人', component: User },
  { id: 'users', labelZh: '团队归并', labelEn: 'Users', category: 'general', keywords: 'users team group people 团队 群体 用户归并 协作', component: Users },
  { id: 'search', labelZh: '全文检索', labelEn: 'Search', category: 'general', keywords: 'search find fts query 搜索 检索 查询', component: Search },
  { id: 'compass', labelZh: '探索导航', labelEn: 'Explore', category: 'general', keywords: 'compass explore nav 探索 指南针 导航', component: Compass },
  { id: 'globe', labelZh: '公网域名', labelEn: 'Global', category: 'general', keywords: 'globe web domain internet 网络 域名 全球', component: Globe },
  { id: 'lightbulb', labelZh: '思考洞察', labelEn: 'Insight', category: 'general', keywords: 'idea insight lightbulb 想法 思考 洞察 灵感', component: Lightbulb },
  { id: 'rocket', labelZh: '发布上线', labelEn: 'Launch', category: 'general', keywords: 'rocket launch deploy release 发布 上线 加速', component: Rocket },
  { id: 'zap', labelZh: '快捷高效', labelEn: 'Fast', category: 'general', keywords: 'zap fast quick action 闪电 快速 效率', component: Zap },
  { id: 'star', labelZh: '核心精选', labelEn: 'Starred', category: 'general', keywords: 'star favorite highlight 星标 精选 重要', component: Star },
  { id: 'heart', labelZh: '收藏喜爱', labelEn: 'Favorite', category: 'general', keywords: 'heart love like 喜欢 收藏 关注', component: Heart },
  { id: 'inbox', labelZh: '收集箱', labelEn: 'Inbox', category: 'general', keywords: 'inbox triage queue 收集箱 暂存 队列', component: Inbox },
  { id: 'archive', labelZh: '归档沉淀', labelEn: 'Archive', category: 'general', keywords: 'archive history backup 归档 历史 备份', component: Archive },
  { id: 'tag', labelZh: '标签分类', labelEn: 'Tag', category: 'general', keywords: 'tag label taxonomy 标签 分类', component: Tag },
  { id: 'palette', labelZh: '设计视觉', labelEn: 'Design', category: 'general', keywords: 'palette ui design theme 设计 主题 视觉', component: Palette },
  { id: 'wrench', labelZh: '运维配置', labelEn: 'Ops', category: 'general', keywords: 'wrench tool config ops 运维 配置 工具', component: Wrench },
  { id: 'trophy', labelZh: '成果复盘', labelEn: 'Achievement', category: 'general', keywords: 'trophy win review 成果 复盘 里程碑', component: Trophy },
];

export const CURATED_ICON_MAP = new Map<string, CuratedIconDef>(
  CURATED_ICONS.map((item) => [item.id, item]),
);

/**
 * 历史默认 Emoji 到高级矢量图标的平滑映射：
 * 既兼容旧版数据库与 CLI 写入的默认 Emoji，又能让现有工作区立刻呈现统一克制的专业视觉。
 */
const LEGACY_EMOJI_MAP: Record<string, { id: string; color: IconColorKey }> = {
  '📄': { id: 'file-text', color: 'default' },
  '🗂️': { id: 'database', color: 'blue' },
  '🗂': { id: 'database', color: 'blue' },
  '📚': { id: 'book-open', color: 'indigo' },
  '✍️': { id: 'pen-line', color: 'amber' },
  '✍': { id: 'pen-line', color: 'amber' },
  '🔍': { id: 'search', color: 'cyan' },
  '💻': { id: 'terminal', color: 'emerald' },
  '🛡️': { id: 'shield', color: 'blue' },
  '🛡': { id: 'shield', color: 'blue' },
  '🔐': { id: 'lock', color: 'indigo' },
  '🔒': { id: 'lock', color: 'slate' },
  '👤': { id: 'user', color: 'purple' },
  '👥': { id: 'users', color: 'purple' },
  '⚡': { id: 'zap', color: 'amber' },
  '📝': { id: 'notebook-pen', color: 'default' },
  '🧠': { id: 'brain', color: 'purple' },
  '🧱': { id: 'blocks', color: 'slate' },
  '🚀': { id: 'rocket', color: 'blue' },
  '📌': { id: 'bookmark', color: 'rose' },
  '💡': { id: 'lightbulb', color: 'amber' },
  '🎯': { id: 'target', color: 'rose' },
  '📁': { id: 'folder', color: 'slate' },
  '📊': { id: 'bar-chart-3', color: 'cyan' },
  '🔥': { id: 'flame', color: 'rose' },
  '⭐': { id: 'star', color: 'amber' },
  '🔑': { id: 'key-round', color: 'amber' },
  '🌐': { id: 'globe', color: 'cyan' },
  '🤖': { id: 'bot', color: 'indigo' },
  '🏷️': { id: 'tag', color: 'slate' },
  '📅': { id: 'calendar', color: 'blue' },
  '⚙️': { id: 'wrench', color: 'slate' },
};

export interface ParsedIconSpec {
  kind: 'lucide' | 'emoji';
  id: string;
  color: IconColorKey;
  raw: string;
}

export function formatIconSpec(id: string, color: IconColorKey = 'default'): string {
  return color === 'default' ? `icon:${id}` : `icon:${id}:${color}`;
}

export function parseIconSpec(raw?: string | null, fallbackId = 'file-text'): ParsedIconSpec {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return { kind: 'lucide', id: fallbackId, color: 'default', raw: formatIconSpec(fallbackId) };
  }

  if (trimmed.startsWith('icon:')) {
    const rest = trimmed.slice(5);
    const [idPart, colorPart] = rest.split(':');
    const id = CURATED_ICON_MAP.has(idPart) ? idPart : fallbackId;
    const color: IconColorKey =
      colorPart && ICON_COLOR_MAP.has(colorPart as IconColorKey)
        ? (colorPart as IconColorKey)
        : 'default';
    return { kind: 'lucide', id, color, raw: trimmed };
  }

  const mapped = LEGACY_EMOJI_MAP[trimmed];
  if (mapped) {
    return { kind: 'lucide', id: mapped.id, color: mapped.color, raw: trimmed };
  }

  return { kind: 'emoji', id: fallbackId, color: 'default', raw: trimmed };
}

export function pickRandomIconSpec(currentRaw?: string | null): string {
  const current = parseIconSpec(currentRaw);
  const candidates = CURATED_ICONS.filter((i) => i.id !== current.id);
  const picked = candidates[Math.floor(Math.random() * candidates.length)] ?? CURATED_ICONS[0];
  const accentColors = ICON_COLORS.filter((c) => c.key !== 'default');
  const pickedColor = accentColors[Math.floor(Math.random() * accentColors.length)];
  return formatIconSpec(picked.id, pickedColor.key);
}
