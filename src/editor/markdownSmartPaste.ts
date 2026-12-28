import { v7 as uuidv7 } from 'uuid';
import type { EditorBlockLike } from './treeDiff';

const CALLOUT_TAG_MAP: Record<string, 'info' | 'tip' | 'warning' | 'danger' | 'note'> = {
  note: 'note',
  info: 'info',
  tip: 'tip',
  important: 'info',
  warning: 'warning',
  caution: 'danger',
  danger: 'danger',
};

/**
 * 保守且高精度的 Markdown 特征检测：
 * 只有粘贴的纯文本明显包含结构化 Markdown 语法（标题、代码块、Mermaid、$$公式、表格、Callout、多行列表、待办等）
 * 时才触发智能解析，避免干扰普通文本或单行文字粘贴。
 */
export function looksLikeRichMarkdown(text: string): boolean {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (normalized.length < 4) return false;
  if (/^```[\w-]*\n[\s\S]+?\n```$/m.test(normalized)) return true;
  if (/^\$\$[\s\S]+?\$\$$/m.test(normalized)) return true;
  if (/^>\s*\[!(NOTE|INFO|TIP|IMPORTANT|WARNING|CAUTION|DANGER)\]/im.test(normalized)) return true;

  const lines = normalized.split('\n');
  if (lines.length < 2) {
    // 单行含行内公式或加粗/链接语法时不强行替换，保留原生粘贴
    return /^#{1,3}\s+\S/.test(normalized) || /^-\s+\[[ xX]\]\s+\S/.test(normalized);
  }

  let signals = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#{1,3}\s+\S/.test(line)) signals += 2;
    else if (/^```/.test(line)) signals += 2;
    else if (/^\$\$$/.test(line)) signals += 2;
    else if (/^-\s+\[[ xX]\]\s+/.test(line)) signals += 2;
    else if (/^\|.+\|$/.test(line)) signals += 1;
    else if (/^[-*+]\s+\S/.test(line)) signals += 1;
    else if (/^\d+\.\s+\S/.test(line)) signals += 1;
    else if (/^>\s+\S/.test(line)) signals += 1;
    else if (/^!\[[^\]]*\]\([^)]+\)$/.test(line)) signals += 2;
    if (signals >= 2) return true;
  }
  return false;
}

/** 解析行内 Markdown（粗体、斜体、删除线、行内代码、行内公式 $...$、链接）为 BlockNote inlineContent */
export function parseInlineMarkdownToBlockNote(text: string): unknown[] {
  const out: unknown[] = [];
  const tokenRe =
    /(`[^`\n]+`|\$(?!\s)([^$\n]+?)(?<!\s)\$|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
  let last = 0;
  let m: RegExpExecArray | null;

  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) {
      out.push({ type: 'text', text: text.slice(last, m.index), styles: {} });
    }
    const tok = m[0];
    if (tok.startsWith('`') && tok.endsWith('`')) {
      out.push({ type: 'text', text: tok.slice(1, -1), styles: { code: true } });
    } else if (tok.startsWith('$') && tok.endsWith('$') && m[2]) {
      out.push({ type: 'inlineMath', props: { latex: m[2].trim() } });
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push({ type: 'text', text: tok.slice(2, -2), styles: { bold: true } });
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      out.push({ type: 'text', text: tok.slice(2, -2), styles: { strike: true } });
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      out.push({ type: 'text', text: tok.slice(1, -1), styles: { italic: true } });
    } else if (m[3] && m[4]) {
      out.push({
        type: 'link',
        href: m[4],
        content: [{ type: 'text', text: m[3], styles: {} }],
      });
    } else {
      out.push({ type: 'text', text: tok, styles: {} });
    }
    last = m.index + tok.length;
  }

  if (last < text.length) {
    out.push({ type: 'text', text: text.slice(last), styles: {} });
  }
  return out.length > 0 ? out : [{ type: 'text', text: '', styles: {} }];
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

/**
 * 将剪贴板 Markdown 文本高质量转换为 Kerno BlockNote 原生块（含 Mermaid、LaTeX、Callout、Toggle、表格、待办与代码块）
 */
export function parseMarkdownToEditorBlocks(markdown: string): EditorBlockLike[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: EditorBlockLike[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // 1. 块级 LaTeX 公式 $$ ... $$
    if (trimmed.startsWith('$$')) {
      if (trimmed.length > 4 && trimmed.endsWith('$$')) {
        blocks.push({
          id: uuidv7(),
          type: 'math',
          props: { latex: trimmed.slice(2, -2).trim() },
          children: [],
        });
        i++;
        continue;
      }
      const mathLines: string[] = [];
      const firstRest = trimmed.slice(2).trim();
      if (firstRest) mathLines.push(firstRest);
      i++;
      while (i < lines.length && !lines[i].trim().endsWith('$$')) {
        mathLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) {
        const endLine = lines[i].trim().slice(0, -2).trim();
        if (endLine) mathLines.push(endLine);
        i++;
      }
      blocks.push({
        id: uuidv7(),
        type: 'math',
        props: { latex: mathLines.join('\n').trim() },
        children: [],
      });
      continue;
    }

    // 2. 围栏代码块（mermaid 自动升级为原生 Mermaid 矢量图块！）
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim().toLowerCase();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      if (lang === 'mermaid') {
        blocks.push({
          id: uuidv7(),
          type: 'mermaid',
          props: { code: codeLines.join('\n').trim(), caption: '' },
          children: [],
        });
      } else {
        blocks.push({
          id: uuidv7(),
          type: 'codeBlock',
          props: { language: lang || 'text' },
          content: [{ type: 'text', text: codeLines.join('\n'), styles: {} }],
          children: [],
        });
      }
      continue;
    }

    // 3. Callout（GitHub/Obsidian `> [!INFO]` 语法）或普通引用块
    if (trimmed.startsWith('>')) {
      const alertMatch = trimmed.match(/^>\s*\[!([a-zA-Z]+)\]\s*(.*)$/);
      if (alertMatch) {
        const variant = CALLOUT_TAG_MAP[alertMatch[1].toLowerCase()] ?? 'info';
        const bodyLines: string[] = [];
        if (alertMatch[2]?.trim()) bodyLines.push(alertMatch[2].trim());
        i++;
        while (i < lines.length && lines[i].trim().startsWith('>')) {
          bodyLines.push(lines[i].trim().replace(/^>\s?/, ''));
          i++;
        }
        blocks.push({
          id: uuidv7(),
          type: 'callout',
          props: { variant },
          content: parseInlineMarkdownToBlockNote(bodyLines.join('\n').trim()),
          children: [],
        });
        continue;
      }

      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push({
        id: uuidv7(),
        type: 'quote',
        props: {},
        content: parseInlineMarkdownToBlockNote(quoteLines.join(' ').trim()),
        children: [],
      });
      continue;
    }

    // 4. HTML <details><summary>...</summary> 折叠块
    if (/^<details\b/i.test(trimmed)) {
      let summaryText = '';
      const innerLines: string[] = [];
      i++;
      while (i < lines.length && !/^<\/details>/i.test(lines[i].trim())) {
        const sumMatch = lines[i].trim().match(/^<summary>(.*?)<\/summary>$/i);
        if (sumMatch && !summaryText) {
          summaryText = sumMatch[1].trim();
        } else {
          innerLines.push(lines[i]);
        }
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({
        id: uuidv7(),
        type: 'toggle',
        props: { collapsed: false },
        content: parseInlineMarkdownToBlockNote(summaryText || '折叠内容'),
        children: parseMarkdownToEditorBlocks(innerLines.join('\n')),
      });
      continue;
    }

    // 5. GFM 表格
    if (
      trimmed.startsWith('|') &&
      i + 1 < lines.length &&
      /^\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1].trim())
    ) {
      const headerCells = splitMarkdownTableRow(trimmed);
      i += 2;
      const rows: string[][] = [headerCells];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(splitMarkdownTableRow(lines[i]));
        i++;
      }
      const colCount = Math.max(...rows.map((r) => r.length), 1);
      blocks.push({
        id: uuidv7(),
        type: 'table',
        props: {},
        content: {
          type: 'tableContent',
          rows: rows.map((r) => ({
            cells: Array.from({ length: colCount }, (_, idx) =>
              parseInlineMarkdownToBlockNote(r[idx] ?? ''),
            ),
          })),
        },
        children: [],
      });
      continue;
    }

    // 6. 标题 H1~H3（H4~H6 降级到 H3）
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(headingMatch[1].length, 3);
      blocks.push({
        id: uuidv7(),
        type: 'heading',
        props: { level },
        content: parseInlineMarkdownToBlockNote(headingMatch[2].trim()),
        children: [],
      });
      i++;
      continue;
    }

    // 7. 分割线
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push({
        id: uuidv7(),
        type: 'paragraph',
        props: {},
        content: [{ type: 'text', text: '———', styles: {} }],
        children: [],
      });
      i++;
      continue;
    }

    // 8. 独立图片 ![alt](url)
    const imgMatch = trimmed.match(/^!\[([^\]]*)\]\(([^)\s]+)\)$/);
    if (imgMatch) {
      blocks.push({
        id: uuidv7(),
        type: 'image',
        props: { url: imgMatch[2], caption: imgMatch[1] || '' },
        children: [],
      });
      i++;
      continue;
    }

    // 9. 待办清单
    const checkMatch = trimmed.match(/^[-*+]\s+\[([ xX])\]\s+(.*)$/);
    if (checkMatch) {
      blocks.push({
        id: uuidv7(),
        type: 'checkListItem',
        props: { checked: checkMatch[1].toLowerCase() === 'x' },
        content: parseInlineMarkdownToBlockNote(checkMatch[2]),
        children: [],
      });
      i++;
      continue;
    }

    // 10. 无序列表
    const bulletMatch = trimmed.match(/^[-*+]\s+(.+)$/);
    if (bulletMatch) {
      blocks.push({
        id: uuidv7(),
        type: 'bulletListItem',
        props: {},
        content: parseInlineMarkdownToBlockNote(bulletMatch[1]),
        children: [],
      });
      i++;
      continue;
    }

    // 11. 有序列表
    const numMatch = trimmed.match(/^\d+\.\s+(.+)$/);
    if (numMatch) {
      blocks.push({
        id: uuidv7(),
        type: 'numberedListItem',
        props: {},
        content: parseInlineMarkdownToBlockNote(numMatch[1]),
        children: [],
      });
      i++;
      continue;
    }

    // 12. 普通段落
    blocks.push({
      id: uuidv7(),
      type: 'paragraph',
      props: {},
      content: parseInlineMarkdownToBlockNote(line),
      children: [],
    });
    i++;
  }

  return blocks;
}

// ============================================================
// 单页高质量 Markdown 序列化（用于单页导出 .md / 复制 Markdown）
// ============================================================

function serializeInlineContent(items: unknown): string {
  if (!Array.isArray(items)) return '';
  let out = '';
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const node = raw as Record<string, unknown>;
    if (node.type === 'text' && typeof node.text === 'string') {
      let txt = node.text;
      const styles = (node.styles ?? {}) as Record<string, unknown>;
      if (styles.code) txt = `\`${txt}\``;
      if (styles.bold) txt = `**${txt}**`;
      if (styles.italic) txt = `*${txt}*`;
      if (styles.strike) txt = `~~${txt}~~`;
      out += txt;
    } else if (node.type === 'link') {
      const label = serializeInlineContent(node.content);
      const href = String(node.href || '');
      out += href ? `[${label || href}](${href})` : label;
    } else if (node.type === 'pageMention') {
      const title = String((node.props as { title?: string })?.title || '页面');
      out += `[[${title}]]`;
    } else if (node.type === 'inlineMath') {
      const latex = String((node.props as { latex?: string })?.latex || '').trim();
      if (latex) out += `$${latex}$`;
    }
  }
  return out;
}

function serializeBlocks(blocks: EditorBlockLike[], indent = ''): string {
  const chunks: string[] = [];

  for (const b of blocks) {
    const props = b.props ?? {};
    const text = serializeInlineContent(b.content);
    const children = b.children ?? [];

    switch (b.type) {
      case 'heading': {
        const level = Math.min(Math.max(Number(props.level ?? 1), 1), 3);
        chunks.push(`${indent}${'#'.repeat(level)} ${text}`);
        if (children.length > 0) chunks.push(serializeBlocks(children, indent));
        break;
      }
      case 'bulletListItem': {
        chunks.push(`${indent}- ${text}`);
        if (children.length > 0) chunks.push(serializeBlocks(children, `${indent}  `));
        break;
      }
      case 'numberedListItem': {
        chunks.push(`${indent}1. ${text}`);
        if (children.length > 0) chunks.push(serializeBlocks(children, `${indent}   `));
        break;
      }
      case 'checkListItem': {
        const checked = props.checked ? 'x' : ' ';
        chunks.push(`${indent}- [${checked}] ${text}`);
        if (children.length > 0) chunks.push(serializeBlocks(children, `${indent}  `));
        break;
      }
      case 'quote': {
        const qLines = text.split('\n').map((l) => `${indent}> ${l}`);
        chunks.push(qLines.join('\n'));
        break;
      }
      case 'callout': {
        const variant = String(props.variant || 'info').toUpperCase();
        const bodyLines = text.split('\n').map((l) => `${indent}> ${l}`);
        chunks.push(`${indent}> [!${variant}]\n${bodyLines.join('\n')}`);
        if (children.length > 0) chunks.push(serializeBlocks(children, indent));
        break;
      }
      case 'toggle': {
        const inner = children.length > 0 ? `\n\n${serializeBlocks(children, '')}\n` : '';
        chunks.push(`${indent}<details>\n${indent}<summary>${text || '详情'}</summary>${inner}\n${indent}</details>`);
        break;
      }
      case 'codeBlock': {
        const lang = String(props.language || '');
        const rawCode = Array.isArray(b.content)
          ? b.content
              .map((n) => (n && typeof n === 'object' ? String((n as { text?: string }).text ?? '') : ''))
              .join('')
          : '';
        chunks.push(`${indent}\`\`\`${lang}\n${rawCode}\n${indent}\`\`\``);
        break;
      }
      case 'math': {
        const latex = String(props.latex || '').trim();
        if (latex) chunks.push(`${indent}$$\n${latex}\n${indent}$$`);
        break;
      }
      case 'mermaid': {
        const code = String(props.code || '').trim();
        const cap = String(props.caption || '').trim();
        if (code) {
          chunks.push(`${indent}\`\`\`mermaid\n${code}\n${indent}\`\`\`${cap ? `\n*${cap}*` : ''}`);
        }
        break;
      }
      case 'image': {
        const url = String(props.url || '');
        const cap = String(props.caption || '');
        if (url) chunks.push(`${indent}![${cap}](${url})`);
        break;
      }
      case 'table': {
        const tbl = b.content as { type?: string; rows?: Array<{ cells?: unknown[] }> } | undefined;
        if (tbl?.type === 'tableContent' && Array.isArray(tbl.rows) && tbl.rows.length > 0) {
          const mdRows = tbl.rows.map((r) =>
            (r.cells ?? []).map((cell) => serializeInlineContent(cell).replace(/\|/g, '\\|')),
          );
          const colCount = Math.max(...mdRows.map((r) => r.length), 1);
          const pad = (r: string[]) =>
            `| ${Array.from({ length: colCount }, (_, idx) => r[idx] ?? '').join(' | ')} |`;
          const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`;
          const lines = [pad(mdRows[0]), sep, ...mdRows.slice(1).map(pad)];
          chunks.push(lines.join('\n'));
        }
        break;
      }
      case 'subPage': {
        const title = String(props.title || '子页面');
        chunks.push(`${indent}- [[${title}]]`);
        break;
      }
      default: {
        if (text.trim()) chunks.push(`${indent}${text}`);
        if (children.length > 0) chunks.push(serializeBlocks(children, `${indent}  `));
      }
    }
  }

  return chunks.join('\n\n');
}

export function serializePageToMarkdown(
  title: string,
  blocks: EditorBlockLike[],
  parentDbTitle?: string,
): string {
  const headerLines: string[] = [];
  if (parentDbTitle) {
    headerLines.push(`> 所属数据库：${parentDbTitle}`);
    headerLines.push('');
  }
  headerLines.push(`# ${title || '无标题'}`);
  headerLines.push('');
  const body = serializeBlocks(blocks);
  return `${headerLines.join('\n')}${body}\n`;
}
