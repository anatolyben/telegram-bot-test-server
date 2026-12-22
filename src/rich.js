/**
 * Rich messages (Bot API 10.1) as Telegram stores them: Rich Markdown, Rich
 * HTML and input blocks turned into RichBlock and RichText objects, with the
 * entities Telegram finds by itself and its limits. Telegram's server parses
 * Markdown and HTML, and its parser is not public: what is known of it comes
 * from the formatting docs and from recordings of real answers, both named in
 * docs/telegram-behavior.md. Input blocks are read by the open source Bot API
 * server (Client.cpp get_input_page_block) and TDLib (WebPageBlock.cpp).
 */
import {
  cleanInput,
  emojiOrTimeEntity,
  findEntities,
  givenDateTimeFormat,
  isEmailAddress,
} from "./formatting.js";
import { takesLink } from "./links.js";

/** What Telegram refuses, in its words, without "Bad Request: ". */
export class RichMessageError extends Error {}

/** A case no source gives Telegram's answer to, named for the test's author. */
export class UnsettledRichCase extends Error {}

function fail(reason) {
  throw new RichMessageError(reason);
}

function unsettled(what) {
  throw new UnsettledRichCase(what);
}

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// ── Rich text ───────────────────────────────────────────────────────────────

/**
 * How styles over exactly the same characters nest, outermost first, read off
 * the recordings; where two rank the same, the one written inside is the
 * outer. UNVERIFIED: the place of the types no recording has (underline,
 * subscript, superscript, reference and date_time). It shows the same.
 */
const NESTING = {
  __proto__: null,
  code: 0,
  spoiler: 2,
  bold: 3,
  marked: 3,
  underline: 4,
  strikethrough: 4,
  subscript: 4,
  superscript: 4,
  italic: 5,
};
const nesting = (type) => NESTING[type] ?? 1;

/** Styles without values of their own: next to each other they are one. */
const STYLES = new Set(Object.keys(NESTING));

/** A node with a text of its own, in the order Telegram nests it. */
function wrap(node, text) {
  if (isObject(text) && text.text !== undefined) {
    if (text.type === node.type && STYLES.has(node.type)) return text;
    if (nesting(text.type) <= nesting(node.type) && !(node.type in text)) {
      return { ...text, text: wrap(node, text.text) };
    }
  }
  const { type, ...values } = node;
  return { type, text, ...values };
}

/** The parts of a text: the pieces of a list, else the text itself. */
const piecesOf = (text) =>
  Array.isArray(text) ? text : text === "" ? [] : [text];

/**
 * One RichText from a run of them: strings next to each other join, and so do
 * two spans of one style, whose pieces stay apart
 * (`||a||||b||` is one spoiler of "a" and "b").
 */
function join(parts) {
  const joined = [];
  for (const part of parts.flat()) {
    if (part === "") continue;
    const last = joined.at(-1);
    if (typeof part === "string" && typeof last === "string") {
      joined[joined.length - 1] = last + part;
    } else if (
      isObject(part) &&
      isObject(last) &&
      part.type === last.type &&
      STYLES.has(part.type)
    ) {
      joined[joined.length - 1] = {
        type: part.type,
        text: [...piecesOf(last.text), ...piecesOf(part.text)],
      };
    } else {
      joined.push(part);
    }
  }
  return joined.length > 1 ? joined : (joined[0] ?? "");
}

/** The characters of a RichText, as Telegram's limits count them. */
export function richTextString(text) {
  if (text == null) return "";
  if (typeof text === "string") return text;
  if (Array.isArray(text)) return text.map(richTextString).join("");
  if (text.type === "custom_emoji") return text.alternative_text;
  if (text.type === "mathematical_expression") return text.expression;
  if (text.type === "button") return richTextString(text.button.text);
  return richTextString(text.text);
}

/** A line break inside a paragraph; `hard` ones stay line breaks. */
class Break {
  constructor(hard) {
    this.hard = hard;
  }
}

/** A photo, video or file written inside a text. */
class Media {
  constructor(media) {
    this.media = media;
  }
}

/** A run of `*` or `_` that may open or close emphasis. */
class Delimiter {
  constructor(char, length, flags) {
    Object.assign(this, { char, length, total: length }, flags);
  }
}

/** An HTML tag not closed yet. */
class OpenTag {
  constructor(tag) {
    this.tag = tag;
  }
}

/**
 * A parsed run as RichText: a soft break is a space, a hard one a line break
 * without the spaces around it. Media only splits a paragraph (paragraphs).
 */
function finish(parts) {
  const texts = [];
  let afterHard = false;
  for (const part of parts) {
    if (part instanceof Media || part instanceof OpenTag) continue;
    if (part instanceof Break) {
      if (part.hard) {
        while (typeof texts.at(-1) === "string") {
          const trimmed = texts.pop().replace(/ +$/, "");
          if (trimmed === "") continue;
          texts.push(trimmed);
          break;
        }
        texts.push("\n");
        afterHard = true;
      } else if (!afterHard) {
        texts.push(" ");
      }
      continue;
    }
    let text = part instanceof Delimiter ? part.char.repeat(part.length) : part;
    if (afterHard && typeof text === "string") text = text.replace(/^ +/, "");
    if (text !== "") afterHard = false;
    texts.push(text);
  }
  return join(texts);
}

/** A RichText without the spaces and line breaks at its ends. */
function trimmed(text) {
  const parts = [...piecesOf(text)];
  while (typeof parts[0] === "string") {
    parts[0] = parts[0].replace(/^[ \n]+/, "");
    if (parts[0] !== "") break;
    parts.shift();
  }
  while (typeof parts.at(-1) === "string") {
    parts[parts.length - 1] = parts.at(-1).replace(/[ \n]+$/, "");
    if (parts.at(-1) !== "") break;
    parts.pop();
  }
  return parts.length > 1 ? parts : (parts[0] ?? "");
}

// ── Links ───────────────────────────────────────────────────────────────────

/**
 * What a link's target makes of its text: a node without its text, an empty
 * one when Telegram drops the link and keeps its text, or null when it takes
 * it for no link. A bare host gets a slash. UNVERIFIED:
 * which schemes besides these Telegram keeps, and what it does with a target
 * that has a dot but no scheme (http:// is added, as TDLib's
 * LinkManager::get_checked_link adds it for text links).
 */
function linkNode(target, user) {
  if (target.startsWith("#")) {
    return { type: "url", url: target };
  }
  const mail = /^mailto:(.*)$/i.exec(target);
  if (mail) {
    return isEmailAddress(mail[1])
      ? { type: "email_address", email_address: mail[1] }
      : null;
  }
  const phone = /^tel:(\+?[\d\-(). ]+)$/i.exec(target);
  if (phone) return { type: "phone_number", phone_number: phone[1] };
  const mention = /^tg:\/\/user\?id=(\d+)$/i.exec(target);
  if (mention) {
    const found = user(Number(mention[1]));
    return found ? { type: "text_mention", user: found } : {};
  }
  if (/^(?:tg|ton|tonsite):/i.test(target)) {
    return takesLink(target) ? { type: "url", url: target } : {};
  }
  const web = /^(?:(https?):\/\/)?([^\s/?#]+)([^\s]*)$/i.exec(target);
  if (!web || !(web[1] || /^[^:@]+\.[^:.@]+(?::\d+)?$/.test(web[2]))) {
    return null;
  }
  const rest = web[3].startsWith("/") ? web[3] : `/${web[3]}`;
  const url = `${(web[1] ?? "http").toLowerCase()}://${web[2].toLowerCase()}${rest}`;
  return takesLink(url) ? { type: "url", url } : {};
}

/** A node around a text; a link Telegram drops leaves the text. */
const linked = (node, text) => (node.type ? wrap(node, text) : text);

/**
 * Links to "#name" as TDLib shows them (RichText.cpp get_rich_text_object):
 * to an anchor or a reference of this message, else an ordinary link.
 */
function resolveAnchors(blocks) {
  const names = new Map([["", "anchor"]]);
  visitTexts(blocks, (text) => {
    if (text.type === "anchor" || text.type === "reference") {
      if (!names.has(text.name)) names.set(text.name, text.type);
    }
  });
  visitBlocks(blocks, (block) => {
    if (block.type === "anchor" && !names.has(block.name)) {
      names.set(block.name, "anchor");
    }
  });
  visitTexts(blocks, (text) => {
    if (text.type !== "url" || !text.url.startsWith("#")) return;
    let name = text.url.slice(1);
    if (!names.has(name)) {
      try {
        name = decodeURIComponent(name);
      } catch {
        return;
      }
    }
    const kind = names.get(name);
    if (!kind) return;
    delete text.url;
    text.type = `${kind}_link`;
    text[`${kind}_name`] = name;
  });
}

// ── Entities Telegram finds by itself ───────────────────────────────────────

/** Nodes no entity is looked for in. */
const OPAQUE = new Set([
  "code",
  "url",
  "email_address",
  "phone_number",
  "text_mention",
  "date_time",
  "custom_emoji",
  "mathematical_expression",
  "anchor",
  "anchor_link",
  "reference_link",
  "button",
  "mention",
  "hashtag",
  "cashtag",
  "bot_command",
  "bank_card_number",
  "ton_address",
]);

/** The types whose value is their text without its sign (RichText.cpp). */
const FOUND_VALUES = {
  __proto__: null,
  mention: ["username", "@"],
  hashtag: ["hashtag", "#"],
  cashtag: ["cashtag", "$"],
  bot_command: ["bot_command", "/"],
  url: ["url", ""],
  email: ["email_address", "", "email_address"],
  phone_number: ["phone_number", ""],
  bank_card_number: ["bank_card_number", ""],
  ton_address: ["address", ""],
};

/** The node an entity makes of the characters it is found in. */
function foundNode(type, characters) {
  const [field, sign, name = type] = FOUND_VALUES[type];
  const value =
    sign && characters.startsWith(sign) ? characters.slice(1) : characters;
  return { type: name, [field]: value };
}

/** TDLib is_valid_bank_card: Luhn's check, then each network's lengths. */
function isBankCard(digits) {
  const sum = [...digits].reverse().reduce((total, digit, index) => {
    const twice = Number(digit) * 2;
    return (
      total + (index % 2 === 0 ? Number(digit) : twice > 9 ? twice - 9 : twice)
    );
  }, 0);
  if (sum % 10 !== 0) return false;
  const { length } = digits;
  const four = Number(digits.slice(0, 4));
  const two = Number(digits.slice(0, 2));
  if (digits[0] === "4") return [13, 16, 18, 19].includes(length);
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) {
    return length === 16;
  }
  if (two === 34 || two === 37) return length === 15;
  if (two === 62 || two === 81) return length >= 16;
  if (four >= 2200 && four <= 2204) return length === 16;
  return true;
}

/**
 * The entities of a text: those of ordinary messages, and bank card numbers
 * (TDLib match_bank_card_numbers) and phone numbers, which only rich messages
 * show. UNVERIFIED: which phone numbers Telegram's server finds; here, "+"
 * and 7 to 15 digits.
 */
function entitiesOf(text) {
  // An address after "mailto:" that is none is no link either (recorded).
  const found = findEntities(text).filter(
    ({ type, offset }) =>
      type !== "url" || !/^mailto:/i.test(text.slice(offset, offset + 7)),
  );
  const add = (type, pattern, accept = () => true) => {
    for (const match of text.matchAll(pattern)) {
      const offset = match.index;
      const end = offset + match[0].length;
      const taken = found.some(
        (entity) =>
          entity.offset < end && offset < entity.offset + entity.length,
      );
      if (!taken && accept(match[0])) {
        found.push({ type, offset, length: match[0].length });
      }
    }
  };
  add(
    "bank_card_number",
    /(?<![\p{L}\d_+.,-]|[\d][ -])\d(?:[ -]?\d){12,18}(?![\p{L}\d_-])/gu,
    (number) => isBankCard(number.replace(/\D/g, "")),
  );
  add("phone_number", /(?<![\p{L}\d_+])\+\d(?:[ -]?\d){6,14}(?![\p{L}\d_])/gu);
  return found.sort((left, right) => left.offset - right.offset);
}

/** A RichText with the entities Telegram finds in it. */
function detect(text) {
  let characters = "";
  const read = (node) => {
    if (typeof node === "string") characters += node;
    else if (Array.isArray(node)) node.forEach(read);
    // A character no entity goes across.
    else if (OPAQUE.has(node.type)) characters += "\u0001";
    else read(node.text);
  };
  read(text);
  // A found entity that runs into code, a link or a formula is dropped, as
  // TDLib drops a found entity that intersects one a formatted text already
  // has (MessageEntity.cpp remove_intersecting_entities). UNVERIFIED: that a
  // rich message does the same.
  const entities = entitiesOf(characters).filter(
    ({ offset, length }) =>
      !characters.slice(offset, offset + length).includes("\u0001"),
  );
  if (!entities.length) return text;
  // Where entities start or end, in order, and the entities by where they
  // start: looked up for every piece, so never walked whole.
  const allCuts = [
    ...new Set(
      entities.flatMap((entity) => [
        entity.offset,
        entity.offset + entity.length,
      ]),
    ),
  ].sort((a, b) => a - b);
  const startingAt = new Map();
  for (const entity of entities) {
    if (!startingAt.has(entity.offset)) startingAt.set(entity.offset, entity);
  }
  /** The first index of allCuts above `value`. */
  const cutAfter = (value) => {
    let low = 0;
    let high = allCuts.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (allCuts[middle] <= value) low = middle + 1;
      else high = middle;
    }
    return low;
  };

  let offset = 0;
  // Pieces of one list stay apart where no entity is.
  const mark = (node) => {
    if (typeof node === "string" || Array.isArray(node)) {
      const start = offset;
      const pieces = [];
      for (const piece of piecesOf(node)) {
        if (typeof piece !== "string") {
          const from = offset;
          const marked = mark(piece);
          pieces.push({ from, to: offset, text: marked });
          continue;
        }
        const end = offset + piece.length;
        const cuts = [];
        for (let at = cutAfter(offset); allCuts[at] < end; at++) {
          cuts.push(allCuts[at]);
        }
        for (const cut of [...cuts, end]) {
          pieces.push({
            from: offset,
            to: cut,
            text: characters.slice(offset, cut),
          });
          offset = cut;
        }
      }
      const out = [];
      for (let index = 0; index < pieces.length; index++) {
        const found = startingAt.get(pieces[index].from);
        const entity = found && !found.used ? found : undefined;
        const end = entity && entity.offset + entity.length;
        let last = -1;
        if (entity) {
          for (let at = index; at < pieces.length; at++) {
            if (pieces[at].to === end) {
              last = at;
              break;
            }
          }
        }
        // UNVERIFIED: an entity that only partly covers a styled span; none
        // is made here.
        if (last < 0 || (entity.offset < start && end > offset)) {
          out.push(pieces[index].text);
          continue;
        }
        entity.used = true;
        const inside = pieces.slice(index, last + 1).map((piece) => piece.text);
        out.push(
          wrap(
            foundNode(entity.type, characters.slice(entity.offset, end)),
            inside.length > 1 ? inside : inside[0],
          ),
        );
        index = last;
      }
      return out.length > 1 ? out : (out[0] ?? "");
    }
    if (OPAQUE.has(node.type)) {
      offset += 1;
      return node;
    }
    const { text: inner, ...rest } = node;
    return wrap(rest, mark(inner));
  };
  return mark(text);
}

// ── HTML ────────────────────────────────────────────────────────────────────

// The only named references Telegram decodes in rich messages; any other
// stays as written. Like the other tables below that a bot's words are looked
// up in, it has no prototype, so that "constructor" is not found in it.
const NAMED = {
  __proto__: null,
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  hellip: "…",
  mdash: "—",
  ndash: "–",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
};
const REFERENCE = /&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z]+));/iy;

/** The character reference at `index`, as { text, end }, or null. */
function referenceAt(source, index) {
  REFERENCE.lastIndex = index;
  const match = REFERENCE.exec(source);
  if (!match) return null;
  const end = REFERENCE.lastIndex;
  if (match[3]) {
    const text = NAMED[match[3]];
    return text === undefined ? null : { text, end };
  }
  const code = match[1] ? parseInt(match[1], 16) : Number(match[2]);
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return { text: "\ufffd", end };
  }
  // A line break or tab written as a reference shows as a space.
  return { text: code < 0x20 ? " " : String.fromCodePoint(code), end };
}

function decode(source) {
  let text = "";
  for (let index = 0; index < source.length;) {
    const reference = source[index] === "&" ? referenceAt(source, index) : null;
    text += reference ? reference.text : source[index];
    index = reference ? reference.end : index + 1;
  }
  return text;
}

const TAG =
  /<(\/?)([a-z][a-z0-9-]*)((?:\s+[a-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/iy;
const COMMENT = /<!--[\s\S]*?-->/y;
const VOID_TAGS = new Set(["br", "hr", "img", "input", "tg-map"]);

/** The tag at `index`, or null when "<" starts none there. */
function tagAt(source, index) {
  COMMENT.lastIndex = index;
  if (COMMENT.test(source)) return { comment: true, end: COMMENT.lastIndex };
  TAG.lastIndex = index;
  const match = TAG.exec(source);
  if (!match) return null;
  const attributes = {};
  for (const [, name, double, single, bare] of match[3].matchAll(
    /([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g,
  )) {
    attributes[name.toLowerCase()] ??= decode(double ?? single ?? bare ?? "");
  }
  const name = match[2].toLowerCase();
  return {
    name,
    attributes,
    closing: match[1] === "/",
    alone: match[4] === "/" || VOID_TAGS.has(name),
    end: TAG.lastIndex,
  };
}

/** Where the element opened by a tag ends: { inner, end } in `source`. */
function elementEnd(source, tag) {
  let depth = 1;
  for (let index = tag.end; index < source.length; index++) {
    if (source[index] !== "<") continue;
    const next = tagAt(source, index);
    if (!next) continue;
    if (next.name === tag.name) {
      if (next.closing) depth -= 1;
      else if (!next.alone) depth += 1;
      if (depth === 0) return { inner: index, end: next.end };
    }
    index = next.end - 1;
  }
  return { inner: source.length, end: source.length };
}

/** What holds a summary or caption of its own, by the name of that. */
const OWNERS = {
  summary: ["details"],
  figcaption: ["figure", "tg-collage", "tg-slideshow"],
};

/**
 * The <summary> or <figcaption> of an element with this content, as { start,
 * from, to, end }: where it and its own content start and end. One in an
 * element inside that can have its own is that element's.
 */
function ownChild(source, name) {
  for (let index = 0; index < source.length; index++) {
    if (source[index] !== "<") continue;
    const tag = tagAt(source, index);
    if (!tag) continue;
    const start = index;
    index = tag.end - 1;
    if (tag.comment || tag.closing || tag.alone) continue;
    if (tag.name === name) {
      const { inner, end } = elementEnd(source, tag);
      if (inner < end) return { start, from: tag.end, to: inner, end };
    } else if (OWNERS[name].includes(tag.name)) {
      index = elementEnd(source, tag).end - 1;
    }
  }
  return null;
}

const TAG_STYLES = {
  __proto__: null,
  b: "bold",
  strong: "bold",
  i: "italic",
  em: "italic",
  u: "underline",
  ins: "underline",
  s: "strikethrough",
  strike: "strikethrough",
  del: "strikethrough",
  code: "code",
  mark: "marked",
  sub: "subscript",
  sup: "superscript",
  "tg-spoiler": "spoiler",
};

// Elements whose content is not HTML.
const RAW_TAGS = new Set(["tg-math", "tg-math-block"]);

/**
 * What an inline element makes of its parsed content, as parts. A tag
 * Telegram does not know is dropped and its text stays.
 */
function inlineElement({ name, attributes, raw }, parts, context) {
  if (name in TAG_STYLES) {
    const text = finish(parts);
    return text === "" ? [] : [wrap({ type: TAG_STYLES[name] }, text)];
  }
  switch (name) {
    case "br":
      return [new Break(true)];
    case "a": {
      const text = finish(parts);
      if (attributes.name !== undefined && attributes.href === undefined) {
        return [
          text === ""
            ? { type: "anchor", name: attributes.name }
            : wrap({ type: "reference", name: attributes.name }, text),
        ];
      }
      const node = linkNode(attributes.href ?? "", context.user);
      return node && text !== "" ? [linked(node, text)] : parts;
    }
    case "tg-reference": {
      const text = finish(parts);
      return text === ""
        ? []
        : [wrap({ type: "reference", name: attributes.name ?? "" }, text)];
    }
    case "tg-emoji":
      return [customEmoji(attributes["emoji-id"], finish(parts))];
    case "tg-time": {
      const node = emojiOrTimeEntity(
        `tg://time?unix=${attributes.unix ?? ""}&format=${attributes.format ?? ""}`,
      );
      const text = finish(parts);
      return node && text !== "" ? [wrap(node, text)] : parts;
    }
    // A formula with nothing in it, <tg-math/> among them, shows nothing.
    case "tg-math":
      return raw ? [{ type: "mathematical_expression", expression: raw }] : [];
    case "tg-button":
      return [
        {
          type: "button",
          button: htmlButton(attributes, trimmed(finish(parts))),
        },
      ];
    case "img": {
      const node = emojiOrTimeEntity(attributes.src ?? "");
      if (node?.type === "custom_emoji") {
        return [customEmoji(node.custom_emoji_id, attributes.alt ?? "")];
      }
      return [mediaElement(name, attributes)];
    }
    case "video":
    case "audio":
    case "tg-document":
      return [mediaElement(name, attributes)];
    default:
      return parts;
  }
}

const mediaElement = (name, attributes) =>
  new Media({
    src: attributes.src ?? "",
    tag: name,
    spoiler: attributes["tg-spoiler"] !== undefined,
  });

/**
 * A custom emoji with its alternative text. Telegram refuses a word there
 * and takes an emoji or nothing.
 */
function customEmoji(id, alternative) {
  const text = richTextString(alternative);
  if (text !== "" && !/^\p{RGI_Emoji}$/v.test(text)) {
    fail("RICH_MESSAGE_EMOJI_INVALID");
  }
  return {
    type: "custom_emoji",
    custom_emoji_id: String(id ?? ""),
    alternative_text: text,
  };
}

const flag = (attributes, name) => attributes[name] !== undefined;

/** A tg-button's RichMessageButton. */
function htmlButton(attributes, text) {
  const query = attributes.query ?? "";
  const actions = {
    __proto__: null,
    url: () => ({ url: attributes.url ?? "" }),
    callback_data: () => ({ callback_data: attributes.data ?? "" }),
    web_app: () => ({ web_app: { url: attributes.url ?? "" } }),
    login_url: () => ({ login_url: { url: attributes.url ?? "" } }),
    switch_inline_query: () => ({ switch_inline_query: query }),
    switch_inline_query_current_chat: () => ({
      switch_inline_query_current_chat: query,
    }),
    switch_inline_query_chosen_chat: () => ({
      switch_inline_query_chosen_chat: {
        query,
        allow_user_chats: flag(attributes, "allow-user-chats"),
        allow_bot_chats: flag(attributes, "allow-bot-chats"),
        allow_group_chats: flag(attributes, "allow-group-chats"),
        allow_channel_chats: flag(attributes, "allow-channel-chats"),
      },
    }),
    copy_text: () => ({ copy_text: { text: attributes.text ?? "" } }),
    disabled: () => ({ disabled: {} }),
  };
  const action =
    actions[attributes.type] ??
    unsettled(`a tg-button of type "${attributes.type ?? ""}"`);
  return shownButton({
    text,
    ...(attributes.style ? { style: attributes.style } : {}),
    ...action(),
  });
}

/**
 * A button as the Bot API writes it back
 * (json_store_inline_keyboard_button_type): a login link as its URL, and an
 * inline query for any chat as switch_inline_query.
 */
function shownButton({ login_url, ...button }) {
  if (login_url) return { ...button, url: String(login_url.url ?? "") };
  const chosen = button.switch_inline_query_chosen_chat;
  if (!isObject(chosen)) return button;
  const { switch_inline_query_chosen_chat: _, ...rest } = button;
  const allowed = {
    allow_user_chats: chosen.allow_user_chats === true,
    allow_bot_chats: chosen.allow_bot_chats === true,
    allow_group_chats: chosen.allow_group_chats === true,
    allow_channel_chats: chosen.allow_channel_chats === true,
  };
  const query = String(chosen.query ?? "");
  return Object.values(allowed).every(Boolean)
    ? { ...rest, switch_inline_query: query }
    : { ...rest, switch_inline_query_chosen_chat: { query, ...allowed } };
}

const BLOCK_TAGS = new Set(
  `p h1 h2 h3 h4 h5 h6 pre footer hr ul ol li blockquote aside figure
  figcaption table details summary tg-math-block tg-map tg-collage
  tg-slideshow tg-button-row tg-thinking tg-document img video audio`.split(
    /\s+/,
  ),
);
const MEDIA_TAGS = new Set(["img", "video", "audio", "tg-document"]);

// What an opening tag closes when it is still open, as HTML has it.
const CLOSED_BY = {
  __proto__: null,
  li: { closes: ["li"], within: ["ul", "ol"] },
  tr: { closes: ["tr"], within: ["table"] },
  td: { closes: ["td", "th"], within: ["tr", "table"] },
  th: { closes: ["td", "th"], within: ["tr", "table"] },
};

/** Rich HTML as a tree of { name, attributes, children } and strings. */
function parseTree(source) {
  const root = { name: "", attributes: {}, children: [] };
  const open = [root];
  const close = (depth) => open.splice(depth);
  let text = "";
  const flush = () => {
    if (text) open.at(-1).children.push(decode(text));
    text = "";
  };
  for (let index = 0; index < source.length;) {
    const tag = source[index] === "<" ? tagAt(source, index) : null;
    if (!tag) {
      text += source[index++];
      continue;
    }
    index = tag.end;
    flush();
    if (tag.comment) continue;
    if (tag.closing) {
      const depth = open.findLastIndex((element) => element.name === tag.name);
      if (depth > 0) close(depth);
      continue;
    }
    if (tag.name in CLOSED_BY) {
      const { closes, within } = CLOSED_BY[tag.name];
      const depth = open.findLastIndex((element) =>
        closes.includes(element.name),
      );
      const limit = open.findLastIndex((element) =>
        within.includes(element.name),
      );
      if (depth > limit) close(depth);
    } else if (BLOCK_TAGS.has(tag.name) && open.at(-1).name === "p") {
      close(open.length - 1);
    }
    const element = {
      name: tag.name,
      attributes: tag.attributes,
      children: [],
    };
    open.at(-1).children.push(element);
    if (RAW_TAGS.has(tag.name) && !tag.alone) {
      const { inner, end } = elementEnd(source, tag);
      element.raw = decode(source.slice(index, inner)).trim();
      index = end;
    } else if (!tag.alone) {
      open.push(element);
    }
  }
  flush();
  return root.children;
}

/** The inline content of HTML nodes, as parts. */
function inlineParts(nodes, context) {
  return nodes.flatMap((node) =>
    typeof node === "string"
      ? node.replace(/[ \t\r\n\f]+/g, " ")
      : inlineElement(node, inlineParts(node.children, context), context),
  );
}

/** Collapses the spaces where two inline pieces meet. */
function htmlText(nodes, context) {
  return trimmed(finish(inlineParts(nodes, context)));
}

const childNamed = (nodes, name) =>
  nodes.find((node) => typeof node !== "string" && node.name === name);
const without = (nodes, ...names) =>
  nodes.filter(
    (node) => typeof node === "string" || !names.includes(node.name),
  );

/** The credit of a quote or caption: its <cite>. */
function creditOf(nodes, context) {
  const cite = childNamed(nodes, "cite");
  const credit = cite ? htmlText(cite.children, context) : "";
  return credit === "" ? {} : { credit };
}

function captionOf(nodes, context) {
  const caption = childNamed(nodes, "figcaption");
  if (!caption) return {};
  const text = htmlText(without(caption.children, "cite"), context);
  const credit = creditOf(caption.children, context);
  return text === "" && !credit.credit ? {} : { caption: { text, ...credit } };
}

const integer = (value, fallback) =>
  /^-?\d+$/.test(value ?? "") ? Number(value) : fallback;

function htmlList(element, context) {
  const items = element.children.filter((child) => child.name === "li");
  const ordered = element.name === "ol";
  const { attributes } = element;
  const reversed = flag(attributes, "reversed");
  let value = integer(attributes.start, reversed ? items.length : 1);
  return items.map((item) => {
    const checkbox = item.children.find(
      (child) => child.name === "input" && child.attributes.type === "checkbox",
    );
    const blocks = treeBlocks(without(item.children, "input"), context);
    if (ordered) value = integer(item.attributes.value, value);
    const type = item.attributes.type ?? attributes.type ?? "1";
    const made = listItem(blocks, {
      ordered: ordered && { type: /^[aAiI1]$/.test(type) ? type : "1", value },
      checked: checkbox ? flag(checkbox.attributes, "checked") : null,
    });
    value += reversed ? -1 : 1;
    return made;
  });
}

function htmlTable(element, context) {
  const rows = [];
  const read = (nodes) => {
    for (const node of nodes) {
      if (typeof node === "string") continue;
      if (node.name !== "tr") {
        if (node.name !== "caption") read(node.children);
        continue;
      }
      rows.push(
        node.children
          .filter((cell) => cell.name === "td" || cell.name === "th")
          .map((cell) =>
            tableCell(htmlText(cell.children, context), {
              header: cell.name === "th",
              align: cell.attributes.align,
              valign: cell.attributes.valign,
              colspan: integer(cell.attributes.colspan, 1),
              rowspan: integer(cell.attributes.rowspan, 1),
            }),
          ),
      );
    }
  };
  read(element.children);
  const title = childNamed(element.children, "caption");
  const caption = title ? htmlText(title.children, context) : "";
  return {
    type: "table",
    cells: rows,
    ...(caption === "" ? {} : { caption }),
    ...(flag(element.attributes, "bordered") ? { is_bordered: true } : {}),
    ...(flag(element.attributes, "striped") ? { is_striped: true } : {}),
    ...(flag(element.attributes, "compact") ? { is_compact: true } : {}),
  };
}

/** The text of a <pre>, whose spaces and line breaks stay. */
function preText(nodes) {
  return nodes
    .map((node) =>
      typeof node === "string"
        ? node
        : node.name === "br"
          ? "\n"
          : preText(node.children),
    )
    .join("");
}

/** The blocks one block element makes. */
function blockElement(element, context) {
  const { name, attributes, children } = element;
  const heading = /^h([1-6])$/.exec(name);
  if (heading) {
    const text = htmlText(children, context);
    return text === "" ? [] : [{ type: "heading", text, size: +heading[1] }];
  }
  if (MEDIA_TAGS.has(name)) {
    const parts = inlineElement(element, [], context);
    return parts[0] instanceof Media
      ? [context.media(parts[0].media)]
      : paragraphs(parts, context);
  }
  switch (name) {
    case "pre": {
      const code = childNamed(children, "code");
      const language = /(?:^|\s)language-(\S+)/.exec(
        code?.attributes.class ?? "",
      )?.[1];
      return preformatted(preText(children).replace(/^\n/, ""), language);
    }
    case "footer": {
      const text = htmlText(children, context);
      return text === "" ? [] : [{ type: "footer", text }];
    }
    case "tg-thinking":
      return [{ type: "thinking", text: htmlText(children, context) }];
    case "hr":
      return [{ type: "divider" }];
    case "tg-math-block":
      return element.raw
        ? [{ type: "mathematical_expression", expression: element.raw }]
        : [];
    case "ul":
    case "ol": {
      const items = htmlList(element, context);
      return items.length ? [{ type: "list", items }] : [];
    }
    case "blockquote": {
      const blocks = treeBlocks(without(children, "cite"), context);
      return blocks.length
        ? [
            quote(blocks, {
              expandable: flag(attributes, "expandable"),
              ...creditOf(children, context),
            }),
          ]
        : [];
    }
    case "aside": {
      const text = htmlText(without(children, "cite"), context);
      return text === ""
        ? []
        : [{ type: "pullquote", text, ...creditOf(children, context) }];
    }
    case "figure": {
      const blocks = treeBlocks(without(children, "figcaption"), context);
      const caption = captionOf(children, context);
      return blocks.map((block, index) =>
        index === blocks.length - 1 ? { ...block, ...caption } : block,
      );
    }
    case "tg-collage":
    case "tg-slideshow":
      return [
        {
          type: name.slice(3),
          blocks: treeBlocks(without(children, "figcaption"), context),
          ...captionOf(children, context),
        },
      ];
    case "table":
      return [htmlTable(element, context)];
    case "details": {
      const summary = childNamed(children, "summary");
      return [
        {
          type: "details",
          summary: summary ? htmlText(summary.children, context) : "",
          blocks: treeBlocks(without(children, "summary"), context),
          ...(flag(attributes, "open") ? { is_open: true } : {}),
        },
      ];
    }
    case "tg-map":
      return [
        mapBlock({
          latitude: Number(attributes.lat),
          longitude: Number(attributes.long),
          zoom: integer(attributes.zoom, 0),
          width: integer(attributes.width, 0),
          height: integer(attributes.height, 0),
        }),
      ];
    case "tg-button-row": {
      const buttons = children
        .filter((child) => child.name === "tg-button")
        .map((child) =>
          htmlButton(child.attributes, htmlText(child.children, context)),
        );
      if (!buttons.length) return [];
      const { align } = attributes;
      return [{ type: "buttons", buttons, ...(align ? { align } : {}) }];
    }
    default:
      return treeBlocks(children, context);
  }
}

/** The blocks of HTML nodes; inline ones next to each other are a paragraph. */
function treeBlocks(nodes, context) {
  const blocks = [];
  let run = [];
  const flush = () => {
    blocks.push(...paragraphs(inlineParts(run, context), context));
    run = [];
  };
  for (const node of nodes) {
    const button = typeof node !== "string" && node.name === "tg-button-row";
    if (
      typeof node !== "string" &&
      (button || BLOCK_TAGS.has(node.name)) &&
      !emojiImage(node)
    ) {
      flush();
      blocks.push(...blockElement(node, context));
    } else {
      run.push(node);
    }
  }
  flush();
  return blocks;
}

const emojiImage = (node) =>
  node.name === "img" && /^tg:\/\/emoji\?/i.test(node.attributes.src ?? "");

// ── Blocks ──────────────────────────────────────────────────────────────────

/** TDLib get_ordered_list_label. */
function orderedLabel(value, type) {
  if (/[aA]/.test(type) && value > 0) {
    let label = "";
    for (let left = value; left > 0; left = Math.floor((left - 1) / 26)) {
      label = String.fromCharCode(65 + ((left - 1) % 26)) + label;
    }
    return `${type === "a" ? label.toLowerCase() : label}.`;
  }
  if (/[iI]/.test(type) && value > 0 && value < 4000) {
    let label = "";
    let left = value;
    for (const [amount, digits] of [
      [1000, "M"],
      [900, "CM"],
      [500, "D"],
      [400, "CD"],
      [100, "C"],
      [90, "XC"],
      [50, "L"],
      [40, "XL"],
      [10, "X"],
      [9, "IX"],
      [5, "V"],
      [4, "IV"],
      [1, "I"],
    ]) {
      while (left >= amount) {
        label += digits;
        left -= amount;
      }
    }
    return `${type === "i" ? label.toLowerCase() : label}.`;
  }
  return `${value}.`;
}

/** A list item; an empty one holds an empty paragraph. */
function listItem(blocks, { ordered, checked }) {
  return {
    label: ordered ? orderedLabel(ordered.value, ordered.type) : "•",
    blocks: blocks.length ? blocks : [{ type: "paragraph", text: "" }],
    ...(checked === null ? {} : { has_checkbox: true }),
    ...(checked ? { is_checked: true } : {}),
    ...(ordered ? { type: ordered.type, value: ordered.value } : {}),
  };
}

function quote(blocks, { expandable = false, credit } = {}) {
  return {
    type: expandable ? "expandable_blockquote" : "blockquote",
    blocks,
    ...(credit === undefined ? {} : { credit }),
  };
}

function preformatted(text, language) {
  // A tab in code comes back as one space, as clean_input_string makes it.
  const clean = cleanInput(text.replace(/\n$/, ""));
  return clean.trim() === ""
    ? []
    : [{ type: "pre", text: clean, ...(language ? { language } : {}) }];
}

/** A cell as Client.cpp JsonRichTableCell writes it. */
function tableCell(
  text,
  { header = false, align, valign, colspan = 1, rowspan = 1 },
) {
  const known = (value, values, fallback) =>
    values.includes(value) ? value : fallback;
  return {
    ...(text === "" ? {} : { text }),
    ...(header ? { is_header: true } : {}),
    ...(colspan > 1 ? { colspan } : {}),
    ...(rowspan > 1 ? { rowspan } : {}),
    align: known(
      align,
      ["left", "center", "right"],
      header ? "center" : "left",
    ),
    valign: known(valign, ["top", "middle", "bottom"], "middle"),
  };
}

/**
 * A map, with TDLib's checks (WebPageBlock.cpp get_web_page_blocks).
 * UNVERIFIED: the zoom and size Telegram gives a map without them.
 */
function mapBlock({ latitude, longitude, zoom, width, height }) {
  const inRange = (value, limit) =>
    Number.isFinite(value) && Math.abs(value) <= limit;
  if (!inRange(latitude, 90) || !inRange(longitude, 180)) {
    fail("Invalid location specified");
  }
  if (
    zoom < 0 ||
    zoom > 24 ||
    width < 0 ||
    height < 0 ||
    width + height > 10000 ||
    width > height * 20 ||
    height > width * 20
  ) {
    fail("Invalid map properties specified");
  }
  return {
    type: "map",
    location: { latitude, longitude },
    zoom,
    width,
    height,
  };
}

/**
 * The blocks of a paragraph's parts. Media stands alone: it splits the text
 * around it, and keeps its caption only on a line of its own. A lone anchor
 * is an anchor block, and a lone formula in $$ a formula block.
 */
function paragraphs(parts, context) {
  const blocks = [];
  let run = [];
  const flush = () => {
    const text = trimmed(finish(run));
    run = [];
    if (text === "") return;
    if (text.type === "anchor") blocks.push(text);
    else blocks.push({ type: "paragraph", text });
  };
  const blank = (part) =>
    part === undefined ||
    part instanceof Break ||
    part instanceof Media ||
    (typeof part === "string" && part.trim() === "");
  parts.forEach((part, index) => {
    if (!(part instanceof Media)) {
      run.push(part);
      return;
    }
    flush();
    const { title, ...media } = part.media;
    const alone = blank(parts[index - 1]) && blank(parts[index + 1]);
    blocks.push({
      ...context.media(media),
      ...(title && alone ? { caption: { text: title } } : {}),
    });
  });
  flush();
  return blocks;
}

// ── Markdown: text ──────────────────────────────────────────────────────────

/** The punctuation a backslash escapes; before any other it stays as text. */
const ESCAPABLE = "!#$()*+-.=>[\\_`{|}~";

/**
 * The spans Telegram pairs on the source, left to right: the first closer
 * that fits ends the span, whatever is between. `||` and `==` stay on one
 * line, and only a space or tab as written keeps one from opening or closing.
 */
const PAIRS = {
  __proto__: null,
  "||": [/\|\|(?![ \t])([^\n]+?)(?<![ \t])\|\|/y, "spoiler"],
  "==": [/==(?![ \t])([^\n]+?)(?<![ \t])==/y, "marked"],
  "~~": [/~~(?!\s)([\s\S]+?)(?<!\s)~~/y, "strikethrough"],
};

const AUTOLINK = /<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*)>/iy;
const MAIL_AUTOLINK = /<([^\s<>:@]+@[^\s<>:@]+)>/y;
// A formula in dollars: no space inside its ends, no digit after it, so that
// "$5 and $6" is none. UNVERIFIED: which dollar signs Telegram pairs.
const MATH = /\$\$([^$]+)\$\$|\$(?![\s$])((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)/y;

/**
 * The "]" that closes the "[" at `start`; an escaped one closes it too.
 * Every pair of a source is found in one pass and kept in `context`, so
 * that a run of "[" is not walked once for each.
 */
function closingBracket(source, start, context) {
  let closes = context.brackets.get(source);
  if (!closes) {
    closes = new Map();
    const open = [];
    for (let index = 0; index < source.length; index++) {
      if (source[index] === "\\" && source[index + 1] !== "]") index += 1;
      else if (source[index] === "[") open.push(index);
      else if (source[index] === "]" && open.length) {
        closes.set(open.pop(), index);
      }
    }
    context.brackets.set(source, closes);
  }
  return closes.get(start) ?? -1;
}

/** `(target "title")` at `start`, read as written: it has no escapes. */
function linkTail(source, start) {
  if (source[start] !== "(") return null;
  let index = start + 1;
  while (/\s/.test(source[index] ?? "")) index += 1;
  let target = "";
  if (source[index] === "<") {
    const end = source.indexOf(">", index);
    if (end < 0) return null;
    target = source.slice(index + 1, end);
    index = end + 1;
  } else {
    let depth = 0;
    const from = index;
    for (; index < source.length && !/\s/.test(source[index]); index++) {
      if (source[index] === "(") depth += 1;
      else if (source[index] === ")" && depth-- === 0) break;
    }
    target = source.slice(from, index);
  }
  const rest = /\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)')?\s*\)/y;
  rest.lastIndex = index;
  const match = rest.exec(source);
  if (!match) return null;
  return {
    target: decode(target),
    title: match[1] ?? match[2] ?? "",
    end: rest.lastIndex,
  };
}

/** Emphasis of `*` and `_` in a run of parts (CommonMark's algorithm). */
function emphasize(parts) {
  // The parts read so far, with every span already made; the delimiters
  // among them are found through `openers`, the indexes of those that may
  // still open, so that neither a span nor a search walks the whole run.
  const done = [];
  const openers = [];
  for (const part of parts) {
    let closer = part;
    while (closer instanceof Delimiter && closer.canClose) {
      const at = openers.findLastIndex((index) => {
        const opener = done[index];
        return (
          opener.char === closer.char &&
          opener.length > 0 &&
          !(
            (opener.inside || closer.inside) &&
            (opener.total + closer.total) % 3 === 0 &&
            (opener.total % 3 !== 0 || closer.total % 3 !== 0)
          )
        );
      });
      if (at < 0) break;
      const start = openers[at];
      const opener = done[start];
      const strong = opener.length >= 2 && closer.length >= 2;
      const width = strong ? 2 : 1;
      const made = wrap(
        { type: strong ? "bold" : "italic" },
        finish(done.splice(start + 1)),
      );
      // Delimiters inside the span can no longer open.
      openers.length = at + 1;
      opener.length -= width;
      closer.length -= width;
      if (opener.length === 0) {
        done.pop();
        openers.pop();
      }
      done.push(made);
      // The rest of the closer is read again.
      if (closer.length === 0) closer = null;
    }
    if (closer === null) continue;
    if (closer instanceof Delimiter && closer.canOpen) {
      openers.push(done.length);
    }
    done.push(closer);
  }
  return done;
}

const isSpace = (char) => char === undefined || /\s/.test(char);
const isPunctuation = (char) => /[\p{P}\p{S}]/u.test(char ?? "");

/**
 * A run of `*` or `_`. Telegram pairs more than CommonMark's flanking rules
 * allow: `a* b*` is italic, and between spaces both open and close
 * (`2 * 3 * 4`).
 */
function delimiterAt(source, index) {
  const char = source[index];
  let end = index;
  while (source[end] === char) end += 1;
  const before = source[index - 1];
  const after = source[end];
  const left =
    !isSpace(after) &&
    (!isPunctuation(after) || isSpace(before) || isPunctuation(before));
  const right =
    !isSpace(before) &&
    (!isPunctuation(before) || isSpace(after) || isPunctuation(after));
  const opens = char === "*" ? left : left && (!right || isPunctuation(before));
  const closes =
    char === "*" ? right : right && (!left || isPunctuation(after));
  const between = before === " " && after === " ";
  return new Delimiter(char, end - index, {
    canOpen: opens || between || (char === "*" && after === " "),
    canClose: closes || between,
    // For CommonMark's rule of three.
    inside: opens && closes,
  });
}

/** Rich Markdown inside a block, as parts. */
function parseInline(source, context) {
  const parts = [];
  let text = "";
  const flush = () => {
    if (text) parts.push(text);
    text = "";
  };
  const add = (...made) => {
    flush();
    parts.push(...made);
  };
  const span = (type, inner) => {
    const inside = finish(parseInline(inner, context));
    add(inside === "" ? "" : wrap({ type }, inside));
  };
  for (let index = 0; index < source.length;) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "\\") {
      if (next === "\n") {
        // UNVERIFIED: a backslash before a line break, a hard one in GFM.
        add(new Break(true));
        index += 2;
      } else if (next !== undefined && ESCAPABLE.includes(next)) {
        text += next;
        index += 2;
      } else {
        text += char;
        index += 1;
      }
      continue;
    }
    if (char === "\n") {
      const spaces = /( *)$/.exec(text)[1].length;
      text = text.slice(0, text.length - spaces);
      add(new Break(spaces >= 2));
      index += 1;
      while (source[index] === " " || source[index] === "\t") index += 1;
      continue;
    }
    if (char === "&") {
      const reference = referenceAt(source, index);
      text += reference ? reference.text : char;
      index = reference ? reference.end : index + 1;
      continue;
    }
    if (char === "`") {
      const ticks = /`+/y;
      ticks.lastIndex = index;
      const [run] = ticks.exec(source);
      const from = index + run.length;
      const close = new RegExp(`(?<!\`)${run}(?!\`)`, "g");
      close.lastIndex = from;
      const end = close.exec(source)?.index;
      if (end === undefined) {
        text += run;
        index = from;
        continue;
      }
      let code = cleanInput(source.slice(from, end).replace(/\n/g, " "));
      if (/^ .* $/.test(code) && code.trim() !== "") code = code.slice(1, -1);
      add({ type: "code", text: code });
      index = end + run.length;
      continue;
    }
    const pair = PAIRS[char + next];
    if (pair) {
      const [pattern, type] = pair;
      pattern.lastIndex = index;
      const match = pattern.exec(source);
      if (match) {
        const end = pattern.lastIndex;
        span(type, match[1]);
        index = end;
        continue;
      }
    }
    if (char === "$") {
      MATH.lastIndex = index;
      const match = MATH.exec(source);
      if (match) {
        const expression = (match[1] ?? match[2]).trim();
        index = MATH.lastIndex;
        if (expression) add({ type: "mathematical_expression", expression });
        continue;
      }
    }
    if (char === "*" || char === "_") {
      const delimiter = delimiterAt(source, index);
      add(delimiter);
      index += delimiter.length;
      continue;
    }
    if (char === "<") {
      const end = angleAt(source, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    if (char === "[" || (char === "!" && next === "[")) {
      const end = bracketAt(source, index);
      if (end !== null) {
        index = end;
        continue;
      }
    }
    text += char;
    index += 1;
  }
  flush();
  return emphasize(parts).map((part) =>
    typeof part === "string" ? cleanInput(part) : part,
  );

  /** An autolink or an HTML tag at "<"; the index after it, or null. */
  function angleAt(from, index) {
    AUTOLINK.lastIndex = index;
    const link = AUTOLINK.exec(from);
    if (link) {
      const node = linkNode(link[1], context.user);
      // Its URL stays as it is written.
      if (node?.url) node.url = link[1];
      add(node ? linked(node, link[1]) : link[1]);
      return AUTOLINK.lastIndex;
    }
    MAIL_AUTOLINK.lastIndex = index;
    const mail = MAIL_AUTOLINK.exec(from);
    if (mail && isEmailAddress(mail[1])) {
      add({ type: "email_address", text: mail[1], email_address: mail[1] });
      return MAIL_AUTOLINK.lastIndex;
    }
    const tag = tagAt(from, index);
    if (!tag) return null;
    if (tag.comment) return tag.end;
    if (tag.closing) {
      flush();
      const opened = parts.findLastIndex(
        (part) => part instanceof OpenTag && part.tag.name === tag.name,
      );
      if (opened >= 0) {
        const [open, ...inner] = parts.splice(opened);
        parts.push(...inlineElement(open.tag, emphasize(inner), context));
      }
      return tag.end;
    }
    if (tag.name === "tg-math" && !tag.alone) {
      const { inner, end } = elementEnd(from, tag);
      const raw = decode(from.slice(tag.end, inner)).trim();
      add(...inlineElement({ ...tag, raw }, [], context));
      return end;
    }
    if (tag.alone) add(...inlineElement(tag, [], context));
    else add(new OpenTag(tag));
    return tag.end;
  }

  /** A link, image or footnote at "["; the index after it, or null. */
  function bracketAt(from, index) {
    const image = from[index] === "!";
    const start = image ? index + 1 : index;
    const close = closingBracket(from, start, context);
    if (close < 0) return null;
    const label = from.slice(start + 1, close);
    const footnote = /^\^([^\s\]]+)$/.exec(label)?.[1];
    if (footnote && !image && context.footnotes.has(footnote)) {
      add(footnoteLink(footnote, context));
      return close + 1;
    }
    let tail = linkTail(from, close + 1);
    if (!tail) {
      const second =
        from[close + 1] === "["
          ? closingBracket(from, close + 1, context)
          : -1;
      const given = second < 0 ? "" : from.slice(close + 2, second);
      const definition = context.definitions.get(labelKey(given || label));
      if (!definition) return null;
      tail = { ...definition, end: (second < 0 ? close : second) + 1 };
    }
    if (image) {
      const node = emojiOrTimeEntity(tail.target);
      const alt = finish(parseInline(label, context));
      if (node?.type === "custom_emoji") {
        add(customEmoji(node.custom_emoji_id, alt));
      } else if (node) {
        add(alt === "" ? "" : wrap(node, alt));
      } else {
        const title = tail.title
          ? trimmed(finish(parseInline(tail.title, context)))
          : "";
        add(new Media({ src: tail.target, tag: null, title }));
      }
      return tail.end;
    }
    const node = linkNode(tail.target, context.user);
    if (!node) return null;
    const inside = finish(parseInline(label, context));
    // UNVERIFIED: a link without a text, which is left out here.
    if (inside !== "") add(linked(node, inside));
    return tail.end;
  }
}

const labelKey = (label) => label.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * A footnote reference: its number, raised, linked to the definition.
 * UNVERIFIED: the exact objects Telegram makes; only that a footnote works
 * and costs a superscript, an anchor and a link is known.
 */
function footnoteLink(name, context) {
  const number = [...context.footnotes.keys()].indexOf(name) + 1;
  return {
    type: "superscript",
    text: { type: "url", text: String(number), url: `#${name}` },
  };
}

// ── Markdown: blocks ────────────────────────────────────────────────────────

const HEADING = /^ {0,3}(#{1,6})(?=[ \t]|$)[ \t]*(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const FENCE = /^( {0,3})(`{3,}(?=[^`]*$)|~{3,})[ \t]*([^\s`]*)/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-+*]|(\d{1,9})([.)]))(?:([ \t]+)(.*)|[ \t]*)$/;
const DEFINITION =
  /^ {0,3}\[([^\]^][^\]]*)\]:[ \t]*(\S+)(?:[ \t]+(?:"([^"]*)"|'([^']*)'))?[ \t]*$/;
const FOOTNOTE = /^ {0,3}\[\^([^\s\]]+)\]:[ \t]*(.*)$/;
const DELIMITER_ROW =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
const isBlank = (line) => /^[ \t]*$/.test(line);

/** The spaces a line starts with, a tab going to the next multiple of 4. */
function indentOf(line) {
  let width = 0;
  for (const char of line) {
    if (char === " ") width += 1;
    else if (char === "\t") width += 4 - (width % 4);
    else break;
  }
  return width;
}

/** A line without `width` columns of its indent. */
function dedent(line, width) {
  const indent = indentOf(line);
  const rest = line.replace(/^[ \t]+/, "");
  return " ".repeat(Math.max(0, indent - width)) + rest;
}

/** The block element a line starts with, or null. */
function blockTag(line) {
  const start = /^ {0,3}</.exec(line);
  if (!start) return null;
  const name = /^ {0,3}<([a-z][a-z0-9-]*)(?=[\s/>])/i
    .exec(line)?.[1]
    .toLowerCase();
  return name &&
    BLOCK_TAGS.has(name) &&
    !/^\s*<img[^>]*tg:\/\/emoji/i.test(line)
    ? name
    : null;
}

/**
 * The cells of a table row. `\|` is a pipe, and pipes next to each other
 * separate once: `| ||c|| |` is an empty cell and "c".
 */
function rowCells(line) {
  const cells = [""];
  const row = line.trim().replace(/^\|/, "");
  for (let index = 0; index < row.length; index++) {
    if (row[index] === "\\" && row[index + 1] === "|") {
      cells[cells.length - 1] += "\\|";
      index += 1;
    } else if (row[index] === "|") {
      while (row[index + 1] === "|") index += 1;
      cells.push("");
    } else {
      cells[cells.length - 1] += row[index];
    }
  }
  if (cells.length > 1 && cells.at(-1).trim() === "") cells.pop();
  return cells.map((cell) => cell.trim());
}

/** Whether a table starts at a line: a header row, then a delimiter row. */
function tableAt(lines, index) {
  const [header, delimiter] = [lines[index], lines[index + 1]];
  return (
    header.includes("|") &&
    delimiter !== undefined &&
    delimiter.includes("-") &&
    DELIMITER_ROW.test(delimiter) &&
    rowCells(header).length === rowCells(delimiter).length
  );
}

/** Whether a line starts a block that ends a paragraph before it. */
function interrupts(lines, index) {
  const line = lines[index];
  const item = ITEM.exec(line);
  return (
    HEADING.test(line) ||
    RULE.test(line) ||
    FENCE.test(line) ||
    QUOTE.test(line) ||
    (item !== null && !!item[6] && (!item[3] || item[3] === "1")) ||
    /^ {0,3}\$\$/.test(line) ||
    blockTag(line) !== null ||
    tableAt(lines, index)
  );
}

/** Rich Markdown lines as blocks. */
function parseLines(lines, context) {
  const blocks = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (isBlank(line)) {
      index += 1;
      continue;
    }
    index = blockAt(index) ?? paragraphAt(index);
  }
  return blocks;

  /** Reads the block other than a paragraph at a line; the line after it. */
  function blockAt(from) {
    const line = lines[from];
    if (indentOf(line) >= 4) {
      let end = from;
      while (
        end < lines.length &&
        (isBlank(lines[end]) || indentOf(lines[end]) >= 4)
      ) {
        end += 1;
      }
      const code = lines.slice(from, end).map((each) => dedent(each, 4));
      while (code.length && isBlank(code.at(-1))) code.pop();
      blocks.push(...preformatted(code.join("\n")));
      return end;
    }
    const fence = FENCE.exec(line);
    if (fence) return fenceAt(from, fence);
    const heading = HEADING.exec(line);
    if (heading) {
      const text = inlineText(heading[2]);
      if (text !== "") {
        blocks.push({ type: "heading", text, size: heading[1].length });
      }
      return from + 1;
    }
    if (RULE.test(line)) {
      blocks.push({ type: "divider" });
      return from + 1;
    }
    if (QUOTE.test(line)) return quoteAt(from);
    if (ITEM.test(line)) return listAt(from);
    if (/^ {0,3}\$\$/.test(line)) {
      const end = mathAt(from);
      if (end !== null) return end;
    }
    if (blockTag(line)) return htmlAt(from);
    if (tableAt(lines, from)) return rowsAt(from);
    const footnote = FOOTNOTE.exec(line);
    if (footnote) {
      let end = from + 1;
      while (
        end < lines.length &&
        !isBlank(lines[end]) &&
        !FOOTNOTE.test(lines[end]) &&
        !interrupts(lines, end)
      ) {
        end += 1;
      }
      const [, name, first] = footnote;
      if (!context.footnotes.has(name)) context.footnotes.set(name, true);
      const text = inlineText(
        [first, ...lines.slice(from + 1, end)].join("\n"),
      );
      // UNVERIFIED: where Telegram puts a definition, and in what block.
      if (text !== "") {
        blocks.push({
          type: "paragraph",
          text: wrap({ type: "reference", name }, text),
        });
      }
      return end;
    }
    const definition = DEFINITION.exec(line);
    if (definition) {
      const [, label, target, double, single] = definition;
      const key = labelKey(label);
      if (!context.definitions.has(key)) {
        context.definitions.set(key, {
          target: decode(target.replace(/^<(.*)>$/, "$1")),
          title: double ?? single ?? "",
        });
      }
      return from + 1;
    }
    return null;
  }

  function inlineText(source) {
    return trimmed(finish(parseInline(source, context)));
  }

  function fenceAt(from, [, indent, marks, info]) {
    const close = new RegExp(`^ {0,3}${marks[0]}{${marks.length},}[ \\t]*$`);
    let end = from + 1;
    while (end < lines.length && !close.test(lines[end])) end += 1;
    const code = lines
      .slice(from + 1, end)
      .map((each) =>
        each.slice(Math.min(indent.length, /^ */.exec(each)[0].length)),
      )
      .join("\n");
    if (info === "math") {
      if (code.trim()) {
        blocks.push({
          type: "mathematical_expression",
          expression: code.trim(),
        });
      }
    } else {
      blocks.push(...preformatted(code, info));
    }
    return end + 1;
  }

  /** A quote goes on, also without ">", up to a blank line or a new block. */
  function quoteAt(from) {
    const inner = [];
    let fenced = null;
    let end = from;
    for (; end < lines.length; end++) {
      const line = lines[end];
      const marked = QUOTE.exec(line);
      if (!marked) {
        if (isBlank(line) || fenced || interrupts(lines, end)) break;
        inner.push(line);
        continue;
      }
      const content = line.slice(marked[0].length);
      const fence = FENCE.exec(content);
      if (fence && !fenced) fenced = fence[2][0];
      else if (fence && fence[2][0] === fenced && !fence[3]) fenced = null;
      inner.push(content);
    }
    const quoted = parseLines(inner, context);
    if (quoted.length) blocks.push(quote(quoted));
    return end;
  }

  function listAt(from) {
    const [, , marker, number, dot] = ITEM.exec(lines[from]);
    const kind = number ? dot : marker;
    let value = Number(number ?? 0);
    const items = [];
    let at = from;
    while (at < lines.length) {
      const item = ITEM.exec(lines[at]);
      if (!item || RULE.test(lines[at])) break;
      if ((item[3] ? item[4] : item[2]) !== kind) break;
      const lead = item[1].length + item[2].length;
      // Five spaces or more after the marker start indented code.
      const gap = item[5] ? indentOf(item[5]) : 1;
      const width = lead + (gap > 4 ? 1 : gap);
      const inner = [
        item[6] === undefined
          ? ""
          : " ".repeat(gap > 4 ? gap - 1 : 0) + item[6],
      ];
      let end = at + 1;
      let fenced = FENCE.exec(inner[0])?.[2][0] ?? null;
      for (; end < lines.length; end++) {
        const line = lines[end];
        if (isBlank(line)) {
          // An item can start with one blank line at most.
          if (inner.length === 1 && isBlank(inner[0])) break;
          inner.push("");
          continue;
        }
        if (indentOf(line) >= width) {
          const content = dedent(line, width);
          const fence = FENCE.exec(content);
          if (fence && !fenced) fenced = fence[2][0];
          else if (fence && fence[2][0] === fenced && !fence[3]) fenced = null;
          inner.push(content);
          continue;
        }
        // A paragraph goes on without its indent.
        if (
          fenced ||
          isBlank(inner.at(-1)) ||
          ITEM.test(line) ||
          interrupts(lines, end)
        ) {
          break;
        }
        inner.push(line.trimStart());
      }
      const task = /^\[([ xX])\][ \t]+(?=\S)/.exec(inner[0]);
      if (task) inner[0] = inner[0].slice(task[0].length);
      items.push(
        listItem(parseLines(inner, context), {
          ordered: number ? { type: "1", value } : null,
          checked: task ? task[1] !== " " : null,
        }),
      );
      value += 1;
      at = end;
      while (at < lines.length && isBlank(lines[at])) at += 1;
    }
    blocks.push({ type: "list", items });
    return at;
  }

  /** A formula in $$, alone in its block. */
  function mathAt(from) {
    const source = lines.slice(from).join("\n");
    const match = /^ {0,3}\$\$([\s\S]*?)\$\$[ \t]*(?:\n|$)/.exec(source);
    if (!match || /\n[ \t]*\n/.test(match[1]) || !match[1].trim()) return null;
    blocks.push({
      type: "mathematical_expression",
      expression: match[1].trim(),
    });
    return from + match[0].replace(/\n$/, "").split("\n").length;
  }

  /**
   * An HTML block. Markdown is read inside <details>, <tg-collage> and
   * <tg-slideshow> only.
   */
  function htmlAt(from) {
    const source = lines.slice(from).join("\n");
    const start = source.indexOf("<");
    const tag = tagAt(source, start);
    if (!tag || tag.closing) return null;
    const { inner, end } = tag.alone
      ? { inner: tag.end, end: tag.end }
      : elementEnd(source, tag);
    const content = source.slice(tag.end, inner);
    if (["details", "tg-collage", "tg-slideshow"].includes(tag.name)) {
      const name = tag.name === "details" ? "summary" : "figcaption";
      const found = ownChild(content, name);
      const body = found
        ? `${content.slice(0, found.start)}\n${content.slice(found.end)}`
        : content;
      const inside = parseLines(body.split("\n"), context);
      if (tag.name === "details") {
        blocks.push({
          type: "details",
          summary: found ? inlineText(content.slice(found.from, found.to)) : "",
          blocks: inside,
          ...(flag(tag.attributes, "open") ? { is_open: true } : {}),
        });
      } else {
        blocks.push({
          type: tag.name.slice(3),
          blocks: inside,
          ...(found
            ? captionOf(
                parseTree(content.slice(found.start, found.end)),
                context,
              )
            : {}),
        });
      }
    } else {
      blocks.push(...treeBlocks(parseTree(source.slice(start, end)), context));
    }
    // Text after the element on its last line is read as a line of its own.
    const used = source.slice(0, end).split("\n").length;
    const rest = source.slice(end).split("\n", 1)[0];
    if (rest.trim() === "") return from + used;
    lines = [
      ...lines.slice(0, from + used - 1),
      rest,
      ...lines.slice(from + used),
    ];
    return from + used - 1;
  }

  /** A table; Telegram gives it borders and stripes. */
  function rowsAt(from) {
    const aligns = rowCells(lines[from + 1]).map((cell) =>
      cell.startsWith(":") && cell.endsWith(":")
        ? "center"
        : cell.startsWith(":")
          ? "left"
          : cell.endsWith(":")
            ? "right"
            : undefined,
    );
    const row = (line, header) => {
      const cells = rowCells(line);
      return aligns.map((align, column) =>
        tableCell(inlineText(cells[column] ?? ""), { header, align }),
      );
    };
    const cells = [row(lines[from], true)];
    let end = from + 2;
    while (
      end < lines.length &&
      !isBlank(lines[end]) &&
      (lines[end].includes("|") || !interrupts(lines, end))
    ) {
      cells.push(row(lines[end], false));
      end += 1;
    }
    blocks.push({ type: "table", cells, is_bordered: true, is_striped: true });
    return end;
  }

  function paragraphAt(from) {
    let end = from + 1;
    while (end < lines.length && !isBlank(lines[end])) {
      const underline = /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[end]);
      if (underline) {
        const text = inlineText(lines.slice(from, end).join("\n"));
        if (text !== "") {
          const size = underline[1][0] === "=" ? 1 : 2;
          blocks.push({ type: "heading", text, size });
        }
        return end + 1;
      }
      if (interrupts(lines, end)) break;
      end += 1;
    }
    const source = lines
      .slice(from, end)
      .join("\n")
      .replace(/^[ \t]+/, "");
    blocks.push(...paragraphs(parseInline(source, context), context));
    return end;
  }
}

/**
 * The blocks of Rich Markdown. It is read twice: a link or footnote may come
 * before its definition.
 */
export function markdownBlocks(source, { media, user }) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const context = {
    brackets: new Map(),
    definitions: new Map(),
    footnotes: new Map(),
    media: () => ({ type: "divider" }),
    user,
  };
  parseLines(lines, context);
  return parseLines(lines, { ...context, media });
}

/** The blocks of Rich HTML. */
export function htmlBlocks(source, { media, user }) {
  return treeBlocks(parseTree(source.replace(/\r\n?/g, "\n")), { media, user });
}

// ── Input blocks ────────────────────────────────────────────────────────────

const missing = (name) => fail(`Can't find field "${name}"`);
const ofType = (name, type) => fail(`Field "${name}" must be of type ${type}`);

function stringField(object, name, { optional = false } = {}) {
  const value = object[name];
  if (value === undefined || (optional && value === null)) {
    return optional ? "" : missing(name);
  }
  if (typeof value === "number") return String(value);
  return typeof value === "string" ? value : ofType(name, "String");
}

function integerField(object, name, { optional = false } = {}) {
  const value = object[name];
  if (value === undefined || (optional && value === null)) {
    return optional ? 0 : missing(name);
  }
  if (!["number", "string"].includes(typeof value)) ofType(name, "Number");
  if (!/^-?\d+$/.test(String(value))) {
    fail(`Field "${name}" must be a valid Number`);
  }
  return Number(value);
}

function booleanField(object, name) {
  const value = object[name];
  if (value === undefined || value === null) return false;
  return typeof value === "boolean" ? value : ofType(name, "Boolean");
}

function objectField(object, name) {
  const value = object[name];
  if (value === undefined) return missing(name);
  return isObject(value) ? value : ofType(name, "Object");
}

/** Client.cpp get_array: null is an empty list. */
function listOf(value, className, read) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) fail(`Expected an Array of ${className}`);
  return value.map((item) => {
    try {
      return read(item);
    } catch (error) {
      if (!(error instanceof RichMessageError)) throw error;
      return fail(`Can't parse ${className}: ${error.message}`);
    }
  });
}

const TEXT_STYLES = new Set([
  "bold",
  "italic",
  "underline",
  "strikethrough",
  "spoiler",
  "code",
  "subscript",
  "superscript",
  "marked",
]);

/** Text types whose value the bot gives, by the field it is in. */
const TEXT_VALUES = {
  __proto__: null,
  url: "url",
  email_address: "email_address",
  phone_number: "phone_number",
  reference: "name",
};

/** A RichText a bot gives (Client.cpp get_rich_text). */
function readText(value, context) {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return cleanInput(value);
  if (Array.isArray(value)) return value.map((each) => readText(each, context));
  if (!isObject(value)) return fail("Invalid rich text specified");
  const type = stringField(value, "type");
  const text = () => readText(value.text, context);
  if (TEXT_STYLES.has(type)) return { type, text: text() };
  if (type in TEXT_VALUES) {
    const field = TEXT_VALUES[type];
    return { type, text: text(), [field]: stringField(value, field) };
  }
  switch (type) {
    // Their values come from their text, not from the fields a bot gives.
    case "mention":
    case "hashtag":
    case "cashtag":
    case "ton_address":
    case "bot_command":
    case "bank_card_number": {
      const inner = text();
      const { type: _, ...found } = foundNode(type, richTextString(inner));
      return { type, text: inner, ...found };
    }
    case "date_time": {
      const inner = text();
      const unix = integerField(value, "unix_time");
      const format = givenDateTimeFormat(
        stringField(value, "date_time_format", { optional: true }),
      );
      // Client.cpp get_date_time_formatting_type.
      if (format === null) fail("Invalid date-time format specified");
      return {
        type,
        text: inner,
        unix_time: unix,
        date_time_format: format,
      };
    }
    case "text_mention": {
      const inner = text();
      const user = context.user(integerField(objectField(value, "user"), "id"));
      return user ? { type, text: inner, user } : inner;
    }
    case "custom_emoji": {
      const id = stringField(value, "custom_emoji_id");
      const alternative = stringField(value, "alternative_text");
      context.later.push(() => {
        if (!/^-?[1-9]\d*$/.test(id)) {
          fail("Invalid custom emoji identifier specified");
        }
        customEmoji(id, alternative);
      });
      return { type, custom_emoji_id: id, alternative_text: alternative };
    }
    case "mathematical_expression":
      return { type, expression: stringField(value, "expression") };
    case "reference_link": {
      const inner = text();
      const name = stringField(value, "reference_name");
      return { type: "url", text: inner, url: `#${encodeURIComponent(name)}` };
    }
    case "anchor":
      return { type, name: stringField(value, "name") };
    case "anchor_link": {
      const inner = text();
      const name = stringField(value, "anchor_name");
      return { type: "url", text: inner, url: `#${encodeURIComponent(name)}` };
    }
    case "button":
      return { type, button: readButton(value.button, context) };
    default:
      return fail("Unsupported rich text type");
  }
}

/**
 * What a button does (Client.cpp get_inline_keyboard_button_type): the first
 * of these it has, an empty url or callback_data being none.
 */
function readAction(value, context) {
  const url = stringField(value, "url", { optional: true });
  if (url) return { url };
  const data = stringField(value, "callback_data", { optional: true });
  if (data) {
    context.later.push(() => {
      if (Buffer.byteLength(data) > 64) fail("BUTTON_DATA_INVALID");
    });
    return { callback_data: data };
  }
  if (value.switch_inline_query !== undefined) {
    return { switch_inline_query: stringField(value, "switch_inline_query") };
  }
  if (value.switch_inline_query_chosen_chat !== undefined) {
    const chosen = objectField(value, "switch_inline_query_chosen_chat");
    return {
      switch_inline_query_chosen_chat: {
        query: stringField(chosen, "query", { optional: true }),
        allow_user_chats: booleanField(chosen, "allow_user_chats"),
        allow_bot_chats: booleanField(chosen, "allow_bot_chats"),
        allow_group_chats: booleanField(chosen, "allow_group_chats"),
        allow_channel_chats: booleanField(chosen, "allow_channel_chats"),
      },
    };
  }
  const current = "switch_inline_query_current_chat";
  if (value[current] !== undefined) {
    return { [current]: stringField(value, current) };
  }
  if (value.login_url !== undefined) {
    const login = objectField(value, "login_url");
    const target = stringField(login, "url");
    if (stringField(login, "bot_username", { optional: true })) {
      fail("Bot username must be empty for login_url buttons in rich messages");
    }
    return { login_url: { url: target } };
  }
  if (value.web_app !== undefined) {
    const app = objectField(value, "web_app");
    return { web_app: { url: stringField(app, "url") } };
  }
  if (value.copy_text !== undefined) {
    const copied = objectField(value, "copy_text");
    return { copy_text: { text: stringField(copied, "text") } };
  }
  if (value.disabled !== undefined) return { disabled: {} };
  return fail("Text buttons are not allowed in the inline keyboard");
}

/** A RichMessageButton a bot gives (Client.cpp get_inline_button). */
function readButton(value, context) {
  if (!isObject(value)) fail("InlineButton must be an Object");
  const text = readText(value.text, context);
  const style = stringField(value, "style", { optional: true }).toLowerCase();
  if (
    !["", "default", "danger", "success", "primary", "link"].includes(style)
  ) {
    fail("Invalid button style specified");
  }
  return shownButton({
    text,
    ...(["", "default"].includes(style) ? {} : { style }),
    ...readAction(value, context),
  });
}

/** Optional rich text, left out when it is empty. */
const optionalText = (name, text) => (text === "" ? {} : { [name]: text });

function readCaption(value, context) {
  if (value === undefined || value === null) return {};
  if (!isObject(value)) fail("RichBlockCaption must be an object");
  const text = readText(value.text, context);
  const credit = readText(value.credit, context);
  return text === "" && credit === ""
    ? {}
    : { caption: { text, ...optionalText("credit", credit) } };
}

function readCell(value, context) {
  if (!isObject(value)) fail("RichBlockTableCell must be an object");
  const text = readText(value.text, context);
  const header = booleanField(value, "is_header");
  const colspan = integerField(value, "colspan", { optional: true });
  const rowspan = integerField(value, "rowspan", { optional: true });
  const align = stringField(value, "align", { optional: true });
  if (!["", "left", "center", "right"].includes(align)) {
    fail("Invalid horizontal alignment specified");
  }
  const valign = stringField(value, "valign", { optional: true });
  if (!["", "top", "middle", "bottom"].includes(valign)) {
    fail("Invalid vertical alignment specified");
  }
  context.later.push(() => {
    if (colspan < 0) fail("Invalid table cell colspan specified");
    if (rowspan < 0) fail("Invalid table cell rowspan specified");
  });
  return tableCell(text, { header, align, valign, colspan, rowspan });
}

function readItem(value, context) {
  if (!isObject(value)) fail("Object expected as InputRichBlockListItem");
  const blocks = readBlocks(value.blocks, context);
  const hasCheckbox = booleanField(value, "has_checkbox");
  const isChecked = booleanField(value, "is_checked");
  const number = integerField(value, "value", { optional: true });
  const type = stringField(value, "type", { optional: true });
  context.later.push(() => {
    if (type && !/^[aAiI1]$/.test(type)) {
      fail("Invalid list item type specified");
    }
  });
  return {
    ...listItem([], {
      ordered: type ? { type, value: number } : null,
      checked: hasCheckbox ? isChecked : null,
    }),
    blocks,
  };
}

const MEDIA_BLOCKS = [
  "animation",
  "audio",
  "document",
  "photo",
  "video",
  "voice_note",
];

/**
 * Blocks a bot gives, as the Bot API server reads them. What only TDLib
 * checks, once the chat is known, waits in `context.later`.
 */
function readBlocks(value, context) {
  return listOf(value, "InputRichBlock", (block) => readBlock(block, context));
}

function readBlock(value, context) {
  if (!isObject(value)) fail("Object expected as InputRichMessageBlock");
  const type = stringField(value, "type");
  const text = (name = "text") => readText(value[name], context);
  switch (type) {
    case "heading": {
      const inner = text();
      const size = integerField(value, "size");
      context.later.push(() => {
        if (size < 1 || size > 6)
          fail("Invalid section heading size specified");
      });
      return { type, text: inner, size };
    }
    case "paragraph":
    case "footer":
    case "thinking":
      return { type, text: text() };
    case "pre": {
      const inner = text();
      const language = stringField(value, "language", { optional: true });
      return { type, text: inner, ...(language ? { language } : {}) };
    }
    case "divider":
      return { type };
    case "mathematical_expression":
      return { type, expression: stringField(value, "expression") };
    case "anchor":
      return { type, name: stringField(value, "name") };
    case "list": {
      const items = listOf(value.items, "InputRichBlockListItem", (item) =>
        readItem(item, context),
      );
      context.later.push(() => {
        if (!items.length) fail("List must be non-empty");
        if (new Set(items.map((item) => item.type === undefined)).size > 1) {
          fail("List must be either ordered or unordered");
        }
      });
      return { type, items };
    }
    case "blockquote":
    case "expandable_blockquote": {
      const blocks = readBlocks(value.blocks, context);
      if (
        type === "expandable_blockquote" &&
        !blocks.length &&
        value.text !== undefined
      ) {
        blocks.push({ type: "paragraph", text: text() });
      }
      return { type, blocks, ...optionalText("credit", text("credit")) };
    }
    case "pullquote": {
      const inner = text();
      return { type, text: inner, ...optionalText("credit", text("credit")) };
    }
    case "collage":
    case "slideshow": {
      const blocks = readBlocks(value.blocks, context);
      return { type, blocks, ...readCaption(value.caption, context) };
    }
    case "table": {
      if (value.cells === undefined) missing("cells");
      if (!Array.isArray(value.cells)) ofType("cells", "Array");
      const cells = value.cells.map((row) =>
        listOf(row, "PageBlockTableCell", (cell) => readCell(cell, context)),
      );
      const caption = text("caption");
      const flags = ["is_bordered", "is_striped", "is_compact"].filter((name) =>
        booleanField(value, name),
      );
      return {
        type,
        cells,
        ...optionalText("caption", caption),
        ...Object.fromEntries(flags.map((name) => [name, true])),
      };
    }
    case "details": {
      const summary = text("summary");
      const blocks = readBlocks(value.blocks, context);
      return {
        type,
        summary,
        blocks,
        ...(booleanField(value, "is_open") ? { is_open: true } : {}),
      };
    }
    case "map": {
      const location = objectField(value, "location");
      const degrees = (name) => {
        if (location[name] === undefined) missing(name);
        return Number(location[name]);
      };
      const map = {
        latitude: degrees("latitude"),
        longitude: degrees("longitude"),
        zoom: integerField(value, "zoom", { optional: true }),
        width: integerField(value, "width", { optional: true }),
        height: integerField(value, "height", { optional: true }),
      };
      const block = { type };
      const caption = readCaption(value.caption, context);
      context.later.push(() => Object.assign(block, mapBlock(map), caption));
      return block;
    }
    case "buttons": {
      if (value.buttons === undefined) missing("buttons");
      if (!Array.isArray(value.buttons)) ofType("buttons", "Array");
      const buttons = listOf(value.buttons, "RichMessageButton", (button) =>
        readButton(button, context),
      );
      const align = stringField(value, "align", { optional: true });
      if (!["", "left", "center", "right"].includes(align)) {
        fail("Invalid horizontal alignment specified");
      }
      context.later.push(() => {
        if (!buttons.length) fail("Button row must be non-empty");
      });
      return { type, buttons, ...(align ? { align } : {}) };
    }
    default: {
      if (!MEDIA_BLOCKS.includes(type)) fail(`type "${type}" is unsupported`);
      const input = objectField(value, type);
      const given = stringField(input, "type");
      if (given !== type) {
        fail(`Unexpected media type "${given}" for block "${type}"`);
      }
      const resolve = context.input(input);
      const caption = readCaption(value.caption, context);
      booleanField(input, "has_spoiler");
      const block = { type };
      context.later.push(() => Object.assign(block, resolve(), caption));
      return block;
    }
  }
}

// ── Walks and limits ────────────────────────────────────────────────────────

/** The blocks inside a block. */
const blocksIn = (block) => [
  ...(block.blocks ?? []),
  ...(block.items ?? []).flatMap((item) => item.blocks),
];

function visitBlocks(blocks, visit) {
  for (const block of blocks) {
    visit(block);
    visitBlocks(blocksIn(block), visit);
  }
}

/** Every place a block holds a RichText, as [holder, field]. */
function textFieldsOf(block) {
  const fields = [];
  const take = (holder, ...names) => {
    for (const name of names) {
      const value = holder?.[name];
      if (value === undefined || (name === "caption" && isCaption(value))) {
        continue;
      }
      fields.push([holder, name]);
    }
  };
  // An expandable quote's text repeats its paragraph (addQuoteText).
  if (block.type !== "expandable_blockquote") take(block, "text");
  take(block, "summary", "credit", "caption");
  if (isCaption(block.caption)) take(block.caption, "text", "credit");
  for (const cell of (block.cells ?? []).flat()) take(cell, "text");
  for (const button of block.buttons ?? []) take(button, "text");
  return fields;
}

/** Media captions are objects of text and credit, a table's is a RichText. */
const isCaption = (value) => isObject(value) && value.type === undefined;

function visitTexts(blocks, visit) {
  const walk = (text) => {
    if (Array.isArray(text)) text.forEach(walk);
    else if (isObject(text)) {
      visit(text);
      walk(text.text);
      if (text.type === "button") walk(text.button.text);
    }
  };
  visitBlocks(blocks, (block) => {
    for (const [holder, name] of textFieldsOf(block)) walk(holder[name]);
  });
}

/** The characters a rich message shows, a line for each piece of a block. */
export function richMessageText(message) {
  const lines = [];
  visitBlocks(message?.blocks ?? [], (block) => {
    if (block.type === "mathematical_expression") lines.push(block.expression);
    for (const [holder, name] of textFieldsOf(block)) {
      const text = richTextString(holder[name]);
      if (text) lines.push(text);
    }
  });
  return lines.join("\n");
}

/** Every button of a rich message, in its rows and texts, top to bottom. */
export function richMessageButtons(message) {
  const buttons = [];
  const press = (button) => {
    buttons.push(button);
    read(button.text);
  };
  const read = (text) => {
    if (Array.isArray(text)) text.forEach(read);
    else if (text?.type === "button") press(text.button);
    else if (isObject(text)) read(text.text);
  };
  const walk = (block) => {
    // An expandable quote's text repeats its paragraph (addQuoteText).
    if (block.type !== "expandable_blockquote") read(block.text);
    read(block.summary);
    // A table's caption is above it, and any other below what it is of.
    if (!isCaption(block.caption)) read(block.caption);
    for (const cell of (block.cells ?? []).flat()) read(cell.text);
    (block.buttons ?? []).forEach(press);
    blocksIn(block).forEach(walk);
    read(block.credit);
    if (isCaption(block.caption)) {
      read(block.caption.text);
      read(block.caption.credit);
    }
  };
  (message?.blocks ?? []).forEach(walk);
  return buttons;
}

/** The types of the media blocks in a rich message. */
export function richMessageMedia(message) {
  const types = [];
  visitBlocks(message?.blocks ?? [], (block) => {
    if (MEDIA_BLOCKS.includes(block.type)) types.push(block.type);
  });
  return types;
}

export const RICH_LIMITS = Object.freeze({
  characters: 32768,
  blocks: 500,
  depth: 16,
  media: 50,
  columns: 20,
  // About where Telegram starts to refuse one paragraph's styles and links.
  inlineNodes: 4387,
});

/** How many of the 500 blocks a block takes: a list one for each item. */
function blockCost(block) {
  const inside = (blocks) =>
    blocks.reduce((total, each) => total + blockCost(each), 0);
  if (block.type === "list") {
    return block.items.reduce(
      (total, item) => total + Math.max(1, inside(item.blocks)),
      0,
    );
  }
  if (block.type === "table") return Math.max(1, block.cells.length);
  return 1 + inside(block.blocks ?? []);
}

function textDepth(text) {
  if (Array.isArray(text)) return Math.max(0, ...text.map(textDepth));
  if (!isObject(text)) return 0;
  return 1 + (text.text === undefined ? 0 : textDepth(text.text));
}

function blockDepth(block) {
  const texts = textFieldsOf(block).map(([holder, name]) =>
    textDepth(holder[name]),
  );
  return 1 + Math.max(0, ...texts, ...blocksIn(block).map(blockDepth));
}

function inlineNodes(text) {
  if (Array.isArray(text)) {
    return text.reduce((total, each) => total + inlineNodes(each), 0);
  }
  return isObject(text) ? 1 + inlineNodes(text.text) : 0;
}

/**
 * Telegram's refusals of a rich message, in the names its server gives them.
 * UNVERIFIED: which comes first when a message breaks several limits, and
 * whether a table's rows count as blocks as the docs say.
 */
function requireLimits(blocks) {
  let characters = 0;
  let media = 0;
  let columns = 0;
  let nodes = 0;
  visitBlocks(blocks, (block) => {
    if (MEDIA_BLOCKS.includes(block.type)) media += 1;
    if (block.type === "mathematical_expression") {
      characters += [...block.expression].length;
    }
    for (const row of block.cells ?? []) {
      const width = row.reduce((total, cell) => total + (cell.colspan ?? 1), 0);
      columns = Math.max(columns, width);
    }
    for (const [holder, name] of textFieldsOf(block)) {
      characters += [...richTextString(holder[name])].length;
      nodes = Math.max(nodes, inlineNodes(holder[name]));
    }
  });
  if (characters > RICH_LIMITS.characters) fail("RICH_MESSAGE_TEXT_TOO_LONG");
  if (
    blocks.reduce((sum, each) => sum + blockCost(each), 0) > RICH_LIMITS.blocks
  )
    fail("RICH_MESSAGE_BLOCKS_TOO_MANY");
  if (Math.max(0, ...blocks.map(blockDepth)) > RICH_LIMITS.depth)
    fail("RICH_MESSAGE_DEPTH_INVALID");
  if (columns > RICH_LIMITS.columns) fail("RICH_MESSAGE_TABLE_COLS_TOO_MANY");
  if (media > RICH_LIMITS.media) fail("RICH_MESSAGE_MEDIA_TOO_MANY");
  if (nodes > RICH_LIMITS.inlineNodes) fail("RICH_MESSAGE_TOO_LARGE");
}

/** Whether a message shows anything: a divider or an anchor alone does not. */
function showsSomething(blocks) {
  let shows = false;
  visitBlocks(blocks, (block) => {
    shows ||=
      MEDIA_BLOCKS.includes(block.type) ||
      [
        "map",
        "buttons",
        "table",
        "mathematical_expression",
        "thinking",
      ].includes(block.type) ||
      textFieldsOf(block).some(
        ([holder, name]) => richTextString(holder[name]) !== "",
      );
  });
  return shows;
}

/**
 * An expandable quote's text, from before quotes held blocks: that of its one
 * paragraph, else "" (Client.cpp JsonRichBlock).
 */
function addQuoteText(block) {
  if (block.type !== "expandable_blockquote") return;
  const { credit } = block;
  delete block.credit;
  const [first] = block.blocks;
  block.text =
    block.blocks.length === 1 && first.type === "paragraph"
      ? structuredClone(first.text)
      : "";
  if (credit !== undefined) block.credit = credit;
}

/** What input blocks may not leave empty; a paragraph may be. */
function requireContent(blocks) {
  visitBlocks(blocks, (block) => {
    const empty =
      (["heading", "pre"].includes(block.type) &&
        richTextString(block.text) === "") ||
      (/blockquote$/.test(block.type) && !block.blocks.length) ||
      (block.type === "list" &&
        block.items.some((item) => !item.blocks.length));
    if (empty) fail("RICH_MESSAGE_CONTENT_REQUIRED");
  });
}

/**
 * An InputRichMessage as the Bot API server reads it (Client.cpp
 * get_input_rich_message): blocks win over markdown, and markdown over html.
 * The returned step makes the RichMessage once the chat is known, where TDLib
 * and then Telegram's server refuse the rest. `input` reads an InputMedia and
 * returns a step that makes its block's fields, `source` makes a media block
 * of a URL or tg:// link in Markdown or HTML, `user` finds a user by id.
 */
export function readRichMessage(value, options) {
  const make = withinDepth(() => readMessage(value, options));
  return () => withinDepth(make);
}

/**
 * Reads a message whose nesting may be too deep to walk: the limit of 16 is
 * checked on the blocks made of it, which thousands of levels never become.
 */
function withinDepth(read) {
  try {
    return read();
  } catch (error) {
    if (error instanceof RangeError && /call stack/.test(error.message)) {
      return fail("RICH_MESSAGE_DEPTH_INVALID");
    }
    throw error;
  }
}

function readMessage(value, { input, source, user, draft = false }) {
  if (!isObject(value)) fail("Object expected as rich message");
  const isRtl = booleanField(value, "is_rtl");
  const skipDetection = booleanField(value, "skip_entity_detection");
  const later = [];
  let make;
  if (value.blocks !== undefined) {
    const blocks = readBlocks(value.blocks, { input, user, later });
    make = () => {
      requireContent(blocks);
      return blocks;
    };
  } else {
    const field = ["markdown", "html"].find(
      (name) => value[name] !== undefined,
    );
    if (!field) fail("Rich message must be non-empty");
    const text = stringField(value, field);
    const media = new Map(
      listOf(value.media, "InputRichMessageMedia", (item) => {
        if (!isObject(item)) fail("expected an Object");
        const id = stringField(item, "id");
        const given = objectField(item, "media");
        const type = stringField(given, "type");
        const resolve = input(given);
        later.push(() => {
          if (!/^[\w-]{1,64}$/.test(id)) {
            fail("Invalid rich message file identifier specified");
          }
          if (!MEDIA_BLOCKS.includes(type)) fail("Unallowed media specified");
        });
        return [id, { type, resolve }];
      }),
    );
    const parse = field === "markdown" ? markdownBlocks : htmlBlocks;
    make = () => parse(text, { media: (found) => source(found, media), user });
  }
  return () => {
    for (const check of later) check();
    let blocks = make();
    if (!draft) {
      visitBlocks(blocks, (block) => {
        if (block.type === "thinking") {
          unsettled("a thinking block outside a draft");
        }
      });
    }
    if (!skipDetection) {
      visitBlocks(blocks, (block) => {
        if (block.type === "pre") return;
        for (const [holder, name] of textFieldsOf(block)) {
          holder[name] = detect(holder[name]);
        }
      });
    }
    resolveAnchors(blocks);
    if (!showsSomething(blocks)) fail("RICH_MESSAGE_EMPTY");
    requireLimits(blocks);
    // Nothing in it is shared with the request.
    blocks = structuredClone(blocks);
    visitBlocks(blocks, addQuoteText);
    return { blocks, ...(isRtl ? { is_rtl: true } : {}) };
  };
}
