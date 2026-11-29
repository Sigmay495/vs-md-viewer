'use strict';

const { randomBytes } = require('node:crypto');
const vscode = require('vscode');

function activate(context) {
  const panels = new Map();
  const assets = vscode.Uri.joinPath(context.extensionUri, 'preview');
  context.subscriptions.push(vscode.commands.registerCommand('markdownViewer.open', () => {
    const editor = vscode.window.activeTextEditor;
    if (editor?.document.languageId !== 'markdown') {
      void vscode.window.showInformationMessage('Markdown ファイルをエディターで開いてから実行してください。');
      return;
    }
    const key = editor.document.uri.toString();
    const existing = panels.get(key);
    if (existing?.document === editor.document) {
      existing.reveal(editor);
      return;
    }
    existing?.panel.dispose();
    const preview = new MarkdownPreview(editor, assets, () => panels.delete(key));
    panels.set(key, preview);
  }));
  context.subscriptions.push({ dispose: () => {
    for (const preview of panels.values()) preview.panel.dispose();
  } });
}

class MarkdownPreview {
  constructor(editor, assets, remove) {
    this.document = editor.document;
    this.editor = editor;
    this.ready = false;
    this.disposed = false;
    this.skipEditorUntil = 0;

    const name = this.document.uri.path.split('/').at(-1) || 'Markdown';
    this.panel = vscode.window.createWebviewPanel('markdownViewer.preview', `${name} — Markdown Viewer`,
      vscode.ViewColumn.Beside, { enableScripts: true, localResourceRoots: [assets], retainContextWhenHidden: true });
    const subscriptions = [
      this.panel.webview.onDidReceiveMessage(message => this.handleMessage(message)),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document !== this.document || event.contentChanges.length === 0) return;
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
      remove();
    });

    this.panel.webview.html = previewPage(this.panel.webview, assets);
  }

  reveal(editor) {
    this.editor = editor;
    this.panel.reveal();
    this.syncPreview(editor.visibleRanges[0]?.start.line);
  }

  sourceEditor() {
    const visible = vscode.window.visibleTextEditors;
    if (visible.includes(this.editor)) return this.editor;
    return visible.find(editor => editor.document === this.document);
  }

  enabled(setting) {
    return vscode.workspace.getConfiguration('markdown.preview', this.document).get(setting, true);
  }

  syncPreview(line) {
    if (!this.ready || this.renderedVersion !== this.document.version || !Number.isInteger(line)) return;
    if (this.enabled('scrollPreviewWithEditor')) {
      void this.panel.webview.postMessage({ type: 'revealPreview', version: this.renderedVersion, line });
    }
  }

  async render() {
    if (!this.ready || this.disposed || !this.panel.visible) return;
    const { version, lineCount } = this.document;
    try {
      // Reuse the built-in renderer and its Markdown source-line metadata.
      const html = await vscode.commands.executeCommand('markdown.api.render', this.document.getText());
      if (this.disposed || this.document.version !== version) return;
      if (typeof html !== 'string') throw new Error('Markdown renderer unavailable');
      this.renderedVersion = version;
      const line = this.enabled('scrollPreviewWithEditor') ? this.sourceEditor()?.visibleRanges[0]?.start.line : undefined;
      await this.panel.webview.postMessage({ type: 'render', version, lineCount, html, line });
    } catch {
      if (!this.disposed && this.document.version === version) {
        void this.panel.webview.postMessage({ type: 'renderError' });
      }
    }
  }

  handleMessage(message) {
    if (!message || typeof message !== 'object' || !this.panel.visible) return;
    if (message.type === 'ready' && !this.ready) {
      this.ready = true;
      void this.render();
      return;
    }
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
      const source = this.sourceEditor();
      await vscode.window.showTextDocument(this.document.uri, { viewColumn: source?.viewColumn ?? this.editor.viewColumn });
      await vscode.commands.executeCommand('markdown.showPreviewToSide', this.document.uri);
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
