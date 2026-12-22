// Opt-in: the same Bot API calls to this server and to Telegram, whose
// answers must match. Skipped unless both variables are set:
//
//   TELEGRAM_LIVE_TOKEN    a bot made only for this; the test never reads its
//                          updates or changes its settings
//   TELEGRAM_LIVE_CHAT_ID  your user id, after you have sent that bot /start
//   TELEGRAM_LIVE_ORIGIN   optional: another Bot API server to compare with
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startTestServer } from "../src/index.js";

const TOKEN = process.env.TELEGRAM_LIVE_TOKEN;
const CHAT = Number(process.env.TELEGRAM_LIVE_CHAT_ID);
const ORIGIN = process.env.TELEGRAM_LIVE_ORIGIN ?? "https://api.telegram.org";
// Half a pair is a mistake, such as a missing CI secret, not an opt-out.
if (Boolean(TOKEN) !== Boolean(CHAT)) {
  throw new Error("Set both TELEGRAM_LIVE_TOKEN and TELEGRAM_LIVE_CHAT_ID");
}

// Telegram asks for no more than about one message a second in a chat.
const GAP = 1100;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One Bot API server, with the bot and the private chat the calls are about. */
function side(origin, token, chat, gap = 0) {
  let next = 0;
  async function api(method, params = {}) {
    for (let attempt = 0; ; attempt += 1) {
      await sleep(Math.max(0, next - Date.now()));
      const response = await fetch(`${origin}/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params),
      });
      const answer = { status: response.status, ...(await response.json()) };
      // A refused call sends nothing, so the next one need not wait.
      if (answer.ok) next = Date.now() + gap;
      if (answer.status !== 429 || attempt === 2) return answer;
      await sleep(answer.parameters.retry_after * 1000);
    }
  }
  return { api, chat, bot: Number(token.split(":")[0]) };
}

const TIMES = new Set(["date", "edit_date"]);
const MESSAGE_IDS = new Set(["message_id", "message_thread_id"]);

/**
 * An answer without what must differ: the bot and the chat become names, times
 * a word, and message ids their order of appearance, so a reply to the wrong
 * message still shows.
 */
function normalizer({ chat, bot }) {
  const seen = [];
  return function normalize(value, key) {
    if (TIMES.has(key)) return typeof value === "number" ? "<time>" : value;
    if (MESSAGE_IDS.has(key)) {
      if (!seen.includes(value)) seen.push(value);
      return `<message ${seen.indexOf(value) + 1}>`;
    }
    if (Array.isArray(value)) return value.map((item) => normalize(item));
    if (value === null || typeof value !== "object") return value;
    if (value.id === bot) return "<bot>";
    if (value.id === chat) return "<chat>";
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        name,
        normalize(item, name),
      ]),
    );
  };
}

/** Runs a scenario on one side; returns what each call answered, in order. */
async function transcript(target, scenario) {
  const normalize = normalizer(target);
  const sent = [];
  const answers = [];
  try {
    await scenario(async (method, params) => {
      const answer = await target.api(method, {
        chat_id: target.chat,
        ...(method.startsWith("send") && { disable_notification: true }),
        ...params,
      });
      const id = answer.result?.message_id;
      if (id && !sent.includes(id)) sent.push(id);
      answers.push({ call: answers.length + 1, method, ...normalize(answer) });
      return answer.result;
    });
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

const NO_MESSAGE = 2 ** 31 - 1;
const button = (text, more) => ({
  reply_markup: { inline_keyboard: [[{ text, ...more }]] },
});

// Each scenario only makes calls; both sides' answers are compared, so there
// is nothing to expect here. `call` returns the answer's result.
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
    ].map((url) => ({ url }));
    const apps = [
      "https://example.com",
      "http://example.com",
      "https://localhost",
    ].map((url) => ({ web_app: { url } }));
    const login = { login_url: { url: "http://example.com" } };
    for (const action of [...links, ...apps, login]) {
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
};

describe.skipIf(!TOKEN)("answers as Telegram does", () => {
  let server;
  let local;
  let me;
  const telegram = TOKEN && side(ORIGIN, TOKEN, CHAT, GAP);

  beforeAll(async () => {
    me = await telegram.api("getMe");
    if (!me.ok) throw new Error(`getMe: ${me.description}`);
    const chat = await telegram.api("getChat", { chat_id: CHAT });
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
    const user = await server.createUser();
    await server.sendDirectMessage(user, "/start");
    local = side(server.origin, token, user);
  }, 30_000);
  afterAll(() => server?.stop());

  // Only the names: the values are the real bot's own settings.
  it("getMe's fields", async () => {
    const { result } = await local.api("getMe");
    expect(Object.keys(result)).toEqual(Object.keys(me.result));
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
