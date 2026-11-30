/* =========================================================
 * firebase-config.js — 送受信（📡 Firebase）の設定
 *   基地PCのブリーフィングソフトから送ったルートを受け取り、受信を基地PCに知らせる。
 *   値はブリーフィングソフトの config.js の firebase と同じにする。
 *   （apiKey は公開されても、データベースのルールで登録した端末しか読み書きできない）
 * ========================================================= */
window.RESCUE_NAV_CLOUD = {
  apiKey: "AIzaSyDRD5RbFrTJ6QBzJzJaIfnC8HjPiZCro8k",
  databaseURL: "https://kitakyushu-heli-briefing-default-rtdb.asia-southeast1.firebasedatabase.app",
  ttlMin: 60   // 送信の有効時間（分）。ブリーフィングソフトの cloudTtlMin と同じにする
};
