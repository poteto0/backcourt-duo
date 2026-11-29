# エージェント: pi バックエンド

Claude を既定のまま、レビュー担当を [pi](https://pi.dev) に差し替えられるようにする（#54）。
OpenCode（specs/sessions/agent-opencode.md）と同じく **状態の正は `ReviewStore`** で、エージェントは
`/mcp` の duo ツール経由でそれを読み書きする（AGENTS.md の原則 1・4）。pi のプロバイダ・認証・モデル設定はそのまま使う。

## バックエンドの選択

```
--agent <name> > BACKCOURT_DUO_AGENT > 設定ファイルの agent.backend > claude
```

- 値は `claude`（別名 `claude-code`）・`opencode`・`pi`
- `--agent pi` を指定すると `~/.backcourt-duo/config.json` の `agent.backend` に保存し、次回からは指定なしで pi になる。
  Claude に戻すときは `--agent claude`
- 実行中に UI からバックエンドを切り替えることはできない。切り替えはプロセスの再起動で行う
- `--agent pi` のとき `--auth` は無視する（pi 自身の認証を使う）。`--effort` は pi の thinking level として使う

## 認証

backcourt-duo は pi の認証情報を読まない・保存しない。`pi` が持っている認証（`~/.pi/agent/auth.json`、プロバイダの
環境変数、`models.json`）をそのまま使う。

- バイナリは `BACKCOURT_DUO_PI_PATH`、なければ PATH 上の `pi`
- `auth status` / `doctor` は `pi --offline --list-models` を実行し、モデルが 1 つ以上あれば ready とする
  - 出力の表（`provider  model  context …`）を 1 行 1 モデル（`provider/model`）として読む。表がなければモデルなし
- 起動時（`start`）は RPC の `get_state` / `get_available_models` で判定する。現在のモデルがない（`provider: unknown`）か
  モデル一覧が空なら `agent.status = 'signed-out'`、`auth.hint` に `pi auth login <provider>` の案内を出す
- `backcourt-duo auth login|logout --agent pi <provider>` は `pi auth login|logout <provider>` を stdio 継承で実行する
  - pi はプロバイダごとにサインインするため `<provider>`（例: `anthropic`、`openai`）が必須。省略すると案内を出して exit 64
  - `logout` は Claude / OpenCode と同じく確認を求める（`--yes` で省略）
- チャットのサインイン欄は、pi のとき「ターミナルで `pi auth login <provider>` を実行してから restart」と案内する
- `auth.method` は `pi (<現在のモデルのプロバイダ>)`

## セッション

```
starting ──▶ thinking ⇄ waiting
   │            │
   ▼            ▼
signed-out    error ──(restart)──▶ starting
stopped（サーバー終了時）
```

- **`pi --mode rpc` を 1 つ常駐させる**（Claude のストリーミング入力に相当）。stdin に JSONL のコマンド、stdout から
  レスポンスとイベントを読む（pi の docs/rpc.md）
  - stdout は LF だけで行を分ける（Node の `readline` は U+2028 / U+2029 でも分けてしまうため使わない）
  - コマンドには `id`（`bd-<n>`）を付け、同じ `id` のレスポンスで解決する。60 秒応答がなければ失敗にする
- 起動直後に `get_state` を送り、応答があるまでを `starting` とする（フラグの誤りや resume の失敗をここで検出する）
- 人間のメッセージは `prompt` で送る。pi が実行中（前の `prompt` から `agent_settled` まで）なら
  `streamingBehavior: 'steer'` を付け、実行中のターンの次のモデル呼び出しの前に届ける
- `agent_settled` でターン終了とし、`get_state` の `sessionId` を保存し、`get_session_stats` で使用量を更新して `waiting` に戻す
- **セッション ID** は pi のセッション ID（UUID）。ターンが落ち着いたときだけ保存する
  - 保存先は state ファイルの `agentSessionId` + `agentSessionBackend: 'pi'`。他のバックエンドの ID は使わない
  - 次回の起動では `--session <id>` で続きを開き、キックオフを送らない（`🏀 Resumed the previous pi conversation.`）
  - pi が `No session found` で終了したら ID を消し、`💭 The previous pi conversation is gone; …` を出して新しい会話でキックオフする
- 会話は `~/.backcourt-duo/pi-sessions/`（`--session-dir`）に保存する。ユーザー自身の pi の履歴（`~/.pi/agent/sessions`）には混ぜない
- `POST /api/agent/interrupt` は `abort` を送る。`agent_settled` の `aborted: true` で `⏹ Stopped the current pi turn.` を出す
- `POST /api/agent/restart` はプロセスを止めて起動し直す（ファイルの書き直し、モデル一覧の取り直しを含む）
- サーバー終了時（`stop`）は stdin を閉じて `SIGTERM` を送り（pi の正規の終了手順）、一時ディレクトリを削除する
- プロセスが予期せず終了したら `agent.status = 'error'`。エラーには stderr の最初の意味のある行を添える
- 拡張機能のダイアログ（`extension_ui_request` の `select` / `confirm` / `input` / `editor`）は表示できないので、
  すぐに `cancelled: true` で応答する（pi を待たせない）。`notify` は duo サーバーに関する warning / error だけをチャットに出す

### モデルの切り替え

- `agent.models` は `get_available_models` の結果。`value` は `provider/id`、`displayName` は pi の `name`、
  `supportedEffortLevels` は `reasoning` と `thinkingLevelMap` から求める（`off`〜`high` は `null` でなければ使える。
  `xhigh` / `max` は文字列が割り当てられているときだけ）
- `PUT /api/agent/model` は `provider/id` を最初の `/` で分けて `set_model` を送り、`agent.model` を更新する。
  設定ファイルの `agent.models.pi` にも保存する（他のバックエンドのキーは変えない）
- 起動時は `--model`（`--model` > `BACKCOURT_DUO_MODEL` > `agent.models.pi`）を渡す。未指定なら pi の既定モデル。
  旧形式の `agent.model` は pi には使わない（#50 以前に pi はなかった）

### effort（thinking level）

- `--effort` / `agent.effort` は起動時に `--thinking <level>` として渡す（モデルの能力に合わせて pi が丸める）
- `PUT /api/agent/effort` は `set_thinking_level` を送る。`null`（既定に戻す）は、`--thinking` なしで起動したときの
  `get_state` の `thinkingLevel`、わからなければ `medium` を送る

### 使用量

- `get_session_stats` の `contextUsage`（`tokens` / `contextWindow`）を `agent.usage.context` に入れる
- `cost` を `agent.usage.costUSD` に入れる（0 のときは出さない）。リセットで捨てた会話のコストは足し続ける。`limits` は出さない

## コンテキストのリセット

Claude と同じ規則・同じ `BACKCOURT_DUO_CONTEXT_RESET` のスイッチを使う（specs/sessions/agent-session.md#コンテキストのリセット）。

- ターン終了時に、phase の変化・既読ファイルの増加・プロンプト 60k トークン以上を判定する
  （トークン数は最後のアシスタントメッセージの `input + cacheRead + cacheWrite`、なければ `contextUsage.tokens`）
- 当てはまったら pi プロセスを止めて `--session` なしで起動し直し（システムプロンプトも現在の言語で書き直す）、
  保存中のセッション ID を消す。次の人間メッセージの先頭に `handoffMessage` を付け、
  `🧹 Agent context reset (<理由>); it continues from the shared review state.` を出す
- ターンが落ち着くまでの間に次のメッセージを送っていたときは判定しない（そのターンの終わりで判定する）

## pi の起動引数

```
pi --mode rpc --no-approve --no-context-files --no-skills --no-prompt-templates \
   --tools read,grep,find,ls,mcp__duo__* \
   --exclude-tools bash,powershell,edit,write,codemode,tool_search \
   --append-system-prompt <tmp>/review-system-prompt.md \
   --extension <tmp>/duo-mcp.mjs \
   --session-dir ~/.backcourt-duo/pi-sessions \
   [--model <provider/id>] [--thinking <level>] [--session <id>]
```

- `cwd` はリポジトリのルート
- `<tmp>` は `mkdtemp` した一時ディレクトリで、ファイルは mode 0600。起動のたびに書き直す
- **読み取り専用**（AGENTS.md 原則 4）: `--tools` で組み込みの `read` / `grep` / `find` / `ls` と duo の MCP ツールだけを宣言し、
  `--exclude-tools` で書き込み・シェル・codemode・tool_search を最後に外す（ユーザー設定や拡張機能が足したツールも残らない）。
  `mcp__` で始まる項目があるので、ユーザーの他の MCP サーバーのツールも宣言されない
- `--no-approve`: レビュー対象リポジトリの `.pi/`（設定・拡張機能・MCP サーバー・SYSTEM.md）を信頼しない
- `--no-context-files` / `--no-skills` / `--no-prompt-templates`: Claude の `settingSources: []` と同じく、AGENTS.md / CLAUDE.md などを読み込まない
- システムプロンプトは pi の既定に `reviewSystemPrompt(language, 'pi')` を追記する（Claude の `claude_code` プリセット + append と同じ形）

### duo MCP サーバーの接続

ユーザーの `~/.pi/agent/mcp.json` は書き換えない。代わりに一時ファイルの拡張機能で、このプロセスだけに登録する:

```js
export default function (pi) {
  pi.registerMcpServer("duo", {
    url: "http://127.0.0.1:<port>/mcp",
    headers: { Authorization: "Bearer <session token>" },
    exposure: "direct",
    description: "<DUO_MCP_INSTRUCTIONS>",
  });
}
```

- `exposure: 'direct'` で組み込みツールと同じようにモデルに宣言する（ツール名は `mcp__duo__<tool>`。Claude と同じ）
- セッショントークンは引数にも環境変数にも出さず、この 0600 のファイルにだけ書く（AGENTS.md 原則 6）
- `/mcp` エンドポイントは OpenCode と共通（specs/sessions/agent-opencode.md#mcp-エンドポイントmcp）。バックエンドが
  `opencode` か `pi` のときだけ有効

## イベントの写像

pi の JSON イベント（pi の docs/json.md）を読む。知らない `type` は無視する。

| event | 使い方 |
|---|---|
| `agent_start` | `status = 'thinking'` |
| `message_start`（assistant） | ストリーミング中の行をリセット |
| `message_update` の `text_start` / `text_delta` / `text_end` | `contentIndex` ごとにエージェントの行を作り、差分を足し、`text_end` の `content` で確定する |
| `message_end`（assistant） | 残った行を確定。ストリームされなかったテキストは追加。`usage` でプロンプトのトークン数を更新。`stopReason: 'error'` は `errorMessage` を覚えておく |
| `tool_execution_start` | ツール行を 1 行追加（`describeTool`。`read` / `grep` / `find` / `ls` と `mcp__duo__*`） |
| `tool_execution_end` | `isError` ならその行にエラー印 |
| `auto_retry_start` | `⏳ pi is retrying …` をチャットに出す |
| `extension_ui_request` | 上記（ダイアログはキャンセル、duo の警告だけ表示） |
| `agent_settled` | ターン終了（セッション ID の保存、使用量、リセット判定、エラー表示） |

- 認証らしいエラー（`api key`、`unauthorized`、`401`、`credential`、`/login` など）は `signed-out` にしてサインインを案内する
- `BACKCOURT_DUO_DEBUG` があるときは、起動したコマンド・イベント（`message_update` 以外）・stderr を stderr に出す（チャット・SSE・状態ファイルには出さない）

## 制限・今後の課題

- サインインはターミナルの `pi auth login <provider>`（UI のボタンは restart のみ）
- バックエンドの実行中切り替えは未対応（`--agent` を付けて再起動する）
- ユーザーレベルの pi 拡張機能（`~/.pi/agent/extensions` など）は読み込む（独自プロバイダを使えるようにするため）。
  ただし宣言されるツールは上記の許可リストだけ
