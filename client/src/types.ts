/**
 * client 共有ドメイン型 (#330 TS 移行で導入)
 *
 * server の API 応答形に対応する。全列を網羅するのではなく「client が実際に
 * 消費するフィールド」を型に載せる方針。未知のフィールドが必要になったら
 * ここに optional で追加する (index signature で逃げない)。
 */

export type UserRole = 'admin' | 'user' | 'guest';

export interface User {
  id: string;
  login_id: string;
  display_name: string;
  avatar_url: string | null;
  status_message?: string | null;
  role: UserRole;
  is_active?: boolean;
  is_bot?: boolean;
  /** 社外の窓口 (2026-11-13、docs/02 users.is_external_contact)。管理者の利用者一覧で返る */
  is_external_contact?: boolean;
  /** メッセージの通知で音を鳴らす (アカウントごと、2026-10-08) */
  notification_sound?: boolean;
  /** 次のログインでパスワードの変更を求める (2026-10-29、docs/02)。立っている間は ForcePasswordChange だけを出す */
  must_change_password?: boolean;
  created_at?: string;
}

export type RoomType = 'group' | 'direct';

export interface Room {
  id: string;
  type: RoomType;
  name: string | null;
  icon_url?: string | null;
  created_by?: string;
  partner_id?: string;
  partner_display_name?: string | null;
  partner_avatar_url?: string | null;
  member_count?: number;
  unread_count?: number;
  /** 社外の窓口の口座が作り、いまもメンバーにいる (2026-11-13・11-14、docs/02 users.is_external_contact)。タブ「お客様」に入り、ほかのタブには出さない */
  has_external_contact?: boolean;
  /** ゲスト (role=guest) がメンバーにいる。タブ「お客様」に入る (ほかのタブにも出す) */
  has_guest?: boolean;
  last_message?: string | null;
  /** RoomList のプレビューが消費する実応答フィールド */
  last_message_content?: string | null;
  last_message_type?: string | null;
  last_message_at?: string | null;
  message_edit_policy?: 'none' | 'sender' | 'member';
  allow_member_transcription_edit?: boolean;
  /** #405 Realtime 音声会話モードを開けるルームか (docs/08 §12)。既定 false */
  voice_conversation_enabled?: boolean;
  /**
   * #405 → ★ #418 で意味を「**既定で外れている道具を戻す**」に読み替えた (docs/08 §12.17)。
   * 列名はそのまま (既存データが no-op になるので移行が要らない)
   */
  voice_conversation_tools?: string[];
  /** #418 会話モードで**外す**道具。既定は空 = 何もしなければ 1 つも外れない */
  voice_conversation_denied_tools?: string[];
  app_urls?: AppUrl[];
  is_announcement?: boolean;
  /** #463 自分がこのルームの通知を鳴らさないにしているか (GET /rooms/:id が自分の分だけ返す) */
  push_muted?: boolean;
  /** #655 自分の一覧から隠している (GET /rooms が自分の分だけ返す)。隠した後に新しい投稿があれば false (自動で戻る) */
  is_hidden?: boolean;
  /** #463 機械 (is_bot) の投稿でも通知を鳴らすか (ルームの管理者が選ぶ、既定 false) */
  push_machine_posts?: boolean;
  /** ★ 12-22 LH の「外に出さない」の札 (docs/18 §4.9、migration 058)。true の部屋はアシスタントが手元の AI だけで答える。付け外しはシステム管理者だけ */
  ai_local_only?: boolean;
  my_role?: string;
}

export interface RoomMember extends User {
  /** server の members 応答は user_id を必ず持つ (rooms.mts の SELECT rm.user_id) */
  user_id: string;
  room_role?: string;
  joined_at?: string;
}

/** ルームに紐づく外部アプリ URL (useAppPanel / ChatRoom が消費) */
export interface AppUrl {
  url: string;
  title?: string;
  auto_open?: boolean;
  wake_lock?: boolean;
  /** #607 開くときに Tealus の通行証を添える (docs/11) */
  pass?: boolean;
  ratio?: number;
}

export type MessageType = 'text' | 'image' | 'video' | 'file' | 'voice' | 'system' | 'stamp' | 'form';

// #336 汎用フォーム primitive。content 内の ```tealus-form fence に埋め込む schema。
export interface FormRadioOption {
  value: string;
  label: string;
  /** true なら選択時に補足 text 欄を出す */
  allow_text?: boolean;
  /** 補足欄のラベル (既定「補足」) */
  text_label?: string;
}
/** 問いが指す「どの投稿の何秒目か」(12-12、utils/formSource)。at は秒か "m:ss" */
export interface FormFieldSource { message_id: string; at?: number | string }
export type FormField =
  | { id: string; type: 'radio'; label: string; required?: boolean; options: FormRadioOption[]; source?: FormFieldSource }
  | { id: string; type: 'text'; label: string; required?: boolean; multiline?: boolean; placeholder?: string; source?: FormFieldSource };
export interface FormSchema {
  version: 1;
  title: string;
  intro?: string;
  /** 回答時に本文先頭へ付ける mention。例 "@cc-organon"。省略なら誰も起動しない */
  reply_mention?: string;
  /** 送信ボタン文言 (既定「回答する」) */
  submit_label?: string;
  fields: FormField[];
}

export interface Transcription {
  status: 'pending' | 'processing' | 'transcribing' | 'formatting' | 'done' | 'error';
  raw_text?: string | null;
  formatted_text?: string | null;
  version?: number;
  edited_by?: string | null;
}

export interface MediaItem {
  id: string;
  url?: string;
  /** server 実応答は file_path / thumbnail_path (gallery / bubble 系が消費) */
  file_path?: string;
  thumbnail_path?: string | null;
  mime_type: string;
  file_name?: string | null;
  file_size?: string | number | null;
  thumbnail_url?: string | null;
}

export interface Reaction {
  emoji: string;
  count: number;
  users?: Array<{ id: string; display_name: string }>;
  reacted?: boolean;
  /** server は me という名でも返す (MessageBubble が消費) */
  me?: boolean;
  /** #488 リアルタイムの知らせは誰が付けたかで届く (me は各端末が utils/reactionMe で決める) */
  user_ids?: string[];
}

/**
 * 投稿に付いたタグ。本体はどの道でも tags の行 (id) で返す — GET /messages/:id/tags・付けたときの { tag }・
 * 知らせ message:tags・一覧の m.tags (messageAttachments の attachTags)。tag_id という欄は無い (改善ループ 118 で型を実物に合わせた)
 */
export interface MessageTag {
  id: string;
  name: string;
  is_todo?: boolean;
  is_done?: boolean | null;
  priority?: number | null;
}

export interface QuotedMessage {
  id: string;
  content: string | null;
  type: string;
  sender_id: string;
  sender_display_name: string;
  room_name?: string | null;
  is_deleted?: boolean;
}

export interface Message {
  id: string;
  room_id: string;
  sender_id: string;
  content: string | null;
  type: MessageType | string;
  created_at: string;
  updated_at?: string;
  is_deleted?: boolean;
  is_edited?: boolean;
  is_published?: boolean;
  reply_to?: string | null;
  forwarded_from?: string | null;
  sender_display_name?: string;
  sender_avatar_url?: string | null;
  media?: MediaItem[];
  reactions?: Reaction[];
  read_count?: number;
  transcription?: Transcription | null;
  reply_to_message?: QuotedMessage | null;
  forwarded_from_message?: QuotedMessage | null;
  tags?: MessageTag[];
  link_previews?: LinkPreview[];
  /** socket 'link:preview' event で注入される単数形 (messageStore / MessageBubble が消費) */
  link_preview?: LinkPreview | null;
  /** お知らせ API (#announcements) */
  is_unread?: boolean;
  /** 検索結果で付与される (SearchPage が消費) */
  room_name?: string | null;
  tag_id?: string;
  is_done?: boolean | null;
  priority?: number | null;
  /** type='stamp' の展開済みスタンプ (MessageBubble が消費) */
  stamp?: { file_path: string; label?: string | null } | null;
}

export interface LinkPreview {
  url: string;
  title?: string | null;
  description?: string | null;
  image_url?: string | null;
}

export interface Tag {
  id: string;
  name: string;
  is_todo: boolean;
  room_id?: string;
  usage_count?: number;
  total_usage?: number;
  /** 作った人 (#496 消せるかの判断に使う。部屋を作ったときの「TODO」は部屋を作った人) */
  created_by?: string | null;
}

export interface Stamp {
  id: string;
  pack_id: string;
  image_url?: string;
  file_path?: string;
  label?: string | null;
}

export interface StampPack {
  id: string;
  name: string;
  created_by?: string;
  thumbnail_path?: string | null;
  stamps?: Stamp[];
}

export interface PortalLink {
  id: string;
  title: string;
  url: string;
  icon?: string | null;
  sort_order?: number;
  is_active?: boolean;
  /** #607 開くときに Tealus の通行証を添える (docs/11 §5.4) */
  pass?: boolean;
}

export interface Webhook {
  id: string;
  url: string;
  events: string[];
  room_id?: string | null;
  room_name?: string | null;
  secret?: string | null;
  is_active?: boolean;
}

export interface DictionaryTerm {
  id: string;
  term: string;
  reading: string | null;
  category?: string | null;
  source?: string;
  status?: string;
  description?: string | null;
  alias_count?: number;
}

/**
 * 辞書の別名の一覧の 1 行 (GET /api/admin/dictionary/aliases、server dictionaryRepo の AliasReviewRow)。
 * ★ id でなく alias_id、occurrence_count でなく count で返る (改善ループ 124 で実物に合わせた。本体の dictionaryAdmin.test が形を固定)
 */
export interface DictionaryAlias {
  alias_id: string;
  alias: string;
  source: 'organon' | 'manual' | 'auto';
  status: string;
  count: number;
  updated_at: string;
  term_id: string;
  term: string;
  category: string;
  reading: string | null;
}

export interface ClientConfig {
  realtime_voice_available?: boolean;
  [key: string]: unknown;
}

/**
 * タスク一覧の 1 件 (docs/16、#661。GET /api/tasks の行、server taskRepo の TaskRow)。
 * 一覧は人のもの・部屋は括り (room_id NULL = 部屋なし)・済みにするのは人 (ai_suggests_done は AI の印)
 */
/** 'held' = 保留 (051、docs/16 §8-7)。部屋の中のいちばん最後・残りの数に入れない */
export type TaskSection = 'decide' | 'do' | 'waiting' | 'later' | 'held';
export type TaskStatus = 'open' | 'done';
export interface Task {
  id: string;
  owner_id: string;
  /** 会社全体の通し番号 (049)。済みにしても・持ち主が変わっても変わらない。番号で指示するため */
  number: number;
  room_id: string | null;
  room_name: string | null;
  /** 元の投稿 (1 件目) のある部屋。「元の会話」はここへ飛ぶ (タスクの部屋と違うことがある。改善ループ 138) */
  source_room_id?: string | null;
  source_room_name?: string | null;
  title: string;
  note: string | null;
  section: TaskSection;
  status: TaskStatus;
  source_message_ids: string[];
  ai_suggests_done: boolean;
  created_by: string | null;
  done_at: string | null;
  done_by: string | null;
  sort_order: number;
  /** 期限 (050、日付だけ 'YYYY-MM-DD')。null = 期限なし。期限切れ・今日までは utils/taskDue.ts */
  due_date: string | null;
  /** 保留にした時刻 (051)。区分が held のときだけ入る (前の本体は返さない) */
  held_at?: string | null;
  /** 部屋の人に共有する (052、docs/16 §7.1)。前の本体は返さない */
  shared?: boolean;
  /** 共有されたもの (/tasks/shared) だけ: 持ち主の表示名 */
  owner_name?: string | null;
  created_at: string;
  updated_at: string;
}
