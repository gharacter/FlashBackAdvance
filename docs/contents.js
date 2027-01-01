// SWF Player - ゲーム登録ファイル（単一ファイル・追加・編集はこの1ファイル）
// 権利: この登録データ・src/・assets/・thumbs/ のゲームコンテンツは
//       © Gharacter Junktion（無許諾）。プレイヤー本体は MIT（LICENSE 参照）。
//
// GAMES 配列に 1行1ゲームで書きます（各行の末尾カンマは残すこと）。
//   swf : src/<swf>.json の名前（拡張子なし。thumbs/<swf>.png も同名）
//   name: ホーム/メニューに表示する名前（省略時は swf をそのまま表示）
//         json/thumbs/urls/hash のキーは swf のまま、name は表示専用。
//   pal : アイコンのグラデーション2色（省略時は swf 名から自動生成）
// 追加例:  {swf:'mygame', name:'マイゲーム'},   ← GAMES配列の末尾に1行足す（各行カンマ付き）
//
// display names (author's site titles): keys stay the ids used by
// json/thumbs/urls/hash; these are shown to the user instead.
// newly registered games get a stable pair derived from the name — pal stays
// a hand-picked override instead of a list every conversion has to edit.
const GAMES=[
  {swf:'drop',name:'GoGo！たまつゆくん',pal:['#ff6b6b','#c0392b']},
  {swf:'lines',name:'剣と魔法と幻想と…。',pal:['#4ecdc4','#11998e']},
  {swf:'gotchat',name:'ごちゃっと！',pal:['#a78bfa','#7c3aed']},
  {swf:'mindreinforce',name:'マインドレインフォース',pal:['#f6c453','#e67e22']},
  {swf:'metro',name:'東京×ト○',pal:['#5dade2','#2471a3']},
  {swf:'munou',name:'むのう',pal:['#95a5a6','#566573']},
  {swf:'gj21',name:'GJ_TEST',pal:['#ff8fab','#e84393']},
  {swf:'bj',name:'ぶらじゃ'},
  {swf:'box',name:'箱庭娘'},
  {swf:'catakana',name:'カタカナ'},
  {swf:'catalina',name:'カタリナ'},
  {swf:'customheartbeat',name:'カスタムハートビート'},
  {swf:'dot',name:'myDots - まいどっ -'},
  {swf:'gj_logo2',name:'gj_logo2'},
  {swf:'gj_logo3',name:'gj_logo3'},
  {swf:'heisei',name:'あれ？いま平成何年だっけ'},
  {swf:'heisei121',name:'あれ？いま平成何年だっけ(旧:ストーリー付)'},
  {swf:'heisei2008',name:'お正月ABC'},
  {swf:'mel-act',name:'mel-act'},
  {swf:'mel-menu',name:'mel-menu'},
  {swf:'printing',name:'なうぷりんてぃんぐ'},
  {swf:'printing_xmas',name:'ぷりんてぃんぐくりすます'},
  {swf:'refer0_12',name:'refer_errand(リファづかい)'},
  {swf:'thrust',name:'そこでボケて！(仮)'},
  {swf:'wrain',name:'雨の日'},
  {swf:'ymh',name:'よしよし摩擦アワー'},
  {swf:'sot',name:'スーパーお散歩タイム!!!'},
];

// ── 以下は自動導出（編集不要）──
const SWFS=GAMES.map(g=>g.swf);
const NAMES=Object.fromEntries(GAMES.map(g=>[g.swf,g.name||g.swf]));
const PAL=Object.fromEntries(GAMES.filter(g=>g.pal).map(g=>[g.swf,g.pal]));
