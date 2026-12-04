'use strict';

const { randomBytes } = require('node:crypto');
const vscode = require('vscode');
const viewType = 'markdownViewer.preview';

function activate(context) {
  const assets = vscode.Uri.joinPath(context.extensionUri, 'preview');
  const windowState = { contentsOpen: false };
  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(viewType, {
      resolveCustomTextEditor(document, panel) {
        new MarkdownPreview(document, panel, assets, windowState);
      },
    }, { webviewOptions: { enableFindWidget: true, retainContextWhenHidden: true } }),
    vscode.commands.registerCommand('markdownViewer.open', () => {
      const editor = vscode.window.activeTextEditor;
      if (editor?.document.languageId !== 'markdown') {
        return vscode.window.showInformationMessage('Markdown ファイルをエディターで開いてから実行してください。');
      }
      return vscode.commands.executeCommand('vscode.openWith', editor.document.uri, viewType,
        { viewColumn: vscode.ViewColumn.Beside, preview: false });
    }),
    vscode.commands.registerCommand('markdownViewer.openSource', async () => {
      const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      if (!(input instanceof vscode.TabInputCustom) || input.viewType !== viewType) return;
      try {
        await vscode.commands.executeCommand('vscode.openWith', input.uri, 'default',
          { viewColumn: vscode.ViewColumn.Beside, preview: false });
      } catch {
        void vscode.window.showWarningMessage('Markdown のソースを開けませんでした。');
      }
    }),
  );
}

class MarkdownPreview {
  constructor(document, panel, assets, windowState) {
    this.document = document;
    this.panel = panel;
    this.windowState = windowState;
    this.ready = false;
    this.disposed = false;
    this.skipEditorUntil = 0;
    this.observedVersion = document.version;
    this.changes = [];

    const settings = vscode.workspace.getConfiguration('markdownViewer');
    const tocVisibility = settings.get('defaultTocVisibility');
    const tocWidth = settings.get('defaultTocWidth');
    const tableMaxHeight = settings.get('tableMaxHeight');
    this.viewSettings = {
      contentsOpen: tocVisibility === 'open' || (tocVisibility !== 'closed' && windowState.contentsOpen),
      contentsWidth: Number.isInteger(tocWidth) && tocWidth > 0 && tocWidth <= 640 ? tocWidth : undefined,
      wrapTableCells: settings.get('wrapTableCells') !== false,
      tableMaxHeight: Number.isSafeInteger(tableMaxHeight) && tableMaxHeight > 0 ? tableMaxHeight : 0,
    };

    panel.webview.options = { enableScripts: true, localResourceRoots: [assets] };
    const subscriptions = [
      this.panel.webview.onDidReceiveMessage(message => this.handleMessage(message)),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document !== this.document || event.contentChanges.length === 0) return;
        this.recordChanges(event.contentChanges);
        clearTimeout(this.renderTimer);
        this.renderTimer = setTimeout(() => { void this.render(); }, 90);
      }),
      vscode.window.onDidChangeTextEditorVisibleRanges(({ textEditor, visibleRanges }) => {
        if (textEditor !== this.sourceEditor() || Date.now() < this.skipEditorUntil) return;
        if (!visibleRanges.length) return;
        this.syncPreview(visibleRanges[0].start.line);
      }),
      this.panel.onDidChangeViewState(({ webviewPanel }) => {
        if (webviewPanel.visible && this.renderedVersion !== this.document.version) void this.render();
      }),
    ];
    this.panel.onDidDispose(() => {
      this.disposed = true;
      clearTimeout(this.renderTimer);
      for (const subscription of subscriptions) subscription.dispose();
    });

    this.panel.webview.html = previewPage(this.panel.webview, assets);
  }

  sourceEditor() {
    const column = this.panel.viewColumn;
    const editors = vscode.window.visibleTextEditors.filter(editor =>
      editor.document === this.document && editor.viewColumn !== undefined && editor.viewColumn !== column);
    const textColumns = new Set(vscode.window.tabGroups.all.filter(group =>
      group.activeTab?.input instanceof vscode.TabInputText).map(group => group.viewColumn));
    return editors.filter(editor => textColumns.has(editor.viewColumn)).sort((left, right) =>
      Math.abs(left.viewColumn - (column ?? 1)) - Math.abs(right.viewColumn - (column ?? 1)))[0];
  }

  recordChanges(edits) {
    const version = this.document.version;
    const ranges = edits.map(({ range, text }) => {
      const start = range.start.line;
      const end = range.end.line;
      return {
        start, end,
        delta: (text.match(/\r\n|\n|\r/g)?.length ?? 0) - (end - start),
        // A whole-line insertion or deletion can leave the old end line intact.
        keepsEnd: range.end.character === 0 && (/[\r\n]$/.test(text) || (!text && range.start.character === 0)),
      };
    });
    this.changes.push({ from: this.observedVersion, to: version, ranges });
    this.observedVersion = version;
  }

  enabled(setting) {
    return vscode.workspace.getConfiguration('markdown.preview', this.document).get(setting, true);
  }

  syncPreview(line) {
    if (!this.ready || !this.panel.visible || this.renderedVersion !== this.document.version || !Number.isInteger(line)) return;
    if (this.enabled('scrollPreviewWithEditor')) {
      void this.panel.webview.postMessage({ type: 'revealPreview', version: this.renderedVersion, line });
    }
  }

  async render() {
    if (!this.ready || this.disposed || !this.panel.visible) return;
    const { version, lineCount } = this.document;
    if (this.renderingVersion === version || this.renderedVersion === version) return;
    this.renderingVersion = version;
    try {
      // Reuse the built-in renderer and its Markdown source-line metadata.
      const html = await vscode.commands.executeCommand('markdown.api.render', this.document.getText());
      if (this.disposed || !this.panel.visible || this.document.version !== version) return;
      if (typeof html !== 'string') throw new Error('Markdown renderer unavailable');
      const line = this.enabled('scrollPreviewWithEditor') ? this.sourceEditor()?.visibleRanges[0]?.start.line : undefined;
      const fromVersion = this.renderedVersion;
      const changes = this.changes.filter(change => change.to > (fromVersion ?? version) && change.to <= version);
      const tableScroll = vscode.workspace.getConfiguration('markdownViewer').get('defaultTableScroll') !== 'document';
      const posted = await this.panel.webview.postMessage({
        type: 'render', version, lineCount, html, line, fromVersion, changes, tableScroll,
        viewSettings: fromVersion === undefined ? this.viewSettings : undefined,
      });
      if (posted && version > (this.renderedVersion ?? -1)) {
        this.renderedVersion = version;
        this.changes = this.changes.filter(change => change.to > version);
      }
    } catch {
      if (!this.disposed && this.document.version === version) {
        void this.panel.webview.postMessage({ type: 'renderError' });
      }
    } finally {
      if (this.renderingVersion === version) this.renderingVersion = undefined;
    }
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready' && !this.ready) {
      this.ready = true;
      void this.render();
      return;
    }
    if (message.type === 'setContentsOpen' && this.ready && !this.disposed && typeof message.open === 'boolean') {
      this.windowState.contentsOpen = message.open;
      return;
    }
    if (!this.panel.visible) return;
    if (message.type === 'openStandard') {
      void this.openStandard();
      return;
    }
    if (message.type !== 'revealSource' || !this.enabled('scrollEditorWithPreview')) return;
    if (message.version !== this.document.version || message.version !== this.renderedVersion) return;
    const { line } = message;
    if (!Number.isInteger(line) || line < 0 || line >= this.document.lineCount) return;
    const editor = this.sourceEditor();
    if (!editor) return;
    this.skipEditorUntil = Date.now() + 160;
    editor.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.AtTop);
  }

  async openStandard() {
    try {
      await vscode.commands.executeCommand('markdown.showPreviewToSide', this.document.uri, { locked: true });
    } catch {
      void vscode.window.showWarningMessage('標準の Markdown プレビューを開けませんでした。');
    }
  }
}

function previewPage(webview, assets) {
  const nonce = randomBytes(24).toString('base64');
  const script = webview.asWebviewUri(vscode.Uri.joinPath(assets, 'viewer.js'));
  const css = webview.asWebviewUri(vscode.Uri.joinPath(assets, 'viewer.css'));
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}' ${webview.cspSource}; style-src ${webview.cspSource}; base-uri 'none'; form-action 'none'">
  <link rel="stylesheet" href="${css}">
</head>
<body class="mdv-preview">
  <main class="markdown-body"></main>
  <script type="module" nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
}

module.exports = { activate };
