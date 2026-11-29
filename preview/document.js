const allowedElements = [
  'a', 'b', 'blockquote', 'br', 'caption', 'code', 'col', 'colgroup', 'dd', 'del', 'details', 'div',
  'dl', 'dt', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'kbd', 'li', 'mark', 'ol',
  'p', 'pre', 's', 'samp', 'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot',
  'th', 'thead', 'tr', 'ul',
];
const lineSelector = '.code-line[data-line]';

function lineOf(node) {
  const value = node?.getAttribute('data-line');
  return value && /^[0-9]+$/.test(value) ? Number(value) : undefined;
}

export function readMarkdown(html, lineCount) {
  const fragment = document.createElement('div');
  // Parse the built-in renderer's output into a detached tree with a browser allowlist.
  fragment.setHTML(html, { sanitizer: {
    elements: allowedElements,
    attributes: ['alt', 'class', 'colspan', 'data-line', 'dir', 'href', 'id', 'open', 'rowspan', 'start', 'style'],
  } });

  for (const node of fragment.querySelectorAll('[class], [data-line], [style]')) {
    const line = lineOf(node);
    const mapped = node.classList.contains('code-line') && Number.isInteger(line) && line >= 0 && line < lineCount;
    const classes = Array.from(node.classList).filter(value => /^(hljs(?:-[\w-]+)?|language-[\w-]+)$/.test(value));
    if (mapped) classes.push('code-line');
    else node.removeAttribute('data-line');
    if (classes.length) node.className = classes.join(' ');
    else node.removeAttribute('class');

    if (node.hasAttribute('style')) {
      const align = node.style.textAlign;
      node.removeAttribute('style');
      if (node.matches('th, td') && ['left', 'center', 'right', 'start', 'end'].includes(align)) {
        node.style.textAlign = align;
      }
    }
  }

  for (const image of fragment.querySelectorAll('img')) {
    image.replaceWith(document.createTextNode(image.alt));
  }
  const anchors = new Map();
  for (const node of fragment.querySelectorAll('[id]')) {
    if (!anchors.has(node.id)) anchors.set(node.id, node);
  }
  for (const link of fragment.querySelectorAll('[href]')) {
    const href = link.getAttribute('href');
    link.removeAttribute('href');
    if (!link.matches('a') || !href.startsWith('#') || href.length === 1) continue;
    let id;
    try { id = decodeURIComponent(href.slice(1)); } catch { continue; }
    const destination = anchors.get(id);
    if (!destination) continue;
    link.setAttribute('role', 'link');
    link.tabIndex = 0;
    link.classList.add('mdv-document-link');
    const jump = () => destination.scrollIntoView({ block: 'start', inline: 'nearest' });
    link.addEventListener('click', jump);
    link.addEventListener('keydown', event => {
      if (event.key === 'Enter') jump();
    });
  }
  return fragment;
}

function firstMatching(items, matches) {
  let first = 0;
  let end = items.length;
  while (first < end) {
    const middle = (first + end) >>> 1;
    if (matches(items[middle])) end = middle;
    else first = middle + 1;
  }
  return first;
}

export class SourcePositions {
  constructor(root, tables, toolbar) {
    this.toolbar = toolbar;
    this.source = new Map();
    this.tables = new Map(tables.map(table => [table.wrapper, table]));
    this.viewports = new Map(tables.map(table => [table.viewport, table]));
    this.blocks = [];
    for (const node of root.querySelectorAll(`${lineSelector}, mdv-table`)) {
      if (node.matches(lineSelector)) {
        const line = lineOf(node);
        if (!this.source.has(line) || node.tagName === 'TR') this.source.set(line, node);
        if (node.closest('mdv-table') || node.querySelector(lineSelector)) continue;
      }
      this.blocks.push(node);
    }
    this.lines = Array.from(this.source.keys()).sort((left, right) => left - right);
    this.invalidate();
  }

  invalidate() {
    this.visibleBlocks = undefined;
    this.visibleRows = new Map();
  }

  reveal(line) {
    const index = firstMatching(this.lines, candidate => candidate > line) - 1;
    const node = this.source.get(this.lines[Math.max(index, 0)]);
    if (!node?.getClientRects().length) return;
    const table = this.tables.get(node.closest('mdv-table'));
    const row = node.closest('tbody > tr');
    const top = this.toolbar.offsetHeight + 4;
    if (row && table?.viewport.classList.contains('mdv-table-scroll')) {
      const frame = table.viewport;
      const rect = frame.getBoundingClientRect();
      if (rect.top < top || rect.bottom > window.innerHeight) {
        window.scrollTo({ top: window.scrollY + rect.top - top, behavior: 'instant' });
      }
      frame.scrollTo({ top: frame.scrollTop + node.getBoundingClientRect().top - frame.getBoundingClientRect().top -
        table.node.tHead.offsetHeight - 2, behavior: 'instant' });
      return;
    }
    const header = row && table ? table.headingRow.offsetHeight : 0;
    window.scrollTo({ top: window.scrollY + node.getBoundingClientRect().top - top - header, behavior: 'instant' });
  }

  visibleLine(viewport) {
    const top = Math.max(0, this.toolbar.getBoundingClientRect().bottom);
    const scrolledTable = this.viewports.get(viewport);
    if (scrolledTable) return this.visibleTableLine(scrolledTable, top);

    this.visibleBlocks ??= this.blocks.filter(block => block.getClientRects().length > 0);
    const index = firstMatching(this.visibleBlocks, block => block.getBoundingClientRect().bottom > top);
    const block = this.visibleBlocks[index] ?? this.visibleBlocks.at(-1);
    const table = this.tables.get(block);
    if (table) return this.visibleTableLine(table, top);
    return lineOf(block);
  }

  visibleTableLine(table, top) {
    if (!this.visibleRows.has(table)) {
      this.visibleRows.set(table, Array.from(table.tbody.rows).filter(row =>
        row.hasAttribute('data-line') && !row.classList.contains('mdv-filtered-out')));
    }
    const rows = this.visibleRows.get(table);
    const bounds = table.viewport.getBoundingClientRect();
    if (table.viewport.classList.contains('mdv-table-scroll')) {
      top = Math.max(top, bounds.top + table.node.tHead.offsetHeight);
    } else if (table.headingRow.getBoundingClientRect().top < top && bounds.top < top) {
      top += table.headingRow.offsetHeight;
    }
    const index = firstMatching(rows, row => row.getBoundingClientRect().bottom > top);
    const row = rows[index];
    if (row && row.getBoundingClientRect().top < Math.min(bounds.bottom, window.innerHeight)) return lineOf(row);
    return lineOf(table.node);
  }
}
