# Atlas II状態モデル

`createAtlasData()` はJMA/P2Pの一つの情報を `kind` (`eew` / `tsunami` / `intensity` / `vertical`)、`action` (`upsert` / `cancel`)、`event`、`payload` に変換します。`applyAtlasBulletin()` は同じ種別・イベントIDだけを更新し、他種別・別イベントを保持します。

EEW・津波は有効な取消が来るまでTTLで消さず、取得停止時に有効警報をゼロ化しません。EEW取消は短時間wireへ送るcancelled Eventとして60秒保持し、HTMLの有効警報表示とdisplay bitからは除外します。震度・縦見出しは従来どおり3時間後に期限切れになります。

EEW 警報級エントリの保持時間は固定秒数ではなく、その報のアナウンス（音声メッセージ）の終了+10秒です（`lib/atlasData.js` の `eewRetentionMs`）。受信時に `lib/eewAudio.js` のプレイリスト構築規則と `lib/eewAudioDurations.js`（パーツ実尺の実測一覧、`tools/export_eew_voice.js` が再生成）から総尺を求めてエントリへ `retentionMs` として確定し、`pruneAtlasSnapshot()` はそれを使います。続報が来れば続報のアナウンスで再計算されます。音声の鳴らない予報級は従来どおり30秒、取消は上記の60秒保持のままです。

## 表示・投稿とも全件（2026-11-26 ユーザー決定）

オーバーレイ表示も Webhook 投稿も全件です。予想震度・実震度によらず、地震関係の全電文を状態に入れて表示し、投稿します（PR #131 の統一基準と、PR #132 の表示・投稿分離はいずれも撤回）。

- EEW の投稿判定は `lib/eewAnnounce.js` の `isEewPostable`（全件対象）。続報の差分投稿（警報対象区域が増えた場合のみ）など EewTracker の既存の振る舞いは変わりません。
- 地震情報のテキスト Webhook は `lib/discordWebhook.js` の `shouldNotifyWebhook`（全件対象）、画像 Webhook は `tools/overlay_archiver.py` の `webhook_worthy`（全件対象）。
- 状態に入った EEW のイベント ID はスナップショットの `eewOutputEvents`（イベント ID → 受信時刻、24時間保持）に記録されます。全件化以降、この記録で出し分けはしません。Discord テキスト側の `eewPosted`（`jma_server.js` が EewTracker の投稿済み記録から付ける）も記録として保持します。

`sourceHealth.jma` と `sourceHealth.p2p` は最終取得/接続状態、成功時刻、エラーを持ちます。A2送出timestampは毎フレームの時刻、JMA/P2P sourceHealthは元データ経路の鮮度、RTSP process/MediaMTX healthは送出状態を示します。RendererはJMA/P2Pのどちらかが停止または120秒以上未更新なら画面上に表示します。

## EEWの追加情報源（Axis / Wolfx / ProjectBS）

`tools/atlas_sources.js` はJMA/P2Pに加えて次の3源からEEWを受信し、`lib/parsers/eewJson.js` でJMA XMLと同じ内部形式へ変換して ingest の `POST /eew` へ渡します。同一イベントID・発表時刻・報数で既存経路と重なった場合は `applyAtlasBulletin()` の規則で新しい報だけが残ります。訓練報は取り込みません。`sourceHealth` には `axis` / `wolfx` / `projectbs` が報告された場合だけ加わり、Rendererは直近10分以内に報告があった任意源だけを未更新判定の対象にします。切断時の再接続は5秒から最大300秒まで間隔を広げます。

震度速報と震源・震度に関する情報は Wolfx の `jma_eqlist` から VXSE51・VXSE53 の詳細を取得し、発表時刻10分以内かつ `issued` の報だけを `wolfx-eq` 経路へ送ります。VXSE53 がある場合はそちらを優先し、震源要素（震源名・座標・深さ・マグニチュード）と報数つきで取り込むため、震源・震度に関する情報も Wolfx 経由がメインになります。JMA フィードはフォールバックとして残り、後着した同一報は既存の比較で自動的に無変更となります。

VXSE52（震源に関する情報）が先に届いている場合は、`lib/parsers/wolfxEq.js` が震度速報（VXSE51）のバレットンへ震源要素だけを合成して先行付与します。表示モデル（`applyAtlasBulletin`）はバレットン単位の置換しかできないため部分更新はせず、詳細 JSON がイベント単位で全報を持つことを使ったマッパー側の合成です。発表時刻と種別は震度速報のまま変えず、津波の見通しは VXSE53 で確定するまで VXSE52 のコメントからは導出しません。合成済みイベントへ JMA の震度速報が後着すると震源表示が置換で消えるため、`tools/atlas_sources.js` は該当イベントの JMA 電文を取り込んだ時点で Wolfx イベントを強制再送して合成状態を戻します。

長周期地震動（VXSE62）は、Wolfx 詳細 JSON の観測にある `maxLongPeriod` と区域・市町村・観測点の `lg` から正規形の `lgIntensity` を作り、震度報の本体（VXSE53／VXSE51）を置き換えずに付加します（VXSE62 単独の観測は市町村別震度を持たず、置換すると表示が欠けるため）。51／52／53 が無いイベントでは VXSE62 単独でも「長周期地震動に関する観測情報」として取り込みます（ingest の検証でも同種別を許可）。形式は Wolfx 公式ドキュメントと JMA 公式サンプル電文（2020-11-21 岩手県沖）から作った fixture で検証済みですが、実際の Wolfx VXSE62 応答での確認は実イベント待ちです。

津波情報（VTSE41・VTSE51・VTSE52）も Wolfx がメインです。`tools/atlas_sources.js` は `jma_tsunami` の WebSocket 通知と60秒間隔の再取得で REST スナップショット（`jma_tsunami.json`）を取り直し、スナップショットの `md5` が変わったときだけ `wolfx-tsunami` 経路へ送ります。`lib/parsers/wolfxTsunami.js` がスナップショットを JMA 電文と同じ単位（VTSE41 相当の予報、VTSE51 相当の観測＝予報込み、VTSE52 相当の沖合観測＝予報なし）へ分解し、`lib/parsers/tsunami.js` と同じ正規形で取り込みます。取り込み条件は Wolfx が `trusted: true` を返し `validUntil` が未来で、状態が `active` / `forecast_only` / `cleared` のものだけです。電文取消（Wolfx では `trusted: false` の取消スナップショット）はこの経路では扱わず、JMA フィードのフォールバックで処理します。EventID は JMA 電文の正規形に合わせ、関連イベントを空白区切りで連結します。カテゴリ名はコードで決まる公式名称（53 は「大津波警報：発表」、50 は「警報解除」等）をそのまま使い、高さは電文の高さ説明文だけを使い、数値から文言は作りません。JMA フィードはフォールバックとして残ります。

- **Wolfx**（登録・認証不要）: `wss://ws-api.wolfx.jp/all_eew` へ接続し `query_jmaeew` を送ります。`type: jma_eew` だけを取り込み、心拍には `ping` で応答します。区域は `WarnArea`（警報対象地域の一覧）を優先し、無い場合は生電文のEBIセグメントから取ります。利用条件は Wolfx Project のサービス条款に従い、自サーバーでの処理・表示は同条款第6条の通常利用に当たります（独立したデータ再提供は事前許可が必要）。
- **ProjectBS**（登録・認証不要）: `wss://telegram-cf.projectbs.cn/jmaeewws/` へ接続し `queryjson` を送ります。心拍のたびに `queryjson` で最新報を問い合わせます。なお2026-11-12時点で接続先はCloudflareのチャレンジ応答になっており、運営側の資料でも同APIは終了扱いのため、実データが流れない場合があります（接続自体は継続し、回復すれば自動で取り込みます）。
- **Axis**（Prioris、無料登録必須・非商用のみ・再配信不可）: 環境変数 `AXIS_TOKEN` がある場合だけ接続します。登録は https://axis.prioris.jp/ で行い、ログイン後の Channel で `eew` と `jmx-seismology` を選択し、Access Token のページでトークンを取得します。`jmx-seismology` の電文（XML）はそのまま `POST /jma` へ中継します。トークンの有効期限は約1か月で、`AXIS_TOKEN_FILE` にファイルパスを指定すると月末まで7日未満の時期に1日1回だけ公式リフレッシュAPIで更新し、同ファイルへ保存します（権限0600）。ファイルがあれば起動時はそちらを優先します。トークン自体をリポジトリやログへ保存しません。

`atlasIIConfig` は `examples/atlas-layouts.json` の設定を状態ファイルへ保存します。`mainVideoSize` はローカル動画テクスチャの寸法、`outputSize` はA2 Rectの論理キャンバス寸法として分けて扱います。選択layoutと完全Rect配列をA2 packetへ渡し、MAIN_VIDEO Rectのsource/alpha座標は `outputSize` 上で検証します。レイアウトは `full`、`reverseL`、`gate`、`reduced`、`alphaPair`。COPY/ALPHA_PAIRのsource範囲とAtlasデータセル非重複はencoder/参照decoderで検証します。

試験API（`--test-api`）付きで起動したingestは、状態へ `testMode: true` を記録します。Rendererは `testMode` の間だけ、Atlas下部の余白（全Rectのsource範囲の外）に「【実際の情報ではありません】」を表示します。通常起動では記録されず、表示もしません。

`telop/build_atlas.py` がHTMLを生成し、`atlas-live.js` は状態スナップショットから表示を合成します。HTMLの描画座標はデザイン基準1936×1168のまま、PNGは設定したAtlas実寸へ縮小/拡大してからA2データセルを描きます。

実情報の表示では、最大震度1以上の地震情報と有効な緊急地震速報を表示します。津波マップと津波線は津波警報または大津波警報がある場合だけ表示し、注意報のみの場合は隠します。上部テロップでは注意報の種類と対象地域を表示し、高さ不明の場合は予想高さの詳細行を描きません。

津波の同一イベントで前号よりレベルが下がった予報区は、一覧、変更、津波観測、各地域の詳細の順に表示します。変更は旧レベルと新レベルの組ごとに、見出しと区域名の2行で表示します。

上部テロップでは、津波を先頭の1ブロックに置き、その下に地震を最大3ブロックまで並べます。各ブロックは最大2行です。地震は表示対象になった順に並び、4件目以降は空きを待ちます。各地震は概要、震度別地域一覧、長周期地震動の順に2周します。続報を受け取った地震は、次のページ境界から最新の全ページを表示し直します。縦見出しは先頭の地震に対応します。津波は有効なフレームがある間は表示を続け、更新時は可能な範囲でページ位置を維持します。

全ブロックは同時にページを進めます。表示時間はページを表示するときに本文、ルビ、地点数、地点と値の組数から求め、5〜12秒の範囲で0.5秒単位にします。本文の文字数からは空白や区切り記号を除き、時刻や小数の表記に含まれる記号は数えます。警報級EEWのボックスをイベントごとに初めて表示したときは、そのページの締切を2秒延長します。延長後の上限は14秒です。表示内容の更新とブロックの詰め直しはページ境界で行います。

地図右側の大津波警報・津波警報の表は、予報区を6件ずつ7.5秒ごとに2周表示します。新しい続報があると最初から表示します。EEW・津波の取消イベントはA2 wireへ送り、津波の解除通知は保持期間中に上部テロップで表示します。

## 受信XML電文のアーカイブ

`tools/atlas_ingest.js` は `POST /jma` で受け取ったXMLを、パース結果（受理・filtered・却下）にかかわらず受信バイトのまま保存する（`lib/jmaXmlArchive.js`）。保存対象はサーバーが表示処理のために受信している種別（フィードの表示対象種別と Axis リレー）だけで、アーカイブのために追加の種別は取得しない。保存先は既定で state ファイルと同じディレクトリの `jma-xml/` で、`--xml-archive-dir` で変更できる。ファイル名は受信時刻（UTC・ミリ秒）と本文のSHA-256だけで構成し、同一内容は1件だけ残す。合計が上限（既定500MB。対象種別の平常時実測 約0.083MB/日で約10年分＋大規模イベント年の余裕）を超えたら最古から削除する。保存は有界の非同期キューで直列化し、取り込み応答を待たせない。保存先ファイルシステムの空きが下限（既定1GB、`--xml-archive-min-free-bytes`）を割ると、状態ファイルの書き込みを守るため保存を打ち切る。欠落は理由別にログへ計数する。

リポジトリ内の `jma-xml-corpus/` は実装・検証用の静的な参照セットで、この自動アーカイブとは別管理である。
