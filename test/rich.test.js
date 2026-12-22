// Rich messages (Bot API 10.1 on): Markdown, HTML and blocks as Telegram
// parses them, its limits, edits, buttons and drafts.
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";

import { startTestServer } from "../src/index.js";
import { readRichMessage, richMessageButtons } from "../src/rich.js";
import {
  makeContext,
  renderDraft,
  renderMessage,
  renderRichMessage,
} from "../src/ui/render.js";

const TOKEN = "123456:TEST";
const SECOND = "654321:SECOND";
const GROUP = -1001000000001;
const OWNER = 5000000001;
const NOW = 1_800_000_000_000;

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function setup(options = {}) {
  const server = await startTestServer({
    botToken: TOKEN,
    chats: [{ id: GROUP, title: "Test Group", ownerId: OWNER }],
    ...options,
  });
  cleanups.push(() => server.stop());
  async function api(method, params = {}, token = TOKEN) {
    const response = await fetch(`${server.origin}/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    return { status: response.status, ...(await response.json()) };
  }
  await server.sendDirectMessage(OWNER, "hi");
  const send = (rich_message, more = {}) =>
    api("sendRichMessage", { chat_id: OWNER, rich_message, ...more });
  const updates = async () => {
    const { result } = await api("getUpdates", { timeout: 2 });
    if (result.length) {
      await api("getUpdates", { offset: result.at(-1).update_id + 1 });
    }
    return result;
  };
  return { server, api, send, updates };
}

/** The blocks of a message, without a server. */
const blocks = (message) =>
  readRichMessage(message, {
    input: () => () => ({ type: "photo", photo: [] }),
    source: (media) => ({ type: "photo", photo: [media] }),
    user: (id) => (id === OWNER ? { id, first_name: "Olga" } : null),
  })().blocks;
const markdown = (text, more) => blocks({ markdown: text, ...more });
const html = (text) => blocks({ html: text });
const paragraph = (text) => ({ type: "paragraph", text });

describe("Markdown", () => {
  // What Telegram answered to sendRichMessage, recorded by LibreFang
  // (fixtures/telegram-rich-recordings.json says where they are from).
  const { recordings } = JSON.parse(
    readFileSync(
      new URL("./fixtures/telegram-rich-recordings.json", import.meta.url),
      "utf8",
    ),
  );
  it.each(recordings.map(({ source, blocks: sent }) => [source, sent]))(
    "parses %j as Telegram does",
    (source, sent) => {
      expect(markdown(source)).toEqual(sent);
    },
  );

  it("reads headings, lists, tables, quotes and code", () => {
    expect(
      markdown(
        "# Title\n\n1. one\n   - [x] done\n\n|a|b|\n|:-|-:|\n|1|2|\n\n> said\n\n```js\nx()\n```\n\n---",
      ),
    ).toEqual([
      { type: "heading", text: "Title", size: 1 },
      {
        type: "list",
        items: [
          {
            label: "1.",
            type: "1",
            value: 1,
            blocks: [
              paragraph("one"),
              {
                type: "list",
                items: [
                  {
                    label: "•",
                    blocks: [paragraph("done")],
                    has_checkbox: true,
                    is_checked: true,
                  },
                ],
              },
            ],
          },
        ],
      },
      expect.objectContaining({
        type: "table",
        cells: [
          [
            { text: "a", is_header: true, align: "left", valign: "middle" },
            { text: "b", is_header: true, align: "right", valign: "middle" },
          ],
          [
            { text: "1", align: "left", valign: "middle" },
            { text: "2", align: "right", valign: "middle" },
          ],
        ],
      }),
      { type: "blockquote", blocks: [paragraph("said")] },
      { type: "pre", text: "x()", language: "js" },
      { type: "divider" },
    ]);
  });

  it("finds links and mentions unless told not to", () => {
    expect(markdown("see https://e.com @ann_lee")).toEqual([
      paragraph([
        "see ",
        { type: "url", text: "https://e.com", url: "https://e.com" },
        " ",
        { type: "mention", text: "@ann_lee", username: "ann_lee" },
      ]),
    ]);
    expect(
      markdown("see https://e.com", { skip_entity_detection: true }),
    ).toEqual([paragraph("see https://e.com")]);
  });

  it("needs a space after a heading's hashes", () => {
    expect(markdown("# News")).toEqual([
      { type: "heading", text: "News", size: 1 },
    ]);
    expect(markdown("#news today")).toEqual([
      paragraph([
        { type: "hashtag", text: "#news", hashtag: "news" },
        " today",
      ]),
    ]);
    expect(markdown("one\n#tag\nthree")).toEqual([
      paragraph([
        "one ",
        { type: "hashtag", text: "#tag", hashtag: "tag" },
        " three",
      ]),
    ]);
  });

  it("shows nothing for an empty formula", () => {
    expect(html("a <tg-math/> b")).toEqual([paragraph("a  b")]);
    expect(markdown("a <tg-math/> b and more")).toEqual([
      paragraph("a  b and more"),
    ]);
  });

  it("reads long runs of markup in about linear time", () => {
    for (const source of [
      "a*".repeat(8000),
      "**@abcde** ".repeat(1500),
      "[".repeat(16000),
    ]) {
      const start = performance.now();
      try {
        markdown(source);
      } catch {
        // Too large is an answer too; only the time is checked.
      }
      expect(performance.now() - start).toBeLessThan(1000);
    }
  });

  it("finds no link that runs into code", () => {
    expect(markdown("GET https://e.com/?q=`a`")).toEqual([
      paragraph(["GET https://e.com/?q=", { type: "code", text: "a" }]),
    ]);
  });
});

describe("Markdown in <details> and <tg-collage>", () => {
  const nested =
    "<details><summary>In</summary>\n\nx\n\n</details>\n</details>";
  const inner = {
    type: "details",
    summary: "In",
    blocks: [paragraph("x")],
  };

  it("leaves a nested block its own summary", () => {
    expect(markdown(`<details>\n\nText\n\n${nested}`)).toEqual([
      { type: "details", summary: "", blocks: [paragraph("Text"), inner] },
    ]);
    expect(
      markdown(`<details>\n\n${nested.replace(/<\/details>$/, "")}
<summary>Out</summary>\n</details>`),
    ).toEqual([{ type: "details", summary: "Out", blocks: [inner] }]);
  });

  it("reads a summary that has attributes", () => {
    expect(
      markdown('<details><summary class="x">Sum</summary>\n\nx\n\n</details>'),
    ).toEqual([{ type: "details", summary: "Sum", blocks: [paragraph("x")] }]);
  });

  it("leaves a figure in a collage its own caption", () => {
    const figure =
      '<figure><img src="https://e.com/a.png"><figcaption>One</figcaption></figure>';
    const [collage] = markdown(
      `<tg-collage>\n${figure}\n<figcaption>All</figcaption>\n</tg-collage>`,
    );
    expect(collage).toMatchObject({
      type: "collage",
      blocks: [{ type: "photo", caption: { text: "One" } }],
      caption: { text: "All" },
    });
  });
});

describe("names every JavaScript object has", () => {
  it.each(["constructor", "valueOf", "toString"])(
    "takes %s as any unknown name",
    (name) => {
      expect(html(`a <${name}>x</${name}> b`)).toEqual([paragraph("a x b")]);
      expect(markdown(`a &${name}; b`)).toEqual([paragraph(`a &${name}; b`)]);
      expect(() => html(`<tg-button type="${name}">x</tg-button>`)).toThrow(
        `a tg-button of type "${name}"`,
      );
      expect(() =>
        blocks({ blocks: [{ type: "paragraph", text: { type: name } }] }),
      ).toThrow("Unsupported rich text type");
    },
  );
});

describe("HTML", () => {
  it("reads details and a row of buttons", () => {
    expect(
      html(
        "<details open><summary>More</summary>text</details>" +
          '<tg-button-row align="left"><tg-button type="url" url="https://t.me">Go</tg-button></tg-button-row>',
      ).map((block) => block.type),
    ).toEqual(["details", "buttons"]);
  });
});

describe("sendRichMessage", () => {
  it("answers with the blocks, and the user sees the message", async () => {
    const { server, send } = await setup();
    const { result } = await send({ markdown: "**Hi**", is_rtl: true });
    expect(result.rich_message).toEqual({
      blocks: [paragraph({ type: "bold", text: "Hi" })],
      is_rtl: true,
    });
    expect(result.text).toBeUndefined();
    const [latest] = await server.getDirectMessages(OWNER);
    expect(latest.message_id).toBe(result.message_id);
    await expect(
      server.waitFor({ kind: "message", chatId: OWNER, contains: "Hi" }),
    ).resolves.toMatchObject({ exists: true });
  });

  it("refuses what the Bot API server and Telegram refuse", async () => {
    const { send } = await setup();
    const refusal = async (message) => (await send(message)).description;
    expect(await refusal(undefined)).toBe(
      "Bad Request: rich message must be non-empty",
    );
    expect(await refusal({})).toBe(
      "Bad Request: rich message must be non-empty",
    );
    expect(await refusal("{bad")).toBe(
      "Bad Request: can't parse rich message JSON object",
    );
    expect(await refusal([])).toBe(
      "Bad Request: object expected as rich message",
    );
    expect(await refusal({ markdown: " \n" })).toBe(
      "Bad Request: RICH_MESSAGE_EMPTY",
    );
    expect(
      await refusal({ blocks: [{ type: "heading", text: "x", size: 7 }] }),
    ).toBe("Bad Request: invalid section heading size specified");
    expect(
      await refusal({ blocks: [{ type: "photo", photo: { type: "photo" } }] }),
    ).toBe("Bad Request: can't parse InputRichBlock: media not found");
  });

  it("holds Telegram's limits", async () => {
    const { send } = await setup();
    const answer = async (text) => {
      const sent = await send({ markdown: text });
      return sent.ok ? "ok" : sent.description;
    };
    const table = (width) =>
      `|${"a|".repeat(width)}\n|${"-|".repeat(width)}\n|${"b|".repeat(width)}`;
    const paragraphs = (count) => Array(count).fill("x").join("\n\n");
    expect(await answer("a".repeat(32768))).toBe("ok");
    expect(await answer("a".repeat(32769))).toBe(
      "Bad Request: RICH_MESSAGE_TEXT_TOO_LONG",
    );
    expect(await answer(paragraphs(500))).toBe("ok");
    expect(await answer(paragraphs(501))).toBe(
      "Bad Request: RICH_MESSAGE_BLOCKS_TOO_MANY",
    );
    expect(await answer(table(20))).toBe("ok");
    expect(await answer(table(21))).toBe(
      "Bad Request: RICH_MESSAGE_TABLE_COLS_TOO_MANY",
    );
    expect(await answer(`${"> ".repeat(17)}x`)).toBe(
      "Bad Request: RICH_MESSAGE_DEPTH_INVALID",
    );
    const images = (count) => Array(count).fill("![](https://e.com/a.png)");
    expect(await answer(images(51).join("\n\n"))).toBe(
      "Bad Request: RICH_MESSAGE_MEDIA_TOO_MANY",
    );
  });

  it("refuses nesting too deep to walk as too deep", async () => {
    const { send } = await setup();
    for (const message of [
      { markdown: `${">".repeat(17)}x` },
      { markdown: `${">".repeat(5000)}x` },
      { html: `${"<b>".repeat(8000)}x` },
      { html: `${"<blockquote>".repeat(2600)}x` },
    ]) {
      expect(await send(message)).toMatchObject({
        status: 400,
        description: "Bad Request: RICH_MESSAGE_DEPTH_INVALID",
      });
    }
  });

  it("carries media by URL, by file_id and from its media list", async () => {
    const { api, send } = await setup();
    const byUrl = await send({
      markdown:
        '![](https://e.com/a.png "A chart")\n\n![](https://e.com/b.mp4)',
    });
    expect(byUrl.result.rich_message.blocks).toEqual([
      {
        type: "photo",
        photo: expect.arrayContaining([
          expect.objectContaining({ file_id: expect.any(String) }),
        ]),
        caption: { text: "A chart" },
      },
      { type: "video", video: expect.objectContaining({ duration: 1 }) },
    ]);
    const { file_id } = byUrl.result.rich_message.blocks[0].photo[0];
    expect((await api("getFile", { file_id })).ok).toBe(true);
    const listed = await send({
      html: '<img src="tg://photo?id=chart" tg-spoiler>',
      media: [{ id: "chart", media: { type: "photo", media: file_id } }],
    });
    expect(listed.result.rich_message.blocks).toEqual([
      {
        type: "photo",
        photo: byUrl.result.rich_message.blocks[0].photo,
        has_spoiler: true,
      },
    ]);
    const voice = await send({
      blocks: [
        {
          type: "voice_note",
          voice_note: { type: "voice_note", media: "https://e.com/a.ogg" },
        },
      ],
    });
    expect(voice.result.rich_message.blocks[0]).toEqual({
      type: "voice_note",
      voice_note: expect.objectContaining({ mime_type: "audio/ogg" }),
    });
  });

  it("takes a media URL whose extension is a JavaScript name", async () => {
    const { send } = await setup();
    const { ok, result } = await send({
      markdown: "![x](https://e.com/a.constructor)",
    });
    expect(ok).toBe(true);
    expect(result.rich_message.blocks[0].type).toBe("photo");
  });

  it("needs the right to send text and each kind of media", async () => {
    const { server, api } = await setup();
    const { id } = (await api("getMe")).result;
    const post = (text) =>
      api("sendRichMessage", {
        chat_id: GROUP,
        rich_message: { markdown: text },
      });
    const refused =
      "Bad Request: not enough rights to send the rich message to the chat";
    const admin = await server.addBot({ token: SECOND, username: "admin_bot" });
    await server.setBotMembership(GROUP, admin.id, {
      status: "administrator",
      rights: { can_restrict_members: true },
    });
    // A plain member, which another administrator may restrict.
    await server.setBotMembership(GROUP, id, { status: "member" });
    const allow = async (permissions) =>
      expect(
        await api(
          "restrictChatMember",
          { chat_id: GROUP, user_id: id, permissions },
          SECOND,
        ),
      ).toMatchObject({ ok: true });
    await allow({ can_send_messages: true });
    expect((await post("text")).ok).toBe(true);
    expect((await post("![](https://e.com/a.png)")).description).toBe(refused);
    await allow({ can_send_messages: false });
    expect((await post("text")).description).toBe(refused);
  });

  it("reports what no source settles instead of guessing", async () => {
    const { server, send } = await setup();
    const answer = await send({ html: "<tg-thinking>hm</tg-thinking>" });
    expect(answer).toMatchObject({
      status: 404,
      description: "Not Found: method not found",
    });
    expect((await server.getCalls()).unimplemented).toContain(
      "rich_message with a thinking block outside a draft",
    );
  });

  it("keeps the message in a forward, a copy and a reply", async () => {
    const { api, send } = await setup();
    const { result } = await send({ markdown: "# Report" });
    const from = { from_chat_id: OWNER, message_id: result.message_id };
    const forward = await api("forwardMessage", { chat_id: GROUP, ...from });
    expect(forward.result.rich_message).toEqual(result.rich_message);
    const copy = await api("copyMessage", { chat_id: OWNER, ...from });
    expect(copy.ok).toBe(true);
    const reply = await api("sendMessage", {
      chat_id: OWNER,
      text: "see above",
      reply_parameters: { message_id: result.message_id },
    });
    expect(reply.result.reply_to_message.rich_message).toEqual(
      result.rich_message,
    );
  });
});

describe("editMessageText with rich_message", () => {
  it("replaces the message, from text and back", async () => {
    const { api } = await setup();
    const { result } = await api("sendMessage", {
      chat_id: OWNER,
      text: "https://e.com",
      link_preview_options: { is_disabled: true },
    });
    const edit = (fields) =>
      api("editMessageText", {
        chat_id: OWNER,
        message_id: result.message_id,
        ...fields,
      });
    const rich = await edit({ rich_message: { markdown: "*new*" } });
    expect(rich.result.rich_message.blocks).toEqual([
      paragraph({ type: "italic", text: "new" }),
    ]);
    expect(rich.result).not.toHaveProperty("text");
    expect(rich.result).not.toHaveProperty("entities");
    expect(rich.result).not.toHaveProperty("link_preview_options");
    expect(
      (await edit({ rich_message: { markdown: "_new_" } })).description,
    ).toMatch(/^Bad Request: message is not modified/);
    const text = await edit({ text: "plain" });
    expect(text.result.text).toBe("plain");
    expect(text.result).not.toHaveProperty("rich_message");
  });

  it("does not turn a photo into a rich message", async () => {
    const { api } = await setup();
    const { result } = await api("sendPhoto", {
      chat_id: OWNER,
      photo: "https://e.com/a.png",
    });
    const answer = await api("editMessageText", {
      chat_id: OWNER,
      message_id: result.message_id,
      rich_message: { markdown: "x" },
    });
    expect(answer.description).toBe(
      "Bad Request: there is no text in the message to edit",
    );
  });
});

describe("buttons in a rich message", () => {
  const rich = {
    blocks: [
      {
        type: "buttons",
        buttons: [
          { text: { type: "bold", text: "Go" }, callback_data: "go" },
          { text: "Site", url: "https://e.com" },
        ],
      },
    ],
  };

  it("are pressed, opened and waited for as a keyboard's", async () => {
    const { server, api, send, updates } = await setup();
    const { result } = await send(rich);
    await updates();
    const id = result.message_id;
    await expect(
      server.waitFor({ kind: "message", chatId: OWNER, buttonText: "Go" }),
    ).resolves.toMatchObject({ exists: true });
    const pressed = server.pressDirectButton(OWNER, id, "go");
    const [{ callback_query: query }] = await updates();
    expect(query).toMatchObject({ data: "go", message: { message_id: id } });
    await api("answerCallbackQuery", { callback_query_id: query.id });
    await expect(pressed).resolves.toMatchObject({ answered: true });
    await expect(
      server.openDirectUrlButton(OWNER, id, "Site"),
    ).resolves.toEqual({ url: "https://e.com" });
  });
});

describe("the order of a rich message's buttons", () => {
  it("is top to bottom, whether in a row, a text or a caption", () => {
    const text = (name) => ({
      type: "button",
      button: { text: name, callback_data: name },
    });
    const row = (...names) => ({
      type: "buttons",
      buttons: names.map((name) => text(name).button),
    });
    const message = {
      blocks: [
        { type: "paragraph", text: ["see ", text("1")] },
        row("2", "3"),
        {
          type: "details",
          summary: text("4"),
          blocks: [{ type: "paragraph", text: text("5") }, row("6")],
        },
        { type: "blockquote", blocks: [row("7")], credit: text("8") },
        { type: "table", caption: text("9"), cells: [[{ text: text("10") }]] },
        {
          type: "collage",
          blocks: [row("11")],
          caption: { text: text("12"), credit: text("13") },
        },
        { type: "list", items: [{ blocks: [row("14")] }] },
        {
          type: "expandable_blockquote",
          blocks: [{ type: "paragraph", text: text("15") }],
        },
      ],
    };
    const { blocks: made } = readRichMessage(message, {
      input: () => () => ({}),
      source: () => ({}),
      user: () => null,
    })();
    expect(
      richMessageButtons({ blocks: made }).map(({ text }) => text),
    ).toEqual(Array.from({ length: 15 }, (_, index) => String(index + 1)));
  });
});

describe("drafts", () => {
  it("shows a draft for 30 seconds, or until the bot sends a message", async () => {
    const { server, api } = await setup({
      clock: { mode: "manual", now: NOW },
    });
    const draft = (fields) =>
      api("sendRichMessageDraft", { chat_id: OWNER, draft_id: 7, ...fields });
    const partial = { rich_message: { html: "<tg-thinking>hm</tg-thinking>" } };
    expect(await draft(partial)).toMatchObject({ ok: true, result: true });
    expect(await server.getDraft(OWNER)).toEqual({
      draft_id: 7,
      rich_message: { blocks: [{ type: "thinking", text: "hm" }] },
      can_stop: false,
      keep_on_stop: false,
      stopped: false,
    });
    expect(await server.getDirectMessages(OWNER)).toHaveLength(1);
    await server.advanceTime(29_999);
    expect(await server.getDraft(OWNER)).not.toBeNull();
    await server.advanceTime(1);
    expect(await server.getDraft(OWNER)).toBeNull();
    await draft(partial);
    await api("sendMessage", { chat_id: OWNER, text: "done" });
    expect(await server.getDraft(OWNER)).toBeNull();
  });

  it("takes text, or none for Thinking…", async () => {
    const { server, api } = await setup();
    const draft = (text) =>
      api("sendMessageDraft", {
        chat_id: OWNER,
        draft_id: 1,
        text,
        parse_mode: "HTML",
      });
    await draft("<b>par</b>");
    expect(await server.getDraft(OWNER)).toMatchObject({
      text: "par",
      entities: [{ type: "bold", offset: 0, length: 3 }],
    });
    await draft("");
    expect(await server.getDraft(OWNER)).toMatchObject({ text: "" });
    expect((await draft("a".repeat(4097))).description).toBe(
      "Bad Request: MESSAGE_TOO_LONG",
    );
  });

  it("tells the bot when the user stops it", async () => {
    const { server, api, updates } = await setup();
    await updates();
    const draft = (id, fields = {}) =>
      api("sendMessageDraft", {
        chat_id: OWNER,
        draft_id: id,
        text: "partial",
        ...fields,
      });
    await draft(5);
    await expect(server.stopDraft(OWNER)).rejects.toThrow(/no draft/);
    await draft(5, { can_stop: true });
    await expect(server.stopDraft(OWNER)).resolves.toEqual({ draft_id: 5 });
    expect(await server.getDraft(OWNER)).toBeNull();
    expect(await updates()).toEqual([
      {
        update_id: expect.any(Number),
        stopped_message_generation: {
          chat: expect.objectContaining({ id: OWNER, type: "private" }),
          draft_id: 5,
        },
      },
    ]);
    // The bot may not have heard yet: its next change shows nothing.
    expect((await draft(5, { can_stop: true })).ok).toBe(true);
    expect(await server.getDraft(OWNER)).toBeNull();
    await draft(6, { can_stop: true, keep_on_stop: true });
    await server.stopDraft(OWNER);
    expect(await server.getDraft(OWNER)).toMatchObject({
      text: "partial",
      stopped: true,
    });
  });

  it("says that a rich draft reads right to left", async () => {
    const { server, api } = await setup();
    await api("sendRichMessageDraft", {
      chat_id: OWNER,
      draft_id: 1,
      rich_message: { markdown: "x", is_rtl: true },
    });
    expect((await server.getDraft(OWNER)).rich_message).toEqual({
      blocks: [paragraph("x")],
      is_rtl: true,
    });
  });

  it("shows a stopped draft_id again in the next answer", async () => {
    const { server, api } = await setup();
    const draft = () =>
      api("sendMessageDraft", {
        chat_id: OWNER,
        draft_id: 1,
        text: "partial",
        can_stop: true,
      });
    for (const next of [
      () => api("sendMessage", { chat_id: OWNER, text: "stopped" }),
      () => server.sendDirectMessage(OWNER, "another question"),
    ]) {
      await draft();
      await server.stopDraft(OWNER);
      await draft();
      expect(await server.getDraft(OWNER)).toBeNull();
      await next();
      await draft();
      expect(await server.getDraft(OWNER)).toMatchObject({ draft_id: 1 });
    }
  });

  it("belongs to private chats and takes no new files", async () => {
    const { server, api } = await setup();
    expect(
      (
        await api("sendMessageDraft", {
          chat_id: GROUP,
          draft_id: 1,
          text: "x",
        })
      ).description,
    ).toBe("Bad Request: TEXTDRAFT_PEER_INVALID");
    const photo = { type: "photo", media: "https://e.com/a.png" };
    expect(
      (
        await api("sendRichMessageDraft", {
          chat_id: OWNER,
          draft_id: 1,
          rich_message: { blocks: [{ type: "photo", photo }] },
        })
      ).description,
    ).toBe("Bad Request: new files can't be uploaded using the method");
    expect(
      (
        await api("sendMessageDraft", {
          chat_id: OWNER,
          draft_id: 0,
          text: "x",
        })
      ).status,
    ).toBe(404);
    expect(await server.getDraft(OWNER)).toBeNull();
  });

  it("comes back with a snapshot", async () => {
    const { server, api } = await setup({
      clock: { mode: "manual", now: NOW },
    });
    await api("sendMessageDraft", { chat_id: OWNER, draft_id: 3, text: "a" });
    await api("getUpdates", { offset: -1 });
    const saved = await server.snapshot();
    await api("sendMessage", { chat_id: OWNER, text: "done" });
    await server.restore(saved);
    expect(await server.getDraft(OWNER)).toMatchObject({ draft_id: 3 });
    await server.advanceTime(30_000);
    expect(await server.getDraft(OWNER)).toBeNull();
  });
});

describe("the viewer", () => {
  const ctx = makeContext({ chat: { id: OWNER, type: "private" } });
  const hostile = '<script>alert("x")</script>';

  it("draws every block and escapes what is in it", () => {
    const text = [hostile, { type: "bold", text: hostile }];
    const out = renderRichMessage(
      {
        is_rtl: true,
        blocks: [
          { type: "paragraph", text },
          { type: "heading", text, size: 2 },
          { type: "pre", text: hostile, language: hostile },
          { type: "mathematical_expression", expression: hostile },
          { type: "blockquote", blocks: [paragraph(text)], credit: hostile },
          { type: "details", summary: hostile, blocks: [], is_open: true },
          { type: "list", items: [{ label: hostile, blocks: [] }] },
          {
            type: "table",
            caption: hostile,
            cells: [[{ text, is_header: true, align: "right", colspan: 2 }]],
          },
          {
            type: "buttons",
            align: hostile,
            buttons: [{ text, callback_data: hostile }],
          },
          { type: "paragraph", text: { type: "anchor", name: hostile } },
        ],
      },
      ctx,
    );
    expect(out).not.toContain("<script");
    expect(out).toContain('dir="rtl"');
    expect(out).toContain('aria-level="2"');
    expect(out).toContain('<th colspan="2" data-align="right">');
    expect(out).toContain('<details class="tv-rich-details" open="">');
  });

  it("opens only safe links", () => {
    const link = (url) =>
      renderRichMessage(
        { blocks: [paragraph({ type: "url", text: "x", url })] },
        ctx,
      );
    expect(link("https://e.com")).toContain('href="https://e.com"');
    expect(link("javascript:alert(1)")).not.toContain("href");
  });

  it("links an address to the address, not to the text shown", () => {
    const html = renderRichMessage(
      {
        blocks: [
          paragraph({
            type: "email_address",
            text: "contact us",
            email_address: "a@b.com",
          }),
        ],
      },
      ctx,
    );
    expect(html).toContain('href="mailto:a@b.com"');
  });

  it("draws a message, a reply to it and a draft", async () => {
    const { server, api, send } = await setup({ ui: true });
    const { result } = await send({
      markdown: "## Plan\n\n![](https://e.com/a.png)",
    });
    await api("sendMessage", {
      chat_id: OWNER,
      text: "re",
      reply_parameters: { message_id: result.message_id },
    });
    await api("sendMessageDraft", {
      chat_id: OWNER,
      draft_id: 2,
      text: "",
      can_stop: true,
    });
    const read = async (path) =>
      (await fetch(`${server.origin}/_fake/ui/api/${path}`)).json();
    const page = await read(`chats/${OWNER}`);
    const drawn = makeContext(page);
    const [, rich, reply] = page.items;
    expect(renderMessage(rich, drawn)).toContain('role="heading"');
    expect(renderMessage(reply, drawn)).toMatch(/tv-quote-text">Plan/);
    expect(renderDraft(page.drafts[0], drawn)).toMatch(/Thinking….*Stop/s);
    const [call] = page.calls;
    expect(call.params.rich_message).toMatch(/^## Plan/);
    await send({ markdown: "**last**" });
    expect((await read(`chats/${OWNER}`)).drafts).toBeUndefined();
    const { chats } = await read("state");
    expect(chats.find((chat) => chat.type === "private").last.preview).toBe(
      "last",
    );
  });
});
