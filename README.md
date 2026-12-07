# Game Achievements

Steam と RetroAchievements のゲーム履歴・実績を定期的に収集し、AI が MCP 経由で読み取れるようにする個人向けサーバーです。AI API キーは不要です。AI 側には MCP 接続機能が必要です。

## できること

- Steam: 所有ゲーム、プレイ時間、ウィッシュリスト、バッジ、実績、ゲーム画像、達成率、日次・週次・月次・年次の差分。
- RetroAchievements: プレイ履歴、実績、ポイント、Awards、Want to Play、Site Rank（毎日）、個別作品ランキング（Beaten済み作品のみ日次確認）。
- SQLite に履歴を蓄積。データの取得と MCP での参照を分離し、AI が外部のゲーム API を直接呼ぶ必要はありません。
- 取得できなかった情報は、ゼロ件ではなく欠落・部分取得として扱います。

## データ設計

日次観測と状態を分離し、同じ状態を繰り返し保存しません。Steamのストア名・シリーズ・タグ・画像は最新のみ保持し、プレイ時間・実績解除・セット達成・解除率の履歴と関連付けます。RetroAchievementsも作品・実績・ランキング定義、状態、観測の関係テーブルに分けています。DBにJSON本文を保存する代わりに、型付きの列、外部キー、複合インデックスを使います。

0.10.0からSteamのDBスキーマはv6、RetroAchievementsはv2です。以前のスキーマのDBは自動で書き換えません。既存DBを使用している場合は必ずバックアップを保持し、新規のデータパスを設定してから初回収集してください。旧データを消す必要はありません。

## セットアップ

Node.js 26 以上（`node:sqlite` 使用）、Python 3、npm が必要です。macOS/Linux 向け手順です。Windows でも Node.js と Python で実行できる構成ですが、本リリースでは Windows 実機での検証は行っていません。

```sh
npm ci
python3 configure-steam.py
python3 configure-ra.py
```

使うサービスだけ設定してください。Steam は SteamID64 と [Steam Web API Key](https://steamcommunity.com/dev/apikey)、RetroAchievements はユーザー名と [Web API Key](https://retroachievements.org/controlpanel.php) が必要です。Steam プロフィール・ゲーム詳細などの公開設定により取得できる情報が変わります。秘密情報を共有・コミットしないでください。

認証情報は `~/.config/game-achievements/`、データ・ロック DB は `~/.local/share/game-achievements/` に保存します。POSIX では設定ファイルを本人所有・0600 にしてください。Windows ではユーザー専用のディレクトリに保存し、アクセス権限を適切に制限してください。

初回収集（設定したサービスのみ）:

```sh
npm run capture:steam
npm run capture:ra
```

初回は全ゲームを取得するため時間がかかる場合があります。取得結果は日付ごとに保存されます（集計日付は日本時間）。同じ日の正常な保存回の再収集は行いません。API のレート制限を尊重します。

## 日次取得

OS のスケジューラで毎日同じ時刻に、リポジトリを作業ディレクトリに指定して上記のコマンドを実行します。例えば日本時間の毎朝 06:00。MCP サーバーは起動したままにします。

Linux/macOS の cron 例（OS の時刻が JST の場合。絶対パスは各環境に合わせてください）:

```cron
0 6 * * * cd /path/to/game-achievements && /absolute/path/to/node capture.mts
0 6 * * * cd /path/to/game-achievements && /absolute/path/to/node ra-capture.mts
```

Windows ではタスクスケジューラで `node.exe` に `capture.mts` / `ra-capture.mts` を引数として渡し、作業ディレクトリをリポジトリの場所に設定します。ログは必要に応じてユーザー専用の場所に保存してください。

## MCP サーバー

```sh
npm start
```

既定の接続先は `http://127.0.0.1:18766/mcp`（Streamable HTTP、stdio 非対応）です。4 個の読み取り専用ツールが使えます。

| ツール | 目的 |
|---|---|
| `steam_summary` | Steam の最新スナップショット・差分・集計 |
| `steam_details` | Steam のゲーム、実績、ウィッシュリスト等の明細・差分 |
| `ra_summary` | RetroAchievements の最新スナップショット・差分・集計 |
| `ra_details` | RetroAchievements のゲーム、実績、Awards、ランキング等の明細・差分 |

RAのサイト全体順位は毎日 `API_GetUserSummary` の `Rank`・`TotalRanked` を1回取得し、`ra_summary.current.site_rank` および `ra_details(section="profile")` で参照できます。上位率は順位 ÷ 対象者数 × 100、順位差は現在値 − 比較値（負なら順位上昇）です。未ランク・過去の未取得・取得失敗は不明値として扱い、観測日時を確認してください。

個別作品のLeaderboardsはBeaten（Mastered/Completedを含む）の作品のみ日次確認します。ランキング自体がない作品は新しい達成・30日後まで再照会しません。ランキングが存在して本人の記録が0件の場合とは区別します。`ra_details(section="leaderboard_checks")` の `leaderboards_available` が true/false/null（不明）、`entries_at_last_check` が登録記録数です。旧保存回の空リストは存在不明、過去の順位は観測時刻付きで保持されます。

過去の保存回は `snapshot_id`、日付時刻から選ぶ場合はサマリーツールの `as_of` を使用します。明細は `next_cursor` を使ってページ送りできます。

### Tailscale で接続する（例: Muse）

MCP クライアントが同じ Tailnet のサービスへアクセスできる場合、Tailscale Serve を使用して HTTPS 接続を提供できます。Tailscale のインストール、ログイン、HTTPS 証明書を有効化する設定が必要です。Tailnet の ACL/grants で信頼するクライアントだけにアクセスを許可します。**Funnel や一般インターネットへの公開はしないでください。**

```sh
# Tailscale の表示する自分の端末 FQDN を使用してください
GAME_MCP_ALLOWED_HOSTS=your-device.your-tailnet.ts.net npm start
# 別の端末セッションで
tailscale serve --bg http://127.0.0.1:18766
```

状態と正確な URL は `tailscale serve status` で確認します。AI の MCP 設定で `https://your-device.your-tailnet.ts.net/mcp` を登録してください。外部クライアントの対応状況や Tailnet への接続方式は各サービスの仕様によります。Muse での接続は、Muse が同じ Tailnet に到達できる構成を前提としています。

任意で `GAME_MCP_TOKEN` 環境変数に長くランダムな秘密トークンを設定できます。設定時は MCP クライアントから `Authorization: Bearer <token>` を送信する必要があります。トークンを使えないクライアントでは Tailnet のアクセス制御を厳格に設定してください。MCP は機密性のあるプレイ履歴を読み取れるため、同じマシンの他ユーザーにも注意してください。

## AI にお願いするプロンプト例

一度 MCP を接続したら、AI の日次タスクをデータ取得の完了後に実行するよう設定します。たとえば毎朝 08:00（収集が長引く場合は遅らせる）。次のように指示できます。

> Game Achievements の steam_summary と ra_summary を参照し、昨日からのゲームの進捗を日本語でまとめてください。必要な明細は steam_details / ra_details で取得し、最新保存回の日付と取得状況を明記してください。新しく解除した実績、最近遊んだゲームとプレイ時間、達成率の変化、達成した節目、ウィッシュリストの変化を優先してください。差分が取得できない場合はゼロとみなさず、未確認としてください。未解除の隠し実績や攻略上のネタバレは避けてください。ランキングは実際の観測日時を添えてください。短い感想と、次に遊ぶときの楽しみを一言添えてください。新しい情報がない日には通知を省略してください。

初日は前日比較がないため、現在のプロフィールを要約するだけでも利用できます。AI への出力はユーザーが接続した AI サービスのデータ取り扱いに従います。

## 設定

| 環境変数 | 既定値 / 説明 |
|---|---|
| `GAME_CONFIG_DIR` | `~/.config/game-achievements` |
| `GAME_DATA_DIR` | `~/.local/share/game-achievements` |
| `GAME_HISTORY_DB` | データディレクトリ内 `steam-profile.sqlite3` |
| `RA_HISTORY_DB` | データディレクトリ内 `ra-profile.sqlite3` |
| `GAME_MCP_PORT` | `18766` (loopback のみ) |
| `GAME_MCP_ALLOWED_HOSTS` | 追加の許可ホスト名（カンマ区切り、ポート不要） |
| `GAME_MCP_TOKEN` | 任意の MCP ベアラートークン、既定なし |

全コレクター・サーバーで同じ設定を使用してください。実際のプロフィール、認証情報、DB、ログはリポジトリへ含めないでください。

## テスト

```sh
npm test
```

既存の回帰テストは合成データで SQLite、差分、部分取得、レート制限、日次収集の再開などを確認します。実際のアカウントの API キーは不要です。

## ライセンス

Game Achievements は [MIT License](LICENSE) で配布します。
