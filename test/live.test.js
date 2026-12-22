// Opt-in: the same Bot API calls to this server and to Telegram, whose
// answers must match. Skipped unless both variables are set:
//
//   TELEGRAM_LIVE_TOKEN    a bot made only for this; the test never reads its
//                          updates or changes its settings
//   TELEGRAM_LIVE_CHAT_ID  your user id, after you have sent that bot /start
//   TELEGRAM_LIVE_ORIGIN   optional: another Bot API server to compare with
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startTestServer } from "../src/index.js";
import { png } from "./fixtures/png.js";

const TOKEN = process.env.TELEGRAM_LIVE_TOKEN;
const CHAT = Number(process.env.TELEGRAM_LIVE_CHAT_ID);
const ORIGIN = process.env.TELEGRAM_LIVE_ORIGIN ?? "https://api.telegram.org";
// Half a pair is a mistake, such as a missing CI secret, not an opt-out.
if (Boolean(TOKEN) !== Boolean(CHAT)) {
  throw new Error("Set both TELEGRAM_LIVE_TOKEN and TELEGRAM_LIVE_CHAT_ID");
}

// Telegram asks for no more than about one message a second in a chat.
const GAP = 1100;
const POSTS = /^(send|copy|forward|edit|pin)/;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const json = (params) => ({
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(params),
});
function multipart(params, files) {
  const form = new FormData();
  for (const [name, value] of Object.entries(params)) {
    form.append(
      name,
      typeof value === "object" ? JSON.stringify(value) : String(value),
    );
  }
  for (const [name, [bytes, fileName, type]] of Object.entries(files)) {
    form.append(name, new Blob([bytes], { type }), fileName);
  }
  return form;
}

/** One Bot API server, with the bot and the private chat the calls are about. */
function side(origin, token, chat, gap = 0) {
  let next = 0;
  /** `files` are uploads by field name, each [bytes, file name, type]. */
  async function api(method, params = {}, files) {
    for (let attempt = 0; ; attempt += 1) {
      await sleep(Math.max(0, next - Date.now()));
      const response = await fetch(`${origin}/bot${token}/${method}`, {
        method: "POST",
        ...(files ? { body: multipart(params, files) } : json(params)),
      });
      const answer = { status: response.status, ...(await response.json()) };
      // A refused call, or one that posts nothing, needs no wait after it.
      if (answer.ok && POSTS.test(method)) next = Date.now() + gap;
      if (answer.status !== 429 || attempt === 2) return answer;
      await sleep(answer.parameters.retry_after * 1000);
    }
  }
  return { api, chat, bot: Number(token.split(":")[0]) };
}

const TIMES = new Set(["date", "edit_date", "forward_date"]);
const IDS = new Map([
  ["message_id", "message"],
  ["message_thread_id", "message"],
  ["file_unique_id", "file"],
  ["media_group_id", "album"],
  ["persistent_id", "option"],
]);

/**
 * An answer without what must differ: the bot and the chat become names, times
 * a word, and ids their order of appearance, so a reply to the wrong message
 * or another file still shows. Telegram moves a point by up to a few meters
 * and encodes photos anew, so coordinates keep three decimals and only a file
 * with a type of its own keeps its size.
 */
function normalizer({ chat, bot }) {
  const seen = {};
  return function normalize(value, key) {
    if (TIMES.has(key)) return typeof value === "number" ? "<time>" : value;
    if (IDS.has(key)) {
      const kind = IDS.get(key);
      const ids = (seen[kind] ??= []);
      if (!ids.includes(value)) ids.push(value);
      return `<${kind} ${ids.indexOf(value) + 1}>`;
    }
    if (key === "file_id") return "<file_id>";
    if (key === "file_path") return value.replace(/[^/]+(?=\.\w+$)/, "<name>");
    if (key === "latitude" || key === "longitude") return value.toFixed(3);
    if (Array.isArray(value)) return value.map((item) => normalize(item));
    if (value === null || typeof value !== "object") return value;
    if (value.id === bot) return "<bot>";
    if (value.id === chat) {
      const pin = value.pinned_message;
      return pin ? { id: "<chat>", pinned: normalize(pin) } : "<chat>";
    }
    const shown = Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        normalize(item, name),
      ]),
    );
    if (shown.file_size && !shown.mime_type) shown.file_size = "<size>";
    if (shown.options && shown.id) shown.id = "<poll>";
    return shown;
  };
}

/** Runs a scenario on one side; returns what each call answered, in order. */
async function transcript(target, scenario) {
  const normalize = normalizer(target);
  const sent = [];
  let pinned = false;
  const answers = [];
  try {
    await scenario(async (method, params, files) => {
      const answer = await target.api(
        method,
        {
          chat_id: target.chat,
          ...(/^(send|copy|forward|pin)/.test(method) && {
            disable_notification: true,
          }),
          ...params,
        },
        files,
      );
      for (const id of [answer.result].flat().map((each) => each?.message_id)) {
        if (!id || sent.includes(id)) continue;
        // Telegram's own message about a pin comes just before the next one.
        if (pinned) sent.push(id - 1);
        pinned = false;
        sent.push(id);
      }
      if (method === "pinChatMessage") pinned = answer.ok;
      answers.push({ call: answers.length + 1, method, ...normalize(answer) });
      return answer.result;
    }, target.chat);
  } finally {
    if (sent.length) {
      await target.api("deleteMessages", {
        chat_id: target.chat,
        message_ids: sent,
      });
    }
  }
  return answers;
}

const image = (width, height) => [png(width, height), "a.png", "image/png"];
const text = (content) => [Buffer.from(content), "a.txt", "text/plain"];
const album = (...files) => [
  {
    media: files.map(([, , type], index) => ({
      type: type === "image/png" ? "photo" : "document",
      media: `attach://file${index}`,
    })),
  },
  Object.fromEntries(files.map((file, index) => [`file${index}`, file])),
];

const NO_MESSAGE = 2 ** 31 - 1;
const button = (text, more) => ({
  reply_markup: { inline_keyboard: [[{ text, ...more }]] },
});

// Each scenario only makes calls; both sides' answers are compared, so there
// is nothing to expect here. `call` returns the answer's result; the second
// argument is the chat's id.
const SCENARIOS = {
  "HTML formatting": async (call) => {
    for (const text of [
      '<b>bold <i>both</i></b> &lt;x&gt; 😀<a href="https://example.com/">link</a>',
      '<pre><code class="language-js">x()</code></pre>',
      "  <u> spaces </u>  ",
      "<b>open",
      "<nope>x</nope>",
      "<b></b>",
      "<b>a<i>b<u>c</u>d</i>e</b>",
      "<b>a<i>b<code>c</code>d</i>e</b>",
      '<blockquote><b>a<i>b<a href="https://example.com/">c</a>d</i></b></blockquote>',
      "<b>a <i>example.com</i> b</b>",
    ]) {
      await call("sendMessage", { text, parse_mode: "HTML" });
    }
  },
  "MarkdownV2 formatting": async (call) => {
    for (const text of [
      "*bold _italic_* __u__ ~s~ ||sp|| `c`",
      ">quote\n>more",
      "1.5",
      "*open",
    ]) {
      await call("sendMessage", { text, parse_mode: "MarkdownV2" });
    }
  },
  "links in formatted text": async (call) => {
    for (const [parse_mode, texts] of [
      [
        "HTML",
        [
          '<a href="https://example.com">a</a> <a href="EXAMPLE.com">b</a> <a href="nope">c</a>',
          "<a>example.com/a</a> <a>nope</a>",
        ],
      ],
      [
        "MarkdownV2",
        ["[a](https://example.com) [b](nope) [example\\.com/a] [nope]"],
      ],
      [
        "Markdown",
        [
          "[a](https://example.com) [b](nope) [example.com/a] [nope]",
          "[](example.com) [a](example.com",
        ],
      ],
    ]) {
      for (const text of texts) await call("sendMessage", { text, parse_mode });
    }
  },
  "links Telegram drops": async (call) => {
    const hosts = ["a.b", "1.2.3", "[::1]", "user@example.com", "a_b.com"];
    const paths = ['a"b', 'a"', "a<b", "a b", "a«b", "(x]"];
    const urls = [
      ...[...hosts, "1.2.3.4", "a.bc", "a.12"].map((host) => `http://${host}/`),
      ...paths.map((path) => `http://example.com/${path}`),
      ...["tg://a", 'tg://a?x="b"', "tonsite://a.ton", "tonsite://a.b"],
    ];
    await call("sendMessage", {
      text: "x ".repeat(urls.length),
      entities: urls.map((url, at) => ({
        type: "text_link",
        offset: 2 * at,
        length: 1,
        url,
      })),
      // Which link has the preview is another matter.
      link_preview_options: { is_disabled: true },
    });
    for (const url of ["EXAMPLE.com/a b", "http://localhost/", undefined]) {
      await call("sendMessage", {
        text: "x",
        entities: [{ type: "text_link", offset: 0, length: 1, url }],
      });
    }
    await call("sendMessage", {
      text: '<b>a<a href="tg://user?id=1">b</a>c</b>',
      parse_mode: "HTML",
    });
    const link = (text) => `<a href="http://a.b/">${text}</a>`;
    await call("sendMessage", {
      text: `<b>a${link("b")}c</b> ${link("x <i>y</i>")} ${link("example.com @telegram")}`,
      parse_mode: "HTML",
    });
    for (const url of ["http://a.b/", "a.b", "http://1.2.3.4/"]) {
      await call("sendRichMessage", {
        rich_message: { markdown: `a **[b](${url}) c**` },
      });
    }
  },
  "wrong entities": async (call) => {
    for (const entity of [
      ...[{ offset: 9 }, { length: 9 }, { offset: 2 }, { offset: 1 }],
      ...[{ offset: -1 }, { length: 1000001 }, { offset: undefined }],
      ...[{ offset: 0.5 }, { type: "text_mention", user: { id: 0 } }],
    ]) {
      await call("sendMessage", {
        text: "a😀c",
        entities: [{ type: "bold", offset: 0, length: 1, ...entity }],
      });
    }
  },
  "reply keyboards": async (call) => {
    for (const url of [
      ...["https://example.com", "http://example.com", "https://localhost"],
      ...["https://a.b/", "tg://user?id=1", undefined],
    ]) {
      const button = { text: "Go", web_app: { url } };
      await call("sendMessage", {
        text: "x",
        reply_markup: { keyboard: [[button]], one_time_keyboard: true },
      });
    }
    await call("sendMessage", {
      text: "x",
      reply_markup: { remove_keyboard: true },
    });
  },
  "entities found in plain text": async (call) => {
    await call("sendMessage", {
      text: "/start @telegram #tag $USD me@example.com example.com",
    });
  },
  "link previews": async (call) => {
    const url = "https://example.com/";
    for (const params of [
      { text: "example.com/a" },
      { text: `https://no-such-host.invalid/a ${url}` },
      { text: url, link_preview_options: { is_disabled: true } },
      { text: url, link_preview_options: { prefer_small_media: true } },
      { text: url, link_preview_options: { show_above_text: true } },
      { text: "x", link_preview_options: { url: "example.com" } },
      { text: "x", link_preview_options: { url: "https://example.com:80#f" } },
      { text: "x", link_preview_options: { url: "http://127.0.0.1/" } },
      { text: "x", link_preview_options: { url: "nope" } },
      { text: " ", link_preview_options: { url: "nope" } },
      { text: `http://127.0.0.1/ http://example.com:8080/ ${url}` },
      { text: "http://a~b.com ~a.com tonsite://ab" },
    ]) {
      await call("sendMessage", params);
    }
  },
  "text limits": async (call) => {
    await call("sendMessage", { text: "" });
    await call("sendMessage", { text: "x".repeat(4097) });
  },
  "replies and edits": async (call) => {
    const first = await call("sendMessage", { text: "first" });
    await call("sendMessage", {
      text: "reply",
      reply_parameters: { message_id: first?.message_id, quote: "irs" },
    });
    const edit = { message_id: first?.message_id, text: "second" };
    await call("editMessageText", edit);
    await call("editMessageText", edit);
    await call("editMessageText", { message_id: NO_MESSAGE, text: "x" });
    await call("sendMessage", {
      text: "x",
      reply_parameters: { message_id: NO_MESSAGE },
    });
  },
  "inline keyboards": async (call) => {
    await call("sendMessage", {
      text: "ok",
      ...button("Go", { callback_data: "go" }),
    });
    await call("sendMessage", {
      text: "long",
      ...button("Go", { callback_data: "x".repeat(65) }),
    });
    await call("sendMessage", { text: "none", ...button("Go") });
  },
  "button URLs": async (call) => {
    const links = [
      "example.com",
      "tg:resolve?domain=x",
      "http://localhost:3000",
      "https://nope/",
      "ftp://example.com",
      "not a url",
      "tg://user?id=1",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "http://user@example.com/",
      "http://a.b/",
      "http://1.2.3/",
    ].map((url) => ({ url }));
    const apps = [
      "https://example.com",
      "http://example.com",
      "https://localhost",
      "https://[::1]:3000",
    ].map((url) => ({ web_app: { url } }));
    // An allowed login link needs the bot's own domain, so none is here.
    const logins = ["http://example.com", "https://[::1]:3000"].map((url) => ({
      login_url: { url },
    }));
    for (const action of [...links, ...apps, ...logins]) {
      await call("sendMessage", { text: "x", ...button("Go", action) });
    }
    const bad = button("Go", { url: "nope" });
    await call("sendMessage", { text: "x".repeat(4097), ...bad });
    await call("sendMessage", {
      text: "x",
      reply_parameters: { message_id: NO_MESSAGE },
      ...bad,
    });
    const sent = await call("sendMessage", { text: "x" });
    await call("editMessageText", {
      message_id: sent?.message_id,
      text: "y",
      ...bad,
    });
  },
  deleting: async (call) => {
    const sent = await call("sendMessage", { text: "gone" });
    await call("deleteMessage", { message_id: sent?.message_id });
    await call("deleteMessage", { message_id: sent?.message_id });
  },
  "rich messages": async (call) => {
    await call("sendRichMessage", {
      rich_message: {
        markdown: "# Title\n\n- one\n- two\n\n|a|b|\n|-|-|\n|1|2|",
      },
    });
  },
  photos: async (call) => {
    const sent = await call(
      "sendPhoto",
      {
        caption: "<b>one</b>",
        parse_mode: "HTML",
        show_caption_above_media: true,
        has_spoiler: true,
      },
      { photo: image(200, 100) },
    );
    const small = sent?.photo?.[0].file_id;
    const edit = { message_id: sent?.message_id, caption: "two" };
    await call("editMessageCaption", edit);
    await call("editMessageCaption", edit);
    await call("editMessageText", { message_id: sent?.message_id, text: "x" });
    await call("getFile", { file_id: small });
    await call("sendPhoto", { photo: small });
    await call("sendPhoto", { photo: small, caption: "x".repeat(1025) });
    await call("sendDocument", { document: small });
    await call("sendPhoto", { photo: "nope" });
    await call("sendPhoto");
    await call("sendPhoto", {}, { photo: image(100, 2001) });
  },
  "photos that are no image": async (call) => {
    const whole = png(120, 80);
    const bad = text("hello");
    for (const bytes of ["hello", "%PDF-1.4", whole.subarray(0, 33)]) {
      await call("sendPhoto", {}, { photo: text(bytes) });
    }
    await call("sendPhoto", {}, { photo: text(whole.subarray(0, -12)) });
    await call("sendPhoto", { caption: "x".repeat(1025) }, { photo: bad });
    const photo = (name) => ({ type: "photo", media: `attach://${name}` });
    for (const files of [
      { a: bad },
      { a: image(100, 60), b: bad },
      { a: image(100, 60), b: image(100, 2100) },
    ]) {
      const media = Object.keys(files).map(photo);
      await call("sendMediaGroup", { media }, files);
    }
    const poll = { question: "Q?", options: [{ text: "a" }, { text: "b" }] };
    await call("sendPoll", { ...poll, media: photo("a") }, { a: bad });
    const sent = await call("sendPhoto", {}, { photo: image(100, 60) });
    const edit = { message_id: sent?.message_id, media: photo("a") };
    await call("editMessageMedia", edit, { a: bad });
    await call("editMessageMedia", edit, { a: image(100, 2100) });
  },
  "photo sizes": async (call) => {
    const shapes = [
      [90, 50],
      [91, 91],
      [321, 200],
      [900, 675],
      [801, 333],
      [100, 2000],
      [1281, 720],
      [3000, 2000],
    ].map(([width, height]) => image(width, height));
    await call("sendMediaGroup", ...album(...shapes));
  },
  documents: async (call) => {
    const sent = await call(
      "sendDocument",
      { caption: "one", show_caption_above_media: true },
      { document: text("hello") },
    );
    const file_id = sent?.document?.file_id;
    await call("getFile", { file_id });
    await call("getFile", { file_id: "nope" });
    await call("sendPhoto", { photo: file_id });
    await call("sendDocument", {}, { document: text("") });
    const { message_id } = sent ?? {};
    await call(
      "editMessageMedia",
      { message_id, media: { type: "document", media: "attach://new" } },
      { new: text("bye") },
    );
    await call("editMessageMedia", {
      message_id,
      media: { type: "nope", media: file_id },
    });
  },
  albums: async (call) => {
    const first = image(100, 60);
    await call("sendMediaGroup", ...album(first, image(60, 100)));
    await call("sendMediaGroup", ...album(text("a"), text("b")));
    await call("sendMediaGroup", ...album(image(100, 61)));
    await call("sendMediaGroup", ...album(first, text("a")));
    await call("sendMediaGroup", { media: [] });
  },
  "locations, venues and contacts": async (call) => {
    const place = { latitude: 48.8501, longitude: 2.3501 };
    await call("sendLocation", place);
    await call("sendLocation", { ...place, horizontal_accuracy: 12.5 });
    await call("sendLocation", { ...place, latitude: 91 });
    await call("sendLocation", { latitude: 1 });
    await call("sendVenue", { ...place, title: "Title", address: "Address" });
    await call("sendVenue", { ...place, foursquare_id: "f" });
    const person = { phone_number: "+15550100", first_name: "Bob" };
    await call("sendContact", { ...person, last_name: "Ray" });
    await call("sendContact", { first_name: "Bob" });
  },
  polls: async (call) => {
    const options = [{ text: "a" }, { text: "b" }];
    const sent = await call("sendPoll", { question: "Which?", options });
    const stop = { message_id: sent?.message_id };
    await call("stopPoll", stop);
    await call("stopPoll", stop);
    await call("sendPoll", {
      question: "Right?",
      options,
      type: "quiz",
      correct_option_ids: [1],
      explanation: "b",
    });
    await call("sendPoll", { question: "Right?", options, type: "quiz" });
    await call("sendPoll", { question: "", options });
    await call("sendPoll", { question: "Which?", options: [] });
  },
  reactions: async (call) => {
    const { message_id } = (await call("sendMessage", { text: "x" })) ?? {};
    for (const reaction of [
      [{ type: "emoji", emoji: "👍" }],
      [],
      [{ type: "emoji", emoji: "x" }],
      [
        { type: "emoji", emoji: "👍" },
        { type: "emoji", emoji: "🔥" },
      ],
    ]) {
      await call("setMessageReaction", { message_id, reaction });
    }
    await call("setMessageReaction", {
      message_id: NO_MESSAGE,
      reaction: [{ type: "emoji", emoji: "👍" }],
    });
  },
  "copies and forwards": async (call, from_chat_id) => {
    const words = await call("sendMessage", { text: "x" });
    const photo = await call(
      "sendPhoto",
      { caption: "one", show_caption_above_media: true, has_spoiler: true },
      { photo: image(100, 60) },
    );
    const of = (message) => ({ from_chat_id, message_id: message?.message_id });
    await call("copyMessage", of(words));
    await call("copyMessage", { ...of(photo), caption: "two" });
    const forward = await call("forwardMessage", of(photo));
    await call("forwardMessage", of(forward));
    const none = { from_chat_id, message_id: NO_MESSAGE };
    await call("copyMessage", none);
    await call("forwardMessage", none);
  },
  pins: async (call) => {
    const { message_id } = (await call("sendMessage", { text: "x" })) ?? {};
    await call("pinChatMessage", { message_id });
    await call("sendMessage", { text: "y" });
    await call("getChat");
    await call("unpinChatMessage", { message_id });
    await call("getChat");
    await call("unpinChatMessage");
    await call("pinChatMessage", { message_id: NO_MESSAGE });
    // A private chat without topics takes these too.
    for (const [method, params] of [
      ["unpinAllChatMessages"],
      ["unpinAllGeneralForumTopicMessages"],
      ["unpinAllForumTopicMessages", { message_thread_id: 5 }],
    ]) {
      await call("pinChatMessage", { message_id });
      await call("sendMessage", { text: "z" });
      await call(method, params);
      await call("getChat");
    }
  },
  "chat actions": async (call) => {
    await call("sendChatAction", { action: "typing" });
    await call("sendChatAction", { action: "nope" });
    await call("sendChatAction");
  },
  // What only groups and channels have; nothing here changes the chat.
  "methods for groups": async (call, user_id) => {
    const invite_link = "https://t.me/+nope";
    for (const [method, params] of [
      ["banChatMember", { user_id }],
      ["unbanChatMember", { user_id }],
      ["restrictChatMember", { user_id, permissions: {} }],
      ["promoteChatMember", { user_id }],
      ["setChatAdministratorCustomTitle", { user_id, custom_title: "x" }],
      ["banChatSenderChat", { sender_chat_id: -1001 }],
      ["unbanChatSenderChat", { sender_chat_id: -1001 }],
      ["setChatPermissions", { permissions: {} }],
      ["createChatInviteLink"],
      ["exportChatInviteLink"],
      ["editChatInviteLink", { invite_link }],
      ["revokeChatInviteLink", { invite_link }],
      ["approveChatJoinRequest", { user_id }],
      ["declineChatJoinRequest", { user_id }],
      ["setChatTitle", { title: "x" }],
      ["setChatTitle", { title: "" }],
      ["setChatDescription", { description: "x" }],
      ["deleteChatPhoto"],
      ["leaveChat"],
      ["createForumTopic", { name: "x" }],
      ["getChatAdministrators"],
      ["getChatMemberCount"],
      ["getChatMember", { user_id }],
      ["getChatMember", { user_id: 1 }],
    ]) {
      await call(method, params);
    }
    await call("setChatPhoto", {}, { photo: image(200, 200) });
  },
};

describe.skipIf(!TOKEN)("answers as Telegram does", () => {
  let server;
  let local;
  let me;
  let chat;
  const telegram = TOKEN && side(ORIGIN, TOKEN, CHAT, GAP);

  beforeAll(async () => {
    me = await telegram.api("getMe");
    if (!me.ok) throw new Error(`getMe: ${me.description}`);
    chat = await telegram.api("getChat", { chat_id: CHAT });
    if (!chat.ok) throw new Error(`getChat: ${chat.description}`);
    // Never post test messages where other people read them.
    if (chat.result.type !== "private") {
      throw new Error("TELEGRAM_LIVE_CHAT_ID must be a private chat");
    }

    // The same bot here, under a token that is not the real one.
    const token = `${me.result.id}:LOCAL`;
    server = await startTestServer({
      botToken: token,
      botUsername: me.result.username,
      botName: me.result.first_name,
      topicsEnabled: me.result.has_topics_enabled ?? false,
      usersCreateTopics: me.result.allows_users_to_create_topics ?? false,
    });
    const { username } = chat.result;
    const user = await server.createUser(username && { username });
    await server.sendDirectMessage(user, "/start");
    local = side(server.origin, token, user);
  }, 30_000);
  afterAll(() => server?.stop());

  // Only the names: the values are the real bot's own settings.
  it("getMe's fields", async () => {
    const { result } = await local.api("getMe");
    expect(Object.keys(result)).toEqual(Object.keys(me.result));
  });

  // Telegram shows more, as the person's settings and profile have it.
  it("getChat's fields", async () => {
    const { result } = await local.api("getChat", { chat_id: local.chat });
    expect(Object.keys(chat.result)).toEqual(
      expect.arrayContaining(Object.keys(result)),
    );
  });

  it.each(Object.entries(SCENARIOS))(
    "%s",
    async (name, scenario) => {
      const expected = await transcript(telegram, scenario);
      // Named, or Vitest prints one diff for all failures that read alike.
      expect(await transcript(local, scenario), name).toEqual(expected);
    },
    120_000,
  );
});
