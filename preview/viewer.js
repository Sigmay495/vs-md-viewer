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
        headings.push({ node, level, title, key: JSON.stringify(section), collapsed: false });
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
      tables.push({ node, headingRow, cells, rows, labels, key, sourceLine: Number(node.dataset.line) });
    }
    return { headings, tables };
  }

  function plainCells(cells, tag) {
    return Array.prototype.every.call(cells, cell =>
      cell.tagName === tag && !cell.hasAttribute('rowspan') && !cell.hasAttribute('colspan'));
  }

  function uniqueByKey(items) {
    const seen = new Map();
    for (const item of items) seen.set(item.key, seen.has(item.key) ? undefined : item);
    return seen;
  }

  function updatedLine(line, changes) {
    if (!changes) return undefined;
    for (const change of changes) {
      let offset = 0;
      for (const { start, end, delta, keepsEnd } of change.ranges) {
        if (line < start) continue;
        if (line < end || (line === end && !keepsEnd)) return undefined;
        offset += delta;
      }
      line += offset;
    }
    return line;
  }

  function uniqueRows(rows) {
    const counts = new Map();
    for (const row of rows) {
      const cells = Array.from(row.cells, cell => cell.textContent);
      if (!cells.some(text => text.trim())) continue;
      const key = JSON.stringify(cells);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  function isSameTable(previous, next, changes) {
    const header = next.sourceLine;
    if (updatedLine(previous.sourceLine, changes) === header &&
        updatedLine(previous.sourceLine + 1, changes) === header + 1) {
      // VS Code may report an external table replacement as an edit to the data rows only.
      const nextLines = new Set(next.rows.filter(row => row.hasAttribute('data-line')).map(row => Number(row.dataset.line)));
      if (previous.rows.some(row => row.hasAttribute('data-line') && nextLines.has(updatedLine(Number(row.dataset.line), changes)))) {
        return true;
      }
      if (previous.rows.length === 1 && next.rows.length === 1 && Array.from(previous.rows[0].cells).some((cell, column) =>
        cell.textContent.trim() && cell.textContent === next.rows[0].cells[column].textContent)) return true;
    }

    const previousRows = uniqueRows(previous.rows);
    const nextRows = uniqueRows(next.rows);
    for (const [row, count] of nextRows) {
      if (count === 1 && previousRows.get(row) === 1) return true;
    }
    return false;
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
    nav.id = 'mdv-contents';
    nav.setAttribute('aria-label', '目次');
    const list = element('ul', 'mdv-contents-list');
    nav.append(element('div', 'mdv-contents-title', '目次'), list);

    const stack = [];
    for (const heading of headings) {
      while (stack.at(-1)?.level >= heading.level) stack.pop();
      const parent = stack.at(-1);
      if (parent && !parent.list) {
        parent.list = element('ul', 'mdv-contents-list');
        const toggle = button('', () => {
          parent.heading.collapsed = !parent.heading.collapsed;
          updateDisclosure();
        }, 'mdv-contents-toggle');
        function updateDisclosure() {
          const expanded = !parent.heading.collapsed;
          toggle.textContent = expanded ? '▾' : '▸';
          toggle.setAttribute('aria-label', `${parent.heading.title} の下位見出しを${expanded ? '折りたたむ' : '展開する'}`);
          toggle.setAttribute('aria-expanded', String(expanded));
          parent.list.hidden = !expanded;
        }
        updateDisclosure();
        parent.row.prepend(toggle);
        parent.item.append(parent.list);
      }
      const item = element('li');
      const row = element('div', 'mdv-contents-row');
      row.append(button(heading.title, () => navigate(heading.node), 'mdv-contents-link'));
      item.append(row);
      (parent?.list ?? list).append(item);
      stack.push({ item, row, heading, level: heading.level });
    }
    return nav;
  }

  function filterValue(text) {
    return text.trim() ? text : null;
  }

  class ColumnFilterMenu {
    constructor(body) {
      this.node = element('div', 'mdv-filter-menu');
      this.node.popover = 'auto';
      this.node.setAttribute('role', 'dialog');
      this.title = element('strong', 'mdv-filter-title');
      this.mode = button('', () => {
        this.showMode(!this.byValue);
        this.layout();
        this.search.focus();
      });
      this.search = element('input', 'mdv-filter');
      this.search.type = 'text';
      this.search.autocomplete = 'off';
      this.search.spellcheck = false;
      this.list = element('div', 'mdv-filter-list');
      this.empty = element('p', 'mdv-filter-empty', '候補がありません');
      this.clear = button('この列の絞り込みを解除', () => {
        const { table, column } = this.active;
        table.setFilter(column, null);
        this.showMode(this.byValue);
        this.layout();
        this.search.focus();
      });
      const header = element('div', 'mdv-filter-header');
      header.append(this.title, this.mode);
      this.node.append(header, this.search, this.list, this.clear);
      body.append(this.node);

      this.node.addEventListener('beforetoggle', ({ newState }) => {
        if (newState === 'closed' && this.active) {
          this.active.trigger.setAttribute('aria-expanded', 'false');
          this.active = undefined;
        }
      });
      this.node.addEventListener('toggle', ({ newState }) => {
        if (newState === 'closed') {
          this.choices = [];
          this.list.replaceChildren();
          return;
        }
        if (!this.active) return;
        this.active.trigger.setAttribute('aria-expanded', 'true');
        this.layout();
        this.search.focus({ preventScroll: true });
      });
      this.node.addEventListener('keydown', event => {
        if (event.key !== 'Escape' || event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        this.close();
      });
      this.search.addEventListener('input', event => {
        if (!event.isComposing) this.updateSearch();
      });
      this.search.addEventListener('compositionend', () => this.updateSearch());
      this.list.addEventListener('change', ({ target }) => {
        if (!this.active || target.type !== 'checkbox') return;
        const { table, column } = this.active;
        const value = this.choices[Number(target.value)].value;
        const values = new Set(table.filters[column]?.values);
        if (target.checked) values.add(value);
        else values.delete(value);
        table.setFilter(column, values.size ? { values } : null);
      });
    }

    bind(trigger, table, column, label) {
      trigger.popoverTargetElement = this.node;
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-expanded', 'false');
      trigger.addEventListener('click', () => {
        if (this.active?.trigger === trigger && this.node.matches(':popover-open')) return;
        this.close();
        this.active = { trigger, table, column };
        this.title.textContent = label;
        this.node.setAttribute('aria-label', `${label}（${column + 1}列目）の絞り込み`);
        this.showMode(!table.filters[column]?.query);
      });
    }

    showMode(byValue) {
      const { table, column } = this.active;
      const filter = table.filters[column];
      this.byValue = byValue;
      this.mode.textContent = byValue ? '文字で絞る' : '値から選ぶ';
      this.search.placeholder = byValue ? '候補を検索' : 'セルに含む文字';
      this.search.setAttribute('aria-label', this.search.placeholder);
      this.search.value = byValue ? '' : filter?.query ?? '';
      this.list.hidden = !byValue;
      this.choices = byValue ? table.filterChoices(column).map((value, index) => {
        const label = element('label', 'mdv-filter-choice');
        const checkbox = element('input');
        checkbox.type = 'checkbox';
        checkbox.value = String(index);
        checkbox.checked = filter?.values?.has(value) ?? false;
        const name = value === null ? '(空白)' : value === '(空白)' ? '値「(空白)」' : value;
        label.append(checkbox, element('span', '', name));
        return { value, label };
      }) : [];
      this.list.replaceChildren(...this.choices.map(({ label }) => label), this.empty);
      this.empty.hidden = this.choices.length > 0;
      this.list.scrollTop = 0;
    }

    updateSearch() {
      if (!this.active) return;
      const query = this.search.value.trim();
      if (this.byValue) {
        let found = false;
        for (const { label } of this.choices) {
          label.hidden = !label.textContent.includes(query);
          found ||= !label.hidden;
        }
        this.empty.hidden = found;
        this.list.scrollTop = 0;
        this.layout();
      } else {
        const { table, column } = this.active;
        const previous = table.filters[column]?.query;
        if (query !== previous && (query || previous)) table.setFilter(column, query ? { query } : null);
      }
    }

    close() {
      if (this.node.matches(':popover-open')) this.node.hidePopover();
    }

    layout() {
      if (!this.active || !this.node.matches(':popover-open')) return;
      const { trigger, table } = this.active;
      const anchor = trigger.getBoundingClientRect();
      const viewport = table.viewport.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      if (anchor.right <= Math.max(0, viewport.left) || anchor.left >= Math.min(clientWidth, viewport.right) ||
          anchor.bottom <= 0 || anchor.top >= clientHeight) {
        this.close();
        return;
      }
      const gap = 6;
      const { offsetWidth, offsetHeight } = this.node;
      const left = Math.max(gap, Math.min(anchor.left, clientWidth - offsetWidth - gap));
      const below = clientHeight - anchor.bottom;
      const preferredTop = below >= offsetHeight + 2 * gap || below >= anchor.top
        ? anchor.bottom + gap : anchor.top - offsetHeight - gap;
      const top = Math.max(gap, Math.min(preferredTop, clientHeight - offsetHeight - gap));
      this.node.style.left = `${left}px`;
      this.node.style.top = `${top}px`;
    }
  }

  class PreviewTable {
    constructor(description, saved, defaultTableScroll, {
      toolbar, filterMenu, scheduleLayout, observer, invalidatePositions, wrapTableCells, tableMaxHeight,
    }) {
      Object.assign(this, description);
      this.scheduleLayout = scheduleLayout;
      this.invalidatePositions = invalidatePositions;
      this.observer = observer;
      this.toolbar = toolbar;
      this.filterMenu = filterMenu;
      this.wrapTableCells = wrapTableCells;
      this.tableMaxHeight = tableMaxHeight;
      this.events = new AbortController();
      this.columnText = new Map();
      this.widths = saved?.widths ?? null;
      this.filters = saved?.filters ?? this.labels.map(() => null);
      this.sort = saved?.sort ?? null;
      this.savedTableScrollTop = saved?.scrollTop;
      this.tbody = this.node.tBodies[0];
      this.wrapper = element('mdv-table', 'mdv-table');
      this.viewport = element('div', 'mdv-table-viewport');
      this.viewport.classList.toggle('mdv-nowrap-cells', !wrapTableCells);
      this.viewport.tabIndex = 0;
      this.viewport.setAttribute('role', 'region');
      this.viewport.setAttribute('aria-label', 'Markdown の表');
      this.viewport.addEventListener('scroll', scheduleLayout, { signal: this.events.signal, passive: true });
      this.track = element('colgroup');
      this.columns = [];
      this.filterButtons = [];
      this.resizeHandles = [];
      this.sortButtons = [];
      this.status = element('span', 'mdv-table-count');
      this.status.setAttribute('role', 'status');
      this.clear = button('フィルタを一括解除', () => {
        this.filterMenu.close();
        this.filters = this.labels.map(() => null);
        this.applyFilters();
      });
      this.resetWidth = button('列幅を自動に戻す', () => {
        this.drag?.abort();
        this.widths = null;
        this.applyWidths();
        this.scheduleLayout();
      });
      this.scrollButton = button('', () => this.setTableScroll(!this.preferTableScroll));
      this.actions = element('div', 'mdv-table-actions');
      this.actions.append(this.clear, this.resetWidth, this.scrollButton, this.status);

      this.node.before(this.wrapper);
      this.wrapper.append(this.actions, this.viewport);
      this.viewport.append(this.node);
      this.direction = getComputedStyle(this.node).direction;

      this.labels.forEach((label, column) => this.addColumn(label || `列 ${column + 1}`, column));
      this.applyWidths();
      this.applyFilters();
      this.applySort();
      this.setTableScroll(saved?.tableScroll ?? defaultTableScroll);
      this.viewport.scrollLeft = saved?.scrollLeft ?? 0;
      observer.observe(this.viewport);
      observer.observe(this.headingRow);
      observer.observe(this.actions);
    }

    addColumn(label, column) {
      const col = element('col');
      this.columns.push(col);
      this.track.append(col);

      const sort = button('', () => this.cycleSort(column), 'mdv-sort');
      const filter = element('button', 'mdv-filter-button');
      filter.type = 'button';
      this.filterMenu.bind(filter, this, column, label);
      this.sortButtons.push(sort);
      this.filterButtons.push(filter);
      const tools = element('span');
      tools.append(sort, element('wbr'), filter);
      this.cells[column].append(tools);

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
      const initialWidths = () => {
        if (!this.widths) return this.measureWidths();
        const widths = this.widths.slice();
        if (!this.wrapTableCells) widths[column] = this.cells[column].getBoundingClientRect().width;
        return widths;
      };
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
        const widths = initialWidths();
        const options = { capture: true, signal: drag.signal };
        const move = next => {
          if (next.pointerId === pointerId) {
            this.resizeColumn(column, widths, (next.clientX - clientX) * direction);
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
        this.resizeColumn(column, initialWidths(), delta * direction);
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
        this.applyTableWidth();
        const width = this.wrapTableCells ? clamped : this.cells[column].getBoundingClientRect().width;
        this.updateResizeHandle(column, width);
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
      const widths = this.wrapTableCells && this.widths ? this.widths : this.measureWidths();
      widths.forEach((width, column) => this.updateResizeHandle(column, width));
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

    setFilter(column, filter) {
      this.filters = this.filters.with(column, filter);
      this.applyFilters();
    }

    filterConditions(excludedColumn) {
      return this.filters.flatMap((filter, column) => {
        if (!filter || column === excludedColumn) return [];
        const texts = this.textForColumn(column);
        return [filter.values
          ? index => filter.values.has(filterValue(texts[index]))
          : index => texts[index].includes(filter.query)];
      });
    }

    filterChoices(column) {
      const conditions = this.filterConditions(column);
      const choices = new Set(this.filters[column]?.values);
      this.textForColumn(column).forEach((text, index) => {
        if (conditions.every(matches => matches(index))) choices.add(filterValue(text));
      });
      return [...choices].sort((left, right) => {
        if (left === null) return -1;
        if (right === null) return 1;
        return compareText(left, right);
      });
    }

    applyFilters() {
      const conditions = this.filterConditions();
      this.filterButtons.forEach((filter, column) => {
        const active = Boolean(this.filters[column]);
        const label = this.labels[column] || `列 ${column + 1}`;
        const description = `${label}（${column + 1}列目）の絞り込み${active ? '（適用中）' : ''}`;
        filter.classList.toggle('mdv-filter-active', active);
        filter.title = description;
        filter.setAttribute('aria-label', description);
      });
      let visible = 0;
      this.rows.forEach((row, index) => {
        const matches = conditions.every(test => test(index));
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
      this.preferTableScroll = enabled;
      if (!enabled) this.savedTableScrollTop = undefined;
      this.scrollButton.textContent = enabled ? '文書全体をスクロール' : '表の中をスクロール';
      this.updateScrollLayout();
      this.scheduleLayout();
    }

    updateScrollLayout() {
      let enabled = false;
      if (this.preferTableScroll) {
        const gap = parseFloat(getComputedStyle(this.actions).marginBottom) +
          parseFloat(getComputedStyle(this.wrapper).marginBottom);
        const availableHeight = Math.max(0, Math.floor(document.documentElement.clientHeight -
          this.toolbar.offsetHeight - this.actions.offsetHeight - gap));
        const height = this.tableMaxHeight ? Math.min(availableHeight, this.tableMaxHeight) : availableHeight;
        const heightValue = `${height}px`;
        if (this.viewport.style.getPropertyValue('--mdv-table-height') !== heightValue) {
          this.viewport.style.setProperty('--mdv-table-height', heightValue);
        }
        enabled = height >= this.headingRow.offsetHeight + 32;
      }
      if (this.tableScroll === enabled) return;
      if (this.tableScroll && !enabled && this.preferTableScroll) this.savedTableScrollTop = this.viewport.scrollTop;
      this.tableScroll = enabled;
      this.viewport.classList.toggle('mdv-table-scroll', enabled);
      if (enabled && this.savedTableScrollTop !== undefined) {
        this.viewport.scrollTop = this.savedTableScrollTop;
        this.savedTableScrollTop = undefined;
      }
      this.invalidatePositions();
    }

    save() {
      return { widths: this.widths, filters: this.filters, sort: this.sort, tableScroll: this.preferTableScroll,
        scrollLeft: this.viewport.scrollLeft, scrollTop: this.savedTableScrollTop ?? this.viewport.scrollTop };
    }

    dispose() {
      this.events.abort();
      this.drag?.abort();
      this.observer.unobserve(this.viewport);
      this.observer.unobserve(this.headingRow);
      this.observer.unobserve(this.actions);
    }
  }

  function start() {
    const api = acquireVsCodeApi();
    const body = document.body;
    const root = body.querySelector(':scope > .markdown-body');
    let viewSettings = {};
    let contentsOpen = false;
    let preferredContentsWidth;
    let naturalContentsWidth;
    let contentsDrag;
    let nav;
    let headings = [];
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
    let pinnedFilters;
    const scrollOffsets = new WeakMap();
    const filterMenu = new ColumnFilterMenu(body);

    const toolbar = element('div', 'mdv-toolbar');
    const modeButton = button('標準プレビューを開く', () => {
      api.postMessage({ type: 'openStandard' });
    });
    const contentsButton = button('', () => {
      contentsOpen = !contentsOpen;
      api.postMessage({ type: 'setContentsOpen', open: contentsOpen });
      updateControls();
      scheduleLayout();
    });
    contentsButton.setAttribute('aria-controls', 'mdv-contents');
    toolbar.append(contentsButton, modeButton);

    const divider = element('div', 'mdv-contents-divider');
    divider.tabIndex = 0;
    divider.setAttribute('role', 'separator');
    divider.setAttribute('aria-orientation', 'vertical');
    divider.setAttribute('aria-label', '目次欄の横幅');
    divider.setAttribute('aria-controls', 'mdv-contents');
    divider.addEventListener('pointerdown', event => {
      if (!event.isPrimary || event.button !== 0) return;
      divider.focus({ preventScroll: true });
      divider.setPointerCapture(event.pointerId);
      contentsDrag = { x: event.clientX, width: nav.offsetWidth };
    });
    divider.addEventListener('pointermove', event => {
      if (!contentsDrag || !divider.hasPointerCapture(event.pointerId)) return;
      resizeContents(contentsDrag.width + event.clientX - contentsDrag.x);
    });
    divider.addEventListener('lostpointercapture', () => { contentsDrag = undefined; });
    divider.addEventListener('keydown', event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      resizeContents(nav.offsetWidth + (event.key === 'ArrowLeft' ? -12 : 12));
    });
    root.before(toolbar, divider);

    const pinned = element('div', 'mdv-pinned');
    const pinnedTrack = element('div', 'mdv-pinned-track');
    pinned.setAttribute('aria-hidden', 'true');
    pinned.append(pinnedTrack);
    pinned.hidden = true;
    root.after(pinned);
    const observer = new ResizeObserver(updateTableLayouts);
    observer.observe(toolbar);
    new ResizeObserver(() => adjustContentsWidth()).observe(body);

    function updateControls() {
      const showContents = Boolean(nav && contentsOpen);
      body.classList.toggle('mdv-with-contents', showContents);
      if (nav) nav.hidden = !contentsOpen;
      divider.hidden = !showContents;
      contentsButton.hidden = !nav;
      contentsButton.textContent = contentsOpen ? '目次を閉じる' : '目次を開く';
      contentsButton.setAttribute('aria-expanded', String(showContents));
      adjustContentsWidth();
    }

    function resizeContents(requestedWidth) {
      preferredContentsWidth = adjustContentsWidth(requestedWidth);
      scheduleLayout();
    }

    function adjustContentsWidth(requestedWidth = preferredContentsWidth ?? viewSettings.contentsWidth) {
      if (divider.hidden) return;
      const style = getComputedStyle(body);
      const available = body.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - divider.offsetWidth;
      const maximum = Math.max(0, Math.floor(Math.min(640, available - Math.min(208, available * 0.6))));
      const minimum = Math.min(64, maximum);
      if (requestedWidth === undefined) {
        const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
        if (naturalContentsWidth === undefined) {
          nav.classList.add('mdv-measuring-contents');
          naturalContentsWidth = Math.ceil(nav.getBoundingClientRect().width);
          nav.classList.remove('mdv-measuring-contents');
        }
        requestedWidth = Math.min(naturalContentsWidth, 15 * rem, available / 3);
      }
      const width = Math.round(Math.max(minimum, Math.min(requestedWidth, maximum)));
      if (body.style.getPropertyValue('--mdv-contents-width') !== `${width}px`) {
        body.style.setProperty('--mdv-contents-width', `${width}px`);
      }
      divider.setAttribute('aria-valuemin', String(minimum));
      divider.setAttribute('aria-valuemax', String(maximum));
      divider.setAttribute('aria-valuenow', String(width));
      return width;
    }

    function navigate(heading) {
      if (!heading.isConnected) return;
      const position = window.scrollY + heading.getBoundingClientRect().top;
      window.scrollTo({ top: Math.max(0, position - toolbar.offsetHeight - 8), behavior: 'instant' });
    }

    function scheduleLayout() {
      if (!layoutFrame) layoutFrame = requestAnimationFrame(updateLayout);
    }

    function updateTableLayouts() {
      for (const table of tables) table.updateScrollLayout();
      scheduleLayout();
    }

    function updateLayout() {
      layoutFrame = 0;
      filterMenu.layout();
      const toolbarHeight = `${toolbar.offsetHeight}px`;
      if (body.style.getPropertyValue('--mdv-toolbar-height') !== toolbarHeight) {
        body.style.setProperty('--mdv-toolbar-height', toolbarHeight);
      }
      const top = Math.max(0, toolbar.getBoundingClientRect().bottom);
      for (const table of tables) {
        if (table.tableScroll) continue;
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
          pinnedFilters = undefined;
          pinnedTrack.dir = table.direction;
          pinnedTrack.replaceChildren(...table.labels.map((label, column) => {
            const cell = element('div', 'mdv-pinned-cell', label);
            const tools = element('span');
            tools.append(element('span', 'mdv-pinned-sort'), element('wbr'), element('span', 'mdv-pinned-filter'));
            cell.append(tools);
            cell.style.textAlign = getComputedStyle(table.cells[column]).textAlign;
            return cell;
          }));
        }
        if (table.sort !== pinnedSort) {
          Array.from(pinnedTrack.children).forEach((cell, column) => {
            cell.lastElementChild.firstElementChild.textContent = sortIcons[table.sortDirection(column)];
          });
          pinnedSort = table.sort;
        }
        if (table.filters !== pinnedFilters) {
          Array.from(pinnedTrack.children).forEach((cell, column) => {
            cell.lastElementChild.lastElementChild.classList.toggle('mdv-filter-active', Boolean(table.filters[column]));
          });
          pinnedFilters = table.filters;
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

    function render(content, changes, sourceLine, defaultTableScroll) {
      const scrollY = window.scrollY;
      const top = toolbar.getBoundingClientRect().bottom + 1;
      const oldTables = uniqueByKey(tables);
      const oldHeadings = uniqueByKey(headings);
      const readingTable = tables.find(table => {
        const bounds = table.viewport.getBoundingClientRect();
        return bounds.top <= top && top < bounds.bottom;
      });
      const tableOffset = readingTable ? readingTable.viewport.getBoundingClientRect().top - top : 0;
      const readingHeading = headings.findLast(heading => {
        const bounds = heading.node.getBoundingClientRect();
        return bounds.height > 0 && bounds.top <= top + 8;
      });

      cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
      filterMenu.close();
      for (const table of tables) table.dispose();
      positions = undefined;
      pinnedTable = undefined;
      pinnedSort = undefined;
      pinnedFilters = undefined;
      pinned.hidden = true;
      pinnedTrack.replaceChildren();
      nav?.remove();
      nav = undefined;
      naturalContentsWidth = undefined;
      root.replaceChildren(...content.childNodes);
      const documentContent = inspectDocument(root);
      headings = documentContent.headings;
      const newHeadings = uniqueByKey(headings);
      if (headings.length) {
        for (const heading of newHeadings.values()) {
          if (heading) heading.collapsed = oldHeadings.get(heading.key)?.collapsed ?? false;
        }
        nav = createContents(headings, navigate);
        root.before(nav);
      }
      updateControls();
      const newTables = uniqueByKey(documentContent.tables);
      const layout = {
        toolbar, filterMenu, scheduleLayout, observer,
        invalidatePositions: () => positions?.invalidate(),
        wrapTableCells: viewSettings.wrapTableCells !== false,
        tableMaxHeight: viewSettings.tableMaxHeight,
      };
      let restoredTable;
      tables = documentContent.tables.map(description => {
        const previous = newTables.get(description.key) ? oldTables.get(description.key) : undefined;
        const matched = previous && isSameTable(previous, description, changes);
        const table = new PreviewTable(description, matched ? previous.save() : undefined, defaultTableScroll, layout);
        scrollOffsets.set(table.viewport, table.viewport.scrollTop);
        if (matched && previous === readingTable) restoredTable = table;
        return table;
      });
      positions = new SourcePositions(root, tables, toolbar);

      const restoredHeading = readingHeading && oldHeadings.get(readingHeading.key) && newHeadings.get(readingHeading.key);
      if (Number.isInteger(sourceLine)) {
        revealFromSource(sourceLine);
      } else if (restoredTable) {
        const bounds = restoredTable.viewport.getBoundingClientRect();
        const offset = Math.min(-tableOffset, Math.max(0, bounds.height - restoredTable.node.tHead.offsetHeight));
        window.scrollTo({ top: window.scrollY + bounds.top + offset - toolbar.offsetHeight - 1, behavior: 'instant' });
      } else if (restoredHeading) {
        navigate(restoredHeading.node);
      } else {
        window.scrollTo({ top: scrollY, behavior: 'instant' });
      }
      scheduleLayout();
    }

    function reportScroll(viewport) {
      if (!positions || performance.now() < skipScrollUntil) return;
      // When both scrollers move in one frame, use the document's final reading position.
      if (!scrollFrame || scrollTarget) scrollTarget = viewport;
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
          const changes = data.fromVersion === version && data.changes?.[0]?.from === version &&
            data.changes?.at(-1)?.to === data.version ? data.changes : undefined;
          if (version === undefined) {
            viewSettings = data.viewSettings ?? {};
            contentsOpen = viewSettings.contentsOpen === true;
          }
          version = data.version;
          previousLine = undefined;
          skipScrollUntil = performance.now() + 160;
          render(content, changes, data.line, data.tableScroll !== false);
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
      const table = positions?.viewports.get(target);
      if (!table) return;
      const last = scrollOffsets.get(target) ?? 0;
      scrollOffsets.set(target, target.scrollTop);
      if (table.tableScroll && target.scrollTop !== last) reportScroll(target);
    }, { capture: true, passive: true });
    root.addEventListener('toggle', () => positions?.invalidate(), { capture: true });
    for (const event of ['pointerdown', 'wheel', 'keydown']) {
      window.addEventListener(event, () => { skipScrollUntil = 0; }, { capture: true, passive: true });
    }
    window.addEventListener('resize', updateTableLayouts, { passive: true });
    document.fonts.addEventListener('loadingdone', () => {
      naturalContentsWidth = undefined;
      adjustContentsWidth();
    });
    updateControls();
    api.postMessage({ type: 'ready' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
