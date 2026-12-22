/**
 * A local, in-memory stand-in for the Telegram Bot API, for tests.
 *
 * Bot side: point a bot's Bot API base URL at this server and every call and
 * file download lands here. It answers like Telegram and keeps the state a
 * group bot works with: members and their status, profiles and photos,
 * messages (and which were deleted), invite links and pending join requests.
 *
 * Telegram side: tests drive it through /_fake/* (a user joins, asks to join,
 * leaves, posts text or a photo, presses a button, messages the bot). It sends
 * the webhook update Telegram would, with the registered secret token, and —
 * like Telegram — reports the bot's own restrictions back as chat_member
 * updates.
 *
 * More than one bot: the bot it starts with is the first; tests add others
 * (POST /_fake/bots). Each bot has its own webhook or update queue, and its
 * own membership and rights in each chat, and Telegram's rules about them
 * hold: a bot posts only where it is a member, edits and stops only its own
 * messages (in a channel, others' with can_edit_messages), pins only with the
 * right to, and learns of its own membership through my_chat_member. A
 * channel's messages come from the channel and reach bots as channel_post.
 * Tests can also make the next calls fail
 * (/_fake/failures), including a call that takes effect but never answers.
 *
 * Nothing here talks to Telegram.
 */
import { createOwnerModel, OwnerError } from "./owner.js";
import {
  cleanInput,
  findEntities,
  formatText,
  FormattingError,
  givenEntities,
  isEmptyText,
} from "./formatting.js";
import {
  checkHttpsLink,
  checkLink,
  linkUserId,
  previewUrl,
  takesLink,
  unparsableUrl,
  urlParts,
} from "./links.js";
import { imageSides, isPhoto } from "./images.js";
import {
  readRichMessage,
  RichMessageError,
  richMessageButtons,
  richMessageMedia,
  richMessageText,
  richTextString,
  UnsettledRichCase,
} from "./rich.js";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { domainToASCII } from "node:url";
import { getSystemErrorName } from "node:util";
import { unzipSync } from "node:zlib";
import { Deserializer, Serializer } from "node:v8";
import { AsyncLocalStorage } from "node:async_hooks";
import { createClock, createWaits, diagnostic } from "./test-controls.js";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
} from "node:crypto";

// Every field of ChatPermissions, as of Bot API 10.3.
const PERMISSION_KEYS = Object.freeze([
  "can_send_messages",
  "can_send_audios",
  "can_send_documents",
  "can_send_photos",
  "can_send_videos",
  "can_send_video_notes",
  "can_send_voice_notes",
  "can_send_polls",
  "can_send_other_messages",
  "can_add_web_page_previews",
  "can_react_to_messages",
  "can_change_info",
  "can_invite_users",
  "can_pin_messages",
  "can_manage_topics",
  "can_edit_tag",
]);
const MEDIA_PERMISSIONS = Object.freeze([
  "can_send_messages",
  "can_send_audios",
  "can_send_documents",
  "can_send_photos",
  "can_send_videos",
  "can_send_video_notes",
  "can_send_voice_notes",
]);
const ALL_PERMISSIONS = Object.freeze(
  Object.fromEntries(PERMISSION_KEYS.map((key) => [key, true])),
);
const giftTypes = (accepted) =>
  Object.freeze({
    unlimited_gifts: accepted,
    limited_gifts: accepted,
    unique_gifts: accepted,
    premium_subscription: accepted,
    gifts_from_channels: accepted,
  });
const NO_GIFTS = giftTypes(false);
const ALL_GIFTS = giftTypes(true);

/**
 * The accent color of a chat that chose none: its id, without a channel's or
 * supergroup's -100 prefix, modulo 7 (TDLib AccentColorId.h).
 */
function accentColor(id) {
  const bare = Math.abs(id);
  return (bare > 1_000_000_000_000 ? bare - 1_000_000_000_000 : bare) % 7;
}

/**
 * A ChatPermissions object as Telegram's Bot API server reads it
 * (get_chat_permissions): unspecified fields are false, except that
 * can_manage_topics and can_edit_tag follow can_pin_messages and
 * can_react_to_messages follows can_send_messages as passed; then, unless
 * use_independent_chat_permissions is set, the broader permissions imply the
 * narrower ones. Permissions that are given are read even when empty, and
 * each field must be a JSON true or false, checked in the order Telegram
 * reads them: the media ones only when one of them is given, else
 * can_send_media_messages.
 */
function normalizePermissions(input = {}, independent = false) {
  if (input === "") {
    throw new TelegramError(
      400,
      "Bad Request: can't parse permissions JSON object",
    );
  }
  if (!isObject(jsonParam(input, "permissions"))) {
    throw new TelegramError(400, "Bad Request: object expected as permissions");
  }
  const media = MEDIA_PERMISSIONS.slice(1);
  const unreadable = nonBoolean(input, [
    "can_send_messages",
    "can_send_polls",
    "can_send_other_messages",
    "can_add_web_page_previews",
    "can_change_info",
    "can_invite_users",
    "can_pin_messages",
    "can_manage_topics",
    ...(media.some((key) => key in input)
      ? media
      : ["can_send_media_messages"]),
    "can_edit_tag",
    "can_react_to_messages",
  ]);
  if (unreadable !== undefined) {
    throw new TelegramError(
      400,
      `Bad Request: can't parse chat permissions: Field "${unreadable}" must be of type Boolean`,
    );
  }
  const given = (key) => input[key] === true;
  const result = Object.fromEntries(
    PERMISSION_KEYS.map((key) => [key, given(key)]),
  );
  if (!("can_manage_topics" in input)) {
    result.can_manage_topics = result.can_pin_messages;
  }
  if (!("can_edit_tag" in input)) result.can_edit_tag = result.can_pin_messages;
  if (!("can_react_to_messages" in input)) {
    result.can_react_to_messages = result.can_send_messages;
  }
  if (!isTrue(independent)) {
    if (result.can_send_other_messages || result.can_add_web_page_previews) {
      for (const key of MEDIA_PERMISSIONS) result[key] = true;
    }
    if (result.can_send_polls) result.can_send_messages = true;
  }
  return result;
}
// How long a webhook connection may stay silent before Telegram closes it and
// tries the update again (telegram-bot-api WebhookActor creates its
// HttpOutboundConnection with a 60-second idle timeout).
const WEBHOOK_TIMEOUT_MS = 60_000;
// Every update type allowed_updates may name, in the order getWebhookInfo
// lists them (telegram-bot-api Client::UpdateType). custom_event and
// custom_query are internal to Telegram and never listed.
const UPDATE_TYPES = Object.freeze([
  "message",
  "edited_message",
  "channel_post",
  "edited_channel_post",
  "inline_query",
  "chosen_inline_result",
  "callback_query",
  "custom_event",
  "custom_query",
  "shipping_query",
  "pre_checkout_query",
  "poll",
  "poll_answer",
  "my_chat_member",
  "chat_member",
  "chat_join_request",
  "chat_boost",
  "removed_chat_boost",
  "message_reaction",
  "message_reaction_count",
  "business_connection",
  "business_message",
  "edited_business_message",
  "deleted_business_messages",
  "purchased_paid_media",
  "managed_bot",
  "guest_message",
  "subscription",
  "stopped_message_generation",
]);
// Sent only to a bot that asks for them in allowed_updates.
const DEFAULT_EXCLUDED_UPDATES = Object.freeze([
  "chat_member",
  "message_reaction",
  "message_reaction_count",
]);
// What Telegram records as a webhook's last error when the connection fails:
// the system's error text (td::Status::public_message is strerror on Linux).
const CONNECTION_ERRORS = Object.freeze({
  ECONNREFUSED: "Connection refused",
  ECONNRESET: "Connection reset by peer",
  ETIMEDOUT: "Connection timed out",
  EHOSTUNREACH: "No route to host",
  ENETUNREACH: "Network is unreachable",
  EPIPE: "Broken pipe",
});
// Why a webhook's host name did not resolve, as glibc's gai_strerror says it
// (td IPAddress::init_host_port: "Failed to resolve host: " + gai_strerror).
// Any other code is EAI_SYSTEM, which libuv reports as the system error.
const RESOLVE_ERRORS = Object.freeze({
  EAI_NONAME: "Name or service not known",
  EAI_NODATA: "No address associated with hostname",
  EAI_AGAIN: "Temporary failure in name resolution",
  EAI_FAIL: "Non-recoverable failure in name resolution",
  EAI_MEMORY: "Memory allocation failure",
});
// How long after a callback query a bot that is not an administrator may send
// the user an ephemeral message.
// https://core.telegram.org/bots/api#ephemeral-messages-and-commands
const EPHEMERAL_REPLY_MS = 15_000;
const OBJECT_PARAMS = new Set([
  "allowed_updates",
  "permissions",
  "reply_markup",
  "message_ids",
  "link_preview_options",
  "reply_parameters",
  "commands",
  "media",
  "scope",
  "ephemeral_message_parameters",
  "options",
  "correct_option_ids",
  "explanation_entities",
  "entities",
  "caption_entities",
  "reaction",
  "rich_message",
  "added_user_ids",
  "menu_button",
  "rights",
]);
// The colors of a topic's icon
// (https://core.telegram.org/bots/api#createforumtopic).
const TOPIC_COLORS = new Set([
  0x6fb9f0, 0xffd67e, 0xcb86db, 0x8eee98, 0xff93b2, 0xfb6f5f,
]);
const TOPIC_COLOR = 0x6fb9f0;
// The texts a bot sets about itself, one per language, and their longest
// lengths (https://core.telegram.org/bots/api#setmyname and after).
const BOT_TEXTS = Object.freeze({
  name: { method: "setMyName", max: 64 },
  description: { method: "setMyDescription", max: 512 },
  short_description: { method: "setMyShortDescription", max: 120 },
});
// The bot settings of setMySettings this server has in one state only.
const FIXED_SETTINGS = Object.freeze({
  supports_inline_queries: false,
  needs_inline_query_location: false,
  can_connect_to_business: true,
  supports_guest_queries: false,
  can_communicate_with_bots: false,
});
// How long a message draft stays on the user's screen
// (https://core.telegram.org/bots/api#sendmessagedraft).
const DRAFT_MS = 30_000;

// The administrator rights promoteChatMember sets, in the order Telegram's
// Bot API server writes them (json_store_administrator_rights).
const ADMIN_RIGHTS = Object.freeze([
  "can_manage_chat",
  "can_change_info",
  "can_post_messages",
  "can_edit_messages",
  "can_delete_messages",
  "can_invite_users",
  "can_restrict_members",
  "can_pin_messages",
  "can_manage_topics",
  "can_promote_members",
  "can_manage_video_chats",
  "can_post_stories",
  "can_edit_stories",
  "can_delete_stories",
  "can_manage_direct_messages",
  "can_manage_tags",
  "can_send_welcome_messages",
  "is_anonymous",
]);
// Rights an administrator object has only in some kinds of chat.
const CHANNEL_ONLY_RIGHTS = Object.freeze([
  "can_post_messages",
  "can_edit_messages",
  "can_manage_direct_messages",
]);
const GROUP_ONLY_RIGHTS = Object.freeze([
  "can_pin_messages",
  "can_manage_tags",
]);
// What an administrator the owner appointed may do unless told otherwise.
const OWNER_ADMIN_RIGHTS = Object.freeze({
  can_manage_chat: true,
  can_change_info: true,
  can_post_messages: true,
  can_edit_messages: true,
  can_delete_messages: true,
  can_invite_users: true,
  can_restrict_members: true,
  can_pin_messages: true,
});
// A basic group's administrators all have the same rights: Telegram keeps only
// whether someone is one (messages.editChatAdmin), and TDLib reads each with
// these (DialogParticipant.cpp GroupAdministrator).
const BASIC_GROUP_ADMIN_RIGHTS = Object.freeze({
  can_manage_chat: true,
  can_change_info: true,
  can_delete_messages: true,
  can_invite_users: true,
  can_restrict_members: true,
  can_pin_messages: true,
  can_manage_video_chats: true,
  can_manage_tags: true,
  can_send_welcome_messages: true,
});

// The users the Bot API writes as `from` of a message sent on behalf of a
// chat in a group: the group itself (an anonymous administrator) or a channel
// (Client.cpp, from TDLib's group_anonymous_bot_user_id and
// channel_bot_user_id options; TDLib UserManager.cpp names them). UNVERIFIED:
// what a bot's call naming one answers, such as banChatMember on such a
// post's from; here they are unknown users ("user not found").
const GROUP_ANONYMOUS_BOT = Object.freeze({
  id: 1087968824,
  is_bot: true,
  first_name: "Group",
  username: "GroupAnonymousBot",
});
const CHANNEL_BOT = Object.freeze({
  id: 136817688,
  is_bot: true,
  first_name: "Channel",
  username: "Channel_Bot",
});
// The entity types a member's message keeps from those the test gives,
// though Telegram finds them itself. A user's app sends Telegram only the
// entities the user made (TDLib get_input_message_entities), and Telegram's
// server marks phone numbers and bank card numbers by rules it does not
// publish (TDLib's find_entities leaves phone numbers a TODO), so this server
// finds neither and takes them from the test.
const MEMBER_FOUND_ENTITIES = new Set(["phone_number", "bank_card_number"]);

const CHAT_ACTIONS = new Set([
  "typing",
  "upload_photo",
  "record_video",
  "upload_video",
  "record_voice",
  "upload_voice",
  "upload_document",
  "choose_sticker",
  "find_location",
  "record_video_note",
  "upload_video_note",
]);

// sendDice emoji and the highest value each can roll.
const DICE = Object.freeze({
  "🎲": 6,
  "🎯": 6,
  "🎳": 6,
  "🏀": 5,
  "⚽": 5,
  "🎰": 64,
});

// The emoji a bot may react with: ReactionTypeEmoji's list, Bot API 10.3.
const REACTION_EMOJI = new Set(
  "❤ 👍 👎 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🤮 💩 🙏 👌 🕊 🤡 🥱 🥴 😍 🐳 ❤‍🔥 🌚 🌭 💯 🤣 ⚡ 🍌 🏆 💔 🤨 😐 🍓 🍾 💋 🖕 😈 😴 😭 🤓 👻 👨‍💻 👀 🎃 🙈 😇 😨 🤝 ✍ 🤗 🫡 🎅 🎄 ☃ 💅 🤪 🗿 🆒 💘 🙉 🦄 😘 💊 🙊 😎 👾 🤷‍♂ 🤷 🤷‍♀ 😡".split(
    " ",
  ),
);

// What a member can post besides text and photos: the permission it needs,
// the file's extension, and whether it takes a caption.
const MEMBER_MEDIA = Object.freeze({
  video: { permission: "can_send_videos", ext: "mp4", caption: true },
  animation: {
    permission: "can_send_other_messages",
    ext: "mp4",
    caption: true,
  },
  sticker: { permission: "can_send_other_messages", ext: "webp" },
  voice: { permission: "can_send_voice_notes", ext: "ogg", caption: true },
  audio: { permission: "can_send_audios", ext: "mp3", caption: true },
  video_note: { permission: "can_send_video_notes", ext: "mp4" },
  document: { permission: "can_send_documents", ext: "bin", caption: true },
});

// The media editMessageMedia edits and replaces. A live photo also carries
// photo, and an animation document.
const MEDIA_KINDS = Object.freeze([
  "photo",
  "live_photo",
  "video",
  "animation",
  "audio",
  "document",
]);

// Each kind of file as TDLib has it (FileType.cpp): the name its errors
// print, and the directory it keeps the file in, where file_path starts
// (get_file_type_name). A chat photo is its ProfilePhoto.
const FILE_TYPES = Object.freeze({
  photo: { name: "Photo", directory: "photos" },
  chat_photo: { name: "ChatPhoto", directory: "profile_photos" },
  live_photo: { name: "LivePhotoVideo", directory: "photos" },
  video: { name: "Video", directory: "videos" },
  animation: { name: "Animation", directory: "animations" },
  document: { name: "Document", directory: "documents" },
  sticker: { name: "Sticker", directory: "stickers" },
  voice: { name: "VoiceNote", directory: "voice" },
  audio: { name: "Audio", directory: "music" },
  video_note: { name: "VideoNote", directory: "video_notes" },
});

// The kinds in TDLib's Photo class, each of which stands in only for itself;
// every other kind may stand in for any other (FileManager::check_input_file_id).
const PHOTO_KINDS = new Set(["photo", "chat_photo"]);

// The kind of file a rich message's media URL gives, by its extension
// (https://core.telegram.org/bots/api#rich-html-style, where the kinds and
// the files they are shown with are listed).
const RICH_MEDIA_EXTENSIONS = Object.freeze({
  __proto__: null,
  jpg: "photo",
  jpeg: "photo",
  png: "photo",
  webp: "photo",
  gif: "animation",
  mp4: "video",
  mov: "video",
  mp3: "audio",
  m4a: "audio",
  ogg: "voice",
  oga: "voice",
  opus: "voice",
  pdf: "document",
  zip: "document",
});

// The fields of a Bot API payload that hold a file_id, which differs per bot.
const FILE_ID_FIELDS = new Set(["file_id", "small_file_id", "big_file_id"]);

// The fields that give an inline keyboard button its action, in the order the
// Bot API server reads them (Client.cpp get_inline_keyboard_button_type): the
// first one set wins, and url and callback_data count only when non-empty.
const INLINE_BUTTON_ACTIONS = Object.freeze([
  "url",
  "callback_data",
  "callback_game",
  "pay",
  "switch_inline_query",
  "switch_inline_query_chosen_chat",
  "switch_inline_query_current_chat",
  "login_url",
  "web_app",
  "copy_text",
  "disabled",
]);

// The updates a channel's messages and their edits arrive as
// (https://core.telegram.org/bots/api#update).
const CHANNEL_UPDATES = Object.freeze({
  message: "channel_post",
  edited_message: "edited_channel_post",
});

// The field holding a message's content; a message with none of them is a
// service message. An animation also carries document, and a venue location,
// so they come first.
const CONTENT_FIELDS = Object.freeze([
  "text",
  "rich_message",
  "animation",
  "audio",
  "document",
  "photo",
  "sticker",
  "video",
  "video_note",
  "voice",
  "contact",
  "dice",
  "venue",
  "location",
  "poll",
]);
// Content that takes a caption (TDLib can_have_message_content_caption).
const CAPTIONED_CONTENT = Object.freeze([
  "photo",
  ...Object.keys(MEMBER_MEDIA).filter((type) => MEMBER_MEDIA[type].caption),
]);
// Content a bot can edit (TDLib is_editable_message_content), and what
// editMessageMedia can replace (can_edit_message_media).
const EDITABLE_CONTENT = Object.freeze([
  "text",
  "rich_message",
  ...CAPTIONED_CONTENT,
]);
const MEDIA_EDITABLE_CONTENT = Object.freeze([
  "text",
  "rich_message",
  "photo",
  "video",
  "animation",
  "audio",
  "document",
]);
// The entities a quote keeps (https://core.telegram.org/bots/api#textquote).
const QUOTE_ENTITIES = Object.freeze([
  "bold",
  "italic",
  "underline",
  "strikethrough",
  "spoiler",
  "custom_emoji",
  "date_time",
]);
// Telegram's longest quote (TDLib's message_reply_quote_length_max default).
const QUOTE_LENGTH_MAX = 1024;

/** The content field a message carries, or null for a service message. */
// The media a caption can stand above, and a spoiler can cover.
const SPOILER_KINDS = new Set(["photo", "live_photo", "video", "animation"]);

function contentType(message) {
  return CONTENT_FIELDS.find((field) => message[field] !== undefined) ?? null;
}

// Bot API 10.3 methods documented to return True on success, plus the older
// names (kickChatMember, setStickerSetThumb) Telegram still routes to them.
// unimplemented: "ok" answers true only for these.
const TRUE_METHODS = new Set(
  `logOut close setWebhook deleteWebhook sendMessageDraft sendChatAction
  setMessageReaction setUserEmojiStatus banChatMember kickChatMember
  unbanChatMember restrictChatMember promoteChatMember
  setChatAdministratorCustomTitle setChatMemberTag banChatSenderChat
  unbanChatSenderChat setChatPermissions approveChatJoinRequest
  declineChatJoinRequest answerChatJoinRequestQuery sendChatJoinRequestWebApp
  setChatPhoto deleteChatPhoto setChatTitle setChatDescription pinChatMessage
  unpinChatMessage unpinAllChatMessages leaveChat setChatStickerSet
  deleteChatStickerSet editForumTopic closeForumTopic reopenForumTopic
  deleteForumTopic unpinAllForumTopicMessages editGeneralForumTopic
  closeGeneralForumTopic reopenGeneralForumTopic hideGeneralForumTopic
  unhideGeneralForumTopic unpinAllGeneralForumTopicMessages answerCallbackQuery
  setManagedBotAccessSettings setMyCommands deleteMyCommands setMyName
  setMyDescription setMyShortDescription setMyProfilePhoto removeMyProfilePhoto
  setChatMenuButton setMyDefaultAdministratorRights sendGift
  giftPremiumSubscription verifyUser verifyChat removeUserVerification
  removeChatVerification readBusinessMessage deleteBusinessMessages
  setBusinessAccountName setBusinessAccountUsername setBusinessAccountBio
  setBusinessAccountProfilePhoto removeBusinessAccountProfilePhoto
  setBusinessAccountGiftSettings transferBusinessAccountStars
  convertGiftToStars upgradeGift transferGift deleteStory
  editEphemeralMessageText editEphemeralMessageMedia
  editEphemeralMessageCaption editEphemeralMessageReplyMarkup
  approveSuggestedPost declineSuggestedPost deleteMessage deleteMessages
  deleteEphemeralMessage deleteMessageReaction deleteAllMessageReactions
  createNewStickerSet addStickerToSet setStickerPositionInSet
  deleteStickerFromSet replaceStickerInSet setStickerEmojiList
  setStickerKeywords setStickerMaskPosition setStickerSetTitle
  setStickerSetThumbnail setStickerSetThumb setCustomEmojiStickerSetThumbnail
  deleteStickerSet sendRichMessageDraft answerInlineQuery answerShippingQuery
  answerPreCheckoutQuery refundStarPayment editUserStarSubscription
  setPassportDataErrors`
    .split(/\s+/)
    .map((name) => name.toLowerCase()),
);

class TelegramError extends Error {
  constructor(code, description, parameters = null) {
    super(description);
    this.code = code;
    // The Bot API's ResponseParameters, when Telegram sends any.
    this.parameters = parameters;
  }
}

/**
 * A boolean parameter as Client::to_bool reads it: "true", "yes" or "1", in
 * any case and around spaces.
 */
function isTrue(value) {
  return ["true", "yes", "1"].includes(String(value).trim().toLowerCase());
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * A JSON-serialized parameter, undefined when it is absent or empty. Text
 * that is not JSON is still a string here, which Telegram refuses with
 * "can't parse <name> JSON object".
 */
function jsonParam(value, name) {
  if (value === undefined || value === "") return undefined;
  if (typeof value === "string") {
    throw new TelegramError(
      400,
      `Bad Request: can't parse ${name} JSON object`,
    );
  }
  return value;
}

/** A successful Bot API answer that also carries Telegram's description. */
class Described {
  constructor(result, description) {
    this.result = result;
    this.description = description;
  }
}

/**
 * A webhook URL as Telegram's Bot API server reads it (td::parse_url, with
 * https when no scheme is given), or null when Telegram refuses it.
 */
function parseWebhookUrl(url) {
  const scheme = /^[^:/?#@[\]]*/.exec(url)[0];
  let rest = url;
  let secure = true;
  if (url.startsWith("://", scheme.length)) {
    if (!["http", "https"].includes(scheme.toLowerCase())) return null;
    secure = scheme.toLowerCase() === "https";
    rest = url.slice(scheme.length + 3);
  }
  const authority = /^[^/?#]*/.exec(rest)[0];
  let colon = authority.length - 1;
  while (colon > 0 && !":]@".includes(authority[colon])) colon -= 1;
  let port = 0;
  let userinfoHost = authority;
  if (colon > 0 && authority[colon] === ":") {
    const digits = authority.slice(colon + 1).replace(/^0+(?=.)/, "");
    port = /^\d{1,5}$/.test(digits) && Number(digits) > 0 ? Number(digits) : -1;
    userinfoHost = authority.slice(0, colon);
  }
  if (port < 0 || port > 65535) return null;
  const at = userinfoHost.lastIndexOf("@");
  const userinfo = at < 0 ? "" : userinfoHost.slice(0, at);
  const host = userinfoHost.slice(at + 1).toLowerCase();
  const ipv6 = host.startsWith("[") && host.endsWith("]");
  if (ipv6 && !/^[0-9a-f:.]+$/.test(host.slice(1, -1))) return null;
  if (ipv6 && !net.isIPv6(host.slice(1, -1))) return null;
  if (!host || host === ".") return null;
  // Characters RFC 3986 allows, percent-encoded bytes and plain UTF-8.
  const valid = (part, extra) =>
    /^(?:[A-Za-z0-9.\-_!$,~*'();&+=\u0080-\uffff]|%[0-9A-Fa-f]{2})*$/.test(
      extra ? part.replaceAll(":", "") : part,
    );
  if (!ipv6 && (!valid(host, false) || !valid(userinfo, true))) return null;
  // Control characters and spaces in the path are sent percent-encoded.
  const query = rest.slice(authority.length).replace(/[\t\n\v\f\r \0]+$/, "");
  const path = (query.startsWith("/") ? "" : "/") + query;
  const effectivePort = port || (secure ? 443 : 80);
  const asciiHost = ipv6 ? host : domainToASCII(host) || host;
  return {
    https: secure,
    userinfo,
    hostname: ipv6 ? host.slice(1, -1) : asciiHost,
    port: effectivePort,
    hostHeader:
      effectivePort === (secure ? 443 : 80)
        ? asciiHost
        : `${asciiHost}:${effectivePort}`,
    path: path.replace(
      /[\u0000-\u0020]/g,
      (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
    ),
  };
}

/**
 * The address Telegram's Bot API server sends a webhook's updates to: the
 * first IPv4 address its host name resolves to, else the first IPv6 one (td
 * IPAddress::init_host_port, which WebhookActor runs with prefer_ipv6 false).
 * Resolves with { address } or with { error }, the text Telegram gives.
 */
async function resolveWebhookHost(hostname) {
  try {
    const addresses = await lookup(hostname, { all: true });
    return {
      address: (addresses.find(({ family }) => family === 4) ?? addresses[0])
        .address,
    };
  } catch (error) {
    const code =
      Number.isInteger(error.errno) && error.errno < 0
        ? getSystemErrorName(error.errno)
        : error.code;
    return {
      error: `Failed to resolve host: ${RESOLVE_ERRORS[code] ?? "System error"}`,
    };
  }
}

/**
 * What Telegram records as a webhook's last error when a connection fails, or
 * null when it records none: a connection closed without an answer is only
 * retried (WebhookActor::handle, "Webhook connection closed").
 */
function connectionErrorText(error, socket) {
  // td SslStream: "SSL error " and each OpenSSL error in braces, as
  // ERR_error_string_n writes it. With peer verification on, a certificate
  // that does not verify fails OpenSSL's handshake.
  if (socket?.authorizationError) {
    return "SSL error {error:0A000086:SSL routines::certificate verify failed}";
  }
  const ssl = [
    ...String(error.message).matchAll(
      /error:([0-9A-F]{8}):([^:\n]*):[^:\n]*:([^:\n]*)/g,
    ),
  ];
  if (ssl.length) {
    return `SSL error ${ssl.map(([, code, library, reason]) => `{error:${code}:${library}::${reason}}`).join("")}`;
  }
  // A failed system call, in strerror's words.
  return (error.syscall && CONNECTION_ERRORS[error.code]) || null;
}

/**
 * An integer parameter as Telegram's Bot API server reads one: its leading
 * digits, the fallback when it is empty, kept within min and max.
 */
function clampedInteger(value, fallback, min, max) {
  const text = String(value ?? "");
  const number = text === "" ? fallback : Number(/^-?\d+/.exec(text)?.[0] ?? 0);
  return Math.min(max, Math.max(min, number));
}

/**
 * A number as td::to_double reads one through a C++ stream: the characters
 * that can make a decimal number (a sign, digits with one point, then an
 * exponent once there is a digit), which must make a whole one, else 0.
 */
function streamDouble(text) {
  const [mantissa] = /^[+-]?\d*(?:\.\d*)?/.exec(text);
  const [exponent = ""] = /\d/.test(mantissa)
    ? (/^[eE][+-]?\d*/.exec(text.slice(mantissa.length)) ?? [])
    : [];
  const number = mantissa + exponent;
  return /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(number)
    ? Number(number)
    : 0;
}

/** Text without the characters td::trim takes from its ends. */
function trimSpaces(text) {
  return text.replace(/^[ \t\r\n\0\v]+|[ \t\r\n\0\v]+$/g, "");
}

/** A request number, or the fallback when it is missing or not a number. */
function numberParam(value, fallback) {
  const number = Number(value);
  return value != null && value !== "" && Number.isFinite(number)
    ? number
    : fallback;
}

/**
 * TDLib's reason for a refusal as the Bot API server words it after "Bad
 * Request: ": its first letter small, unless the second is a capital too
 * (Client.cpp fail_query_with_error).
 */
function lowerFirst(reason) {
  return /^[A-Z](?![A-Z])/.test(reason)
    ? reason[0].toLowerCase() + reason.slice(1)
    : reason;
}

/** A message's buttons, top to bottom: a rich message's own come first. */
function messageButtons(message) {
  return [
    ...richMessageButtons(message.rich_message),
    ...(message.reply_markup?.inline_keyboard?.flat() ?? []),
  ];
}

/** The field that gives an inline keyboard button its action, if any. */
function inlineButtonAction(button) {
  const fields = Object(button);
  return INLINE_BUTTON_ACTIONS.find((field) =>
    field === "url" || field === "callback_data"
      ? fields[field] != null && String(fields[field]) !== ""
      : Object.hasOwn(fields, field),
  );
}

function fileUniqueId() {
  return `AgAD${randomBytes(6).toString("base64url")}`;
}

function userObject(user) {
  return {
    id: user.id,
    is_bot: user.is_bot === true,
    first_name: user.first_name,
    ...(user.last_name ? { last_name: user.last_name } : {}),
    ...(user.username ? { username: user.username } : {}),
    ...(user.language_code ? { language_code: user.language_code } : {}),
    ...(user.is_premium === true ? { is_premium: true } : {}),
  };
}

/**
 * A request's parameters by name. As Telegram's Query::arg finds the first
 * parameter of a name, a repeated one keeps its first value.
 */
function coerceParams(entries) {
  const params = {};
  for (const [key, value] of entries) {
    if (Object.hasOwn(params, key)) continue;
    if (typeof value === "string" && OBJECT_PARAMS.has(key)) {
      try {
        params[key] = JSON.parse(value);
        continue;
      } catch {
        // keep the string
      }
    }
    params[key] = value;
  }
  return params;
}

/** Parse a JSON body that must be an object, or fail with a 400. */
function parseJsonObject(body) {
  let value;
  try {
    value = JSON.parse(body.toString("utf8"));
  } catch {
    throw new TelegramError(400, "Bad Request: request body is not valid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TelegramError(
      400,
      "Bad Request: request body must be a JSON object",
    );
  }
  return value;
}

/**
 * A JSON-serialized list parameter, read as Client::get_array reads it: null
 * is an empty list. A string here is text that was not JSON or, when it reads
 * as JSON, a JSON string, which is no list. read returns each item, or throws
 * an Error that says what is wrong with it.
 */
function jsonList(value, name, className, read) {
  if (typeof value === "string") {
    try {
      JSON.parse(value);
    } catch {
      throw new TelegramError(
        400,
        `Bad Request: can't parse ${name} JSON object`,
      );
    }
  }
  if (value === null) return [];
  if (!Array.isArray(value)) {
    throw new TelegramError(
      400,
      `Bad Request: expected an Array of ${className}`,
    );
  }
  return value.map((item) => {
    try {
      return read(item);
    } catch (error) {
      throw new TelegramError(
        400,
        `Bad Request: can't parse ${className}: ${error.message}`,
      );
    }
  });
}

/** A required string field of a JSON object in a list parameter. */
function requiredString(object, name) {
  const value = object[name];
  if (value === undefined) throw new Error(`Can't find field "${name}"`);
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") {
    throw new Error(`Field "${name}" must be of type String`);
  }
  return value;
}

/**
 * A required 64-bit integer field of a JSON object in a list parameter, read
 * as TDLib's JsonObject::get_required_long_field reads it: a number or a
 * string whose text writes back unchanged as a 64-bit integer.
 */
function requiredLong(object, name) {
  const value = object[name];
  if (value === undefined) throw new Error(`Can't find field "${name}"`);
  if (!["number", "string"].includes(typeof value)) {
    throw new Error(`Field "${name}" must be a Number`);
  }
  const text = String(value);
  if (
    !/^-?\d+$/.test(text) ||
    String(BigInt.asIntN(64, BigInt(text))) !== text
  ) {
    throw new Error(`Field "${name}" must be a valid Number`);
  }
  return text;
}

/**
 * The first of the named fields of a JSON object parameter that is there but
 * not a JSON true or false, which TDLib's
 * JsonObject::get_optional_bool_field refuses.
 */
function nonBoolean(object, names) {
  return names.find(
    (name) => object[name] !== undefined && typeof object[name] !== "boolean",
  );
}

/**
 * Refuses a flag of reply_parameters, link_preview_options or reply_markup
 * that is not a JSON Boolean, as the Bot API server does: a field inside a
 * JSON object is not read as a top-level parameter is (Client.cpp
 * get_reply_parameters, get_link_preview_options, get_reply_markup).
 */
function requireBooleans(object, names) {
  const name = nonBoolean(object, names);
  if (name !== undefined) {
    throw new TelegramError(
      400,
      `Bad Request: field "${name}" must be of type Boolean`,
    );
  }
}

/** A ReactionType: only emoji and custom_emoji, so never a paid reaction. */
function reactionType(reaction) {
  if (!isObject(reaction)) throw new Error("expected an Object");
  const type = requiredString(reaction, "type");
  if (type === "emoji") {
    return { type, emoji: requiredString(reaction, "emoji") };
  }
  if (type === "custom_emoji") {
    return {
      type,
      custom_emoji_id: requiredLong(reaction, "custom_emoji_id"),
    };
  }
  throw new Error("invalid reaction type specified");
}

/**
 * A reaction as a message keeps it: the emoji, or "#" and the custom emoji's
 * id. TDLib also marks a custom emoji reaction with a leading "#"
 * (ReactionType.cpp), so no emoji reaction starts with one. The viewer reads
 * it back (ui/state.js reactionsOf).
 */
function storedReaction(reaction) {
  return reaction.type === "custom_emoji"
    ? `#${reaction.custom_emoji_id}`
    : reaction.emoji;
}

/** An InputPollOption's text: the option itself, or its text field. */
function pollOptionText(option) {
  if (typeof option === "string") return option;
  if (!isObject(option)) {
    throw new Error("Expected InputPollOption to be an Object");
  }
  return requiredString(option, "text");
}

/**
 * A quiz's correct_option_ids, or else the older correct_option_id, read as
 * the Bot API server reads them; an empty correct_option_id is -1
 * (Client.cpp get_integer_arg).
 */
function correctOptionIds(p) {
  if (p.correct_option_ids === undefined) {
    if (p.correct_option_id === undefined) return [];
    const id = String(p.correct_option_id);
    return [id === "" ? -1 : Number.parseInt(id, 10) || 0];
  }
  const ids = p.correct_option_ids;
  // As in jsonList, a string that reads as JSON was a JSON string.
  if (typeof ids === "string") {
    try {
      JSON.parse(ids);
    } catch {
      throw new TelegramError(
        400,
        "Bad Request: can't parse correct option identifiers JSON object",
      );
    }
  }
  if (!Array.isArray(ids)) {
    throw new TelegramError(
      400,
      "Bad Request: expected an Array of correct option identifiers",
    );
  }
  return ids.map((id) => {
    if (typeof id !== "number") {
      throw new TelegramError(
        400,
        "Bad Request: correct option identifier must be of type Number",
      );
    }
    if (!Number.isInteger(id) || id < -(2 ** 31) || id >= 2 ** 31) {
      throw new TelegramError(
        400,
        "Bad Request: invalid correct option identifier specified",
      );
    }
    return id;
  });
}

/**
 * deleteMessageReaction's actor_chat_id as the Bot API server reads it
 * (check_chat_no_fail): text that td::to_integer_safe writes back unchanged
 * as a 64-bit integer. TDLib then takes only a valid chat id
 * (DialogId::is_valid): a user id up to 2^40 - 1, or a negative id from
 * -4e12, but not -1e12 or -2e12.
 */
function actorChatId(value) {
  const text = String(value ?? "");
  if (!text) {
    throw new TelegramError(400, "Bad Request: sender_chat_id is empty");
  }
  const id = /^-?\d+$/.test(text) ? BigInt(text) : null;
  if (id === null || String(id) !== text || BigInt.asIntN(64, id) !== id) {
    throw new TelegramError(
      400,
      "Bad Request: sender_chat_id is not a valid Integer",
    );
  }
  const valid =
    id > 0n
      ? id < 2n ** 40n
      : id < 0n &&
        id >= -4_000_000_000_000n &&
        id !== -1_000_000_000_000n &&
        id !== -2_000_000_000_000n;
  if (!valid) {
    throw new TelegramError(
      400,
      "Bad Request: invalid chat identifier specified",
    );
  }
  return Number(id);
}

/**
 * A JSON body's parameters as Telegram's HTTP reader takes them: the fields of
 * a top-level object up to the first malformed one, or a top-level string as
 * "content"; anything else gives none, and a parse error is no error
 * (tdnet HttpReader::parse_json_parameters, td::do_json_skip). A string value
 * is decoded; any other value is kept as the text it is written as, so null
 * is "null" and 1.50 is "1.50", as a query string's values are text.
 */
function jsonBodyEntries(text) {
  const entries = [];
  let at = 0;
  const space = () => {
    while (at < text.length && " \t\r\n".includes(text[at])) at += 1;
  };
  // The JSON string at `at`, decoded as td::json_string_decode decodes it, or
  // undefined when it is malformed: a raw control character stays, and an
  // escape other than \b, \f, \n, \r, \t and \u gives the character escaped.
  const string = () => {
    if (text[at] !== '"') return undefined;
    let index = at + 1;
    let value = "";
    // The four hex digits at `index`, or undefined.
    const hex = () => {
      const digits = text.slice(index, index + 4);
      if (!/^[0-9a-fA-F]{4}$/.test(digits)) return undefined;
      index += 4;
      return Number.parseInt(digits, 16);
    };
    for (;;) {
      if (index >= text.length) return undefined;
      const char = text[index++];
      if (char === '"') break;
      if (char !== "\\") {
        value += char;
        continue;
      }
      if (index >= text.length) return undefined;
      const escaped = text[index++];
      if (escaped !== "u") {
        value +=
          { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" }[escaped] ?? escaped;
        continue;
      }
      let code = hex();
      if (code === undefined) return undefined;
      // A surrogate and a \u surrogate after it make one character.
      if (
        code >= 0xd800 &&
        code < 0xe000 &&
        index + 6 <= text.length &&
        text.startsWith("\\u", index)
      ) {
        index += 2;
        const next = hex();
        if (next === undefined) return undefined;
        if (next >= 0xd800 && next < 0xe000) {
          code = (((code & 0x3ff) << 10) | (next & 0x3ff)) + 0x10000;
        } else {
          index -= 6;
        }
      }
      value += String.fromCodePoint(code);
    }
    at = index;
    return value;
  };
  // Skips one value; false when it is malformed.
  const skip = () => {
    space();
    const open = text[at];
    if (open === '"') return string() !== undefined;
    if (open === "{" || open === "[") {
      const close = open === "{" ? "}" : "]";
      at += 1;
      space();
      if (text[at] !== close) {
        for (;;) {
          if (at >= text.length) return false;
          if (close === "}") {
            if (string() === undefined) return false;
            space();
            if (text[at] !== ":") return false;
            at += 1;
          }
          if (!skip()) return false;
          space();
          if (text[at] === close) break;
          if (text[at] !== ",") return false;
          at += 1;
          space();
        }
      }
      at += 1;
      return true;
    }
    const literal = /true|false|null|[-+.0-9][-+.0-9eE]*/y;
    literal.lastIndex = at;
    const match = literal.exec(text);
    if (match) at += match[0].length;
    return match !== null;
  };
  space();
  if (text[at] === '"') {
    const content = string();
    return content !== undefined && at === text.length
      ? [["content", content]]
      : [];
  }
  if (text[at] !== "{") return entries;
  at += 1;
  for (;;) {
    space();
    if (at >= text.length || text[at] === "}") return entries;
    const key = string();
    space();
    if (key === undefined || text[at] !== ":") return entries;
    at += 1;
    space();
    const start = at;
    let value;
    if (text[at] === '"') {
      value = string();
      if (value === undefined) return entries;
    } else {
      if (!skip()) return entries;
      value = text.slice(start, at);
    }
    entries.push([key, value]);
    space();
    if (text[at] === ",") at += 1;
    else if (text[at] !== "}") return entries;
  }
}

/**
 * A Bot API request's parameters: the query string, then a form or JSON body.
 * As on Telegram, a body of another type is ignored, and only form data that
 * cannot be read is refused (tdnet HttpReader).
 */
async function readRequestParams(request, body) {
  const url = new URL(request.url, "http://localhost");
  const entries = [...url.searchParams.entries()];
  if (!body.length) return coerceParams(entries);
  const type = String(request.headers["content-type"] ?? "");
  const lowerType = type.toLowerCase();
  if (
    !lowerType.includes("multipart/form-data") &&
    !lowerType.includes("application/x-www-form-urlencoded")
  ) {
    if (lowerType.includes("application/json")) {
      entries.push(...jsonBodyEntries(body.toString("utf8")));
    }
    return coerceParams(entries);
  }
  let form;
  try {
    form = await new Request("http://localhost/", {
      method: "POST",
      headers: { "content-type": type },
      body,
    }).formData();
  } catch {
    throw new TelegramError(
      400,
      "Bad Request: request body is not valid form data",
    );
  }
  for (const [key, value] of form.entries()) {
    entries.push([
      key,
      typeof value === "string" ? value : await uploadedFile(value),
    ]);
  }
  return coerceParams(entries);
}

/** An uploaded part's bytes, carrying the file name and type it was sent with. */
async function uploadedFile(file) {
  const bytes = Buffer.from(await file.arrayBuffer());
  if (file.name) bytes.fileName = file.name;
  // A part's type may carry parameters ("text/plain;charset=utf-8"); Telegram
  // reports the bare media type.
  const type = file.type.split(";")[0].trim().toLowerCase();
  if (type && type !== "application/octet-stream") bytes.mimeType = type;
  return bytes;
}

const MIME_TYPES = {
  txt: "text/plain",
  csv: "text/csv",
  html: "text/html",
  md: "text/markdown",
  json: "application/json",
  pdf: "application/pdf",
  zip: "application/zip",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  mp4: "video/mp4",
};

function guessMimeType(fileName) {
  const extension = /\.([a-z0-9]+)$/i.exec(fileName ?? "")?.[1]?.toLowerCase();
  return extension ? MIME_TYPES[extension] : undefined;
}

// The boxes Telegram fits a photo into, largest first, beside the photo itself
// (https://core.telegram.org/api/files#image-thumbnail-types), but for the
// smallest: a box of 90 where that page says 100.
const PHOTO_BOXES = [2560, 1280, 800, 320, 90];

/**
 * A photo's sizes, smallest first, as Telegram answers sendPhoto: one for each
 * box smaller than the image, and the image itself, or its 2560 box when it is
 * larger. Each is scaled from the next larger one and rounds halves down. An
 * image whose header is unreadable counts as 800x800.
 */
function photoDimensions(bytes) {
  let [width, height] = imageSides(bytes) ?? [800, 800];
  const sizes = [{ width, height }];
  for (const box of PHOTO_BOXES) {
    const longest = Math.max(width, height);
    if (longest <= box) continue;
    const fit = (side) => Math.max(1, Math.ceil((side * box) / longest - 0.5));
    [width, height] = [fit(width), fit(height)];
    if (box === PHOTO_BOXES[0]) sizes.pop();
    sizes.unshift({ width, height });
  }
  return sizes;
}

// "10 MB max size for photos, 50 MB for other files", and "The maximum file
// size to download is 20 MB" (https://core.telegram.org/bots/api#sending-files
// and #file; the Bot API server's MAX_DOWNLOAD_FILE_SIZE).
const MB = 1024 * 1024;
const MAX_PHOTO_UPLOAD = 10 * MB;
const MAX_UPLOAD = 50 * MB;
const MAX_DOWNLOAD = 20 * MB;

/**
 * Refuse an upload over the Bot API's limits. UNVERIFIED: the error, which the
 * docs do not name; it is the one bots report.
 */
function requireUploadable(bytes, kind) {
  if (bytes.length > (kind === "photo" ? MAX_PHOTO_UPLOAD : MAX_UPLOAD)) {
    throw new TelegramError(413, "Request Entity Too Large");
  }
}

/**
 * Why Telegram's server refuses uploaded bytes as a photo, or null: they are
 * no image it takes (isPhoto), or the "width and height must not exceed 10000
 * in total", with a "ratio [of] at most 20"
 * (https://core.telegram.org/bots/api#sendphoto).
 */
function photoProblem(bytes) {
  if (!isPhoto(bytes)) return "IMAGE_PROCESS_FAILED";
  const sides = imageSides(bytes);
  if (!sides) return null;
  const [short, long] = sides.toSorted((a, b) => a - b);
  return short + long > 10_000 || long > 20 * short
    ? "PHOTO_INVALID_DIMENSIONS"
    : null;
}

/**
 * Why Telegram cannot read a string as a file_id, in TDLib's words
 * (FileManager::from_persistent_id and tdutils' base64url_decode).
 */
function unreadableFileId(id) {
  const wrong = "wrong remote file identifier specified: ";
  const body = id.replace(/=+$/, "");
  const padding = id.length - body.length;
  if (padding >= 3) return `${wrong}Wrong string padding`;
  if (padding > 0 && id.length % 4 !== 0) return `${wrong}Wrong padding length`;
  if (body.length % 4 === 1) return `${wrong}Wrong string length`;
  if (/[^\w-]/.test(body)) return `${wrong}Wrong character in the string`;
  const bytes = Buffer.from(body, "base64url");
  if (bytes.toString("base64url") !== body) {
    return `${wrong}Wrong padding in the string`;
  }
  // The last byte names the id's format: 2, 3 or 4 (FileManager.h). Format 4
  // puts a serialization version before it, below Version::Next, 62
  // (Version.h).
  const format = bytes.at(-1);
  if (format === 4 && (bytes.length < 2 || bytes.at(-2) >= 62)) {
    return "invalid remote file identifier";
  }
  if (![2, 3, 4].includes(format)) {
    return `${wrong}can't unserialize it. Wrong last symbol`;
  }
  return `${wrong}can't unserialize it`;
}

/**
 * Whether the viewer can answer on a server listening there: a loopback
 * address, or a wildcard one, which loopback reaches too.
 */
function viewerHost(host) {
  return (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    (net.isIPv4(host) && host.startsWith("127."))
  );
}

// A recording's name, which also names its files in recordDir.
const RECORDING_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const RECORDING_NAME_ERROR =
  'a recording needs a name of letters, digits, ".", "_" and "-"';
// A chat as the viewer and recordings name it: a group's id, a user's chat
// with a bot ("<user id>:<bot id>"), a user's chat with the first bot (their
// id alone), or "calls", the bot calls no chat holds.
const CHAT_REF = /^(?:-[1-9]\d*|[1-9]\d*(?::[1-9]\d*)?|calls)$/;

function httpUrl(value) {
  try {
    return ["http:", "https:"].includes(new URL(String(value)).protocol);
  } catch {
    return false;
  }
}

// The rights a startgroup or startchannel link's admin= parameter names, by
// their Bot API names (TDLib LinkManager get_administrator_rights;
// https://core.telegram.org/api/links#group-channel-bot-links).
const LINK_ADMIN_RIGHTS = Object.freeze({
  change_info: "can_change_info",
  post_messages: "can_post_messages",
  edit_messages: "can_edit_messages",
  delete_messages: "can_delete_messages",
  restrict_members: "can_restrict_members",
  invite_users: "can_invite_users",
  pin_messages: "can_pin_messages",
  manage_topics: "can_manage_topics",
  promote_members: "can_promote_members",
  manage_video_chats: "can_manage_video_chats",
  post_stories: "can_post_stories",
  edit_stories: "can_edit_stories",
  delete_stories: "can_delete_stories",
  manage_direct_messages: "can_manage_direct_messages",
  manage_tags: "can_manage_tags",
  send_welcome_messages: "can_send_welcome_messages",
  anonymous: "is_anonymous",
  manage_chat: "can_manage_chat",
});
// The rights a link drops for a kind of chat (TDLib's AdministratorRights
// constructor, for a supergroup and for a channel).
const LINK_RIGHTS_DROPPED = Object.freeze({
  group: [
    "can_post_messages",
    "can_edit_messages",
    "can_manage_direct_messages",
  ],
  channel: [
    "can_pin_messages",
    "can_manage_topics",
    "can_manage_tags",
    "is_anonymous",
  ],
});

/**
 * A link's path segments and arguments, as TDLib's parse_url_query reads
 * them (tdutils HttpUrl.cpp): segments split on "/" without empty ones at
 * the end; arguments in order, split on "&" and the first "=", with "+" read
 * as a space, and those without a name dropped.
 */
function urlQuery(text) {
  const decode = (part, plus) => {
    const spaced = plus ? part.replace(/\+/g, " ") : part;
    try {
      return decodeURIComponent(spaced);
    } catch {
      return spaced;
    }
  };
  const query = (text.startsWith("/") ? text.slice(1) : text).split("#")[0];
  const end = query.indexOf("?");
  const path = (end === -1 ? query : query.slice(0, end))
    .split("/")
    .map((segment) => decode(segment, false));
  while (path.length > 0 && path.at(-1) === "") path.pop();
  const args = [];
  if (end !== -1) {
    for (const pair of query.slice(end + 1).split("&")) {
      const equals = pair.indexOf("=");
      const key = decode(equals === -1 ? pair : pair.slice(0, equals), true);
      if (key === "") continue;
      const value = equals === -1 ? "" : pair.slice(equals + 1);
      args.push([key, decode(value, true)]);
    }
  }
  return { path, args };
}

/**
 * The rights a link's first admin= argument asks for in a group or a
 * channel, each one true or false, or null for none. Any right brings
 * can_manage_chat, as TDLib's AdministratorRights adds it.
 */
function linkRights(args, kind) {
  const admin = args.find(([key]) => key === "admin")?.[1] ?? "";
  const asked = new Set(
    admin
      .split(" ")
      .filter((name) => Object.hasOwn(LINK_ADMIN_RIGHTS, name))
      .map((name) => LINK_ADMIN_RIGHTS[name])
      .filter((right) => !LINK_RIGHTS_DROPPED[kind].includes(right)),
  );
  if (asked.size === 0) return null;
  return Object.fromEntries(
    ADMIN_RIGHTS.map((right) => [
      right,
      right === "can_manage_chat" || asked.has(right),
    ]),
  );
}

// The t.me subdomains that name no user (TDLib LinkManager get_link_info).
const T_ME_RESERVED_SUBDOMAINS = new Set(
  "addemoji addlist addstickers addstyle addtheme auction auth boost call confirmphone contact giftcode invoice joinchat login m nft proxy setlanguage share socks web a k z".split(
    " ",
  ),
);

/** A username as TDLib's is_valid_username reads it (td/telegram/misc.cpp). */
function validUsername(name) {
  return (
    name.length <= 32 &&
    /^[A-Za-z][A-Za-z0-9_]*$/.test(name) &&
    !name.endsWith("_") &&
    !name.includes("__")
  );
}

/** A story, album or gift collection id in a link: a positive 32-bit integer. */
function linkId(text) {
  return /^\d{1,10}$/.test(text) && Number(text) > 0 && Number(text) < 2 ** 31;
}

/**
 * What TDLib's parse_t_me_link_query or parse_tg_link_query (tg) makes of
 * one argument of a link to a username: "start", "startgroup",
 * "startchannel", "other" for a link of another kind (a video chat, a boost,
 * an affiliate program, a mini app, a game, an attachment menu bot, direct
 * messages, a story, an album or a gift collection), or null for an argument
 * it does not know, which it skips. A start parameter has only base64url
 * characters (is_valid_start_parameter). A start parameter that begins with
 * "_tgr_", TDLib's default prefix of an affiliate program's referrer, makes
 * an affiliate program link.
 */
function linkArgument([key, value], args, tg) {
  const valid = /^[\w-]*$/.test(value);
  const first = (name) => args.find(([other]) => other === name)?.[1] ?? "";
  switch (key) {
    case "voicechat":
    case "videochat":
    case "livestream":
      return valid ? "other" : null;
    case "boost":
      return tg ? null : "other";
    case "ref":
      return valid && value !== "" ? "other" : null;
    case "start":
      if (!valid) return null;
      return value.startsWith("_tgr_") && value.length > 5 ? "other" : "start";
    case "startgroup":
      return valid ? "startgroup" : null;
    case "startchannel":
      return linkRights(args, "channel") ? "startchannel" : null;
    case "startapp":
      return valid && !(tg && args.some(([other]) => other === "appname"))
        ? "other"
        : null;
    case "game":
      return value.length >= 3 && validUsername(value) ? "other" : null;
    case "attach":
      return validUsername(value) ? "other" : null;
    case "startattach":
      return first("attach") === "" ? "other" : null;
    case "direct":
      return "other";
    case "appname":
      return tg && value.length >= 3 && validUsername(value) ? "other" : null;
    case "story":
      return tg && (linkId(value) || value === "live") ? "other" : null;
    case "collection":
    case "album":
      return tg && linkId(value) ? "other" : null;
    default:
      return null;
  }
}

/**
 * What a link to a username asks a bot for, as TDLib's LinkManager reads it
 * (get_link_info, parse_tg_link_query, parse_t_me_link_query). The link is
 * https://t.me/<username> (telegram.me and telegram.dog alike, t.me/s/ the
 * same), https://<username>.t.me/ or tg://resolve?domain=<username>, and the
 * first argument TDLib knows decides (linkArgument): start=<parameter>
 * starts the bot in a private chat, startgroup=<parameter> adds it to a
 * group, and startchannel adds it to a channel, with the rights admin= asks
 * for; any other kind of link is not one. So is a link to a message, a
 * story, an album, a gift collection or a web app, which its path names.
 * Returns { username, kind, parameter, rights }, or null for any other link.
 */
function botLink(url) {
  let link = String(url);
  if (link.includes("#")) link = link.slice(0, link.indexOf("#"));
  const tg = link.slice(0, 3).toLowerCase() === "tg:";
  let username;
  let args;
  if (tg) {
    const rest = link.slice(3);
    const query = urlQuery(rest.startsWith("//") ? rest.slice(2) : rest);
    if (query.path.length !== 1 || query.path[0] !== "resolve") return null;
    username = query.args.find(([key]) => key === "domain")?.[1] ?? "";
    args = query.args;
    // resolve?domain=<username>&post=<id> is a message link.
    if (args.find(([key]) => key === "post")?.[1]) return null;
  } else {
    if (unparsableUrl(link)) return null;
    const parts = urlParts(link);
    if (
      !["http", "https"].includes(parts.protocol) ||
      parts.userinfo ||
      ![0, 80, 443].includes(parts.port)
    ) {
      return null;
    }
    let host = parts.host;
    try {
      host = decodeURIComponent(host).toLowerCase();
    } catch {
      // TDLib's url_decode keeps what it cannot read.
    }
    let path = parts.query;
    const subdomain = /^([^.]{4,})\.t\.me$/.exec(host)?.[1];
    if (
      subdomain &&
      validUsername(subdomain) &&
      !T_ME_RESERVED_SUBDOMAINS.has(subdomain)
    ) {
      path = `/${subdomain}${parts.query}`;
    } else {
      if (
        !["t.me", "telegram.me", "telegram.dog"].includes(
          host.replace(/^www\./, ""),
        )
      ) {
        return null;
      }
      // t.me/s/<username> is the same link (a channel's preview page).
      while (path.startsWith("/s/") || path.startsWith("/%73/")) {
        path = path.slice(path.startsWith("/s/") ? 2 : 4);
      }
    }
    const query = urlQuery(path);
    if (query.path.length === 0 || query.path[0] === "") return null;
    const [name, second, third] = query.path;
    if (second !== undefined && Number(/^\d*/.exec(second)[0]) > 0) {
      return null; // a message: /<username>/<message id>
    }
    if (
      query.path.length === 3 &&
      ((["s", "c", "a"].includes(second) && linkId(third)) ||
        (second === "s" && third === "live"))
    ) {
      return null; // a story, a gift collection or an album
    }
    if (
      query.path.length === 2 &&
      second.length >= 3 &&
      validUsername(second)
    ) {
      return null; // a web app: /<username>/<app name>
    }
    username = name;
    args = query.args;
  }
  for (const argument of args) {
    const kind = linkArgument(argument, args, tg);
    if (kind === null) continue;
    if (kind === "other") return null;
    if (kind === "start") {
      return { username, kind, parameter: argument[1], rights: null };
    }
    if (kind === "startgroup") {
      const rights = linkRights(args, "group");
      return { username, kind, parameter: argument[1], rights };
    }
    return {
      username,
      kind,
      parameter: "",
      rights: linkRights(args, "channel"),
    };
  }
  return null;
}

/**
 * What a managed bot creation request link asks for: the manager bot, and
 * the username and name it suggests
 * (https://core.telegram.org/api/links#managed-bot-creation-request-links).
 * The app appends "bot" to a suggested username that does not end in it.
 * Returns null for any other link.
 */
function managedBotLink(url) {
  const link = String(url);
  let manager;
  let username;
  let args;
  if (/^tg:/i.test(link)) {
    const query = urlQuery(link.slice(3).replace(/^\/\//, ""));
    if (query.path.length !== 1 || query.path[0] !== "newbot") return null;
    args = new Map(query.args);
    manager = args.get("manager");
    username = args.get("username");
  } else {
    if (unparsableUrl(link)) return null;
    const parts = urlParts(link);
    const host = parts.host.toLowerCase().replace(/^www\./, "");
    const query = urlQuery(parts.query);
    if (
      !["t.me", "telegram.me", "telegram.dog"].includes(host) ||
      query.path[0] !== "newbot" ||
      query.path.length > 3
    ) {
      return null;
    }
    args = new Map(query.args);
    [, manager, username] = query.path;
  }
  if (!manager) return null;
  return {
    manager,
    username:
      username && !/bot$/i.test(username) ? `${username}bot` : username || null,
    name: args.get("name") || null,
  };
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/**
 * V8's Serializer, refusing a value it cannot copy (a function, a symbol, a
 * WeakMap) with the DataCloneError DOMException structuredClone throws, not
 * a plain Error.
 */
class SnapshotSerializer extends Serializer {
  _getDataCloneError(message) {
    return new DOMException(message, "DataCloneError");
  }
}

/**
 * A snapshot's state as bytes, written once when it is taken, with the
 * serialization structuredClone uses; each restore reads them into a new
 * copy. (Node's v8.serialize would read Buffers back as views of the
 * snapshot's bytes.)
 */
function snapshotBytes(state) {
  const serializer = new SnapshotSerializer();
  serializer.writeHeader();
  serializer.writeValue(state);
  return serializer.releaseBuffer();
}

function snapshotState(bytes) {
  const deserializer = new Deserializer(bytes);
  deserializer.readHeader();
  return deserializer.readValue();
}

/**
 * @param {{
 *   port?: number,
 *   host?: string,
 *   botToken: string,
 *   botUsername?: string,
 *   botName?: string,
 *   chats?: Array<{ id: number, title: string, ownerId: number, ownerName?: string }>,
 *   publicChats?: Array<{ username: string, type: "channel"|"supergroup"|"bot", title?: string }>,
 *   unimplemented?: "error" | "ok",
 *   floodControl?: boolean,
 *   ui?: boolean,
 *   clockWebhook?: string,
 *   recordDir?: string,
 *   log?: (line: string) => void,
 * }} options
 */
export async function startTestServer({
  port = 0,
  host = "127.0.0.1",
  botToken,
  botUsername = "example_bot",
  botName = "Example Bot",
  supportsJoinRequestQueries = false,
  privacyMode = false,
  topicsEnabled = false,
  usersCreateTopics = false,
  managesBots = false,
  chats: chatConfigs = [],
  publicChats = [],
  unimplemented: unimplementedMode = "error",
  loginClientSecret,
  clock: clockOptions,
  floodControl = false,
  ui = false,
  name,
  clockWebhook,
  recordDir,
  log = () => {},
}) {
  if (unimplementedMode !== "error" && unimplementedMode !== "ok") {
    throw new TypeError('unimplemented must be "error" or "ok"');
  }
  // The viewer answers only on a loopback address, so the server must listen
  // on one: a specific other address would leave it unreachable.
  if (ui === true && !viewerHost(host)) {
    throw new TypeError("ui needs a loopback or wildcard host");
  }
  if (clockWebhook !== undefined && !httpUrl(clockWebhook)) {
    throw new TypeError("clockWebhook must be an http(s) URL");
  }
  if (
    recordDir !== undefined &&
    (typeof recordDir !== "string" || recordDir === "")
  ) {
    throw new TypeError("recordDir must be a directory path");
  }
  // The live viewer, created once the server listens; null with ui off.
  let viewer = null;
  // Moves with every change the waits are told of: the viewer's version.
  let uiVersion = 0;
  const clock = createClock(clockOptions);
  const waits = createWaits({
    onNotify: () => {
      uiVersion += 1;
      viewer?.changed();
    },
  });
  const execution = new AsyncLocalStorage();
  const now = () => Math.floor(clock.now() / 1000);
  const instanceId = randomBytes(12).toString("hex");
  const startedAt = Date.now();
  let epoch = 0;
  let stopped = false;
  let stopPromise;
  const responseClosures = new Set();
  // Webhook connections are kept open between updates, as Telegram keeps them.
  const agents = {
    http: new http.Agent({ keepAlive: true }),
    https: new https.Agent({ keepAlive: true }),
  };
  // For each Bot API call, a signal that its client hung up before an answer.
  const clientGone = new WeakMap();
  // Webhook attempts under way, and the first unexpected error one raised.
  const deliveries = new Set();
  let deliveryError = null;
  let activeControls = 0;
  let activeOwners = 0;
  let activeHttp = 0;
  let deliveryCount = 0;
  // Live work the quiet wait looks at, by bot id; none of it is state, so
  // snapshots leave it out and a restore leaves it alone: Bot API calls
  // answered or not yet (getUpdates aside), when each bot's last one was
  // received or answered (wall time), and webhook attempts not yet settled.
  const callsInProgress = new Map();
  const lastCallAt = new Map();
  const attemptsInProgress = new Map();
  // Clock advances and restores in progress, their clockWebhook push included.
  let clockWork = 0;
  const deliveryJournal = [];
  const deliveryAttempts = new Map();
  const snapshots = new Map();
  // Recordings in progress by name, each with the marks it started at. They
  // are not state: a snapshot leaves them out and a restore leaves them be.
  const recordings = new Map();
  // Loaded with the first recording, whether the viewer is on or not.
  let recorder = null;
  // Scenarios a test runner reports, by run and scenario id, in the order
  // first reported, and the marks their start and finish put among the
  // stored items. Test-only, never part of Telegram's behavior; like
  // recordings, they are not state, so each mark keeps its epoch.
  const scenarios = new Map();
  const scenarioMarks = [];
  const joinDecisions = new Map();
  const expiryTasks = new Map();
  const users = new Map();
  // Every bot this server answers for, by token. Each keeps its own webhook,
  // update queue and commands, as separate bots do on Telegram.
  const bots = new Map();
  // The bots a test deleted, by id: the users their earlier messages and
  // calls still name. Not snapshotted: rebuilt from users on restore.
  const deletedBots = new Map();
  function addBot({
    token,
    username,
    firstName,
    joinRequestQueries = false,
    loginClientSecret: secret,
    privacy = false,
    topics = false,
    userTopics = false,
    manages = false,
  }) {
    const id = Number(String(token).split(":")[0]);
    if (!Number.isSafeInteger(id) || !String(token).includes(":")) {
      throw new TypeError(
        "telegram-bot-test-server needs a bot token of the form <id>:<secret>",
      );
    }
    if (bots.has(token)) return bots.get(token);
    if (users.has(id)) throw new TypeError(`User ${id} already exists`);
    // One clock read: a second one could cross a second and skip the first id.
    const lastUpdateId = Math.floor(clock.now() / 1000);
    const record = {
      id,
      is_bot: true,
      first_name: firstName ?? username,
      username,
      photos: [],
      token,
      webhook: null,
      // The update types the bot subscribed to, set by setWebhook or
      // getUpdates; null for Telegram's default.
      subscription: null,
      // Updates not yet confirmed, by getUpdates or by the webhook, in order:
      // Telegram's update queue for the bot. Ids continue from the last one.
      queue: [],
      lastUpdateId,
      // The first update_id the bot gets: its sent updates are numbered from
      // here to lastUpdateId without gaps.
      firstUpdateId: lastUpdateId + 1,
      // The waiting getUpdates call and webhook attempts, by update_id.
      pollWaiters: new Set(),
      sending: new Map(),
      // The users an update the bot got named (knowsUser).
      namedUsers: new Set(),
      // When Telegram next answers a getUpdates conflict at once.
      nextConflictAt: 0,
      // When floodControl next lets setWebhook set a URL.
      nextSetWebhookAt: 0,
      // Command lists by scope and language (see commandsKey).
      commands: new Map(),
      // A guard bot that gets join request queries (Bot API 10.1).
      joinRequestQueries: joinRequestQueries === true,
      // Privacy mode, as BotFather sets it: in a group where it is not an
      // administrator, the bot gets only some messages (privacyRecipient).
      privacyMode: privacy === true,
      // Threaded mode, as BotFather or setMySettings sets it: the bot's
      // private chats have topics (topicsOf), which users may also make with
      // usersCreateTopics. The sidebar is only how an app shows them.
      topicsEnabled: topics === true,
      usersCreateTopics: userTopics === true,
      topicSidebar: false,
      // Bot management mode, as BotFather or setMySettings sets it: people
      // may create bots this one manages (createManagedBot).
      managesBots: manages === true,
      // What it says of itself (BOT_TEXTS), by language; its name for every
      // other language is first_name.
      texts: {
        name: new Map(),
        description: new Map(),
        short_description: new Map(),
      },
      // Its menu button: for every user, and for those with one of their own.
      menuButton: { type: "commands" },
      userMenuButtons: new Map(),
      // The rights it suggests when added as an administrator, by kind of chat.
      defaultRights: { supergroup: null, channel: null },
      // Whether people may add the bot to groups.
      canJoinGroups: true,
      // The Telegram Login client secret BotFather shows for the bot.
      loginClientSecret:
        typeof secret === "string" && secret !== ""
          ? secret
          : randomBytes(24).toString("base64url"),
    };
    bots.set(token, record);
    users.set(id, record);
    return record;
  }
  // The bot the server starts with: the one in every configured chat.
  let bot = addBot({
    token: botToken,
    username: botUsername,
    firstName: botName,
    joinRequestQueries: supportsJoinRequestQueries,
    loginClientSecret,
    privacy: privacyMode,
    topics: topicsEnabled,
    userTopics: usersCreateTopics,
    manages: managesBots,
  });
  // Join request queries awaiting answerChatJoinRequestQuery, by query id.
  const joinQueries = new Map();
  // Stored files by file_id, each as { file, botId }. "file_id is unique for
  // each individual bot and can't be transferred from one bot to another"
  // (https://core.telegram.org/bots/api#sending-files): every bot that sees a
  // file gets its own file_id for it, and all share its file_unique_id.
  const files = new Map();
  // The ChatPhoto files of chat and user photos, by the photo's
  // file_unique_id.
  const chatPhotos = new Map();
  // Owner accounts: what a user sees on their own account (owner.js).
  const ownerModel = createOwnerModel({
    log,
    now: clock.now,
    isStopped: () => stopped,
    sleep: delayResponse,
  });
  const chats = new Map();
  // Public channels, groups and bots other accounts link to, by lower-case
  // username. A personal profile is never public: getChat on it fails.
  const publicByUsername = new Map();
  let nextPublicId = 1_000_000;
  for (const entry of publicChats) {
    const username = String(entry.username).replace(/^@/, "");
    nextPublicId += 1;
    publicByUsername.set(username.toLowerCase(), {
      id:
        entry.type === "bot"
          ? 6_000_000_000 + nextPublicId
          : -1_002_000_000_000 - nextPublicId,
      type: entry.type,
      username,
      title: entry.title ?? username,
    });
  }
  // Each user's private chat with each bot, keyed "<user id>:<bot id>"
  // (privateKey). Every bot is an account of its own on Telegram, so each
  // (user, bot) pair is a chat of its own, and the Bot API names it by the
  // user's id from either side (https://core.telegram.org/bots/api#chat): a
  // bot reaches only its own.
  const privateChats = new Map();
  // The next id of each account's common message id sequence, by user or
  // bot id: "The sequence is shared by all private chats and basic group
  // messages within the current account", and business messages use the
  // connected user's (https://core.telegram.org/api/updates). Private chats,
  // business chats and every account's view of a basic group draw from it.
  const accountMessageIds = new Map();
  // Business connections (Bot API 7.2+), by id: an account owner connects a
  // bot to answer their private chats.
  // https://core.telegram.org/bots/api#businessconnection
  const businessConnections = new Map();
  // Every update sent, by update_id, with the bot it went to and its exact
  // bytes, so a test can have Telegram deliver it again. Each also says what
  // it was (type, chat, when) and whether the bot was handed it (received) or
  // Telegram gave up on it (dropped).
  const sentUpdates = new Map();
  // The chat of each callback query and join request query sent, by query id.
  const queryChats = new Map();
  // Counts the moments updates become ready for a webhook, so updates ready
  // at the same server time still go in the order that happened.
  let readyOrder = 0;
  const callbackAnswers = new Map();
  // Callback queries awaiting an answer; any other id is refused.
  const openQueries = new Map();
  // Callback queries sent to bots in the last 15 seconds, by id: a bot that is
  // not an administrator may answer one with an ephemeral message.
  const recentQueries = new Map();
  const calls = [];
  const rejectedRequests = [];
  const callIndex = new Map();
  const rejectedRequestIndex = new Map();
  let requestSequence = 0;
  const unimplemented = new Set();
  /** Reports, once, a method (or a mode of one) this server does not have. */
  function reportUnimplemented(name) {
    if (unimplemented.has(name)) return;
    unimplemented.add(name);
    log(`unimplemented Bot API method ${name}`);
  }
  /**
   * Reports a case of a method this server does not have, because no source
   * gives Telegram's answer to it, and returns the error to throw: Telegram's
   * answer to a method it does not know.
   */
  function unimplementedCase(name) {
    reportUnimplemented(name);
    return new TelegramError(404, "Not Found: method not found");
  }
  // Calls a test asked to fail: the next `times` calls of a method (to one
  // chat, from one bot, when named) answer the error, or take effect and never
  // answer.
  const failures = [];
  // Webhook requests in progress, aborted on stop().
  const inFlight = new Set();
  // Telegram never reuses an update, member or message id, and bots commonly
  // treat a repeated one as already handled; counters start from the clock so
  // a restarted fake does not repeat the previous run's ids.
  const startSeconds = Math.floor(clock.now() / 1000);
  // In milliseconds: servers of one test run start within the same seconds, and
  // their people and bots must differ too. The remainder keeps an id under
  // 2^40, the most Telegram's server takes as a user's.
  let nextUserId = 7_000_000_000 + (clock.now() % 1_000_000_000_000);
  let nextChatId = startSeconds;
  // Basic groups have their own ids: negative, without the -100 prefix.
  let nextBasicGroupId = 4_000_000_000 + (startSeconds % 100_000_000);
  let nextMediaGroupId = BigInt(startSeconds) * 1_000_000n;
  let nextPollId = BigInt(startSeconds) * 1_000_000n;
  // The order of everything stored in any chat: messages, chat events and
  // deletions each take the next number.
  let nextSeq = 0;
  // Bumped by every edit or deletion of a stored message: a message wait
  // reads only newly stored messages while it stays the same
  // (messageWaitRead).
  let messageRewrites = 0;

  for (const config of chatConfigs) {
    const owner = {
      id: config.ownerId,
      is_bot: false,
      first_name: config.ownerName ?? "Group Owner",
      bio: "",
      photos: [],
    };
    users.set(owner.id, owner);
    chats.set(config.id, {
      id: config.id,
      title: config.title,
      type: "supergroup",
      members: new Map([
        [owner.id, { status: "creator" }],
        [bot.id, { status: "administrator" }],
      ]),
      messages: new Map(),
      nextMessageId: Math.max(1, startSeconds - 1_700_000_000),
      inviteLinks: new Map(),
      joinedVia: new Map(),
      joinRequests: new Map(),
      permissions: { ...ALL_PERMISSIONS },
    });
  }

  /** Client::check_chat's first check: chat_id must be given. */
  function requireChatId(chatId) {
    if (chatId == null || chatId === "") {
      throw new TelegramError(400, "Bad Request: chat_id is empty");
    }
  }

  /**
   * The group or channel chat_id names. A Bot API call passes its caller, and
   * the chat must then be one the bot may use (checkChatAccess); the control
   * API passes none.
   */
  function requireChat(chatId, caller = null, access = {}) {
    requireChatId(chatId);
    const chat = chats.get(Number(chatId));
    if (!chat) throw new TelegramError(400, "Bad Request: chat not found");
    if (caller) checkChatAccess(chat, caller, access);
    return chat;
  }

  function privateKey(userId, botId) {
    return `${Number(userId)}:${Number(botId)}`;
  }

  /** The user's private chat with one bot, if it was ever opened. */
  function privateChatOf(userId, botId) {
    return privateChats.get(privateKey(userId, botId));
  }

  /**
   * The group, or a member's private chat with a bot (by default the first),
   * holding a message.
   */
  function messageChat(chatId, botId = bot.id) {
    const id = Number(chatId);
    if (chats.has(id)) return chats.get(id);
    const user = users.get(id);
    if (!user || user.is_bot) {
      throw new TelegramError(400, "Bad Request: chat not found");
    }
    const key = privateKey(id, botId);
    if (!privateChats.has(key)) {
      privateChats.set(key, {
        id,
        type: "private",
        user,
        botId: Number(botId),
        messages: new Map(),
        nextMessageId: 1,
      });
    }
    const chat = privateChats.get(key);
    // The user opened it, so it no longer depends on a join request.
    delete chat.contactOnly;
    return chat;
  }

  /**
   * The bots a private chat's updates go to: the bot it is with, unless that
   * bot was deleted.
   */
  function pairRecipients(chat) {
    return chat.type === "private"
      ? { to: [...bots.values()].filter((record) => record.id === chat.botId) }
      : {};
  }

  /**
   * Whether the bot's TDLib knows a user, so that its getChat finds their
   * private chat (UserManager::get_input_user, which a bot may use with a zero
   * access hash): they have a private chat with the bot, share or shared a
   * chat with it, asked to join a chat it is in, or an update it got named
   * them.
   */
  function knowsUser(userId, record) {
    const id = Number(userId);
    if (!users.has(id)) return false;
    if (privateChatOf(id, record.id) || record.namedUsers.has(id)) return true;
    return [...chats.values()].some(
      (chat) =>
        chat.members.has(record.id) &&
        (chat.members.has(id) || chat.joinRequests.has(id)),
    );
  }

  /** Every user an update names, as a User or as a private chat. */
  function usersNamed(value, into) {
    if (Array.isArray(value)) {
      for (const item of value) usersNamed(item, into);
    } else if (value !== null && typeof value === "object") {
      if (
        typeof value.id === "number" &&
        (typeof value.is_bot === "boolean" || value.type === "private")
      ) {
        into.add(value.id);
      }
      for (const item of Object.values(value)) usersNamed(item, into);
    }
    return into;
  }

  /**
   * The chat a Bot API call addresses; a group or channel is checked as
   * requireChat checks it. A bot cannot open a private chat: it can only
   * write to users who have messaged it first, as on Telegram, or, for a send
   * (`send`), to someone whose join request it may answer. Any other call
   * names a private chat as Client::check_chat does, through TDLib's getChat:
   * with a user the bot knows (knowsUser) it is found, and empty if they never
   * wrote, so its messages are not found (Client::check_message); with
   * anyone else it fails with "chat not found" (TdOnCheckChatCallback).
   */
  function botChat(chatId, caller, { send = false, ...access } = {}) {
    requireChatId(chatId);
    const id = Number(chatId);
    if (chats.has(id)) return requireChat(id, caller, access);
    const own = privateChatOf(id, caller.id);
    if (own) return own;
    const user = users.get(id);
    if (user && !user.is_bot && send) {
      if (joinRequestContact(id, caller)) {
        const chat = messageChat(id, caller.id);
        chat.contactOnly = true;
        return chat;
      }
      throw new TelegramError(
        403,
        "Forbidden: bot can't initiate conversation with a user",
      );
    }
    if (user && knowsUser(id, caller)) {
      // Not stored: nothing was written in it.
      return {
        id,
        type: "private",
        user,
        botId: caller.id,
        messages: new Map(),
        nextMessageId: 1,
      };
    }
    throw new TelegramError(400, "Bad Request: chat not found");
  }

  /**
   * Whether the bot may message a user through ChatJoinRequest.user_chat_id:
   * "for 5 minutes ... until the join request is processed", in a chat where
   * it receives join requests.
   */
  function joinRequestContact(userId, record) {
    return [...chats.values()].some((chat) => {
      const request = chat.joinRequests.get(Number(userId));
      return (
        request != null &&
        now() < request.date + 300 &&
        receives(chat, record, "chat_join_request")
      );
    });
  }

  /**
   * user_id, or another user id parameter, as Client::get_user_id reads it
   * with td::to_integer: an optional "-" and the digits after it, as a 64-bit
   * integer, which must be positive. Nothing else may come first.
   */
  function userIdParam(value, field = "user_id") {
    const [, sign, digits] = /^(-?)(\d*)/.exec(String(value ?? ""));
    const id = BigInt.asIntN(64, BigInt(sign + (digits || "0")));
    if (id <= 0n) {
      throw new TelegramError(400, `Bad Request: invalid ${field} specified`);
    }
    return Number(id);
  }

  function requireUser(userId) {
    const user = users.get(Number(userId));
    if (!user) throw new TelegramError(400, "Bad Request: user not found");
    return user;
  }

  /**
   * A command as TDLib's set_commands keeps it (BotCommand.cpp): cleaned and
   * trimmed, without a leading "/", at most 32 characters, with a description
   * of 1 to 256 characters.
   */
  function botCommand({ command, description, is_ephemeral }) {
    const refuse = (reason) => new TelegramError(400, `Bad Request: ${reason}`);
    let name = formatText(String(command)).text;
    if (name.startsWith("/")) name = name.slice(1);
    if (!name) throw refuse("command must be non-empty");
    if ([...name].length > 32) {
      throw refuse("command length must not exceed 32");
    }
    const about = formatText(String(description)).text;
    if (!about) throw refuse("command description must be non-empty");
    if ([...about].length > 256) {
      throw refuse("command description length must not exceed 256");
    }
    return {
      command: name,
      description: about,
      ...(is_ephemeral === true ? { is_ephemeral: true } : {}),
    };
  }

  /**
   * The command list a setMyCommands, getMyCommands or deleteMyCommands call
   * addresses: Telegram keeps one per scope and language_code. The scope is
   * read as Client::get_bot_command_scope reads it, and its chat checked as
   * check_bot_command_scope checks it; then TDLib allows only the "chat"
   * scope in a private chat and none in a channel
   * (BotCommandScope::get_bot_command_scope), and a language_code that is
   * empty or two lower-case letters (validate_bot_language_code).
   */
  function commandsKey(p, caller) {
    const scope = jsonParam(p.scope, "BotCommandScope");
    let type = "default";
    let chatId = null;
    let userId = null;
    try {
      if (scope !== undefined) {
        if (!isObject(scope)) {
          throw new Error("BotCommandScope must be an Object");
        }
        type = requiredString(scope, "type");
      }
      if (["chat", "chat_administrators", "chat_member"].includes(type)) {
        chatId = requiredString(scope, "chat_id");
        if (chatId === "") throw new Error("Empty chat_id specified");
      } else if (
        ![
          "default",
          "all_private_chats",
          "all_group_chats",
          "all_chat_administrators",
        ].includes(type)
      ) {
        throw new Error("Unsupported type specified");
      }
      if (type === "chat_member") {
        const value = scope.user_id;
        if (value === undefined) throw new Error(`Can't find field "user_id"`);
        if (!["number", "string"].includes(typeof value)) {
          throw new Error(`Field "user_id" must be a Number`);
        }
        if (!/^-?\d+$/.test(String(value))) {
          throw new Error(`Field "user_id" must be a valid Number`);
        }
        userId = Number(value);
        if (userId <= 0) throw new Error("Invalid user_id specified");
      }
    } catch (error) {
      throw new TelegramError(
        400,
        `Bad Request: can't parse BotCommandScope: ${error.message}`,
      );
    }
    if (chatId !== null) {
      chatId = Number(chatId);
      const chat = chats.has(chatId) ? requireChat(chatId, caller) : null;
      if (!chat && !users.has(chatId)) {
        throw new TelegramError(400, "Bad Request: chat not found");
      }
      if (!chat && type !== "chat") {
        throw new TelegramError(
          400,
          "Bad Request: can't use specified scope in private chats",
        );
      }
      if (chat?.type === "channel") {
        throw new TelegramError(
          400,
          "Bad Request: can't change commands in channel chats",
        );
      }
    }
    return JSON.stringify([type, chatId, userId, languageParam(p)]);
  }

  /** A language_code: empty or two lower-case letters (validate_bot_language_code). */
  function languageParam(p) {
    const language = String(p.language_code ?? "");
    if (language !== "" && !/^[a-z]{2}$/.test(language)) {
      throw new TelegramError(
        400,
        "Bad Request: invalid language code specified",
      );
    }
    return language;
  }

  /**
   * setMyName, setMyDescription or setMyShortDescription: the text for one
   * language, or for every language without its own. An empty text removes it.
   * No source gives Telegram's answer to a text that is too long, or to
   * removing the name every other language falls back to.
   */
  function setBotText(caller, field, p) {
    const { method, max } = BOT_TEXTS[field];
    const language = languageParam(p);
    const text = String(p[field] ?? "");
    if ([...text].length > max) {
      throw unimplementedCase(`${method} longer than ${max} characters`);
    }
    if (field === "name" && language === "") {
      if (text === "") throw unimplementedCase("setMyName without a name");
      caller.first_name = text;
    } else if (text === "") {
      caller.texts[field].delete(language);
    } else {
      caller.texts[field].set(language, text);
    }
    return true;
  }

  /**
   * The text people with that language see. UNVERIFIED: that a language
   * without its own gets the text for every other language, rather than an
   * empty one; the Bot API calls it the "current" one "for the given user
   * language".
   */
  function botText(caller, field, p) {
    const texts = caller.texts[field];
    return {
      [field]:
        texts.get(languageParam(p)) ??
        (field === "name" ? caller.first_name : (texts.get("") ?? "")),
    };
  }

  /**
   * A MenuButton, read as Client::get_bot_menu_button reads it and checked as
   * TDLib checks it (BotMenuButton.cpp set_menu_button,
   * LinkManager::check_link).
   */
  function menuButton(value) {
    const button = jsonParam(value, "menu button");
    if (button === undefined) return { type: "default" };
    const refuse = (reason) => new TelegramError(400, `Bad Request: ${reason}`);
    let text;
    let url;
    try {
      if (!isObject(button)) throw new Error("MenuButton must be an Object");
      const type = requiredString(button, "type");
      if (type === "default" || type === "commands") return { type };
      if (type !== "web_app") {
        throw new Error("MenuButton has unsupported type");
      }
      text = requiredString(button, "text");
      if (button.web_app === undefined) {
        throw new Error(`Can't find field "web_app"`);
      }
      if (!isObject(button.web_app)) {
        throw new Error(`Field "web_app" must be of type Object`);
      }
      url = requiredString(button.web_app, "url");
    } catch (error) {
      throw refuse(`can't parse menu button: ${error.message}`);
    }
    text = cleanInput(text);
    if (text === "") throw refuse("menu button text must be non-empty");
    const checked = checkHttpsLink(url);
    if (checked.error) {
      throw refuse(
        `menu button Web App URL '${url}' is invalid: ${checked.error}`,
      );
    }
    return { type: "web_app", text, web_app: { url: checked.url } };
  }

  /** The user chat_id names for a menu button, or null for every user. */
  function menuUser(p, caller) {
    if (p.chat_id === undefined || p.chat_id === "") return null;
    const id = userIdParam(p.chat_id, "chat_id");
    if (!knowsUser(id, caller)) {
      throw new TelegramError(400, "Bad Request: user not found");
    }
    return id;
  }

  /**
   * The default administrator rights for supergroups or channels, read as
   * Client::get_chat_administrator_rights reads them: rights such a chat does
   * not have are dropped, and any right brings can_manage_chat
   * (DialogParticipant.cpp AdministratorRights). None clears them all.
   */
  function defaultRights(value, type) {
    const rights = jsonParam(value, "ChatAdministratorRights") ?? {};
    const refuse = (reason) =>
      new TelegramError(
        400,
        `Bad Request: can't parse ChatAdministratorRights: ${reason}`,
      );
    if (!isObject(rights)) {
      throw refuse("ChatAdministratorRights must be an Object");
    }
    const wrong = nonBoolean(rights, ADMIN_RIGHTS);
    if (wrong) throw refuse(`Field "${wrong}" must be of type Boolean`);
    const chat = { type };
    const kept = dropRightsChatLacks(
      chat,
      Object.fromEntries(
        ADMIN_RIGHTS.map((right) => [right, rights[right] === true]),
      ),
    );
    if (Object.values(kept).some(Boolean)) kept.can_manage_chat = true;
    return Object.fromEntries(
      chatAdminRights(chat).map((right) => [right, kept[right]]),
    );
  }

  function chatObject(chat) {
    if (chat.type === "private") {
      return {
        id: chat.id,
        type: "private",
        first_name: chat.user.first_name,
        ...(chat.user.last_name ? { last_name: chat.user.last_name } : {}),
        ...(chat.user.username ? { username: chat.user.username } : {}),
      };
    }
    return {
      id: chat.id,
      title: chat.title,
      type: chat.type,
      ...(chat.topics ? { is_forum: true } : {}),
    };
  }

  /**
   * The member's state now: a restriction or ban whose until_date has passed
   * has ended. Writes nothing; memberStatus stores what this returns.
   */
  function peekMember(chat, userId) {
    const member = chat.members.get(Number(userId)) ?? { status: "left" };
    if (
      ["restricted", "kicked"].includes(member.status) &&
      member.until_date > 0 &&
      member.until_date <= Math.floor(clock.now() / 1000)
    ) {
      return {
        status:
          member.status === "restricted" && member.is_member !== false
            ? "member"
            : "left",
      };
    }
    return member;
  }

  /** The member's state, storing (and logging) a restriction or ban that ended. */
  function memberStatus(chat, userId) {
    const id = Number(userId);
    const stored = chat.members.get(id);
    const member = peekMember(chat, id);
    if (stored && member !== stored) {
      // Ended at its until_date, by no call: the timer that ends it runs
      // inside the call that restricted, so it names no request on purpose.
      logEvent(
        chat,
        {
          type: "member",
          userId: id,
          actorId: null,
          reason: "expired",
          old: memberWithoutUser(memberObject(chat, id, stored)),
          new: memberWithoutUser(memberObject(chat, id, member)),
        },
        { requestId: null, at: stored.until_date * 1000 },
      );
      chat.members.set(id, member);
    }
    return member;
  }

  /**
   * The administrator rights this kind of chat has: a channel administrator
   * posts and edits; a group administrator pins, and only a supergroup has
   * topics.
   */
  function chatAdminRights(chat) {
    return ADMIN_RIGHTS.filter((right) =>
      chat.type === "channel"
        ? !GROUP_ONLY_RIGHTS.includes(right) && right !== "can_manage_topics"
        : !CHANNEL_ONLY_RIGHTS.includes(right) &&
          (right !== "can_manage_topics" || chat.type === "supergroup"),
    );
  }

  /** The member's ChatMember object, as the given bot sees it. */
  function chatMemberObject(chat, userId, viewer = null) {
    return memberObject(chat, userId, memberStatus(chat, userId), viewer);
  }

  /**
   * A ChatMember object for one state of a member. can_be_edited belongs to
   * the bot that asks: only the bot that promoted an administrator may edit it.
   */
  function memberObject(chat, userId, member, viewer = null) {
    const user = requireUser(userId);
    const base = { user: userObject(user), status: member.status };
    if (member.status === "administrator") {
      const granted = { ...OWNER_ADMIN_RIGHTS, ...(member.rights ?? {}) };
      const rights = chatAdminRights(chat);
      return {
        ...base,
        can_be_edited: viewer != null && member.promotedBy === viewer.id,
        ...Object.fromEntries(
          rights.map((right) => [right, granted[right] === true]),
        ),
        // The Bot API server still writes the older name beside it
        // (Client.cpp:5837, JsonChatMember).
        can_manage_voice_chats: granted.can_manage_video_chats === true,
        ...(member.customTitle ? { custom_title: member.customTitle } : {}),
      };
    }
    if (member.status === "creator") {
      return { ...base, is_anonymous: member.anonymous === true };
    }
    if (member.status === "restricted") {
      return {
        ...base,
        is_member: member.is_member !== false,
        until_date: member.until_date ?? 0,
        ...member.permissions,
      };
    }
    if (member.status === "kicked") {
      return { ...base, until_date: member.until_date ?? 0 };
    }
    return base;
  }

  /**
   * A ChatMember without its user and can_be_edited, which belongs to the bot
   * that asks: a member's state as the event log and the viewer show it.
   */
  function memberWithoutUser({ user: _user, can_be_edited: _edited, ...rest }) {
    return rest;
  }

  /** Whether a member state is in the chat. */
  function inChatState(member) {
    return (
      ["member", "administrator", "creator"].includes(member.status) ||
      (member.status === "restricted" && member.is_member !== false)
    );
  }

  function isInChat(chat, userId) {
    return inChatState(memberStatus(chat, userId));
  }

  /** isInChat with nothing written (peekMember). */
  function peekInChat(chat, userId) {
    return inChatState(peekMember(chat, userId));
  }

  /** Whether a member holds an administrator right (a creator holds all). */
  function hasRight(chat, userId, right) {
    const member = memberStatus(chat, userId);
    if (member.status === "creator") return true;
    if (member.status !== "administrator") return false;
    return chatMemberObject(chat, userId)[right] === true;
  }

  /**
   * TDLib drops the rights this kind of chat does not have before the server
   * checks the rest; with none left, the user stays a member
   * (DialogParticipant.cpp AdministratorRights and Administrator). A channel
   * has no anonymous administrators: is_anonymous is dropped there too,
   * though the Bot API still writes it (json_store_administrator_rights).
   */
  function dropRightsChatLacks(chat, rights) {
    const kept = chatAdminRights(chat);
    for (const right of ADMIN_RIGHTS) {
      if (!kept.includes(right)) rights[right] = false;
    }
    if (chat.type === "channel") rights.is_anonymous = false;
    return rights;
  }

  /**
   * The custom title an administrator keeps when their rights are edited:
   * TDLib's channels.editAdmin leaves the rank out (EditChannelAdminQuery,
   * flags 0), and the title changes only through
   * messages.editChatParticipantRank (set_dialog_participant_rank).
   */
  function keptTitle(current) {
    return current.status === "administrator" && current.customTitle
      ? { customTitle: current.customTitle }
      : {};
  }

  /** Whether a promotion grants a right the promoter does not hold. */
  function grantsRightNotHeld(chat, rights, promoterId) {
    return Object.entries(rights).some(
      ([right, granted]) =>
        granted &&
        right !== "is_anonymous" &&
        right !== "can_manage_chat" &&
        !hasRight(chat, promoterId, right),
    );
  }

  function chatKind(chat) {
    return chat.type === "channel" || chat.type === "group"
      ? chat.type
      : "supergroup";
  }

  /**
   * Refuse a call to a group or channel the way Telegram's Bot API server does
   * once the method has read its other arguments (Client.cpp check_chat and
   * check_chat_access): a chat the bot was never in is not found; a bot
   * kicked from or no longer in a supergroup or channel is refused even
   * reads; in a basic group a bot that left or was removed may still make the
   * calls that only read (`readOnly`, AccessRights::Read), but nothing else.
   * An upgraded basic group answers with the new chat id, except to getChat,
   * leaveChat and the source of a forward, copy or reply (`readsUpgraded`).
   */
  function checkChatAccess(chat, caller, { readOnly, readsUpgraded } = {}) {
    if (!chat.members.has(caller.id)) {
      throw new TelegramError(400, "Bad Request: chat not found");
    }
    if (chat.migratedTo != null && !readsUpgraded) {
      throw new TelegramError(
        400,
        "Bad Request: group chat was upgraded to a supergroup chat",
        { migrate_to_chat_id: chat.migratedTo },
      );
    }
    if (chat.type === "group" && readOnly) return;
    if (memberStatus(chat, caller.id).status === "kicked") {
      throw new TelegramError(
        403,
        `Forbidden: bot was kicked from the ${chatKind(chat)} chat`,
      );
    }
    if (!isInChat(chat, caller.id)) {
      throw new TelegramError(
        403,
        `Forbidden: bot is not a member of the ${chatKind(chat)} chat`,
      );
    }
  }

  /** Refuse a bot's send the way Telegram does when it may not post there. */
  function requireCanSend(chat, caller, what = "text messages") {
    // A private chat is the caller's own with the user (botChat). One opened
    // only for a join request stays open while the request may be answered.
    if (chat.type === "private") {
      if (joinRequestContact(chat.id, caller)) return;
      if (chat.contactOnly) {
        throw new TelegramError(
          403,
          "Forbidden: bot can't initiate conversation with a user",
        );
      }
      return;
    }
    const member = memberStatus(chat, caller.id);
    if (
      chat.type === "channel" &&
      !hasRight(chat, caller.id, "can_post_messages")
    ) {
      throw new TelegramError(
        400,
        "Bad Request: need administrator rights in the channel chat",
      );
    }
    if (
      member.status === "restricted" &&
      member.permissions?.can_send_messages !== true
    ) {
      throw new TelegramError(
        400,
        `Bad Request: not enough rights to send ${what} to the chat`,
      );
    }
  }

  /**
   * A send's message_thread_id as Client::get_forum_topic_id reads it: its
   * leading digits, 0 (none) when it has none or is negative.
   */
  function topicParam(p) {
    return clampedInteger(p.message_thread_id, 0, 0, 2 ** 31 - 1);
  }

  /**
   * A chat's topics by id, or null when it has none: a forum supergroup's,
   * or, in threaded mode, those of a bot's private chat with a user ("bot
   * forums", https://core.telegram.org/api/forum). Both sides see the same
   * topics, each its own private chat's.
   */
  function topicsOf(chat) {
    if (chat.type !== "private") return chat.topics ?? null;
    const record =
      [...bots.values()].find((each) => each.id === chat.botId) ??
      deletedBots.get(chat.botId);
    return record?.topicsEnabled ? (chat.topics ?? new Map()) : null;
  }

  /**
   * A send into a forum names a topic that exists, or none (General). In a
   * private chat any topic id is looked up, and none is found while the bot
   * is not in threaded mode (Client.cpp check_message_topic, which answers
   * every failure of getForumTopic so).
   */
  function requireTopic(chat, threadId) {
    if (!threadId) return;
    const topics = topicsOf(chat);
    if (!topics && chat.type !== "private") return;
    if (!topics?.has(Number(threadId))) {
      throw new TelegramError(400, "Bad Request: message thread not found");
    }
  }

  /**
   * The topic of a message that answers `replied` and names no topic itself:
   * the answered message's, as Telegram finds it from reply_to_msg_id
   * (https://core.telegram.org/api/forum#interacting-within-topics, where
   * top_msg_id only stands in for a message deleted meanwhile).
   */
  function threadOfReply(chat, replied) {
    return replied?.is_topic_message &&
      topicsOf(chat)?.has(replied.message_thread_id)
      ? replied.message_thread_id
      : 0;
  }

  /**
   * The forum a topic method names. telegram-bot-api checks the chat for
   * writing (Client.cpp process_close_forum_topic_query and its kin), then
   * TDLib refuses a chat that is no forum (ForumTopicManager.cpp is_forum).
   */
  function forumChat(p, caller, { privateToo = false } = {}) {
    const chat = botChat(p.chat_id, caller);
    if (!topicsOf(chat)) {
      throw new TelegramError(400, "Bad Request: the chat is not a forum");
    }
    if (chat.type === "private" && !privateToo) {
      throw new TelegramError(
        400,
        "Bad Request: the chat is not a supergroup forum",
      );
    }
    return chat;
  }

  /**
   * A topic's name as TDLib sends it: cleaned as a chat title and cut to 128
   * characters (clean_name with MAX_FORUM_TOPIC_TITLE_LENGTH).
   */
  function topicTitle(name) {
    const title = trimSpaces(
      stripEmpty(name, 128).replace(/[ \n\u00a0]+/g, " "),
    );
    if (!title) {
      throw new TelegramError(400, "Bad Request: name must be non-empty");
    }
    return title;
  }

  /**
   * Creates a topic: a service message, whose id is the topic's
   * (https://core.telegram.org/api/forum). `implicit` marks a name its maker
   * did not choose. The first message of a new account would get id 1, the
   * General topic's, so a topic never takes that one here.
   */
  function addTopic(chat, creator, name, { implicit = false } = {}) {
    if (
      chat.type === "private" &&
      (accountMessageIds.get(Number(chat.botId)) ?? 1) === 1
    ) {
      takeMessageId(chat);
    }
    const message = addMessage(chat, creator, {
      forum_topic_created: {
        name,
        icon_color: TOPIC_COLOR,
        ...(implicit ? { is_name_implicit: true } : {}),
      },
      is_topic_message: true,
    });
    message.message_thread_id = message.message_id;
    (chat.topics ??= new Map()).set(message.message_id, {
      name,
      creatorId: creator.id,
      ...(implicit ? { implicit: true } : {}),
    });
    return message;
  }

  /**
   * createForumTopic, in a forum supergroup or a private chat (TDLib
   * create_forum_topic). The bot gets the service message of its own topic
   * too (Client.cpp need_skip_update_message keeps messageForumTopicCreated).
   * UNVERIFIED: the color of a topic made without one; here the first of the
   * six the Bot API docs list. Not modeled, as in editTopic: custom emoji
   * icons; and the answer to a color not listed is in no source.
   */
  function createTopic(p, caller) {
    const chat = botChat(p.chat_id, caller, { send: true });
    if (!topicsOf(chat)) {
      throw new TelegramError(400, "Bad Request: the chat is not a forum");
    }
    if (
      chat.type !== "private" &&
      !hasRight(chat, caller.id, "can_manage_topics")
    ) {
      // TDLib lets a plain member through where the chat's permissions allow
      // everyone to make topics; the Bot API docs ask for an administrator.
      if (chat.permissions?.can_manage_topics) {
        throw unimplementedCase(
          "createForumTopic without can_manage_topics where members may create topics",
        );
      }
      throw new TelegramError(
        400,
        "Bad Request: not enough rights to create a topic",
      );
    }
    const name = topicTitle(String(p.name ?? ""));
    const color = clampedInteger(p.icon_color, 0, 0, 1_000_000_000);
    if (color > 0xffffff) {
      throw new TelegramError(400, "Bad Request: invalid icon color specified");
    }
    if (color !== 0 && !TOPIC_COLORS.has(color)) {
      throw unimplementedCase("createForumTopic with an icon_color not listed");
    }
    if (emojiIdParam(p.icon_custom_emoji_id) !== "0") {
      throw unimplementedCase("createForumTopic with icon_custom_emoji_id");
    }
    const message = addTopic(chat, caller, name);
    if (color !== 0) message.forum_topic_created.icon_color = color;
    void emit("message", message, pairRecipients(chat));
    return {
      message_thread_id: message.message_id,
      name,
      icon_color: message.forum_topic_created.icon_color,
    };
  }

  /**
   * Deletes a topic with all its messages, its creation message included
   * (https://core.telegram.org/api/forum), and the draft shown in it.
   */
  function removeTopic(chat, id, deletion) {
    for (const entry of chat.messages.values()) {
      if (
        !entry.deleted &&
        (entry.message.message_id === id ||
          entry.message.message_thread_id === id)
      ) {
        entry.deleted = true;
        entry.deletion = deletion;
      }
    }
    chat.topics.delete(id);
    chat.drafts?.delete(id);
    messageRewrites += 1;
    appliedCheckpoint();
    waits.notify();
  }

  /**
   * setMySettings (Bot API 10.3): every setting named changes, or none does.
   * A setting this server does not model is taken when it asks for what the
   * server does anyway, and is otherwise reported as unimplemented.
   */
  function changeSettings(record, p) {
    const given = (name) => p[name] !== undefined;
    if (
      given("callback_query_mode") &&
      !["default", "auto", "inline"].includes(p.callback_query_mode)
    ) {
      throw new TelegramError(
        400,
        "Bad Request: unsupported callback query mode specified",
      );
    }
    const share = clampedInteger(
      p.inline_feedback_share_denominator,
      0,
      -(2 ** 31),
      2 ** 31 - 1,
    );
    if (![0, 1, 10, 100, 1000].includes(share)) {
      throw new TelegramError(
        400,
        "Bad Request: invalid share denominator specified",
      );
    }
    const unmodeled = Object.keys(FIXED_SETTINGS).find(
      (name) => given(name) && isTrue(p[name]) !== FIXED_SETTINGS[name],
    );
    const other =
      unmodeled ??
      (share !== 0
        ? "inline_feedback_share_denominator"
        : given("inline_query_placeholder") && p.inline_query_placeholder !== ""
          ? "inline_query_placeholder"
          : (p.callback_query_mode ?? "default") !== "default"
            ? "callback_query_mode"
            : null);
    if (other) throw unimplementedCase(`setMySettings with ${other}`);
    const set = (name, change) => {
      if (given(name)) change(isTrue(p[name]));
    };
    set("can_join_groups", (on) => (record.canJoinGroups = on));
    set("can_read_all_group_messages", (on) => (record.privacyMode = !on));
    set("supports_join_request_queries", (on) => {
      record.joinRequestQueries = on;
    });
    set("has_topics_enabled", (on) => (record.topicsEnabled = on));
    set("allows_users_to_create_topics", (on) => {
      record.usersCreateTopics = on;
    });
    set("has_topic_sidebar", (on) => (record.topicSidebar = on));
    set("can_manage_bots", (on) => (record.managesBots = on));
    appliedCheckpoint();
    waits.notify();
    return true;
  }

  /**
   * A topic by its id: 1 is the General topic every forum has
   * (https://core.telegram.org/api/forum), kept apart from the topics
   * created by a forum_topic_created message.
   */
  function forumTopic(chat, id) {
    if (id === 1) {
      chat.generalTopic ??= { name: "General", closed: false, hidden: false };
      return chat.generalTopic;
    }
    return chat.topics.get(id) ?? null;
  }

  /**
   * Whether a bot may manage a topic with `method`, and the refusal when it
   * may not. With the right (can_manage_topics, or can_delete_messages to
   * delete) TDLib passes the call on to Telegram, which answers
   * TOPIC_ID_INVALID for a topic that does not exist
   * (https://core.telegram.org/method/channels.editForumTopic,
   * channels.deleteTopicHistory). So it does for the topic's creator,
   * whom the Bot API docs let close, reopen and edit it without the right,
   * but not delete it (`creatorMay`).
   * Without the right TDLib refuses a topic it knows that the bot did not
   * create (ForumTopicManager.cpp toggle_forum_topic_is_closed,
   * edit_forum_topic, delete_forum_topic). It knows a topic once a send
   * named it (Client.cpp check_message_topic loads it with getForumTopic),
   * but may also have learned it from fetched messages (MessagesInfo.cpp
   * get_messages_info, on_get_forum_topic_infos), and otherwise passes the
   * call on to Telegram, whose answer no source gives. Any other case is
   * reported as unimplemented.
   */
  function requireTopicRights(
    chat,
    caller,
    id,
    right,
    refusal,
    method,
    creatorMay = true,
  ) {
    if (id <= 0) {
      throw new TelegramError(
        400,
        "Bad Request: invalid forum topic identifier specified",
      );
    }
    if (chat.type === "private") {
      // The bot manages every topic of its private chats, needing no right
      // (https://core.telegram.org/api/forum#managing-topics).
      const topic = topicsOf(chat)?.get(id);
      if (!topic) throw new TelegramError(400, "Bad Request: TOPIC_ID_INVALID");
      return topic;
    }
    const topic = forumTopic(chat, id);
    const creator = id !== 1 && topic != null && topic.creatorId === caller.id;
    if (hasRight(chat, caller.id, right) || (creator && creatorMay)) {
      if (!topic) throw new TelegramError(400, "Bad Request: TOPIC_ID_INVALID");
      return topic;
    }
    if (creator) {
      throw unimplementedCase(
        `${method} without ${right} on a topic the bot created`,
      );
    }
    if (id !== 1 && topic?.knownTo?.includes(caller.id)) {
      throw new TelegramError(400, `Bad Request: ${refusal}`);
    }
    throw unimplementedCase(
      id === 1 && method.includes("General")
        ? `${method} without ${right}`
        : `${method} without ${right} on a topic the bot has not sent to`,
    );
  }

  /**
   * A topic's service message from the bot, in the topic (the General
   * topic's messages have no message_thread_id: Client.cpp
   * get_forum_topic_id), answering its creation message (topicReply). The bot that made the change gets it too
   * (Client.cpp need_skip_update_message keeps outgoing
   * messageForumTopicEdited, IsClosedToggled and IsHiddenToggled).
   */
  function topicService(chat, caller, id, fields) {
    const message = addMessage(chat, caller, {
      ...fields,
      ...(id !== 1 ? { message_thread_id: id, is_topic_message: true } : {}),
    });
    void emit("message", message, pairRecipients(chat));
  }

  /**
   * Closes or reopens a topic: TOPIC_NOT_MODIFIED when it already is so,
   * which TDLib passes on to a bot (ForumTopicManager.cpp EditForumTopicQuery
   * on_error). Reopening the General topic unhides it, as the Bot API docs
   * say (reopenGeneralForumTopic). Its service message is then
   * forum_topic_reopened: TDLib shows an edit that both unhides and reopens
   * a topic as messageForumTopicIsClosedToggled, not as IsHiddenToggled
   * (ForumTopicEditedData.cpp:11-13,
   * get_edited_data_message_content_object).
   */
  function toggleTopicClosed(chat, caller, id, closed, method) {
    const topic = requireTopicRights(
      chat,
      caller,
      id,
      "can_manage_topics",
      "not enough rights to close or open the topic",
      method,
    );
    if (topic.closed === closed) {
      throw new TelegramError(400, "Bad Request: TOPIC_NOT_MODIFIED");
    }
    topic.closed = closed;
    if (id === 1 && !closed) topic.hidden = false;
    topicService(chat, caller, id, {
      [closed ? "forum_topic_closed" : "forum_topic_reopened"]: {},
    });
    return true;
  }

  /**
   * Renames a topic (TDLib edit_forum_topic): an empty name keeps it, and
   * with no icon either nothing is sent (topicTitle cleans the name).
   * Telegram answers TOPIC_NOT_MODIFIED to a change to nothing new, and
   * GENERAL_MODIFY_ICON_FORBIDDEN to an icon for the General topic
   * (https://core.telegram.org/method/channels.editForumTopic).
   * Not modeled: a custom emoji icon. Topics here have none, so removing it
   * changes nothing, and setting one gets the answer to a method this server
   * lacks.
   */
  function editTopic(chat, caller, id, name, editIcon, iconId, method) {
    const topic = requireTopicRights(
      chat,
      caller,
      id,
      "can_manage_topics",
      "not enough rights to edit the topic",
      method,
    );
    const editTitle = name !== "";
    const title = editTitle ? topicTitle(name) : "";
    if (!editTitle && !editIcon) return true;
    if (editIcon && iconId !== "0") {
      throw unimplementedCase("editForumTopic with icon_custom_emoji_id");
    }
    if (editIcon && id === 1) {
      throw new TelegramError(400, "Bad Request: GENERAL_MODIFY_ICON_FORBIDDEN");
    }
    if (!editTitle || title === topic.name) {
      throw new TelegramError(400, "Bad Request: TOPIC_NOT_MODIFIED");
    }
    topic.name = title;
    delete topic.implicit;
    topicService(chat, caller, id, { forum_topic_edited: { name: title } });
    return true;
  }

  /**
   * The custom emoji id td::to_integer reads (its leading digits; none is 0),
   * as text so a 64-bit id stays exact.
   */
  function emojiIdParam(value) {
    const digits = /^\d*/.exec(String(value ?? ""))[0].replace(/^0+/, "");
    return digits === "" ? "0" : digits;
  }

  /**
   * A closed topic takes no messages, but from administrators with
   * can_manage_topics and the topic's creator ("preventing further messages
   * from being sent to the topic", https://core.telegram.org/api/forum; who
   * still may, as TDLib's can_send_message_to_forum_topic decides).
   * Telegram's error is 406 TOPIC_CLOSED
   * (https://core.telegram.org/method/messages.sendMessage), which reaches a
   * bot as Bad Request (Client.cpp fail_query_with_error). A message in no
   * topic goes to the General topic.
   */
  function requireOpenTopic(chat, userId, threadId, refuse) {
    // Topics of private chats can't be closed.
    if (!chat.topics || chat.type === "private") return;
    const topic = forumTopic(chat, threadId || 1);
    if (
      topic?.closed &&
      topic.creatorId !== userId &&
      !hasRight(chat, userId, "can_manage_topics")
    ) {
      refuse("TOPIC_CLOSED");
    }
  }

  /** Hides or unhides a forum's General topic. */
  function toggleGeneralHidden(p, caller, hidden) {
    const chat = forumChat(p, caller);
    if (!hasRight(chat, caller.id, "can_manage_topics")) {
      throw new TelegramError(
        400,
        "Bad Request: not enough rights to close or open the topic",
      );
    }
    const topic = forumTopic(chat, 1);
    if (topic.hidden === hidden) {
      throw new TelegramError(400, "Bad Request: TOPIC_NOT_MODIFIED");
    }
    topic.hidden = hidden;
    if (hidden) topic.closed = true;
    topicService(chat, caller, 1, {
      [hidden ? "general_forum_topic_hidden" : "general_forum_topic_unhidden"]:
        {},
    });
    return true;
  }

  function unpinTopic(p, caller, id) {
    const chat = botChat(p.chat_id, caller);
    if (id === 0) {
      throw new TelegramError(
        400,
        "Bad Request: invalid forum topic identifier specified",
      );
    }
    requirePinRights(chat, caller);
    // Telegram unpins every message of a private chat without topics, whatever
    // topic is named.
    if (chat.type === "private" && !topicsOf(chat)) {
      return methods.unpinAllChatMessages(p, caller);
    }
    if (!topicsOf(chat)) {
      throw new TelegramError(400, "Bad Request: chat doesn't have topics");
    }
    if (chat.type === "private" && !chat.topics?.has(id)) {
      throw unimplementedCase(
        "unpinning the messages of no topic of a private chat",
      );
    }
    const inTopic = (messageId) => {
      const message = chat.messages.get(messageId)?.message;
      return id === 1
        ? message?.message_thread_id === undefined
        : message?.message_thread_id === id || messageId === id;
    };
    chat.pinned = (chat.pinned ?? []).filter((each) => !inTopic(each));
    logEvent(chat, {
      type: "unpin",
      messageId: null,
      all: true,
      botId: caller.id,
    });
    return true;
  }

  /** banChatSenderChat (`ban`) or unbanChatSenderChat. */
  function senderChatBan(p, caller, ban) {
    const chat = botChat(p.chat_id, caller);
    const senderId = actorChatId(p.sender_chat_id);
    if (chat.type === "private") {
      throw new TelegramError(
        400,
        ban
          ? "Bad Request: can't ban members in private chats"
          : "Bad Request: chat member status can't be changed in private chats",
      );
    }
    // A user's id is their private chat's: TDLib bans or unbans the user as
    // banChatMember and unbanChatMember do, with the until_date the Bot API
    // server reads for a ban (Client.cpp process_ban_chat_sender_chat_query).
    // In a basic group setting the user's status to left removes them, the
    // way a ban does there (DialogParticipantManager.cpp
    // set_dialog_participant_status, set_chat_participant_status,
    // ban_dialog_participant: delete_chat_participant). For a chat the docs
    // list no until_date: a banned chat stays banned "Until the chat is
    // unbanned" (https://core.telegram.org/bots/api#banchatsenderchat). The
    // Bot API server still passes one on, and no source shows what
    // Telegram's server does with it, so a chat's ban with one is refused as
    // a method this server does not have.
    if (senderId > 0) {
      const params = { chat_id: p.chat_id, user_id: senderId };
      if (ban || chat.type === "group") {
        return methods.banChatMember(
          ban ? { ...params, until_date: p.until_date } : params,
          caller,
        );
      }
      return methods.unbanChatMember(params, caller);
    }
    if (chat.type === "group") {
      if (!ban) return true;
      throw new TelegramError(400, "Bad Request: can't ban chats in basic groups");
    }
    const sender = chats.get(senderId);
    if (!sender) throw new TelegramError(400, "Bad Request: member not found");
    if (sender.type === "group") {
      throw new TelegramError(400, "Bad Request: can't restrict the chat");
    }
    requireRight(
      chat,
      caller,
      "can_restrict_members",
      "not enough rights to restrict/unrestrict chat member",
    );
    if (ban && clampedInteger(p.until_date, 0, -(2 ** 31), 2 ** 31 - 1) !== 0) {
      throw unimplementedCase("banChatSenderChat with until_date for a chat");
    }
    chat.bannedSenderChats ??= [];
    chat.bannedSenderChats = chat.bannedSenderChats.filter(
      (id) => id !== senderId,
    );
    if (ban) chat.bannedSenderChats.push(senderId);
    appliedCheckpoint();
    waits.notify();
    return true;
  }

  /** A group pins with can_pin_messages, a channel with can_edit_messages. */
  function requirePinRights(chat, caller) {
    if (chat.type === "private") return;
    const right =
      chat.type === "channel" ? "can_edit_messages" : "can_pin_messages";
    if (!hasRight(chat, caller.id, right)) {
      throw new TelegramError(
        400,
        "Bad Request: not enough rights to manage pinned messages in the chat",
      );
    }
  }

  /**
   * The most recent pinned message by sending date, which getChat shows and
   * unpinChatMessage without message_id unpins. chat.pinned is kept newest
   * first by message id, which follows the sending date.
   */
  function latestPin(chat) {
    return (chat.pinned ?? [])
      .map((id) => chat.messages.get(id))
      .find((entry) => entry && !entry.deleted);
  }

  /** A pinned message as the Bot API shows it: without reply_to_message. */
  function pinnedMessage(message) {
    const { reply_to_message: _reply, ...pinned } = message;
    return pinned;
  }

  /**
   * Pin a message for whoever pinned it, keeping chat.pinned newest first.
   * Returns the pinned_message service message Telegram posts for the pin.
   */
  function pin(chat, entry, from) {
    const id = entry.message.message_id;
    chat.pinned = [...new Set([id, ...(chat.pinned ?? [])])].sort(
      (a, b) => b - a,
    );
    return addMessage(chat, from, {
      pinned_message: pinnedMessage(entry.message),
    });
  }

  /**
   * Whether the user may post, given their own and the chat's permissions. A
   * channel's subscribers have none: TDLib keeps no member permissions in a
   * broadcast channel (RestrictedRights with ChannelType::Broadcast).
   */
  function canPost(chat, userId, permission = "can_send_messages") {
    const member = memberStatus(chat, userId);
    if (!isInChat(chat, userId)) return false;
    if (["creator", "administrator"].includes(member.status)) return true;
    if (chat.type === "channel") return false;
    if (
      member.status === "restricted" &&
      member.permissions[permission] !== true
    ) {
      return false;
    }
    return chat.permissions[permission] === true;
  }

  /** promoteChatMember and unbanChatMember work only there. */
  function requireSupergroupOrChannel(chat) {
    if (["group", "private"].includes(chat.type)) {
      throw new TelegramError(
        400,
        "Bad Request: method is available only in supergroup and channel chats",
      );
    }
  }

  /** Refuse a bot without the right, with the text TDLib gives for the call. */
  function requireRight(chat, caller, right, description) {
    if (!hasRight(chat, caller.id, right)) {
      throw new TelegramError(400, `Bad Request: ${description}`);
    }
  }

  /**
   * until_date as Client::get_integer_arg reads it: its leading digits, then
   * 0 (forever) unless it is 30 seconds to 366 days away.
   */
  function restrictionUntil(value) {
    const until = clampedInteger(value, 0, -(2 ** 31), 2 ** 31 - 1);
    const duration = until - Math.floor(clock.now() / 1000);
    return duration < 30 || duration > 366 * 86400 ? 0 : until;
  }

  function requireDeleteRights(chat, entry, caller) {
    const age = Math.floor(clock.now() / 1000) - entry.message.date;
    if (
      age >= 48 * 3600 ||
      entry.message.supergroup_chat_created ||
      entry.message.channel_chat_created ||
      entry.message.forum_topic_created ||
      (chat.type === "private" && entry.message.dice && age <= 24 * 3600)
    ) {
      throw new TelegramError(400, "Bad Request: message can't be deleted");
    }
    if (chat.type === "private") return;
    const own = entry.author === caller.id;
    const allowed =
      hasRight(chat, caller.id, "can_delete_messages") ||
      (chat.type === "group" &&
        memberStatus(chat, caller.id).status === "administrator") ||
      (own &&
        (chat.type !== "channel" ||
          hasRight(chat, caller.id, "can_post_messages")));
    if (!allowed)
      throw new TelegramError(400, "Bad Request: message can't be deleted");
  }

  /**
   * Telegram refuses to restrict or remove the chat owner, an administrator
   * or the bot itself.
   */
  function assertCanModerate(chat, userId, { self, caller = bot } = {}) {
    if (Number(userId) === caller.id && self) {
      throw new TelegramError(400, `Bad Request: ${self}`);
    }
    // A basic group removes members through messages.deleteChatUser, which
    // answers a non-administrator with CHAT_ADMIN_REQUIRED.
    requireRight(
      chat,
      caller,
      "can_restrict_members",
      chat.type === "group"
        ? "CHAT_ADMIN_REQUIRED"
        : "not enough rights to restrict/unrestrict chat member",
    );
    const status = memberStatus(chat, userId).status;
    if (status === "creator") {
      throw new TelegramError(400, "Bad Request: can't remove chat owner");
    }
    if (status === "administrator") {
      throw new TelegramError(
        400,
        "Bad Request: user is an administrator of the chat",
      );
    }
  }

  /**
   * Make the user a member again. A restriction outlives leaving and
   * rejoining on Telegram, so a restricted user comes back restricted.
   * `link` is the invite link they joined through, if any; it is kept apart
   * from the member's status, which restricting or promoting them replaces.
   */
  function admit(chat, userId, link = null) {
    const current = memberStatus(chat, userId);
    chat.members.set(
      Number(userId),
      current.status === "restricted"
        ? { ...current, is_member: true }
        : { status: "member" },
    );
    if (link) chat.joinedVia.set(Number(userId), link);
    else chat.joinedVia.delete(Number(userId));
  }

  /** A private chat has none (TDLib can_manage_dialog_join_requests). */
  function requireJoinRequests(chat) {
    if (chat.type === "private") {
      throw new TelegramError(
        400,
        "Bad Request: the chat can't have join requests",
      );
    }
  }

  /** Managing invite links needs the can_invite_users administrator right. */
  function requireInviteRights(chat, caller) {
    if (chat.type === "private") {
      throw new TelegramError(
        400,
        "Bad Request: can't invite members to a private chat",
      );
    }
    if (!hasRight(chat, caller.id, "can_invite_users")) {
      throw new TelegramError(
        400,
        "Bad Request: not enough rights to manage chat invite link",
      );
    }
  }

  /**
   * Store an invite link of the caller's: a new one, https://t.me/+ and an
   * opaque hash, or the edited `fields.invite_link`.
   */
  function addInviteLink(chat, caller, fields = {}) {
    const invite = {
      invite_link:
        fields.invite_link ??
        `https://t.me/+${randomBytes(12).toString("base64url")}`,
      ...(fields.name ? { name: fields.name } : {}),
      creator: userObject(caller),
      ...(fields.expire_date ? { expire_date: fields.expire_date } : {}),
      ...(fields.member_limit ? { member_limit: fields.member_limit } : {}),
      creates_join_request: fields.creates_join_request === true,
      is_primary: fields.is_primary === true,
      is_revoked: false,
    };
    chat.inviteLinks.set(invite.invite_link, invite);
    return invite;
  }

  /**
   * Each administrator has a primary link of their own; a new one revokes
   * only that administrator's previous one.
   */
  function replacePrimaryLink(chat, caller) {
    for (const invite of chat.inviteLinks.values()) {
      if (invite.is_primary && invite.creator.id === caller.id) {
        invite.is_revoked = true;
      }
    }
    return addInviteLink(chat, caller, { is_primary: true });
  }

  /** The caller's current primary link, generated when it has none. */
  function primaryLink(chat, caller) {
    const current = [...chat.inviteLinks.values()].find(
      (invite) =>
        invite.is_primary &&
        !invite.is_revoked &&
        invite.creator.id === caller.id,
    );
    return current ?? replacePrimaryLink(chat, caller);
  }

  /**
   * The fields of a link to create or edit, read as Telegram's server reads
   * them: one left out takes its default, a negative expire_date is 0 and
   * member_limit is clamped to 0-100000 (Client::get_integer_arg).
   */
  function inviteLinkFields(p) {
    const fields = {
      name: p.name ? String(p.name) : "",
      expire_date: Math.max(0, Math.trunc(Number(p.expire_date)) || 0),
      member_limit: Math.min(
        100000,
        Math.max(0, Math.trunc(Number(p.member_limit)) || 0),
      ),
      creates_join_request: isTrue(p.creates_join_request),
    };
    if (fields.creates_join_request && fields.member_limit) {
      throw new TelegramError(
        400,
        "Bad Request: member limit can't be specified for links requiring administrator approval",
      );
    }
    return fields;
  }

  /**
   * Whether a link no longer admits anyone: revoked, past its expire_date, or
   * already holding member_limit members who joined through it.
   */
  function inviteExpired(chat, invite) {
    if (invite.is_revoked) return true;
    if (invite.expire_date && invite.expire_date <= now()) return true;
    if (!invite.member_limit) return false;
    const members = [...chat.joinedVia].filter(
      ([id, link]) => link === invite.invite_link && isInChat(chat, id),
    );
    return members.length >= invite.member_limit;
  }

  /**
   * A bot sees a link another administrator created with the second half of
   * its hash replaced by "..." (ChatInviteLink.invite_link).
   */
  function inviteLinkSeenBy(record, payload) {
    const invite = payload?.invite_link;
    if (!invite || typeof invite !== "object") return payload;
    if (invite.creator.id === record.id) return payload;
    const hash = invite.invite_link.slice("https://t.me/+".length);
    return {
      ...payload,
      invite_link: {
        ...invite,
        invite_link: `https://t.me/+${hash.slice(0, hash.length / 2)}...`,
      },
    };
  }

  /**
   * Send a chat_member update only when the member actually changed. `before`
   * is the member's state from memberStatus; a change stores a new state.
   */
  function memberChanged(chat, userId, before, actor, extra) {
    const after = chatMemberObject(chat, userId);
    if (
      JSON.stringify(memberObject(chat, userId, before)) ===
      JSON.stringify(after)
    )
      return Promise.resolve();
    scheduleExpiry(chat, userId);
    appliedCheckpoint();
    waits.notify();
    return emitMemberChange(chat, userId, before, actor, extra);
  }

  /**
   * Apply allowed_updates as Telegram's Bot API server reads it
   * (telegram-bot-api Client::get_allowed_update_types): names in any case,
   * unknown names skipped, the default set when no name is known or the list
   * is empty, and no change for anything that is not a list of strings.
   */
  function subscribe(record, value) {
    if (!Array.isArray(value) || value.some((name) => typeof name !== "string"))
      return;
    const names = new Set(value.map((name) => name.toLowerCase()));
    const known = UPDATE_TYPES.filter((type) => names.has(type));
    const isDefault =
      known.length === 0 ||
      UPDATE_TYPES.every(
        (type) => names.has(type) !== DEFAULT_EXCLUDED_UPDATES.includes(type),
      );
    record.subscription = isDefault ? null : known;
  }

  function allowed(record, type) {
    return record.subscription
      ? record.subscription.includes(type)
      : !DEFAULT_EXCLUDED_UPDATES.includes(type);
  }

  /**
   * Deliver an update to the bots that receive it: those in the group or
   * channel it happened in, the bot a private chat is with, or the bots named.
   * A channel's messages go out as channel_post and edited_channel_post.
   */
  function emit(type, payload, { to = null, except = null } = {}) {
    waits.notify();
    const chatId = payload?.chat?.id ?? payload?.message?.chat?.id;
    const chat = chatId == null ? null : chats.get(Number(chatId));
    const kind =
      chat?.type === "channel" ? (CHANNEL_UPDATES[type] ?? type) : type;
    // The stored message an update is about: the very one for a new message.
    const stored = chat?.messages.get(payload?.message_id);
    const entry =
      type === "edited_message" || stored?.message === payload ? stored : null;
    const privateTo =
      chat && type === "message" ? privacyRecipient(chat, payload) : undefined;
    // A bot in privacy mode gets the edits of only the messages it received.
    const hears = (record) =>
      type === "edited_message"
        ? !inPrivacyMode(chat, record) ||
          (entry?.receivedBy ?? []).includes(record.id)
        : privateTo === undefined ||
          !inPrivacyMode(chat, record) ||
          privateTo === record.id;
    const recipients = (
      to ??
      (chat
        ? [...bots.values()].filter(
            (record) => record.id !== except && isInChat(chat, record.id),
          )
        : [bot])
    ).filter(
      (record) => !chat || (receives(chat, record, type) && hears(record)),
    );
    if (entry && type === "message") {
      entry.privacyTo = privateTo;
      entry.receivedBy = recipients.map((record) => record.id);
    }
    return Promise.all(
      recipients.map((record) => emitTo(record, kind, payload)),
    );
  }

  /**
   * Whether a bot reads a group in privacy mode: privacy mode is on and it is
   * not an administrator there, since "bot admins always receive all
   * messages" (https://core.telegram.org/bots/features#privacy-mode).
   */
  function inPrivacyMode(chat, record) {
    return (
      record.privacyMode &&
      (chat.type === "group" || chat.type === "supergroup") &&
      !["administrator", "creator"].includes(memberStatus(chat, record.id).status)
    );
  }

  /**
   * The one bot in privacy mode a group message reaches, if any (-1 for
   * none), as the Bot API docs list what such a bot receives
   * (https://core.telegram.org/bots/features#privacy-mode,
   * https://core.telegram.org/bots/faq#what-messages-will-my-bot-get): every
   * service message (undefined: every bot gets it); "Commands explicitly meant
   * for them (e.g., /command@this_bot)"; "General commands from users (e.g.
   * /start) if the bot was the last bot to send a message to the group"; and
   * "Replies to any messages implicitly or explicitly meant for this bot".
   * Note that "each particular message can only be available to one
   * privacy-enabled bot at a time" and "Replies have the highest priority", so a reply comes
   * before an explicit command, and that before a general one. Messages sent
   * via a bot (inline mode) are not modeled.
   * Where the docs do not decide, the narrowest reading of their examples: a
   * command is a text message that starts with one, as both examples do; the
   * messages meant for a bot are its own, those it got by these rules, and
   * commands that name it; and a message in a topic does not reply to the topic's
   * creation message, which the Bot API server adds itself (topicReply).
   */
  function privacyRecipient(chat, message) {
    if (chat.type !== "group" && chat.type !== "supergroup") return undefined;
    if (contentType(message) === null) return undefined;
    const candidates = [...bots.values()].filter(
      (record) => isInChat(chat, record.id) && inPrivacyMode(chat, record),
    );
    const candidate = (id) =>
      candidates.some((record) => record.id === id) ? id : undefined;
    const replied = message.reply_to_message;
    const topicStart =
      message.is_topic_message &&
      replied?.message_id === message.message_thread_id;
    if (replied && !topicStart) {
      const entry = chat.messages.get(replied.message_id);
      const meant =
        candidate(replied.from?.id) ??
        candidate(entry?.privacyTo) ??
        candidate(commandTarget(replied, candidates));
      if (meant !== undefined) return meant;
    }
    const target = commandTarget(message, candidates);
    if (target === null) return -1;
    return target === undefined
      ? (candidate(chat.lastBotId) ?? -1)
      : (candidate(target) ?? -1);
  }

  /**
   * The command a text message starts with: null for none, undefined for a
   * general command, or else the id of the bot in `candidates` it names
   * (/command@this_bot), -1 when none is that bot.
   */
  function commandTarget(message, candidates) {
    const command = (message.entities ?? []).find(
      (entity) => entity.type === "bot_command" && entity.offset === 0,
    );
    if (message.text == null || !command) return null;
    const [, name] = message.text.slice(0, command.length).split("@");
    if (name === undefined) return undefined;
    const named = candidates.find(
      (record) =>
        String(record.username ?? "").toLowerCase() === name.toLowerCase(),
    );
    return named ? named.id : -1;
  }

  /**
   * Whether a bot's rights in the chat let it receive this update type: only
   * administrators get chat_member and message_reaction, and only bots with
   * can_invite_users get chat_join_request
   * (https://core.telegram.org/bots/api#update).
   */
  function receives(chat, record, type) {
    if (type === "chat_member" || type === "message_reaction") {
      return ["administrator", "creator"].includes(
        memberStatus(chat, record.id).status,
      );
    }
    if (type === "chat_join_request") {
      return hasRight(chat, record.id, "can_invite_users");
    }
    return true;
  }

  /**
   * Deliver one update to one bot: to its webhook when one is set, otherwise
   * to the queue its getUpdates reads. Resolves once the update has been
   * handed over: queued for getUpdates, its first webhook attempt finished,
   * or held behind an earlier update the webhook refused.
   */
  function emitTo(record, type, payload) {
    return emitOne(record, type, payload).delivered;
  }

  /** Send one update to one bot; says which update_id it got, if any. */
  function emitOne(record, type, payload) {
    if (!allowed(record, type)) {
      return { updateId: null, delivered: Promise.resolve() };
    }
    // Each bot has its own update queue, numbered without gaps.
    record.lastUpdateId += 1;
    const updateId = record.lastUpdateId;
    // Serialised now, so later state changes cannot rewrite a sent update.
    const body = `{"update_id":${updateId},${JSON.stringify(type)}:${seenBy(record, inviteLinkSeenBy(record, payload))}}`;
    // Telegram keeps an update for a day after it happened, a button press
    // or a stopped draft for 150 seconds (the timeouts of telegram-bot-api's add_update calls).
    const happened =
      type === "business_connection"
        ? now()
        : (payload.edit_date ?? payload.date ?? now());
    const chatId = payload?.chat?.id ?? payload?.message?.chat?.id ?? null;
    const queryId =
      type === "callback_query"
        ? payload.id
        : type === "chat_join_request"
          ? (payload.query_id ?? null)
          : null;
    if (queryId != null) queryChats.set(String(queryId), chatId);
    sentUpdates.set(updateKey(record.id, updateId), {
      record,
      body,
      expiresAt: ["callback_query", "stopped_message_generation"].includes(type)
        ? now() + 150
        : happened + 86_400,
      queue: webhookQueue(type, payload, updateId),
      type,
      chatId,
      at: clock.now(),
      queryId,
      // Handed to the bot: returned by getUpdates or posted to its webhook.
      received: false,
      // Given up by Telegram without the bot confirming it.
      dropped: false,
    });
    const update = JSON.parse(body);
    usersNamed(update, record.namedUsers);
    record.queue.push(update);
    if (!record.webhook || stopped) {
      wakePollers(record);
      return { updateId, delivered: Promise.resolve() };
    }
    const delivered = new Promise((handed) => {
      record.sending.set(updateId, {
        receipt: newAttempt(record, updateId),
        delay: 1,
        fails: 0,
        readyAt: clock.now(),
        order: ++readyOrder,
        handed,
      });
    });
    pump(record);
    return { updateId, delivered };
  }

  function updateKey(botId, updateId) {
    return `${botId}:${updateId}`;
  }

  /**
   * The queue an update waits in for the webhook, numbered as Telegram's Bot
   * API server numbers it (telegram-bot-api Client.cpp, the webhook_queue_id
   * of each add_update: an id plus a kind shifted left by 33 bits): messages
   * by chat, member changes, join requests and button presses by user, a
   * poll's updates by poll. One
   * queue's updates arrive in order, one at a time; different queues are
   * delivered at once. Any other update has a queue of its own, numbered
   * after all of these (WebhookActor's unique_queue_id_).
   */
  function webhookQueue(type, payload, updateId) {
    const queue = (id, kind = 0) => BigInt(id) + (BigInt(kind) << 33n);
    switch (type) {
      case "message":
      case "edited_message":
      case "channel_post":
      case "edited_channel_post":
        return queue(payload.chat.id);
      case "callback_query":
        return queue(payload.from.id, 3);
      case "my_chat_member":
        return queue(payload.chat.id, 5);
      case "chat_member":
        return queue(payload.new_chat_member.user.id, 6);
      case "chat_join_request":
        return queue(payload.from.id, 6);
      case "message_reaction":
        return queue(payload.chat.id, 8);
      case "business_connection":
        return queue(payload.user.id, 10);
      case "managed_bot":
        return queue(payload.user.id, 13);
      case "business_message":
      case "edited_business_message":
      case "deleted_business_messages":
        return queue(payload.chat.id, 11);
      case "stopped_message_generation":
        return queue(payload.chat.id, 15);
      case "poll":
        return queue(payload.id);
      case "poll_answer":
        return queue(payload.poll_id);
      default:
        return (1n << 60n) + BigInt(updateId);
    }
  }

  function wakePollers(record) {
    for (const waiter of record.pollWaiters) waiter.wake();
  }

  /** A webhook attempt's receipt, outstanding until the attempt settles. */
  function newAttempt(record, updateId) {
    const attemptKey = `${record.id}:${updateId}`;
    const attempt = (deliveryAttempts.get(attemptKey) ?? 0) + 1;
    deliveryAttempts.set(attemptKey, attempt);
    const receipt = {
      update_id: updateId,
      bot_id: record.id,
      attempt,
      epoch,
      received_at: clock.now(),
      outcome: "queued",
    };
    deliveryJournal.push(receipt);
    deliveryCount += 1;
    attemptsInProgress.set(
      record.id,
      (attemptsInProgress.get(record.id) ?? 0) + 1,
    );
    return receipt;
  }

  function settle(receipt, outcome = receipt.outcome) {
    receipt.outcome = outcome;
    receipt.completed_at = clock.now();
    deliveryCount -= 1;
    attemptsInProgress.set(
      receipt.bot_id,
      attemptsInProgress.get(receipt.bot_id) - 1,
    );
    waits.notify();
  }

  /** The update has gone as far as it can for now; whoever waits may go on. */
  function hand(state) {
    state.handed?.();
    state.handed = null;
  }

  /**
   * Send what the webhook may take now: the first unconfirmed update of each
   * queue that is not waiting to be retried, up to max_connections requests
   * at a time (telegram-bot-api WebhookActor::send_updates). The queue ready
   * longest goes first, then the lowest queue id, as WebhookActor's queues_
   * orders them: an update is ready from when it was loaded, a refused one
   * from when it may be tried again.
   */
  function pump(record) {
    const webhook = record.webhook;
    // Nothing goes out before the host's address is known
    // (WebhookActor::create_new_connections).
    if (stopped || !webhook?.ip_address) return;
    let busy = 0;
    for (const state of record.sending.values()) if (state.request) busy += 1;
    const started = new Set();
    const waiting = new Set();
    const ready = [];
    // Updates pending when the webhook starts are loaded at the same moment.
    let loaded;
    for (const update of record.queue) {
      const { queue } = sentUpdates.get(updateKey(record.id, update.update_id));
      let state = record.sending.get(update.update_id);
      if (!state) {
        loaded ??= { readyAt: clock.now(), order: ++readyOrder };
        state = {
          receipt: newAttempt(record, update.update_id),
          delay: 1,
          fails: 0,
          ...loaded,
        };
        record.sending.set(update.update_id, state);
      }
      if (waiting.has(queue)) hand(state);
      if (started.has(queue) || waiting.has(queue)) continue;
      if (state.retry) {
        waiting.add(queue);
        continue;
      }
      started.add(queue);
      if (!state.request)
        ready.push({ queue, updateId: update.update_id, state });
    }
    ready.sort(
      (a, b) =>
        a.state.readyAt - b.state.readyAt ||
        a.state.order - b.state.order ||
        (a.queue < b.queue ? -1 : 1),
    );
    for (const { updateId, state } of ready) {
      if (busy >= webhook.max_connections) break;
      busy += 1;
      const sending = attempt(record, webhook, updateId, state).catch(
        (error) => {
          deliveryError ??= error;
        },
      );
      deliveries.add(sending);
      sending.finally(() => deliveries.delete(sending));
    }
  }

  /** One attempt to deliver a queued update, then a retry if it failed. */
  async function attempt(record, webhook, updateId, state) {
    const sent = sentUpdates.get(updateKey(record.id, updateId));
    const { receipt } = state;
    receipt.started_at = clock.now();
    sent.received = true;
    state.request = new AbortController();
    const answer = await postUpdate(webhook, sent.body, state.request);
    // A webhook removed or replaced meanwhile has already settled this attempt.
    if (record.sending.get(updateId) !== state) return;
    state.request = null;
    if (answer.status) receipt.status = answer.status;
    if (answer.status >= 200 && answer.status <= 299) {
      receipt.outcome = "delivered";
      forget(record, updateId);
      pump(record);
      await runWebhookAnswer(record, answer);
      settle(receipt);
      hand(state);
      return;
    }
    settle(receipt, answer.status ? "rejected" : "failed");
    // telegram-bot-api WebhookActor::on_update_error: the first failure is
    // retried at once and later ones after twice the previous wait, up to a
    // random 60 to 120 seconds. Retry-After, at most an hour, replaces the
    // wait. An update whose next try would come after it expires is dropped.
    const retryAfter = Math.min(3600, answer.retryAfter ?? 0);
    let delay = state.delay;
    let wait = retryAfter;
    if (retryAfter === 0 && state.fails > 0) {
      delay = Math.min(60 + Math.floor(Math.random() * 61), delay * 2);
      wait = delay;
    }
    const expired = now() + wait > sent.expiresAt;
    if (expired) {
      sent.dropped = true;
      forget(record, updateId);
      // Waits on the update's state learn of it now: nothing else may follow.
      waits.notify();
    } else {
      state.delay = delay;
      state.fails += 1;
      state.receipt = newAttempt(record, updateId);
      // Behind the queues already waiting.
      state.readyAt = clock.now() + wait * 1000;
      state.order = ++readyOrder;
      if (wait > 0) {
        state.retry = clock.schedule(() => {
          state.retry = null;
          pump(record);
        }, wait * 1000);
      }
    }
    hand(state);
    pump(record);
    const type = Object.keys(JSON.parse(sent.body))[1];
    log(
      answer.status
        ? `webhook answered ${answer.status} for ${type}`
        : `webhook delivery failed for ${type}: ${answer.error.message}`,
    );
    if (expired) log(`webhook gave up on expired update ${updateId} (${type})`);
  }

  /** A test has Telegram send an update again: one attempt, never retried. */
  function redeliver(sent) {
    const { record } = sent;
    const receipt = newAttempt(record, JSON.parse(sent.body).update_id);
    receipt.started_at = clock.now();
    sent.received = true;
    const abort = new AbortController();
    const resent = (async () => {
      const answer = await postUpdate(record.webhook, sent.body, abort);
      if (answer.status) receipt.status = answer.status;
      const ok = answer.status >= 200 && answer.status <= 299;
      if (ok) await runWebhookAnswer(record, answer);
      settle(
        receipt,
        abort.signal.aborted
          ? "cancelled"
          : ok
            ? "delivered"
            : answer.status
              ? "rejected"
              : "failed",
      );
    })().catch((error) => {
      deliveryError ??= error;
    });
    deliveries.add(resent);
    resent.finally(() => deliveries.delete(resent));
    return resent;
  }

  /** The bot's webhook confirmed an update, or Telegram dropped it. */
  function forget(record, updateId) {
    record.sending.delete(updateId);
    const index = record.queue.findIndex(
      (update) => update.update_id === updateId,
    );
    if (index >= 0) record.queue.splice(index, 1);
  }

  /**
   * End the bot's webhook attempts when its webhook is removed or replaced, or
   * the server stops. Updates not yet confirmed stay pending, as on Telegram.
   */
  function closeAttempts(record, outcome) {
    for (const state of record.sending.values()) {
      state.request?.abort();
      state.retry?.();
      settle(state.receipt, outcome);
      hand(state);
    }
    record.sending.clear();
  }

  /**
   * POST an update to a webhook with exactly the headers Telegram sends
   * (telegram-bot-api WebhookActor::send_update). Resolves with the answer, or
   * with the connection error, and records a failure for getWebhookInfo.
   */
  async function postUpdate(webhook, body, abort) {
    const target = parseWebhookUrl(webhook.url);
    inFlight.add(abort);
    const answer = await new Promise((resolve) => {
      let request;
      try {
        request = (target.https ? https : http).request(
          {
            host: webhook.ip_address,
            port: target.port,
            // The path's UTF-8 bytes, as Telegram writes them.
            path: Buffer.from(target.path).toString("latin1"),
            method: "POST",
            setHost: false,
            agent: target.https ? agents.https : agents.http,
            ...(target.https && !net.isIP(target.hostname)
              ? { servername: target.hostname }
              : {}),
            signal: abort.signal,
            headers: {
              Host: target.hostHeader,
              ...(target.userinfo
                ? {
                    Authorization: `Basic ${Buffer.from(target.userinfo).toString("base64")}`,
                  }
                : {}),
              ...(webhook.secret_token
                ? { "X-Telegram-Bot-Api-Secret-Token": webhook.secret_token }
                : {}),
              "Content-Type": "application/json",
              "Content-Length": Buffer.byteLength(body),
              Connection: "keep-alive",
              "Accept-Encoding": "gzip, deflate",
            },
          },
          (response) => {
            const chunks = [];
            response.on("data", (chunk) => chunks.push(chunk));
            response.on("error", (error) => resolve({ error }));
            response.on("end", () =>
              resolve({
                status: response.statusCode,
                reason: response.statusMessage,
                headers: response.headers,
                body: Buffer.concat(chunks),
              }),
            );
          },
        );
      } catch (error) {
        resolve({ error });
        return;
      }
      // Telegram closes a webhook connection that stays silent for a minute
      // (HttpConnectionBase::timeout_expired).
      request.setTimeout(WEBHOOK_TIMEOUT_MS, () => {
        const text = "Read timeout expired";
        resolve({ error: new Error(text), text });
        request.destroy();
      });
      request.on("error", (error) =>
        resolve({ error, text: connectionErrorText(error, request.socket) }),
      );
      request.end(body);
    });
    inFlight.delete(abort);
    if (abort.signal.aborted) return answer;
    if (answer.error) {
      if (answer.text) recordWebhookError(webhook, answer.text);
    } else if (answer.status < 200 || answer.status > 299) {
      const value = String(answer.headers["retry-after"] ?? "");
      answer.retryAfter = /^-?\d{1,9}$/.test(value)
        ? Math.max(0, Number(value))
        : 0;
      recordWebhookError(
        webhook,
        `Wrong response from the webhook: ${answer.status} ${answer.reason}`,
      );
    }
    return answer;
  }

  function recordWebhookError(webhook, message) {
    webhook.last_error_date = now();
    webhook.last_error_message = message;
  }

  /**
   * Run the Bot API call a webhook answered with, as the bot, the way
   * Telegram does (bots/api#making-requests-when-getting-updates;
   * telegram-bot-api WebhookActor::handle): any method but setWebhook,
   * deleteWebhook, close, logOut and the get methods. Its result goes nowhere.
   */
  async function runWebhookAnswer(record, answer) {
    const type = String(answer.headers["content-type"] ?? "");
    if (
      !answer.body.length ||
      !/application\/json|application\/x-www-form-urlencoded|multipart\/form-data/i.test(
        type,
      )
    )
      return;
    try {
      const body = /^(gzip|deflate)$/i.test(
        String(answer.headers["content-encoding"] ?? ""),
      )
        ? unzipSync(answer.body)
        : answer.body;
      const params = await readRequestParams(
        { url: "/", headers: { "content-type": type } },
        body,
      );
      const method = String(params.method ?? "");
      const name = method.toLowerCase();
      if (
        !name ||
        ["setwebhook", "deletewebhook", "close", "logout"].includes(name) ||
        name.startsWith("get")
      )
        return;
      const response = await fetch(`${origin}/bot${record.token}/${method}`, {
        method: "POST",
        headers: { "content-type": type },
        body,
      });
      await response.arrayBuffer();
    } catch {
      // An answer Telegram cannot read runs nothing, nor does a stopping server.
    }
  }

  /**
   * setWebhook and deleteWebhook, as telegram-bot-api's
   * process_set_webhook_query and do_set_webhook handle them. Like a Bot API
   * server run with --local, this one takes http URLs, any port and local
   * addresses. A host name is resolved once, when the webhook is set.
   */
  async function changeWebhook(record, p, url) {
    // With floodControl, a URL at most once a second, before anything else is
    // checked (process_set_webhook_query's next_allowed_set_webhook_time_).
    if (url && floodControl === true) {
      if (clock.now() < record.nextSetWebhookAt) {
        throw new TelegramError(429, "Too Many Requests: retry after 1", {
          retry_after: 1,
        });
      }
      record.nextSetWebhookAt = clock.now() + 1000;
    }
    const current = record.webhook;
    const attached =
      typeof p.certificate === "string" && p.certificate.startsWith("attach://")
        ? p[p.certificate.slice("attach://".length)]
        : p.certificate;
    const certificate = url && Buffer.isBuffer(attached) ? attached : null;
    const maxConnections = url
      ? clampedInteger(p.max_connections, 40, 1, 100)
      : 0;
    const ipAddress = url ? String(p.ip_address ?? "") : "";
    const secret = url ? String(p.secret_token ?? "") : "";
    const drop = isTrue(p.drop_pending_updates);
    if (
      (current?.url ?? "") === url &&
      !current?.has_custom_certificate &&
      !certificate &&
      (current?.max_connections ?? 0) === maxConnections &&
      (current?.fixed_ip ? current.ip_address : "") === ipAddress &&
      (current?.secret_token ?? "") === secret &&
      !drop
    ) {
      subscribe(record, p.allowed_updates);
      return new Described(
        true,
        url ? "Webhook is already set" : "Webhook is already deleted",
      );
    }
    if (url)
      abortLongPoll(record, "Conflict: terminated by setWebhook request");
    // The old webhook goes first, even if the new one is then refused.
    if (current) {
      closeAttempts(record, url ? "cancelled" : "poll_queue");
      record.webhook = null;
    }
    if (drop) {
      for (const update of record.queue) {
        sentUpdates.get(updateKey(record.id, update.update_id)).dropped = true;
      }
      record.queue.length = 0;
    }
    if (!url) {
      return new Described(
        true,
        current ? "Webhook was deleted" : "Webhook is already deleted",
      );
    }
    const target = parseWebhookUrl(url);
    if (!target) {
      throw new TelegramError(
        400,
        "Bad Request: invalid webhook URL specified",
      );
    }
    if (Buffer.byteLength(secret) > 256) {
      throw new TelegramError(400, "Bad Request: secret token is too long");
    }
    if (!/^[A-Za-z0-9_-]*$/.test(secret)) {
      throw new TelegramError(
        400,
        "Bad Request: secret token contains illegal characters",
      );
    }
    if (certificate?.length > 3 << 20) {
      throw new TelegramError(
        400,
        `Bad Request: certificate size is too big (${certificate.length} bytes)`,
      );
    }
    subscribe(record, p.allowed_updates);
    if (ipAddress && !net.isIP(ipAddress)) {
      throw new TelegramError(
        400,
        "Bad Request: bad webhook: Invalid IP address specified",
      );
    }
    const webhook = {
      url,
      secret_token: secret,
      max_connections: maxConnections,
      has_custom_certificate: certificate != null,
      // The address Telegram sends to: the one given, or the host's.
      fixed_ip: ipAddress !== "",
      ip_address:
        ipAddress || (net.isIP(target.hostname) ? target.hostname : ""),
      last_error_date: 0,
      last_error_message: "",
    };
    record.webhook = webhook;
    if (!webhook.ip_address) {
      // Telegram answers once it has the host's address, and a host that does
      // not resolve closes the webhook again (WebhookActor::resolve_ip_address,
      // Client::webhook_verified and on_webhook_closed).
      const resolved = await resolveWebhookHost(target.hostname);
      if (record.webhook !== webhook) {
        await conflictPause(record);
        throw new TelegramError(
          409,
          "Conflict: terminated by other setWebhook",
        );
      }
      if (resolved.error) {
        closeAttempts(record, "poll_queue");
        record.webhook = null;
        throw new TelegramError(
          400,
          `Bad Request: bad webhook: ${resolved.error}`,
        );
      }
      webhook.ip_address = resolved.address;
    }
    pump(record);
    return new Described(true, "Webhook was set");
  }

  /** Telegram's update queue forgets an update once it expires. */
  function dropExpired(record) {
    const time = now();
    for (let i = record.queue.length - 1; i >= 0; i -= 1) {
      const sent = sentUpdates.get(
        updateKey(record.id, record.queue[i].update_id),
      );
      if (sent.expiresAt < time) {
        sent.dropped = true;
        record.queue.splice(i, 1);
      }
    }
  }

  /** End the bot's waiting getUpdates call with a 409 conflict. */
  function abortLongPoll(record, message) {
    for (const waiter of [...record.pollWaiters]) waiter.abort(message);
  }

  /**
   * Telegram answers a getUpdates conflict at once, but holds another one
   * within 3 seconds for 3 seconds (telegram-bot-api fail_query_conflict).
   */
  function conflictPause(record) {
    if (clock.now() >= record.nextConflictAt) {
      record.nextConflictAt = clock.now() + 3000;
      return Promise.resolve();
    }
    return delayResponse(3000);
  }

  /**
   * Tell the bots that a member changed from `before` (a memberStatus state):
   * a bot hears of its own membership through my_chat_member, whoever changed
   * it, and the chat's other bots through chat_member, each with its own
   * can_be_edited.
   */
  function emitMemberChange(chat, userId, before, actor, extra = {}) {
    const link = extra.invite_link;
    logEvent(chat, {
      type: "member",
      userId: Number(userId),
      actorId: actor?.id ?? null,
      reason: "change",
      old: memberWithoutUser(memberObject(chat, userId, before)),
      new: memberWithoutUser(
        memberObject(chat, userId, peekMember(chat, userId)),
      ),
      ...(link
        ? {
            inviteLink: link.invite_link,
            ...(link.name ? { inviteLinkName: link.name } : {}),
          }
        : {}),
      ...(extra.via_join_request ? { viaJoinRequest: true } : {}),
    });
    waits.notify();
    const change = (viewer) => ({
      chat: chatObject(chat),
      from: userObject(actor),
      date: now(),
      old_chat_member: memberObject(chat, userId, before, viewer),
      new_chat_member: chatMemberObject(chat, userId, viewer),
      ...extra,
    });
    const target = [...bots.values()].find(
      (record) => record.id === Number(userId),
    );
    const others = [...bots.values()].filter(
      (record) =>
        record !== target &&
        isInChat(chat, record.id) &&
        receives(chat, record, "chat_member"),
    );
    return Promise.all([
      ...(target ? [emitTo(target, "my_chat_member", change(target))] : []),
      ...others.map((record) => emitTo(record, "chat_member", change(record))),
    ]);
  }

  /**
   * Someone adds, promotes, demotes or removes a bot. Telegram tells that bot
   * through my_chat_member, the chat's administrator bots through chat_member,
   * and a group's members through a service message. The change is made at
   * once; the returned promise settles when the updates have been handed over.
   */
  function setBotMembership(chat, record, { status, rights, actor }) {
    const before = memberStatus(chat, record.id);
    const wasIn = isInChat(chat, record.id);
    if (
      !record.canJoinGroups &&
      !wasIn &&
      ["administrator", "member"].includes(status) &&
      chat.type !== "channel"
    ) {
      // https://core.telegram.org/method/channels.inviteToChannel
      throw new TelegramError(400, "BOT_GROUPS_BLOCKED");
    }
    const botsBefore = botsIn(chat);
    chat.members.set(record.id, { status, ...(rights ? { rights } : {}) });
    const after = chatMemberObject(chat, record.id);
    appliedCheckpoint();
    const logged = (chat.events ??= []).length;
    const handed = [emitMemberChange(chat, record.id, before, actor)];
    const isIn = isInChat(chat, record.id);
    if (chat.type !== "channel" && wasIn !== isIn) {
      const service = addMessage(
        chat,
        actor,
        isIn
          ? { new_chat_members: [userObject(record)] }
          : { left_chat_member: userObject(record) },
      );
      linkService(loggedChange(chat, logged, record.id), chat, service);
      // The bot itself gets it too: new_chat_members and left_chat_member
      // "may be the bot itself" (https://core.telegram.org/bots/api#message).
      handed.push(
        emit("message", service, {
          to: [...new Set([...botsBefore, ...botsIn(chat)])],
        }),
      );
    }
    return Promise.all(handed).then(() => after);
  }

  /**
   * A person makes a member an administrator with the rights given, or a
   * member again when no right is given, as Telegram's apps do through TDLib's
   * setChatMemberStatus (DialogParticipantManager.cpp). In a supergroup or
   * channel a change to nothing new succeeds at once
   * (set_channel_participant_status_impl); demoting someone who is not an
   * administrator changes nothing. There the owner can't be changed, nobody
   * promotes themselves, and the promoter needs can_promote_members
   * (promote_channel_participant); then channels.editAdmin checks what
   * promoteChatMember checks. In a basic group only the creator promotes,
   * never themselves, checked before anything else
   * (set_chat_participant_status), and messages.editChatAdmin says only
   * whether someone is an administrator. An edit keeps the custom title. The
   * chat's administrator bots get chat_member from the person.
   */
  function promoteByPerson(chat, userId, { by, rights }) {
    const actor = requireUser(by ?? creatorOf(chat));
    const target = requireUser(userId);
    if (!isObject(rights)) {
      throw new TelegramError(
        400,
        "rights must be an object of administrator rights",
      );
    }
    for (const [right, value] of Object.entries(rights)) {
      if (!ADMIN_RIGHTS.includes(right)) {
        throw new TelegramError(400, `unknown administrator right "${right}"`);
      }
      if (value !== undefined && typeof value !== "boolean") {
        throw new TelegramError(400, `rights.${right} must be true or false`);
      }
    }
    if (chat.migratedTo != null) {
      throw new TelegramError(400, "Chat is deactivated");
    }
    const granted = dropRightsChatLacks(
      chat,
      Object.fromEntries(
        ADMIN_RIGHTS.map((right) => [right, rights[right] === true]),
      ),
    );
    const promote = Object.values(granted).some(Boolean);
    const current = memberStatus(chat, target.id);
    const next = promote
      ? {
          status: "administrator",
          rights:
            chat.type === "group"
              ? { ...BASIC_GROUP_ADMIN_RIGHTS }
              : { ...granted, can_manage_chat: true },
          // The person who promotes or edits them is their promoter, so no
          // bot may edit them (can_be_edited). UNVERIFIED for an edit:
          // TDLib's member cache (update_channel_participant_status_cache)
          // and Telegram Desktop (applyAdminLocally) keep the earlier
          // promoted_by, but Telegram's server, which sets promoted_by and
          // can_edit, is not published.
          promotedBy: actor.id,
          ...keptTitle(current),
        }
      : { status: "member" };
    const unchanged = promote
      ? current.status === "administrator" &&
        JSON.stringify(memberObject(chat, target.id, current)) ===
          JSON.stringify(memberObject(chat, target.id, next))
      : !["administrator", "creator"].includes(current.status);
    const isCreator = memberStatus(chat, actor.id).status === "creator";
    if (chat.type === "group") {
      if (!isCreator) {
        throw new TelegramError(400, "Need owner rights in the group chat");
      }
      if (actor.id === target.id) {
        throw new TelegramError(400, "Can't promote or demote self");
      }
    }
    // A change to nothing new succeeds without an update. UNVERIFIED for a
    // basic group, where TDLib sends messages.editChatAdmin all the same:
    // what Telegram answers.
    if (unchanged) return chatMemberObject(chat, target.id);
    if (chat.type !== "group") {
      if (current.status === "creator") {
        throw new TelegramError(400, "Can't remove chat owner");
      }
      if (actor.id === target.id && promote) {
        throw new TelegramError(400, "Can't promote self");
      }
      // TDLib lets an administrator demote themselves. UNVERIFIED: that
      // Telegram's server accepts it from one someone else promoted.
      if (
        actor.id !== target.id &&
        !hasRight(chat, actor.id, "can_promote_members")
      ) {
        throw new TelegramError(400, "Not enough rights");
      }
    }
    if (!isInChat(chat, target.id)) {
      // TDLib adds someone outside a basic group first, then makes them an
      // administrator (add_chat_participant); this server does not.
      if (chat.type === "group") {
        throw new TelegramError(
          400,
          "the user is not in the chat; add them first",
        );
      }
      // TDLib sends channels.editAdmin directly. UNVERIFIED: what Telegram's
      // server does for someone outside the chat; here USER_NOT_PARTICIPANT,
      // as for promoteChatMember.
      throw new TelegramError(400, "USER_NOT_PARTICIPANT");
    }
    if (chat.type !== "group") {
      if (
        current.status === "administrator" &&
        current.promotedBy !== actor.id &&
        actor.id !== target.id &&
        !isCreator
      ) {
        throw new TelegramError(400, "CHAT_ADMIN_REQUIRED");
      }
      if (grantsRightNotHeld(chat, granted, actor.id)) {
        throw new TelegramError(400, "RIGHT_FORBIDDEN");
      }
    }
    chat.members.set(target.id, next);
    const after = chatMemberObject(chat, target.id);
    return memberChanged(chat, target.id, current, actor).then(() => after);
  }

  /** A bot token as BotFather makes one: the bot's id and a new secret. */
  function newToken(botId) {
    return `${botId}:${randomBytes(26).toString("base64url")}`;
  }

  /**
   * A person creates a bot that another bot manages, as their app does it
   * (https://core.telegram.org/api/bots/managed-bots): from the manager's
   * t.me/newbot link, from a request_managed_bot button it sent them, or with
   * a name and username alone. They may change what the link or button
   * suggests. The bot is theirs, and the manager gets managed_bot; for a
   * button it then gets the managed_bot_created message too
   * (https://core.telegram.org/bots/api#keyboardbuttonrequestmanagedbot). The
   * refusals are bots.checkUsername's and bots.createBot's. UNVERIFIED: which
   * comes first when several apply. Not modeled: how many bots a person may
   * own (BOT_CREATE_LIMIT_EXCEEDED), and the other endings a Premium user's
   * username may have.
   */
  async function createManagedBot(user, body) {
    if (user.is_bot) {
      throw new TelegramError(400, "Only a person can create a bot");
    }
    let manager = requireBot(body.manager_id || bot.id);
    let suggested = {};
    if (body.link != null) {
      suggested = managedBotLink(body.link);
      if (!suggested) {
        throw new TelegramError(400, "The link is not a t.me/newbot link");
      }
      manager = [...bots.values()].find(
        (record) =>
          record.username.toLowerCase() === suggested.manager.toLowerCase(),
      );
      if (!manager) {
        throw new TelegramError(
          400,
          `The link's manager @${suggested.manager} is no bot of this server`,
        );
      }
    }
    const chat = privateChatOf(user.id, manager.id);
    if (body.message_id != null) {
      const entry = chat?.messages.get(Number(body.message_id));
      const requests = (!entry?.deleted && entry?.managedBotRequests) || [];
      suggested =
        body.request_id == null && requests.length === 1
          ? requests[0]
          : requests.find(({ id }) => id === Number(body.request_id));
      if (!suggested) {
        throw new TelegramError(
          400,
          requests.length > 1 && body.request_id == null
            ? "The message has several request_managed_bot buttons: give request_id"
            : "The message has no such request_managed_bot button",
        );
      }
    }
    if (!manager.managesBots) {
      throw new TelegramError(400, "MANAGER_PERMISSION_MISSING");
    }
    const name = trimSpaces(String(body.name ?? suggested.name ?? ""));
    if (name === "" || [...name].length > 64) {
      throw new TelegramError(400, "NAME_INVALID");
    }
    const username = String(body.username ?? suggested.username ?? "").replace(
      /^@/,
      "",
    );
    if (username.length < 5 || !validUsername(username)) {
      throw new TelegramError(400, "USERNAME_INVALID");
    }
    if (!/bot$/i.test(username)) {
      throw new TelegramError(400, "USERNAME_SUFFIX_MISSING");
    }
    const taken = username.toLowerCase();
    if (
      publicByUsername.has(taken) ||
      [...users.values()].some(
        (other) =>
          !other.deleted &&
          String(other.username ?? "").toLowerCase() === taken,
      )
    ) {
      throw new TelegramError(400, "USERNAME_OCCUPIED");
    }
    const record = addBot({
      token: newToken(nextUserId++),
      username,
      firstName: name,
      // "Privacy mode is enabled by default for all bots"
      // (https://core.telegram.org/bots/features#privacy-mode).
      privacy: true,
    });
    record.ownerId = user.id;
    record.managerId = manager.id;
    // Who besides the owner may use the bot, or null for everyone
    // (setManagedBotAccessSettings).
    record.allowedUsers = null;
    const handed = [managedBotChanged(record)];
    if (body.message_id != null) {
      const message = addMessage(chat, user, {
        managed_bot_created: { bot: userObject(record) },
      });
      handed.push(emit("message", message, pairRecipients(chat)));
    }
    await Promise.all(handed);
    return { ...userObject(record), token: record.token };
  }

  /** Tells a bot's manager it was created or changed (ManagedBotUpdated). */
  function managedBotChanged(record) {
    const manager = [...bots.values()].find(
      (candidate) => candidate.id === record.managerId,
    );
    waits.notify();
    if (!manager) return Promise.resolve();
    return emitTo(manager, "managed_bot", {
      user: userObject(users.get(record.ownerId)),
      bot: userObject(record),
    });
  }

  /**
   * The bot a manager's call names, checked as the Bot API server
   * (check_user) and TDLib (UserManager::get_bot_data) check it. UNVERIFIED:
   * BOT_INVALID, the one refusal bots.exportBotToken documents for a bot, for
   * one that another bot or none manages.
   */
  function managedBot(p, caller) {
    const id = userIdParam(p.user_id);
    const record = [...bots.values()].find((candidate) => candidate.id === id);
    if (record?.managerId === caller.id) return record;
    if (!knowsUser(id, caller)) {
      throw new TelegramError(400, "Bad Request: user not found");
    }
    const user = users.get(id);
    throw new TelegramError(
      400,
      `Bad Request: ${user.deleted ? "user is deleted" : user.is_bot ? "BOT_INVALID" : "user is not a bot"}`,
    );
  }

  /** added_user_ids, read as Client::get_user_ids reads it, at most 10. */
  function addedUserIds(value) {
    const refuse = (reason) => new TelegramError(400, `Bad Request: ${reason}`);
    if (typeof value === "string") {
      throw refuse("can't parse added_user_ids JSON object");
    }
    if (!Array.isArray(value)) {
      throw refuse("expected an Array of user identifiers");
    }
    if (value.length > 10) throw refuse("too many user identifiers specified");
    return value.map((id) => {
      if (!["number", "string"].includes(typeof id)) {
        throw refuse("user identifier must be a Number");
      }
      if (!/^-?\d+$/.test(String(id))) {
        throw refuse("can't parse user identifier as a Number");
      }
      if (Number(id) <= 0) throw refuse("invalid user identifier specified");
      return Number(id);
    });
  }

  /**
   * A bot gets a new token, from its manager (replaceManagedBotToken) or from
   * its owner in BotFather. The old one stops working at once, as a deleted
   * bot's does, and its webhook goes with it, while updates not confirmed yet
   * wait for the new token: the Bot API server keeps a webhook by token and
   * erases it once Telegram no longer accepts the token, but keeps the queue
   * by bot (Client.cpp on_closed, ClientManager.cpp). The manager gets
   * managed_bot. UNVERIFIED: that it also does when it replaced the token
   * itself. The promise is of that update's delivery.
   */
  function replaceToken(record) {
    if (record.token === botToken) {
      throw new TelegramError(400, "the first bot's token can't be replaced");
    }
    bots.delete(record.token);
    record.token = newToken(record.id);
    bots.set(record.token, record);
    closeAttempts(record, "cancelled");
    record.webhook = null;
    record.subscription = null;
    wakePollers(record);
    return managedBotChanged(record);
  }

  /**
   * Refuses what a person does in their private chat with a bot whose access
   * settings leave them out: "only selected users can access the bot", and its
   * owner always. UNVERIFIED: what Telegram's app tells them.
   */
  function requireAccess(record, user) {
    if (
      record.allowedUsers &&
      record.ownerId !== user.id &&
      !record.allowedUsers.includes(user.id)
    ) {
      throw new TelegramError(403, "The bot's access is restricted");
    }
  }

  /**
   * The test deletes a bot it added. Its token stops working at once: every
   * call gets 401 Unauthorized, the Bot API server's answer once Telegram no
   * longer accepts a token (Client.cpp get_closing_error). Its webhook goes,
   * and a waiting getUpdates answers with what is pending, as the server does
   * when it closes a bot (on_closed). UNVERIFIED: what Telegram does to a
   * deleted bot's chats; here it leaves each one as leaveChat does, so the
   * other bots get chat_member and a group the left_chat_member message, and
   * it stays a user, whom earlier messages and member lists name.
   */
  function deleteBot(record) {
    if (record.token === botToken) {
      throw new TelegramError(400, "the first bot can't be deleted");
    }
    bots.delete(record.token);
    const user = {
      ...userObject(record),
      photos: record.photos,
      // Its private chats keep their topics (topicsOf).
      topicsEnabled: record.topicsEnabled,
      deleted: true,
    };
    users.set(record.id, user);
    deletedBots.set(record.id, user);
    closeAttempts(record, "cancelled");
    record.webhook = null;
    wakePollers(record);
    for (const key of [...sentUpdates.keys()]) {
      if (key.startsWith(`${record.id}:`)) sentUpdates.delete(key);
    }
    const left = [...chats.values()]
      .filter((chat) => chat.migratedTo == null && isInChat(chat, record.id))
      .map((chat) =>
        setBotMembership(chat, record, { status: "left", actor: record }),
      );
    return Promise.all(left).then(() => ({ deleted: true }));
  }

  /**
   * Whether a person may add members: the creator, an administrator with
   * can_invite_users, or a member when the chat's permissions allow it.
   */
  function canAddMembers(chat, userId) {
    const member = memberStatus(chat, userId);
    if (member.status === "creator") return true;
    if (member.status === "administrator") {
      return hasRight(chat, userId, "can_invite_users");
    }
    return canPost(chat, userId, "can_invite_users");
  }

  /** Whether a person may add or change administrators. */
  function canAddAdmins(chat, userId) {
    const member = memberStatus(chat, userId);
    return (
      member.status === "creator" ||
      (member.status === "administrator" &&
        hasRight(chat, userId, "can_promote_members"))
    );
  }

  /**
   * Whether a person holds a right such as can_change_info: the creator
   * always, an administrator granted it, a member the chat's permissions
   * allow.
   */
  function personHasRight(chat, userId, right) {
    const member = memberStatus(chat, userId);
    if (member.status === "creator") return true;
    if (member.status === "administrator") {
      return hasRight(chat, userId, right);
    }
    return canPost(chat, userId, right);
  }

  /**
   * A person adds the bot through its t.me/<bot>?startgroup=<parameter> link
   * (https://core.telegram.org/api/links#group-channel-bot-links). With admin
   * rights requested, only someone who can add admins may; without, someone
   * who can add members. An existing administrator's rights are combined with
   * the requested ones. The link then invokes messages.startBot with the
   * parameter, which posts "/start@<bot> <parameter>" from the person
   * (https://core.telegram.org/bots/features#deep-linking). A channel's
   * t.me/<bot>?startchannel&admin=<rights> link always asks for admin rights,
   * has no parameter and never invokes messages.startBot.
   */
  async function addBotViaLink(chat, record, { by, startParameter, rights }) {
    const actor = requireUser(by ?? creatorOf(chat));
    requireNamedActor(chat, actor, "Adding a bot");
    const asAdmin = rights != null;
    if (chat.type === "channel" && !asAdmin) {
      throw new TelegramError(400, "a startchannel link needs admin rights");
    }
    if (chat.type === "channel" && startParameter) {
      throw new TelegramError(
        400,
        "a startchannel link has no start parameter",
      );
    }
    if (
      asAdmin ? !canAddAdmins(chat, actor.id) : !canAddMembers(chat, actor.id)
    ) {
      throw new TelegramError(400, "CHAT_ADMIN_REQUIRED");
    }
    const current = memberStatus(chat, record.id);
    if (asAdmin) {
      const existing =
        current.status === "administrator"
          ? chatMemberObject(chat, record.id)
          : {};
      const combined = {};
      for (const [right, value] of Object.entries(rights)) {
        combined[right] = value === true || existing[right] === true;
      }
      for (const [right, value] of Object.entries(existing)) {
        if (right.startsWith("can_") && value === true) combined[right] = true;
      }
      await setBotMembership(chat, record, {
        status: "administrator",
        rights: combined,
        actor,
      });
    } else if (!isInChat(chat, record.id)) {
      await setBotMembership(chat, record, { status: "member", actor });
    }
    if (chat.type === "channel") return chatMemberObject(chat, record.id);
    const text =
      `/start@${record.username}` +
      (startParameter ? ` ${String(startParameter)}` : "");
    const message = addMessage(chat, actor, { text });
    const entities = findEntities(text);
    if (entities.length > 0) message.entities = entities;
    await emit("message", message);
    return chatMemberObject(chat, record.id);
  }

  /**
   * The creator or an administrator upgrades a basic group to a supergroup
   * (https://core.telegram.org/api/channel#migration): a new supergroup takes
   * its members, administrators and bots; the old chat says where it went
   * (migrate_to_chat_id) and the new one where it came from
   * (migrate_from_chat_id).
   */
  async function migrateToSupergroup(chat, { by }) {
    if (chat.type !== "group") {
      throw new TelegramError(400, "only a basic group can be upgraded");
    }
    if (chat.migratedTo != null) {
      throw new TelegramError(400, "the group was already upgraded");
    }
    const actor = requireUser(by ?? creatorOf(chat));
    if (
      !["creator", "administrator"].includes(
        memberStatus(chat, actor.id).status,
      )
    ) {
      throw new TelegramError(400, "CHAT_ADMIN_REQUIRED");
    }
    nextChatId += 1;
    const supergroup = {
      ...chat,
      id: -(1_000_000_000_000 + nextChatId),
      type: "supergroup",
      members: new Map(
        [...chat.members].map(([id, member]) => [id, structuredClone(member)]),
      ),
      messages: new Map(),
      ephemeral: new Map(),
      events: [],
      inviteLinks: new Map(),
      joinedVia: new Map(),
      joinRequests: new Map(),
      pinned: [],
      migratedFrom: chat.id,
    };
    delete supergroup.migratedTo;
    // A supergroup numbers its messages once, for every account.
    delete supergroup.viewIds;
    chats.set(supergroup.id, supergroup);
    chat.migratedTo = supergroup.id;
    await emit(
      "message",
      addMessage(chat, actor, { migrate_to_chat_id: supergroup.id }),
    );
    await emit(
      "message",
      addMessage(supergroup, actor, { migrate_from_chat_id: chat.id }),
    );
    return chatObject(supergroup);
  }

  /** A person renames the chat; bots get the new_chat_title service message. */
  async function renameByPerson(chat, { by, title }) {
    const actor = requireUser(by ?? creatorOf(chat));
    requireNamedActor(chat, actor, "A title change");
    if (!personHasRight(chat, actor.id, "can_change_info")) {
      throw new TelegramError(400, "CHAT_ADMIN_REQUIRED");
    }
    const name = String(title ?? "").trim();
    if (!name || name.length > 128) {
      throw new TelegramError(400, "CHAT_TITLE_EMPTY");
    }
    if (name === chat.title) throw new TelegramError(400, "CHAT_NOT_MODIFIED");
    chat.title = name;
    const message = addMessage(chat, actor, { new_chat_title: name });
    await emit("message", message);
    return { message_id: message.message_id };
  }

  /** A person sets the chat photo; bots get the new_chat_photo service message. */
  async function changePhotoByPerson(chat, { by, base64 }) {
    const actor = requireUser(by ?? creatorOf(chat));
    requireNamedActor(chat, actor, "A photo change");
    if (!personHasRight(chat, actor.id, "can_change_info")) {
      throw new TelegramError(400, "CHAT_ADMIN_REQUIRED");
    }
    const bytes = Buffer.from(String(base64 ?? ""), "base64");
    if (bytes.length === 0) throw new TelegramError(400, "PHOTO_INVALID");
    chat.photo = registerPhoto(bytes);
    const message = addMessage(chat, actor, {
      new_chat_photo: [photoSize(chat.photo)],
    });
    await emit("message", message);
    return { message_id: message.message_id };
  }

  /**
   * A person pins a message; bots get the pinned_message service message.
   * Pinning takes can_pin_messages, in a channel can_edit_messages
   * (DialogManager::can_pin_messages).
   */
  async function pinByPerson(chat, messageId, { user_id: userId }) {
    const actor = requireUser(userId);
    requireNamedActor(chat, actor, "A pin");
    const entry = chat.messages.get(Number(messageId));
    if (!entry || entry.deleted) {
      throw new TelegramError(400, "MESSAGE_ID_INVALID");
    }
    const right =
      chat.type === "channel" ? "can_edit_messages" : "can_pin_messages";
    if (!personHasRight(chat, actor.id, right)) {
      throw new TelegramError(400, "CHAT_ADMIN_REQUIRED");
    }
    const message = pin(chat, entry, actor);
    await emit("message", message);
    return { message_id: message.message_id };
  }

  /** The bots that are members of a chat. */
  function botsIn(chat) {
    return [...bots.values()].filter((record) => isInChat(chat, record.id));
  }

  function requireBot(botId) {
    const record = [...bots.values()].find(
      (entry) => entry.id === Number(botId),
    );
    if (!record) throw new TelegramError(400, "Bad Request: bot not found");
    return record;
  }

  /** The next id of an account's common message id sequence. */
  function takeAccountMessageId(accountId) {
    const id = accountMessageIds.get(Number(accountId)) ?? 1;
    accountMessageIds.set(Number(accountId), id + 1);
    return id;
  }

  /**
   * The id of a new message in a chat. A private chat draws it from its bot's
   * common sequence, which the user's sequence follows too, and keeps
   * nextMessageId one past its own last message. A basic group stores it
   * under the chat's own count, which no account sees (viewMessageIds).
   */
  function takeMessageId(chat) {
    if (chat.type !== "private") return chat.nextMessageId++;
    const id = takeAccountMessageId(chat.botId);
    takeAccountMessageId(chat.id);
    chat.nextMessageId = id + 1;
    return id;
  }

  /**
   * Each account's own id of a new basic group message: every account in the
   * group sees it under the next id of its common sequence
   * (https://core.telegram.org/api/updates), the member a left_chat_member
   * message names too. The entry keeps them by account (`ids`), and the chat
   * the other way round (`viewIds`: account, then its id, to the stored id).
   */
  function viewMessageIds(chat, entry) {
    const gone = entry.message.left_chat_member?.id;
    const accounts = [...chat.members.keys()].filter(
      (id) => id === gone || isInChat(chat, id),
    );
    entry.ids = {};
    for (const id of accounts) giveViewId(chat, entry, id);
  }

  function giveViewId(chat, entry, accountId) {
    const own = takeAccountMessageId(accountId);
    entry.ids[accountId] = own;
    chat.viewIds ??= new Map();
    if (!chat.viewIds.has(accountId)) chat.viewIds.set(accountId, new Map());
    chat.viewIds.get(accountId).set(own, entry.message.message_id);
    return own;
  }

  /**
   * The stored id of the message a bot names by `id` in a chat: in a basic
   * group, the message the bot knows by that id, or null for none; elsewhere
   * the id itself.
   */
  function storedMessageId(chat, id, botId) {
    const number = Number(id);
    if (chat?.type !== "group") return number;
    return chat.viewIds?.get(Number(botId))?.get(number) ?? null;
  }

  /** The stored entry of the message a bot names by `id` in a chat. */
  function botMessage(chat, id, caller) {
    const stored = storedMessageId(chat, id, caller.id);
    return stored === null ? undefined : chat.messages.get(stored);
  }

  /**
   * A bot's own id of a stored message: in a basic group, the one it saw the
   * message under, or null when it never saw it; elsewhere the stored id.
   */
  function ownMessageId(chat, id, botId) {
    if (chat?.type !== "group") return id;
    return chat.messages.get(id)?.ids?.[botId] ?? null;
  }

  /**
   * The message a message in a forum topic answers when it answers nothing
   * else: the topic's creation message, unless deleted. The General topic
   * has none (Client.cpp get_same_chat_reply_to_message_id,
   * get_implicit_reply_to_message_id, and JsonMessage, which shows it only
   * while the Bot API server still has it).
   */
  function topicReply(chat, threadId) {
    const id = Number(threadId);
    if (chat.type !== "supergroup" || !chat.topics || !(id > 1)) return null;
    const entry = chat.messages.get(id);
    if (!entry || entry.deleted) return null;
    const { reply_to_message: _nested, ...original } = entry.message;
    return original;
  }

  /**
   * Store a new message. A channel's messages are sent by the channel itself,
   * with sender_chat and no from (Bot API server Client.cpp); who posted it is
   * kept as the entry's author for the rules that depend on it. `sender` is
   * the from, author_signature and sender_chat of a message a member sent on
   * behalf of a chat (memberSender).
   */
  function addMessage(chat, from, fields, sender = null) {
    const implicit =
      fields.reply_to_message === undefined
        ? topicReply(chat, fields.message_thread_id)
        : null;
    const message = {
      message_id: takeMessageId(chat),
      ...(chat.type === "channel"
        ? { sender_chat: chatObject(chat) }
        : (sender ?? { from: userObject(from) })),
      chat: chatObject(chat),
      date: now(),
      ...(implicit ? { reply_to_message: implicit } : {}),
      ...fields,
    };
    const entry = {
      message,
      deleted: false,
      author: from.id,
      ...entryMarks(),
    };
    chat.messages.set(message.message_id, entry);
    // The bot's message takes the place of its draft in the same topic, and a
    // message of either side ends the answer the user stopped there. A service
    // message, such as a topic's new name, does neither.
    if (chat.type === "private" && contentType(message) !== null) {
      const thread = fields.message_thread_id ?? 0;
      if (from.id === chat.botId) chat.drafts?.delete(thread);
      chat.stoppedDrafts?.delete(thread);
    }
    if (chat.type === "group") viewMessageIds(chat, entry);
    // The last bot to send a message to the group hears general commands
    // in privacy mode (privacyRecipient). A service message its action made
    // is not one it sent, in the narrowest reading of the docs.
    if (
      from.is_bot &&
      contentType(message) !== null &&
      [...bots.values()].some((each) => each === from)
    ) {
      chat.lastBotId = from.id;
    }
    appliedCheckpoint();
    waits.notify();
    return message;
  }

  /**
   * Where a stored message stands: its place among everything stored (seq),
   * when (server clock), how many Bot API requests had come in by then, and
   * the call that stored it, if a call did. Never part of the message.
   */
  function entryMarks() {
    return {
      seq: ++nextSeq,
      at: clock.now(),
      afterRequest: requestSequence,
      requestId: execution.getStore()?.request_id ?? null,
    };
  }

  /** Record a chat event that Telegram shows as no message, for the viewer. */
  function logEvent(
    chat,
    fields,
    {
      requestId = execution.getStore()?.request_id ?? null,
      at = clock.now(),
    } = {},
  ) {
    const event = {
      seq: ++nextSeq,
      at,
      afterRequest: requestSequence,
      requestId,
      ...fields,
    };
    (chat.events ??= []).push(event);
    return event;
  }

  /** A join request's state, for the viewer: asked, approved or declined. */
  function logJoinRequest(chat, userId, state, botId, invite) {
    logEvent(chat, {
      type: "join_request",
      userId: Number(userId),
      state,
      botId,
      inviteLink: invite?.invite_link ?? null,
      inviteLinkName: invite?.name ?? null,
    });
  }

  /**
   * The member event a change of the user logged since the chat's log held
   * `from` events: found by what it is, since a check run meanwhile may log
   * another member's expiry.
   */
  function loggedChange(chat, from, userId) {
    return (
      chat.events
        .slice(from)
        .find(
          (event) =>
            event.type === "member" &&
            event.reason === "change" &&
            event.userId === Number(userId),
        ) ?? null
    );
  }

  /** A member event shows as this service message: it links to it by seq. */
  function linkService(event, chat, message) {
    if (event) event.serviceSeq = chat.messages.get(message.message_id).seq;
  }

  /**
   * Who deleted a message and when: a bot, by a Bot API method, or a person
   * (a test action, with no method). The seq puts the deletion in the same
   * order as everything stored.
   */
  function deletionMark(caller, method) {
    return {
      seq: ++nextSeq,
      botId: method ? caller.id : null,
      userId: method ? null : caller.id,
      method,
      requestId: execution.getStore()?.request_id ?? null,
      at: clock.now(),
    };
  }

  /**
   * Who last edited a message and when, for the message log: a bot, by a
   * Bot API method, or a person (a test action). The seq puts the edit in
   * the same order as everything stored.
   */
  function editMark(editor, byBot) {
    const receipt = execution.getStore();
    return {
      seq: ++nextSeq,
      botId: byBot ? editor.id : null,
      userId: byBot ? null : editor.id,
      method: byBot ? (receipt?.method ?? null) : null,
      requestId: receipt?.request_id ?? null,
      at: clock.now(),
    };
  }

  /**
   * An ephemeral message has message_id 0 and its own ephemeral_message_id in
   * the chat (https://core.telegram.org/bots/api#message). It takes no chat
   * message id, so only the editEphemeralMessage… and deleteEphemeralMessage
   * methods reach it.
   */
  function addEphemeralMessage(chat, from, receiver, fields) {
    chat.ephemeral ??= new Map();
    chat.nextEphemeralMessageId ??= 1;
    const message = {
      message_id: 0,
      ephemeral_message_id: chat.nextEphemeralMessageId++,
      from: userObject(from),
      receiver_user: userObject(receiver),
      chat: chatObject(chat),
      date: now(),
      ...fields,
    };
    // `after` places it among the chat's messages when they are listed.
    chat.ephemeral.set(message.ephemeral_message_id, {
      message,
      deleted: false,
      author: from.id,
      after: chat.nextMessageId - 1,
      ...entryMarks(),
    });
    appliedCheckpoint();
    waits.notify();
    return message;
  }

  /**
   * Store a file of one kind of media with what its sender says about it
   * (file_name, mime_type, width, height, duration, length, title, performer,
   * emoji). Image bytes only: accepting a file path here would let anyone who
   * can reach the control API read any file on the host through the file
   * download URL.
   */
  function registerFile(bytes, kind, meta = {}) {
    // A photo's size is its image's; its sender says nothing about it.
    const said = kind === "photo" ? photoDimensions(bytes).at(-1) : meta;
    const fileName = said.file_name ?? bytes.fileName;
    const mimeType =
      said.mime_type ??
      bytes.mimeType ??
      (fileName ? guessMimeType(fileName) : undefined);
    const file = {
      ...Object.fromEntries(
        Object.entries(said).filter(([, value]) => value != null),
      ),
      ...(fileName ? { file_name: fileName } : {}),
      ...(mimeType ? { mime_type: mimeType } : {}),
      kind,
      data: bytes,
      file_unique_id: fileUniqueId(),
      ids: {},
    };
    return fileView(file);
  }

  function registerPhoto(bytes) {
    return registerFile(bytes, "photo");
  }

  /**
   * The ChatPhoto getChat shows for a chat's or user's photo. Its small and
   * big photos are files of their own, of TDLib's ProfilePhoto type, which no
   * send takes (PhotoSizeSource::get_file_type); both hold the whole image.
   */
  function chatPhotoObject(photo) {
    if (!chatPhotos.has(photo.file_unique_id)) {
      const { data } = files.get(photo.file_id).file;
      chatPhotos.set(photo.file_unique_id, {
        small: registerFile(data, "chat_photo"),
        big: registerFile(data, "chat_photo"),
      });
    }
    const { small, big } = chatPhotos.get(photo.file_unique_id);
    return {
      small_file_id: small.file_id,
      small_file_unique_id: small.file_unique_id,
      big_file_id: big.file_id,
      big_file_unique_id: big.file_unique_id,
    };
  }

  /** The file_id one bot knows a stored file by, made when it first sees it. */
  function fileIdFor(file, botId) {
    if (!file.ids[botId]) {
      file.ids[botId] = randomBytes(24).toString("base64url");
      files.set(file.ids[botId], { file, botId });
    }
    return file.ids[botId];
  }

  /**
   * A stored file as messages hold it: by the first bot's file_id, which
   * seenBy turns into each other bot's own.
   */
  function fileView(file) {
    const {
      data: _data,
      ids: _ids,
      sizes: _sizes,
      whole: _whole,
      ...described
    } = file;
    return {
      file_id: fileIdFor(file, bot.id),
      size: fileSize(file),
      ...described,
    };
  }

  /**
   * A file's size in bytes. A photo's smaller size holds the whole image (see
   * photoSizes), and is given its share of the image's bytes, so that the
   * largest file_size is still the largest photo's.
   */
  function fileSize({ data, whole, width, height }) {
    if (!whole) return data.length;
    const share = (width * height) / (whole.width * whole.height);
    return Math.max(1, Math.round(data.length * share));
  }

  /** Where a bot downloads a file, under its own file_id. */
  function filePath(file, fileId) {
    let extension = `.${MEMBER_MEDIA[file.kind]?.ext ?? "mp4"}`;
    if (PHOTO_KINDS.has(file.kind)) extension = ".jpg";
    // A named file keeps its name's extension, or has none.
    else if (file.file_name) {
      extension = /\.[a-z0-9-]+$/i.exec(file.file_name)?.[0] ?? "";
    }
    return `${FILE_TYPES[file.kind].directory}/${fileId}${extension}`;
  }

  /**
   * A Bot API payload as one bot sees it: every file_id in it that bot's own,
   * an open quiz whose correct options it does not know (knowsAnswers)
   * without them and its explanation, and every basic group message under
   * the bot's own id (seenInGroup), in a forward, a reply or a pin too.
   * Stored messages carry the first bot's file_ids, every quiz's answers and
   * a basic group's own ids, as the control API shows them. Returned as JSON
   * text, which the caller sends as it is, so a payload is serialized once.
   */
  function seenBy(record, payload) {
    const json = JSON.stringify(payload);
    if (
      json === undefined ||
      (record.id === bot.id &&
        !json.includes('"type":"quiz"') &&
        !json.includes('"type":"group"'))
    ) {
      return json;
    }
    const seen = JSON.parse(json, (key, value) => {
      if (FILE_ID_FIELDS.has(key) && files.has(value)) {
        return fileIdFor(files.get(value).file, record.id);
      }
      let shown = value;
      if (value?.poll && !knowsAnswers(value, stored(value), record.id)) {
        const {
          correct_option_id: _id,
          correct_option_ids: _ids,
          explanation: _explanation,
          explanation_entities: _entities,
          ...poll
        } = value.poll;
        shown = { ...value, poll };
      }
      if (shown?.chat?.type === "group" && shown.message_id > 0) {
        return seenInGroup(record, key, shown);
      }
      return shown;
    });
    return JSON.stringify(seen);
  }

  /**
   * A basic group's message, or a reference to one, under the bot's own id.
   * A message the bot never saw, posted before it joined, has none: a reply
   * to it or a pin of it shows without it, as the Bot API leaves out a
   * message it cannot get. Any other message it is shown now reaches it, and
   * takes the next id of its sequence.
   */
  function seenInGroup(record, key, value) {
    const chat = chats.get(value.chat.id);
    const entry = chat?.messages.get(value.message_id);
    if (!entry?.ids) return value;
    let own = entry.ids[record.id];
    if (own === undefined) {
      if (key === "reply_to_message" || key === "pinned_message") {
        return undefined;
      }
      own = giveViewId(chat, entry, record.id);
    }
    return { ...value, message_id: own };
  }

  /** The stored entry of a message or reply a payload shows, if known. */
  function stored(message) {
    return chats.get(message.chat?.id)?.messages.get(message.message_id);
  }

  /**
   * The file a send or edit names, of the kind it sends: an upload, also as
   * attach://<name>; the file_id of a file the calling bot was given; or an
   * HTTP URL, which TDLib takes any string with a dot for and refuses when
   * parse_url cannot read it (FileManager::from_persistent_id). This server
   * stands in for a URL with a one-byte file instead of fetching it. Null when
   * it names nothing. A file keeps its kind when sent again; a live photo's
   * video sent on its own is a video (Client.cpp JsonLivePhoto). Telegram's
   * server refuses another bot's file with MEDIA_EMPTY, which reaches the bot
   * as `mediaEmpty`.
   */
  function sentFile(
    p,
    value,
    kind,
    caller,
    meta,
    {
      typeName = FILE_TYPES[kind].name,
      mediaEmpty = "Bad Request: wrong file identifier/HTTP URL specified",
    } = {},
  ) {
    const named = namedFile(p, value);
    if (named === null) return null;
    if (Buffer.isBuffer(named)) {
      if (named.length === 0) {
        throw new TelegramError(400, "Bad Request: file must be non-empty");
      }
      requireUploadable(named, kind);
      return registerFile(named, kind, meta);
    }
    const held = files.get(named);
    if (held) {
      const heldKind = held.file.kind;
      if (
        heldKind !== kind &&
        (PHOTO_KINDS.has(heldKind) || PHOTO_KINDS.has(kind))
      ) {
        throw new TelegramError(
          400,
          `Bad Request: can't use file of type ${FILE_TYPES[heldKind].name} as ${typeName}`,
        );
      }
      if (held.botId !== caller.id) throw new TelegramError(400, mediaEmpty);
      const view = fileView(held.file.whole ?? held.file);
      return heldKind === "live_photo" && kind !== "live_photo"
        ? { ...view, kind: "video" }
        : view;
    }
    if (named.includes(".")) {
      const unparsable = unparsableUrl(named);
      if (unparsable) {
        throw new TelegramError(
          400,
          `Bad Request: invalid file HTTP URL specified: ${unparsable}`,
        );
      }
      return registerFile(Buffer.alloc(1), kind, meta);
    }
    throw new TelegramError(400, `Bad Request: ${unreadableFileId(named)}`);
  }

  /**
   * What a send's file field names: uploaded bytes, given directly or as
   * attach://<name>, or a string; null for nothing (Client.cpp get_input_file).
   */
  function namedFile(p, value) {
    if (typeof value === "string" && value.startsWith("attach://")) {
      const upload = p[value.slice("attach://".length)];
      return Buffer.isBuffer(upload) ? upload : null;
    }
    return Buffer.isBuffer(value) || (typeof value === "string" && value !== "")
      ? value
      : null;
  }

  /**
   * Refuse a photo a bot uploads that Telegram's server would (photoProblem).
   * TDLib uploads a photo only after its own checks, so this comes after them.
   * An album's error names the item by its number.
   */
  function requirePhoto(p, value, number = null) {
    const named = namedFile(p, value);
    const problem = Buffer.isBuffer(named) ? photoProblem(named) : null;
    if (!problem) return;
    throw new TelegramError(
      400,
      number === null
        ? `Bad Request: ${problem}`
        : `Bad Request: failed to send message #${number} with the error message "${problem}"`,
    );
  }

  /**
   * What a sender says about the media it uploads, as the Bot API reads it:
   * sizes up to 10000 and durations up to a day, 0 meaning unsaid
   * (Client.cpp get_integer_arg, get_input_video, MAX_LENGTH, MAX_DURATION).
   */
  function senderMeta(p) {
    const number = (name, max) => {
      const value = Math.min(max, Math.trunc(numberParam(p[name], 0)));
      return value > 0 ? { [name]: value } : {};
    };
    return {
      ...number("width", 10000),
      ...number("height", 10000),
      ...number("length", 10000),
      ...number("duration", 86400),
      ...(p.title ? { title: String(p.title) } : {}),
      ...(p.performer ? { performer: String(p.performer) } : {}),
      ...(p.emoji ? { emoji: String(p.emoji) } : {}),
    };
  }

  /** The Message field for a stored file of a media type, as the Bot API has it. */
  function mediaField(type, file) {
    const base = {
      file_id: file.file_id,
      file_unique_id: file.file_unique_id,
      file_size: file.size,
    };
    const duration = file.duration ?? 1;
    switch (type) {
      case "photo":
        return photoSizes(file);
      case "video":
      case "animation":
        return {
          ...base,
          width: file.width ?? 1280,
          height: file.height ?? 720,
          duration,
          mime_type: file.mime_type ?? "video/mp4",
          ...(file.file_name ? { file_name: file.file_name } : {}),
        };
      case "live_photo":
        return {
          ...base,
          width: file.width ?? 1280,
          height: file.height ?? 720,
          duration,
          mime_type: file.mime_type ?? "video/mp4",
        };
      case "sticker":
        return {
          ...base,
          type: "regular",
          width: 512,
          height: 512,
          ...(file.emoji ? { emoji: file.emoji } : {}),
          is_animated: false,
          is_video: false,
        };
      case "voice":
        return {
          ...base,
          duration,
          mime_type: file.mime_type ?? "audio/ogg",
        };
      case "audio":
        return {
          ...base,
          duration,
          mime_type: file.mime_type ?? "audio/mpeg",
          ...(file.file_name ? { file_name: file.file_name } : {}),
          ...(file.title ? { title: file.title } : {}),
          ...(file.performer ? { performer: file.performer } : {}),
        };
      case "video_note":
        return { ...base, length: file.length ?? 240, duration };
      default:
        return {
          ...base,
          file_name: file.file_name ?? "file",
          mime_type: file.mime_type ?? "application/octet-stream",
        };
    }
  }

  /**
   * Message fields for one piece of media. An animation is also a document
   * with its file name and type, and a live photo also the photo it moves
   * (Client.cpp JsonMessage).
   */
  function mediaFields(type, file, photo) {
    const fields = { [type]: mediaField(type, file) };
    if (type === "animation") {
      const { file_id, file_unique_id, file_size, file_name, mime_type } =
        fields.animation;
      fields.document = {
        file_id,
        file_unique_id,
        file_size,
        ...(file_name ? { file_name } : {}),
        mime_type,
      };
    }
    if (type === "live_photo") {
      fields.photo = photoSizes(photo);
      fields.live_photo = { photo: fields.photo, ...fields.live_photo };
    }
    return fields;
  }

  /**
   * A photo's sizes, smallest first (photoDimensions). Each is a file of its
   * own, with a file_id that sends the whole photo again. This server does not
   * scale images, so a smaller size downloads as the whole one.
   */
  function photoSizes(photo) {
    const { file } = files.get(photo.file_id);
    file.sizes ??= photoDimensions(file.data)
      .slice(0, -1)
      .map((size) => ({
        ...size,
        kind: "photo",
        data: file.data,
        whole: file,
        file_unique_id: fileUniqueId(),
        ids: {},
      }));
    return [...file.sizes.map(fileView), photo].map(photoSize);
  }

  function photoSize({ file_id, file_unique_id, width, height, size }) {
    return { file_id, file_unique_id, width, height, file_size: size };
  }

  // ── Bot API ────────────────────────────────────────────────────────────
  // Each method runs as the bot whose token the request carried.
  const methods = {
    getMe: (_p, caller) => ({
      ...userObject(caller),
      ...(caller.username ? { active_usernames: [caller.username] } : {}),
      can_join_groups: caller.canJoinGroups,
      can_read_all_group_messages: !caller.privacyMode,
      supports_inline_queries: false,
      needs_inline_query_location: false,
      supports_guest_queries: false,
      // Every bot here can be connected to a business account.
      can_connect_to_business: true,
      has_main_web_app: false,
      has_topics_enabled: caller.topicsEnabled,
      has_topic_sidebar: caller.topicSidebar,
      allows_users_to_create_topics: caller.usersCreateTopics,
      can_manage_bots: caller.managesBots,
      supports_join_request_queries: caller.joinRequestQueries,
    }),
    setMySettings: (p, caller) => changeSettings(caller, p),
    setMyName: (p, caller) => setBotText(caller, "name", p),
    getMyName: (p, caller) => botText(caller, "name", p),
    setMyDescription: (p, caller) => setBotText(caller, "description", p),
    getMyDescription: (p, caller) => botText(caller, "description", p),
    setMyShortDescription: (p, caller) =>
      setBotText(caller, "short_description", p),
    getMyShortDescription: (p, caller) =>
      botText(caller, "short_description", p),
    setChatMenuButton: (p, caller) => {
      const button = menuButton(p.menu_button);
      const userId = menuUser(p, caller);
      // The default type takes a user's own button away, and does nothing to
      // the button for every user (https://core.telegram.org/api/bots/menu).
      if (userId !== null) caller.userMenuButtons.set(userId, button);
      else if (button.type !== "default") caller.menuButton = button;
      return true;
    },
    getChatMenuButton: (p, caller) => {
      const userId = menuUser(p, caller);
      return userId === null
        ? caller.menuButton
        : (caller.userMenuButtons.get(userId) ?? { type: "default" });
    },
    setMyDefaultAdministratorRights: (p, caller) => {
      const type = isTrue(p.for_channels) ? "channel" : "supergroup";
      caller.defaultRights[type] = defaultRights(p.rights, type);
      return true;
    },
    getMyDefaultAdministratorRights: (p, caller) => {
      const type = isTrue(p.for_channels) ? "channel" : "supergroup";
      return caller.defaultRights[type] ?? defaultRights(undefined, type);
    },
    getManagedBotToken: (p, caller) => managedBot(p, caller).token,
    replaceManagedBotToken: (p, caller) => {
      const record = managedBot(p, caller);
      // Not awaited: a manager that calls this from its webhook would wait for
      // an update that waits for the one it is answering.
      void replaceToken(record);
      return record.token;
    },
    getManagedBotAccessSettings: (p, caller) => {
      const { allowedUsers } = managedBot(p, caller);
      return {
        is_access_restricted: allowedUsers !== null,
        ...(allowedUsers?.length
          ? { added_users: allowedUsers.map((id) => userObject(users.get(id))) }
          : {}),
      };
    },
    setManagedBotAccessSettings: (p, caller) => {
      userIdParam(p.user_id);
      const restricted = isTrue(p.is_access_restricted);
      const added =
        restricted && ![undefined, ""].includes(p.added_user_ids)
          ? addedUserIds(p.added_user_ids)
          : [];
      const record = managedBot(p, caller);
      for (const id of added) {
        if (!knowsUser(id, caller)) {
          throw new TelegramError(400, "Bad Request: user not found");
        }
      }
      record.allowedUsers = restricted ? [...new Set(added)] : null;
      return true;
    },
    setWebhook: (p, caller) =>
      changeWebhook(caller, p, p.url == null ? "" : String(p.url)),
    deleteWebhook: (p, caller) => changeWebhook(caller, p, ""),
    getWebhookInfo: (_p, caller) => {
      const webhook = caller.webhook;
      if (!webhook) dropExpired(caller);
      // telegram-bot-api JsonWebhookInfo
      return {
        url: webhook?.url ?? "",
        has_custom_certificate: webhook?.has_custom_certificate ?? false,
        pending_update_count: caller.queue.length,
        ...(webhook?.last_error_date
          ? {
              last_error_date: webhook.last_error_date,
              last_error_message: webhook.last_error_message,
            }
          : {}),
        ...(webhook
          ? {
              max_connections: webhook.max_connections,
              ip_address: webhook.ip_address || "<unknown>",
            }
          : {}),
        ...(caller.subscription
          ? {
              allowed_updates: caller.subscription.filter(
                (type) => !type.startsWith("custom_"),
              ),
            }
          : {}),
      };
    },
    getUpdates: async (p, caller) => {
      const queue = caller.queue;
      if (caller.webhook) {
        await conflictPause(caller);
        throw new TelegramError(
          409,
          "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
        );
      }
      subscribe(caller, p.allowed_updates);
      const offset = numberParam(p.offset, 0);
      const pending = queue.length;
      // An offset confirms every update before it: they are gone for good.
      if (offset > 0) {
        while (queue.length && queue[0].update_id < offset) queue.shift();
      } else if (offset < 0) {
        queue.splice(0, Math.max(0, queue.length + offset));
      }
      dropExpired(caller);
      // Waits learn of updates leaving the queue now, not once a long poll
      // ends.
      if (queue.length !== pending) waits.notify();
      const limit = Math.min(100, Math.max(1, numberParam(p.limit, 100)));
      const timeoutMs = Math.max(0, numberParam(p.timeout, 0)) * 1000;
      if (queue.length === 0 && timeoutMs > 0) {
        // A new waiting poll ends the one before it, as on Telegram
        // (telegram-bot-api Client::abort_long_poll).
        abortLongPoll(
          caller,
          "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
        );
        // A client that hangs up stops waiting with it.
        const hangup = clientGone.get(execution.getStore());
        await new Promise((resolve, reject) => {
          const finish = () => {
            clearTimeout(waiter.timer);
            caller.pollWaiters.delete(waiter);
            hangup?.removeEventListener("abort", waiter.wake);
          };
          const waiter = {
            wake: () => {
              finish();
              resolve();
            },
            abort: (message) => {
              finish();
              conflictPause(caller).then(() =>
                reject(new TelegramError(409, message)),
              );
            },
          };
          waiter.timer = setTimeout(waiter.wake, timeoutMs);
          caller.pollWaiters.add(waiter);
          if (hangup?.aborted) waiter.wake();
          else hangup?.addEventListener("abort", waiter.wake, { once: true });
        });
      }
      const updates = queue.slice(0, limit);
      for (const update of updates) {
        sentUpdates.get(updateKey(caller.id, update.update_id)).received = true;
      }
      return updates;
    },
    // The commands are read before the scope (process_set_my_commands_query)
    // and checked after it.
    setMyCommands: (p, caller) => {
      const commands =
        p.commands === undefined || p.commands === ""
          ? []
          : jsonList(p.commands, "commands", "BotCommand", (command) => {
              if (!isObject(command)) throw new Error("expected an Object");
              requiredString(command, "command");
              requiredString(command, "description");
              return command;
            });
      const key = commandsKey(p, caller);
      caller.commands.set(key, commands.map(botCommand));
      return true;
    },
    deleteMyCommands: (p, caller) => {
      caller.commands.delete(commandsKey(p, caller));
      return true;
    },
    // Only the list set for exactly this scope and language, else none.
    getMyCommands: (p, caller) =>
      caller.commands.get(commandsKey(p, caller)) ?? [],
    answerCallbackQuery: (p, caller) => {
      if (openQueries.get(String(p.callback_query_id)) !== caller.id) {
        throw new TelegramError(
          400,
          "Bad Request: query is too old and response timeout expired or query ID is invalid",
        );
      }
      // The text is 0-200 characters; Telegram refuses longer text
      // (https://core.telegram.org/method/messages.setBotCallbackAnswer).
      if ([...String(p.text ?? "")].length > 200) {
        throw new TelegramError(400, "Bad Request: MESSAGE_TOO_LONG");
      }
      openQueries.delete(String(p.callback_query_id));
      callbackAnswers.set(String(p.callback_query_id), {
        text: p.text ?? "",
        show_alert: isTrue(p.show_alert),
      });
      waits.notify();
      return true;
    },
    getChat: (p, caller) => {
      requireChatId(p.chat_id);
      if (String(p.chat_id).startsWith("@")) {
        const entry = publicByUsername.get(
          String(p.chat_id).slice(1).toLowerCase(),
        );
        if (!entry) throw new TelegramError(400, "Bad Request: chat not found");
        const common = {
          accent_color_id: accentColor(entry.id),
          max_reaction_count: 11,
          accepted_gift_types: { ...NO_GIFTS },
        };
        return entry.type === "bot"
          ? {
              id: entry.id,
              type: "private",
              first_name: entry.title,
              username: entry.username,
              ...common,
            }
          : {
              id: entry.id,
              type: entry.type,
              title: entry.title,
              username: entry.username,
              ...common,
            };
      }
      const id = Number(p.chat_id);
      if (chats.has(id)) {
        const chat = requireChat(id, caller, {
          readOnly: true,
          readsUpgraded: true,
        });
        const pinned = latestPin(chat);
        return {
          ...chatObject(chat),
          ...(pinned ? { pinned_message: pinnedMessage(pinned.message) } : {}),
          // Default member permissions are for groups and supergroups only.
          ...(chat.type !== "channel"
            ? { permissions: { ...chat.permissions } }
            : {}),
          ...(chat.description ? { description: chat.description } : {}),
          // The bot's own primary link, while it may manage invite links;
          // an upgraded basic group has none.
          ...(chat.migratedTo == null &&
          hasRight(chat, caller.id, "can_invite_users")
            ? { invite_link: primaryLink(chat, caller).invite_link }
            : {}),
          ...(chat.photo ? { photo: chatPhotoObject(chat.photo) } : {}),
          accent_color_id: accentColor(chat.id),
          max_reaction_count: 11,
          accepted_gift_types: { ...NO_GIFTS },
        };
      }
      // A user the bot knows (knowsUser); the bio shows as under Telegram's
      // default privacy (everybody).
      const user = users.get(id);
      if (!user || !knowsUser(id, caller)) {
        throw new TelegramError(400, "Bad Request: chat not found");
      }
      const photo = user.photos?.[0];
      // The pin is the one in the caller's own private chat with the user.
      const own = privateChatOf(id, caller.id);
      const pinned = own ? latestPin(own) : undefined;
      return {
        id: user.id,
        type: "private",
        first_name: user.first_name,
        ...(user.last_name ? { last_name: user.last_name } : {}),
        ...(user.username
          ? { username: user.username, active_usernames: [user.username] }
          : {}),
        ...(user.is_bot ? {} : { can_send_gift: true }),
        ...(user.bio ? { bio: user.bio } : {}),
        ...(photo ? { photo: chatPhotoObject(photo) } : {}),
        ...(pinned ? { pinned_message: pinnedMessage(pinned.message) } : {}),
        accent_color_id: accentColor(user.id),
        max_reaction_count: 11,
        // A person accepts every gift until they choose otherwise.
        accepted_gift_types: { ...(user.is_bot ? NO_GIFTS : ALL_GIFTS) },
      };
    },
    // The bot reads its own status with Read access, anyone else's with
    // ReadMembers (process_get_chat_member_query).
    getChatMember: (p, caller) => {
      const userId = userIdParam(p.user_id);
      const chat = botChat(p.chat_id, caller, {
        readOnly: userId === caller.id,
      });
      if (chat.type === "private") {
        if (![chat.id, caller.id].includes(userId)) {
          throw new TelegramError(400, "Bad Request: member not found");
        }
        return { user: userObject(requireUser(userId)), status: "member" };
      }
      return chatMemberObject(chat, userId, caller);
    },
    // Other bots are left out unless return_bots is set.
    getChatAdministrators: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      if (chat.type === "private") {
        throw new TelegramError(
          400,
          "Bad Request: there are no administrators in the private chat",
        );
      }
      return [...chat.members.entries()]
        .filter(([, m]) => ["creator", "administrator"].includes(m.status))
        .filter(
          ([id]) =>
            isTrue(p.return_bots) || id === caller.id || !users.get(id)?.is_bot,
        )
        .map(([id]) => chatMemberObject(chat, id, caller));
    },
    getChatMemberCount: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      // Its two sides (Client.cpp process_get_chat_member_count_query).
      if (chat.type === "private") return 2;
      return [...chat.members.keys()].filter((id) => isInChat(chat, id)).length;
    },
    getUserProfilePhotos: (p) => {
      const user = requireUser(userIdParam(p.user_id));
      const offset = Math.max(0, numberParam(p.offset, 0));
      const limit = Math.min(100, Math.max(1, numberParam(p.limit, 100)));
      const photos = (user.photos ?? []).slice(offset, offset + limit);
      return {
        total_count: user.photos?.length ?? 0,
        photos: photos.map((photo) => [photoSize(photo)]),
      };
    },
    getFile: (p, caller) => {
      const held = files.get(String(p.file_id));
      if (!held) throw new TelegramError(400, "Bad Request: invalid file_id");
      // Another bot's file_id reads as one, but its download fails
      // (Client.cpp on_update_file).
      if (held.botId !== caller.id) {
        throw new TelegramError(
          400,
          "Bad Request: wrong file_id or the file is temporarily unavailable",
        );
      }
      if (held.file.data.length > MAX_DOWNLOAD) {
        throw new TelegramError(400, "Bad Request: file is too big");
      }
      return {
        file_id: p.file_id,
        file_unique_id: held.file.file_unique_id,
        file_size: fileSize(held.file),
        file_path: filePath(held.file, p.file_id),
      };
    },
    sendMessage: (p, caller) =>
      p.business_connection_id
        ? sendBusinessMessage(p, caller, textFields(p))
        : sendFrom(p, caller, textFields(p)),
    sendRichMessage: (p, caller) =>
      p.business_connection_id
        ? sendBusinessMessage(p, caller, richFields(p, caller))
        : sendFrom(p, caller, richFields(p, caller), "the rich message"),
    sendMessageDraft: (p, caller) => sendDraft(p, caller, draftText(p)),
    sendRichMessageDraft: (p, caller) =>
      sendDraft(p, caller, richFields(p, caller, { draft: true })),
    getBusinessConnection: (p, caller) =>
      businessConnectionObject(
        requireBusinessConnection(p.business_connection_id, caller),
      ),
    sendPhoto: (p, caller) => sendMedia(p, caller, "photo"),
    sendDocument: (p, caller) => sendMedia(p, caller, "document"),
    sendVideo: (p, caller) => sendMedia(p, caller, "video"),
    sendAnimation: (p, caller) => sendMedia(p, caller, "animation"),
    sendSticker: (p, caller) => sendMedia(p, caller, "sticker"),
    editMessageText: (p, caller) =>
      editMessage(
        p,
        caller,
        "text",
        p.rich_message === undefined ? textEdit(p) : richEdit(p, caller),
      ),
    editMessageReplyMarkup: (p, caller) =>
      editMessage(p, caller, "reply_markup", () => {}),
    editMessageCaption: (p, caller) =>
      editMessage(p, caller, "caption", captionEdit(p)),
    editMessageMedia: (p, caller) =>
      editMessage(p, caller, "media", mediaEdit(p, caller)),
    // Ephemeral messages are edited and deleted by the bot that sent them,
    // through their own methods, which return True.
    editEphemeralMessageText: (p, caller) =>
      editEphemeralMessage(
        p,
        caller,
        p.rich_message === undefined
          ? ephemeralTextEdit(textFields(p, "Bad Request: MESSAGE_TOO_LONG"))
          : ephemeralRichEdit(p, caller),
      ),
    editEphemeralMessageReplyMarkup: (p, caller) =>
      editEphemeralMessage(p, caller, () => {}, true),
    editEphemeralMessageCaption: (p, caller) => {
      const caption = captionFields(p, "Bad Request: MEDIA_CAPTION_TOO_LONG");
      return editEphemeralMessage(
        p,
        caller,
        ephemeralTextEdit(() => {
          const formatted = caption();
          return {
            text: formatted.caption,
            entities: formatted.caption_entities,
            above: isTrue(p.show_caption_above_media),
          };
        }),
      );
    },
    editEphemeralMessageMedia: (p, caller) =>
      editEphemeralMessage(p, caller, mediaEdit(p, caller)),
    deleteEphemeralMessage: (p, caller) => {
      const receiverId = userIdParam(p.receiver_user_id, "receiver_user_id");
      const entry = ownEphemeralMessage(p, caller, receiverId, {
        readOnly: true,
      });
      entry.deleted = true;
      entry.deletion = deletionMark(caller, "deleteEphemeralMessage");
      messageRewrites += 1;
      appliedCheckpoint();
      waits.notify();
      return true;
    },
    // A poll may carry a photo, uploaded with it as attach://<name>.
    sendPoll: (p, caller) => {
      const { poll } = newPoll(p, () =>
        botChat(p.chat_id, caller, { send: true }),
      );
      const attached =
        typeof p.media?.media === "string" &&
        p.media.media.startsWith("attach://")
          ? p[p.media.media.slice("attach://".length)]
          : null;
      return sendFrom(p, caller, () => {
        if (!Buffer.isBuffer(attached)) return { poll };
        requirePhoto(p, p.media.media);
        const photo = photoSizes(registerPhoto(attached));
        return { poll: { ...poll, media: { photo } } };
      });
    },
    // Bots get updates about the polls they stop and the polls they sent
    // (https://core.telegram.org/bots/api#update), so the bot that stops a
    // poll and the bot that sent it get the closed poll as a poll update. The
    // answer comes from TDLib's result, not after the update is delivered
    // (telegram-bot-api TdOnStopPollCallback). Its keyboard is checked as a
    // send's: read with the request, its callback_data once the poll is
    // found open (process_stop_poll_query, PollManager::stop_poll).
    stopPoll: (p, caller) => {
      const markup = inlineMarkup(p.reply_markup);
      const chat = botChat(p.chat_id, caller);
      const entry = botMessage(chat, p.message_id, caller);
      if (!entry || entry.deleted || !entry.message.poll) {
        throw new TelegramError(
          400,
          "Bad Request: message with poll to stop not found",
        );
      }
      requireEditable(chat, entry, caller, "poll");
      if (entry.message.poll.is_closed) {
        throw new TelegramError(400, "Bad Request: poll can't be stopped");
      }
      requireButtonData(checkedMarkup(markup));
      entry.message.poll.is_closed = true;
      // Only a message's poll carries its description and media.
      const {
        description: _description,
        media: _media,
        ...state
      } = entry.message.poll;
      const sender = [...bots.values()].find(
        (record) => record.id === entry.author && record.id !== caller.id,
      );
      void emit("poll", structuredClone(state), {
        to: sender ? [caller, sender] : [caller],
      });
      return entry.message.poll;
    },
    forwardMessage: (p, caller) => {
      const { source, content } = forwardable(p, caller, false);
      return sendFrom(
        {
          chat_id: p.chat_id,
          message_thread_id: p.message_thread_id,
          protect_content: p.protect_content,
        },
        caller,
        {
          ...content,
          ...forwardFields(messageOrigin(source.chat, source.message)),
        },
      );
    },
    // A caption given replaces the original's on media that takes one, and an
    // empty one removes it; a text message keeps no caption (TDLib
    // dup_message_content). It is parsed first either way (get_caption in the
    // Bot API server); only a kept caption must fit 1024 characters, checked
    // once the chat and reply are found.
    copyMessage: async (p, caller) => {
      const caption = captionFields(p);
      const { content } = forwardable(p, caller, true);
      const replaced =
        p.caption !== undefined &&
        CAPTIONED_CONTENT.includes(contentType(content));
      if (replaced) {
        delete content.caption;
        delete content.caption_entities;
        delete content.show_caption_above_media;
      }
      const copy = await sendFrom(p, caller, () => {
        if (!replaced) return content;
        const fields = caption();
        return {
          ...content,
          ...fields,
          ...captionAbove(contentType(content), p, fields),
        };
      });
      // A MessageId names no chat, so it is the copying bot's own here.
      return {
        message_id: ownMessageId(
          chats.get(copy.chat.id),
          copy.message_id,
          caller.id,
        ),
      };
    },
    // The message is looked up before the rights: the Bot API server's
    // check_message, then TDLib's can_pin_message.
    pinChatMessage: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      const entry = botMessage(chat, p.message_id, caller);
      if (!entry || entry.deleted) {
        throw new TelegramError(400, "Bad Request: message to pin not found");
      }
      requirePinRights(chat, caller);
      // The Bot API delivers the service message to the pinning bot too
      // (need_skip_update_message keeps an outgoing messagePinMessage). Not
      // awaited: the bot may be inside its webhook.
      emit(
        "message",
        pin(chat, entry, caller),
        chat.type === "private" ? { to: [caller] } : {},
      );
      return true;
    },
    unpinChatMessage: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      // No message_id (or 0) means the most recent pin.
      const asked = Number(p.message_id);
      const entry =
        asked > 0 ? botMessage(chat, asked, caller) : latestPin(chat);
      if (!entry || entry.deleted) {
        throw new TelegramError(400, "Bad Request: message to unpin not found");
      }
      requirePinRights(chat, caller);
      const id = entry.message.message_id;
      chat.pinned = (chat.pinned ?? []).filter((each) => each !== id);
      logEvent(chat, {
        type: "unpin",
        messageId: id,
        all: false,
        botId: caller.id,
      });
      return true;
    },
    unpinAllChatMessages: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      requirePinRights(chat, caller);
      chat.pinned = [];
      logEvent(chat, {
        type: "unpin",
        messageId: null,
        all: true,
        botId: caller.id,
      });
      return true;
    },
    // Forum topics (Client.cpp process_*_forum_topic_query, which reads
    // message_thread_id with get_forum_topic_id, then TDLib's
    // ForumTopicManager).
    createForumTopic: createTopic,
    closeForumTopic: (p, caller) =>
      toggleTopicClosed(
        forumChat(p, caller),
        caller,
        topicParam(p),
        true,
        "closeForumTopic",
      ),
    reopenForumTopic: (p, caller) =>
      toggleTopicClosed(
        forumChat(p, caller),
        caller,
        topicParam(p),
        false,
        "reopenForumTopic",
      ),
    closeGeneralForumTopic: (p, caller) =>
      toggleTopicClosed(
        forumChat(p, caller),
        caller,
        1,
        true,
        "closeGeneralForumTopic",
      ),
    reopenGeneralForumTopic: (p, caller) =>
      toggleTopicClosed(
        forumChat(p, caller),
        caller,
        1,
        false,
        "reopenGeneralForumTopic",
      ),
    editForumTopic: (p, caller) =>
      editTopic(
        forumChat(p, caller, { privateToo: true }),
        caller,
        topicParam(p),
        String(p.name ?? ""),
        p.icon_custom_emoji_id !== undefined,
        emojiIdParam(p.icon_custom_emoji_id),
        "editForumTopic",
      ),
    editGeneralForumTopic: (p, caller) => {
      const chat = forumChat(p, caller, { privateToo: true });
      if (chat.type === "private") {
        // TDLib passes it on, and no source gives Telegram's answer.
        throw unimplementedCase("editGeneralForumTopic in a private chat");
      }
      return editTopic(
        chat,
        caller,
        1,
        String(p.name ?? ""),
        false,
        "0",
        "editGeneralForumTopic",
      );
    },
    // Hiding the General topic closes it too, as the Bot API docs say; its
    // service message is general_forum_topic_hidden, which TDLib makes of an
    // edit that hides (ForumTopicEditedData.cpp
    // get_edited_data_message_content_object). TDLib always checks the right
    // first (toggle_forum_topic_is_hidden).
    hideGeneralForumTopic: (p, caller) => toggleGeneralHidden(p, caller, true),
    unhideGeneralForumTopic: (p, caller) =>
      toggleGeneralHidden(p, caller, false),
    // Deleting a topic deletes all its messages, its creation message
    // included, and Telegram sends no update of its own for it
    // (https://core.telegram.org/api/forum): bots get nothing, as for any
    // deletion (Client.cpp updateDeleteMessages). It needs
    // can_delete_messages, with no exemption for the topic's creator (Bot
    // API docs, deleteForumTopic). "All topics except for the "General"
    // topic can be deleted" (https://core.telegram.org/api/forum), but no
    // source gives Telegram's answer for the General topic.
    deleteForumTopic: (p, caller) => {
      const chat = forumChat(p, caller, { privateToo: true });
      const id = topicParam(p);
      if (id === 1) {
        throw unimplementedCase("deleteForumTopic with the General topic");
      }
      requireTopicRights(
        chat,
        caller,
        id,
        "can_delete_messages",
        "not enough rights to delete the topic",
        "deleteForumTopic",
        false,
      );
      removeTopic(chat, id, deletionMark(caller, "deleteForumTopic"));
      return true;
    },
    // Unpins a topic's messages (TDLib unpin_all_dialog_messages: the
    // pinning right, then a forum; Requests.cpp refuses topic 0). The
    // General topic's messages are those in no topic.
    unpinAllForumTopicMessages: (p, caller) =>
      unpinTopic(p, caller, topicParam(p)),
    unpinAllGeneralForumTopicMessages: (p, caller) => unpinTopic(p, caller, 1),
    // banChatSenderChat and unbanChatSenderChat check the chat for writing,
    // then read sender_chat_id (Client.cpp:16601-16634, check_chat_no_fail
    // at 8901), and TDLib bans or unbans the chat as a member
    // (banChatMember and setChatMemberStatus with a chat sender,
    // Requests.cpp:6192-6214): an id TDLib cannot read is refused
    // (MessageSender.cpp get_message_sender_dialog_id); a private chat
    // can't ban (DialogParticipantManager.cpp:2394); a basic group bans no
    // chat but unbans one as a no-op (2344-2346, 2397); in a supergroup or
    // channel the sender must be a chat the bot can see ("Member not
    // found"), a supergroup or channel ("Can't restrict the chat"), and the
    // bot needs can_restrict_members (restrict_channel_participant,
    // 2967-3035). A user's id is banned or unbanned as that user (2817:
    // only another chat takes the chat path). No chat_member update is sent
    // for a chat (Client.cpp:18707-18710). A user's ban takes until_date; a
    // chat's is refused with one (senderChatBan).
    banChatSenderChat: (p, caller) => senderChatBan(p, caller, true),
    unbanChatSenderChat: (p, caller) => senderChatBan(p, caller, false),
    // The permissions are read before the chat (get_chat_permissions).
    setChatPermissions: (p, caller) => {
      const permissions = normalizePermissions(
        p.permissions,
        p.use_independent_chat_permissions,
      );
      const chat = botChat(p.chat_id, caller);
      if (["channel", "private"].includes(chat.type)) {
        throw new TelegramError(
          400,
          `Bad Request: can't change ${chat.type} chat permissions`,
        );
      }
      requireRight(
        chat,
        caller,
        "can_restrict_members",
        "not enough rights to change chat permissions",
      );
      chat.permissions = permissions;
      return true;
    },
    leaveChat: (p, caller) => {
      const chat = botChat(p.chat_id, caller, {
        readOnly: true,
        readsUpgraded: true,
      });
      if (chat.type === "private") {
        throw new TelegramError(
          400,
          "Bad Request: chat member status can't be changed in private chats",
        );
      }
      // TDLib refuses to leave a basic group that was upgraded.
      if (chat.migratedTo != null) {
        throw new TelegramError(400, "Bad Request: chat is deactivated");
      }
      // Telegram answers at once; the updates follow on their own.
      if (isInChat(chat, caller.id)) {
        void setBotMembership(chat, caller, { status: "left", actor: caller });
      }
      return true;
    },
    // A bot deletes its own messages, and others' with can_delete_messages.
    deleteMessage: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      const entry = botMessage(chat, p.message_id, caller);
      if (!entry || entry.deleted) {
        throw new TelegramError(
          400,
          "Bad Request: message to delete not found",
        );
      }
      requireDeleteRights(chat, entry, caller);
      entry.deleted = true;
      entry.deletion = deletionMark(caller, "deleteMessage");
      messageRewrites += 1;
      appliedCheckpoint();
      waits.notify();
      return true;
    },
    deleteMessages: (p, caller) => {
      const ids = messageIds(p.message_ids);
      const chat = botChat(p.chat_id, caller);
      const entries = ids
        .map((id) => botMessage(chat, id, caller))
        .filter((entry) => entry && !entry.deleted);
      for (const entry of entries) requireDeleteRights(chat, entry, caller);
      for (const entry of entries) {
        entry.deleted = true;
        entry.deletion = deletionMark(caller, "deleteMessages");
      }
      messageRewrites += 1;
      appliedCheckpoint();
      waits.notify();
      return true;
    },
    restrictChatMember: (p, caller) => {
      const userId = userIdParam(p.user_id);
      const permissions = normalizePermissions(
        p.permissions,
        p.use_independent_chat_permissions,
      );
      const chat = botChat(p.chat_id, caller);
      if (chat.type !== "supergroup") {
        throw new TelegramError(
          400,
          "Bad Request: method is available only in supergroups",
        );
      }
      requireUser(userId);
      assertCanModerate(chat, userId, { self: "can't restrict self", caller });
      const before = memberStatus(chat, userId);
      const inChat = isInChat(chat, userId);
      // Passing every permission as true lifts the restriction.
      if (PERMISSION_KEYS.every((key) => permissions[key])) {
        if (before.status === "restricted") {
          chat.members.set(userId, { status: inChat ? "member" : "left" });
        }
      } else {
        chat.members.set(userId, {
          status: "restricted",
          is_member: inChat,
          until_date: restrictionUntil(p.until_date),
          permissions,
        });
      }
      memberChanged(chat, userId, before, caller);
      return true;
    },
    banChatMember: (p, caller) => {
      const userId = userIdParam(p.user_id);
      const chat = botChat(p.chat_id, caller);
      if (chat.type === "private") {
        throw new TelegramError(
          400,
          "Bad Request: can't ban members in private chats",
        );
      }
      const user = requireUser(userId);
      assertCanModerate(chat, userId, { caller });
      const before = memberStatus(chat, userId);
      const wasIn = isInChat(chat, userId);
      const botsBefore = botsIn(chat);
      // A basic group keeps no ban list: a removed person is no longer a
      // participant, which TDLib reports as left (ChatManager.cpp
      // finish_get_chat_participant), while a removed bot sees itself banned.
      chat.members.set(
        userId,
        chat.type !== "group"
          ? { status: "kicked", until_date: restrictionUntil(p.until_date) }
          : user.is_bot
            ? { status: "kicked", until_date: 0 }
            : { status: "left" },
      );
      // revoke_messages decides what the removed user can still see; a ban
      // deletes nothing for the chat's other members (only deleteMessage does).
      const logged = (chat.events ??= []).length;
      memberChanged(chat, userId, before, caller);
      // A basic group removes the member with messages.deleteChatUser, which
      // "sends a service message on it"; a removed bot hears of it too.
      if (chat.type === "group" && wasIn) {
        const service = addMessage(chat, caller, {
          left_chat_member: userObject(user),
        });
        linkService(loggedChange(chat, logged, userId), chat, service);
        emit("message", service, {
          to: [...new Set([...botsBefore, ...botsIn(chat)])],
        });
      }
      return true;
    },
    unbanChatMember: (p, caller) => {
      const userId = userIdParam(p.user_id);
      const chat = botChat(p.chat_id, caller);
      requireSupergroupOrChannel(chat);
      requireRight(
        chat,
        caller,
        "can_restrict_members",
        "not enough rights to restrict/unrestrict chat member",
      );
      requireUser(userId);
      const before = memberStatus(chat, userId);
      if (before.status === "kicked") {
        chat.members.set(userId, { status: "left" });
      } else if (isTrue(p.only_if_banned)) {
        return true;
      } else {
        // Without only_if_banned, Telegram guarantees the user is not a member
        // afterwards: a current member is removed, keeping any restriction.
        assertCanModerate(chat, userId, { caller });
        if (before.status === "restricted") {
          chat.members.set(userId, { ...before, is_member: false });
        } else if (before.status === "member") {
          chat.members.set(userId, { status: "left" });
        }
      }
      memberChanged(chat, userId, before, caller);
      return true;
    },
    // answerChatJoinRequestQuery names no chat, so Telegram's server checks
    // none for it (`query`).
    approveChatJoinRequest: (p, caller, { query = false } = {}) => {
      const userId = userIdParam(p.user_id);
      const chat = query ? requireChat(p.chat_id) : botChat(p.chat_id, caller);
      requireJoinRequests(chat);
      requireRight(
        chat,
        caller,
        "can_invite_users",
        "not enough rights to manage chat join requests",
      );
      if (!chat.joinRequests.has(userId)) {
        throw new TelegramError(400, "Bad Request: HIDE_REQUESTER_MISSING");
      }
      const request = chat.joinRequests.get(userId);
      chat.joinRequests.delete(userId);
      joinDecisions.set(`${chat.id}:${userId}`, {
        state: "approved",
        botId: caller.id,
      });
      logJoinRequest(chat, userId, "approved", caller.id, request.invite_link);
      const before = memberStatus(chat, userId);
      admit(chat, userId);
      const logged = chat.events.length;
      // via_join_request is only for requests made without an invite link;
      // every request here came through one, so the link is reported instead.
      emitMemberChange(chat, userId, before, caller, {
        ...(request.invite_link
          ? { invite_link: request.invite_link }
          : { via_join_request: true }),
      });
      const user = requireUser(userId);
      const service = addMessage(chat, user, {
        new_chat_members: [userObject(user)],
      });
      linkService(loggedChange(chat, logged, userId), chat, service);
      emit("message", service);
      return true;
    },
    declineChatJoinRequest: (p, caller, { query = false } = {}) => {
      const userId = userIdParam(p.user_id);
      const chat = query ? requireChat(p.chat_id) : botChat(p.chat_id, caller);
      requireJoinRequests(chat);
      requireRight(
        chat,
        caller,
        "can_invite_users",
        "not enough rights to manage chat join requests",
      );
      const request = chat.joinRequests.get(userId);
      if (!chat.joinRequests.delete(userId)) {
        throw new TelegramError(400, "Bad Request: HIDE_REQUESTER_MISSING");
      }
      joinDecisions.set(`${chat.id}:${userId}`, {
        state: "declined",
        botId: caller.id,
      });
      logJoinRequest(chat, userId, "declined", caller.id, request.invite_link);
      waits.notify();
      return true;
    },
    createChatInviteLink: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      // TDLib refuses a member_limit with creates_join_request before it
      // checks the bot's rights.
      const fields = inviteLinkFields(p);
      requireInviteRights(chat, caller);
      return { ...addInviteLink(chat, caller, fields) };
    },
    exportChatInviteLink: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      requireInviteRights(chat, caller);
      return replacePrimaryLink(chat, caller).invite_link;
    },
    sendVoice: (p, caller) => sendMedia(p, caller, "voice"),
    sendAudio: (p, caller) => sendMedia(p, caller, "audio"),
    sendVideoNote: (p, caller) => sendMedia(p, caller, "video_note"),
    // A live_period other than 0 sends a live location, which TDLib checks
    // with its own text (Client.cpp process_send_location_query, Location.cpp
    // process_live_location).
    sendLocation: (p, caller) => {
      const location = coordinates(
        p,
        Math.trunc(numberParam(p.live_period, 0)) !== 0
          ? "Bad Request: invalid live location specified"
          : "Bad Request: invalid location specified",
      );
      return sendFrom(p, caller, () => ({
        location: {
          ...location(),
          ...liveLocation(p),
          ...accuracyField(streamDouble(String(p.horizontal_accuracy ?? ""))),
        },
      }));
    },
    sendVenue: (p, caller) => {
      const location = coordinates(
        p,
        "Bad Request: wrong venue location specified",
      );
      // Telegram sends a venue without a title or address too, and names one
      // provider, Foursquare before Google (process_send_venue_query).
      const text = (name) => trimSpaces(cleanInput(String(p[name] ?? "")));
      const provider = ["foursquare", "google_place"].find(
        (name) => text(`${name}_id`) || text(`${name}_type`),
      );
      const place = ["id", "type"]
        .map((field) => `${provider}_${field}`)
        .filter(text);
      return sendFrom(p, caller, () => {
        const point = location();
        return {
          venue: {
            location: point,
            title: text("title"),
            address: text("address"),
            ...Object.fromEntries(place.map((name) => [name, text(name)])),
          },
          location: point,
        };
      });
    },
    sendContact: (p, caller) => {
      for (const field of ["phone_number", "first_name"]) {
        if (p[field] === undefined || p[field] === "") {
          throw new TelegramError(
            400,
            `Bad Request: parameter "${field}" is required`,
          );
        }
      }
      return sendFrom(p, caller, {
        contact: {
          phone_number: String(p.phone_number),
          first_name: String(p.first_name),
          ...(p.last_name ? { last_name: String(p.last_name) } : {}),
          ...(p.vcard ? { vcard: String(p.vcard) } : {}),
        },
      });
    },
    sendDice: (p, caller) => {
      const emoji = p.emoji ?? "🎲";
      if (!DICE[emoji]) {
        throw new TelegramError(400, "Bad Request: invalid dice emoji");
      }
      return sendFrom(p, caller, {
        dice: { emoji, value: 1 + Math.floor(Math.random() * DICE[emoji]) },
      });
    },
    sendChatAction: (p, caller) => {
      if (!CHAT_ACTIONS.has(p.action)) {
        throw new TelegramError(
          400,
          "Bad Request: wrong parameter action in request",
        );
      }
      // Not a send: the Bot API server checks the chat as any other call's
      // (Client::process_send_chat_action_query).
      const chat = botChat(p.chat_id, caller);
      requireCanSend(chat, caller);
      return true;
    },
    // An album of up to 10 photos and videos, or of documents or audios
    // alone; one item is sent as an ordinary message (TDLib
    // MessagesManager::send_message_group, check_message_group_message_contents).
    sendMediaGroup: (p, caller) => {
      // The reply is read before the media (process_send_media_group_query).
      const parameters = replyParameters(p);
      if (p.media === undefined || p.media === "") {
        throw new TelegramError(
          400,
          'Bad Request: parameter "media" is required',
        );
      }
      // Every item is read before the chat (get_input_message_contents).
      const items = jsonList(p.media, "media", "InputMedia", (item) => {
        inputMediaType(p, item, { album: true });
        return item;
      });
      const types = items.map((item) => item.type);
      const chat = botChat(p.chat_id, caller, { send: true });
      if (items.length === 0) {
        throw new TelegramError(
          400,
          "Bad Request: there are no messages to send",
        );
      }
      requireCanSend(chat, caller);
      // Telegram parses every InputMedia caption before it checks the reply,
      // and sends none of the album if one fails; their lengths are checked
      // with the files.
      const formatted = items.map((item) => captionFields(item));
      // One send of every item, each answering the same message, which is
      // checked (check_reply_parameters) before send_message_group reads
      // every file and counts the album.
      return sendFrom(
        {
          chat_id: p.chat_id,
          message_thread_id: p.message_thread_id,
          reply_parameters: parameters ?? undefined,
          protect_content: p.protect_content,
        },
        caller,
        () => {
          const media = items.map((item, index) => {
            // A live photo names its still photo too, and an album's
            // documents go as plain files (Client.cpp get_input_media).
            const live = item.type === "live_photo";
            return {
              photo: live ? sentFile(p, item.photo, "photo", caller, {}) : null,
              file: sentFile(
                p,
                item.media,
                item.type,
                caller,
                live ? {} : senderMeta(item),
                {
                  typeName:
                    item.type === "document" ? "DocumentAsFile" : undefined,
                },
              ),
              caption: formatted[index](),
            };
          });
          if (items.length > 10) {
            throw new TelegramError(
              400,
              "Bad Request: too many messages to send as an album",
            );
          }
          for (const alone of ["document", "audio"]) {
            if (types.includes(alone) && types.some((type) => type !== alone)) {
              throw new TelegramError(
                400,
                `Bad Request: ${alone} can't be mixed with other media types`,
              );
            }
          }
          for (const [index, item] of items.entries()) {
            if (item.type === "photo") requirePhoto(p, item.media, index + 1);
            if (item.type === "live_photo") {
              requirePhoto(p, item.photo, index + 1);
            }
          }
          const mediaGroupId =
            items.length > 1 ? String(nextMediaGroupId++) : undefined;
          return media.map(({ photo, file, caption }, index) => ({
            ...mediaFields(photo ? "live_photo" : file.kind, file, photo),
            ...caption,
            ...captionAbove(types[index], items[index], caption),
            ...mediaSpoiler(types[index], items[index]),
            ...(mediaGroupId ? { media_group_id: mediaGroupId } : {}),
          }));
        },
      );
    },
    promoteChatMember: (p, caller) => {
      const userId = userIdParam(p.user_id);
      const chat = botChat(p.chat_id, caller);
      requireSupergroupOrChannel(chat);
      requireUser(userId);
      if (!hasRight(chat, caller.id, "can_promote_members")) {
        throw new TelegramError(400, "Bad Request: not enough rights");
      }
      const current = memberStatus(chat, userId);
      if (current.status === "creator") {
        throw new TelegramError(400, "Bad Request: USER_CREATOR");
      }
      if (!isInChat(chat, userId)) {
        throw new TelegramError(400, "Bad Request: USER_NOT_PARTICIPANT");
      }
      if (
        current.status === "administrator" &&
        current.promotedBy !== caller.id
      ) {
        throw new TelegramError(400, "Bad Request: CHAT_ADMIN_REQUIRED");
      }
      const rights = Object.fromEntries(
        ADMIN_RIGHTS.map((right) => [right, isTrue(p[right])]),
      );
      // The older name still grants it (Client.cpp:16410-16411).
      rights.can_manage_video_chats ||= isTrue(p.can_manage_voice_chats);
      // "For backward compatibility, defaults to True for promotions of
      // channel administrators."
      if (
        chat.type === "channel" &&
        Object.values(rights).some(Boolean) &&
        p.can_restrict_members === undefined
      ) {
        rights.can_restrict_members = true;
      }
      dropRightsChatLacks(chat, rights);
      if (grantsRightNotHeld(chat, rights, caller.id)) {
        throw new TelegramError(400, "Bad Request: RIGHT_FORBIDDEN");
      }
      if (Object.values(rights).some(Boolean)) {
        // Any right implies can_manage_chat, as on Telegram.
        chat.members.set(userId, {
          status: "administrator",
          rights: { ...rights, can_manage_chat: true },
          promotedBy: caller.id,
          ...keptTitle(current),
        });
      } else {
        chat.members.set(userId, { status: "member" });
      }
      void memberChanged(chat, userId, current, caller);
      return true;
    },
    setChatAdministratorCustomTitle: (p, caller) => {
      const userId = userIdParam(p.user_id);
      const chat = botChat(p.chat_id, caller);
      if (["channel", "private"].includes(chat.type)) {
        throw new TelegramError(
          400,
          "Bad Request: method is available only in groups and supergroups",
        );
      }
      const member = memberStatus(chat, userId);
      if (member.status === "creator") {
        throw new TelegramError(
          400,
          "Bad Request: only the owner can edit their custom title",
        );
      }
      if (member.status !== "administrator") {
        throw new TelegramError(
          400,
          "Bad Request: user is not an administrator",
        );
      }
      if (member.promotedBy !== caller.id) {
        throw new TelegramError(
          400,
          "Bad Request: not enough rights to change custom title of the user",
        );
      }
      // Telegram's server renames the RANK_* errors for this method.
      const title = String(p.custom_title ?? "");
      if (/\p{Extended_Pictographic}/u.test(title)) {
        throw new TelegramError(
          400,
          "Bad Request: CUSTOM_TITLE_EMOJI_NOT_ALLOWED",
        );
      }
      if ([...title].length > 16) {
        throw new TelegramError(400, "Bad Request: CUSTOM_TITLE_INVALID");
      }
      chat.members.set(userId, { ...member, customTitle: title || undefined });
      void memberChanged(chat, userId, member, caller);
      return true;
    },
    // TDLib cleans the title and cuts it to 128 characters, then makes each
    // run of spaces, newlines and no-break spaces one space (clean_name), and
    // setting the current title again succeeds without a change
    // (DialogManager.cpp set_dialog_title).
    setChatTitle: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      const title = trimSpaces(
        stripEmpty(p.title, 128).replace(/[ \n\u00a0]+/g, " "),
      );
      if (!title) {
        throw new TelegramError(400, "Bad Request: title must be non-empty");
      }
      requireInfoRight(chat, caller, "change chat title");
      if (title === chat.title) return true;
      chat.title = title;
      // The Bot API delivers the service message to the bot that made the
      // change too (need_skip_update_message keeps outgoing title, photo and
      // pin messages). Not awaited: the bot may be inside its webhook.
      void emit("message", addMessage(chat, caller, { new_chat_title: title }));
      return true;
    },
    // The description is cut to 255 characters (ChatManager.cpp
    // set_channel_description).
    setChatDescription: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      requireInfoRight(chat, caller, "set chat description");
      const description = stripEmpty(p.description, 255);
      if (description === (chat.description ?? "")) {
        throw new TelegramError(
          400,
          "Bad Request: chat description is not modified",
        );
      }
      chat.description = description || undefined;
      return true;
    },
    setChatPhoto: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      requireInfoRight(chat, caller, "change chat photo");
      if (!Buffer.isBuffer(p.photo)) {
        throw new TelegramError(
          400,
          "Bad Request: there is no photo in the request",
        );
      }
      chat.photo = registerPhoto(p.photo);
      void emit(
        "message",
        addMessage(chat, caller, { new_chat_photo: [photoSize(chat.photo)] }),
      );
      return true;
    },
    deleteChatPhoto: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      requireInfoRight(chat, caller, "change chat photo");
      if (!chat.photo) {
        throw new TelegramError(400, "Bad Request: CHAT_NOT_MODIFIED");
      }
      chat.photo = undefined;
      void emit(
        "message",
        addMessage(chat, caller, { delete_chat_photo: true }),
      );
      return true;
    },
    // An edit sets every field of the link; one left out takes its default.
    editChatInviteLink: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      requireInviteRights(chat, caller);
      const fields = inviteLinkFields(p);
      if (String(p.invite_link ?? "") === "") {
        throw new TelegramError(
          400,
          "Bad Request: invite link must be non-empty",
        );
      }
      const invite = chat.inviteLinks.get(String(p.invite_link));
      if (!invite || invite.is_revoked) {
        throw new TelegramError(400, "Bad Request: INVITE_HASH_EXPIRED");
      }
      if (invite.creator.id !== caller.id) {
        throw new TelegramError(400, "Bad Request: CHAT_ADMIN_REQUIRED");
      }
      // Only a non-primary link can be edited.
      if (invite.is_primary) {
        throw new TelegramError(400, "Bad Request: CHAT_INVITE_PERMANENT");
      }
      return {
        ...addInviteLink(chat, caller, {
          ...fields,
          invite_link: invite.invite_link,
        }),
      };
    },
    // A bot sets at most one reaction of its own on a message, an emoji from
    // ReactionTypeEmoji's list; an album takes it on its first message.
    setMessageReaction: (p, caller) => {
      const reactions =
        p.reaction === undefined || p.reaction === ""
          ? []
          : jsonList(p.reaction, "reaction types", "ReactionType", reactionType);
      const chat = botChat(p.chat_id, caller, { readOnly: true });
      let entry = botMessage(chat, p.message_id, caller);
      if (!entry || entry.deleted) {
        throw new TelegramError(400, "Bad Request: message to react not found");
      }
      const group = entry.message.media_group_id;
      if (group) {
        entry = [...chat.messages.values()].find(
          (other) => !other.deleted && other.message.media_group_id === group,
        );
      }
      // TDLib reads "" as no reaction, "$" as the paid one and "#…" as a
      // custom emoji, so none of them is an emoji reaction.
      if (
        reactions.some(
          ({ type, emoji }) =>
            type === "emoji" &&
            (emoji === "" || emoji === "$" || emoji.startsWith("#")),
        )
      ) {
        throw new TelegramError(
          400,
          "Bad Request: invalid reaction type specified",
        );
      }
      if (reactions.length > 1) {
        throw new TelegramError(400, "Bad Request: REACTIONS_TOO_MANY");
      }
      if (
        reactions.some(
          (reaction) =>
            reaction.type === "emoji" && !REACTION_EMOJI.has(reaction.emoji),
        )
      ) {
        throw new TelegramError(400, "Bad Request: REACTION_INVALID");
      }
      entry.reactions ??= new Map();
      if (reactions.length) {
        entry.reactions.set(caller.id, reactions.map(storedReaction));
      } else entry.reactions.delete(caller.id);
      return true;
    },
    // Removes a user's reaction, or the reaction of the sender actor_chat_id
    // names when no user_id is given; needs can_delete_messages. The Bot API
    // server reads the ids and finds the message, TDLib then checks the
    // sender, and Telegram's server the rights last (Client.cpp
    // process_delete_message_reaction_query,
    // MessageQueryManager::delete_reaction_by_sender).
    deleteMessageReaction: (p, caller) => {
      // user_id is read before the chat.
      const byUser = p.user_id != null && p.user_id !== "";
      let senderId = byUser ? userIdParam(p.user_id) : null;
      const chat = requireChat(p.chat_id, caller);
      const entry = botMessage(chat, p.message_id, caller);
      if (!entry || entry.deleted) {
        throw new TelegramError(400, "Bad Request: MESSAGE_ID_INVALID");
      }
      if (!byUser) {
        senderId = actorChatId(p.actor_chat_id);
        // A positive id is a user's, whose reaction goes as with user_id.
        if (!(senderId > 0 ? users.has(senderId) : chats.has(senderId))) {
          throw new TelegramError(
            400,
            "Bad Request: reaction sender not found",
          );
        }
      }
      const user = senderId > 0 ? requireUser(senderId) : null;
      if (!hasRight(chat, caller.id, "can_delete_messages")) {
        throw new TelegramError(
          400,
          "Bad Request: not enough rights to delete reactions",
        );
      }
      // A reaction made as a chat is that chat's: actor_chat_id removes it,
      // and its member's user_id does not.
      const actors = entry.reactionActors ?? new Map();
      let reactor = null;
      let actor = null;
      if (user) {
        if (!actors.has(user.id)) reactor = user;
      } else {
        const found = [...actors].find(([, id]) => id === senderId);
        if (found) {
          reactor = requireUser(found[0]);
          actor = chats.get(senderId);
        }
      }
      if (reactor && entry.reactions?.has(reactor.id)) {
        void changeReaction(chat, entry, reactor, [], actor);
      }
      return true;
    },
    // A guard bot answers a join request query: approve, decline, or leave it
    // to the other administrators.
    answerChatJoinRequestQuery: (p, caller) => {
      // The result is read trimmed and lower-cased, before the query id.
      const result = String(p.result ?? "")
        .trim()
        .toLowerCase();
      if (!["approve", "decline", "queue"].includes(result)) {
        throw new TelegramError(
          400,
          "Bad Request: invalid query result specified",
        );
      }
      const id = String(p.chat_join_request_query_id ?? "");
      const query = joinQueries.get(id);
      if (!query || query.botId !== caller.id) {
        throw new TelegramError(
          400,
          "Bad Request: query is too old and response timeout expired or query ID is invalid",
        );
      }
      joinQueries.delete(id);
      const target = { chat_id: query.chatId, user_id: query.userId };
      if (result === "approve") {
        methods.approveChatJoinRequest(target, caller, { query: true });
      }
      if (result === "decline") {
        methods.declineChatJoinRequest(target, caller, { query: true });
      }
      return true;
    },
    // Revokes a link the bot created; a revoked primary link is replaced by
    // a new one.
    revokeChatInviteLink: (p, caller) => {
      const chat = botChat(p.chat_id, caller);
      requireInviteRights(chat, caller);
      if (String(p.invite_link ?? "") === "") {
        throw new TelegramError(
          400,
          "Bad Request: invite link must be non-empty",
        );
      }
      const invite = chat.inviteLinks.get(String(p.invite_link));
      if (!invite) {
        throw new TelegramError(400, "Bad Request: INVITE_HASH_EXPIRED");
      }
      if (invite.creator.id !== caller.id) {
        throw new TelegramError(400, "Bad Request: CHAT_ADMIN_REQUIRED");
      }
      if (!invite.is_revoked && invite.is_primary) {
        replacePrimaryLink(chat, caller);
      }
      invite.is_revoked = true;
      return { ...invite };
    },
  };

  const methodsByLowerName = new Map(
    Object.entries(methods).map(([name, handler]) => [
      name.toLowerCase(),
      handler,
    ]),
  );

  /** deleteMessages' message_ids, checked as Client::get_message_ids does. */
  function messageIds(value) {
    if (value === undefined || value === "") {
      throw new TelegramError(
        400,
        "Bad Request: message identifiers are not specified",
      );
    }
    if (!Array.isArray(jsonParam(value, "message_ids"))) {
      throw new TelegramError(
        400,
        "Bad Request: expected an Array of message identifiers",
      );
    }
    if (value.length > 100) {
      throw new TelegramError(
        400,
        "Bad Request: too many message identifiers specified",
      );
    }
    return value.map((id) => {
      if (!["number", "string"].includes(typeof id)) {
        throw new TelegramError(
          400,
          "Bad Request: message identifier must be a Number",
        );
      }
      if (!/^-?\d+$/.test(String(id)) || Math.abs(Number(id)) >= 2 ** 31) {
        throw new TelegramError(
          400,
          "Bad Request: can't parse message identifier as a Number",
        );
      }
      if (Number(id) <= 0) {
        throw new TelegramError(
          400,
          "Bad Request: invalid message identifier specified",
        );
      }
      return Number(id);
    });
  }

  /**
   * reply_markup, checked as Client::get_reply_markup reads it, when it has
   * an inline keyboard with at least one row; else undefined. Like the Bot API
   * server, it refuses a button without text or an action while reading the
   * request, before any chat or message check, and keeps of each button only
   * its text, icon, style and the one action it reads, as
   * JsonInlineKeyboardButton returns it. After the keyboards it reads the
   * flags, and a reply keyboard's own flags only with one.
   */
  function inlineMarkup(value) {
    const markup = jsonParam(value, "reply keyboard markup");
    if (markup === undefined) return undefined;
    if (!isObject(markup)) {
      throw new TelegramError(
        400,
        "Bad Request: object expected as reply markup",
      );
    }
    for (const field of ["keyboard", "inline_keyboard"]) {
      if (field in markup && !Array.isArray(markup[field])) {
        throw new TelegramError(
          400,
          `Bad Request: field "${field}" must be of type Array`,
        );
      }
    }
    const kept = (button) => {
      if (typeof button !== "object" || button === null) return button;
      try {
        requiredString(button, "text");
      } catch (error) {
        throw new TelegramError(
          400,
          `Bad Request: can't parse InlineKeyboardButton: ${error.message}`,
        );
      }
      const action = inlineButtonAction(button);
      if (!action) {
        throw new TelegramError(
          400,
          "Bad Request: can't parse InlineKeyboardButton: Text buttons are not allowed in the inline keyboard",
        );
      }
      return Object.fromEntries(
        ["text", "icon_custom_emoji_id", "style", action]
          .filter((field) => Object.hasOwn(button, field))
          .map((field) => [field, button[field]]),
      );
    };
    const inline =
      markup.inline_keyboard?.length > 0
        ? {
            inline_keyboard: markup.inline_keyboard.map((row) =>
              Array.isArray(row) ? row.map(kept) : row,
            ),
          }
        : undefined;
    requireBooleans(markup, [
      "hide_keyboard",
      "remove_keyboard",
      "personal_keyboard",
      "selective",
      "force_reply_keyboard",
      "force_reply",
      ...(markup.keyboard?.length > 0
        ? ["resize_keyboard", "one_time_keyboard", "is_persistent"]
        : []),
    ]);
    return inline;
  }

  /**
   * The URLs of a reply keyboard's web_app buttons, read as
   * Client::get_keyboard_button reads them: a button that also asks for a
   * contact, location or poll is one of those.
   */
  function keyboardAppUrls(markup) {
    return (markup?.keyboard ?? [])
      .flat()
      .filter(
        (button) =>
          isObject(button) &&
          button.web_app !== undefined &&
          button.request_poll === undefined &&
          !["request_phone_number", "request_contact", "request_location"].some(
            (field) => isTrue(button[field]),
          ),
      )
      .map((button) => {
        try {
          requiredString(button, "text");
          if (!isObject(button.web_app)) {
            throw new Error(`Field "web_app" must be of type Object`);
          }
          return requiredString(button.web_app, "url");
        } catch (error) {
          throw new TelegramError(
            400,
            `Bad Request: can't parse KeyboardButton: ${error.message}`,
          );
        }
      });
  }

  /**
   * Refuses a Web App URL of a reply keyboard TDLib does not take
   * (KeyboardButton.cpp get_keyboard_button).
   */
  function requireKeyboardApps(urls, chat) {
    const refuse = (reason) => new TelegramError(400, `Bad Request: ${reason}`);
    for (const url of urls) {
      if (chat.type !== "private") {
        throw refuse("web App buttons can be used in private chats only");
      }
      if (linkUserId(url) !== null) {
        throw refuse("link to a user can't be used in Web App URL buttons");
      }
      const { error } = checkHttpsLink(url);
      if (error) {
        throw refuse(
          `keyboard button Web App URL '${url}' is invalid: ${error}`,
        );
      }
    }
  }

  /**
   * The request_managed_bot buttons of a reply keyboard, read as
   * Client::get_keyboard_button_type reads them.
   */
  function managedBotRequests(markup) {
    return (markup?.keyboard ?? [])
      .flat()
      .filter((button) => isObject(button?.request_managed_bot))
      .map(({ request_managed_bot: request }) => {
        try {
          return {
            id: Number(requiredLong(request, "request_id")),
            name: request.suggested_name || null,
            username: request.suggested_username || null,
          };
        } catch (error) {
          throw new TelegramError(
            400,
            `Bad Request: can't parse KeyboardButton: ${error.message}`,
          );
        }
      });
  }

  /**
   * An inline keyboard with its buttons' URLs as TDLib checks and rewrites
   * them (InlineKeyboardButton.cpp get_inline_keyboard_button). TDLib reads
   * the keyboard once the chat and message are found, before a sent or edited
   * text's length.
   */
  function checkedMarkup(markup) {
    if (!markup) return markup;
    const refuse = (reason) => new TelegramError(400, `Bad Request: ${reason}`);
    const checked = (button) => {
      const action = inlineButtonAction(button);
      if (action === "url") {
        const url = String(button.url);
        const userId = linkUserId(url);
        if (userId !== null)
          return { ...button, url: `tg://user?id=${userId}` };
        const link = checkLink(url);
        if (link.error) {
          throw refuse(
            `inline keyboard button URL '${url}' is invalid: ${link.error}`,
          );
        }
        return { ...button, url: link.url };
      }
      const name = { web_app: "Web App", login_url: "login" }[action];
      const url = button?.[action]?.url;
      if (!name || typeof url !== "string") return button;
      if (linkUserId(url) !== null) {
        throw refuse(`link to a user can't be used in ${name} URL buttons`);
      }
      const link = checkHttpsLink(url);
      if (link.error) {
        throw refuse(
          `inline keyboard button ${name} URL '${url}' is invalid: ${link.error}`,
        );
      }
      return { ...button, [action]: { ...button[action], url: link.url } };
    };
    return {
      ...markup,
      inline_keyboard: markup.inline_keyboard.map((row) =>
        Array.isArray(row) ? row.map(checked) : row,
      ),
    };
  }

  /** Refuses a button's URL Telegram's server does not take (takesLink). */
  function requireTakenUrl(url) {
    const link = checkLink(String(url)).url;
    if (link && !takesLink(link)) {
      throw new TelegramError(400, "Bad Request: BUTTON_URL_INVALID");
    }
  }

  /**
   * callback_data is 1-64 bytes (https://core.telegram.org/bots/api#inlinekeyboardbutton),
   * a tg://user?id= button names a user there is, and a link is one Telegram
   * takes (takesLink). Telegram's servers, not the Bot API server, refuse
   * others, so this comes after the chat and message checks, as the message is
   * stored.
   */
  function requireButtonData(markup) {
    for (const button of markup?.inline_keyboard.flat() ?? []) {
      const action = inlineButtonAction(button);
      if (action === "url") {
        const userId = linkUserId(String(button.url));
        if (userId !== null && !users.has(userId)) {
          throw new TelegramError(400, "Bad Request: BUTTON_USER_INVALID");
        }
      }
      if (["url", "web_app", "login_url"].includes(action)) {
        requireTakenUrl(action === "url" ? button.url : button[action]?.url);
      }
      if (
        action === "callback_data" &&
        Buffer.byteLength(String(button.callback_data)) > 64
      ) {
        throw new TelegramError(400, "Bad Request: BUTTON_DATA_INVALID");
      }
    }
  }

  /**
   * A reply keyboard, its removal or ForceReply. Telegram keeps it on the
   * message without showing it in Message.reply_markup, and such a message
   * can't be edited (TDLib can_edit_message).
   */
  function isReplyKeyboard(markup) {
    return (
      (Array.isArray(markup?.keyboard) && markup.keyboard.length > 0) ||
      (!inlineMarkup(markup) &&
        (markup?.remove_keyboard === true || markup?.force_reply === true))
    );
  }

  /**
   * Sends one message, or, when the content is a list, an album of them in
   * one send (sendMessageAlbum). `what` is what a bot that may not send is
   * told it has no rights for.
   */
  async function sendFrom(p, caller, fields, what) {
    const parameters = replyParameters(p);
    // Message.reply_markup only ever carries an inline keyboard; reply
    // keyboards and ForceReply are shown to the user, not echoed back. The
    // inline rows are read even when a reply keyboard wins.
    const inline = inlineMarkup(p.reply_markup);
    const keyboard = isReplyKeyboard(p.reply_markup);
    const requests = keyboard ? managedBotRequests(p.reply_markup) : [];
    const apps = keyboard ? keyboardAppUrls(p.reply_markup) : [];
    const given = keyboard ? undefined : inline;
    const ephemeral = p.ephemeral_message_parameters;
    const chat = botChat(p.chat_id, caller, { send: true });
    requireCanSend(chat, caller, what);
    if (requests.length > 0) {
      if (chat.type !== "private") {
        throw new TelegramError(
          400,
          "Bad Request: managed bots can be requested in private chats only",
        );
      }
      // Only for a bot that manages others; no source gives Telegram's refusal.
      if (!caller.managesBots) {
        throw unimplementedCase("request_managed_bot without can_manage_bots");
      }
    }
    requireTopic(chat, topicParam(p));
    // Checking the topic loads it into the bot's TDLib (Client.cpp
    // check_message_topic, getForumTopic), which then knows it.
    const sentTopic = topicsOf(chat)?.get(topicParam(p));
    if (sentTopic && !sentTopic.knownTo?.includes(caller.id)) {
      (sentTopic.knownTo ??= []).push(caller.id);
    }
    const reply = replyFields(chat, p, caller, parameters);
    const thread = topicParam(p) || threadOfReply(chat, reply.reply_to_message);
    const markup = checkedMarkup(given);
    requireKeyboardApps(apps, chat);
    // Content given as a function is read only now, after the chat and reply
    // checks, as TDLib reads a file or live location only when it sends.
    const body = typeof fields === "function" ? fields(chat) : fields;
    // Telegram's server, not the Bot API server or TDLib, decides who may
    // get an ephemeral message, so that comes after their checks.
    const receiver =
      ephemeral?.receiver_user_id != null
        ? ephemeralReceiver(chat, caller, ephemeral, body)
        : null;
    requireButtonData(markup);
    for (const url of apps) requireTakenUrl(url);
    requireOpenTopic(chat, caller.id, thread, (text) => {
      throw new TelegramError(400, `Bad Request: ${text}`);
    });
    const bodies = Array.isArray(body) ? body : [body];
    if (floodControl === true) await waitForFlood(chat, caller, bodies.length);
    const sent = bodies.map((item) => {
      const content = {
        ...item,
        ...reply,
        ...(markup ? { reply_markup: markup } : {}),
        ...(thread && topicsOf(chat)
          ? { message_thread_id: thread, is_topic_message: true }
          : {}),
        ...(isTrue(p.protect_content) ? { has_protected_content: true } : {}),
      };
      if (receiver) return addEphemeralMessage(chat, caller, receiver, content);
      const message = addMessage(chat, caller, content);
      if (keyboard) {
        const entry = chat.messages.get(message.message_id);
        entry.replyKeyboard = true;
        if (requests.length > 0) entry.managedBotRequests = requests;
      }
      return message;
    });
    return Array.isArray(body) ? sent : sent[0];
  }

  /**
   * The member an ephemeral message (Bot API 10.2) may go to: one who is not a
   * bot, in a group or supergroup. A bot that administers the chat may send one
   * at any time; any other bot only within 15 seconds of an eligible action,
   * named by callback_query_id or reply_parameters.ephemeral_message_id
   * (https://core.telegram.org/bots/api#ephemeral-messages-and-commands).
   * Members cannot send ephemeral messages here, so only a callback query from
   * the receiver qualifies. First, TDLib refuses content it does not send as
   * an ephemeral message: a poll, a dice or a live location
   * (MessagesManager::send_ephemeral_message,
   * is_allowed_ephemeral_message_content).
   * UNVERIFIED: Telegram does not document the errors after that one.
   */
  function ephemeralReceiver(chat, caller, ephemeral, body) {
    if (
      ["poll", "dice"].includes(contentType(body)) ||
      body.location?.live_period
    ) {
      throw new TelegramError(
        400,
        "Bad Request: unallowed message content specified",
      );
    }
    const receiver = requireUser(ephemeral.receiver_user_id);
    if (!["group", "supergroup"].includes(chat.type)) {
      throw new TelegramError(400, "Bad Request: PEER_ID_INVALID");
    }
    if (receiver.is_bot) {
      throw new TelegramError(400, "Bad Request: USER_IS_BOT");
    }
    if (!isInChat(chat, receiver.id)) {
      throw new TelegramError(400, "Bad Request: USER_NOT_PARTICIPANT");
    }
    if (memberStatus(chat, caller.id).status === "administrator") {
      return receiver;
    }
    const query = recentQueries.get(String(ephemeral.callback_query_id ?? ""));
    if (
      query?.botId !== caller.id ||
      query.userId !== receiver.id ||
      clock.now() - query.at > EPHEMERAL_REPLY_MS
    ) {
      throw new TelegramError(400, "Bad Request: CHAT_ADMIN_REQUIRED");
    }
    return receiver;
  }

  // Flood control, when floodControl is set: the limits Telegram publishes for
  // a bot's messages, not its internal algorithm.
  // https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this
  // Recent send times (server clock, ms), oldest first, for each bot in each
  // chat and for each bot across its chats; an album adds one per message.
  const recentSends = new Map();
  function floodWait(chat, caller, count) {
    const at = clock.now();
    const inChat = `${caller.id}:${chat.id}`;
    const limits = [
      // "In a single chat, avoid sending more than one message per second.
      // We may allow short bursts that go over this limit": an album goes
      // once the chat's last send is a second old.
      [inChat, 1, 1000],
      // "In a group, bots are not be able to send more than 20 messages per
      // minute."
      ...(chat.type === "group" || chat.type === "supergroup"
        ? [[inChat, 20, 60_000]]
        : []),
      // "bots are not able to broadcast more than about 30 messages per second"
      [String(caller.id), 30, 1000],
    ];
    let wakeupAt = at;
    for (const [key, limit, windowMs] of limits) {
      // The send fits once the window holds room for all its messages.
      const oldest = recentSends.get(key)?.at(-Math.max(1, limit - count + 1));
      if (oldest !== undefined && oldest > at - windowMs) {
        wakeupAt = Math.max(wakeupAt, oldest + windowMs);
      }
    }
    return wakeupAt - at;
  }

  /**
   * A send over a limit gets FLOOD_WAIT_X from Telegram, X being the whole
   * seconds to wait. The Bot API server's TDLib, for a bot, waits X seconds and
   * sends again while the waits of the send add up to at most 8 seconds;
   * after that it fails the send with 429 "Too Many Requests: retry after X"
   * (NetQueryCreator.cpp total_timeout_limit, NetQueryDelayer::delay), which
   * the Bot API server passes on (Client::fail_query_with_error).
   */
  async function waitForFlood(chat, caller, count) {
    let waited = 0;
    for (
      let wait = floodWait(chat, caller, count);
      wait > 0 && !stopped;
      wait = floodWait(chat, caller, count)
    ) {
      const seconds = Math.ceil(wait / 1000);
      waited += seconds;
      if (waited > 8) {
        throw new TelegramError(
          429,
          `Too Many Requests: retry after ${seconds}`,
          { retry_after: seconds },
        );
      }
      await delayResponse(seconds * 1000);
    }
    for (const key of [`${caller.id}:${chat.id}`, String(caller.id)]) {
      const sends = recentSends.get(key) ?? [];
      sends.push(...Array(count).fill(clock.now()));
      // No limit looks further back than 30 sends.
      recentSends.set(key, sends.slice(-30));
    }
  }

  /**
   * reply_parameters, or the older reply_to_message_id, as
   * Client::get_reply_parameters reads them; reply_to_message_id is read as
   * get_message_id reads it, 0 (none) when it has no digits or is negative.
   */
  function replyParameters(p) {
    const given = jsonParam(p.reply_parameters, "reply parameters");
    if (given === undefined) {
      return p.reply_to_message_id != null
        ? {
            message_id: clampedInteger(
              p.reply_to_message_id,
              0,
              0,
              2 ** 31 - 1,
            ),
            allow_sending_without_reply: isTrue(p.allow_sending_without_reply),
          }
        : null;
    }
    if (!isObject(given)) {
      throw new TelegramError(
        400,
        "Bad Request: object expected as reply parameters",
      );
    }
    requireBooleans(given, ["allow_sending_without_reply"]);
    return given;
  }

  /**
   * The reply fields of a bot send. Its reply parameters answer a message in
   * this chat with reply_to_message, or, with chat_id, one in another chat the
   * bot can read with external_reply; a quote must be found in the message it
   * answers. A message_id of 0 or less names no message, as none does
   * (Client.cpp check_reply_parameters). Else, in a forum topic, the send
   * answers the topic's creation message.
   * https://core.telegram.org/bots/api#replyparameters
   */
  function replyFields(chat, p, caller, parameters) {
    if (parameters?.message_id == null || Number(parameters.message_id) <= 0) {
      const original = topicReply(chat, topicParam(p));
      return original ? { reply_to_message: original } : {};
    }
    // A chat_id naming the send's own chat is an ordinary reply (Client.cpp
    // check_reply_parameters).
    const source =
      parameters.chat_id == null ||
      String(parameters.chat_id) === String(p.chat_id)
        ? chat
        : (chats.get(Number(parameters.chat_id)) ??
          privateChatOf(parameters.chat_id, caller.id));
    if (!source) throw new TelegramError(400, "Bad Request: chat not found");
    // Another group or channel is checked for reading (check_chat with
    // AccessRights::Read in Client.cpp check_reply_parameters). Only a public
    // supergroup or channel lets a non-member through to have_message_access,
    // and none here holds messages.
    if (source !== chat && source.type !== "private") {
      checkChatAccess(source, caller, { readOnly: true, readsUpgraded: true });
    }
    const entry = botMessage(source, parameters.message_id, caller);
    if (
      !entry ||
      entry.deleted ||
      (source.type === "group" && !isInChat(source, caller.id))
    ) {
      if (parameters.allow_sending_without_reply === true) return {};
      throw new TelegramError(
        400,
        "Bad Request: message to be replied not found",
      );
    }
    const quote = replyQuote(entry.message, parameters);
    if (source === chat) {
      const { reply_to_message: _nested, ...original } = entry.message;
      return { reply_to_message: original, ...(quote ? { quote } : {}) };
    }
    const automatic = quote ?? automaticQuote(entry.message);
    return {
      external_reply: externalReply(source, entry.message),
      ...(automatic ? { quote: automatic } : {}),
    };
  }

  /** The text a quote is taken from: a message's text, or its caption. */
  function quotable(message) {
    return message.text !== undefined
      ? { text: message.text, entities: message.entities ?? [] }
      : {
          text: message.caption ?? "",
          entities: message.caption_entities ?? [],
        };
  }

  function quoteEntities(entities) {
    return entities.filter((entity) => QUOTE_ENTITIES.includes(entity.type));
  }

  /**
   * reply_parameters.quote: an exact substring of the replied message,
   * including its bold, italic, underline, strikethrough, spoiler,
   * custom_emoji and date_time entities, else the send fails with
   * QUOTE_TEXT_INVALID (https://core.telegram.org/method/messages.sendMessage).
   * Its position is the one the sender gives, moved past the spaces trimmed
   * from the quote's start, or 0 when out of range (TDLib MessageQuote).
   */
  function replyQuote(message, parameters) {
    if (parameters.quote == null || parameters.quote === "") return null;
    if (message.rich_message) {
      throw unimplementedCase("reply_parameters.quote of a rich message");
    }
    const quote = formatOrFail(
      String(parameters.quote),
      parameters.quote_parse_mode,
      parameters.quote_entities,
    );
    if (!quote.text) return null;
    const entities = quoteEntities(quote.entities);
    const original = quotable(message);
    const kept = quoteEntities(original.entities);
    const key = (list) =>
      list
        .map((entity) => JSON.stringify(Object.entries(entity).sort()))
        .sort()
        .join();
    const length = quote.text.length;
    let found = false;
    for (
      let at = original.text.indexOf(quote.text);
      at !== -1 && !found;
      at = original.text.indexOf(quote.text, at + 1)
    ) {
      // The original's entities over that stretch, cut to it.
      const within = kept
        .map((entity) => {
          const start = Math.max(entity.offset, at);
          const end = Math.min(entity.offset + entity.length, at + length);
          return { ...entity, offset: start - at, length: end - start };
        })
        .filter((entity) => entity.length > 0);
      found = key(within) === key(entities);
    }
    if (!found) throw new TelegramError(400, "Bad Request: QUOTE_TEXT_INVALID");
    const position = Number(parameters.quote_position ?? 0);
    return {
      text: quote.text,
      ...(entities.length > 0 ? { entities } : {}),
      position:
        position >= 0 && position <= 1000000 ? position + quote.ltrim : 0,
      is_manual: true,
    };
  }

  /**
   * The quote Telegram adds to a reply to another chat that chose none: the
   * replied message's text or caption, up to 1024 characters, with the
   * entities a quote keeps (TDLib RepliedMessageInfo.cpp and
   * MessageQuote::create_automatic_quote). A rich message's is made of
   * TextQuote.rich_texts, which this server does not make: the reply goes out
   * without it, and the gap is reported.
   */
  function automaticQuote(message) {
    if (message.rich_message) {
      reportUnimplemented("the quote of a rich message from another chat");
      return null;
    }
    const original = quotable(message);
    if (!original.text) return null;
    const text = [...original.text].slice(0, QUOTE_LENGTH_MAX).join("");
    const entities = quoteEntities(original.entities)
      .filter((entity) => entity.offset < text.length)
      .map((entity) => ({
        ...entity,
        length: Math.min(entity.length, text.length - entity.offset),
      }));
    return {
      text,
      ...(entities.length > 0 ? { entities } : {}),
      position: 0,
    };
  }

  /**
   * A forward's fields: forward_origin, then the older fields the Bot API
   * server still writes beside it, as JsonMessage writes them
   * (Client.cpp:4772-4813): forward_from for a user; forward_from_chat and
   * forward_signature, when signed, for a chat; forward_sender_name, when
   * not empty, for a hidden user; forward_from_chat, forward_from_message_id
   * and forward_signature for a channel post; then forward_date, the
   * origin's date.
   */
  function forwardFields(origin) {
    const signature = origin.author_signature
      ? { forward_signature: origin.author_signature }
      : {};
    return {
      forward_origin: origin,
      ...(origin.type === "user" ? { forward_from: origin.sender_user } : {}),
      ...(origin.type === "chat"
        ? { forward_from_chat: origin.sender_chat, ...signature }
        : {}),
      ...(origin.type === "hidden_user" && origin.sender_user_name
        ? { forward_sender_name: origin.sender_user_name }
        : {}),
      ...(origin.type === "channel"
        ? {
            forward_from_chat: origin.chat,
            forward_from_message_id: origin.message_id,
            ...signature,
          }
        : {}),
      forward_date: origin.date,
    };
  }

  /**
   * Where a message came from, as a forward or an external reply shows it: a
   * forward keeps its first origin, a channel post names the channel, and
   * anything else its sender (TDLib get_forwarded_message_origin).
   */
  function messageOrigin(chat, message) {
    if (message.forward_origin) return structuredClone(message.forward_origin);
    if (chat.type === "channel") {
      return {
        type: "channel",
        chat: message.chat,
        message_id: message.message_id,
        date: message.date,
      };
    }
    // Sent on behalf of a chat in a group: the chat, and an anonymous
    // administrator's signature, as Telegram's forward header has them
    // (TDLib MessageOrigin::get_message_origin_object).
    return message.sender_chat
      ? {
          type: "chat",
          sender_chat: message.sender_chat,
          ...(message.author_signature
            ? { author_signature: message.author_signature }
            : {}),
          date: message.date,
        }
      : { type: "user", sender_user: message.from, date: message.date };
  }

  /**
   * ExternalReplyInfo for a reply to another chat: the message's origin, its
   * chat and id when the chat is a supergroup or a channel, and its media
   * without the caption, or a text's link preview options; a rich message
   * shows only in the quote (TDLib
   * RepliedMessageInfo.cpp, Client.cpp JsonExternalReplyInfo). A live photo
   * is live_photo alone, without the photo a message also carries.
   * https://core.telegram.org/bots/api#externalreplyinfo
   */
  function externalReply(chat, message) {
    const origin = messageOrigin(chat, message);
    const type = message.live_photo ? "live_photo" : contentType(message);
    const content =
      type === "text"
        ? message.link_preview_options
          ? { link_preview_options: message.link_preview_options }
          : {}
        : type && type !== "rich_message"
          ? { [type]: message[type] }
          : {};
    return {
      origin,
      ...(origin.type === "channel"
        ? { chat: origin.chat, message_id: origin.message_id }
        : ["supergroup", "channel"].includes(chat.type)
          ? { chat: chatObject(chat), message_id: message.message_id }
          : {}),
      ...structuredClone(content),
    };
  }

  /**
   * text, entities and link_preview_options of a bot's message, after
   * parse_mode or explicit entities. The Bot API server refuses an empty text
   * and parses the rest as the request is read. The returned step is called
   * once the chat, reply and message are found, where TDLib refuses text that
   * shows nothing unless a link preview URL goes with it
   * (InputMessageText.cpp). Telegram allows 4096 characters (code points, as
   * TDLib's utf8_length counts them): a send is refused by TDLib with
   * "message is too long", an edit by Telegram's server with MESSAGE_TOO_LONG.
   */
  function textFields(p, tooLong = "Bad Request: message is too long") {
    const preview = jsonParam(p.link_preview_options, "link preview options");
    if (preview !== undefined) {
      if (!isObject(preview)) {
        throw new TelegramError(
          400,
          "Bad Request: object expected as link preview options",
        );
      }
      requireBooleans(preview, [
        "is_disabled",
        "prefer_small_media",
        "prefer_large_media",
        "show_above_text",
      ]);
    }
    const text = String(p.text ?? "");
    if (!text) {
      throw new TelegramError(400, "Bad Request: message text is empty");
    }
    const formatted = formatOrFail(text, p.parse_mode, p.entities);
    const options = linkPreviewOptions(p, formatted);
    return () => {
      const empty = isEmptyText(formatted.text);
      const given = givenPreviewUrl(p);
      if (empty && !given) {
        throw new TelegramError(400, "Bad Request: text must be non-empty");
      }
      if ([...formatted.text].length > 4096)
        throw new TelegramError(400, tooLong);
      if (given && !givenPreview(given)) {
        throw new TelegramError(
          400,
          `Bad Request: ${empty ? "MESSAGE_EMPTY" : "WEBPAGE_URL_INVALID"}`,
        );
      }
      return {
        text: formatted.text,
        ...(formatted.entities.length > 0
          ? { entities: formatted.entities }
          : {}),
        ...(options ? { link_preview_options: options } : {}),
      };
    };
  }

  /**
   * rich_message of a send, an edit or, with `draft`, a draft (Client.cpp
   * get_input_rich_message). The Bot API server reads it with the request;
   * the returned step makes the Message field once the chat is known.
   */
  function richFields(p, caller, { draft = false } = {}) {
    // What rich.js refuses or does not know, as this server answers it.
    const answered = (work) => {
      try {
        return work();
      } catch (error) {
        if (error instanceof RichMessageError) {
          throw new TelegramError(
            400,
            `Bad Request: ${lowerFirst(error.message)}`,
          );
        }
        if (error instanceof UnsettledRichCase) {
          throw unimplementedCase(`rich_message with ${error.message}`);
        }
        throw error;
      }
    };
    return answered(() => {
      const given = jsonParam(p.rich_message, "rich message");
      if (given === undefined) {
        throw new RichMessageError("Rich message must be non-empty");
      }
      const make = readRichMessage(given, {
        draft,
        user: entityUser,
        input: (input) => richInput(p, input, caller, draft),
        source: richSource,
      });
      return (chat) => {
        const message = answered(make);
        if (chat) requireRichMediaRights(chat, caller, message);
        return { rich_message: message };
      };
    });
  }

  /**
   * A bot restricted from a kind of media can't send a rich message that has
   * it (TDLib RichMessage::can_send).
   */
  function requireRichMediaRights(chat, caller, message) {
    if (chat.type === "private") return;
    const member = memberStatus(chat, caller.id);
    if (member.status !== "restricted") return;
    for (const type of richMessageMedia(message)) {
      const { permission } =
        type === "photo"
          ? { permission: "can_send_photos" }
          : MEMBER_MEDIA[type === "voice_note" ? "voice" : type];
      if (member.permissions?.[permission] !== true) {
        throw new TelegramError(
          400,
          "Bad Request: not enough rights to send the rich message to the chat",
        );
      }
    }
  }

  /** A rich message's media block (RichBlockPhoto and the like) for a file. */
  function richMediaBlock(file, spoiler) {
    const type = file.kind === "voice" ? "voice_note" : file.kind;
    if (
      !["photo", "video", "animation", "audio", "voice_note", "document"].some(
        (known) => known === type,
      )
    ) {
      throw unimplementedCase(`rich_message with a ${type} file`);
    }
    return {
      type,
      [type]: mediaField(file.kind, file),
      ...(spoiler && ["photo", "video", "animation"].includes(type)
        ? { has_spoiler: true }
        : {}),
    };
  }

  /**
   * An InputMedia in a rich message. It is read with the request
   * (inputMediaType), and the returned step makes its block. A draft takes
   * only files Telegram has (TDLib DialogActionManager::send_dialog_action).
   */
  function richInput(p, input, caller, draft) {
    let type;
    try {
      type = inputMediaType(p, input, { voiceNotes: true });
    } catch (error) {
      throw new RichMessageError(error.message);
    }
    return () => {
      const kind = type === "voice_note" ? "voice" : type;
      const named = namedFile(p, input.media);
      if (draft && (Buffer.isBuffer(named) || !files.has(named))) {
        throw new RichMessageError(
          "New files can't be uploaded using the method",
        );
      }
      const file = sentFile(p, input.media, kind, caller, senderMeta(input));
      if (kind === "photo") requirePhoto(p, input.media);
      return richMediaBlock(file, input.has_spoiler === true);
    };
  }

  /**
   * The media a Markdown or HTML link names: tg://photo?id= and the like one
   * of InputRichMessage.media, an HTTP URL a file Telegram fetches. This
   * server fetches nothing: a one-byte file stands in for it, of the kind its
   * extension says, or else its tag. UNVERIFIED: Telegram goes by the MIME
   * type its fetch finds.
   */
  function richSource({ src, tag, spoiler }, media) {
    const link = /^tg:\/\/(photo|video|document|audio)\?id=([^&#]*)$/i.exec(
      src,
    );
    if (link) {
      const found = media.get(link[2]);
      const kinds = {
        photo: ["photo"],
        video: ["video", "animation"],
        audio: ["audio", "voice_note"],
        document: ["document"],
      }[link[1].toLowerCase()];
      if (!found || !kinds.includes(found.type)) {
        throw unimplementedCase(`rich_message with ${src}, not in its media`);
      }
      const block = found.resolve();
      const covered = ["photo", "video", "animation"].includes(block.type);
      return spoiler && covered ? { ...block, has_spoiler: true } : block;
    }
    if (!/^https?:\/\//i.test(src) || unparsableUrl(src)) {
      throw unimplementedCase(`rich_message with media from ${src}`);
    }
    const extension = /\.([a-z0-9]+)$/i.exec(src.replace(/[?#].*$/s, ""))?.[1];
    const kind =
      RICH_MEDIA_EXTENSIONS[extension?.toLowerCase()] ??
      { video: "video", audio: "audio", "tg-document": "document" }[tag] ??
      "photo";
    return richMediaBlock(registerFile(Buffer.alloc(1), kind, {}), spoiler);
  }

  /** The text of a draft: up to 4096 characters, or none for "Thinking…". */
  function draftText(p) {
    const formatted = formatOrFail(
      String(p.text ?? ""),
      p.parse_mode,
      p.entities,
    );
    return () => {
      if (isEmptyText(formatted.text)) return { text: "" };
      if ([...formatted.text].length > 4096) {
        throw new TelegramError(400, "Bad Request: MESSAGE_TOO_LONG");
      }
      return {
        text: formatted.text,
        ...(formatted.entities.length > 0
          ? { entities: formatted.entities }
          : {}),
      };
    };
  }

  /**
   * A bot shows the user a message it is still writing (sendMessageDraft,
   * sendRichMessageDraft): no message, only what stands in the private chat
   * for 30 seconds or until the bot sends one. Each topic has a draft of its
   * own (https://core.telegram.org/bots/ai). A later draft replaces it.
   * Elsewhere Telegram answers TEXTDRAFT_PEER_INVALID
   * (https://core.telegram.org/method/messages.setTyping).
   * UNVERIFIED: a draft the user stopped takes no further changes until the
   * next message in its topic; Telegram documents only that the button stops
   * further drafts, and the bot is answered True here. Two drafts with their own draft_id in one topic,
   * which "not all Telegram clients" show, replace each other here.
   */
  function sendDraft(p, caller, read) {
    const id = clampedInteger(p.draft_id, 0, -(2 ** 63), 2 ** 63);
    const chat = botChat(p.chat_id, caller, { send: true });
    requireCanSend(chat, caller);
    const content = read();
    if (chat.type !== "private") {
      throw new TelegramError(400, "Bad Request: TEXTDRAFT_PEER_INVALID");
    }
    if (id === 0) throw unimplementedCase("a message draft with draft_id 0");
    const thread = topicParam(p);
    // Unlike a send, a draft's topic is checked by Telegram alone
    // (Client.cpp process_send_message_draft_query).
    if (thread && !topicsOf(chat)?.has(thread)) {
      throw unimplementedCase("a message draft in a topic that does not exist");
    }
    if (chat.stoppedDrafts?.get(thread) !== id) {
      (chat.drafts ??= new Map()).set(thread, {
        ...(thread ? { message_thread_id: thread } : {}),
        draft_id: id,
        at: clock.now(),
        requestId: execution.getStore()?.request_id ?? null,
        ...content,
        can_stop: isTrue(p.can_stop),
        keep_on_stop: isTrue(p.keep_on_stop),
        stopped: false,
      });
      scheduleDraftEnd(chat, thread);
    }
    appliedCheckpoint();
    waits.notify();
    return true;
  }

  /** Takes a draft away when its time is up, so that the viewer hears. */
  function scheduleDraftEnd(chat, thread) {
    const key = `draft:${privateKey(chat.id, chat.botId)}:${thread}`;
    expiryTasks.get(key)?.();
    expiryTasks.delete(key);
    const draft = chat.drafts?.get(thread);
    if (!draft) return;
    const cancel = clock.schedule(
      () => {
        expiryTasks.delete(key);
        if (!shownDraft(chat, thread)) chat.drafts.delete(thread);
        waits.notify();
      },
      Math.max(0, draft.at + DRAFT_MS - clock.now()),
      { passive: true },
    );
    expiryTasks.set(key, cancel);
  }

  /** The draft on the user's screen in a topic (0: in none), or null. */
  function shownDraft(chat, thread) {
    const draft = chat?.drafts?.get(thread);
    return draft && clock.now() - draft.at < DRAFT_MS ? draft : null;
  }

  /** A draft as the control API shows it. */
  function draftView(draft) {
    if (!draft) return null;
    const { at: _at, requestId: _request, ...view } = draft;
    return structuredClone(view);
  }

  /**
   * The user presses a draft's Stop button: the bot gets
   * stopped_message_generation, and the draft goes unless the bot asked to
   * keep it (https://core.telegram.org/bots/api#messagegenerationstopped).
   */
  async function stopDraft(chat, thread) {
    const draft = shownDraft(chat, thread);
    if (!draft?.can_stop || draft.stopped) {
      throw new TelegramError(
        400,
        "The chat shows no draft with a Stop button",
      );
    }
    (chat.stoppedDrafts ??= new Map()).set(thread, draft.draft_id);
    if (draft.keep_on_stop) draft.stopped = true;
    else chat.drafts.delete(thread);
    waits.notify();
    const record = [...bots.values()].find((each) => each.id === chat.botId);
    if (record) {
      await emitTo(record, "stopped_message_generation", {
        chat: chatObject(chat),
        ...(thread ? { message_thread_id: thread } : {}),
        draft_id: draft.draft_id,
      });
    }
    return { draft_id: draft.draft_id };
  }

  /**
   * Message.link_preview_options of a bot's text. A bot sees the URL of its
   * preview, the one given or else the text's first link Telegram makes one
   * for (links.js previewUrl), also when that page has none
   * (MessageContent.cpp get_message_content). A disabled preview
   * drops the URL and is shown only for a text with a link; small or large
   * media need a URL given (InputMessageText.cpp).
   */
  function linkPreviewOptions(p, formatted) {
    const given = Object(
      p.link_preview_options || {
        is_disabled: isTrue(p.disable_web_page_preview),
      },
    );
    const links = previewLinks(formatted);
    const disabled = given.is_disabled === true;
    const chosen = givenPreviewUrl(p);
    const url = disabled
      ? null
      : chosen
        ? givenPreview(chosen)
        : links
            // Without a protocol, a link needs a path.
            .filter((link) => link.includes("/"))
            .map(previewUrl)
            .find(Boolean);
    const options = {
      ...(disabled && links.length > 0 ? { is_disabled: true } : {}),
      ...(url ? { url } : {}),
      ...(chosen && given.prefer_small_media === true
        ? { prefer_small_media: true }
        : {}),
      ...(chosen && given.prefer_large_media === true
        ? { prefer_large_media: true }
        : {}),
      ...(given.show_above_text === true ? { show_above_text: true } : {}),
    };
    return Object.keys(options).length > 0 ? options : null;
  }

  /** The URL a request gives its link preview, or "" without one. */
  function givenPreviewUrl({ link_preview_options: given }) {
    return given?.is_disabled === true ? "" : String(given?.url ?? "");
  }

  /** The preview URL for one a request gives, which may have no space or "@". */
  function givenPreview(given) {
    const url = cleanInput(given);
    return /[\0-\x20]|^(?:[^/?#]*:\/\/)?[^/?#]*@/.test(url)
      ? null
      : previewUrl(url);
  }

  /** The links a text's preview may be for (TDLib get_first_url). */
  function previewLinks({ text, entities }) {
    return entities
      .map((entity) =>
        entity.type === "url" && entity.length > 4
          ? text.slice(entity.offset, entity.offset + entity.length)
          : entity.type === "text_link"
            ? entity.url
            : "",
      )
      .filter(
        // A bare domain gets no preview.
        (url) => /[/?#]/.test(url) && !/^(?:tg|tonsite):/i.test(url),
      );
  }

  /**
   * caption and caption_entities of a bot's media message; a caption that is
   * only spaces is none. It is parsed as the request is read, and, like text,
   * its length (1024 characters at most) is checked when the returned step
   * is called.
   */
  function captionFields(
    p,
    tooLong = "Bad Request: message caption is too long",
  ) {
    if (p.caption == null || p.caption === "") return () => ({});
    const formatted = formatOrFail(
      String(p.caption),
      p.parse_mode,
      p.caption_entities,
    );
    return () => {
      if (!formatted.text) return {};
      if ([...formatted.text].length > 1024)
        throw new TelegramError(400, tooLong);
      return {
        caption: formatted.text,
        ...(formatted.entities.length > 0
          ? { caption_entities: formatted.entities }
          : {}),
      };
    };
  }

  /**
   * show_caption_above_media, which only a photo, live photo, video or
   * animation with a caption keeps (Client.cpp add_caption).
   */
  function captionAbove(type, input, { caption }) {
    return caption &&
      SPOILER_KINDS.has(type) &&
      isTrue(input.show_caption_above_media)
      ? { show_caption_above_media: true }
      : {};
  }

  /** has_media_spoiler, for the same kinds (Client.cpp add_media_spoiler). */
  function mediaSpoiler(type, input) {
    return SPOILER_KINDS.has(type) && isTrue(input.has_spoiler)
      ? { has_media_spoiler: true }
      : {};
  }

  function formatOrFail(text, parseMode, entities) {
    // The Bot API server refuses more than 32 KB of text before parsing it.
    if (Buffer.byteLength(text) > 1 << 15) {
      throw new TelegramError(400, "Bad Request: text is too long");
    }
    try {
      return formatText(text, { parseMode, entities, user: entityUser });
    } catch (error) {
      if (error instanceof FormattingError) {
        throw new TelegramError(400, error.message);
      }
      throw error;
    }
  }

  /**
   * text and entities of a member's message. The member's app cleans and
   * trims the text as TDLib does, and Telegram refuses a message that shows
   * nothing with MESSAGE_EMPTY
   * (https://core.telegram.org/method/messages.sendMessage).
   */
  function memberText(text, entities) {
    const formatted = memberFormatted(String(text ?? ""), entities);
    if (isEmptyText(formatted.text)) {
      throw new TelegramError(400, "MESSAGE_EMPTY");
    }
    return {
      text: formatted.text,
      ...(formatted.entities.length > 0
        ? { entities: formatted.entities }
        : {}),
    };
  }

  /**
   * caption and caption_entities of a member's media, cleaned and trimmed as
   * their text; one that shows nothing is none (TDLib fix_formatted_text
   * clears it for a user).
   */
  function memberCaption(caption, entities) {
    const formatted = memberFormatted(String(caption ?? ""), entities);
    if (isEmptyText(formatted.text)) return {};
    return {
      caption: formatted.text,
      ...(formatted.entities.length > 0
        ? { caption_entities: formatted.entities }
        : {}),
    };
  }

  /**
   * A member's text with the entities the test gives, as Telegram's app and
   * server make it. They are read as the Bot API reads MessageEntity objects,
   * then checked as TDLib checks a user's input entities
   * (MessageEntity.cpp get_message_entities): a text link's URL must pass
   * LinkManager::check_link and is kept as it rewrites it, a tg://user?id=
   * link becomes a text_mention, and a mentioned user must exist. The types
   * Telegram finds by itself are found here and ignored when given, but for
   * phone_number and bank_card_number (MEMBER_FOUND_ENTITIES). Errors carry
   * the Bot API's texts for reading a MessageEntity, and TDLib's as it gives
   * them to an app (fix_formatted_text), without the Bot API's
   * "Bad Request: " and "can't parse entities: ".
   */
  function memberFormatted(text, entities) {
    if (entities == null) return formatText(text);
    if (!Array.isArray(entities)) {
      throw new TelegramError(
        400,
        "entities must be a list of MessageEntity objects",
      );
    }
    try {
      return formatText(text, {
        entities: givenEntities(entities, MEMBER_FOUND_ENTITIES).map(
          memberEntity,
        ),
        user: entityUser,
        keep: MEMBER_FOUND_ENTITIES,
      });
    } catch (error) {
      if (error instanceof FormattingError) {
        throw new TelegramError(
          400,
          error.reason ??
            error.message.replace(
              /^Bad Request: (can't parse entities: )?/,
              "",
            ),
        );
      }
      throw error;
    }
  }

  /** One entity a member's app sends, as TDLib checks it, with only its fields. */
  function memberEntity(entity) {
    const { type, offset, length } = entity;
    const field = (name, kind) => {
      const value = entity[name];
      if (value === undefined) {
        throw new FormattingError(
          `can't parse MessageEntity: Can't find field "${name}"`,
        );
      }
      if (
        kind === "object"
          ? !isObject(value)
          : !/^(string|number)$/.test(typeof value)
      ) {
        throw new FormattingError(
          `can't parse MessageEntity: Field "${name}" must be of type ${kind === "object" ? "Object" : "String"}`,
        );
      }
      return value;
    };
    const mention = (id) => {
      if (!users.has(id)) throw new TelegramError(400, "User not found");
      return { type: "text_mention", offset, length, user: { id } };
    };
    switch (type) {
      case "text_link": {
        const url = cleanInput(String(field("url")));
        const userId = linkUserId(url);
        if (userId !== null) return mention(userId);
        const checked = checkLink(url);
        if (checked.error) {
          throw new TelegramError(
            400,
            `Entity URL '${url}' is invalid: ${checked.error}`,
          );
        }
        return { type, offset, length, url: checked.url };
      }
      case "text_mention": {
        const { id } = field("user", "object");
        if (id === undefined) {
          throw new FormattingError(
            `can't parse MessageEntity: Can't find field "id"`,
          );
        }
        return mention(Number(id));
      }
      case "custom_emoji": {
        // A 64-bit number (get_required_long_field), then not 0
        // (CustomEmojiId::is_valid).
        const id = String(field("custom_emoji_id"));
        if (!/^-?\d+$/.test(id)) {
          throw new FormattingError(
            `can't parse MessageEntity: Field "custom_emoji_id" must be a valid Number`,
          );
        }
        if (BigInt(id) === 0n) {
          throw new TelegramError(
            400,
            "Invalid custom emoji identifier specified",
          );
        }
        return { type, offset, length, custom_emoji_id: id };
      }
      case "pre":
        return entity.language
          ? {
              type,
              offset,
              length,
              language: cleanInput(String(entity.language)),
            }
          : { type, offset, length };
      default:
        // date_time comes from givenEntities with just its own fields.
        return type === "date_time" ? entity : { type, offset, length };
    }
  }

  /**
   * A contact a member shares, as TDLib's get_contact reads it: its strings
   * cleaned, and a user_id the app knows ("User not found" otherwise).
   * Telegram's server fills user_id when the number belongs to an account;
   * test users have no phone numbers, so the test names the user. UNVERIFIED:
   * what Telegram answers an empty phone_number or first_name, which TDLib
   * does not check; here they are refused as incomplete test input.
   */
  function memberContact(contact) {
    if (!isObject(contact)) {
      throw new TelegramError(400, "contact must be an object");
    }
    const text = (name) =>
      contact[name] == null ? "" : cleanInput(String(contact[name]));
    if (!text("phone_number") || !text("first_name")) {
      throw new TelegramError(
        400,
        "a contact needs phone_number and first_name",
      );
    }
    const userId = contact.user_id == null ? 0 : Number(contact.user_id);
    if (userId !== 0 && !users.has(userId)) {
      throw new TelegramError(400, "User not found");
    }
    // The Bot API writes vcard before user_id (Client.cpp JsonContact).
    return {
      phone_number: text("phone_number"),
      first_name: text("first_name"),
      ...(text("last_name") ? { last_name: text("last_name") } : {}),
      ...(text("vcard") ? { vcard: text("vcard") } : {}),
      ...(userId ? { user_id: userId } : {}),
    };
  }

  /**
   * A location a member sends, checked as TDLib checks it, with its texts
   * (Location.cpp process_input_message_location, process_live_location): a
   * point off the map is refused, a live_period other than 0 makes it live,
   * from 60 seconds to a day or 0x7FFFFFFF for ever, with a heading of 1 to
   * 360 and an alert radius up to 100000 meters, and the accuracy is held to
   * 0 to 1500 meters (fix_accuracy) and sent in whole meters, rounded up
   * (get_input_geo_point). It is written as the Bot API writes it
   * (Client.cpp JsonLocation, JsonLiveLocation).
   */
  function memberLocation(location) {
    if (!isObject(location)) {
      throw new TelegramError(400, "location must be an object");
    }
    if (location.latitude == null || location.longitude == null) {
      throw new TelegramError(400, "a location needs latitude and longitude");
    }
    const number = (name) => {
      const value = location[name] ?? 0;
      if (typeof value !== "number" || Number.isNaN(value)) {
        throw new TelegramError(400, `location.${name} must be a number`);
      }
      return value;
    };
    const [latitude, longitude, accuracy] = [
      "latitude",
      "longitude",
      "horizontal_accuracy",
    ].map(number);
    const [period, heading, radius] = [
      "live_period",
      "heading",
      "proximity_alert_radius",
    ].map((name) => Math.trunc(number(name)));
    const live = period !== 0;
    if (
      !(Number.isFinite(latitude) && Number.isFinite(longitude)) ||
      Math.abs(latitude) > 90 ||
      Math.abs(longitude) > 180
    ) {
      throw new TelegramError(
        400,
        live ? "Invalid live location specified" : "Invalid location specified",
      );
    }
    if (live && period !== 0x7fffffff && (period < 60 || period > 86400)) {
      throw new TelegramError(400, "Wrong live location period specified");
    }
    if (live && heading !== 0 && (heading < 1 || heading > 360)) {
      throw new TelegramError(400, "Wrong live location heading specified");
    }
    if (live && (radius < 0 || radius > 100000)) {
      throw new TelegramError(
        400,
        "Wrong live location proximity alert radius specified",
      );
    }
    return {
      latitude,
      longitude,
      ...(live
        ? {
            live_period: period,
            ...(heading > 0 ? { heading } : {}),
            ...(radius > 0 ? { proximity_alert_radius: radius } : {}),
          }
        : {}),
      ...accuracyField(accuracy),
    };
  }

  /**
   * horizontal_accuracy as Telegram keeps it: whole meters, rounded up, and at
   * most 1500; none for nothing or less (Location.cpp fix_accuracy).
   */
  function accuracyField(meters) {
    if (!Number.isFinite(meters) || meters <= 0) return {};
    return { horizontal_accuracy: Math.ceil(Math.min(meters, 1500)) };
  }

  /**
   * The from, author_signature and sender_chat of a member's message sent on
   * behalf of a chat, or null for one sent as themselves. In a supergroup an
   * anonymous administrator always posts as the group, with their custom
   * title as the signature, and may instead post as a channel they created
   * (TDLib MessagesManager create_message_to_send,
   * get_dialog_send_message_as_dialog_ids; DialogManager
   * is_anonymous_administrator). A member who is not anonymous may name
   * themselves, as TDLib lists their own account. Any other chat to send as,
   * and any outside a supergroup, is SEND_AS_PEER_INVALID
   * (https://core.telegram.org/method/messages.sendMessage). Telegram offers
   * only public channels the user created; chats made in a test have no
   * public username, so here any channel the member created counts. A
   * channel needs Telegram Premium, unless it is verified or the group's
   * linked channel, neither of which this server models
   * (get_dialog_send_message_as_dialog_ids, needs_premium). UNVERIFIED: what
   * Telegram answers without it; here PREMIUM_ACCOUNT_REQUIRED, which
   * messages.sendMessage lists.
   */
  function memberSender(chat, user, sendAs) {
    if (chat.type !== "supergroup") {
      if (sendAs != null) throw new TelegramError(400, "SEND_AS_PEER_INVALID");
      return null;
    }
    const member = memberStatus(chat, user.id);
    const anonymous = isAnonymousAdmin(chat, user.id);
    if (!anonymous && sendAs != null && Number(sendAs) === user.id) {
      return null;
    }
    const target =
      sendAs == null ? (anonymous ? chat : null) : chats.get(Number(sendAs));
    if (target === null) return null;
    if (
      !target ||
      (target === chat
        ? !anonymous
        : target.type !== "channel" ||
          memberStatus(target, user.id).status !== "creator")
    ) {
      throw new TelegramError(400, "SEND_AS_PEER_INVALID");
    }
    if (target !== chat && user.is_premium !== true) {
      throw new TelegramError(403, "PREMIUM_ACCOUNT_REQUIRED");
    }
    // "Until the chat is unbanned, the owner of the banned chat won't be
    // able to send messages on behalf of any of their channels"
    // (https://core.telegram.org/bots/api#banchatsenderchat).
    // UNVERIFIED: the error; here USER_BANNED_IN_CHANNEL, which
    // messages.sendMessage lists for one banned from sending.
    if (
      target !== chat &&
      [...(chat.bannedSenderChats ?? [])].some(
        (id) =>
          chats.has(id) && memberStatus(chats.get(id), user.id).status === "creator",
      )
    ) {
      throw new TelegramError(400, "USER_BANNED_IN_CHANNEL");
    }
    return {
      from: { ...(target === chat ? GROUP_ANONYMOUS_BOT : CHANNEL_BOT) },
      ...(target === chat && member.customTitle
        ? { author_signature: member.customTitle }
        : {}),
      sender_chat: chatObject(target),
    };
  }

  /**
   * Whether a member of a supergroup acts as the group: an administrator
   * with is_anonymous, or an owner who stays anonymous. TDLib reads both from
   * the status's is_anonymous (DialogManager.cpp:1917
   * is_anonymous_administrator).
   */
  function isAnonymousAdmin(chat, userId) {
    if (chat.type !== "supergroup") return false;
    const member = memberStatus(chat, userId);
    return member.status === "creator"
      ? member.anonymous === true
      : member.status === "administrator" &&
          hasRight(chat, userId, "is_anonymous");
  }

  /**
   * Refuses a test action that posts a service message from a person who acts
   * as the group (isAnonymousAdmin): no source shows how Telegram shows an
   * anonymous owner's or administrator's pin, new member, title or photo
   * change, or topic, so it is not modeled.
   */
  function requireNamedActor(chat, actor, action) {
    if (isAnonymousAdmin(chat, actor.id)) {
      throw new TelegramError(
        400,
        `${action} by an anonymous owner or administrator is not modeled: ` +
          "no source shows how Telegram shows it",
      );
    }
  }

  /** The User a text_mention shows, or null for one there is not. */
  function entityUser(id) {
    const user = users.get(id);
    return user ? userObject(user) : null;
  }

  /**
   * A bot sends a photo, document, video, animation, sticker, voice note, audio
   * file or video note. A send that names no file fails first (Client.cpp
   * process_send_photo_query and the like). A file sent again by file_id
   * keeps its kind and what its first sender said about it.
   */
  function sendMedia(p, caller, type) {
    if (namedFile(p, p[type]) === null) {
      throw new TelegramError(
        400,
        `Bad Request: there is no ${type.replace("_", " ")} in the request`,
      );
    }
    const caption =
      type === "photo" || MEMBER_MEDIA[type].caption
        ? captionFields(p)
        : () => ({});
    // sendDocument's disable_content_type_detection sends a plain file
    // (MessageContent.cpp get_input_message_content).
    const typeName =
      type === "document" && isTrue(p.disable_content_type_detection)
        ? "DocumentAsFile"
        : undefined;
    return sendFrom(p, caller, () => {
      const meta = senderMeta(p);
      const file = sentFile(p, p[type], type, caller, meta, { typeName });
      const fields = caption();
      // TDLib takes a video note at most 640 wide, after the Bot API caps it
      // at 10000 (MessageContent.cpp create_input_message_content).
      if (type === "video_note" && meta.length > 640) {
        throw new TelegramError(400, "Bad Request: wrong video note length");
      }
      if (type === "photo") requirePhoto(p, p.photo);
      return {
        ...mediaFields(file.kind, file),
        ...fields,
        ...captionAbove(file.kind, p, fields),
        ...mediaSpoiler(file.kind, p),
      };
    });
  }

  /**
   * A live location's period, heading and proximity alert radius, checked as
   * TDLib checks them (Location.cpp process_live_location); none without a
   * live_period (Client.cpp process_send_location_query).
   */
  function liveLocation(p) {
    const [period, heading, radius] = [
      p.live_period,
      p.heading,
      p.proximity_alert_radius,
    ].map((value) => Math.trunc(numberParam(value, 0)));
    if (period === 0) return {};
    if (period !== 0x7fffffff && (period < 60 || period > 86400)) {
      throw new TelegramError(
        400,
        "Bad Request: wrong live location period specified",
      );
    }
    if (heading !== 0 && (heading < 1 || heading > 360)) {
      throw new TelegramError(
        400,
        "Bad Request: wrong live location heading specified",
      );
    }
    if (radius < 0 || radius > 100000) {
      throw new TelegramError(
        400,
        "Bad Request: wrong live location proximity alert radius specified",
      );
    }
    return {
      live_period: period,
      ...(heading > 0 ? { heading } : {}),
      ...(radius > 0 ? { proximity_alert_radius: radius } : {}),
    };
  }

  /**
   * latitude and longitude as Client::get_location reads them: each must not
   * be empty, and is read with td::to_double. The returned step is called
   * after the chat checks, where TDLib refuses a point off the map with
   * `invalid` (MessagesManager::send_message, Location.cpp, Venue.cpp).
   */
  function coordinates(p, invalid) {
    const [latitude, longitude] = ["latitude", "longitude"].map((field) => {
      const text = String(p[field] ?? "").trim();
      if (text === "") {
        throw new TelegramError(400, `Bad Request: ${field} is empty`);
      }
      return streamDouble(text);
    });
    return () => {
      if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) {
        throw new TelegramError(400, invalid);
      }
      return { latitude, longitude };
    };
  }

  /**
   * A chat's title or description as TDLib cleans it: clean_input_string
   * (Requests.cpp CLEAN_INPUT_STRING), then strip_empty_characters
   * (misc.cpp), which turns its blank characters into spaces, trims the text,
   * cuts it to `max` characters, trims it again, and leaves nothing when only
   * blank or invisible characters remain.
   */
  function stripEmpty(value, max) {
    const spaced = cleanInput(String(value ?? "")).replace(
      /[\u1680\u180e\u2000-\u200a\u202f\u205f\u2800\u3000\ufffc\u{e0000}-\u{e007f}]/gu,
      " ",
    );
    const text = trimSpaces([...trimSpaces(spaced)].slice(0, max).join(""));
    return isEmptyText(text) ? "" : text;
  }

  /** Changing a chat's title, description or photo needs can_change_info. */
  /** `change` names the call in TDLib's text, e.g. "change chat title". */
  function requireInfoRight(chat, caller, change) {
    if (chat.type === "private") {
      const what = change.split(" ").at(-1);
      throw new TelegramError(
        400,
        `Bad Request: can't change private chat ${what}`,
      );
    }
    requireRight(
      chat,
      caller,
      "can_change_info",
      `not enough rights to ${change}`,
    );
  }

  // ── Business connections ────────────────────────────────────────────────
  function businessConnectionObject(connection) {
    return {
      id: connection.id,
      user: userObject(requireUser(connection.ownerId)),
      user_chat_id: connection.ownerId,
      date: connection.date,
      rights: { ...connection.rights },
      is_enabled: connection.isEnabled,
    };
  }

  /**
   * The caller's connection with that id. The Bot API answers any failure
   * to find one with "business connection not found" (telegram-bot-api
   * TdOnCheckBusinessConnectionCallback).
   */
  function requireBusinessConnection(id, caller) {
    const connection = businessConnections.get(String(id ?? ""));
    if (!connection || connection.botId !== caller.id) {
      throw new TelegramError(
        400,
        "Bad Request: business connection not found",
      );
    }
    return connection;
  }

  /** A business send's chat_id, as Client::get_business_connection_chat_id reads it. */
  function businessChatId(value) {
    if (value == null || value === "") {
      throw new TelegramError(400, "Bad Request: chat identifier is empty");
    }
    if (!/^-?\d+$/.test(String(value))) {
      throw new TelegramError(
        400,
        "Bad Request: chat identifier must be a valid Integer",
      );
    }
    return Number(value);
  }

  function businessChat(connection, userId) {
    const key = Number(userId);
    if (!connection.chats.has(key)) {
      connection.chats.set(key, { entries: [], lastInboundAt: null });
    }
    return connection.chats.get(key);
  }

  /** A business chat is the owner's private chat with a person. */
  function businessChatObject(userId) {
    const user = requireUser(userId);
    return {
      id: user.id,
      type: "private",
      first_name: user.first_name,
      ...(user.last_name ? { last_name: user.last_name } : {}),
      ...(user.username ? { username: user.username } : {}),
    };
  }

  /**
   * A message of a business chat, under the owner's id: messages in private
   * chats "will use the connected user's common message ID sequence"
   * (https://core.telegram.org/api/updates). The person's sequence moves on
   * too, as for any private chat.
   */
  function addBusinessMessage(connection, userId, direction, from, fields) {
    const chat = businessChat(connection, userId);
    takeAccountMessageId(userId);
    const message = {
      message_id: takeAccountMessageId(connection.ownerId),
      from: userObject(from),
      chat: businessChatObject(userId),
      date: now(),
      business_connection_id: connection.id,
      ...fields,
    };
    if (message.text && !message.entities) {
      const entities = findEntities(message.text);
      if (entities.length > 0) message.entities = entities;
    }
    chat.entries.push({ direction, deleted: false, message });
    return message;
  }

  /**
   * The business chat the bot sends or edits in, as the owner. It needs an
   * enabled connection with can_reply, and can_reply covers sending and
   * editing only in chats "that had incoming messages in the last 24 hours"
   * (https://core.telegram.org/bots/api#businessbotrights); past that,
   * Telegram answers BUSINESS_PEER_USAGE_MISSING
   * (https://core.telegram.org/method/messages.sendMessage).
   */
  function businessReplyChat(p, caller) {
    const userId = businessChatId(p.chat_id);
    const connection = requireBusinessConnection(
      p.business_connection_id,
      caller,
    );
    // UNVERIFIED: Telegram does not document the error for a disabled
    // connection; a disabled connection is treated as an invalid one.
    if (!connection.isEnabled) {
      throw new TelegramError(400, "Bad Request: BUSINESS_CONNECTION_INVALID");
    }
    // BOT_ACCESS_FORBIDDEN is Telegram's error for an operation a business
    // connection does not allow (connected-business-bots page); that a missing
    // can_reply right produces it is UNVERIFIED. The Bot API answers an
    // upper-case 403 server error as a 400 (Client::fail_query_with_error).
    if (connection.rights.can_reply !== true) {
      throw new TelegramError(400, "Bad Request: BOT_ACCESS_FORBIDDEN");
    }
    requireUser(userId);
    const chat = businessChat(connection, userId);
    if (
      chat.lastInboundAt == null ||
      clock.now() - chat.lastInboundAt > 24 * 60 * 60 * 1000
    ) {
      throw new TelegramError(400, "Bad Request: BUSINESS_PEER_USAGE_MISSING");
    }
    return { connection, userId, chat };
  }

  /** The bot answers in a business chat, as the owner. */
  function sendBusinessMessage(p, caller, read) {
    const markup = inlineMarkup(p.reply_markup);
    const { connection, userId } = businessReplyChat(p, caller);
    const keyboard = checkedMarkup(markup);
    const fields = read();
    requireButtonData(keyboard);
    return addBusinessMessage(
      connection,
      userId,
      "bot",
      requireUser(connection.ownerId),
      {
        ...fields,
        sender_business_bot: userObject(caller),
      },
    );
  }

  /**
   * The business message a bot edits for the owner. The person's messages are
   * not the owner's to edit, and the owner's own messages without an inline
   * keyboard only within 48 hours of being sent
   * (https://core.telegram.org/bots/api#editmessagetext). The errors are
   * messages.editMessage's (https://core.telegram.org/method/messages.editMessage),
   * all Bad Request through the Bot API (Client.cpp fail_query_with_error);
   * which one Telegram gives in each case is UNVERIFIED. Business chats here
   * hold text messages only, so caption and media edits are not modelled.
   */
  function businessEditEntry(p, caller, kind) {
    if (kind === "caption" || kind === "media") {
      // Not modelled: Telegram's answer to a method it does not know, with
      // the gap reported by GET /_fake/calls and the log.
      const method =
        kind === "caption" ? "editMessageCaption" : "editMessageMedia";
      throw unimplementedCase(`${method} with business_connection_id`);
    }
    const { chat } = businessReplyChat(p, caller);
    const entry = chat.entries.find(
      (each) => each.message.message_id === Number(p.message_id),
    );
    if (!entry || entry.deleted) {
      throw new TelegramError(400, "Bad Request: MESSAGE_ID_INVALID");
    }
    if (entry.direction === "inbound") {
      throw new TelegramError(400, "Bad Request: MESSAGE_AUTHOR_REQUIRED");
    }
    if (
      entry.direction === "owner" &&
      !inlineMarkup(entry.message.reply_markup) &&
      now() - entry.message.date >= 48 * 3600
    ) {
      throw new TelegramError(400, "Bad Request: MESSAGE_EDIT_TIME_EXPIRED");
    }
    return entry;
  }

  /**
   * A test connects a bot to an owner's account, or changes an existing
   * connection (rights, enabled). Telegram sends the bot business_connection
   * each time.
   */
  function connectBusiness(body) {
    const existing =
      body.id != null ? businessConnections.get(String(body.id)) : null;
    const ownerId = Number(body.owner_id ?? existing?.ownerId);
    const owner = requireUser(ownerId);
    if (owner.is_bot) {
      throw new TelegramError(
        400,
        "a business account owner is a user, not a bot",
      );
    }
    const record =
      body.bot_id != null
        ? requireBot(body.bot_id)
        : existing
          ? requireBot(existing.botId)
          : bot;
    const connection = existing ?? {
      id: String(body.id ?? randomBytes(12).toString("base64url")),
      ownerId,
      botId: record.id,
      date: now(),
      chats: new Map(),
    };
    connection.ownerId = ownerId;
    connection.botId = record.id;
    connection.rights = { ...(body.rights ?? existing?.rights ?? {}) };
    connection.isEnabled =
      body.is_enabled !== undefined
        ? body.is_enabled === true
        : (existing?.isEnabled ?? true);
    businessConnections.set(connection.id, connection);
    // The owner's private chat with the bot is open to it from now on.
    messageChat(ownerId, record.id);
    const sent = emitOne(
      record,
      "business_connection",
      businessConnectionObject(connection),
    );
    return {
      connection: businessConnectionObject(connection),
      update_id: sent.updateId,
      delivered: sent.delivered,
    };
  }

  /**
   * A message in a business chat: from the person, or from the owner answering
   * by hand. The bot gets business_message while the connection is enabled.
   */
  async function sayInBusinessChat(connectionId, userId, { sender, text }) {
    const connection = businessConnections.get(String(connectionId));
    if (!connection) {
      throw new TelegramError(404, `No business connection ${connectionId}`);
    }
    if (sender !== "person" && sender !== "owner") {
      throw new TelegramError(400, 'sender must be "person" or "owner"');
    }
    const from = requireUser(sender === "person" ? userId : connection.ownerId);
    requireUser(userId);
    const message = addBusinessMessage(
      connection,
      userId,
      sender === "person" ? "inbound" : "owner",
      from,
      { text: String(text ?? "") },
    );
    if (sender === "person")
      businessChat(connection, userId).lastInboundAt = clock.now();
    let updateId = null;
    if (connection.isEnabled) {
      const sent = emitOne(
        requireBot(connection.botId),
        "business_message",
        structuredClone(message),
      );
      updateId = sent.updateId;
      await sent.delivered;
    }
    return {
      message_id: message.message_id,
      date: message.date,
      update_id: updateId,
    };
  }

  /**
   * Whether a bot knows the correct options of the poll in a message, stored
   * as `entry`: any poll but an open quiz, a quiz it sent itself, not as a
   * forward, or one in a private chat
   * (https://core.telegram.org/bots/api#poll). Only then does the poll it
   * sees carry them and the explanation (PollManager::get_poll_object), and
   * only then can it copy the quiz (PollManager::has_input_media).
   */
  function knowsAnswers(message, entry, botId) {
    const poll = message.poll;
    return (
      poll?.type !== "quiz" ||
      poll.is_closed ||
      message.chat?.type === "private" ||
      (entry?.author === botId && !entry.message.forward_origin)
    );
  }

  /**
   * The message a forward or copy reads, when the bot can see it. A service
   * message can be neither forwarded nor copied, and a protected one only
   * copied by a bot (TDLib can_forward_message). A copy also needs an open
   * quiz's correct options (dup_message_content), which the bot may not know
   * (knowsAnswers). Only the content goes along: a single album item leaves
   * its album behind (get_forwarded_messages).
   */
  function forwardable(p, caller, copy) {
    // The source is only read (AccessRights::Read), so an upgraded basic
    // group's old id still serves its messages.
    const sourceChat = botChat(p.from_chat_id, caller, {
      readOnly: true,
      readsUpgraded: true,
    });
    const entry = botMessage(sourceChat, p.message_id, caller);
    if (
      !entry ||
      entry.deleted ||
      (sourceChat.type !== "private" && !isInChat(sourceChat, caller.id))
    ) {
      throw new TelegramError(
        400,
        `Bad Request: message to ${copy ? "copy" : "forward"} not found`,
      );
    }
    if (
      contentType(entry.message) === null ||
      (!copy && entry.message.has_protected_content) ||
      (copy && !knowsAnswers(entry.message, entry, caller.id))
    ) {
      throw new TelegramError(
        400,
        copy
          ? "Bad Request: the message can't be copied"
          : "Bad Request: the message can't be forwarded",
      );
    }
    // A forward or copy is the bot's own message, so the signature of the
    // post stays in forward_origin: TDLib's create_message_to_send signs only
    // an anonymous administrator's message or a post in a channel that signs
    // posts, which this server does not model.
    const {
      message_id: _id,
      from: _from,
      sender_chat: _senderChat,
      author_signature: _signature,
      chat: _chat,
      date: _date,
      edit_date: _edited,
      reply_markup: _markup,
      reply_to_message: _reply,
      external_reply: _external,
      quote: _quote,
      receiver_user: _receiver,
      ephemeral_message_id: _ephemeral,
      forward_origin: _origin,
      forward_from: _forwardFrom,
      forward_from_chat: _forwardChat,
      forward_from_message_id: _forwardId,
      forward_signature: _forwardSignature,
      forward_sender_name: _forwardName,
      forward_date: _forwardDate,
      message_thread_id: _thread,
      is_topic_message: _topic,
      media_group_id: _album,
      has_protected_content: _protected,
      ...content
    } = structuredClone(entry.message);
    return { source: { chat: sourceChat, message: entry.message }, content };
  }

  /**
   * Whether the bot may edit a message or stop its poll, as TDLib's
   * MessagesManager::can_edit_message decides: never a forward or a message
   * sent with a reply keyboard; its own messages, and in a channel any post
   * with can_edit_messages, but its own only while it has can_post_messages.
   * A media edit is refused with its own text (edit_message_media), and
   * stopPoll ("poll") with get_message_poll_id's.
   */
  function requireEditable(chat, entry, caller, kind) {
    const own = entry.author === caller.id;
    const allowed =
      !entry.message.forward_origin &&
      !entry.replyKeyboard &&
      (chat.type === "channel"
        ? hasRight(chat, caller.id, "can_edit_messages") ||
          (own && hasRight(chat, caller.id, "can_post_messages"))
        : own);
    if (!allowed) {
      const refusal =
        kind === "media"
          ? "message media can't be edited"
          : kind === "poll"
            ? "poll can't be stopped"
            : "message can't be edited";
      throw new TelegramError(400, `Bad Request: ${refusal}`);
    }
  }

  /**
   * Whether a bot may make this kind of edit ("text", "caption", "media" or
   * "reply_markup") to a message it may edit (requireEditable), as TDLib's
   * can_edit_message and edit methods decide (MessagesManager.cpp). Text
   * edits need a text or rich message, caption edits media that takes a caption, and
   * media edits media or text. Other content only has its inline keyboard
   * changed; an open poll counts as editable, since it can still be stopped,
   * and so does a live location during its live_period.
   */
  function requireEditableContent(entry, kind) {
    const message = entry.message;
    const type = contentType(message);
    const editable =
      EDITABLE_CONTENT.includes(type) ||
      (kind === "reply_markup" && type !== null) ||
      (type === "poll" && !message.poll.is_closed) ||
      (type === "location" &&
        now() - message.date < (message.location.live_period ?? 0));
    if (kind === "media") {
      if (!editable || !MEDIA_EDITABLE_CONTENT.includes(type)) {
        throw new TelegramError(
          400,
          "Bad Request: message media can't be edited",
        );
      }
      return;
    }
    if (!editable) {
      throw new TelegramError(400, "Bad Request: message can't be edited");
    }
    if (kind === "text" && !["text", "rich_message"].includes(type)) {
      throw new TelegramError(
        400,
        "Bad Request: there is no text in the message to edit",
      );
    }
    if (kind === "caption" && !CAPTIONED_CONTENT.includes(type)) {
      throw new TelegramError(
        400,
        "Bad Request: there is no caption in the message to edit",
      );
    }
  }

  /**
   * Apply a bot edit to a stored message, as Telegram does: only messages the
   * bot may edit (requireEditable), and only as requireEditableContent
   * allows; an edit without reply_markup removes the inline keyboard, and an
   * edit that changes nothing is refused. With business_connection_id it
   * edits a business chat.
   */
  function editMessage(p, caller, kind, apply) {
    const given = inlineMarkup(p.reply_markup);
    let entry;
    if (p.business_connection_id) {
      entry = businessEditEntry(p, caller, kind);
    } else {
      const chat = botChat(p.chat_id, caller);
      entry = botMessage(chat, p.message_id, caller);
      if (!entry || entry.deleted) {
        throw new TelegramError(400, "Bad Request: message to edit not found");
      }
      requireEditable(chat, entry, caller, kind);
      requireEditableContent(entry, kind);
    }
    const markup = checkedMarkup(given);
    requireButtonData(markup);
    const edited = editedMessage(entry.message, markup, apply);
    const same = (message) =>
      JSON.stringify([
        message.text,
        message.entities,
        message.rich_message,
        message.caption,
        message.caption_entities,
        message.reply_markup,
        ...MEDIA_KINDS.map((kind) => message[kind]),
      ]);
    if (same(edited) === same(entry.message)) {
      throw new TelegramError(
        400,
        "Bad Request: message is not modified: specified new message content and reply markup are exactly the same as a current content and reply markup of the message",
      );
    }
    entry.message = edited;
    messageRewrites += 1;
    if (!p.business_connection_id) entry.edit = editMark(caller, true);
    // Telegram's apps show no "edited" for a bot's change of only the
    // keyboard (the message's edit_hide); the bot still gets edit_date.
    entry.editHidden = kind === "reply_markup";
    // Its buttons' presses now go to this bot (pressButton).
    if (markup) entry.keyboardBot = caller.id;
    appliedCheckpoint();
    waits.notify();
    return edited;
  }

  /**
   * Edit an ephemeral message the bot sent; the editEphemeralMessage… methods
   * return True. UNVERIFIED: Telegram does not document whether an edit without
   * reply_markup removes the keyboard, as a regular edit does, or whether one
   * that changes nothing is refused; this server removes it and accepts the
   * edit. Its keyboard is checked as a regular edit's: read with the request,
   * after receiver_user_id and before the chat (do_edit_ephemeral_message in
   * telegram-bot-api's Client.cpp), and its callback_data once the message is
   * found. `markupOnly`: the edit changes only the keyboard (as editMessage
   * notes).
   */
  function editEphemeralMessage(p, caller, apply, markupOnly = false) {
    const receiverId = userIdParam(p.receiver_user_id, "receiver_user_id");
    const given = inlineMarkup(p.reply_markup);
    const entry = ownEphemeralMessage(p, caller, receiverId);
    const markup = checkedMarkup(given);
    requireButtonData(markup);
    entry.message = editedMessage(entry.message, markup, apply);
    messageRewrites += 1;
    entry.edit = editMark(caller, true);
    entry.editHidden = markupOnly;
    appliedCheckpoint();
    waits.notify();
    return true;
  }

  /** A copy of the message with the edit, reply_markup and edit_date applied. */
  function editedMessage(message, markup, apply) {
    const edited = structuredClone(message);
    apply(edited);
    if (markup) edited.reply_markup = markup;
    else delete edited.reply_markup;
    edited.edit_date = now();
    return edited;
  }

  /**
   * The ephemeral message chat_id, ephemeral_message_id and the receiver's id,
   * read before the chat (get_user_id in telegram-bot-api's Client.cpp), name,
   * sent by the calling bot.
   * UNVERIFIED: Telegram does not document the error for a message that does
   * not exist or was deleted.
   */
  function ownEphemeralMessage(p, caller, receiverId, access = {}) {
    const entry = botChat(p.chat_id, caller, access).ephemeral?.get(
      Number(p.ephemeral_message_id),
    );
    if (
      !entry ||
      entry.deleted ||
      entry.message.from.id !== caller.id ||
      entry.message.receiver_user.id !== receiverId
    ) {
      throw new TelegramError(400, "Bad Request: MESSAGE_ID_INVALID");
    }
    return entry;
  }

  /**
   * The text edit of editMessageText, checked once the message is found.
   * TDLib does not check an edit's length (edit_message_text); Telegram's
   * server refuses a long one with MESSAGE_TOO_LONG.
   */
  function textEdit(p) {
    const text = textFields(p, "Bad Request: MESSAGE_TOO_LONG");
    return (message) => {
      const formatted = text();
      delete message.rich_message;
      delete message.entities;
      delete message.link_preview_options;
      Object.assign(message, formatted);
    };
  }

  /** editMessageText with rich_message, which replaces the whole message. */
  function richEdit(p, caller) {
    const read = richFields(p, caller);
    return (message) => {
      const fields = read();
      delete message.text;
      delete message.entities;
      delete message.link_preview_options;
      Object.assign(message, fields);
    };
  }

  /**
   * editEphemeralMessageText with rich_message. No source says what Telegram
   * does with one for a media message.
   */
  function ephemeralRichEdit(p, caller) {
    const edit = richEdit(p, caller);
    return (message) => {
      if (!["text", "rich_message"].includes(contentType(message))) {
        throw unimplementedCase(
          "editEphemeralMessageText with rich_message on a media message",
        );
      }
      edit(message);
    };
  }

  /**
   * The caption edit of editMessageCaption. An empty caption removes it:
   * Telegram leaves an empty one out. As with text, Telegram's server refuses
   * a long caption edit (TDLib checks only sends).
   */
  function captionEdit(p) {
    const caption = captionFields(p, "Bad Request: MEDIA_CAPTION_TOO_LONG");
    return (message) => {
      const formatted = caption();
      delete message.caption;
      delete message.caption_entities;
      delete message.show_caption_above_media;
      Object.assign(
        message,
        formatted,
        captionAbove(contentType(message), p, formatted),
      );
    };
  }

  /**
   * The edit of editEphemeralMessageText and editEphemeralMessageCaption. TDLib
   * sends both as the same request with one message text
   * (EditEphemeralMessageQuery in MessageQueryManager.cpp), so Telegram's
   * server applies either to a text message's text or a media message's
   * caption. UNVERIFIED: Telegram does not document which of these edits its
   * server refuses. Here a caption longer than 1024 characters fails as a
   * caption edit does, and an empty text leaves a text message as it was, as
   * any text leaves content that takes no caption.
   */
  function ephemeralTextEdit(read) {
    return (message) => {
      const {
        text = "",
        entities,
        link_preview_options,
        above = false,
      } = read();
      const type = contentType(message);
      if (type === "text" || type === "rich_message") {
        if (!text) return;
        delete message.rich_message;
        delete message.entities;
        delete message.link_preview_options;
        Object.assign(message, {
          text,
          ...(entities ? { entities } : {}),
          ...(link_preview_options ? { link_preview_options } : {}),
        });
        return;
      }
      if (!CAPTIONED_CONTENT.includes(type)) return;
      if ([...text].length > 1024) {
        throw new TelegramError(400, "Bad Request: MEDIA_CAPTION_TOO_LONG");
      }
      delete message.caption;
      delete message.caption_entities;
      delete message.show_caption_above_media;
      if (text) {
        Object.assign(message, {
          caption: text,
          ...(entities ? { caption_entities: entities } : {}),
          ...captionAbove(
            type,
            { show_caption_above_media: above },
            { caption: text },
          ),
        });
      }
    };
  }

  /**
   * The type of an InputMedia, read as Client::get_input_media reads it: the
   * caption's markup (TDLib checks its entities and length later), the type,
   * the file, a live photo's still photo, then whether the type can be sent
   * this way; an album takes no animation, and only a rich message a voice
   * note. A problem throws an Error with the reason Telegram gives after
   * "can't parse InputMedia: ".
   */
  function inputMediaType(p, input, { album = false, voiceNotes } = {}) {
    if (!isObject(input)) throw new Error("expected an Object");
    if (input.caption != null && input.caption !== "") {
      try {
        formatOrFail(String(input.caption), input.parse_mode);
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        const reason = error.message.replace(/^Bad Request: /, "");
        throw new Error(reason[0].toUpperCase() + reason.slice(1));
      }
    }
    const type = requiredString(input, "type");
    const reason =
      namedFile(p, input.media) === null
        ? "media not found"
        : type === "live_photo" && namedFile(p, input.photo) === null
          ? "Photo not found"
          : type === "animation" && album
            ? `type "${type}" can't be used in sendMediaGroup`
            : type === "voice_note"
              ? voiceNotes
                ? null
                : `type "${type}" is not allowed`
              : !MEDIA_KINDS.includes(type)
                ? `type "${type}" is unsupported`
                : null;
    if (reason) throw new Error(reason);
    return type;
  }

  /**
   * The media edit of editMessageMedia and editEphemeralMessageMedia. The new
   * media is an upload attached as attach://<name>, a file_id the bot was
   * given or an HTTP URL; a live photo names its still photo too. The Bot API
   * reads it before the message (inputMediaType). TDLib reads the files and
   * checks the caption's length once it has the message (MessageContent.cpp
   * get_input_message_content). In an album the media may change only to a
   * kind the album allows (MessagesManager::edit_message_media).
   */
  function mediaEdit(p, caller) {
    if (p.media === undefined || p.media === "") {
      throw new TelegramError(
        400,
        'Bad Request: parameter "media" is required',
      );
    }
    if (typeof p.media === "string") {
      throw new TelegramError(
        400,
        "Bad Request: can't parse input media JSON object",
      );
    }
    const input = p.media;
    let type;
    try {
      type = inputMediaType(p, input);
    } catch (error) {
      throw new TelegramError(
        400,
        `Bad Request: can't parse InputMedia: ${error.message}`,
      );
    }
    // Only a send turns Telegram's MEDIA_EMPTY into the Bot API's text
    // (MessagesManager.cpp process_send_message_fail_error); an edit gets it
    // as it is (EditMessageQuery::on_error).
    const refused = { mediaEmpty: "Bad Request: MEDIA_EMPTY" };
    return (message) => {
      const current = MEDIA_KINDS.find((kind) => message[kind]);
      const photo =
        type === "live_photo"
          ? sentFile(p, input.photo, "photo", caller, {}, refused)
          : null;
      // InputMediaLivePhoto gives no size or duration for its video, and an
      // InputMediaDocument with disable_content_type_detection is a plain
      // file (Client.cpp get_input_media).
      const file = sentFile(
        p,
        input.media,
        type,
        caller,
        type === "live_photo" ? {} : senderMeta(input),
        {
          ...refused,
          typeName:
            type === "document" && input.disable_content_type_detection === true
              ? "DocumentAsFile"
              : undefined,
        },
      );
      const formatted = captionFields(input)();
      const albumKind = (kind) => (kind === "live_photo" ? "photo" : kind);
      if (message.media_group_id && albumKind(current) !== albumKind(type)) {
        if (type === "animation") {
          throw new TelegramError(
            400,
            "Bad Request: message content type can't be used in an album",
          );
        }
        if (
          [current, type].some((kind) => ["audio", "document"].includes(kind))
        ) {
          throw new TelegramError(
            400,
            "Bad Request: can't change media type in the album",
          );
        }
      }
      if (type === "photo") requirePhoto(p, input.media);
      if (type === "live_photo") requirePhoto(p, input.photo);
      delete message.text;
      delete message.rich_message;
      delete message.entities;
      delete message.link_preview_options;
      for (const kind of MEDIA_KINDS) delete message[kind];
      delete message.caption;
      delete message.caption_entities;
      delete message.show_caption_above_media;
      delete message.has_media_spoiler;
      const kind = type === "live_photo" ? type : file.kind;
      Object.assign(
        message,
        mediaFields(kind, file, photo),
        formatted,
        captionAbove(kind, input, formatted),
        mediaSpoiler(kind, input),
      );
    };
  }

  /** A group, forum or channel with its owner and no bot in it yet. */
  function createChat({
    title,
    type,
    owner_id: ownerId,
    owner_name,
    is_forum,
    owner_anonymous,
  }) {
    if (
      type !== undefined &&
      !["supergroup", "channel", "group"].includes(type)
    ) {
      throw new TelegramError(
        400,
        'type must be "supergroup", "channel" or "group"',
      );
    }
    const kind = type ?? "supergroup";
    if (owner_anonymous === true && kind !== "supergroup") {
      throw new TelegramError(400, "only a supergroup's owner stays anonymous");
    }
    const owner = Number(ownerId);
    if (!Number.isSafeInteger(owner) || owner <= 0) {
      throw new TelegramError(400, "chat needs an owner_id");
    }
    if (!users.has(owner)) {
      users.set(owner, {
        id: owner,
        is_bot: false,
        first_name: owner_name ?? "Chat Owner",
        bio: "",
        photos: [],
      });
    }
    nextChatId += 1;
    const chat = {
      id:
        kind === "group"
          ? -nextBasicGroupId++
          : -(1_000_000_000_000 + nextChatId),
      title: String(title ?? (kind === "channel" ? "Channel" : "Group")),
      type: kind,
      members: new Map([
        [
          owner,
          {
            status: "creator",
            // The owner's "Remain anonymous" (chatMemberStatusCreator
            // is_anonymous).
            ...(owner_anonymous === true ? { anonymous: true } : {}),
          },
        ],
      ]),
      messages: new Map(),
      nextMessageId: Math.max(1, startSeconds - 1_700_000_000),
      inviteLinks: new Map(),
      joinedVia: new Map(),
      joinRequests: new Map(),
      permissions: { ...ALL_PERMISSIONS },
      // A forum keeps its topics by thread id.
      ...(kind === "supergroup" && isTrue(is_forum)
        ? { topics: new Map() }
        : {}),
    };
    chats.set(chat.id, chat);
    return chat;
  }

  function creatorOf(chat) {
    return [...chat.members.entries()].find(
      ([, member]) => member.status === "creator",
    )?.[0];
  }

  // ── Test controls (/_fake/*) ───────────────────────────────────────────
  function scheduleExpiry(chat, userId) {
    const key = `${chat.id}:${userId}`;
    expiryTasks.get(key)?.();
    expiryTasks.delete(key);
    const member = chat.members.get(Number(userId));
    if (
      !["restricted", "kicked"].includes(member?.status) ||
      !member.until_date
    )
      return;
    const cancel = clock.schedule(
      () => {
        expiryTasks.delete(key);
        memberStatus(chat, userId);
        waits.notify();
      },
      Math.max(0, member.until_date * 1000 - clock.now()),
      { passive: true },
    );
    expiryTasks.set(key, cancel);
  }

  /**
   * Whether a messages read asks for the log after a mark rather than the
   * 0.11.0 list.
   */
  function isLogQuery(query) {
    return ["since", "include_deleted", "bot_id", "epoch"].some(
      (name) => query[name] !== undefined,
    );
  }

  /** A query parameter that must be a whole number of 0 or more, if given. */
  function countParam(query, name, fallback) {
    const value = query[name];
    if (value === undefined) return fallback;
    if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(Number(value))) {
      throw new TelegramError(400, `${name} must be a non-negative integer`);
    }
    return Number(value);
  }

  /**
   * A mark from before a restore would miss what the restore rewound, so a
   * read that names another epoch is refused.
   */
  function requireEpoch(query) {
    const mark = countParam(query, "epoch", null);
    if (mark !== null && mark !== epoch) {
      throw new TelegramError(
        409,
        `the mark is from before a restore (epoch ${epoch}); read a new mark`,
      );
    }
  }

  /**
   * Whether a private chat's messages read asks for the log after a mark:
   * there bot_id alone names whose chat to list.
   */
  function isDmLogQuery(query) {
    return ["since", "include_deleted", "epoch"].some(
      (name) => query[name] !== undefined,
    );
  }

  /**
   * Every message of a chat, or of a user's private chats (a list), stored
   * after the mark `since` (a seq), oldest first; with include_deleted also
   * the deleted ones, and those stored before the mark but deleted after it.
   */
  function messageLog(chat, chatId, query) {
    const since = countParam(query, "since", 0);
    requireEpoch(query);
    const withDeleted = ["true", "1"].includes(String(query.include_deleted));
    // A private chat's entries name its bot.
    const botOf = new Map();
    const entries = [chat]
      .flat()
      .filter(Boolean)
      .flatMap((each) => {
        const stored = [
          ...each.messages.values(),
          ...(each.ephemeral?.values() ?? []),
        ];
        if (each.type === "private") {
          for (const entry of stored) botOf.set(entry, each.botId);
        }
        return stored;
      });
    // An edit after the mark lists a message stored before it, as a
    // deletion does.
    const messages = entries
      .filter((entry) =>
        entry.deleted
          ? withDeleted &&
            (entry.seq > since ||
              entry.deletion?.seq > since ||
              entry.edit?.seq > since)
          : entry.seq > since || entry.edit?.seq > since,
      )
      .sort((left, right) => left.seq - right.seq)
      .map((entry) => {
        const json = messageLogEntry(entry);
        if (!botOf.has(entry)) return json;
        const { seq, at, after_request, request_id, author, ...rest } = json;
        const head = { seq, at, after_request, request_id, author };
        return { ...head, bot_id: botOf.get(entry), ...rest };
      });
    return structuredClone({
      chat_id: chatId,
      epoch,
      cursor: nextSeq,
      messages,
    });
  }

  /** A stored message as the message log and the viewer show it. */
  function messageLogEntry(entry) {
    const { deletion } = entry;
    return {
      seq: entry.seq,
      at: entry.at,
      after_request: entry.afterRequest,
      request_id: entry.requestId,
      author: entry.author,
      deleted: entry.deleted,
      deleted_by: deletion
        ? {
            seq: deletion.seq,
            bot_id: deletion.botId,
            user_id: deletion.userId ?? null,
            method: deletion.method,
            request_id: deletion.requestId,
            at: deletion.at,
          }
        : null,
      edited_by: entry.edit
        ? {
            seq: entry.edit.seq,
            bot_id: entry.edit.botId,
            user_id: entry.edit.userId,
            method: entry.edit.method,
            request_id: entry.edit.requestId,
            at: entry.edit.at,
          }
        : null,
      ephemeral: entry.message.ephemeral_message_id !== undefined,
      message: entry.message,
      ...(entry.ids ? { bot_message_ids: botMessageIds(entry) } : {}),
      ...(entry.votes && Object.keys(entry.votes).length
        ? { votes: entry.votes }
        : {}),
    };
  }

  /** The id each bot knows a basic group message by, by bot id. */
  function botMessageIds(entry) {
    return Object.fromEntries(
      Object.entries(entry.ids).filter(([id]) => users.get(Number(id))?.is_bot),
    );
  }

  /** A chat event as the viewer shows it: its fields in snake_case. */
  function eventJson(event) {
    const json = {};
    for (const [key, value] of Object.entries(event)) {
      json[key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)] =
        value;
    }
    json.service_seq = event.serviceSeq ?? null;
    return json;
  }

  /** One update a bot was sent, as GET bots/:id/updates lists it. */
  function journalEntry(record, updateId, queued) {
    const sent = sentUpdates.get(updateKey(record.id, updateId));
    return {
      update_id: updateId,
      type: sent.type,
      chat_id: sent.chatId,
      at: sent.at,
      state: updateState(sent, updateId, queued),
      received: sent.received,
      update: JSON.parse(sent.body),
    };
  }

  /**
   * An update's state: pending while it is in the bot's queue, then delivered
   * once the bot confirmed it, or dropped.
   */
  function updateState(sent, updateId, queued) {
    return queued.has(updateId)
      ? "pending"
      : sent.received && !sent.dropped
        ? "delivered"
        : "dropped";
  }

  /** The updates a bot was sent, in update_id order, filtered by `keep`. */
  function sentTo(record, after, keep) {
    const queued = new Set(record.queue.map((update) => update.update_id));
    const entries = [];
    for (
      let id = Math.max(record.firstUpdateId, after + 1);
      id <= record.lastUpdateId;
      id += 1
    ) {
      const sent = sentUpdates.get(updateKey(record.id, id));
      if (sent && keep(sent)) entries.push(journalEntry(record, id, queued));
    }
    return entries;
  }

  /** GET bots/:id/updates: what the bot was sent, by type, chat and mark. */
  function botUpdates(record, query) {
    const types =
      query.type === undefined || query.type === ""
        ? null
        : String(query.type).split(",");
    let chatId = null;
    if (query.chat_id !== undefined) {
      if (!/^-?\d+$/.test(String(query.chat_id))) {
        throw new TelegramError(400, "chat_id must be an integer");
      }
      chatId = Number(query.chat_id);
    }
    const since = countParam(query, "since", 0);
    requireEpoch(query);
    return {
      bot_id: record.id,
      epoch,
      updates: sentTo(
        record,
        since,
        (sent) =>
          (types === null || types.includes(sent.type)) &&
          (chatId === null || sent.chatId === chatId),
      ),
    };
  }

  // clockWebhook pushes go out one at a time, in order.
  let clockPushes = Promise.resolve();

  /**
   * Tell the app a manual or running clock's time at clockWebhook, once the
   * pushes before this one are done: { now, mode }, and a running clock's
   * offset. A push that fails is logged and changes nothing else.
   */
  function pushClock() {
    if (clockWebhook === undefined) return Promise.resolve();
    clockPushes = clockPushes.then(async () => {
      const { mode, now: time, offset } = clock.state();
      if (mode === "real") return;
      try {
        const response = await fetch(clockWebhook, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ now: time, mode, offset }),
          signal: AbortSignal.timeout(2000),
        });
        await response.arrayBuffer();
        if (!response.ok) {
          log(`clock webhook failed: HTTP ${response.status}`);
        }
      } catch (error) {
        log(`clock webhook failed: ${error.message}`);
      }
    });
    return clockPushes;
  }

  function matchesCall(call, condition) {
    return (
      call.bot_id === condition.botId &&
      call.method.toLowerCase() === condition.method.toLowerCase() &&
      (condition.chatId == null ||
        String(call.params.chat_id) === String(condition.chatId)) &&
      (condition.userId == null ||
        String(call.target_user_id) === String(condition.userId)) &&
      (condition.messageId == null ||
        namedMessageIds(call.method, call.params, call.bot_id)
          .map(Number)
          .includes(condition.messageId)) &&
      (condition.requestId == null ||
        call.request_id === condition.requestId) &&
      Object.entries(condition.params ?? {}).every(
        ([key, value]) =>
          JSON.stringify(call.params[key]) === JSON.stringify(value),
      )
    );
  }

  /**
   * What a quiet wait looks at, for the bots it considers: updates not yet
   * confirmed, calls and webhook attempts in progress, test-side work, and
   * how long since the last call (or since the server started).
   */
  function quietState(botIds) {
    const records = [...bots.values()].filter(
      (record) => botIds == null || botIds.includes(record.id),
    );
    const byBot = (read) =>
      Object.fromEntries(records.map((record) => [record.id, read(record)]));
    const last = Math.max(
      startedAt,
      ...records.map((record) => lastCallAt.get(record.id) ?? 0),
    );
    const observed = {
      pendingUpdates: byBot((record) => record.queue.length),
      callsInProgress: byBot((record) => callsInProgress.get(record.id) ?? 0),
      attemptsInProgress: byBot(
        (record) => attemptsInProgress.get(record.id) ?? 0,
      ),
      controls: activeControls,
      owners: activeOwners,
      clockWork,
      idleMs: Date.now() - last,
    };
    const busy =
      records.some(
        (record) =>
          record.queue.length > 0 ||
          (callsInProgress.get(record.id) ?? 0) > 0 ||
          (attemptsInProgress.get(record.id) ?? 0) > 0,
      ) ||
      activeControls > 0 ||
      activeOwners > 0 ||
      clockWork > 0;
    return { busy, observed };
  }

  /** Whether a stored message matches a message wait's text and buttons. */
  function matchesContent(message, condition, pattern) {
    const text = message.rich_message
      ? richMessageText(message.rich_message)
      : (message.text ?? message.caption);
    if (condition.contains != null && !text?.includes(condition.contains)) {
      return false;
    }
    if (pattern && (text == null || !pattern.test(text))) return false;
    if (condition.buttonText == null && condition.buttonData == null) {
      return true;
    }
    return messageButtons(message).some(
      (button) =>
        (condition.buttonText == null ||
          richTextString(button.text) === condition.buttonText) &&
        (condition.buttonData == null ||
          button.callback_data === condition.buttonData),
    );
  }

  /**
   * A message wait's test of a stored message: author, text and caption, and
   * the newer matchers, which find the oldest match in the order things were
   * stored, ephemeral messages included.
   */
  function messageTest(condition) {
    const newer =
      condition.since != null ||
      condition.contains != null ||
      condition.matches != null ||
      condition.buttonText != null ||
      condition.buttonData != null;
    const pattern = condition.matches
      ? new RegExp(condition.matches.source, condition.matches.flags)
      : null;
    // In a private chat botId names the bot's chat with the user (waitChat),
    // and only the author too when no userId does.
    const authorBot =
      condition.chatId > 0 && condition.userId != null ? null : condition.botId;
    return {
      newer,
      matches: (entry) =>
        (condition.userId == null || entry.author === condition.userId) &&
        (authorBot == null || entry.author === authorBot) &&
        (condition.text == null || entry.message.text === condition.text) &&
        (condition.caption == null ||
          entry.message.caption === condition.caption) &&
        (!newer || matchesContent(entry.message, condition, pattern)),
    };
  }

  /**
   * The chat a message wait reads: a group, or the user's private chat with
   * the bot botId names (by default the first).
   */
  function waitChat(condition) {
    return (
      chats.get(condition.chatId) ??
      privateChatOf(condition.chatId, condition.botId ?? bot.id)
    );
  }

  /** A message wait's result in the 0.11.0 shape: what places it stays out. */
  function messageView({
    seq: _seq,
    at: _at,
    afterRequest: _after,
    requestId: _request,
    deletion: _deletion,
    edit: _edit,
    ...stored
  }) {
    return { exists: true, ...stored };
  }

  /**
   * The read of a message wait without messageId. It looks at the whole chat
   * once, then only at messages stored since, for as long as no stored
   * message is edited or deleted and the chat is the same (a restore, or a
   * private chat opened later, makes another). A message it looked at did not
   * match and has not changed since, so the first match is the one observe
   * finds: in stored order, or by seq with the newer matchers.
   */
  function messageWaitRead(condition) {
    const { newer, matches } = messageTest(condition);
    const found = (entry) =>
      (!newer || entry.seq > (condition.since ?? 0)) &&
      matches(entry) &&
      (condition.deleted == null || entry.deleted === condition.deleted);
    let read = null;
    let rewrites = 0;
    let nextId = 0;
    let nextEphemeralId = 0;
    return () => {
      const chat = waitChat(condition);
      if (!chat || chat !== read || rewrites !== messageRewrites) {
        read = chat ?? null;
        rewrites = messageRewrites;
        nextId = chat?.nextMessageId;
        nextEphemeralId = chat?.nextEphemeralMessageId ?? 1;
        return observe(condition).result;
      }
      const stored = [];
      while (nextId < chat.nextMessageId) {
        stored.push(chat.messages.get(nextId++));
      }
      while (nextEphemeralId < chat.nextEphemeralMessageId) {
        stored.push(chat.ephemeral.get(nextEphemeralId++));
      }
      let first = null;
      for (const entry of stored) {
        if (
          entry &&
          found(entry) &&
          (first === null || (newer && entry.seq < first.seq))
        ) {
          first = entry;
        }
      }
      return first && messageView(first);
    };
  }

  /**
   * The read of an update wait. It looks at each update the bot was sent once,
   * for its type and chat, which never change, and keeps those that match;
   * their state it checks on every read. An update leaves the queue only once
   * and is dropped only while in it, so one that left it delivered, or one
   * dropped, stays so: when that is not the state waited for, it is let go.
   * The first match is then the one observe finds.
   */
  function updateWaitRead(condition) {
    const types = condition.type == null ? null : [condition.type].flat();
    let read = null;
    let next = 0;
    let kept = [];
    return () => {
      const record = requireBot(condition.botId);
      if (record !== read) {
        read = record;
        next = Math.max(
          record.firstUpdateId,
          (condition.afterUpdateId ?? 0) + 1,
        );
        kept = [];
      }
      for (; next <= record.lastUpdateId; next += 1) {
        const sent = sentUpdates.get(updateKey(record.id, next));
        if (
          sent &&
          (types === null || types.includes(sent.type)) &&
          (condition.chatId == null || sent.chatId === condition.chatId)
        ) {
          kept.push({ updateId: next, sent });
        }
      }
      if (kept.length === 0) return null;
      const queued = new Set(record.queue.map((update) => update.update_id));
      const open = [];
      for (const { updateId, sent } of kept) {
        const state = updateState(sent, updateId, queued);
        if (condition.state == null || state === condition.state) {
          return journalEntry(record, updateId, queued);
        }
        if (state === "pending" || !(sent.received || sent.dropped)) {
          open.push({ updateId, sent });
        }
      }
      kept = open;
      return null;
    };
  }

  function observe(condition, describe = false) {
    if (condition.kind === "quiet") {
      const { busy, observed } = quietState(condition.botIds);
      return {
        result:
          !busy && observed.idleMs >= condition.ms
            ? { quiet: true, idleMs: observed.idleMs }
            : null,
        observed,
      };
    }
    if (condition.kind === "update") {
      const record = requireBot(condition.botId);
      const types = condition.type == null ? null : [condition.type].flat();
      const entries = sentTo(
        record,
        condition.afterUpdateId ?? 0,
        (sent) =>
          (types === null || types.includes(sent.type)) &&
          (condition.chatId == null || sent.chatId === condition.chatId),
      );
      return {
        result:
          entries.find(
            (entry) =>
              condition.state == null || entry.state === condition.state,
          ) ?? null,
        observed: entries
          .slice(-4)
          .map(({ update: _update, ...entry }) => entry),
      };
    }
    if (condition.kind === "call") {
      const key = `${condition.botId}:${condition.method.toLowerCase()}`;
      let result = null;
      const matching = [];
      for (const index of condition.includeRejectedRequests
        ? [callIndex, rejectedRequestIndex]
        : [callIndex]) {
        const candidates = index.get(key) ?? [];
        // Each journal's sequence is ordered; skip the already observed prefix.
        let low = 0;
        let high = candidates.length;
        if (!describe) {
          while (low < high) {
            const middle = (low + high) >>> 1;
            if (candidates[middle].seq <= (condition.afterSeq ?? 0))
              low = middle + 1;
            else high = middle;
          }
        }
        for (let i = low; i < candidates.length; i++) {
          const call = candidates[i];
          if (!matchesCall(call, condition)) continue;
          if (describe) {
            matching.push(call);
            if (matching.length > 8) matching.shift();
          }
          if (
            result == null &&
            call.seq > (condition.afterSeq ?? 0) &&
            (condition.outcome == null || call.outcome === condition.outcome) &&
            (condition.stage == null ||
              call.timeline?.some((e) => e.stage === condition.stage))
          ) {
            result = call;
            if (!describe) return { result };
          }
        }
      }
      return { result, observed: { matching } };
    }
    const chat = waitChat(condition);
    if (!chat)
      return {
        result: null,
        observed: { chatId: condition.chatId, exists: false },
      };
    if (condition.kind === "message") {
      let entries =
        condition.messageId == null
          ? [...chat.messages.values(), ...(chat.ephemeral?.values() ?? [])]
          : [chat.messages.get(condition.messageId)].filter(Boolean);
      const { newer, matches } = messageTest(condition);
      if (newer) {
        entries = entries
          .filter((entry) => entry.seq > (condition.since ?? 0))
          .sort((left, right) => left.seq - right.seq);
      }
      const matching = entries.filter(matches);
      const entry = matching.find(
        (entry) =>
          condition.deleted == null || entry.deleted === condition.deleted,
      );
      return {
        result: entry ? messageView(entry) : null,
        observed: matching.slice(-4).map(messageView),
      };
    }
    const member = chatMemberObject(chat, condition.userId, bot);
    if (condition.kind === "member") {
      const matched =
        member.status === condition.status &&
        Object.entries(condition.permissions ?? {}).every(
          ([key, value]) => member[key] === value,
        );
      return { result: matched ? member : null, observed: member };
    }
    const decision = joinDecisions.get(`${chat.id}:${condition.userId}`);
    const state = chat.joinRequests.has(condition.userId)
      ? "pending"
      : (decision?.state ?? "absent");
    const view = {
      state,
      member,
      ...(decision && state !== "pending" ? { botId: decision.botId } : {}),
    };
    return {
      result:
        state === condition.state &&
        (condition.botId == null ||
          state === "pending" ||
          decision?.botId === condition.botId)
          ? view
          : null,
      observed: view,
    };
  }

  async function waitFor(condition, { timeoutMs = 1000 } = {}) {
    if (
      !condition ||
      !["message", "member", "joinRequest", "call", "quiet", "update"].includes(
        condition.kind,
      )
    )
      throw new TypeError("Unknown wait kind");
    if (condition.kind === "quiet" || condition.kind === "update") {
      condition = activityCondition(condition, timeoutMs);
    } else if (condition.kind === "call") {
      if (
        !Number.isSafeInteger(condition.botId) ||
        typeof condition.method !== "string" ||
        !/^[A-Za-z]+$/.test(condition.method)
      )
        throw new TypeError("Call waits require exact botId and method");
    } else {
      if (!Number.isSafeInteger(condition.chatId))
        throw new TypeError("State waits require exact chatId");
      if (
        condition.kind !== "message" &&
        !Number.isSafeInteger(condition.userId)
      )
        throw new TypeError("Membership/join waits require exact userId");
      if (condition.kind === "message") {
        condition = messageMatchers(condition);
      }
      if (
        condition.kind === "message" &&
        condition.messageId == null &&
        !(
          (condition.userId != null || condition.botId != null) &&
          (condition.text != null || condition.caption != null)
        ) &&
        condition.contains == null &&
        condition.matches == null &&
        condition.buttonText == null &&
        condition.buttonData == null
      )
        throw new TypeError(
          "Message waits require messageId or author plus exact text/caption",
        );
      if (
        condition.kind === "member" &&
        ![
          "creator",
          "administrator",
          "member",
          "restricted",
          "left",
          "kicked",
        ].includes(condition.status)
      )
        throw new TypeError("Member waits require a supported status");
      if (
        condition.kind === "joinRequest" &&
        !["pending", "approved", "declined"].includes(condition.state)
      )
        throw new TypeError("Join waits require pending/approved/declined");
    }
    condition = structuredClone(condition);
    const secrets = () =>
      [...bots.values()].flatMap((record) => [
        record.token,
        record.loginClientSecret,
        record.webhook?.secret_token,
      ]);
    // Waits check again only when told of a change, and time passing is
    // none: a quiet wait that only needs more silence sets a timer for it.
    let silence = null;
    const quiet = () => {
      clearTimeout(silence);
      silence = null;
      const { busy, observed } = quietState(condition.botIds);
      if (busy) return null;
      if (observed.idleMs >= condition.ms) {
        return { quiet: true, idleMs: observed.idleMs };
      }
      silence = setTimeout(
        () => waits.notify(),
        condition.ms - observed.idleMs,
      );
      silence.unref();
      return null;
    };
    return waits
      .wait(
        condition.kind === "quiet"
          ? quiet
          : condition.kind === "message" && condition.messageId == null
            ? messageWaitRead(condition)
            : condition.kind === "update"
              ? updateWaitRead(condition)
              : () => observe(condition).result,
        timeoutMs,
        () =>
          diagnostic(
            {
              expected: condition,
              observed: observe(condition, true).observed,
              outstanding: outstanding(),
            },
            secrets(),
          ),
      )
      .finally(() => clearTimeout(silence));
  }

  /**
   * A message wait's newer matchers, checked: `since` a cursor, `contains`
   * text, `matches` a pattern (a RegExp, or { source, flags } over HTTP, kept
   * as { source, flags } without the flags that make a test stateful), and an
   * inline button's text and callback data.
   */
  function messageMatchers(condition) {
    const checked = { ...condition };
    if (
      checked.since != null &&
      (!Number.isSafeInteger(checked.since) || checked.since < 0)
    ) {
      throw new TypeError("since must be a non-negative integer");
    }
    if (
      checked.contains != null &&
      (typeof checked.contains !== "string" || checked.contains === "")
    ) {
      throw new TypeError("contains must be a non-empty string");
    }
    for (const field of ["buttonText", "buttonData"]) {
      if (checked[field] != null && typeof checked[field] !== "string") {
        throw new TypeError(`${field} must be a string`);
      }
    }
    if (checked.matches != null) {
      const { source, flags = "" } = checked.matches;
      if (typeof source !== "string" || typeof flags !== "string") {
        throw new TypeError("matches must be a RegExp or { source, flags }");
      }
      const kept = flags.replace(/[gy]/g, "");
      // An invalid pattern fails here, with the engine's message.
      try {
        new RegExp(source, kept);
      } catch (error) {
        throw new TypeError(error.message);
      }
      checked.matches = { source, flags: kept };
    }
    return checked;
  }

  /** A quiet or update wait, checked. */
  function activityCondition(condition, timeoutMs) {
    const known = (id) => [...bots.values()].some((record) => record.id === id);
    if (condition.kind === "quiet") {
      if (
        !Number.isInteger(condition.ms) ||
        condition.ms < 1 ||
        condition.ms > 30000
      )
        throw new TypeError("Quiet waits require ms of 1-30000");
      if (Number.isInteger(timeoutMs) && condition.ms >= timeoutMs)
        throw new TypeError("Quiet waits require timeoutMs above ms");
      if (
        condition.botIds != null &&
        (!Array.isArray(condition.botIds) || !condition.botIds.every(known))
      )
        throw new TypeError("Unknown botId");
      return condition;
    }
    if (!known(condition.botId)) throw new TypeError("Unknown botId");
    if (
      condition.type != null &&
      ![condition.type]
        .flat()
        .every((type) => typeof type === "string" && type !== "")
    )
      throw new TypeError(
        "Update waits take type as a string or a list of them",
      );
    if (condition.chatId != null && !Number.isSafeInteger(condition.chatId))
      throw new TypeError("Update waits take chatId as an integer");
    if (
      condition.afterUpdateId != null &&
      (!Number.isSafeInteger(condition.afterUpdateId) ||
        condition.afterUpdateId < 0)
    )
      throw new TypeError("afterUpdateId must be a non-negative integer");
    if (
      condition.state != null &&
      !["pending", "delivered", "dropped"].includes(condition.state)
    )
      throw new TypeError(
        "Update waits take state pending, delivered or dropped",
      );
    return condition;
  }

  function outstanding() {
    return {
      controls: activeControls,
      http: activeHttp,
      owners: activeOwners,
      deliveries: deliveryCount,
      polls: [...bots.values()].reduce(
        (n, record) => n + record.pollWaiters.size,
        0,
      ),
      delayedOrNetworkRequests: inFlight.size,
      waits: waits.size,
    };
  }

  function requireQuiescent() {
    const work = outstanding();
    if (
      activeControls ||
      activeHttp ||
      activeOwners ||
      deliveryCount ||
      work.polls ||
      inFlight.size ||
      clock.busy()
    ) {
      throw new TelegramError(
        409,
        `Fixture is busy; outstanding ${JSON.stringify(work)}`,
      );
    }
  }

  function snapshot() {
    requireQuiescent();
    const records = new Map(
      [...bots].map(([token, record]) => {
        const { pollWaiters, sending, ...fixture } = record;
        return [token, fixture];
      }),
    );
    const fixtureUsers = new Map(
      [...users].map(([id, user]) => [
        id,
        user.is_bot && bots.has(user.token) ? records.get(user.token) : user,
      ]),
    );
    const fixtureUpdates = new Map(
      [...sentUpdates].map(([id, sent]) => [
        id,
        { ...sent, record: records.get(sent.record.token) },
      ]),
    );
    const bytes = snapshotBytes({
      users: fixtureUsers,
      bots: records,
      sentUpdates: fixtureUpdates,
      chats,
      privateChats,
      accountMessageIds,
      businessConnections,
      joinQueries,
      files,
      callbackAnswers,
      openQueries,
      recentQueries,
      calls,
      rejectedRequests,
      requestSequence,
      failures,
      unimplemented,
      publicByUsername,
      joinDecisions,
      deliveryJournal,
      deliveryAttempts,
      loginCodes,
      recentSends,
      counters: {
        nextPublicId,
        nextUserId,
        nextChatId,
        nextBasicGroupId,
        nextMediaGroupId,
        nextPollId,
        nextSeq,
      },
      owner: ownerModel.snapshot(),
      clock: clock.save(),
    });
    const id = `${instanceId}-${randomBytes(12).toString("hex")}`;
    snapshots.set(id, bytes);
    return id;
  }

  function restore(id) {
    if (!snapshots.has(id))
      throw new TelegramError(404, "Unknown snapshot for this server");
    requireQuiescent();
    const state = snapshotState(snapshots.get(id));
    waits.cancel("Fixture restored");
    clock.clear();
    expiryTasks.clear();
    clock.restore(state.clock);
    for (const [target, source] of [
      [users, state.users],
      [bots, state.bots],
      [sentUpdates, state.sentUpdates],
      [chats, state.chats],
      [privateChats, state.privateChats],
      [accountMessageIds, state.accountMessageIds],
      [businessConnections, state.businessConnections],
      [joinQueries, state.joinQueries],
      [files, state.files],
      [callbackAnswers, state.callbackAnswers],
      [openQueries, state.openQueries],
      [recentQueries, state.recentQueries],
      [publicByUsername, state.publicByUsername],
      [joinDecisions, state.joinDecisions],
      [loginCodes, state.loginCodes],
      [deliveryAttempts, state.deliveryAttempts],
      [recentSends, state.recentSends],
    ]) {
      target.clear();
      for (const [key, value] of source) target.set(key, value);
    }
    for (const record of bots.values()) {
      record.pollWaiters = new Set();
      record.sending = new Map();
    }
    for (const { file } of files.values()) {
      if (!Buffer.isBuffer(file.data)) file.data = Buffer.from(file.data);
    }
    bot = bots.get(botToken);
    // Do not spread a fixture journal into function arguments: large replay
    // histories exceed the engine's argument limit and leave a partial restore.
    for (const [target, entries] of [
      [calls, state.calls],
      [rejectedRequests, state.rejectedRequests],
      [failures, state.failures],
      [deliveryJournal, state.deliveryJournal],
    ]) {
      target.length = 0;
      for (const entry of entries) target.push(entry);
    }
    callIndex.clear();
    rejectedRequestIndex.clear();
    for (const receipt of calls) indexCall(receipt, callIndex);
    for (const receipt of rejectedRequests)
      indexCall(receipt, rejectedRequestIndex);
    requestSequence = state.requestSequence;
    unimplemented.clear();
    for (const method of state.unimplemented) unimplemented.add(method);
    ({
      nextPublicId,
      nextUserId,
      nextChatId,
      nextBasicGroupId,
      nextMediaGroupId,
      nextPollId,
      nextSeq,
    } = state.counters);
    ownerModel.restore(state.owner);
    queryChats.clear();
    for (const sent of sentUpdates.values()) {
      if (sent.queryId != null)
        queryChats.set(String(sent.queryId), sent.chatId);
    }
    deletedBots.clear();
    for (const user of users.values()) {
      if (user.deleted) deletedBots.set(user.id, user);
    }
    epoch += 1;
    for (const chat of chats.values())
      for (const userId of chat.members.keys()) scheduleExpiry(chat, userId);
    for (const chat of privateChats.values()) {
      for (const thread of chat.drafts?.keys() ?? []) {
        scheduleDraftEnd(chat, thread);
      }
    }
    waits.notify();
    return { restored: true, epoch };
  }

  /**
   * Start recording what happens from now on, in the chats `refs` names (any
   * ref the viewer takes; checked for its form only, since a scenario may
   * start recording before its chats exist) or in every chat.
   */
  async function startRecording({ name, chats: refs } = {}) {
    if (typeof name !== "string" || !RECORDING_NAME.test(name)) {
      throw new TelegramError(400, RECORDING_NAME_ERROR);
    }
    if (refs !== undefined && (!Array.isArray(refs) || refs.length === 0)) {
      throw new TelegramError(400, "chats must list one or more chats");
    }
    for (const ref of refs ?? []) {
      if (
        (typeof ref !== "string" && typeof ref !== "number") ||
        !CHAT_REF.test(String(ref))
      ) {
        throw new TelegramError(400, `bad chat reference: ${ref}`);
      }
    }
    recorder ??= await import("./ui/recording.js").then((module) =>
      module.createRecorder(uiModel),
    );
    if (recordings.has(name)) {
      throw new TelegramError(409, `recording ${name} is already running`);
    }
    const recording = {
      name,
      chats: refs === undefined ? null : refs.map(String),
      epoch,
      startSeq: nextSeq,
      startRequest: requestSequence,
      startedAt: clock.now(),
    };
    recordings.set(name, recording);
    return {
      name,
      started_at: recording.startedAt,
      epoch,
      start_seq: recording.startSeq,
      start_request: recording.startRequest,
    };
  }

  /**
   * Stop a recording: its HTML file and JSON twin, also written into
   * recordDir when the server has one. A recording that started before a
   * restore is dropped: its marks belong to the state the restore replaced.
   */
  async function stopRecording({ name } = {}) {
    if (typeof name !== "string" || !RECORDING_NAME.test(name)) {
      throw new TelegramError(400, RECORDING_NAME_ERROR);
    }
    const recording = recordings.get(name);
    if (!recording) {
      throw new TelegramError(404, `recording ${name} is not running`);
    }
    recordings.delete(name);
    if (recording.epoch !== epoch) {
      throw new TelegramError(
        409,
        `recording ${name} started before a restore; start it after restoring`,
      );
    }
    const { html, json } = recorder.build(recording, {
      stopSeq: nextSeq,
      stopRequest: requestSequence,
      stoppedAt: clock.now(),
    });
    if (recordDir === undefined) return { name, html, json };
    try {
      return {
        name,
        html,
        json,
        files: await recorder.save(recordDir, name, { html, json }),
      };
    } catch (error) {
      throw new TelegramError(
        500,
        `recording ${name} could not be written: ${error.message}`,
      );
    }
  }

  /** A scenario report's id, run id or title: text of 1 to `max` characters. */
  function reportText(value, name, max) {
    if (typeof value !== "string" || value === "" || value.length > max) {
      throw new TelegramError(
        400,
        `${name} must be text of 1 to ${max} characters`,
      );
    }
    return value;
  }

  /**
   * Labels a runner gives: an object of up to 50 keys, each of 1 to 100
   * characters, with text, number or boolean values, kept as text of up to
   * 500 characters.
   */
  function reportLabels(value, name = "labels") {
    if (value === undefined) return {};
    if (!isObject(value) || Object.keys(value).length > 50) {
      throw new TelegramError(
        400,
        `${name} must be an object of at most 50 labels`,
      );
    }
    const labels = {};
    for (const [key, raw] of Object.entries(value)) {
      if (key === "" || key.length > 100) {
        throw new TelegramError(400, `a label key must be 1 to 100 characters`);
      }
      if (!["string", "number", "boolean"].includes(typeof raw)) {
        throw new TelegramError(
          400,
          `label ${key} must be text, a number or a boolean`,
        );
      }
      const text = String(raw);
      if (text.length > 500) {
        throw new TelegramError(
          400,
          `label ${key} is longer than 500 characters`,
        );
      }
      labels[key] = text;
    }
    return labels;
  }

  /** The scenario a report names, by run and scenario id. */
  function scenarioKey(body) {
    const runId = reportText(body.run_id, "run_id", 200);
    const scenarioId = reportText(body.scenario_id, "scenario_id", 200);
    return { runId, scenarioId, key: JSON.stringify([runId, scenarioId]) };
  }

  /** Marks a scenario's start or finish among the stored items. */
  function markScenario(scenario, phase) {
    const mark = {
      key: scenario.key,
      phase,
      seq: ++nextSeq,
      at: clock.now(),
      afterRequest: requestSequence,
      epoch,
    };
    scenarioMarks.push(mark);
    scenario[phase === "start" ? "started" : "finished"] = mark;
  }

  /**
   * A test runner starts a scenario of a run: its title, labels and the
   * chats it happens in (viewer references), if given. A run's scenario is
   * reported once.
   */
  function startScenario(body = {}) {
    const { runId, scenarioId, key } = scenarioKey(body);
    const title =
      body.title === undefined
        ? scenarioId
        : reportText(body.title, "title", 500);
    const labels = reportLabels(body.labels);
    if (
      body.chats !== undefined &&
      (!Array.isArray(body.chats) ||
        body.chats.length === 0 ||
        body.chats.length > 20)
    ) {
      throw new TelegramError(400, "chats must list 1 to 20 chats");
    }
    for (const ref of body.chats ?? []) {
      if (
        (typeof ref !== "string" && typeof ref !== "number") ||
        !CHAT_REF.test(String(ref))
      ) {
        throw new TelegramError(400, `bad chat reference: ${ref}`);
      }
    }
    if (scenarios.has(key)) {
      throw new TelegramError(
        409,
        `scenario ${scenarioId} of run ${runId} is already reported`,
      );
    }
    const scenario = {
      key,
      runId,
      scenarioId,
      title,
      labels,
      chats: body.chats === undefined ? null : body.chats.map(String),
      status: "running",
      result: null,
      failure: null,
      started: null,
      finished: null,
    };
    scenarios.set(key, scenario);
    markScenario(scenario, "start");
    return scenarioJson(scenario);
  }

  /**
   * A test runner finishes a scenario with the result it decided: passed,
   * failed or skipped. A failed one may say why and point at the evidence:
   * messages by their message log seq, calls by request id and chat events
   * by id, each of which must exist. Labels given are added to the
   * scenario's. A scenario that never started (a skipped one) is reported
   * here for the first time.
   */
  function finishScenario(body = {}) {
    const { runId, scenarioId, key } = scenarioKey(body);
    if (!["passed", "failed", "skipped"].includes(body.result)) {
      throw new TelegramError(
        400,
        'result must be "passed", "failed" or "skipped"',
      );
    }
    if (body.failure !== undefined && body.result !== "failed") {
      throw new TelegramError(400, "only a failed scenario has a failure");
    }
    const labels = reportLabels(body.labels);
    const failure =
      body.failure === undefined ? null : reportFailure(body.failure);
    const known = scenarios.get(key);
    if (known?.status === "finished") {
      throw new TelegramError(
        409,
        `scenario ${scenarioId} of run ${runId} already finished`,
      );
    }
    const scenario = known ?? {
      key,
      runId,
      scenarioId,
      title: scenarioId,
      labels: {},
      chats: null,
      started: null,
    };
    if (body.title !== undefined) {
      scenario.title = reportText(body.title, "title", 500);
    }
    Object.assign(scenario, {
      labels: { ...scenario.labels, ...labels },
      status: "finished",
      result: body.result,
      failure,
    });
    scenarios.set(key, scenario);
    markScenario(scenario, "finish");
    return scenarioJson(scenario);
  }

  /** A failure's explanation and evidence, each piece checked to exist. */
  function reportFailure(value) {
    if (!isObject(value)) {
      throw new TelegramError(400, "failure must be an object");
    }
    const message = reportText(value.message, "failure.message", 4000);
    const given = value.evidence ?? [];
    if (!Array.isArray(given) || given.length > 100) {
      throw new TelegramError(
        400,
        "failure.evidence must list at most 100 items",
      );
    }
    const evidence = given.map((each) => {
      if (!isObject(each)) {
        throw new TelegramError(
          400,
          "each piece of evidence must be an object",
        );
      }
      const labels = reportLabels(each.labels, "evidence labels");
      if (each.kind === "message") {
        const seq = Number(each.seq);
        if (!storedSeqExists(seq, false)) {
          throw new TelegramError(
            400,
            `evidence message seq ${each.seq} is not in the message log`,
          );
        }
        return { kind: "message", seq, labels };
      }
      if (each.kind === "event") {
        const id = Number(each.event_id);
        if (!storedSeqExists(id, true)) {
          throw new TelegramError(
            400,
            `evidence event ${each.event_id} is not logged`,
          );
        }
        return { kind: "event", event_id: id, labels };
      }
      if (each.kind === "call") {
        const requestId = String(each.request_id ?? "");
        if (
          ![...calls, ...rejectedRequests].some(
            (call) => call.request_id === requestId,
          )
        ) {
          throw new TelegramError(
            400,
            `evidence call ${requestId} was not received`,
          );
        }
        return { kind: "call", request_id: requestId, labels };
      }
      throw new TelegramError(
        400,
        'evidence kind must be "message", "call" or "event"',
      );
    });
    return { message, evidence };
  }

  /** Whether a stored message (or, with `event`, a chat event) has this seq. */
  function storedSeqExists(seq, event) {
    if (!Number.isSafeInteger(seq)) return false;
    for (const chat of [...chats.values(), ...privateChats.values()]) {
      const found = event
        ? (chat.events ?? []).some((each) => each.seq === seq)
        : [...chat.messages.values(), ...(chat.ephemeral?.values() ?? [])].some(
            (entry) => entry.seq === seq,
          );
      if (found) return true;
    }
    return false;
  }

  /** A scenario as GET /_fake/scenarios lists it. */
  function scenarioJson(scenario) {
    const mark = (each) =>
      each ? { seq: each.seq, at: each.at, epoch: each.epoch } : null;
    return structuredClone({
      run_id: scenario.runId,
      scenario_id: scenario.scenarioId,
      title: scenario.title,
      labels: scenario.labels,
      chats: scenario.chats,
      status: scenario.status,
      result: scenario.result,
      failure: scenario.failure,
      started: mark(scenario.started),
      finished: mark(scenario.finished),
    });
  }

  /** GET /_fake/scenarios: every scenario reported, or one run's. */
  function listScenarios(query = {}) {
    const runId =
      query.run_id === undefined
        ? null
        : reportText(query.run_id, "run_id", 200);
    return {
      epoch,
      scenarios: [...scenarios.values()]
        .filter((scenario) => runId === null || scenario.runId === runId)
        .map(scenarioJson),
    };
  }

  async function drainDeliveries({ botId, timeoutMs = 1000 } = {}) {
    if (
      botId != null &&
      ![...bots.values()].some((record) => record.id === botId)
    )
      throw new TypeError("Unknown botId");
    // Attempts not yet settled are counted as they start and settle
    // (newAttempt, settle); only a timeout's text reads the journal.
    return waits.wait(
      () =>
        (botId == null ? deliveryCount : (attemptsInProgress.get(botId) ?? 0))
          ? null
          : { drained: true },
      timeoutMs,
      () =>
        diagnostic({
          outstanding: deliveryJournal
            .filter(
              (e) =>
                e.completed_at == null && (botId == null || e.bot_id === botId),
            )
            .slice(-8),
        }),
    );
  }

  async function control(method, parts, body, query = {}) {
    const managed = [
      "wait",
      "snapshots",
      "restore",
      "clock",
      "deliveries",
    ].includes(parts[0]);
    if (stopped && method !== "GET")
      throw new TelegramError(409, "Server stopped");
    if (!managed) activeControls += 1;
    try {
      return await controlInner(method, parts, body, query);
    } finally {
      if (!managed) activeControls -= 1;
      waits.notify();
    }
  }

  /**
   * A failed wait, drain or clock advance over HTTP is a normal control
   * answer, not a server failure: bad input (400), a deadline (408), or work
   * that was cancelled or is not allowed (409).
   */
  function controlFailure(error) {
    if (error instanceof TelegramError) throw error;
    throw new TelegramError(
      error instanceof TypeError ? 400 : error.timedOut ? 408 : 409,
      error.message,
    );
  }

  async function controlInner(method, parts, body, query) {
    const [resource, id, sub, subId] = parts;
    if (resource === "wait" && method === "POST")
      return waitFor(body.condition, { timeoutMs: body.timeoutMs }).catch(
        controlFailure,
      );
    if (resource === "snapshots" && method === "POST") return snapshot();
    if (resource === "snapshots" && id && method === "DELETE") {
      if (!snapshots.delete(id))
        throw new TelegramError(404, "Unknown snapshot for this server");
      return { ok: true };
    }
    if (resource === "record" && id === "start" && method === "POST") {
      return startRecording(body);
    }
    if (resource === "record" && id === "stop" && method === "POST") {
      return stopRecording(body);
    }
    if (resource === "scenarios" && id === "start" && method === "POST") {
      return startScenario(body);
    }
    if (resource === "scenarios" && id === "finish" && method === "POST") {
      return finishScenario(body);
    }
    if (resource === "scenarios" && !id && method === "GET") {
      return listScenarios(query);
    }
    if (resource === "restore" && method === "POST") {
      clockWork += 1;
      try {
        const restored = restore(body.snapshot);
        // A restore sets a manual clock, or a running clock's offset, back:
        // the app hears of it too.
        if (clock.state().mode !== "real") await pushClock();
        return restored;
      } finally {
        clockWork -= 1;
      }
    }
    if (resource === "clock" && method === "GET") return clock.state();
    if (resource === "clock" && method === "POST") {
      clockWork += 1;
      try {
        const state = await clock.advance(body.ms).catch(controlFailure);
        waits.notify();
        await pushClock();
        return state;
      } finally {
        clockWork -= 1;
      }
    }
    if (resource === "deliveries" && method === "GET")
      return structuredClone(deliveryJournal);
    if (resource === "deliveries" && method === "POST")
      return drainDeliveries(body).catch(controlFailure);
    if (resource === "owners") {
      try {
        return ownerModel.control(method, parts.slice(1), body);
      } catch (error) {
        if (error instanceof OwnerError) {
          throw new TelegramError(error.status, error.message);
        }
        throw error;
      }
    }
    if (resource === "bots" && id && sub === "updates" && method === "GET") {
      return botUpdates(requireBot(id), query);
    }
    if (resource === "bots" && !id && method === "POST") {
      try {
        return userObject(
          addBot({
            token: String(body.token ?? ""),
            username: body.username,
            firstName: body.first_name,
            joinRequestQueries: body.supports_join_request_queries === true,
            loginClientSecret: body.login_client_secret,
            privacy: body.privacy_mode === true,
            topics: body.has_topics_enabled === true,
            userTopics: body.allows_users_to_create_topics === true,
            manages: body.can_manage_bots === true,
          }),
        );
      } catch (error) {
        throw new TelegramError(400, error.message);
      }
    }
    if (resource === "bots" && !id && method === "GET") {
      return [...bots.values()].map((record) => ({
        ...userObject(record),
        webhook: record.webhook ? { url: record.webhook.url } : null,
        login_client_secret: record.loginClientSecret,
        ...(record.managerId
          ? { owner_id: record.ownerId, manager_id: record.managerId }
          : {}),
      }));
    }
    if (resource === "bots" && id && sub === "token" && method === "POST") {
      const record = requireBot(id);
      await replaceToken(record);
      return { token: record.token };
    }
    if (resource === "bots" && id && !sub && method === "DELETE") {
      return deleteBot(requireBot(id));
    }
    if (resource === "chats" && !id && method === "POST") {
      return chatObject(createChat(body));
    }
    if (resource === "chats" && id && !sub && method === "GET") {
      const chat = requireChat(id);
      return {
        ...chatObject(chat),
        pinned: [...(chat.pinned ?? [])],
        members: [...chat.members.entries()].map(([userId, member]) => ({
          user_id: userId,
          status: member.status,
        })),
      };
    }
    if (resource === "chats" && id && sub === "bots" && method === "POST") {
      // The owner (or `by`) adds, promotes, demotes or removes a bot.
      const chat = requireChat(id);
      const record = requireBot(body.bot_id);
      if (body.start_parameter !== undefined) {
        return addBotViaLink(chat, record, {
          by: body.by,
          startParameter: body.start_parameter,
          rights: body.rights ?? null,
        });
      }
      const status = body.status ?? "administrator";
      if (!["administrator", "member", "left", "kicked"].includes(status)) {
        throw new TelegramError(
          400,
          'status must be "administrator", "member", "left" or "kicked"',
        );
      }
      const actor = requireUser(body.by ?? creatorOf(chat));
      const joins = status === "administrator" || status === "member";
      if (joins !== isInChat(chat, record.id)) {
        requireNamedActor(chat, actor, "Adding or removing a member");
      }
      return setBotMembership(chat, record, {
        status,
        rights: body.rights ?? null,
        actor,
      });
    }
    if (resource === "chats" && id && sub === "migrate" && method === "POST") {
      return migrateToSupergroup(requireChat(id), body);
    }
    if (resource === "chats" && id && sub === "title" && method === "POST") {
      return renameByPerson(requireChat(id), body);
    }
    if (resource === "chats" && id && sub === "photo" && method === "POST") {
      return changePhotoByPerson(requireChat(id), body);
    }
    if (resource === "failures" && method === "POST") {
      if (typeof body.method !== "string" || body.method === "") {
        throw new TelegramError(
          400,
          "a failure needs the method it applies to",
        );
      }
      // Each is a whole number, retry_after too, as Telegram gives it
      // (Query::set_retry_after_error takes an int).
      for (const field of ["attempt", "times", "delay_ms", "retry_after"]) {
        if (
          body[field] != null &&
          (!Number.isInteger(Number(body[field])) ||
            Number(body[field]) < (field === "delay_ms" ? 0 : 1))
        ) {
          throw new TelegramError(400, `invalid failure ${field}`);
        }
      }
      if (Number(body.delay_ms) > 30000)
        throw new TelegramError(400, "failure delay_ms must be at most 30000");
      const errorCode = numberParam(body.error_code, 400);
      const retryAfter =
        body.retry_after == null ? null : numberParam(body.retry_after, 1);
      // Telegram's 429 always carries retry_after (Query::set_retry_after_error).
      if (errorCode === 429 && !(retryAfter > 0)) {
        throw new TelegramError(400, "a 429 failure needs a retry_after");
      }
      const rule = {
        id: randomBytes(9).toString("hex"),
        method: body.method,
        user_id: body.user_id == null ? null : String(body.user_id),
        message_id: body.message_id == null ? null : String(body.message_id),
        attempt: numberParam(body.attempt, 1),
        matched: 0,
        delay_ms: numberParam(body.delay_ms, 0),
        chat_id: body.chat_id == null ? null : String(body.chat_id),
        bot_id: body.bot_id == null ? null : Number(body.bot_id),
        remaining: Math.max(1, numberParam(body.times, 1)),
        error_code: errorCode,
        // By default the description Telegram gives the code: "Too Many
        // Requests: retry after N" for 429, else its prefix ("Forbidden",
        // "Conflict", ...), which is the HTTP reason phrase.
        description: String(
          body.description ??
            (errorCode === 429
              ? `Too Many Requests: retry after ${retryAfter}`
              : (http.STATUS_CODES[errorCode] ?? "Bad Request")),
        ),
        retry_after: retryAfter,
        drop_after_apply: body.drop_after_apply === true,
        delay_only:
          body.delay_ms != null &&
          body.error_code == null &&
          body.drop_after_apply !== true,
      };
      failures.push(rule);
      return rule;
    }
    if (resource === "failures" && method === "GET") return failures;
    if (resource === "failures" && method === "DELETE") {
      failures.length = 0;
      return { ok: true };
    }
    if (resource === "business" && id === "connections") {
      const [, , connectionId, chatsPart, userId, messagesPart] = parts;
      if (method === "POST" && !connectionId) {
        const { delivered, ...result } = connectBusiness(body);
        await delivered;
        return result;
      }
      if (method === "GET" && connectionId && !chatsPart) {
        const connection = businessConnections.get(String(connectionId));
        if (!connection) {
          throw new TelegramError(
            404,
            `No business connection ${connectionId}`,
          );
        }
        return businessConnectionObject(connection);
      }
      if (
        chatsPart === "chats" &&
        userId &&
        messagesPart === "messages" &&
        parts[6] &&
        parts[7] === "delete" &&
        method === "POST"
      ) {
        return deleteInBusinessChat(connectionId, userId, parts[6], body);
      }
      if (chatsPart === "chats" && userId && messagesPart === "messages") {
        const connection = businessConnections.get(String(connectionId));
        if (!connection) {
          throw new TelegramError(
            404,
            `No business connection ${connectionId}`,
          );
        }
        if (method === "POST")
          return sayInBusinessChat(connectionId, userId, body);
        if (method === "GET") {
          return [...businessChat(connection, userId).entries]
            .reverse()
            .map((entry) => structuredClone(entry));
        }
      }
    }
    if (
      resource === "updates" &&
      id &&
      sub === "redeliver" &&
      method === "POST"
    ) {
      // Telegram delivers an update again when a webhook did not confirm it;
      // this sends the same bytes to the same bot. Each bot numbers its own
      // updates, so bot_id says whose update it is when two bots share an id.
      const matches = [...bots.values()]
        .filter(
          (record) => body.bot_id == null || record.id === Number(body.bot_id),
        )
        .map((record) => sentUpdates.get(updateKey(record.id, Number(id))))
        .filter(Boolean);
      if (matches.length === 0) throw new TelegramError(404, `No update ${id}`);
      if (matches.length > 1) {
        throw new TelegramError(
          409,
          `More than one bot got update ${id}; name one with bot_id`,
        );
      }
      const [sent] = matches;
      if (!sent.record.webhook?.ip_address) {
        throw new TelegramError(409, `The bot for update ${id} has no webhook`);
      }
      await redeliver(sent);
      return { update_id: Number(id) };
    }
    if (resource === "users" && method === "POST" && !id) {
      const user = {
        id: nextUserId++,
        is_bot: body.is_bot === true,
        is_premium: body.is_premium === true,
        first_name: body.first_name ?? "Test Member",
        last_name: body.last_name ?? "",
        username: body.username ?? null,
        language_code: body.language_code ?? "en",
        bio: body.bio ?? "",
        photos: [],
      };
      users.set(user.id, user);
      return { id: user.id };
    }
    if (resource === "users" && id) {
      const user = requireUser(id);
      if (!sub && method === "GET") {
        return { ...userObject(user), bio: user.bio, photos: user.photos };
      }
      if (sub === "profile" && method === "POST") {
        for (const key of ["first_name", "last_name", "bio", "username"]) {
          if (key in body) user[key] = body[key];
        }
        return { ok: true };
      }
      if (sub === "photos" && method === "POST") {
        if (typeof body.base64 !== "string" || body.base64 === "") {
          throw new TelegramError(400, "photo needs base64 image bytes");
        }
        const photo = registerPhoto(Buffer.from(body.base64, "base64"));
        user.photos.unshift(photo);
        return photo;
      }
      if (sub === "photos" && method === "DELETE") {
        user.photos = user.photos.filter((p) => p.file_id !== subId);
        return { ok: true };
      }
    }
    if (resource === "chats" && id) {
      const chat = requireChat(id);
      if (sub === "join" && method === "POST") return join(chat, body);
      if (sub === "leave" && method === "POST") return leave(chat, body);
      if (sub === "messages" && method === "POST" && !subId)
        return post(chat, body);
      if (
        sub === "messages" &&
        method === "GET" &&
        !subId &&
        isLogQuery(query)
      ) {
        if (query.bot_id !== undefined) {
          throw new TelegramError(400, "bot_id applies only to users/:id/dm");
        }
        return messageLog(chat, chat.id, query);
      }
      if (sub === "messages" && method === "GET" && !subId) {
        // Ephemeral messages have message_id 0; each takes its place from the
        // message sent just before it.
        const order = (entry) => [
          entry.message.message_id || entry.after,
          entry.message.ephemeral_message_id ?? 0,
        ];
        // Copies, as getCalls and the message log return: a caller that
        // changes one must not rewrite the server's message.
        return structuredClone(
          [...chat.messages.values(), ...(chat.ephemeral?.values() ?? [])]
            .filter((entry) => !entry.deleted)
            .sort((left, right) => {
              const [a, b] = [order(left), order(right)];
              return b[0] - a[0] || b[1] - a[1];
            })
            .map((entry) => entry.message),
        );
      }
      if (sub === "ephemeral-messages" && subId) {
        const entry = chat.ephemeral?.get(Number(subId));
        if (method === "GET" && !parts[4]) {
          return entry
            ? structuredClone({
                exists: true,
                deleted: entry.deleted,
                message: entry.message,
              })
            : { exists: false, deleted: false };
        }
        if (method === "POST" && parts[4] === "callback") {
          // Only the receiver sees an ephemeral message.
          const user = requireUser(body.user_id);
          if (entry && entry.message.receiver_user.id !== user.id) {
            throw new TelegramError(
              400,
              "Only the receiver of an ephemeral message can press its buttons",
            );
          }
          return pressButton(
            chat,
            user,
            entry,
            body.data,
            body.deliver_twice === true,
          );
        }
        if (method === "POST" && parts[4] === "open-url") {
          return openUrlButton(chat, requireUser(body.user_id), entry, body);
        }
      }
      if (sub === "messages" && method === "GET" && subId) {
        const entry = chat.messages.get(Number(subId));
        return entry
          ? structuredClone({
              exists: true,
              deleted: entry.deleted,
              message: entry.message,
              reactions: Object.fromEntries(entry.reactions ?? []),
              ...(entry.ids ? { bot_message_ids: botMessageIds(entry) } : {}),
            })
          : { exists: false, deleted: false };
      }
      if (sub === "members" && method === "GET" && subId) {
        return chatMemberObject(chat, subId, bot);
      }
      if (sub === "members" && method === "POST" && subId) {
        // A person (`by`, default the creator) promotes or demotes a member.
        if (parts[4] === "promote") {
          return promoteByPerson(chat, subId, body);
        }
        if (parts[4] === "demote") {
          return promoteByPerson(chat, subId, { by: body.by, rights: {} });
        }
      }
      if (sub === "topics") {
        if (!chat.topics) {
          throw new TelegramError(400, "Bad Request: the chat is not a forum");
        }
        return topicControl(chat, method, subId, parts[4], body);
      }
      if (sub === "join-requests" && method === "GET") {
        return [...chat.joinRequests.keys()];
      }
    }
    if (resource === "invites" && id) {
      let hash;
      try {
        hash = decodeURIComponent(id);
      } catch {
        throw new TelegramError(400, "INVITE_HASH_INVALID");
      }
      const link = `https://t.me/+${hash}`;
      const chat = [...chats.values()].find((c) => c.inviteLinks.has(link));
      if (!chat) throw new TelegramError(400, "INVITE_HASH_INVALID");
      if (sub === "join" && method === "POST") {
        return {
          chat_id: chat.id,
          ...(await join(chat, { ...body, invite_link: link })),
        };
      }
      if (sub === "check" && method === "POST") {
        return {
          chat_id: chat.id,
          title: chat.title,
          member: isInChat(chat, body.user_id),
        };
      }
    }
    if (resource === "bot" && method === "GET") {
      return { ...userObject(bot), login_client_secret: bot.loginClientSecret };
    }
    if (resource === "login" && (id === "approve" || id === "cancel")) {
      // What the login page's buttons do, without a browser.
      const request = loginRequest(
        new URL(String(body.auth_url ?? ""), "http://fake").searchParams,
      );
      if (request.error) throw new TelegramError(400, request.error);
      return {
        redirect_url:
          id === "approve"
            ? approveLogin(request, requireUser(body.user_id))
            : loginRedirect(request.redirectUri, {
                error: "access_denied",
                state: request.state,
              }),
      };
    }
    if (resource === "users" && id && sub === "draft") {
      // What a bot is still writing to the user (sendMessageDraft).
      requireUser(id);
      const given = method === "GET" ? query : body;
      const chat = privateChatOf(id, given.bot_id || bot.id);
      const thread = topicParam(given);
      if (method === "GET" && !subId)
        return draftView(shownDraft(chat, thread));
      if (method === "POST" && subId === "stop") return stopDraft(chat, thread);
    }
    if (resource === "users" && id && sub === "bots" && method === "POST") {
      return createManagedBot(requireUser(id), body);
    }
    if (resource === "users" && id && sub === "topics") {
      const user = requireUser(id);
      const record = requireBot(
        (method === "GET" ? query.bot_id : body.bot_id) || bot.id,
      );
      if (method !== "GET") requireAccess(record, user);
      return directTopicControl(user, record, method, subId, parts[4], body);
    }
    if (resource === "users" && id && sub === "dm") {
      // The user's private chat with one bot: bot_id names it, by default
      // the first bot. Only the user writing to the bot opens it; reading it
      // must not, or the bot could then message a user who never wrote.
      const botParam = method === "GET" ? query.bot_id : body.bot_id;
      const chatBot =
        botParam == null || botParam === ""
          ? bot
          : (deletedBots.get(Number(botParam)) ?? requireBot(botParam));
      const existing = privateChatOf(id, chatBot.id);
      if (method === "POST") requireAccess(chatBot, requireUser(id));
      if (method === "GET" && !subId && isDmLogQuery(query)) {
        const user = requireUser(id);
        // Without bot_id, the log reads the user's one private chat: the
        // message ids of two bots' chats overlap, so two need bot_id.
        const pairs =
          query.bot_id === undefined
            ? [...privateChats.values()].filter((chat) => chat.id === user.id)
            : [existing].filter(Boolean);
        if (pairs.length > 1) {
          throw new TelegramError(
            400,
            "bot_id is needed: the user has private chats with more than one bot",
          );
        }
        return messageLog(pairs, user.id, query);
      }
      if (method === "GET" && !subId) {
        requireUser(id);
        return existing
          ? structuredClone(
              [...existing.messages.values()]
                .filter((entry) => !entry.deleted)
                .map((entry) => entry.message)
                .sort((left, right) => right.message_id - left.message_id),
            )
          : [];
      }
      if (method === "POST" && subId && parts[4] === "callback") {
        if (!existing) throw new TelegramError(400, "MESSAGE_ID_INVALID");
        return pressButton(
          existing,
          requireUser(id),
          existing.messages.get(Number(subId)),
          body.data,
          body.deliver_twice === true,
        );
      }
      if (method === "POST" && subId && parts[4] === "open-url") {
        if (!existing) throw new TelegramError(400, "MESSAGE_ID_INVALID");
        return openUrlButton(
          existing,
          requireUser(id),
          existing.messages.get(Number(subId)),
          body,
        );
      }
      if (method === "POST" && subId && parts[4] === "delete") {
        const user = requireUser(id);
        if (!existing) return { message_id: Number(subId), deleted: false };
        return deleteByMember(existing, subId, user);
      }
      if (method === "POST" && subId && parts[4] === "vote") {
        if (!existing) throw new TelegramError(400, "Message not found");
        return vote(existing, requireUser(id), subId, body.option_ids);
      }
      if (method === "POST" && (!subId || subId === "album")) {
        requireUser(id);
        if (deletedBots.has(chatBot.id)) {
          throw new TelegramError(400, "Bad Request: bot not found");
        }
        const { bot_id: _bot, ...message } = body;
        const send = subId ? postAlbum : post;
        return send(messageChat(id, chatBot.id), {
          ...message,
          user_id: Number(id),
        });
      }
    }
    if (resource === "chats" && id && sub === "albums" && method === "POST") {
      return postAlbum(requireChat(id), body);
    }
    if (
      resource === "chats" &&
      id &&
      sub === "messages" &&
      subId &&
      parts[4] === "vote" &&
      method === "POST"
    ) {
      return vote(
        requireChat(id),
        requireUser(body.user_id),
        subId,
        body.option_ids,
      );
    }
    if (
      resource === "chats" &&
      id &&
      sub === "messages" &&
      subId &&
      parts[4] === "delete" &&
      method === "POST"
    ) {
      return deleteByMember(requireChat(id), subId, requireUser(body.user_id));
    }
    if (
      resource === "chats" &&
      id &&
      sub === "messages" &&
      subId &&
      parts[4] === "edit" &&
      method === "POST"
    ) {
      return editByMember(requireChat(id), subId, body);
    }
    if (
      resource === "chats" &&
      id &&
      sub === "messages" &&
      subId &&
      parts[4] === "reactions" &&
      method === "POST"
    ) {
      return reactByMember(requireChat(id), subId, body);
    }
    if (
      resource === "chats" &&
      id &&
      sub === "messages" &&
      subId &&
      parts[4] === "pin" &&
      method === "POST"
    ) {
      return pinByPerson(requireChat(id), subId, body);
    }
    if (
      resource === "chats" &&
      id &&
      sub === "messages" &&
      subId &&
      parts[4] === "callback"
    ) {
      const user = requireUser(body.user_id);
      const chat = requireChat(id);
      return pressButton(
        chat,
        user,
        chat.messages.get(Number(subId)),
        body.data,
        body.deliver_twice === true,
      );
    }
    if (
      resource === "chats" &&
      id &&
      sub === "messages" &&
      subId &&
      parts[4] === "open-url" &&
      method === "POST"
    ) {
      const chat = requireChat(id);
      return openUrlButton(
        chat,
        requireUser(body.user_id),
        chat.messages.get(Number(subId)),
        body,
      );
    }
    if (
      resource === "chats" &&
      id &&
      sub === "guest-bot-reply" &&
      method === "POST"
    ) {
      // Guest mode (Bot API 10.0): a user calls a bot that is not a member of
      // the chat, and its answer is posted in the chat as that bot, with
      // guest_bot_caller_user naming the user who called it.
      const chat = requireChat(id);
      const caller = requireUser(body.caller_user_id);
      const username = String(body.bot_username ?? "").replace(/^@/, "");
      if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(username)) {
        throw new TelegramError(400, "guest bot needs a valid bot_username");
      }
      let guestBot = [...users.values()].find(
        (user) => user.is_bot && user.username === username,
      );
      if (!guestBot) {
        guestBot = {
          id: nextUserId++,
          is_bot: true,
          first_name: username,
          username,
          photos: [],
        };
        users.set(guestBot.id, guestBot);
      }
      const text = String(body.text ?? "");
      const entities = findEntities(text);
      const message = addMessage(chat, guestBot, {
        text,
        ...(entities.length > 0 ? { entities } : {}),
        guest_bot_caller_user: userObject(caller),
      });
      await emit("message", message);
      return { message_id: message.message_id };
    }
    if (resource === "calls" && method === "GET") {
      return structuredClone({
        calls,
        rejected_requests: rejectedRequests,
        unimplemented: [...unimplemented],
      });
    }
    if (resource === "webhook" && method === "GET") return bot.webhook;
    throw new TelegramError(
      404,
      `Unknown control ${method} /${parts.join("/")}`,
    );
  }

  /**
   * The owner (or `by`) creates or renames a forum topic. Telegram posts a
   * service message for each, and a topic's id is its creation message's id.
   */
  async function topicControl(chat, method, threadId, action, body) {
    if (method === "GET" && !threadId) {
      return [...chat.topics.entries()].map(([id, topic]) => ({
        message_thread_id: id,
        name: topic.name,
      }));
    }
    const actor = requireUser(body.by ?? creatorOf(chat));
    requireNamedActor(chat, actor, "A topic change");
    const name = body.name == null ? null : String(body.name).trim();
    if (name !== null && (name === "" || name.length > 128)) {
      throw new TelegramError(400, "Bad Request: TOPIC_TITLE_EMPTY");
    }
    if (method === "POST" && !threadId) {
      if (name === null) {
        throw new TelegramError(400, "Bad Request: TOPIC_TITLE_EMPTY");
      }
      const message = addTopic(chat, actor, name);
      await emit("message", message);
      return { message_thread_id: message.message_id, name };
    }
    if (method === "POST" && threadId && action === "edit") {
      const topic = chat.topics.get(Number(threadId));
      if (!topic) throw new TelegramError(400, "Bad Request: TOPIC_ID_INVALID");
      if (name !== null) topic.name = name;
      const message = addMessage(chat, actor, {
        forum_topic_edited: { name: topic.name },
        message_thread_id: Number(threadId),
        is_topic_message: true,
      });
      await emit("message", message);
      return { message_thread_id: Number(threadId), name: topic.name };
    }
    throw new TelegramError(404, `Unknown topic control ${method}`);
  }

  /**
   * The user creates, renames or deletes a topic of their private chat with a
   * bot in threaded mode, which the bot must allow them to
   * (https://core.telegram.org/api/forum#bot-forums). A topic without a name
   * is one the user's app opened for a message written outside every topic:
   * the bot sees is_name_implicit. UNVERIFIED: its name until the bot renames
   * it; "New Chat" is what Telegram Desktop sends (Forum::reserveNewBotTopic).
   */
  async function directTopicControl(user, record, method, id, action, body) {
    const existing = privateChatOf(user.id, record.id);
    if (method === "GET" && !id) {
      return [...((existing && topicsOf(existing)) ?? [])].map(
        ([threadId, topic]) => ({
          message_thread_id: threadId,
          name: topic.name,
          ...(topic.implicit ? { is_name_implicit: true } : {}),
        }),
      );
    }
    if (method !== "POST") {
      throw new TelegramError(404, `Unknown topic control ${method}`);
    }
    if (!record.topicsEnabled) {
      throw new TelegramError(400, "The chat is not a forum");
    }
    if (!record.usersCreateTopics) {
      throw new TelegramError(403, "BOT_FORUM_CREATE_FORBIDDEN");
    }
    if (!id) {
      const implicit = body.name == null;
      const name = implicit ? "New Chat" : topicTitle(String(body.name));
      const chat = messageChat(user.id, record.id);
      const message = addTopic(chat, user, name, { implicit });
      await emit("message", message, pairRecipients(chat));
      return { message_thread_id: message.message_id, name };
    }
    const threadId = Number(id);
    const topic = existing?.topics?.get(threadId);
    if (!topic) throw new TelegramError(400, "TOPIC_ID_INVALID");
    if (action === "delete") {
      removeTopic(existing, threadId, deletionMark(user, null));
      return { message_thread_id: threadId, deleted: true };
    }
    if (action !== "edit") {
      throw new TelegramError(404, `Unknown topic control ${action}`);
    }
    const name = topicTitle(String(body.name ?? ""));
    if (name === topic.name) throw new TelegramError(400, "TOPIC_NOT_MODIFIED");
    topic.name = name;
    delete topic.implicit;
    const message = addMessage(existing, user, {
      forum_topic_edited: { name },
      message_thread_id: threadId,
      is_topic_message: true,
    });
    await emit("message", message, pairRecipients(existing));
    return { message_thread_id: threadId, name };
  }

  /**
   * A member presses an inline button: Telegram sends the bot a callback_query
   * and waits for its answer, which it hands back to the member. With
   * deliverTwice, the bot's webhook then gets the same update again, as
   * Telegram sends one again when a webhook does not confirm it: the same
   * update_id and callback query id, not a second press.
   */
  async function pressButton(chat, user, entry, data, deliverTwice = false) {
    if (!entry || entry.deleted) {
      throw new TelegramError(400, "MESSAGE_ID_INVALID");
    }
    const buttons = messageButtons(entry.message);
    if (
      !buttons.some((button) => button.callback_data === String(data ?? ""))
    ) {
      throw new TelegramError(
        400,
        "The message has no button with that callback data",
      );
    }
    const queryId = randomBytes(8).readBigUInt64BE().toString();
    // Only the bot that put the keyboard on the message hears its buttons
    // pressed: the bot that sent it, or the bot whose edit last set it.
    // UNVERIFIED: Telegram does not document which bot hears a press on a
    // keyboard a bot put on someone else's message, such as a channel post
    // edited with can_edit_messages.
    const sender = [...bots.values()].find(
      (record) => record.id === (entry.keyboardBot ?? entry.author),
    );
    // A deleted bot hears no press. UNVERIFIED: what Telegram's app then
    // shows; here the press is unanswered at once.
    if (!sender && users.get(entry.keyboardBot ?? entry.author)?.deleted) {
      return { answered: false };
    }
    const target = sender ?? bot;
    // Telegram sends an update again only to a webhook; a polling bot gets
    // one again by not confirming it with its offset.
    const requireWebhook = () => {
      if (!target.webhook?.ip_address) {
        throw new TelegramError(
          409,
          "A press delivered twice needs a webhook: a polling bot gets an update again by not confirming it",
        );
      }
    };
    if (deliverTwice) requireWebhook();
    openQueries.set(queryId, target.id);
    for (const [id, query] of recentQueries) {
      if (clock.now() - query.at > EPHEMERAL_REPLY_MS) recentQueries.delete(id);
    }
    recentQueries.set(queryId, {
      botId: target.id,
      userId: user.id,
      at: clock.now(),
    });
    waits.notify();
    const sent = emitOne(target, "callback_query", {
      id: queryId,
      from: userObject(user),
      message: entry.message,
      // An opaque global identifier of the chat, not its id: a signed
      // 64-bit number, the same for every press in the chat.
      chat_instance: createHash("sha256")
        .update(String(chat.id))
        .digest()
        .readBigInt64BE(0)
        .toString(),
      data: String(data ?? ""),
    });
    await sent.delivered;
    try {
      if (deliverTwice && sent.updateId != null) {
        requireWebhook();
        await redeliver(sentUpdates.get(updateKey(target.id, sent.updateId)));
      }
      const answer = await waits.wait(
        () => callbackAnswers.get(queryId) ?? null,
        10_000,
      );
      callbackAnswers.delete(queryId);
      return { answered: true, ...answer };
    } catch (error) {
      if (stopped || error instanceof TelegramError) throw error;
      return { answered: false };
    } finally {
      openQueries.delete(queryId);
    }
  }

  /**
   * A person opens an inline keyboard's URL button, named by its text or by
   * its index, counted row by row from 0. Telegram's app opens the URL and
   * tells no bot, so the URL comes back and nothing changes, except for a
   * link to one of this server's bots (botLink), which does what the app does
   * with it (https://core.telegram.org/api/links#bot-links):
   * - start: the person starts the bot in their private chat, and the bot
   *   gets "/start <parameter>" (only "/start" without one), as
   *   messages.startBot sends it (TDLib sendBotStartMessage). On first
   *   contact the app shows a START button and starts the bot once it is
   *   pressed; in a chat with messages it starts the bot at once (TDLib
   *   internalLinkTypeBotStart autostart). Here the person always goes on.
   * - startgroup and startchannel: the person adds the bot to the group or
   *   channel they pick (add_to_chat_id), as addBotViaLink does.
   * A link to a username that is no bot here does nothing either; UNVERIFIED
   * for a deleted bot's username, which Telegram does not document. Only an
   * ephemeral message's receiver opens its buttons; anyone else opens a
   * button as anyone presses one (pressButton). UNVERIFIED: these refusals
   * are this server's, since the app asks Telegram nothing.
   */
  async function openUrlButton(
    chat,
    user,
    entry,
    { button, add_to_chat_id: addTo },
  ) {
    if (!entry || entry.deleted) {
      throw new TelegramError(400, "MESSAGE_ID_INVALID");
    }
    const receiver = entry.message.receiver_user;
    if (receiver && receiver.id !== user.id) {
      throw new TelegramError(
        400,
        "Only the receiver of an ephemeral message sees it",
      );
    }
    const buttons = messageButtons(entry.message);
    let found;
    if (typeof button === "string") {
      found = buttons.find(
        (candidate) => richTextString(candidate.text) === button,
      );
    } else if (Number.isInteger(button) && button >= 0) {
      found = buttons[button];
    } else {
      throw new TelegramError(
        400,
        "button must be a button's text or its index",
      );
    }
    if (!found) {
      throw new TelegramError(
        400,
        `The message has no button ${typeof button === "string" ? "with that text" : "at that index"}`,
      );
    }
    if (inlineButtonAction(found) !== "url") {
      throw new TelegramError(400, "The button is not a URL button");
    }
    const url = String(found.url);
    const link = botLink(url);
    // Usernames match in any case (TDLib clean_username).
    const record =
      link &&
      [...bots.values()].find(
        (candidate) =>
          String(candidate.username ?? "").toLowerCase() ===
          link.username.toLowerCase(),
      );
    if (!record) return { url };
    if (link.kind === "start") {
      requireAccess(record, user);
      const text = link.parameter ? `/start ${link.parameter}` : "/start";
      const { message_id: messageId } = await post(
        messageChat(user.id, record.id),
        { user_id: user.id, text },
      );
      return {
        url,
        link: "start",
        bot_id: record.id,
        chat_id: user.id,
        message_id: messageId,
      };
    }
    if (addTo == null) {
      throw new TelegramError(
        400,
        `A ${link.kind} link adds the bot to a chat the person picks: give add_to_chat_id`,
      );
    }
    const target = requireChat(addTo);
    if ((target.type === "channel") !== (link.kind === "startchannel")) {
      throw new TelegramError(
        400,
        link.kind === "startchannel"
          ? "A startchannel link adds the bot to a channel"
          : "A startgroup link adds the bot to a group or supergroup",
      );
    }
    await addBotViaLink(target, record, {
      by: user.id,
      startParameter: link.parameter,
      rights: link.rights,
    });
    return { url, link: link.kind, bot_id: record.id, chat_id: target.id };
  }

  async function join(chat, { user_id: userId, invite_link: link }) {
    const user = requireUser(userId);
    const current = memberStatus(chat, userId);
    if (current.status === "kicked") {
      throw new TelegramError(400, "USER_BANNED_IN_CHANNEL");
    }
    if (isInChat(chat, userId)) {
      throw new TelegramError(400, "USER_ALREADY_PARTICIPANT");
    }
    const invite = link ? chat.inviteLinks.get(link) : null;
    if (link && (!invite || inviteExpired(chat, invite))) {
      throw new TelegramError(400, "INVITE_HASH_EXPIRED");
    }
    if (invite?.creates_join_request) {
      joinDecisions.delete(`${chat.id}:${user.id}`);
      chat.joinRequests.set(user.id, {
        invite_link: { ...invite },
        date: now(),
      });
      logJoinRequest(chat, user.id, "pending", null, invite);
      const request = {
        chat: chatObject(chat),
        from: userObject(user),
        user_chat_id: user.id,
        date: now(),
        ...(user.bio ? { bio: user.bio } : {}),
        invite_link: { ...invite },
      };
      // A guard bot in the chat gets the request as a query to answer. Only
      // bots with can_invite_users receive join requests at all.
      const guard = [...bots.values()].find(
        (record) =>
          record.joinRequestQueries &&
          isInChat(chat, record.id) &&
          receives(chat, record, "chat_join_request"),
      );
      const others = [...bots.values()].filter(
        (record) => record !== guard && isInChat(chat, record.id),
      );
      if (guard) {
        const queryId = randomBytes(8).readBigUInt64BE().toString();
        joinQueries.set(queryId, {
          chatId: chat.id,
          userId: user.id,
          botId: guard.id,
        });
        await emit(
          "chat_join_request",
          { ...request, query_id: queryId },
          { to: [guard] },
        );
      }
      await emit("chat_join_request", request, { to: others });
      return { status: "requested" };
    }
    const before = memberStatus(chat, user.id);
    admit(chat, user.id, invite?.invite_link);
    const logged = (chat.events ??= []).length;
    await emitMemberChange(chat, user.id, before, user, {
      ...(invite ? { invite_link: { ...invite } } : {}),
    });
    const service = addMessage(chat, user, {
      new_chat_members: [userObject(user)],
    });
    linkService(loggedChange(chat, logged, user.id), chat, service);
    await emit("message", service);
    return { status: "member" };
  }

  async function leave(chat, { user_id: userId }) {
    const user = requireUser(userId);
    if (!isInChat(chat, userId))
      return { status: memberStatus(chat, userId).status };
    const before = memberStatus(chat, userId);
    chat.members.set(
      user.id,
      before.status === "restricted"
        ? { ...before, is_member: false }
        : { status: "left" },
    );
    const logged = (chat.events ??= []).length;
    await emitMemberChange(chat, user.id, before, user);
    const service = addMessage(chat, user, {
      left_chat_member: userObject(user),
    });
    linkService(loggedChange(chat, logged, user.id), chat, service);
    await emit("message", service);
    return { status: "left" };
  }

  /**
   * Where a member's forwarded message came from: a user, a user who hides
   * their account (a name only), a channel post, or a post a supergroup's
   * anonymous administrator made on its behalf (MessageOriginChat, which has
   * no message id). Only a supergroup or channel posts on its own behalf:
   * TDLib refuses any other chat in a forward header ("Forward from a
   * non-channel", MessageOrigin::get_message_origin). A channel's or
   * supergroup's origin may carry the post's author_signature
   * (https://core.telegram.org/bots/api#messageorigin).
   */
  function forwardOrigin(from) {
    const date = now();
    const signature =
      from.author_signature == null || from.author_signature === ""
        ? {}
        : { author_signature: String(from.author_signature) };
    if (from.chat_id != null) {
      const source = requireChat(from.chat_id);
      if (source.type !== "channel") {
        if (source.type !== "supergroup") {
          throw new TelegramError(
            400,
            "forward_from.chat_id must be a channel or supergroup",
          );
        }
        if (from.message_id != null) {
          throw new TelegramError(
            400,
            "forward_from.message_id is for a channel post; a supergroup's origin has none",
          );
        }
        return {
          type: "chat",
          sender_chat: chatObject(source),
          ...signature,
          date,
        };
      }
      const original =
        from.message_id != null
          ? source.messages.get(Number(from.message_id))
          : null;
      return {
        type: "channel",
        chat: chatObject(source),
        message_id: Number(from.message_id ?? 1),
        ...signature,
        date: original?.message.date ?? date,
      };
    }
    if (from.author_signature != null) {
      throw new TelegramError(
        400,
        "forward_from.author_signature is for a channel or supergroup origin",
      );
    }
    if (from.user_id != null) {
      return {
        type: "user",
        sender_user: userObject(requireUser(from.user_id)),
        date,
      };
    }
    if (from.sender_name) {
      return {
        type: "hidden_user",
        sender_user_name: String(from.sender_name),
        date,
      };
    }
    throw new TelegramError(
      400,
      "forward_from needs user_id, sender_name, or a channel or supergroup chat_id",
    );
  }

  /**
   * A member posts 2 to 10 files as one album: photos and videos, or files of
   * one other kind, as "documents and audio files can be only grouped in an
   * album with messages of the same type"
   * (https://core.telegram.org/bots/api#sendmediagroup).
   */
  async function postAlbum(
    chat,
    { user_id: userId, items, message_thread_id },
  ) {
    if (!Array.isArray(items) || items.length < 2 || items.length > 10) {
      throw new TelegramError(400, "an album needs 2 to 10 items");
    }
    const kinds = new Set(items.map((item) => item?.type));
    const albumKinds = ["photo", "video", "document", "audio"];
    if ([...kinds].some((kind) => !albumKinds.includes(kind))) {
      throw new TelegramError(
        400,
        "album items are photos, videos, documents or audio files",
      );
    }
    if (kinds.size > 1 && (kinds.has("document") || kinds.has("audio"))) {
      throw new TelegramError(
        400,
        "documents and audio files share an album only with their own kind",
      );
    }
    const mediaGroupId = String(nextMediaGroupId++);
    const ids = [];
    for (const item of items) {
      const { message_id: id } = await post(
        chat,
        {
          user_id: userId,
          media: {
            type: item.type,
            base64: item.base64,
            file_name: item.file_name,
            mime_type: item.mime_type,
          },
          caption: item.caption,
          message_thread_id,
        },
        { mediaGroupId },
      );
      ids.push(id);
    }
    return { media_group_id: mediaGroupId, message_ids: ids };
  }

  /**
   * The author edits their message: the bots in the chat get edited_message
   * with the whole message and its edit_date. The text or caption is cleaned
   * and trimmed as when it was posted.
   */
  async function editByMember(
    chat,
    messageId,
    { user_id: userId, text, caption },
  ) {
    const entry = chat.messages.get(Number(messageId));
    if (!entry || entry.deleted) {
      throw new TelegramError(400, "MESSAGE_ID_INVALID");
    }
    if (entry.author !== Number(userId)) {
      throw new TelegramError(403, "MESSAGE_AUTHOR_REQUIRED");
    }
    const message = entry.message;
    const field = message.text !== undefined ? "text" : "caption";
    const value = field === "text" ? text : caption;
    if (value === undefined || value === null) {
      throw new TelegramError(400, `the edit needs ${field}`);
    }
    const fields = field === "text" ? memberText(value) : memberCaption(value);
    if ((fields[field] ?? "") === (message[field] ?? "")) {
      throw new TelegramError(400, "MESSAGE_NOT_MODIFIED");
    }
    const entityField = field === "text" ? "entities" : "caption_entities";
    for (const key of [field, entityField]) {
      if (fields[key] !== undefined) message[key] = fields[key];
      else delete message[key];
    }
    messageRewrites += 1;
    message.edit_date = now();
    entry.edit = editMark(requireUser(userId), false);
    entry.editHidden = false;
    await emit("edited_message", structuredClone(message));
    return { message_id: message.message_id, edit_date: message.edit_date };
  }

  /**
   * A person deletes a message for everyone, as Telegram's apps do through
   * TDLib's deleteMessages with revoke (MessagesManager.cpp delete_messages,
   * can_delete_message, can_delete_channel_message, can_revoke_message):
   * - a supergroup or channel: anyone with can_delete_messages (the creator
   *   too), any message but its first, the creation and upgrade service
   *   messages and a topic's creation message; others only their own
   *   message, not a service message, and in a channel only with
   *   can_post_messages. A person has no 48-hour limit, which only bots have.
   * - a basic group: their own message that is not a service message, or
   *   any message if they are an administrator or the creator.
   * - their private chat with a bot: any message, except a dice less than a
   *   day old (revoke_pm_inbox, Telegram's default).
   * A message that does not exist, or is already deleted, is skipped, as
   * TDLib skips it. Bots get no update: telegram-bot-api only drops the
   * messages from its cache on updateDeleteMessages (Client.cpp:9565).
   * TDLib deletes a message a person may not revoke only for that person,
   * which other members never see; this action refuses it instead.
   */
  async function deleteByMember(chat, messageId, user) {
    if (chat.type !== "private" && !isInChat(chat, user.id)) {
      throw new TelegramError(400, "Can't access the chat");
    }
    const entry = chat.messages.get(Number(messageId));
    if (!entry || entry.deleted) {
      return { message_id: Number(messageId), deleted: false };
    }
    const message = entry.message;
    const service = contentType(message) === null;
    const own = entry.author === user.id;
    let allowed;
    let refusal = "Message can't be deleted for everyone";
    if (chat.type === "private") {
      if (message.forum_topic_created && topicsOf(chat)) {
        // UNVERIFIED: Telegram treats a topic whose first message is deleted
        // as deleted (https://core.telegram.org/api/forum#managing-topics).
        throw new TelegramError(400, "delete the topic with deleteDirectTopic");
      }
      allowed = !(message.dice && now() - message.date < 86400);
    } else if (chat.type === "group") {
      const status = memberStatus(chat, user.id).status;
      allowed =
        (own && !service) ||
        status === "creator" ||
        status === "administrator";
    } else {
      refusal = "Message can't be deleted";
      allowed =
        message.message_id !== 1 &&
        !message.migrate_from_chat_id &&
        !message.supergroup_chat_created &&
        !message.channel_chat_created &&
        !message.forum_topic_created &&
        (hasRight(chat, user.id, "can_delete_messages") ||
          (own &&
            (chat.type === "channel"
              ? hasRight(chat, user.id, "can_post_messages")
              : !service)));
    }
    if (!allowed) throw new TelegramError(400, refusal);
    entry.deleted = true;
    entry.deletion = deletionMark(user, null);
    messageRewrites += 1;
    waits.notify();
    return { message_id: message.message_id, deleted: true };
  }

  /**
   * The person or the owner deletes messages in a business chat, which is a
   * private chat, where either side deletes any message for both
   * (can_revoke_message). The connected bot gets deleted_business_messages
   * (Client.cpp:6231, add_update_business_messages_deleted at 18784) while
   * the connection is enabled, as it gets business_message.
   */
  async function deleteInBusinessChat(connectionId, userId, messageId, body) {
    const connection = businessConnections.get(String(connectionId));
    if (!connection) {
      throw new TelegramError(404, `No business connection ${connectionId}`);
    }
    if (body.sender !== "person" && body.sender !== "owner") {
      throw new TelegramError(400, 'sender must be "person" or "owner"');
    }
    requireUser(userId);
    const entry = businessChat(connection, userId).entries.find(
      (each) => each.message.message_id === Number(messageId),
    );
    if (!entry || entry.deleted) {
      return { message_id: Number(messageId), deleted: false, update_id: null };
    }
    entry.deleted = true;
    let updateId = null;
    if (connection.isEnabled) {
      const sent = emitOne(
        requireBot(connection.botId),
        "deleted_business_messages",
        {
          business_connection_id: connection.id,
          chat: businessChatObject(userId),
          message_ids: [entry.message.message_id],
        },
      );
      updateId = sent.updateId;
      await sent.delivered;
    }
    waits.notify();
    return {
      message_id: entry.message.message_id,
      deleted: true,
      update_id: updateId,
    };
  }

  /**
   * A member sets their reaction on a message (one emoji, or none to take it
   * back). Telegram tells the chat's administrator bots through
   * message_reaction, when they asked for it in allowed_updates.
   *
   * TDLib refuses a reaction that is not available on the message with this
   * text (MessagesManager::add_message_reaction). It reads an emoji "$" or
   * "#…" as no reaction (ReactionType.cpp), so those are refused too.
   * UNVERIFIED: the available reactions are taken to be the Bot API's
   * ReactionTypeEmoji list; Telegram sends its own list, which can change.
   */
  async function reactByMember(chat, messageId, { user_id: userId, emoji }) {
    const user = requireUser(userId);
    const entry = chat.messages.get(Number(messageId));
    if (!entry || entry.deleted) {
      throw new TelegramError(400, "MESSAGE_ID_INVALID");
    }
    if (!isInChat(chat, user.id)) {
      throw new TelegramError(403, "CHAT_WRITE_FORBIDDEN");
    }
    // An anonymous administrator reacts as the supergroup, and only its
    // owner may react as the chat: for anyone else TDLib offers no reaction
    // at all (MessagesManager.cpp:20184-20192 get_message_available_reactions,
    // 20251 get_my_reaction_dialog_id, 20278 add_message_reaction).
    const asChat = isAnonymousAdmin(chat, user.id);
    if (
      (emoji && !REACTION_EMOJI.has(String(emoji))) ||
      (asChat && memberStatus(chat, user.id).status !== "creator")
    ) {
      throw new TelegramError(
        400,
        "The reaction isn't available for the message",
      );
    }
    return changeReaction(
      chat,
      entry,
      user,
      emoji ? [String(emoji)] : [],
      asChat ? chat : null,
    );
  }

  function reactionList(emojis) {
    return emojis.map((emoji) => ({ type: "emoji", emoji }));
  }

  /**
   * Sets a member's reaction, kept by who chose it. One made as a chat
   * (`actor`) reaches bots with actor_chat instead of user, as the Bot API
   * server writes a chat sender (Client.cpp:6118, json_store_message_sender
   * at 18221); entry.reactionActors keeps that chat by the member's id.
   */
  async function changeReaction(chat, entry, user, emojis, actor = null) {
    entry.reactions ??= new Map();
    const before = entry.reactions.get(user.id) ?? [];
    if (emojis.length) entry.reactions.set(user.id, emojis);
    else entry.reactions.delete(user.id);
    entry.reactionActors ??= new Map();
    if (actor && emojis.length) entry.reactionActors.set(user.id, actor.id);
    else entry.reactionActors.delete(user.id);
    await emit("message_reaction", {
      chat: chatObject(chat),
      message_id: entry.message.message_id,
      ...(actor ? { actor_chat: chatObject(actor) } : { user: userObject(user) }),
      date: now(),
      old_reaction: reactionList(before),
      new_reaction: reactionList(emojis),
    });
    return { reactions: Object.fromEntries(entry.reactions) };
  }

  async function post(
    chat,
    {
      user_id: userId,
      text,
      photo_base64: photoBase64,
      media,
      caption,
      reply_to: replyTo,
      message_thread_id: threadId,
      forward_from: forwardFrom,
      poll,
      send_as: sendAs,
      contact,
      location,
      entities,
      caption_entities: captionEntities,
      file_id: fileId,
    },
    { mediaGroupId = null } = {},
  ) {
    const user = requireUser(userId);
    requireTopic(chat, threadId);
    const replied = replyTo != null ? chat.messages.get(Number(replyTo)) : null;
    const thread =
      Number(threadId) || threadOfReply(chat, replied?.message ?? null);
    requireOpenTopic(chat, user.id, thread, (text) => {
      throw new TelegramError(406, text);
    });
    // A contact, a location or a file posted again is a message of its own.
    const given = [
      text !== undefined,
      photoBase64 != null,
      media != null,
      poll != null,
      contact != null,
      location != null,
      fileId != null,
    ].filter(Boolean).length;
    if ((contact ?? location ?? fileId) != null && given > 1) {
      throw new TelegramError(
        400,
        "a message has one kind of content: text, photo, media, file_id, poll, contact or location",
      );
    }
    const reused = fileId == null ? null : reusedFile(fileId);
    const type = photoBase64 ? "photo" : (media?.type ?? reused?.kind ?? null);
    if (poll != null && (type || text != null)) {
      throw new TelegramError(400, "a poll is sent without text or media");
    }
    if (type && type !== "photo" && !MEMBER_MEDIA[type]) {
      throw new TelegramError(
        400,
        `media type must be photo or one of ${Object.keys(MEMBER_MEDIA).join(", ")}`,
      );
    }
    // Contacts and locations need can_send_messages (TDLib
    // can_send_message_content).
    const permission =
      poll != null
        ? "can_send_polls"
        : type === "photo"
          ? "can_send_photos"
          : type
            ? MEMBER_MEDIA[type].permission
            : "can_send_messages";
    // A channel has no member permissions: only the creator and
    // administrators with can_post_messages post there. A private chat is
    // the user's own conversation with the bot.
    if (
      chat.type === "private"
        ? false
        : chat.type === "channel"
          ? !hasRight(chat, user.id, "can_post_messages")
          : !canPost(chat, userId, permission)
    ) {
      throw new TelegramError(403, "CHAT_WRITE_FORBIDDEN");
    }
    const sender = memberSender(chat, user, sendAs);
    const fields = {};
    if (reused) {
      Object.assign(fields, mediaFields(type, reused));
      if (caption && (type === "photo" || MEMBER_MEDIA[type].caption)) {
        Object.assign(fields, memberCaption(caption, captionEntities));
      }
    } else if (contact != null) {
      fields.contact = memberContact(contact);
    } else if (location != null) {
      fields.location = memberLocation(location);
    } else if (type) {
      const base64 = photoBase64 ?? media.base64 ?? "";
      if (typeof base64 !== "string") {
        throw new TelegramError(
          400,
          `${photoBase64 != null ? "photo_base64" : "media.base64"} must be a base64 string`,
        );
      }
      const bytes = Buffer.from(base64, "base64");
      const file = registerFile(bytes, type, {
        file_name: media?.file_name,
        mime_type: media?.mime_type,
        duration: media?.duration,
      });
      Object.assign(fields, mediaFields(type, file));
      if (caption && (type === "photo" || MEMBER_MEDIA[type].caption)) {
        Object.assign(fields, memberCaption(caption, captionEntities));
      }
    } else if (poll != null) {
      // Users send polls to groups, channels and a bot's private chat, but
      // not to another person's (TDLib can_send_message_content).
      fields.poll = newPoll(
        typeof poll === "object" ? poll : {},
        () => chat,
      ).poll;
    } else {
      Object.assign(fields, memberText(text, entities));
    }
    if (mediaGroupId) fields.media_group_id = mediaGroupId;
    if (forwardFrom) Object.assign(fields, forwardFields(forwardOrigin(forwardFrom)));
    // A message in a topic that answers nothing replies to the topic's
    // creation message (addMessage), which is how a bot learns its name.
    if (replied) {
      const { reply_to_message: _nested, ...original } = replied.message;
      fields.reply_to_message = original;
    }
    if (thread && topicsOf(chat)) {
      fields.message_thread_id = thread;
      fields.is_topic_message = true;
    }
    const message = addMessage(chat, user, fields, sender);
    await emit("message", message, pairRecipients(chat));
    return { message_id: message.message_id };
  }

  /**
   * The stored file a member posts again by a file_id the test read from an
   * earlier message: any bot's id for it. It keeps its file_unique_id and
   * what was said about it, as a file sent again on Telegram does; a live
   * photo's video is posted as a video (Client.cpp JsonLivePhoto). A chat
   * photo is no message's file.
   */
  function reusedFile(fileId) {
    const held = files.get(String(fileId));
    if (!held) {
      throw new TelegramError(400, "file_id names no file on this server");
    }
    if (held.file.kind === "chat_photo") {
      throw new TelegramError(
        400,
        "file_id names a chat photo, which no message carries",
      );
    }
    const view = fileView(held.file.whole ?? held.file);
    return view.kind === "live_photo" ? { ...view, kind: "video" } : view;
  }

  /** One file of an album, as the control API's request body has it. */
  function albumItem({ type, bytes, fileName, mimeType, caption }) {
    return {
      type,
      base64: Buffer.from(bytes ?? []).toString("base64"),
      ...(fileName ? { file_name: fileName } : {}),
      ...(mimeType ? { mime_type: mimeType } : {}),
      ...(caption ? { caption } : {}),
    };
  }

  /**
   * A test action's message (text, or an object with a photo, media, poll,
   * contact, location, file_id, caption, entities, reply, forward or chat to
   * send as) as the control API's request body.
   */
  function memberBody(message) {
    return typeof message === "string"
      ? { text: message }
      : {
          ...(message.text !== undefined ? { text: message.text } : {}),
          ...(message.photo
            ? {
                photo_base64: Buffer.from(message.photo).toString("base64"),
              }
            : {}),
          ...(message.media
            ? {
                media: {
                  type: message.media.type,
                  base64: Buffer.from(message.media.bytes ?? []).toString(
                    "base64",
                  ),
                  ...(message.media.fileName
                    ? { file_name: message.media.fileName }
                    : {}),
                  ...(message.media.mimeType
                    ? { mime_type: message.media.mimeType }
                    : {}),
                },
              }
            : {}),
          ...(message.forwardFrom
            ? {
                forward_from: {
                  ...(message.forwardFrom.userId != null
                    ? { user_id: message.forwardFrom.userId }
                    : {}),
                  ...(message.forwardFrom.chatId != null
                    ? { chat_id: message.forwardFrom.chatId }
                    : {}),
                  ...(message.forwardFrom.messageId != null
                    ? { message_id: message.forwardFrom.messageId }
                    : {}),
                  ...(message.forwardFrom.senderName
                    ? { sender_name: message.forwardFrom.senderName }
                    : {}),
                  ...(message.forwardFrom.authorSignature != null
                    ? {
                        author_signature: message.forwardFrom.authorSignature,
                      }
                    : {}),
                },
              }
            : {}),
          ...(message.poll ? { poll: message.poll } : {}),
          ...(message.caption ? { caption: message.caption } : {}),
          ...(message.replyTo != null ? { reply_to: message.replyTo } : {}),
          ...(message.threadId != null
            ? { message_thread_id: message.threadId }
            : {}),
          ...(message.sendAs != null ? { send_as: message.sendAs } : {}),
          ...(message.contact != null
            ? {
                contact: {
                  phone_number: message.contact.phoneNumber,
                  first_name: message.contact.firstName,
                  last_name: message.contact.lastName,
                  vcard: message.contact.vcard,
                  user_id: message.contact.userId,
                },
              }
            : {}),
          ...(message.location != null
            ? {
                location: {
                  latitude: message.location.latitude,
                  longitude: message.location.longitude,
                  horizontal_accuracy: message.location.horizontalAccuracy,
                  live_period: message.location.livePeriod,
                  heading: message.location.heading,
                  proximity_alert_radius: message.location.proximityAlertRadius,
                },
              }
            : {}),
          ...(message.entities != null ? { entities: message.entities } : {}),
          ...(message.captionEntities != null
            ? { caption_entities: message.captionEntities }
            : {}),
          ...(message.fileId != null ? { file_id: message.fileId } : {}),
        };
  }

  /**
   * Who a poll_answer names as the voter. An anonymous administrator or owner
   * votes as the group: "voter_chat ... The chat that changed the answer to
   * the poll, if the voter is anonymous"
   * (https://core.telegram.org/bots/api#pollanswer). For a chat the Bot API
   * server also writes the Channel bot as user, for older bots (Client.cpp
   * JsonPollAnswer, json_store_message_sender with channel_bot_user_id).
   */
  function voterFields(chat, user) {
    return isAnonymousAdmin(chat, user.id)
      ? { user: { ...CHANNEL_BOT }, voter_chat: chatObject(chat) }
      : { user: userObject(user) };
  }

  /**
   * A person's vote in a poll from the Telegram app, checked as TDLib checks
   * it (MessagesManager::get_message_poll_id, then
   * PollManager::set_poll_answer, with their error texts). An empty choice
   * retracts the vote. The bot that sent the poll gets its new state as a poll
   * update and, unless the poll is anonymous, the vote as poll_answer
   * (https://core.telegram.org/bots/api#update: bots get votes only in the
   * polls they sent). UNVERIFIED: the order of those two updates, and that a
   * vote which changes nothing sends neither.
   */
  async function vote(chat, user, messageId, optionIds) {
    const entry = chat.messages.get(Number(messageId));
    if (!entry || entry.deleted) {
      throw new TelegramError(400, "Message not found");
    }
    const poll = entry.message.poll;
    if (!poll) throw new TelegramError(400, "Message is not a poll");
    if (
      chat.type === "private" ? chat.id !== user.id : !isInChat(chat, user.id)
    ) {
      throw new TelegramError(400, "Can't access the chat");
    }
    if (
      !Array.isArray(optionIds) ||
      !optionIds.every((id) => Number.isInteger(id))
    ) {
      throw new TelegramError(
        400,
        "option_ids must be a list of option indexes",
      );
    }
    // td::unique: sorted, each option once.
    const ids = [...new Set(optionIds)].sort((left, right) => left - right);
    if (poll.is_closed) {
      throw new TelegramError(400, "Can't answer closed poll");
    }
    if (!poll.allows_multiple_answers && ids.length > 1) {
      throw new TelegramError(
        400,
        "Can't choose more than 1 option in the poll",
      );
    }
    if (!poll.allows_revoting && ids.length === 0) {
      throw new TelegramError(400, "Can't retract vote in the poll");
    }
    if (ids.some((id) => id < 0 || id >= poll.options.length)) {
      throw new TelegramError(400, "Invalid option identifier specified");
    }
    entry.votes ??= {};
    const before = entry.votes[user.id] ?? [];
    if (before.length && !poll.allows_revoting) {
      throw new TelegramError(400, "Can't revote in a quiz");
    }
    if (before.join() === ids.join()) return structuredClone(poll);
    for (const id of before) poll.options[id].voter_count -= 1;
    for (const id of ids) poll.options[id].voter_count += 1;
    if (ids.length) entry.votes[user.id] = ids;
    else delete entry.votes[user.id];
    poll.total_voter_count = Object.keys(entry.votes).length;
    appliedCheckpoint();
    const sender = [...bots.values()].find(
      (record) => record.id === entry.author,
    );
    if (sender) {
      // Only a message's poll carries its description and media.
      const { description: _description, media: _media, ...state } = poll;
      await Promise.all([
        poll.is_anonymous
          ? null
          : emit(
              "poll_answer",
              {
                poll_id: poll.id,
                ...voterFields(chat, user),
                option_ids: ids,
                option_persistent_ids: ids.map(
                  (id) => poll.options[id].persistent_id,
                ),
              },
              { to: [sender] },
            ),
        emit("poll", structuredClone(state), { to: [sender] }),
      ]);
    }
    waits.notify();
    return structuredClone(poll);
  }

  /**
   * A new poll from sendPoll's parameters, or from a member's poll in the same
   * shape, with its chat. The question, the options and a quiz's explanation
   * are cleaned and trimmed as message text is (Client.cpp
   * process_send_poll_query, then TDLib's get_formatted_text in
   * MessageContent.cpp and PollOption.cpp), and the limits apply to what is
   * left. `chatFor` finds the chat where the Bot API server does, after the
   * poll type and before the question.
   */
  function newPoll(p, chatFor) {
    const question = formatOrFail(String(p.question ?? "")).text;
    const texts = jsonList(
      p.options === undefined ? "" : p.options,
      "options",
      "InputPollOption",
      pollOptionText,
    ).map((text) => formatText(text).text);
    const type = String(p.type ?? "");
    const quiz = type === "quiz";
    const explanation = quiz
      ? formatOrFail(
          String(p.explanation ?? ""),
          p.explanation_parse_mode,
          p.explanation_entities,
        )
      : null;
    const correct = quiz ? correctOptionIds(p) : [];
    if (!quiz && type !== "" && type !== "regular") {
      throw new TelegramError(
        400,
        "Bad Request: unsupported poll type specified",
      );
    }
    const chat = chatFor();
    if (isEmptyText(question)) {
      throw new TelegramError(400, "Bad Request: text must be non-empty");
    }
    if ([...question].length > 300) {
      throw new TelegramError(
        400,
        "Bad Request: poll question length must not exceed 300",
      );
    }
    if (texts.length === 0) {
      throw new TelegramError(
        400,
        "Bad Request: poll must have at least one answer option",
      );
    }
    if (texts.length > 12) {
      throw new TelegramError(
        400,
        "Bad Request: poll can't have more than 12 options",
      );
    }
    for (const text of texts) {
      if (isEmptyText(text)) {
        throw new TelegramError(400, "Bad Request: text must be non-empty");
      }
      if ([...text].length > 100) {
        throw new TelegramError(
          400,
          "Bad Request: poll options length must not exceed 100",
        );
      }
    }
    if (quiz && correct.length === 0) {
      throw new TelegramError(
        400,
        "Bad Request: correct quiz option list must be non-empty",
      );
    }
    if (correct.some((id, index) => index > 0 && id <= correct[index - 1])) {
      throw new TelegramError(
        400,
        "Bad Request: correct quiz option list must be increasing",
      );
    }
    if (correct.some((id) => id < 0 || id >= texts.length)) {
      throw new TelegramError(400, "Bad Request: wrong quiz correct_option_id");
    }
    const membersOnly = isTrue(p.members_only);
    // TDLib's can_send_message_content: a channel takes anonymous polls only.
    if (
      chat.type === "channel" &&
      !(p.is_anonymous === undefined || isTrue(p.is_anonymous))
    ) {
      throw new TelegramError(
        400,
        "Bad Request: non-anonymous polls can't be sent to channel chats",
      );
    }
    if (membersOnly && chat.type !== "channel") {
      throw new TelegramError(
        400,
        "Bad Request: poll voters can be restricted only in channel chats",
      );
    }
    nextPollId += 1n;
    return {
      chat,
      poll: {
        id: String(nextPollId),
        question,
        // persistent_id is the option's data. Telegram does not document
        // its form; TDLib, when it chose it for a new poll, counted from "0".
        options: texts.map((text, index) => ({
          persistent_id: String.fromCharCode(48 + index),
          text,
          voter_count: 0,
        })),
        total_voter_count: 0,
        is_closed: isTrue(p.is_closed),
        is_anonymous: p.is_anonymous === undefined || isTrue(p.is_anonymous),
        allows_multiple_answers: isTrue(p.allows_multiple_answers),
        allows_revoting:
          p.allows_revoting === undefined ? !quiz : isTrue(p.allows_revoting),
        members_only: membersOnly,
        type: quiz ? "quiz" : "regular",
        // The Bot API server still adds the single correct option as the
        // older correct_option_id.
        ...(correct.length === 1 ? { correct_option_id: correct[0] } : {}),
        ...(quiz ? { correct_option_ids: correct } : {}),
        ...(explanation?.text
          ? {
              explanation: explanation.text,
              explanation_entities: explanation.entities,
            }
          : {}),
        ...(p.description ? { description: String(p.description) } : {}),
      },
    };
  }

  // ── HTTP ───────────────────────────────────────────────────────────────
  // ── Telegram Login (OpenID Connect) ────────────────────────────────────
  // The code flow at oauth.telegram.org, as documented at
  // https://core.telegram.org/bots/telegram-login and in its discovery
  // document, https://oauth.telegram.org/.well-known/openid-configuration.
  const LOGIN_ISSUER = "https://oauth.telegram.org";
  // UNVERIFIED: how long Telegram keeps an unused code; OAuth recommends a
  // short life (RFC 6749 §4.1.2).
  const LOGIN_CODE_TTL_MS = 60_000;
  // The documented token response says "expires_in": 3600.
  const LOGIN_TOKEN_TTL_S = 3600;
  let loginKey;
  function requireLoginKey() {
    return (loginKey ??= generateKeyPairSync("rsa", { modulusLength: 2048 }));
  }
  const loginKid = randomBytes(8).toString("hex");
  const loginCodes = new Map();
  // `sub` is an opaque id, not the Telegram id (the documented example has a
  // different sub and id); it is stable for a user ("public" subject type).
  const subjectSalt = randomBytes(16);

  function loginSubject(userId) {
    const digest = createHash("sha256")
      .update(subjectSalt)
      .update(String(userId))
      .digest();
    return (digest.readBigUInt64BE(0) % 10n ** 19n).toString();
  }

  function base64url(value) {
    return Buffer.from(value).toString("base64url");
  }

  function signIdToken(claims) {
    const header = { alg: "RS256", typ: "JWT", kid: loginKid };
    const input = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`;
    const signature = sign(
      "sha256",
      Buffer.from(input),
      requireLoginKey().privateKey,
    );
    return `${input}.${signature.toString("base64url")}`;
  }

  function discoveryDocument() {
    return {
      issuer: LOGIN_ISSUER,
      authorization_endpoint: `${origin}/auth`,
      token_endpoint: `${origin}/token`,
      jwks_uri: `${origin}/.well-known/jwks.json`,
      response_types_supported: ["code"],
      token_endpoint_auth_methods_supported: [
        "client_secret_basic",
        "client_secret_post",
      ],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      scopes_supported: ["openid", "phone", "profile", "telegram:bot_access"],
      claims_supported: [
        "aud",
        "preferred_username",
        "phone_number",
        "exp",
        "iat",
        "iss",
        "name",
        "picture",
        "sub",
      ],
      code_challenge_methods_supported: ["plain", "S256"],
      grant_types_supported: ["authorization_code"],
    };
  }

  function jwks() {
    return {
      keys: [
        {
          ...requireLoginKey().publicKey.export({ format: "jwk" }),
          alg: "RS256",
          use: "sig",
          kid: loginKid,
        },
      ],
    };
  }

  function loginRedirect(redirectUri, params) {
    const url = new URL(redirectUri);
    for (const [key, value] of Object.entries(params)) {
      if (value != null) url.searchParams.set(key, value);
    }
    return url.toString();
  }

  /**
   * A /auth request, checked. The docs make openid required and PKCE
   * recommended; the discovery document lists "plain" and "S256".
   */
  function loginRequest(query) {
    const clientId = String(query.get("client_id") ?? "");
    const record = [...bots.values()].find(
      (entry) => String(entry.id) === clientId,
    );
    if (!record) return { error: "unknown client_id" };
    const redirectUri = query.get("redirect_uri") ?? "";
    try {
      new URL(redirectUri);
    } catch {
      return { error: "redirect_uri must be an absolute URL" };
    }
    if (query.get("response_type") !== "code") {
      return { error: 'response_type must be "code"' };
    }
    const scopes = String(query.get("scope") ?? "")
      .split(/\s+/)
      .filter(Boolean);
    if (!scopes.includes("openid")) {
      return { error: 'scope must include "openid"' };
    }
    const challenge = query.get("code_challenge");
    const method =
      query.get("code_challenge_method") ?? (challenge ? "plain" : null);
    if (challenge && method !== "S256" && method !== "plain") {
      return { error: 'code_challenge_method must be "S256" or "plain"' };
    }
    if (!challenge && query.get("code_challenge_method")) {
      return { error: "code_challenge_method without code_challenge" };
    }
    return {
      bot: record,
      redirectUri,
      scopes,
      state: query.get("state"),
      nonce: query.get("nonce"),
      challenge,
      method,
    };
  }

  /** The user allows the login: a one-time code goes back to redirect_uri. */
  function approveLogin(request, user) {
    if (user.is_bot) throw new TelegramError(400, "a bot cannot log in");
    const code = randomBytes(24).toString("base64url");
    loginCodes.set(code, {
      ...request,
      userId: user.id,
      expiresAt: clock.now() + LOGIN_CODE_TTL_MS,
      used: false,
    });
    return loginRedirect(request.redirectUri, { code, state: request.state });
  }

  function escapeHtml(value) {
    return String(value).replace(
      /[&<>"']/g,
      (character) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[character],
    );
  }

  /** The login page: one button per fake user, and Cancel. */
  function loginPage(url, request) {
    const action = escapeHtml(`/auth${url.search}`);
    const people = [...users.values()].filter((user) => !user.is_bot);
    const buttons = people
      .map(
        (user) =>
          `<form method="post" action="${action}"><input type="hidden" name="user_id" value="${user.id}"><button>Log in as ${escapeHtml(
            [user.first_name, user.last_name].filter(Boolean).join(" "),
          )}</button></form>`,
      )
      .join("\n");
    return `<!doctype html><html><head><meta charset="utf-8"><title>Log in to ${escapeHtml(
      request.bot.first_name,
    )}</title></head><body><h1>Log in to ${escapeHtml(request.bot.first_name)}</h1>
${buttons}
<form method="post" action="${action}"><input type="hidden" name="cancel" value="1"><button>Cancel</button></form>
</body></html>`;
  }

  function sendOAuthError(response, status, error, description, headers = {}) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...headers,
    });
    response.end(JSON.stringify({ error, error_description: description }));
  }

  /**
   * POST /token: the code for an ID token, with the client authenticated by
   * HTTP Basic as the docs show (client_secret_post is listed too), and the
   * PKCE verifier checked against the challenge (RFC 7636).
   */
  function exchangeCode(request, body, response) {
    const form = new URLSearchParams(body.toString("utf8"));
    let clientId = form.get("client_id");
    let secret = form.get("client_secret");
    const basic = String(request.headers.authorization ?? "").match(
      /^Basic\s+(.+)$/i,
    );
    if (basic) {
      const decoded = Buffer.from(basic[1], "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      clientId = decodeURIComponent(decoded.slice(0, colon));
      secret = decodeURIComponent(decoded.slice(colon + 1));
    }
    const record = [...bots.values()].find(
      (entry) => String(entry.id) === String(clientId ?? ""),
    );
    const expected = Buffer.from(record?.loginClientSecret ?? "");
    const given = Buffer.from(String(secret ?? ""));
    if (
      !record ||
      expected.length !== given.length ||
      !timingSafeEqual(expected, given)
    ) {
      sendOAuthError(
        response,
        401,
        "invalid_client",
        "Client authentication failed",
        {
          "WWW-Authenticate": 'Basic realm="oauth.telegram.org"',
        },
      );
      return;
    }
    if (form.get("grant_type") !== "authorization_code") {
      sendOAuthError(
        response,
        400,
        "unsupported_grant_type",
        'grant_type must be "authorization_code"',
      );
      return;
    }
    const code = loginCodes.get(String(form.get("code") ?? ""));
    const invalid = (description) =>
      sendOAuthError(response, 400, "invalid_grant", description);
    if (!code || code.bot.id !== record.id) return invalid("Unknown code");
    if (code.used) return invalid("The code was already used");
    code.used = true;
    if (clock.now() > code.expiresAt) return invalid("The code has expired");
    if (form.get("redirect_uri") !== code.redirectUri) {
      return invalid("redirect_uri does not match the authorization request");
    }
    if (code.challenge) {
      const verifier = String(form.get("code_verifier") ?? "");
      const derived =
        code.method === "S256"
          ? createHash("sha256").update(verifier).digest("base64url")
          : verifier;
      if (!verifier || derived !== code.challenge) {
        return invalid("code_verifier does not match the code_challenge");
      }
    }
    const user = requireUser(code.userId);
    const issuedAt = Math.floor(clock.now() / 1000);
    const claims = {
      iss: LOGIN_ISSUER,
      aud: String(record.id),
      sub: loginSubject(user.id),
      iat: issuedAt,
      exp: issuedAt + LOGIN_TOKEN_TTL_S,
      ...(code.nonce ? { nonce: code.nonce } : {}),
    };
    // The profile scope adds the user's id, name, username and photo.
    if (code.scopes.includes("profile")) {
      Object.assign(claims, {
        id: user.id,
        name: [user.first_name, user.last_name].filter(Boolean).join(" "),
        given_name: user.first_name,
        ...(user.last_name ? { family_name: user.last_name } : {}),
        ...(user.username ? { preferred_username: user.username } : {}),
        ...(user.photos?.length
          ? { picture: `${origin}/userpic/${user.id}.jpg` }
          : {}),
      });
    }
    // telegram:bot_access "allows your bot to send direct messages to the
    // user after login".
    if (code.scopes.includes("telegram:bot_access")) {
      messageChat(user.id, record.id);
    }
    response.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    });
    response.end(
      JSON.stringify({
        access_token: randomBytes(24).toString("base64url"),
        token_type: "Bearer",
        expires_in: LOGIN_TOKEN_TTL_S,
        id_token: signIdToken(claims),
      }),
    );
  }

  /** The login routes, at oauth.telegram.org's paths; false when not one. */
  function serveLogin(request, url, body, response) {
    const path = url.pathname;
    if (
      path === "/.well-known/openid-configuration" &&
      request.method === "GET"
    ) {
      send(response, 200, discoveryDocument());
      return true;
    }
    if (path === "/.well-known/jwks.json" && request.method === "GET") {
      send(response, 200, jwks());
      return true;
    }
    if (path === "/token" && request.method === "POST") {
      exchangeCode(request, body, response);
      return true;
    }
    const picture = path.match(/^\/userpic\/(\d+)\.jpg$/);
    if (picture && request.method === "GET") {
      const held = files.get(
        users.get(Number(picture[1]))?.photos?.[0]?.file_id,
      );
      if (!held) {
        response.writeHead(404).end();
        return true;
      }
      response.writeHead(200, { "Content-Type": "image/jpeg" });
      response.end(held.file.data);
      return true;
    }
    if (path !== "/auth" || !["GET", "POST"].includes(request.method)) {
      return false;
    }
    const loginQuery = loginRequest(url.searchParams);
    if (loginQuery.error) {
      // An unverified client or redirect_uri is never redirected to
      // (RFC 6749 §4.1.2.1); the page reports the problem instead.
      response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(`Login refused: ${loginQuery.error}`);
      return true;
    }
    if (request.method === "GET") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(loginPage(url, loginQuery));
      return true;
    }
    const form = new URLSearchParams(body.toString("utf8"));
    let location;
    if (form.get("cancel")) {
      location = loginRedirect(loginQuery.redirectUri, {
        error: "access_denied",
        state: loginQuery.state,
      });
    } else {
      const user = users.get(Number(form.get("user_id")));
      if (!user || user.is_bot) {
        response.writeHead(400, {
          "Content-Type": "text/plain; charset=utf-8",
        });
        response.end("Login refused: unknown user");
        return true;
      }
      location = approveLogin(loginQuery, user);
    }
    response.writeHead(302, { Location: location });
    response.end();
    return true;
  }

  function send(response, status, payload, headers = {}) {
    sendJson(response, status, JSON.stringify(payload), headers);
  }

  function sendJson(response, status, json, headers = {}) {
    response.writeHead(status, {
      "Content-Type": "application/json",
      ...headers,
    });
    response.end(json);
  }

  /**
   * A successful call's answer, written as JSON.stringify writes
   * { ok: true, result, description }, around the result's JSON text.
   */
  function okJson(resultJson, description) {
    let json = '{"ok":true';
    if (resultJson !== undefined) json += `,"result":${resultJson}`;
    if (description !== undefined) {
      json += `,"description":${JSON.stringify(description)}`;
    }
    return `${json}}`;
  }

  const server = http.createServer(async (request, response) => {
    // The viewer's pages, data and event stream are no work of the server's:
    // they block no snapshot and count in no wait.
    if (viewer && /^\/_fake\/ui(?:[/?]|$)/.test(request.url)) {
      viewer.handle(request, response);
      return;
    }
    let closed;
    const closure = new Promise((resolve) => {
      closed = resolve;
    });
    responseClosures.add(closure);
    response.once("close", () => {
      responseClosures.delete(closure);
      closed();
    });
    const receivedAt = clock.now();
    const management =
      /^\/_fake\/(wait|snapshots|restore|clock|deliveries)(\/|$)/.test(
        request.url,
      );
    if (!management) {
      activeHttp += 1;
      response.once("close", () => {
        activeHttp -= 1;
        waits.notify();
      });
    }
    try {
      const url = new URL(request.url, "http://localhost");
      const body = await readBody(request);
      if (url.pathname.startsWith("/_fake/")) {
        const parts = url.pathname
          .slice("/_fake/".length)
          .split("/")
          .filter(Boolean);
        try {
          const payload = body.length ? parseJsonObject(body) : {};
          send(
            response,
            200,
            await control(
              request.method,
              parts,
              payload,
              Object.fromEntries(url.searchParams),
            ),
          );
        } catch (error) {
          if (!(error instanceof TelegramError)) throw error;
          send(response, error.code, { error: error.message });
        }
        return;
      }
      const ownerCall = url.pathname.match(/^\/_owner\/([^/]+)\/([A-Za-z]+)$/);
      if (ownerCall && request.method === "POST") {
        const args = body.length ? parseJsonObject(body) : {};
        let answer;
        activeOwners += 1;
        try {
          answer = await ownerModel.rpc(
            decodeURIComponent(ownerCall[1]),
            ownerCall[2],
            args,
          );
        } finally {
          activeOwners -= 1;
          waits.notify();
        }
        // A dropped response: the call ran, and the connection closes unanswered.
        if (answer.drop) {
          request.socket.destroy();
          return;
        }
        send(response, answer.status, answer.body);
        return;
      }
      if (serveLogin(request, url, body, response)) return;
      // A file_path names the bot's own file_id, so it works with that bot's
      // token alone.
      const download = url.pathname.match(/^\/file\/bot([^/]+)\/(.+)$/);
      if (download) {
        const fileId = download[2].replace(/^[^/]*\/|\.[^.]*$/g, "");
        const held = files.get(fileId);
        if (
          !held ||
          held.botId !== bots.get(download[1])?.id ||
          filePath(held.file, fileId) !== download[2]
        ) {
          response.writeHead(404).end();
          return;
        }
        response.writeHead(200, {
          "Content-Type": PHOTO_KINDS.has(held.file.kind)
            ? "image/jpeg"
            : "application/octet-stream",
        });
        response.end(held.file.data);
        return;
      }
      const call = url.pathname.match(/^\/bot([^/]+)\/([A-Za-z]+)$/);
      if (!call) {
        send(response, 404, {
          ok: false,
          error_code: 404,
          description: "Not Found",
        });
        return;
      }
      const caller = bots.get(call[1]);
      if (!caller) {
        lastCallAt.set(Number(call[1].split(":")[0]) || 0, Date.now());
        recordCall(
          {
            method: call[2],
            bot_id: Number(call[1].split(":")[0]) || 0,
            params: {},
            at: receivedAt,
            applied: false,
            outcome: "rejected",
            status: 401,
            failed: 401,
            description: "Unauthorized",
          },
          response,
          rejectedRequests,
        );
        send(response, 401, {
          ok: false,
          error_code: 401,
          description: "Unauthorized",
        });
        return;
      }
      const method = call[2];
      let params;
      try {
        params = await readRequestParams(request, body);
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        lastCallAt.set(caller.id, Date.now());
        recordCall(
          {
            method,
            bot_id: caller.id,
            params: { raw_body: body.toString("utf8") },
            at: receivedAt,
            applied: false,
            outcome: "rejected",
            status: error.code,
            failed: error.code,
          },
          response,
          rejectedRequests,
        );
        // Telegram's HTTP reader answers a body it cannot read with the bare
        // status and closes the connection (td::HttpConnectionBase).
        response.writeHead(error.code, { Connection: "close" }).end();
        return;
      }
      // Bot API method names are case-insensitive.
      const handler = methodsByLowerName.get(method.toLowerCase());
      const faultTrace = {};
      const failure = takeFailure(method, caller, params, faultTrace);
      const receipt = {
        seq: calls.length + 1,
        method,
        bot_id: caller.id,
        params: summarize(params),
        at: receivedAt,
        applied: false,
        outcome: "pending",
        ...faultTrace,
        ...(failure
          ? {
              fault_id: failure.id,
              attempt: failure.matched,
              delay_ms: failure.delay_ms,
            }
          : {}),
      };
      // A call is in progress until its response closes: through injected
      // delays, flood control holds and drops. A long poll is not.
      if (method.toLowerCase() !== "getupdates") {
        callsInProgress.set(
          caller.id,
          (callsInProgress.get(caller.id) ?? 0) + 1,
        );
        lastCallAt.set(caller.id, Date.now());
        response.once("close", () => {
          callsInProgress.set(caller.id, callsInProgress.get(caller.id) - 1);
          lastCallAt.set(caller.id, Date.now());
          waits.notify();
        });
      }
      recordCall(receipt, response);
      const gone = new AbortController();
      response.once("close", () => {
        if (!response.writableFinished) gone.abort();
      });
      clientGone.set(receipt, gone.signal);
      if (failure && !failure.drop_after_apply && !failure.delay_only) {
        Object.assign(receipt, {
          failed: failure.error_code,
          status: failure.error_code,
          outcome: "rejected",
          description: failure.description,
          completed_at: clock.now(),
        });
        waits.notify();
        if (failure.delay_ms) await delayResponse(failure.delay_ms);
        send(
          response,
          failure.error_code,
          {
            ok: false,
            error_code: failure.error_code,
            description: failure.description,
            ...(failure.retry_after != null
              ? { parameters: { retry_after: failure.retry_after } }
              : {}),
          },
          // HttpConnection::send_response adds Retry-After to every 429.
          failure.error_code === 429
            ? { "Retry-After": String(failure.retry_after) }
            : {},
        );
        return;
      }
      if (!handler) {
        const answerTrue =
          unimplementedMode === "ok" && TRUE_METHODS.has(method.toLowerCase());
        Object.assign(receipt, {
          outcome: answerTrue ? "unimplemented_ok" : "rejected",
          status: answerTrue ? 200 : 404,
          ...(answerTrue ? {} : { description: "Not Found: method not found" }),
          completed_at: clock.now(),
        });
        if (!answerTrue) receipt.failed = 404;
        reportUnimplemented(method);
        if (answerTrue) {
          send(response, 200, { ok: true, result: true });
        } else {
          // Telegram's answer to a method it does not know; which methods this
          // server lacks is reported by GET /_fake/calls and the log.
          send(response, 404, {
            ok: false,
            error_code: 404,
            description: "Not Found: method not found",
          });
        }
        return;
      }
      try {
        const result = await execution.run(receipt, () =>
          handler(params, caller),
        );
        // Uninstrumented handlers and successful reads/no-ops retain their
        // completion checkpoint; message/membership helpers checkpoint earlier.
        Object.assign(receipt, {
          applied: true,
          status: 200,
          ...(result instanceof Described
            ? { description: result.description }
            : {}),
          completed_at: clock.now(),
          outcome:
            failure?.drop_after_apply ||
            receipt.timeline.some((e) => e.stage === "response_lost")
              ? "response_lost"
              : failure?.delay_ms
                ? "delayed"
                : "succeeded",
        });
        if (receipt.outcome === "response_lost") receipt.dropped = true;
        appliedCheckpoint(receipt);
        stage(receipt, "handler_completed");
        // The call took effect, but its answer is lost on the way back.
        if (failure?.drop_after_apply) {
          receipt.dropped = true;
          stage(receipt, "response_lost");
          request.socket.destroy();
          return;
        }
        if (failure?.delay_ms) await delayResponse(failure.delay_ms);
        const described = result instanceof Described;
        sendJson(
          response,
          200,
          okJson(
            seenBy(caller, described ? result.result : result),
            described ? result.description : undefined,
          ),
        );
      } catch (error) {
        Object.assign(receipt, {
          applied: receipt.applied,
          outcome: receipt.applied ? "failed_after_apply" : "rejected",
          failed: error instanceof TelegramError ? error.code : 500,
          status: error instanceof TelegramError ? error.code : 500,
          description:
            error instanceof TelegramError
              ? error.message
              : "Internal Server Error",
          completed_at: clock.now(),
        });
        if (!(error instanceof TelegramError)) throw error;
        // The Bot API server repeats retry_after in a Retry-After header
        // (telegram-bot-api HttpConnection.cpp).
        if (error.parameters?.retry_after) {
          response.setHeader(
            "Retry-After",
            String(error.parameters.retry_after),
          );
        }
        send(response, error.code, {
          ok: false,
          error_code: error.code,
          description: error.message,
          ...(error.parameters ? { parameters: error.parameters } : {}),
        });
      }
    } catch (error) {
      // A failure of this server itself: Telegram's bare 500, with the cause
      // only in the log.
      log(`internal error: ${error.stack ?? error.message}`);
      send(response, 500, {
        ok: false,
        error_code: 500,
        description: "Internal Server Error",
      });
    }
  });

  function delayResponse(ms) {
    const abort = new AbortController();
    inFlight.add(abort);
    return new Promise((resolve) => {
      const finish = () => {
        cancel();
        inFlight.delete(abort);
        abort.signal.removeEventListener("abort", finish);
        resolve();
        waits.notify();
      };
      const cancel = clock.schedule(finish, ms);
      abort.signal.addEventListener("abort", finish, { once: true });
    });
  }

  function recordCall(receipt, response, journal = calls) {
    const target = Number(
      targetUser(receipt.method, receipt.params, receipt.bot_id),
    );
    if (Number.isSafeInteger(target)) receipt.target_user_id = target;
    receipt.seq = journal.length + 1;
    receipt.request_id = `${instanceId}:${epoch}:${++requestSequence}`;
    receipt.timeline = [{ stage: "received", at: receipt.at }];
    const socket = response.socket;
    function lost() {
      if (receipt.applied) {
        receipt.outcome = "response_lost";
        receipt.dropped = true;
      }
      receipt.completed_at = clock.now();
      if (!receipt.timeline.some((e) => e.stage === "response_lost"))
        stage(receipt, "response_lost");
    }
    response.once("finish", () => {
      if (socket.destroyed) lost();
      else {
        receipt.completed_at = clock.now();
        stage(receipt, "response_sent");
      }
    });
    response.once("close", () => {
      if (
        !response.writableFinished ||
        (socket.destroyed &&
          !receipt.timeline.some((e) => e.stage === "response_sent"))
      )
        lost();
    });
    journal.push(receipt);
    indexCall(receipt, journal === calls ? callIndex : rejectedRequestIndex);
    waits.notify();
  }

  function appliedCheckpoint(receipt = execution.getStore()) {
    if (
      !receipt ||
      receipt.timeline.some((event) => event.stage === "state_applied")
    )
      return;
    receipt.applied = true;
    stage(receipt, "validated");
    stage(receipt, "state_applied");
  }

  function indexCall(receipt, index) {
    const key = `${receipt.bot_id}:${receipt.method.toLowerCase()}`;
    let bucket = index.get(key);
    if (!bucket) index.set(key, (bucket = []));
    bucket.push(receipt);
  }

  function stage(receipt, name) {
    receipt.timeline.push({ stage: name, at: clock.now() });
    waits.notify();
  }

  /** The user a call by the bot `botId` is about (receipt.target_user_id). */
  function targetUser(method, params, botId) {
    const chat =
      method.toLowerCase() === "deletemessage"
        ? (chats.get(Number(params.chat_id)) ??
          privateChatOf(params.chat_id, botId))
        : null;
    return (
      params.user_id ??
      params.receiver_user_id ??
      params.ephemeral_message_parameters?.receiver_user_id ??
      chat?.messages.get(storedMessageId(chat, params.message_id, botId))
        ?.author
    );
  }

  /**
   * The messages a call by the bot `botId` names (message_id and
   * message_ids, in the chat a forward or copy reads from), as test controls
   * name them: in a basic group by the chat's own ids (null for an id the
   * bot does not know), elsewhere as the call gave them.
   */
  function namedMessageIds(method, params, botId) {
    const ids = [
      params.message_id,
      ...(Array.isArray(params.message_ids) ? params.message_ids : []),
    ].filter((id) => id != null);
    const source = /^(forward|copy)message$/i.test(method)
      ? params.from_chat_id
      : params.chat_id;
    const chat = chats.get(Number(source));
    return chat?.type === "group"
      ? ids.map((id) => storedMessageId(chat, id, botId))
      : ids;
  }

  function takeFailure(method, caller, params, trace) {
    const index = failures.findIndex(
      (rule) =>
        rule.method.toLowerCase() === method.toLowerCase() &&
        (rule.chat_id === null || rule.chat_id === String(params.chat_id)) &&
        (rule.bot_id === null || rule.bot_id === caller.id) &&
        (rule.user_id === null ||
          rule.user_id === String(targetUser(method, params, caller.id))) &&
        (rule.message_id === null ||
          namedMessageIds(method, params, caller.id).some(
            (id) => String(id) === rule.message_id,
          )),
    );
    if (index < 0) return null;
    const rule = failures[index];
    rule.matched += 1;
    Object.assign(trace, {
      fault_id: rule.id,
      attempt: rule.matched,
      fault_injected: rule.matched >= rule.attempt,
    });
    if (rule.matched < rule.attempt) return null;
    rule.remaining -= 1;
    if (rule.remaining <= 0) failures.splice(index, 1);
    return rule;
  }

  function summarize(params) {
    const out = {};
    for (const [key, value] of Object.entries(params)) {
      out[key] = Buffer.isBuffer(value)
        ? `<${value.length} bytes>`
        : structuredClone(value);
    }
    return out;
  }

  // Loaded only with the viewer on, and before listening, so the viewer is
  // there for the first request.
  const viewerModule = ui === true ? await import("./ui/server.js") : null;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const address = server.address();
  const origin = `http://${host.includes(":") ? `[${host}]` : host}:${address.port}`;
  // The viewer's address: loopback, also when the server listens on every
  // address.
  const viewerUrl = viewerModule
    ? `http://${
        address.family === "IPv6" || address.family === 6
          ? address.address === "::"
            ? "127.0.0.1"
            : `[${address.address}]`
          : address.address === "0.0.0.0"
            ? "127.0.0.1"
            : address.address
      }:${address.port}/_fake/ui`
    : null;
  // What the viewer reads, as plain accessors: it never writes, and never
  // sees a token.
  const uiModel = {
    instance: () => instanceId,
    epoch: () => epoch,
    version: () => uiVersion,
    cursor: () => nextSeq,
    clock: () => clock.state(),
    firstBotId: () => bot.id,
    // Every bot, then the deleted ones (marked `deleted`).
    bots: () => [...bots.values(), ...deletedBots.values()],
    user: (id) => users.get(Number(id)),
    chats: () => chats.values(),
    chat: (id) => chats.get(Number(id)),
    privateChats: () => privateChats.values(),
    privateChat: (userId, botId) => privateChatOf(userId, botId),
    member: (chat, userId) => peekMember(chat, userId),
    memberJson: (chat, userId) =>
      memberWithoutUser(
        memberObject(chat, userId, peekMember(chat, userId), null),
      ),
    inChat: (chat, userId) => peekInChat(chat, userId),
    // A permissions parameter as Telegram reads it, or null when it cannot.
    permissions: (input, independent) => {
      try {
        return normalizePermissions(input, independent);
      } catch {
        return null;
      }
    },
    messageLogEntry,
    topics: topicsOf,
    drafts: (chat) =>
      [...(chat.drafts?.keys() ?? [])]
        .map((thread) => shownDraft(chat, thread))
        .filter(Boolean),
    namedMessageIds,
    eventJson,
    fileBytes: (fileId) => files.get(String(fileId))?.file.data ?? null,
    calls: () => calls,
    rejectedRequests: () => rejectedRequests,
    // The scenario marks of this epoch, each with its scenario as reported.
    scenarioMarks: () =>
      scenarioMarks
        .filter((mark) => mark.epoch === epoch)
        .map((mark) => ({ ...mark, scenario: scenarios.get(mark.key) })),
    sentUpdates: () => sentUpdates,
    chatOfQuery: (queryId) => queryChats.get(String(queryId)) ?? null,
    knownMethod: (name) => methodsByLowerName.has(String(name).toLowerCase()),
  };
  viewer =
    viewerModule?.createViewer({
      port: address.port,
      url: viewerUrl,
      model: uiModel,
      log,
    }) ?? null;
  // `telegram-bot-test-server watch` shows every announced viewer at once.
  const withdrawViewer = viewerUrl
    ? (await import("./watch.js")).announceViewer({
        url: viewerUrl,
        name,
        port: address.port,
      })
    : () => {};
  /** Run a control action in-process, with the same checks as /_fake/*. */
  async function act(method, path, body = {}, query = {}) {
    try {
      return await control(method, path.split("/"), body, query);
    } catch (error) {
      if (error instanceof TelegramError) throw new Error(error.message);
      throw error;
    }
  }
  const inviteHash = (link) =>
    encodeURIComponent(link.replace(/^https:\/\/t\.me\/\+/, ""));

  return {
    origin,
    viewerUrl,
    waitFor,
    snapshot: () => act("POST", "snapshots"),
    restore: (snapshot) => act("POST", "restore", { snapshot }),
    releaseSnapshot: (snapshot) => act("DELETE", `snapshots/${snapshot}`),
    startRecording: (name, { chats } = {}) =>
      act("POST", "record/start", {
        name,
        ...(chats !== undefined ? { chats } : {}),
      }),
    stopRecording: (name) => act("POST", "record/stop", { name }),
    startScenario: ({ runId, scenarioId, title, labels, chats } = {}) =>
      act("POST", "scenarios/start", {
        run_id: runId,
        scenario_id: scenarioId,
        title,
        labels,
        chats,
      }),
    finishScenario: ({
      runId,
      scenarioId,
      title,
      result,
      labels,
      failure,
    } = {}) =>
      act("POST", "scenarios/finish", {
        run_id: runId,
        scenario_id: scenarioId,
        title,
        result,
        labels,
        failure:
          failure === undefined
            ? undefined
            : {
                ...failure,
                evidence: failure.evidence?.map(
                  ({ requestId, eventId, ...each }) => ({
                    ...each,
                    ...(requestId !== undefined
                      ? { request_id: requestId }
                      : {}),
                    ...(eventId !== undefined ? { event_id: eventId } : {}),
                  }),
                ),
              },
      }),
    getScenarios: ({ runId } = {}) =>
      act("GET", "scenarios", {}, runId === undefined ? {} : { run_id: runId }),
    getClock: () => act("GET", "clock"),
    advanceTime: (ms) => act("POST", "clock", { ms }),
    drainDeliveries,
    getDeliveries: () => act("GET", "deliveries"),
    addBot: ({
      token,
      username,
      firstName,
      supportsJoinRequestQueries,
      loginClientSecret,
      privacyMode: privacy,
      topicsEnabled: topics,
      usersCreateTopics: userTopics,
      managesBots: manages,
    } = {}) =>
      act("POST", "bots", {
        token,
        username,
        first_name: firstName,
        supports_join_request_queries: supportsJoinRequestQueries === true,
        ...(loginClientSecret != null
          ? { login_client_secret: loginClientSecret }
          : {}),
        privacy_mode: privacy === true,
        has_topics_enabled: topics === true,
        allows_users_to_create_topics: userTopics === true,
        can_manage_bots: manages === true,
      }),
    deleteBot: (botId) => act("DELETE", `bots/${botId}`),
    createManagedBot: (
      userId,
      { managerId, name: botName, username, link, messageId, requestId } = {},
    ) =>
      act("POST", `users/${userId}/bots`, {
        ...(managerId != null ? { manager_id: managerId } : {}),
        ...(botName !== undefined ? { name: botName } : {}),
        ...(username !== undefined ? { username } : {}),
        ...(link !== undefined ? { link } : {}),
        ...(messageId != null ? { message_id: messageId } : {}),
        ...(requestId != null ? { request_id: requestId } : {}),
      }),
    replaceBotToken: async (botId) =>
      (await act("POST", `bots/${botId}/token`)).token,
    createChat: async ({
      title,
      type,
      ownerId,
      ownerName,
      isForum,
      ownerAnonymous,
    } = {}) =>
      (
        await act("POST", "chats", {
          title,
          type,
          owner_id: ownerId,
          owner_name: ownerName,
          is_forum: isForum,
          owner_anonymous: ownerAnonymous === true,
        })
      ).id,
    getChat: (chatId) => act("GET", `chats/${chatId}`),
    addBotViaLink: (chatId, botId, { by, startParameter, rights } = {}) =>
      act("POST", `chats/${chatId}/bots`, {
        bot_id: botId,
        start_parameter: startParameter ?? "",
        ...(by != null ? { by } : {}),
        ...(rights ? { rights } : {}),
      }),
    migrateToSupergroup: async (chatId, { by } = {}) =>
      (await act("POST", `chats/${chatId}/migrate`, by != null ? { by } : {}))
        .id,
    renameChat: (chatId, { by, title } = {}) =>
      act("POST", `chats/${chatId}/title`, { by, title }),
    changeChatPhoto: (chatId, { by, bytes } = {}) =>
      act("POST", `chats/${chatId}/photo`, {
        by,
        base64: Buffer.from(bytes ?? []).toString("base64"),
      }),
    setBotMembership: (chatId, botId, { status, rights, by } = {}) =>
      act("POST", `chats/${chatId}/bots`, {
        bot_id: botId,
        status,
        rights,
        by,
      }),
    promoteMember: (chatId, userId, { by, rights } = {}) =>
      act("POST", `chats/${chatId}/members/${userId}/promote`, { by, rights }),
    demoteMember: (chatId, userId, { by } = {}) =>
      act("POST", `chats/${chatId}/members/${userId}/demote`, { by }),
    createTopic: async (chatId, name, { by } = {}) =>
      (await act("POST", `chats/${chatId}/topics`, { name, by }))
        .message_thread_id,
    renameTopic: (chatId, threadId, name, { by } = {}) =>
      act("POST", `chats/${chatId}/topics/${threadId}/edit`, { name, by }),
    failNext: (rule) =>
      act("POST", "failures", {
        method: rule.method,
        user_id: rule.userId,
        message_id: rule.messageId,
        attempt: rule.attempt,
        delay_ms: rule.delayMs,
        chat_id: rule.chatId,
        bot_id: rule.botId,
        times: rule.times,
        error_code: rule.errorCode,
        description: rule.description,
        retry_after: rule.retryAfter,
        drop_after_apply: rule.dropAfterApply === true,
      }),
    clearFailures: () => act("DELETE", "failures"),
    createUser: async (fields = {}) => (await act("POST", "users", fields)).id,
    createOwner: ({ userId, firstName, lastName, username } = {}) =>
      act("POST", "owners", {
        user_id: userId,
        first_name: firstName,
        last_name: lastName,
        username,
      }),
    updateOwner: (ownerId, { authorized } = {}) =>
      act("POST", `owners/${ownerId}`, { authorized }),
    getOwner: (ownerId) => act("GET", `owners/${ownerId}`),
    addOwnerUser: (ownerId, { id, firstName, lastName, username, bot } = {}) =>
      act("POST", `owners/${ownerId}/users`, {
        id,
        first_name: firstName,
        last_name: lastName,
        username,
        bot,
      }),
    addOwnerDialog: (ownerId, fields = {}) =>
      act("POST", `owners/${ownerId}/dialogs`, {
        kind: fields.kind,
        id: fields.id,
        title: fields.title,
        first_name: fields.firstName,
        last_name: fields.lastName,
        username: fields.username,
        participants_count: fields.participantsCount,
        folder: fields.folder,
        pinned: fields.pinned,
        muted: fields.muted,
        mute_until: fields.muteUntil,
        unread_count: fields.unreadCount,
        date: fields.date,
      }),
    updateOwnerDialog: (ownerId, peerId, fields = {}) =>
      act("POST", `owners/${ownerId}/dialogs/${peerId}`, {
        folder: fields.folder,
        pinned: fields.pinned,
        muted: fields.muted,
        mute_until: fields.muteUntil,
        unread_count: fields.unreadCount,
      }),
    addOwnerMessages: (ownerId, peerId, messages) =>
      act("POST", `owners/${ownerId}/dialogs/${peerId}/messages`, {
        messages: messages.map((message) => ({
          id: message.id,
          date: message.date,
          from_id: message.fromId,
          out: message.out,
          text: message.text,
          action: message.action,
          reply_to: message.replyTo,
          media: message.media,
          edit_date: message.editDate,
        })),
      }),
    editOwnerMessage: (ownerId, peerId, messageId, { text, editDate } = {}) =>
      act("POST", `owners/${ownerId}/dialogs/${peerId}/messages/${messageId}`, {
        text,
        edit_date: editDate,
      }),
    deleteOwnerMessage: (ownerId, peerId, messageId) =>
      act(
        "DELETE",
        `owners/${ownerId}/dialogs/${peerId}/messages/${messageId}`,
      ),
    setOwnerFilter: (ownerId, filter) =>
      act("POST", `owners/${ownerId}/filters`, {
        id: filter.id,
        title: filter.title,
        emoticon: filter.emoticon,
        color: filter.color,
        include_peers: filter.includePeers,
        exclude_peers: filter.excludePeers,
        pinned_peers: filter.pinnedPeers,
        contacts: filter.contacts,
        non_contacts: filter.nonContacts,
        groups: filter.groups,
        broadcasts: filter.broadcasts,
        bots: filter.bots,
        exclude_muted: filter.excludeMuted,
        exclude_read: filter.excludeRead,
        exclude_archived: filter.excludeArchived,
      }),
    orderOwnerFilters: (ownerId, ids) =>
      act("POST", `owners/${ownerId}/filters/order`, { ids }),
    deleteOwnerFilter: (ownerId, filterId) =>
      act("DELETE", `owners/${ownerId}/filters/${filterId}`),
    failOwnerCall: (ownerId, fault) =>
      act("POST", `owners/${ownerId}/faults`, {
        method: fault.method,
        peer_id: fault.peerId,
        times: fault.times,
        delay_ms: fault.delayMs,
        preset: fault.preset,
        seconds: fault.seconds,
        error_message: fault.errorMessage,
        code: fault.code,
      }),
    clearOwnerFaults: (ownerId) => act("DELETE", `owners/${ownerId}/faults`),
    getOwnerCalls: (ownerId) => act("GET", `owners/${ownerId}/calls`),
    resetOwners: () => act("DELETE", "owners"),
    approveLogin: async (authUrl, userId) =>
      (
        await act("POST", "login/approve", {
          auth_url: authUrl,
          user_id: userId,
        })
      ).redirect_url,
    cancelLogin: async (authUrl) =>
      (await act("POST", "login/cancel", { auth_url: authUrl })).redirect_url,
    connectBusiness: ({ ownerId, rights, id, isEnabled, botId } = {}) =>
      act("POST", "business/connections", {
        owner_id: ownerId,
        rights,
        ...(id != null ? { id } : {}),
        ...(isEnabled !== undefined ? { is_enabled: isEnabled } : {}),
        ...(botId != null ? { bot_id: botId } : {}),
      }),
    getBusinessConnection: (connectionId) =>
      act("GET", `business/connections/${connectionId}`),
    sayInBusinessChat: (connectionId, userId, sender, text) =>
      act(
        "POST",
        `business/connections/${connectionId}/chats/${userId}/messages`,
        { sender, text },
      ),
    getBusinessChat: (connectionId, userId) =>
      act(
        "GET",
        `business/connections/${connectionId}/chats/${userId}/messages`,
      ),
    redeliverUpdate: (updateId, { botId } = {}) =>
      act(
        "POST",
        `updates/${updateId}/redeliver`,
        botId != null ? { bot_id: botId } : {},
      ),
    updateProfile: (userId, fields) =>
      act("POST", `users/${userId}/profile`, fields),
    addProfilePhoto: (userId, bytes) =>
      act("POST", `users/${userId}/photos`, {
        base64: Buffer.from(bytes).toString("base64"),
      }),
    join: (chatId, userId) =>
      act("POST", `chats/${chatId}/join`, { user_id: userId }),
    joinByLink: (inviteLink, userId) =>
      act("POST", `invites/${inviteHash(inviteLink)}/join`, {
        user_id: userId,
      }),
    leave: (chatId, userId) =>
      act("POST", `chats/${chatId}/leave`, { user_id: userId }),
    post: async (chatId, userId, message) =>
      (
        await act("POST", `chats/${chatId}/messages`, {
          user_id: userId,
          ...memberBody(message),
        })
      ).message_id,
    postAlbum: async (chatId, userId, items, { threadId } = {}) =>
      act("POST", `chats/${chatId}/albums`, {
        user_id: userId,
        items: items.map(albumItem),
        ...(threadId != null ? { message_thread_id: threadId } : {}),
      }),
    sendDirectAlbum: async (userId, items, { botId, threadId } = {}) =>
      act("POST", `users/${userId}/dm/album`, {
        items: items.map(albumItem),
        ...(threadId != null ? { message_thread_id: threadId } : {}),
        ...(botId != null ? { bot_id: botId } : {}),
      }),
    deleteMessage: (chatId, messageId, userId) =>
      act("POST", `chats/${chatId}/messages/${messageId}/delete`, {
        user_id: userId,
      }),
    deleteDirectMessage: (userId, messageId, { botId } = {}) =>
      act(
        "POST",
        `users/${userId}/dm/${messageId}/delete`,
        botId != null ? { bot_id: botId } : {},
      ),
    deleteBusinessMessage: (connectionId, userId, messageId, sender) =>
      act(
        "POST",
        `business/connections/${connectionId}/chats/${userId}/messages/${messageId}/delete`,
        { sender },
      ),
    editMessage: (chatId, messageId, userId, { text, caption } = {}) =>
      act("POST", `chats/${chatId}/messages/${messageId}/edit`, {
        user_id: userId,
        text,
        caption,
      }),
    react: (chatId, messageId, userId, emoji = null) =>
      act("POST", `chats/${chatId}/messages/${messageId}/reactions`, {
        user_id: userId,
        emoji,
      }),
    pinMessage: (chatId, messageId, userId) =>
      act("POST", `chats/${chatId}/messages/${messageId}/pin`, {
        user_id: userId,
      }),
    pressButton: (chatId, messageId, userId, data, { deliverTwice } = {}) =>
      act("POST", `chats/${chatId}/messages/${messageId}/callback`, {
        user_id: userId,
        data,
        deliver_twice: deliverTwice === true,
      }),
    pressEphemeralButton: (
      chatId,
      ephemeralMessageId,
      userId,
      data,
      { deliverTwice } = {},
    ) =>
      act(
        "POST",
        `chats/${chatId}/ephemeral-messages/${ephemeralMessageId}/callback`,
        { user_id: userId, data, deliver_twice: deliverTwice === true },
      ),
    sendDirectMessage: async (userId, message, { botId } = {}) =>
      (
        await act("POST", `users/${userId}/dm`, {
          ...memberBody(message),
          ...(botId != null ? { bot_id: botId } : {}),
        })
      ).message_id,
    vote: (chatId, messageId, userId, optionIds) =>
      act("POST", `chats/${chatId}/messages/${messageId}/vote`, {
        user_id: userId,
        option_ids: optionIds,
      }),
    voteDirect: (userId, messageId, optionIds, { botId } = {}) =>
      act("POST", `users/${userId}/dm/${messageId}/vote`, {
        option_ids: optionIds,
        ...(botId != null ? { bot_id: botId } : {}),
      }),
    postGuestBotReply: async (chatId, callerUserId, botUsername, text) =>
      (
        await act("POST", `chats/${chatId}/guest-bot-reply`, {
          caller_user_id: callerUserId,
          bot_username: botUsername,
          text,
        })
      ).message_id,
    pressDirectButton: (
      userId,
      messageId,
      data,
      { deliverTwice, botId } = {},
    ) =>
      act("POST", `users/${userId}/dm/${messageId}/callback`, {
        data,
        deliver_twice: deliverTwice === true,
        ...(botId != null ? { bot_id: botId } : {}),
      }),
    openUrlButton: (chatId, messageId, userId, button, { addToChatId } = {}) =>
      act("POST", `chats/${chatId}/messages/${messageId}/open-url`, {
        user_id: userId,
        button,
        ...(addToChatId != null ? { add_to_chat_id: addToChatId } : {}),
      }),
    openEphemeralUrlButton: (
      chatId,
      ephemeralMessageId,
      userId,
      button,
      { addToChatId } = {},
    ) =>
      act(
        "POST",
        `chats/${chatId}/ephemeral-messages/${ephemeralMessageId}/open-url`,
        {
          user_id: userId,
          button,
          ...(addToChatId != null ? { add_to_chat_id: addToChatId } : {}),
        },
      ),
    openDirectUrlButton: (
      userId,
      messageId,
      button,
      { addToChatId, botId } = {},
    ) =>
      act("POST", `users/${userId}/dm/${messageId}/open-url`, {
        button,
        ...(addToChatId != null ? { add_to_chat_id: addToChatId } : {}),
        ...(botId != null ? { bot_id: botId } : {}),
      }),
    createDirectTopic: async (userId, { name, botId } = {}) =>
      (
        await act("POST", `users/${userId}/topics`, {
          ...(name !== undefined ? { name } : {}),
          ...(botId != null ? { bot_id: botId } : {}),
        })
      ).message_thread_id,
    renameDirectTopic: (userId, threadId, name, { botId } = {}) =>
      act("POST", `users/${userId}/topics/${threadId}/edit`, {
        name,
        ...(botId != null ? { bot_id: botId } : {}),
      }),
    deleteDirectTopic: (userId, threadId, { botId } = {}) =>
      act(
        "POST",
        `users/${userId}/topics/${threadId}/delete`,
        botId != null ? { bot_id: botId } : {},
      ),
    getDraft: (userId, { botId, threadId } = {}) =>
      act(
        "GET",
        `users/${userId}/draft`,
        {},
        {
          ...(botId != null ? { bot_id: String(botId) } : {}),
          ...(threadId != null ? { message_thread_id: String(threadId) } : {}),
        },
      ),
    stopDraft: (userId, { botId, threadId } = {}) =>
      act("POST", `users/${userId}/draft/stop`, {
        ...(botId != null ? { bot_id: botId } : {}),
        ...(threadId != null ? { message_thread_id: threadId } : {}),
      }),
    getMessages: (chatId) => act("GET", `chats/${chatId}/messages`),
    getMessage: (chatId, messageId) =>
      act("GET", `chats/${chatId}/messages/${messageId}`),
    getEphemeralMessage: (chatId, ephemeralMessageId) =>
      act("GET", `chats/${chatId}/ephemeral-messages/${ephemeralMessageId}`),
    getDirectMessages: (userId, { botId } = {}) =>
      act(
        "GET",
        `users/${userId}/dm`,
        {},
        botId != null ? { bot_id: String(botId) } : {},
      ),
    getMember: (chatId, userId) =>
      act("GET", `chats/${chatId}/members/${userId}`),
    getJoinRequests: (chatId) => act("GET", `chats/${chatId}/join-requests`),
    getCalls: () => act("GET", "calls"),
    getMessageLog: (
      chatId,
      { since = 0, includeDeleted = false, botId, epoch: mark } = {},
    ) =>
      act(
        "GET",
        Number(chatId) > 0 ? `users/${chatId}/dm` : `chats/${chatId}/messages`,
        {},
        {
          since: String(since),
          include_deleted: includeDeleted ? "true" : "false",
          ...(botId != null ? { bot_id: String(botId) } : {}),
          ...(mark != null ? { epoch: String(mark) } : {}),
        },
      ),
    getBotUpdates: (botId, { type, chatId, since, epoch: mark } = {}) =>
      act(
        "GET",
        `bots/${botId}/updates`,
        {},
        {
          ...(type != null ? { type: [type].flat().join(",") } : {}),
          ...(chatId != null ? { chat_id: String(chatId) } : {}),
          ...(since != null ? { since: String(since) } : {}),
          ...(mark != null ? { epoch: String(mark) } : {}),
        },
      ),
    stop: () =>
      (stopPromise ??= (async () => {
        stopped = true;
        withdrawViewer();
        viewer?.close();
        waits.cancel("Server stopped", true);
        for (const record of bots.values()) {
          wakePollers(record);
          closeAttempts(record, "cancelled");
        }
        for (const abort of [...inFlight]) abort.abort();
        clock.clear();
        expiryTasks.clear();
        snapshots.clear();
        recordings.clear();
        const closing = [...responseClosures];
        await new Promise((resolve) => {
          server.close(resolve);
          server.closeAllConnections();
        });
        await Promise.all(closing);
        await Promise.all([...deliveries]);
        agents.http.destroy();
        agents.https.destroy();
        if (deliveryError) throw deliveryError;
      })()),
  };
}

export { createOwnerClient, ownerApi } from "./owner-client.js";
