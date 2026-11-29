import { readMarkdown, SourcePositions } from './document.js';

(() => {
  'use strict';

  const minimumWidth = 44;
  const maximumWidth = 1600;
  const headingSelector = 'h1, h2, h3, h4, h5, h6';
  const sortIcons = { ascending: '▲', descending: '▼', none: '↕' };
  const sortActions = { ascending: '降順に並べ替え', descending: '元の行順に戻す', none: '昇順に並べ替え' };
  const compareText = new Intl.Collator('ja', { numeric: true }).compare;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(text, onClick, className = 'mdv-button') {
    const node = element('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  function inspectDocument(root) {
    const headings = [];
    const tables = [];
    const section = [];
    for (const node of root.querySelectorAll(`${headingSelector}, table.code-line[data-line]`)) {
      if (node.tagName !== 'TABLE') {
        if (node.closest('table')) continue;
        const level = Number(node.tagName[1]);
        const title = node.textContent.trim() || '名称なしの見出し';
        while (section.at(-1)?.level >= level) section.pop();
        section.push({ level, title });
        headings.push({ node, level, title });
        continue;
      }

      if (node.parentElement.closest('table') || node.caption || node.tFoot) continue;
      if (node.tHead?.rows.length !== 1 || node.tBodies.length !== 1) continue;
      if (node.querySelector('colgroup, table')) continue;
      const headingRow = node.tHead.rows[0];
      const cells = Array.from(headingRow.cells);
      if (!cells.length || !plainCells(cells, 'TH')) continue;
      const rows = Array.from(node.tBodies[0].rows);
      if (!rows.every(row => row.cells.length === cells.length && plainCells(row.cells, 'TD'))) continue;

      const labels = cells.map(cell => cell.textContent.trim());
      const key = JSON.stringify([section, labels]);
      tables.push({ node, headingRow, cells, rows, labels, key });
    }
    return { headings, tables };
  }

  function plainCells(cells, tag) {
    return Array.prototype.every.call(cells, cell =>
      cell.tagName === tag && !cell.hasAttribute('rowspan') && !cell.hasAttribute('colspan'));
  }

  function parseDecimal(text) {
    const parts = /^([+-]?)(?:([0-9]+)(?:\.([0-9]*))?|\.([0-9]+))$/.exec(text);
    if (!parts) return null;
    // Compare digits directly to preserve the order of large integers and precise decimals.
    const integer = (parts[2] ?? '').replace(/^0+/, '');
    const digits = parts[3] ?? parts[4] ?? '';
    let last = digits.length;
    while (digits[last - 1] === '0') last--;
    const fraction = digits.slice(0, last);
    const sign = integer || fraction ? (parts[1] === '-' ? -1 : 1) : 0;
    return { integer, fraction, sign };
  }

  function compareDigits(left, right) {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  }

  function compareDecimals(left, right) {
    return left.sign - right.sign || left.sign * (
      left.integer.length - right.integer.length || compareDigits(left.integer, right.integer) ||
      compareDigits(left.fraction, right.fraction)
    );
  }

  function sortedIndexes(columnText, direction) {
    const entries = columnText.map((value, index) => {
      const text = value.trim();
      return { index, text, number: parseDecimal(text) };
    });
    const numeric = entries.every(entry => !entry.text || entry.number);
    const multiplier = direction === 'ascending' ? 1 : -1;
    entries.sort((left, right) => {
      if (!left.text || !right.text) return Number(!left.text) - Number(!right.text) || left.index - right.index;
      const comparison = numeric ? compareDecimals(left.number, right.number) : compareText(left.text, right.text);
      return comparison * multiplier || left.index - right.index;
    });
    return entries.map(entry => entry.index);
  }

  function createContents(headings, navigate) {
    const nav = element('nav', 'mdv-contents');
    nav.setAttribute('aria-label', '目次');
    const list = element('ul', 'mdv-contents-list');
    nav.append(element('div', 'mdv-contents-title', '目次'), list);

    const stack = [];
    for (const heading of headings) {
      while (stack.at(-1)?.level >= heading.level) stack.pop();
      const parent = stack.at(-1);
      if (parent && !parent.list) {
        parent.list = element('ul', 'mdv-contents-list');
        parent.item.append(parent.list);
      }
      const item = element('li');
      item.append(button(heading.title, () => navigate(heading.node), 'mdv-contents-link'));
      (parent?.list ?? list).append(item);
      stack.push({ item, level: heading.level });
    }
    return nav;
  }

  class PreviewTable {
    constructor(description, saved, tableScroll, scheduleLayout, observer, invalidatePositions) {
      Object.assign(this, description);
      this.scheduleLayout = scheduleLayout;
      this.invalidatePositions = invalidatePositions;
      this.observer = observer;
      this.events = new AbortController();
      this.columnText = new Map();
      this.widths = saved?.widths ?? null;
      this.filters = saved?.filters ?? this.labels.map(() => '');
      this.sort = saved?.sort ?? null;
      this.tbody = this.node.tBodies[0];
      this.wrapper = element('mdv-table', 'mdv-table');
      this.viewport = element('div', 'mdv-table-viewport');
      this.viewport.tabIndex = 0;
      this.viewport.setAttribute('role', 'region');
      this.viewport.setAttribute('aria-label', 'Markdown の表');
      this.viewport.addEventListener('scroll', scheduleLayout, { signal: this.events.signal, passive: true });
      this.track = element('colgroup');
      this.controls = element('tr', 'mdv-filter-row');
      this.columns = [];
      this.inputs = [];
      this.resizeHandles = [];
      this.sortButtons = [];
      this.status = element('span', 'mdv-table-count');
      this.status.setAttribute('role', 'status');
      this.clear = button('フィルタを一括解除', () => {
        this.filters.fill('');
        for (const input of this.inputs) input.value = '';
        this.applyFilters();
      });
      this.resetWidth = button('列幅を自動に戻す', () => {
        this.drag?.abort();
        this.widths = null;
        this.applyWidths();
        this.scheduleLayout();
      });
      const actions = element('div', 'mdv-table-actions');
      actions.append(this.clear, this.resetWidth, this.status);

      this.node.before(this.wrapper);
      this.wrapper.append(actions, this.viewport);
      this.viewport.append(this.node);
      this.node.tHead.append(this.controls);
      this.direction = getComputedStyle(this.node).direction;

      this.labels.forEach((label, column) => this.addColumn(label || `列 ${column + 1}`, column));
      this.applyWidths();
      this.applyFilters();
      this.applySort();
      this.setTableScroll(tableScroll);
      this.viewport.scrollLeft = saved?.scrollLeft ?? 0;
      observer.observe(this.viewport);
      observer.observe(this.headingRow);
    }

    addColumn(label, column) {
      const col = element('col');
      this.columns.push(col);
      this.track.append(col);

      const input = element('input', 'mdv-filter');
      input.type = 'text';
      input.size = 1;
      input.placeholder = '絞り込み';
      input.setAttribute('aria-label', `${label}（${column + 1}列目）のフィルタ`);
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.value = this.filters[column];
      const update = () => {
        const value = input.value.trim();
        if (this.filters[column] === value) return;
        this.filters[column] = value;
        this.applyFilters();
      };
      input.addEventListener('input', event => {
        if (!event.isComposing) update();
      });
      input.addEventListener('compositionend', update);
      const cell = element('td');
      cell.append(input);
      this.inputs.push(input);
      this.controls.append(cell);

      const sort = button('', () => this.cycleSort(column), 'mdv-sort');
      this.sortButtons.push(sort);
      this.cells[column].append(sort);

      const handle = element('span', 'mdv-resize');
      handle.tabIndex = 0;
      handle.setAttribute('role', 'separator');
      handle.setAttribute('aria-label', `${label}（${column + 1}列目）の列幅`);
      handle.setAttribute('aria-orientation', 'vertical');
      this.resizeHandles.push(handle);
      this.cells[column].append(handle);
      this.bindResize(handle, column);
    }

    bindResize(handle, column) {
      const direction = this.direction === 'rtl' ? -1 : 1;
      handle.addEventListener('focus', () => {
        this.updateResizeHandle(column, this.cells[column].getBoundingClientRect().width);
      });
      handle.addEventListener('pointerdown', event => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        handle.focus({ preventScroll: true });
        this.drag?.abort();
        const drag = new AbortController();
        this.drag = drag;
        const { pointerId, clientX } = event;
        const initialWidths = this.widths?.slice() ?? this.measureWidths();
        const options = { capture: true, signal: drag.signal };
        const move = next => {
          if (next.pointerId === pointerId) {
            this.resizeColumn(column, initialWidths, (next.clientX - clientX) * direction);
          }
        };
        const end = next => {
          if (next.pointerId === pointerId) drag.abort();
        };
        handle.setPointerCapture(event.pointerId);
        window.addEventListener('pointermove', move, options);
        window.addEventListener('pointerup', next => {
          move(next);
          end(next);
        }, options);
        window.addEventListener('pointercancel', end, options);
        window.addEventListener('blur', () => drag.abort(), options);
      });
      handle.addEventListener('keydown', event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        event.preventDefault();
        const delta = event.key === 'ArrowLeft' ? -8 : 8;
        this.resizeColumn(column, this.widths ?? this.measureWidths(), delta * direction);
      });
    }

    measureWidths() {
      return this.cells.map(cell => cell.getBoundingClientRect().width);
    }

    updateResizeHandle(column, width) {
      const handle = this.resizeHandles[column];
      const current = Math.round(width);
      handle.setAttribute('aria-valuemin', String(Math.min(minimumWidth, current)));
      handle.setAttribute('aria-valuemax', String(Math.max(maximumWidth, current)));
      handle.setAttribute('aria-valuenow', String(current));
    }

    resizeColumn(column, initialWidths, delta) {
      const initial = initialWidths[column];
      if (!Number.isFinite(delta) || (!this.widths && (!delta || !initial))) return;
      const clamped = Math.max(Math.min(minimumWidth, initial), Math.min(Math.max(maximumWidth, initial), initial + delta));
      if ((this.widths?.[column] ?? initial) === clamped) return;
      if (!this.widths) {
        this.widths = initialWidths.slice();
        this.widths[column] = clamped;
        this.applyWidths();
      } else {
        this.widths[column] = clamped;
        this.columns[column].style.width = `${clamped}px`;
        this.updateResizeHandle(column, clamped);
        this.applyTableWidth();
      }
      this.scheduleLayout();
    }

    applyWidths() {
      this.viewport.classList.toggle('mdv-manual-width', Boolean(this.widths));
      this.resetWidth.disabled = !this.widths;
      if (this.widths) {
        this.node.prepend(this.track);
        this.widths.forEach((width, column) => { this.columns[column].style.width = `${width}px`; });
        this.applyTableWidth();
      } else {
        this.track.remove();
        this.node.style.removeProperty('width');
      }
      (this.widths ?? this.measureWidths()).forEach((width, column) => this.updateResizeHandle(column, width));
    }

    applyTableWidth() {
      this.node.style.width = `${this.widths.reduce((total, width) => total + width, 0)}px`;
    }

    textForColumn(column) {
      if (!this.columnText.has(column)) {
        this.columnText.set(column, this.rows.map(row => row.cells[column].textContent));
      }
      return this.columnText.get(column);
    }

    cycleSort(column) {
      const direction = this.sort?.column === column ? this.sort.direction : 'none';
      this.sort = direction === 'descending' ? null : {
        column, direction: direction === 'ascending' ? 'descending' : 'ascending',
      };
      this.applySort();
    }

    sortDirection(column) {
      return this.sort?.column === column ? this.sort.direction : 'none';
    }

    applySort() {
      this.sortButtons.forEach((sort, column) => {
        const direction = this.sortDirection(column);
        sort.textContent = sortIcons[direction];
        sort.setAttribute('aria-label', `${this.labels[column] || `列 ${column + 1}`}（${column + 1}列目）を${sortActions[direction]}`);
        if (direction === 'none') this.cells[column].removeAttribute('aria-sort');
        else this.cells[column].setAttribute('aria-sort', direction);
      });
      if (this.sort) {
        const { column, direction } = this.sort;
        this.reorderRows(sortedIndexes(this.textForColumn(column), direction).map(index => this.rows[index]));
      } else {
        this.reorderRows(this.rows);
      }
      this.invalidatePositions();
      this.scheduleLayout();
    }

    reorderRows(rows) {
      // Change the order of existing nodes without cloning links, images or source markers.
      let next = this.tbody.firstElementChild;
      for (const row of rows) {
        if (row === next) next = next.nextElementSibling;
        else this.tbody.moveBefore(row, next);
      }
    }

    applyFilters() {
      const conditions = [];
      this.filters.forEach((query, column) => {
        if (!query) return;
        conditions.push({ query, values: this.textForColumn(column) });
      });
      let visible = 0;
      this.rows.forEach((row, index) => {
        const matches = conditions.every(({ query, values }) => values[index].includes(query));
        row.classList.toggle('mdv-filtered-out', !matches);
        if (matches) visible++;
      });
      const count = `表示 ${visible} / ${this.rows.length} 行`;
      if (this.status.textContent !== count) this.status.textContent = count;
      this.clear.disabled = conditions.length === 0;
      this.invalidatePositions();
      this.scheduleLayout();
    }

    setTableScroll(enabled) {
      this.viewport.classList.toggle('mdv-table-scroll', enabled);
    }

    save() {
      return { widths: this.widths, filters: this.filters, sort: this.sort, scrollLeft: this.viewport.scrollLeft };
    }

    dispose() {
      this.events.abort();
      this.drag?.abort();
      this.observer.unobserve(this.viewport);
      this.observer.unobserve(this.headingRow);
    }
  }

  function start() {
    const api = acquireVsCodeApi();
    const body = document.body;
    const root = body.querySelector(':scope > .markdown-body');
    let contentsOpen = true;
    let tableScroll = false;
    let nav;
    let tables = [];
    let positions;
    let version;
    let skipScrollUntil = 0;
    let previousLine;
    let scrollFrame = 0;
    let scrollTarget;
    let layoutFrame = 0;
    let pinnedTable;
    let pinnedWidths = [];
    let pinnedSort;
    const scrollOffsets = new WeakMap();

    const toolbar = element('div', 'mdv-toolbar');
    const modeButton = button('標準プレビューを開く', () => {
      api.postMessage({ type: 'openStandard' });
    });
    const contentsButton = button('', () => {
      contentsOpen = !contentsOpen;
      updateControls();
      scheduleLayout();
    });
    const scrollButton = button('', () => {
      tableScroll = !tableScroll;
      for (const table of tables) table.setTableScroll(tableScroll);
      updateControls();
      scheduleLayout();
    });
    toolbar.append(contentsButton, scrollButton, modeButton);
    root.before(toolbar);

    const pinned = element('div', 'mdv-pinned');
    const pinnedTrack = element('div', 'mdv-pinned-track');
    pinned.setAttribute('aria-hidden', 'true');
    pinned.append(pinnedTrack);
    pinned.hidden = true;
    root.after(pinned);
    const observer = new ResizeObserver(scheduleLayout);
    observer.observe(toolbar);

    function updateControls() {
      body.classList.toggle('mdv-with-contents', Boolean(nav && contentsOpen));
      if (nav) nav.hidden = !contentsOpen;
      contentsButton.hidden = !nav;
      contentsButton.textContent = contentsOpen ? '目次を閉じる' : '目次を開く';
      contentsButton.setAttribute('aria-expanded', String(Boolean(nav && contentsOpen)));
      scrollButton.hidden = tables.length === 0;
      scrollButton.textContent = tableScroll ? '文書全体をスクロール' : '表の中をスクロール';
    }

    function navigate(heading) {
      if (!heading.isConnected) return;
      const position = window.scrollY + heading.getBoundingClientRect().top;
      window.scrollTo({ top: Math.max(0, position - toolbar.offsetHeight - 8), behavior: 'instant' });
    }

    function scheduleLayout() {
      if (!layoutFrame) layoutFrame = requestAnimationFrame(updateLayout);
    }

    function updateLayout() {
      layoutFrame = 0;
      const toolbarHeight = `${toolbar.offsetHeight}px`;
      if (nav && nav.style.getPropertyValue('--mdv-toolbar-height') !== toolbarHeight) {
        nav.style.setProperty('--mdv-toolbar-height', toolbarHeight);
      }
      if (root.style.getPropertyValue('--mdv-toolbar-height') !== toolbarHeight) {
        root.style.setProperty('--mdv-toolbar-height', toolbarHeight);
      }
      if (tableScroll || !tables.length) {
        pinned.hidden = true;
        return;
      }

      const top = Math.max(0, toolbar.getBoundingClientRect().bottom);
      for (const table of tables) {
        const viewport = table.viewport.getBoundingClientRect();
        if (viewport.top >= top || viewport.bottom <= top || !table.viewport.clientWidth) continue;
        const header = table.headingRow.getBoundingClientRect();
        if (header.top >= top || !header.height) continue;
        const left = viewport.left + table.viewport.clientLeft;
        const tableLeft = table.node.getBoundingClientRect().left;
        const widths = table.cells.map(cell => cell.getBoundingClientRect().width);
        if (pinnedTable !== table) {
          pinnedTable = table;
          pinnedWidths = [];
          pinnedSort = undefined;
          pinnedTrack.dir = table.direction;
          pinnedTrack.replaceChildren(...table.labels.map((label, column) => {
            const cell = element('div', 'mdv-pinned-cell', label);
            cell.append(element('span', 'mdv-pinned-sort'));
            cell.style.textAlign = getComputedStyle(table.cells[column]).textAlign;
            return cell;
          }));
        }
        if (table.sort !== pinnedSort) {
          Array.from(pinnedTrack.children).forEach((cell, column) => {
            cell.lastElementChild.textContent = sortIcons[table.sortDirection(column)];
          });
          pinnedSort = table.sort;
        }
        if (widths.some((width, column) => width !== pinnedWidths[column])) {
          widths.forEach((width, column) => {
            pinnedTrack.children[column].style.width = `${width}px`;
          });
          pinnedTrack.style.width = `${widths.reduce((total, width) => total + width, 0)}px`;
          pinnedWidths = widths;
        }
        pinned.style.top = `${top}px`;
        pinned.style.left = `${left}px`;
        pinned.style.width = `${table.viewport.clientWidth}px`;
        pinned.style.height = `${Math.min(header.height, viewport.bottom - top)}px`;
        pinnedTrack.style.transform = `translateX(${tableLeft - left}px)`;
        pinned.hidden = false;
        return;
      }
      pinned.hidden = true;
    }

    function collectState() {
      const counts = new Map();
      for (const table of tables) counts.set(table.key, (counts.get(table.key) ?? 0) + 1);
      return new Map(tables.filter(table => counts.get(table.key) === 1).map(table => [table.key, table.save()]));
    }

    function render(content) {
      const saved = collectState();
      for (const table of tables) table.dispose();
      positions = undefined;
      pinnedTable = undefined;
      pinnedSort = undefined;
      pinned.hidden = true;
      pinnedTrack.replaceChildren();
      nav?.remove();
      nav = undefined;
      root.replaceChildren(...content.childNodes);
      const documentContent = inspectDocument(root);
      if (documentContent.headings.length) {
        nav = createContents(documentContent.headings, navigate);
        root.before(nav);
      }
      const counts = new Map();
      for (const table of documentContent.tables) counts.set(table.key, (counts.get(table.key) ?? 0) + 1);
      tables = documentContent.tables.map(table => new PreviewTable(
        table, counts.get(table.key) === 1 ? saved.get(table.key) : undefined,
        tableScroll, scheduleLayout, observer, () => positions?.invalidate(),
      ));
      positions = new SourcePositions(root, tables, toolbar);
      updateControls();
      scheduleLayout();
    }

    function reportScroll(viewport) {
      if (!positions || performance.now() < skipScrollUntil) return;
      scrollTarget = viewport;
      if (scrollFrame) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        if (performance.now() < skipScrollUntil) return;
        const line = positions?.visibleLine(scrollTarget);
        if (!Number.isInteger(line) || line === previousLine) return;
        previousLine = line;
        api.postMessage({ type: 'revealSource', version, line });
      });
    }

    function revealFromSource(line) {
      if (!Number.isInteger(line)) return;
      skipScrollUntil = performance.now() + 160;
      previousLine = undefined;
      positions?.reveal(line);
    }

    window.addEventListener('message', ({ data }) => {
      if (!data || typeof data !== 'object') return;
      if (data.type === 'revealPreview' && data.version === version) {
        revealFromSource(data.line);
      } else if (data.type === 'render' && typeof data.html === 'string' &&
          Number.isInteger(data.version) && Number.isInteger(data.lineCount) && data.version > (version ?? -1)) {
        try {
          const content = readMarkdown(data.html, data.lineCount);
          version = data.version;
          previousLine = undefined;
          skipScrollUntil = performance.now() + 160;
          render(content);
          revealFromSource(data.line);
        } catch {
          root.replaceChildren(element('p', '', 'プレビューを表示できません。標準プレビューを開いてください。'));
        }
      } else if (data.type === 'renderError' && version === undefined) {
        root.replaceChildren(element('p', '', 'プレビューを表示できません。標準プレビューを開いてください。'));
      }
    });
    window.addEventListener('scroll', () => {
      scheduleLayout();
      reportScroll();
    }, { passive: true });
    root.addEventListener('scroll', ({ target }) => {
      if (!positions?.viewports.has(target)) return;
      const last = scrollOffsets.get(target) ?? 0;
      scrollOffsets.set(target, target.scrollTop);
      if (target.scrollTop !== last) reportScroll(target);
    }, { capture: true, passive: true });
    root.addEventListener('toggle', () => positions?.invalidate(), { capture: true });
    for (const event of ['pointerdown', 'wheel', 'keydown']) {
      window.addEventListener(event, () => { skipScrollUntil = 0; }, { capture: true, passive: true });
    }
    window.addEventListener('resize', scheduleLayout, { passive: true });
    updateControls();
    api.postMessage({ type: 'ready' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
