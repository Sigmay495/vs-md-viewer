# VS Code Markdown Viewer

VS Code で Markdown を閲覧する拡張です。専用プレビューで目次から移動し、表を絞り込んだり並べ替えたりできます。並べ替え中も、表示された行と元の Markdown の行が対応します。個人環境での利用から始め、必要に応じて `.vsix` で共有します。

設計、受け入れ条件、変更履歴は [要件定義兼設計書](docs/requirements-and-design.md) に記載しています。

## ご利用にあたって

この拡張は、作者が個人利用のために開発したものです。現状のまま提供しており、動作や利用結果を保証しません。ご自身の判断と責任でご利用ください。

作者は、この拡張の利用により生じた損害について、法令で免責が認められる範囲で責任を負いません。

## ローカルで使う

1. VS Code 1.147.0 以降でこのフォルダを開き、`F5` で `Run Markdown Viewer` を起動します。拡張開発ホストに基本操作用サンプルが開きます。
2. Markdown エディターの右上にあるボタン、またはコマンドパレットの **Markdown Viewer: 行同期付きプレビューを開く** で専用プレビューを開きます。専用プレビューの左側に目次、右側に本文が表示されます。
3. プレビュー上部の「標準プレビューを開く」で VS Code の標準表示を開けます。Windows の `Ctrl+Shift+V` も標準プレビュー用です。列境界のドラッグや左右矢印キーで幅を調整したあと、「列幅を自動に戻す」で自動調整を再開できます。[VS Code の Markdown プレビュー](https://code.visualstudio.com/docs/languages/markdown#markdown-preview)
4. 列名の横のボタンで昇順、降順、元の行順に切り替えられます。絞り込みと併用できます。

## 主な機能

| 機能 | 受け入れ条件 |
| --- | --- |
| 表示切り替え | エディターから専用プレビューを開ける。専用プレビューからは VS Code の標準プレビューを開ける。 |
| 目次 | 同じタブの左側に階層付きの目次、右側に Markdown の本文プレビューを表示する。目次の項目をクリックすると、右側の本文が対応する見出しまでスクロールする。目次は折りたためる。 |
| 列幅調整 | 初期幅はセルの中身を基準とし、必要に応じて折り返す。列境界から手動で調整できる。表示幅に収まらない表は横にスクロールできる。 |
| 列別フィルタ | 列ごとに入力した文字列との部分一致で行を絞り込む。複数列を指定すると、すべての条件に一致する行を表示する。同じ表の条件を一括解除できる。 |
| 列ソート | 1列ずつ、昇順・降順・元の行順を切り替える。桁区切りのない数値だけの列は数値順で並べ、文字列は数字を自然順で扱う。空欄は最後に表示する。 |
| 行同期 | 専用プレビューとエディターを並べたとき、文書全体または表内をスクロールすると対応するソース行を表示する。エディターをスクロールすると対応する表示行を探す。VS Code の Markdown スクロール同期設定に従う。 |
| ヘッダー固定 | 文書を縦にスクロールして表を読み進めている間も列名が見える。横スクロールや列幅調整のあとも、ヘッダーとデータセルが同じ列にそろう。 |
| 閲覧専用 | 列幅やフィルタ条件はプレビュー内にだけ保持する。操作後も元の `.md` の内容やエディターの未保存状態を変更しない。 |

## フォルダ構成

```text
.
├── AGENTS.md
├── README.md
├── .gitignore
├── .vscode/
│   └── launch.json
├── package.json
├── extension.js
├── docs/
│   └── requirements-and-design.md
├── preview/
│   ├── document.js
│   ├── viewer.js
│   └── viewer.css
└── test/
    └── fixtures/
        ├── preview-sample.md
        ├── table-layout-sort.md
        └── large-table.md
```

## 実装方針

- 専用 Webview は VS Code に組み込まれた Markdown レンダラーの出力を検査して表示し、ローカルの拡張ホストと元の行番号を同期します。外部通信、テレメトリ、文書や入力値の永続保存は行いません。[VS Code Webview API](https://code.visualstudio.com/api/extension-guides/webview)
- 専用プレビューでは画像を代替テキストで表示し、文書内リンクだけを操作できます。画像や他のファイル・Web サイトへのリンクは標準プレビューで使えます。専用プレビューは同梱のスクリプトと CSS だけを読み込み、制限モードでも利用できます。[VS Code の Workspace Trust ガイド](https://code.visualstudio.com/api/extension-guides/workspace-trust)

## ローカルでの確認と配布

1. Extension Development Host で [基本操作用サンプル](test/fixtures/preview-sample.md)、[自動列幅とソートのサンプル](test/fixtures/table-layout-sort.md)、[1,000行 × 50列のサンプル](test/fixtures/large-table.md) を専用プレビューで開きます。列幅、フィルタ、ソート、固定ヘッダーを確認し、エディターと専用プレビューをそれぞれスクロールしてソート中の行同期を確認します。[VS Code の拡張開発チュートリアル](https://code.visualstudio.com/api/get-started/your-first-extension)
2. ローカルで動作を確認し、共有が必要になった段階で `vsce ls` で同梱ファイルを点検してから `vsce package` で `.vsix` を作成します。公開前は、インストール済みの `.vsix` でも同じ確認を行います。[VS Code の拡張配布ガイド](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
