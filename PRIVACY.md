# ABEMAコメント分析（非公式）プライバシーポリシー

[English version below](#abema-comment-analyzer-unofficial-privacy-policy)

制定日：2026年12月21日  
対象：バージョン 0.13.4 以降  
運営者：yamada1221  
お問い合わせ：yao0rz800@gmail.com

## 1. この拡張機能について

ABEMAコメント分析（非公式）（以下「本拡張機能」）は、ABEMA（abema.tv）の視聴ページで受信したコメントを、利用者自身のChrome内に記録し、検索・分析・ミュートするための拡張機能です。ABEMAの公式製品ではなく、ABEMAとは提携していません。映像・音声を録画・保存する機能はありません。

## 2. 取り扱う情報

1. 利用者がコメント記録をONにした場合：視聴ページで表示・受信したコメントの本文、投稿者ID、コメントID、投稿・取得日時、ページのURLとタイトル。
2. 利用者が入力・設定した情報：投稿者タグ、ミュート対象、NGワード、除外ユーザー、学習用に指定したコメント、分析期間、指定番組の自動記録の設定（番組名・URL・曜日・時刻）、開発者の動作確認用に学習型ミュートの上限を上げる設定。
3. 動作のための情報：記録の状態、学習型ミュートの学習データ、自動ミュートの判定履歴、通信経由のコメント取得の診断情報（通信先のホスト名、経路の種類、件数、時刻）。診断情報には、コメント本文、認証情報、URLのクエリ文字列は含めません。

コメント本文や投稿者IDには、個人に関する情報が含まれる場合があります。

## 3. 情報を取り扱う時期

コメント記録はインストール直後はOFFです。利用者が記録を開始した後に保存します。記録がOFFでも、以前にミュート対象を登録している場合は、対象の投稿を画面上で隠すために表示中のコメントを端末内で一時的に読み取ります。このとき履歴としては保存しません。指定番組の自動記録は初期状態で無効で、利用者が有効にした場合だけ、設定した時刻にABEMAのタブを開いて記録します。

## 4. 利用目的

取り扱う情報は、コメントの記録・検索・集計・リプレイ、投稿者タグ、ミュート、学習型ミュート、指定番組の自動記録、データの書き出しと引継ぎという、本拡張機能の機能を提供するためだけに使います。

## 5. 保存場所と送信

情報は利用者のChrome内（拡張機能のIndexedDB、chrome.storage.local、chrome.storage.session）にだけ保存します。本拡張機能は、運営者のサーバーや第三者に情報を送信しません。広告、利用状況の計測、解析のための通信もありません。学習型ミュートの計算も端末内で行います。運営者は利用者の端末に保存された情報を見ることができません。

ABEMAのページ自体が行う通信は、ABEMAのサービスとして行われるもので、本拡張機能は追加の通信を行いません。ABEMAでの情報の扱いはABEMAの案内をご確認ください。

## 6. 第三者への提供

運営者は情報を受け取らないため、第三者に提供・販売しません。広告への利用、データブローカー等への提供、信用力の判断や融資のための利用も行いません。  

## 7. Chromeウェブストアのユーザーデータポリシーへの準拠

本拡張機能による情報の利用は、Limited Use の要件を含む Chrome Web Store User Data Policy に従います。

## 8. 保存期間と削除

コメント履歴は期限や件数で自動削除しません。ポップアップの「コメント履歴を削除」で、保存済みのコメントを削除できます（元に戻せません）。この操作では、タグ、ミュート、学習データ、設定は残ります。Chromeから本拡張機能を削除すると、通常は本拡張機能が端末内に保存した情報もすべて削除されます。

## 9. 書き出したファイル

利用者の操作で、JSON／CSVや引継ぎファイルを書き出せます。ファイルにはコメント本文や投稿者IDが含まれます。本拡張機能の履歴を削除しても書き出したファイルは残るため、利用者自身で管理してください。

## 10. 安全管理

保存した情報は、本拡張機能では暗号化していません。同じ端末を使う人が読める場合があるため、端末の画面ロック等をご利用ください。

## 11. 使用する権限

storage（設定等の保存）、unlimitedStorage（長期間のコメント履歴の保存）、alarms（自動記録の時刻の確認と保存の再試行）、https://abema.tv/* へのアクセス（コメントの読み取り、ミュート表示、コメント欄の操作、自動記録用のタブ操作）を使います。他のサイトにはアクセスしません。

## 12. 開発の支援について

本拡張機能は無料で、有料の機能はありません。GitHub Sponsorsを通じた任意の支援はGitHub上で行われ、支援者の情報や支払いの扱いはGitHubの規約とプライバシーポリシーに従います。本拡張機能自体は、支援に関する情報を扱いません。

## 13. 改定

情報の扱いを変更する場合は、本ポリシーを改定し、変更内容を本拡張機能の画面または配布ページでお知らせします。

## 14. お問い合わせ

yao0rz800@gmail.com

---

# ABEMA Comment Analyzer (Unofficial) Privacy Policy

Effective date: December 21, 2026  
Applies to version 0.13.4 and later  
Operator: yamada1221  
Contact: yao0rz800@gmail.com

## 1. About this extension

ABEMA Comment Analyzer (Unofficial) (“the extension”) records comments received on ABEMA (abema.tv) viewing pages inside the user’s own Chrome, and lets the user search, analyze and mute them. It is not an official ABEMA product and is not affiliated with ABEMA. It does not record or save video or audio.

## 2. Information handled

1. When the user turns recording on: comment text, poster ID, comment ID, post and capture times, and the page URL and title of comments shown or received on the viewing page.
2. Information the user enters: poster tags, mute list, NG words, excluded users, comments picked for learning, analysis period, scheduled-recording settings (program name, URL, days, times), and a setting for the developer’s own testing that raises the learning-mute limit.
3. Information needed to operate: recording state, learning-mute data, the auto-mute log, and diagnostics for network-based comment capture (host name, route type, counts, times). Diagnostics never include comment text, authentication data or URL query strings.

Comment text and poster IDs may contain information about individuals.

## 3. When information is handled

Recording is off right after installation, and comments are saved only after the user starts recording. If the user registered muted posters earlier, the extension temporarily reads comments on screen to hide them, even when recording is off; these are not saved to the history. Scheduled recording is off by default and, only when the user turns it on, opens an ABEMA tab at the set times to record.

## 4. How information is used

Information is used only to provide the extension’s features: recording, searching, counting and replaying comments, poster tags, mute, learning mute, scheduled recording, and export and transfer of data.

## 5. Where information is stored, and transmission

Information is stored only in the user’s own Chrome (the extension’s IndexedDB, chrome.storage.local and chrome.storage.session). The extension does not send any information to the operator’s servers or to third parties, and it makes no advertising, analytics or usage-tracking requests. Learning-mute calculations also run on the device. The operator cannot see information stored on the user’s device.

Network traffic made by the ABEMA page itself is part of ABEMA’s service; the extension makes no additional requests. See ABEMA’s own notices for how ABEMA handles information.

## 6. Sharing with third parties

The operator does not receive the information, and does not share or sell it. It is not used for advertising, transferred to data brokers, or used to determine creditworthiness or for lending.

## 7. Chrome Web Store User Data Policy

The use of information received by this extension will adhere to the Chrome Web Store User Data Policy, including the Limited Use requirements.

## 8. Retention and deletion

Comment history is not deleted automatically by age or count. The user can delete saved comments with “Delete comment history” in the popup (this cannot be undone); tags, mutes, learning data and settings remain. Removing the extension from Chrome normally deletes everything it stored on the device.

## 9. Exported files

The user can export JSON, CSV and transfer files. These files contain comment text and poster IDs. They remain after the history is deleted, so please manage them yourself.

## 10. Security

The extension does not encrypt stored information. Others who use the same device may be able to read it, so please use your device’s screen lock and similar protections.

## 11. Permissions

storage (saving settings), unlimitedStorage (long-term comment history), alarms (checking scheduled-recording times and retrying saves), and access to https://abema.tv/* (reading comments, hiding muted comments, opening the comment panel, and managing tabs for scheduled recording). The extension does not access other sites.

## 12. Supporting development

The extension is free and has no paid features. Optional support through GitHub Sponsors takes place on GitHub, and GitHub’s terms and privacy policy govern sponsors’ information and payments. The extension itself does not handle any information about support.

## 13. Changes

If the handling of information changes, this policy will be updated and the change announced in the extension or on its distribution page.

## 14. Contact

yao0rz800@gmail.com
