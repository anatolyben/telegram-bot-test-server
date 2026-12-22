// Behaviour a group bot relies on that is easy to get subtly wrong. Each case
// follows the Bot API documentation or Telegram's observable behaviour.
import { afterEach, describe, expect, it, vi } from "vitest";

import { startTestServer } from "../src/index.js";
import { png } from "./fixtures/png.js";

const TOKEN = "123456:TEST";
const BOT = 123456;
const GROUP = -1001000000001;
const OWNER = 5000000001;

const cleanups = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length) await cleanups.pop()();
});

async function setup(options = {}) {
  const server = await startTestServer({
    botToken: TOKEN,
    chats: [{ id: GROUP, title: "Test Group", ownerId: OWNER }],
    ...options,
  });
  cleanups.push(() => server.stop());
  async function api(method, params = {}) {
    const response = await fetch(`${server.origin}/bot${TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
    });
    return { status: response.status, ...(await response.json()) };
  }
  async function member() {
    const id = await server.createUser();
    await server.join(GROUP, id);
    return id;
  }
  // The next callback query from getUpdates, confirming the updates before it.
  let offset = 0;
  async function nextCallbackQuery() {
    for (;;) {
      const { result } = await api("getUpdates", { offset, timeout: 5 });
      for (const update of result) {
        offset = update.update_id + 1;
        if (update.callback_query) return update.callback_query;
      }
    }
  }
  return { server, api, member, nextCallbackQuery };
}

describe("moderation", () => {
  it("refuses to restrict or ban the owner, an administrator or the bot itself", async () => {
    const { api } = await setup();
    const mute = { permissions: { can_send_messages: false } };

    expect(
      await api("restrictChatMember", {
        chat_id: GROUP,
        user_id: OWNER,
        ...mute,
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: can't remove chat owner",
    });
    expect(
      await api("banChatMember", { chat_id: GROUP, user_id: OWNER }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: can't remove chat owner",
    });
    expect(
      await api("restrictChatMember", {
        chat_id: GROUP,
        user_id: BOT,
        ...mute,
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: can't restrict self",
    });
    expect(
      await api("banChatMember", { chat_id: GROUP, user_id: BOT }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: user is an administrator of the chat",
    });
  });

  it("keeps a restriction when the user leaves and rejoins", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    await api("restrictChatMember", {
      chat_id: GROUP,
      user_id: ann,
      permissions: { can_send_messages: false },
    });

    await server.leave(GROUP, ann);
    expect(await server.getMember(GROUP, ann)).toMatchObject({
      status: "restricted",
      is_member: false,
    });
    await server.join(GROUP, ann);

    expect(await server.getMember(GROUP, ann)).toMatchObject({
      status: "restricted",
      is_member: true,
      can_send_messages: false,
    });
    await expect(server.post(GROUP, ann, "back again")).rejects.toThrow(
      "CHAT_WRITE_FORBIDDEN",
    );
  });

  it("removes a current member on unban unless only_if_banned is set", async () => {
    const { server, api, member } = await setup();
    const ann = await member();

    await api("unbanChatMember", {
      chat_id: GROUP,
      user_id: ann,
      only_if_banned: true,
    });
    expect((await server.getMember(GROUP, ann)).status).toBe("member");

    await api("unbanChatMember", { chat_id: GROUP, user_id: ann });
    expect((await server.getMember(GROUP, ann)).status).toBe("left");
  });

  it("applies the chat's default permissions to every member", async () => {
    const { server, api, member } = await setup();
    const ann = await member();

    await api("setChatPermissions", {
      chat_id: GROUP,
      permissions: { can_send_messages: false },
    });

    expect(
      (await api("getChat", { chat_id: GROUP })).result.permissions,
    ).toMatchObject({ can_send_messages: false, can_send_photos: false });
    await expect(server.post(GROUP, ann, "hello")).rejects.toThrow(
      "CHAT_WRITE_FORBIDDEN",
    );
  });

  it.each([
    { status: "member" },
    { status: "administrator", rights: { can_restrict_members: false } },
  ])(
    "refuses default-permission changes without restriction rights: %j",
    async (membership) => {
      const { server, api, member } = await setup();
      const ann = await member();
      const before = (await api("getChat", { chat_id: GROUP })).result
        .permissions;
      await server.setBotMembership(GROUP, BOT, membership);
      const denied = await api("setChatPermissions", {
        chat_id: GROUP,
        permissions: { can_send_messages: false },
      });
      expect(denied).toMatchObject({
        status: 400,
        ok: false,
        description:
          "Bad Request: not enough rights to change chat permissions",
      });
      expect(
        (await api("getChat", { chat_id: GROUP })).result.permissions,
      ).toEqual(before);
      expect((await server.getMember(GROUP, ann)).status).toBe("member");
      await expect(
        server.post(GROUP, ann, "still allowed"),
      ).resolves.toBeTypeOf("number");
      expect(
        (await server.getCalls()).calls.find(
          (call) => call.method === "setChatPermissions",
        ),
      ).toMatchObject({ applied: false, outcome: "rejected" });
    },
  );

  it("refuses group default permissions on a channel without changing channel state", async () => {
    const { server, api } = await setup();
    const channel = await server.createChat({
      ownerId: OWNER,
      type: "channel",
      title: "Channel",
    });
    await server.setBotMembership(channel, BOT, { status: "administrator" });
    const before = (await api("getChat", { chat_id: channel })).result;
    expect(
      await api("setChatPermissions", {
        chat_id: channel,
        permissions: { can_send_messages: false },
      }),
    ).toMatchObject({
      status: 400,
      ok: false,
      description: "Bad Request: can't change channel chat permissions",
    });
    expect((await api("getChat", { chat_id: channel })).result).toEqual(before);
  });

  it("lets broader permissions imply narrower ones unless they are independent", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const bob = await member();
    const permissions = { can_send_other_messages: true };

    await api("restrictChatMember", {
      chat_id: GROUP,
      user_id: ann,
      permissions,
    });
    await api("restrictChatMember", {
      chat_id: GROUP,
      user_id: bob,
      permissions,
      use_independent_chat_permissions: true,
    });

    expect(await server.getMember(GROUP, ann)).toMatchObject({
      can_send_messages: true,
      can_send_photos: true,
    });
    expect(await server.getMember(GROUP, bob)).toMatchObject({
      can_send_messages: false,
      can_send_other_messages: true,
    });
  });

  it("defaults can_manage_topics to can_pin_messages, and reactions to the can_send_messages passed", async () => {
    const { server, api, member } = await setup();
    const ann = await member();

    await api("setChatPermissions", {
      chat_id: GROUP,
      permissions: { can_send_messages: true, can_pin_messages: true },
    });
    expect(
      (await api("getChat", { chat_id: GROUP })).result.permissions,
    ).toMatchObject({ can_pin_messages: true, can_manage_topics: true });
    await api("restrictChatMember", {
      chat_id: GROUP,
      user_id: ann,
      permissions: { can_send_polls: true },
    });
    expect(await server.getMember(GROUP, ann)).toMatchObject({
      can_send_polls: true,
      can_send_messages: true,
      can_react_to_messages: false,
    });
  });

  it("checks the photo permission separately from the text permission", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    await api("restrictChatMember", {
      chat_id: GROUP,
      user_id: ann,
      permissions: { can_send_messages: true },
      use_independent_chat_permissions: true,
    });

    await expect(server.post(GROUP, ann, "text is fine")).resolves.toBeTypeOf(
      "number",
    );
    await expect(
      server.post(GROUP, ann, {
        photo: Buffer.from("jpg"),
        caption: "no photos",
      }),
    ).rejects.toThrow("CHAT_WRITE_FORBIDDEN");
  });

  it("announces a member admitted from a join request with a service message", async () => {
    const { server, api } = await setup();
    const link = (
      await api("createChatInviteLink", {
        chat_id: GROUP,
        creates_join_request: true,
      })
    ).result.invite_link;
    const ann = await server.createUser({ first_name: "Ann" });
    await server.joinByLink(link, ann);

    await api("approveChatJoinRequest", { chat_id: GROUP, user_id: ann });

    const [latest] = await server.getMessages(GROUP);
    expect(latest.new_chat_members).toEqual([
      expect.objectContaining({ id: ann }),
    ]);
  });

  it("revokes the previous primary link when a new one is exported", async () => {
    const { server, api } = await setup();
    const first = (await api("exportChatInviteLink", { chat_id: GROUP }))
      .result;
    await api("exportChatInviteLink", { chat_id: GROUP });

    await expect(
      server.joinByLink(first, await server.createUser()),
    ).rejects.toThrow("INVITE_HASH_EXPIRED");
  });
});

describe("messages and buttons", () => {
  it("removes the inline keyboard on an edit without reply_markup, so its buttons stop working", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const sent = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Verify",
        reply_markup: {
          inline_keyboard: [[{ text: "OK", callback_data: "ok" }]],
        },
      })
    ).result;

    const edited = (
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: sent.message_id,
        text: "Verified",
      })
    ).result;

    expect(edited).not.toHaveProperty("reply_markup");
    await expect(
      server.pressButton(GROUP, sent.message_id, ann, "ok"),
    ).rejects.toThrow("no button");
  });

  it("refuses an edit that changes nothing, and edits of other users' messages", async () => {
    const { server, api, member } = await setup();
    const sent = (await api("sendMessage", { chat_id: GROUP, text: "same" }))
      .result;
    const theirs = await server.post(GROUP, await member(), "mine");

    expect(
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: sent.message_id,
        text: "same",
      }),
    ).toMatchObject({ status: 400 });
    expect(
      (
        await api("editMessageText", {
          chat_id: GROUP,
          message_id: sent.message_id,
          text: "same",
        })
      ).description,
    ).toMatch(/^Bad Request: message is not modified/);
    expect(
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: theirs,
        text: "x",
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: message can't be edited",
    });
  });

  it("refuses inline buttons without text or an action, and callback_data outside 1-64 bytes", async () => {
    const { api } = await setup();
    const keyboard = (button) => ({ inline_keyboard: [[button]] });
    const send = (button, chatId = GROUP) =>
      api("sendMessage", {
        chat_id: chatId,
        text: "Choose",
        reply_markup: keyboard({ text: "Go", ...button }),
      });
    const unparsable = (reason) => ({
      status: 400,
      description: `Bad Request: can't parse InlineKeyboardButton: ${reason}`,
    });
    const textButton = unparsable(
      "Text buttons are not allowed in the inline keyboard",
    );
    const badData = {
      status: 400,
      description: "Bad Request: BUTTON_DATA_INVALID",
    };

    expect(await send({})).toMatchObject(textButton);
    expect(await send({ callback_data: "" })).toMatchObject(textButton);
    // The text is read before the action.
    expect(
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Choose",
        reply_markup: keyboard({ callback_data: "a" }),
      }),
    ).toMatchObject(unparsable('Can\'t find field "text"'));
    expect(await send({ text: true, callback_data: "a" })).toMatchObject(
      unparsable('Field "text" must be of type String'),
    );
    // The keyboard is read with the request, before the chat; the data
    // length is Telegram's servers' check, after it.
    expect(await send({}, -1009999999999)).toMatchObject(textButton);
    expect(
      await send({ callback_data: "x".repeat(65) }, -1009999999999),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: chat not found",
    });
    // The inline rows are read even when a reply keyboard wins.
    expect(
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Choose",
        reply_markup: { keyboard: [["a"]], inline_keyboard: [[{ text: "t" }]] },
      }),
    ).toMatchObject(textButton);
    const poll = (
      await api("sendPoll", {
        chat_id: GROUP,
        question: "Ready?",
        options: ["Yes", "No"],
      })
    ).result;
    const stop = (button) =>
      api("stopPoll", {
        chat_id: GROUP,
        message_id: poll.message_id,
        reply_markup: keyboard({ text: "Go", ...button }),
      });
    expect(await stop({})).toMatchObject(textButton);
    expect(await stop({ callback_data: "x".repeat(65) })).toMatchObject(
      badData,
    );
    expect(await send({ callback_data: "x".repeat(65) })).toMatchObject(
      badData,
    );
    // The limit is in UTF-8 bytes: 33 "é" are 66 bytes.
    expect(await send({ callback_data: "é".repeat(33) })).toMatchObject(
      badData,
    );
    const sent = await send({ callback_data: "é".repeat(32) });
    expect(sent).toMatchObject({ ok: true });
    expect(
      await api("editMessageReplyMarkup", {
        chat_id: GROUP,
        message_id: sent.result.message_id,
        reply_markup: {
          inline_keyboard: [[{ text: "Go", callback_data: "x".repeat(65) }]],
        },
      }),
    ).toMatchObject(badData);
  });

  // What Telegram answered, recorded by test/live.test.js's calls.
  it("answers getMe with every field Telegram gives, in its order", async () => {
    const { api } = await setup();
    const { result } = await api("getMe");
    expect(result.active_usernames).toEqual([result.username]);
    expect(Object.keys(result)).toEqual([
      "id",
      "is_bot",
      "first_name",
      "username",
      "active_usernames",
      "can_join_groups",
      "can_read_all_group_messages",
      "supports_inline_queries",
      "needs_inline_query_location",
      "supports_guest_queries",
      "can_connect_to_business",
      "has_main_web_app",
      "has_topics_enabled",
      "has_topic_sidebar",
      "allows_users_to_create_topics",
      "can_manage_bots",
      "supports_join_request_queries",
    ]);
  });

  // Which links Telegram kept when it was sent each of them.
  it("drops the links Telegram drops", async () => {
    const { api } = await setup();
    const kept = async (urls) => {
      const { result } = await api("sendMessage", {
        chat_id: GROUP,
        text: "x ".repeat(urls.length),
        entities: urls.map((url, at) => ({
          type: "text_link",
          offset: 2 * at,
          length: 1,
          url,
        })),
      });
      const at = new Set(result.entities?.map(({ offset }) => offset / 2));
      return urls.filter((url, index) => at.has(index));
    };
    const long = (length, char = "a") => char.repeat(length);
    const hosts = (list) => list.map((host) => `http://${host}/`);
    const paths = (list) => list.map((path) => `http://example.com${path}`);
    const taken = [
      ...hosts(["1.2.3.4", "0.0.0.0", "1.2.3.4:3000", "@example.com"]),
      ...hosts(["a.bc", "a.12", "a.b1", "1.2.3.ab", "-a.com", "a_b.x.com"]),
      ...hosts(["a.xn--ab", "пример.рф", "😀.com", "foo.invalid"]),
      ...hosts([`${long(63)}.com`, `a.${long(64)}`, `a.${long(64, "é")}`]),
      ...paths(["", "?x", "#x", "/a'b", "/(x", "/x]y", "/[x]{y}|^`", "/é"]),
      ...paths(['/a"', "/a<", "/a»", "/%zz"]),
      ...["tg://resolve?domain=x", "tg://a_b/é", 'ton://a?x="'],
      ...[`tg://${long(253)}`, "tonsite://a.ton/x", "tonsite://1.2.3.4"],
    ];
    const dropped = [
      ...hosts(["user@example.com", "user:pw@example.com", "[::1]"]),
      ...hosts(["1.2.3", "1.2.33", "999.1.1.1", "01.2.3.44", "1.2.3.4.5"]),
      ...hosts(["a.b", "a.р", "a.c-m", "a.co_m", "a.com.", "a..com"]),
      ...hosts(["a-.com", "a_b.com", "a.xn--a", "a~b.com", "a!b.com"]),
      ...hosts([`${long(64)}.com`, `a.${long(65)}`, `${long(32, "é")}.com`]),
      ...hosts(["teiegram.org", `${long(300, "a.")}com`]),
      ...paths(['/a"b', "/a<b>", "/?a=«b", "/#a”b", '/""', "/a\u00a0b"]),
      ...['tg://a?x="b"', "ton://a/b<c", `tg://${long(254)}`],
      ...["tonsite://ab", "tonsite://a.b", "tonsite://a_b.ton"],
    ];
    expect(await kept(taken)).toEqual(taken);
    expect(await kept(dropped)).toEqual([]);
  });

  it("checks and rewrites the URL of a given text_link", async () => {
    const { server, api } = await setup();
    const ann = await server.createUser();
    const send = (...entities) =>
      api("sendMessage", { chat_id: GROUP, text: "abc", entities });
    const link = (url, offset = 0) => ({
      type: "text_link",
      offset,
      length: 1,
      url,
    });
    for (const [url, kept] of [
      ["example.com", "http://example.com/"],
      ["http://EXAMPLE.com/a b", "http://example.com/a%20b"],
      ["tg:resolve?domain=x", "tg://resolve?domain=x"],
    ]) {
      expect((await send(link(url))).result.entities).toEqual([link(kept)]);
    }
    const { result } = await send(link(`tg://user?id=${ann}`));
    expect(result.entities).toMatchObject([
      { type: "text_mention", offset: 0, length: 1, user: { id: ann } },
    ]);

    const invalid = (url, reason) =>
      `entity URL '${url}' is invalid: ${reason}`;
    for (const [entities, reason] of [
      [[link("nope")], invalid("nope", "Wrong HTTP URL")],
      [
        [link("http://localhost:3000/")],
        invalid("http://localhost:3000/", "Wrong HTTP URL"),
      ],
      [
        [link("ftp://example.com")],
        invalid("ftp://example.com", "Unsupported URL protocol"),
      ],
      [[link("")], invalid("", "URL host is empty")],
      [[link(undefined)], `can't parse MessageEntity: Can't find field "url"`],
      // Before any entity's range.
      [
        [{ type: "bold", offset: 9, length: 1 }, link("nope")],
        invalid("nope", "Wrong HTTP URL"),
      ],
    ]) {
      expect(await send(...entities)).toMatchObject({
        status: 400,
        description: `Bad Request: ${reason}`,
      });
    }
  });

  it("previews the links Telegram previews", async () => {
    const { server, api } = await setup();
    const preview = async (text, more) =>
      (await api("sendMessage", { chat_id: GROUP, text, ...more })).result
        .link_preview_options;
    const given = (url) =>
      api("sendMessage", {
        chat_id: GROUP,
        text: "x",
        link_preview_options: { url },
      });
    const page = "http://example.com";
    for (const [url, shown] of [
      ["example.com", `${page}/`],
      ["https://example.com:80/", "https://example.com/"],
      [`${page}#f`, `${page}/`],
      [`${page}/a/?#f`, `${page}/a`],
      [`${page}/a//?x??`, `${page}/a?x`],
      [`${page}//a//../b`, `${page}/a//../b`],
      [`${page}/é%zz?a=(é|b)"`, `${page}/%C3%A9%zz?a=(%C3%A9%7Cb)%22`],
      ["http://ПРИМЕР.xn--p1ai/", "http://пример.рф/"],
      ["http://a.12/", "http://a.12/"],
    ]) {
      expect((await given(url)).result.link_preview_options).toEqual({
        url: shown,
      });
    }

    const before = await server.getMessages(GROUP);
    for (const url of [
      ...["nope", "http://localhost/", "tg://resolve?domain=x", "ftp://a.com/"],
      ...["http://127.0.0.1/", "http://[::1]/", "http://example.com:8080/"],
      ...["http://user@example.com/", "http://@example.com/", `${page}/a b`],
      ...["http://foo.local/", "http://foo.onion/", "http://a.b/"],
    ]) {
      expect(await given(url)).toMatchObject({
        status: 400,
        description: "Bad Request: WEBPAGE_URL_INVALID",
      });
    }
    for (const [text, reason] of [
      ["x".repeat(4097), "message is too long"],
      [" ", "MESSAGE_EMPTY"],
    ]) {
      const link_preview_options = { url: "nope" };
      expect(
        await api("sendMessage", {
          chat_id: GROUP,
          text,
          link_preview_options,
        }),
      ).toMatchObject({ description: `Bad Request: ${reason}` });
    }
    expect(await server.getMessages(GROUP)).toEqual(before);

    // A text's first link that can have one, without its user info.
    const next = "http://example.org/";
    for (const first of [
      ...["http://127.0.0.1/", "http://example.com:8080/", "ton://a"],
      ...["http://foo.local/", "example.com", "example.com?x"],
    ]) {
      expect(await preview(`${first} ${next}`)).toEqual({ url: next });
    }
    expect(await preview("http://user@example.com:80/x#y")).toEqual({
      url: `${page}/x`,
    });
    expect(await preview("http://127.0.0.1/")).toBeUndefined();
    const link_preview_options = { is_disabled: true };
    expect(
      await preview("http://127.0.0.1/", { link_preview_options }),
    ).toEqual(link_preview_options);
  });

  it("finds no ~ in a domain, and no part of a tonsite: link", async () => {
    const { api } = await setup();
    const text = "http://a~b.com/x ~a.com tonsite://ab tonsite://a.ton";
    const { result } = await api("sendMessage", { chat_id: GROUP, text });
    expect(
      result.entities.map(({ offset, length }) =>
        text.slice(offset, offset + length),
      ),
    ).toEqual(["b.com/x", "a.com", "tonsite://a.ton"]);
  });

  it("checks the web_app buttons of a reply keyboard", async () => {
    const { server, api } = await setup();
    const ann = await server.createUser();
    await server.sendDirectMessage(ann, "/start");
    const send = (button, chat_id = ann) =>
      api("sendMessage", {
        chat_id,
        text: "x",
        reply_markup: { keyboard: [["plain", { text: "Go", ...button }]] },
      });
    const app = (url) => ({ web_app: { url } });
    expect((await send(app("https://example.com"))).ok).toBe(true);
    // It is a contact button.
    const contact = { ...app("nope"), request_contact: true };
    expect((await send(contact)).ok).toBe(true);
    const invalid = (url, reason) =>
      `keyboard button Web App URL '${url}' is invalid: ${reason}`;
    const http = "http://example.com/";
    for (const [button, reason, chat] of [
      [app(http), invalid(http, "Only HTTPS links are allowed")],
      [
        app("https://localhost/"),
        invalid("https://localhost/", "Wrong HTTP URL"),
      ],
      [
        app("tg://user?id=1"),
        "link to a user can't be used in Web App URL buttons",
      ],
      [app("https://a.b/"), "BUTTON_URL_INVALID"],
      [{ web_app: {} }, `can't parse KeyboardButton: Can't find field "url"`],
      [
        { web_app: "x" },
        `can't parse KeyboardButton: Field "web_app" must be of type Object`,
      ],
      [
        app("https://example.com"),
        "web App buttons can be used in private chats only",
        GROUP,
      ],
    ]) {
      expect(await send(button, chat)).toMatchObject({
        status: 400,
        description: `Bad Request: ${reason}`,
      });
    }
  });

  it("refuses an explicit entity in Telegram's words", async () => {
    const { api } = await setup();
    const send = (...entities) =>
      api("sendMessage", {
        chat_id: GROUP,
        text: "a😀c",
        entities: entities.map((entity) => ({
          type: "bold",
          offset: 0,
          length: 1,
          ...entity,
        })),
      });
    expect((await send({ offset: "0" })).result.entities).toEqual([
      { type: "bold", offset: 0, length: 1 },
    ]);
    const parse = "can't parse MessageEntity: ";
    for (const [entities, reason] of [
      [
        [{ offset: 9 }],
        "entity begins after the end of the text at UTF-16 offset 9",
      ],
      [
        [{ length: 9 }],
        "entity beginning at UTF-16 offset 0 ends after the end of the text at UTF-16 offset 9",
      ],
      // They become one.
      [
        [{ length: 9 }, { length: 2 }],
        "entity beginning at UTF-16 offset 0 ends after the end of the text at UTF-16 offset 9",
      ],
      [
        [{ offset: 2 }],
        "entity begins in a middle of a UTF-16 symbol at byte offset 5",
      ],
      [
        [{ offset: 1 }],
        "entity beginning at UTF-16 offset 1 ends in a middle of a UTF-16 symbol at byte offset 5",
      ],
      [[{ offset: -1 }], "receive an entity with incorrect offset -1"],
      [
        [{ length: 1000001 }],
        "receive an entity with incorrect length 1000001",
      ],
      [[{ offset: undefined }], `${parse}Can't find field "offset"`],
      [[{ length: null }], `${parse}Field "length" must be a Number`],
      [[{ offset: 0.5 }], `${parse}Field "offset" must be a valid Number`],
      [[{ type: "text_mention" }], `${parse}Can't find field "user"`],
      [[{ type: "text_mention", user: { id: 0 } }], "user not found"],
    ]) {
      expect(await send(...entities)).toMatchObject({
        status: 400,
        description: `Bad Request: ${reason}`,
      });
    }
  });

  it("leaves the text of a dropped link as if it had none", async () => {
    const { api } = await setup();
    const link = (text) => `<a href="http://a.b/">${text}</a>`;
    const send = async (text) =>
      (await api("sendMessage", { chat_id: GROUP, text, parse_mode: "HTML" }))
        .result;
    expect((await send(`<b>a${link("b")}c</b>`)).entities).toEqual([
      { type: "bold", offset: 0, length: 3 },
    ]);
    const found = await send(link("example.com @telegram"));
    expect(found.entities).toEqual([
      { type: "url", offset: 0, length: 11 },
      { type: "mention", offset: 12, length: 9 },
    ]);
    expect(await send(link("x"))).not.toHaveProperty("link_preview_options");

    for (const url of ["http://a.b/", "a.b", "http://[::1]/"]) {
      const { result } = await api("sendRichMessage", {
        chat_id: GROUP,
        rich_message: { markdown: `a [b](${url}) c` },
      });
      expect(result.rich_message.blocks[0].text).toBe("a b c");
    }
  });

  // What Telegram answered, recorded by test/live.test.js's calls.
  it("checks and rewrites a button's URL as Telegram does", async () => {
    const { server, api } = await setup();
    const ann = await server.createUser();
    const send = (button, more) =>
      api("sendMessage", {
        chat_id: GROUP,
        text: "x",
        reply_markup: { inline_keyboard: [[{ text: "Go", ...button }]] },
        ...more,
      });
    for (const [button, kept] of [
      [{ url: "example.com" }, { url: "http://example.com/" }],
      [{ url: "http://127.0.0.1/" }, { url: "http://127.0.0.1/" }],
      [{ url: "tg:resolve?domain=x" }, { url: "tg://resolve?domain=x" }],
      [{ url: `tg://user?id=${ann}` }, { url: `tg://user?id=${ann}` }],
      [
        { web_app: { url: "https://example.com" } },
        { web_app: { url: "https://example.com/" } },
      ],
    ]) {
      const { result } = await send(button);
      expect(result.reply_markup.inline_keyboard).toEqual([
        [{ text: "Go", ...kept }],
      ]);
    }

    const before = await server.getMessages(GROUP);
    const invalid = (what, url, reason) =>
      `inline keyboard button ${what}URL '${url}' is invalid: ${reason}`;
    const https = "Only HTTPS links are allowed";
    for (const [button, reason] of [
      ...[
        ["localhost", "Wrong HTTP URL"],
        ["http://localhost:3000", "Wrong HTTP URL"],
        ["https://nope/", "Wrong HTTP URL"],
        ["ftp://example.com", "Unsupported URL protocol"],
        ["not a url", "Disallowed character in URL host"],
      ].map(([url, why]) => [{ url }, invalid("", url, why)]),
      ...[
        ["http://example.com", https],
        ["tg://resolve?domain=x", https],
        ["https://localhost", "Wrong HTTP URL"],
      ].map(([url, why]) => [
        { web_app: { url } },
        invalid("Web App ", url, why),
      ]),
      [
        { login_url: { url: "http://example.com" } },
        invalid("login ", "http://example.com", https),
      ],
      [
        { login_url: { url: `tg://user?id=${ann}` } },
        "link to a user can't be used in login URL buttons",
      ],
      [{ url: "tg://user?id=1" }, "BUTTON_USER_INVALID"],
      // Telegram takes an IPv4 address, but no IPv6 one, and only a domain
      // that could be one, without user info.
      ...[
        { url: "http://user@example.com/" },
        { url: "http://a.b/" },
        { url: "http://1.2.3/" },
        { url: "http://999.1.1.1/" },
        { url: "http://a_b.com/" },
        { url: 'http://example.com/a"b' },
        { web_app: { url: "https://a.b/" } },
        { url: "http://[::1]:3000" },
        { url: "[2606:4700:4700::1111]" },
        { web_app: { url: "https://[::1]/" } },
        { login_url: { url: "https://[::1]/" } },
      ].map((button) => [button, "BUTTON_URL_INVALID"]),
    ]) {
      expect(await send(button)).toMatchObject({
        status: 400,
        description: `Bad Request: ${reason}`,
      });
    }

    // After the chat and reply are found, before the text's length.
    const wrong = `Bad Request: ${invalid("", "nope", "Wrong HTTP URL")}`;
    const missing = 2 ** 31 - 1;
    for (const [more, description] of [
      [{ chat_id: 1 }, "Bad Request: chat not found"],
      [
        { reply_parameters: { message_id: missing } },
        "Bad Request: message to be replied not found",
      ],
      [{ text: "x".repeat(4097) }, wrong],
      [{ text: " " }, wrong],
    ]) {
      expect((await send({ url: "nope" }, more)).description).toBe(description);
    }
    expect(await server.getMessages(GROUP)).toEqual(before);

    const { result } = await send({ callback_data: "go" });
    const edit = (method, more) =>
      api(method, {
        chat_id: GROUP,
        message_id: result.message_id,
        reply_markup: { inline_keyboard: [[{ text: "Go", url: "nope" }]] },
        ...more,
      });
    expect((await edit("editMessageReplyMarkup")).description).toBe(wrong);
    expect(
      (await edit("editMessageText", { text: "x".repeat(4097) })).description,
    ).toBe(wrong);
  });

  it("keeps only the action Telegram reads from a button that sets several", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const data = "y".repeat(100);

    const sent = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Read more",
        reply_markup: {
          inline_keyboard: [
            [
              {
                text: "Site",
                style: "primary",
                url: "https://example.com",
                callback_data: data,
              },
            ],
          ],
        },
      })
    ).result;

    expect(sent.reply_markup).toEqual({
      inline_keyboard: [
        [{ text: "Site", style: "primary", url: "https://example.com/" }],
      ],
    });
    await expect(
      server.pressButton(GROUP, sent.message_id, ann, data),
    ).rejects.toThrow("no button");
  });

  it("edits text only in a text message and a caption only in a media message", async () => {
    const { server, api } = await setup({ clock: { now: 1_800_000_000_000 } });
    const text = (await api("sendMessage", { chat_id: GROUP, text: "plain" }))
      .result;
    const live = (
      await api("sendLocation", {
        chat_id: GROUP,
        latitude: 51.5,
        longitude: -0.12,
        live_period: 60,
      })
    ).result;
    const photo = (
      await api("sendPhoto", {
        chat_id: GROUP,
        photo: "https://example.com/a.jpg",
        caption: "old",
      })
    ).result;
    const sticker = (
      await api("sendSticker", {
        chat_id: GROUP,
        sticker: "https://example.com/a.webp",
      })
    ).result;

    expect(
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: photo.message_id,
        text: "now text",
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: there is no text in the message to edit",
    });
    expect(
      await api("editMessageCaption", {
        chat_id: GROUP,
        message_id: text.message_id,
        caption: "a caption",
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: there is no caption in the message to edit",
    });
    // A live location stays editable during its period, with no text or
    // caption to edit.
    expect(
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: live.message_id,
        text: "x",
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: there is no text in the message to edit",
    });
    expect(
      await api("editMessageCaption", {
        chat_id: GROUP,
        message_id: live.message_id,
        caption: "x",
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: there is no caption in the message to edit",
    });
    await server.advanceTime(60_000);
    for (const message of [sticker, live]) {
      for (const method of ["editMessageText", "editMessageCaption"]) {
        expect(
          await api(method, {
            chat_id: GROUP,
            message_id: message.message_id,
            text: "x",
            caption: "x",
          }),
        ).toMatchObject({
          status: 400,
          description: "Bad Request: message can't be edited",
        });
      }
    }
  });

  it("refuses to edit a forwarded message or one sent with a reply keyboard, or stop its poll", async () => {
    const { server, api, member } = await setup();
    const said = await server.post(GROUP, await member(), "original words");
    const forward = (
      await api("forwardMessage", {
        chat_id: GROUP,
        from_chat_id: GROUP,
        message_id: said,
      })
    ).result;
    const photo = (
      await api("sendPhoto", {
        chat_id: GROUP,
        photo: "https://example.com/a.jpg",
      })
    ).result;
    const keyboard = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Pick one",
        reply_markup: { keyboard: [[{ text: "A" }]] },
      })
    ).result;
    const cantEdit = {
      status: 400,
      description: "Bad Request: message can't be edited",
    };

    expect(
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: forward.message_id,
        text: "rewritten forward",
      }),
    ).toMatchObject(cantEdit);
    expect(
      await api("editMessageMedia", {
        chat_id: GROUP,
        message_id: forward.message_id,
        media: { type: "photo", media: photo.photo[0].file_id },
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: message media can't be edited",
    });
    expect(
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: keyboard.message_id,
        text: "Picked",
      }),
    ).toMatchObject(cantEdit);
    expect(
      await api("editMessageReplyMarkup", {
        chat_id: GROUP,
        message_id: keyboard.message_id,
        reply_markup: {
          inline_keyboard: [[{ text: "B", callback_data: "b" }]],
        },
      }),
    ).toMatchObject(cantEdit);

    const poll = { chat_id: GROUP, question: "Lunch?", options: ["Yes", "No"] };
    const keyboardPoll = (
      await api("sendPoll", {
        ...poll,
        reply_markup: { keyboard: [[{ text: "A" }]] },
      })
    ).result;
    const forwardedPoll = (
      await api("forwardMessage", {
        chat_id: GROUP,
        from_chat_id: GROUP,
        message_id: (await api("sendPoll", poll)).result.message_id,
      })
    ).result;
    for (const message of [keyboardPoll, forwardedPoll]) {
      expect(
        await api("stopPoll", {
          chat_id: GROUP,
          message_id: message.message_id,
        }),
      ).toMatchObject({
        status: 400,
        description: "Bad Request: poll can't be stopped",
      });
    }
  });

  it("leaves out a caption an edit empties", async () => {
    const { api } = await setup();
    const photo = (
      await api("sendPhoto", {
        chat_id: GROUP,
        photo: "https://example.com/a.jpg",
        caption: "old",
      })
    ).result;

    const edited = await api("editMessageCaption", {
      chat_id: GROUP,
      message_id: photo.message_id,
      caption: "",
    });

    expect(edited.ok).toBe(true);
    expect(edited.result).not.toHaveProperty("caption");
  });

  it("refuses to answer a callback query that was never sent", async () => {
    const { api } = await setup();
    expect(
      await api("answerCallbackQuery", { callback_query_id: "12345" }),
    ).toMatchObject({ status: 400, ok: false });
  });

  it("refuses a callback answer over 200 characters and keeps the query open", async () => {
    const { server, api, member, nextCallbackQuery } = await setup();
    const ann = await member();
    const sent = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Verify",
        reply_markup: {
          inline_keyboard: [[{ text: "OK", callback_data: "ok" }]],
        },
      })
    ).result;
    const press = server.pressButton(GROUP, sent.message_id, ann, "ok");
    const query = await nextCallbackQuery();

    expect(
      await api("answerCallbackQuery", {
        callback_query_id: query.id,
        text: "x".repeat(201),
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: MESSAGE_TOO_LONG",
    });
    expect(
      await api("answerCallbackQuery", {
        callback_query_id: query.id,
        text: "x".repeat(200),
      }),
    ).toMatchObject({ ok: true });
    expect(await press).toMatchObject({
      answered: true,
      text: "x".repeat(200),
    });
  });

  it("gives callback queries an opaque chat_instance, the same for every press in a chat", async () => {
    const { server, api, member, nextCallbackQuery } = await setup();
    const ann = await member();
    await server.sendDirectMessage(ann, "/start");
    const send = async (chatId) =>
      (
        await api("sendMessage", {
          chat_id: chatId,
          text: "Verify",
          reply_markup: {
            inline_keyboard: [[{ text: "OK", callback_data: "ok" }]],
          },
        })
      ).result.message_id;
    const instance = async (press) => {
      const query = await nextCallbackQuery();
      await api("answerCallbackQuery", { callback_query_id: query.id });
      await press;
      return query.chat_instance;
    };

    const group = await instance(
      server.pressButton(GROUP, await send(GROUP), ann, "ok"),
    );
    const groupAgain = await instance(
      server.pressButton(GROUP, await send(GROUP), ann, "ok"),
    );
    const direct = await instance(
      server.pressDirectButton(ann, await send(ann), "ok"),
    );

    expect(group).toMatch(/^-?\d+$/);
    expect(group).not.toBe(String(GROUP));
    expect(groupAgain).toBe(group);
    expect(direct).not.toBe(String(ann));
    expect(direct).not.toBe(group);
  });

  it("lets the bot message a user privately only after the user has written to it", async () => {
    const { server, api } = await setup();
    const ann = await server.createUser();

    expect(
      await api("sendMessage", { chat_id: ann, text: "hi" }),
    ).toMatchObject({
      status: 403,
      description: "Forbidden: bot can't initiate conversation with a user",
    });
    await server.sendDirectMessage(ann, "/start");
    expect(
      await api("sendMessage", { chat_id: ann, text: "hi" }),
    ).toMatchObject({
      ok: true,
    });
  });

  it("marks commands in private messages, emails and links without trailing punctuation", async () => {
    const { server, member } = await setup();
    const ann = await member();
    await server.sendDirectMessage(ann, "/help");
    await server.post(
      GROUP,
      ann,
      "write to ann@example.com or see example.org.",
    );

    const [dm] = await server.getDirectMessages(ann);
    expect(dm.entities).toEqual([
      { type: "bot_command", offset: 0, length: 5 },
    ]);
    const [post] = await server.getMessages(GROUP);
    expect(
      post.entities.map((entity) => [
        entity.type,
        post.text.slice(entity.offset, entity.offset + entity.length),
      ]),
    ).toEqual([
      ["email", "ann@example.com"],
      ["url", "example.org"],
    ]);
  });

  it("finds commands anywhere, hashtags and cashtags, and links only under a known domain", async () => {
    const { server, member } = await setup();
    const ann = await member();
    await server.post(
      GROUP,
      ann,
      "hi /help #news $USD +1-212-555-0123 see package.json or example.com, please /report@bot",
    );

    const [post] = await server.getMessages(GROUP);
    expect(
      post.entities.map((entity) => [
        entity.type,
        post.text.slice(entity.offset, entity.offset + entity.length),
      ]),
    ).toEqual([
      ["bot_command", "/help"],
      ["hashtag", "#news"],
      ["cashtag", "$USD"],
      ["url", "example.com"],
      ["bot_command", "/report@bot"],
    ]);
  });
});

describe("ephemeral messages", () => {
  const button = { inline_keyboard: [[{ text: "OK", callback_data: "ok" }]] };

  /** The first callback query waiting in the bot's getUpdates queue. */
  async function callbackQuery(api) {
    let query;
    await expect
      .poll(async () => {
        const updates = (await api("getUpdates")).result;
        query = updates.find((update) => update.callback_query)?.callback_query;
        return query;
      })
      .toBeTruthy();
    return query;
  }

  it("gives an ephemeral message message_id 0 and an ephemeral_message_id outside the chat's message ids", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const before = (await api("sendMessage", { chat_id: GROUP, text: "one" }))
      .result;

    const ephemeral = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "only you",
        ephemeral_message_parameters: { receiver_user_id: ann },
      })
    ).result;
    const after = (await api("sendMessage", { chat_id: GROUP, text: "two" }))
      .result;

    expect(ephemeral).toMatchObject({
      message_id: 0,
      receiver_user: { id: ann },
    });
    expect(ephemeral.ephemeral_message_id).toBeGreaterThan(0);
    expect(after.message_id).toBe(before.message_id + 1);
    expect((await server.getMessages(GROUP)).slice(0, 3)).toEqual([
      after,
      ephemeral,
      before,
    ]);
  });

  it("refuses the regular edit and delete methods for an ephemeral message", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const sent = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "only you",
        ephemeral_message_parameters: { receiver_user_id: ann },
      })
    ).result;

    expect(
      await api("editMessageText", {
        chat_id: GROUP,
        message_id: sent.message_id,
        text: "changed",
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: message to edit not found",
    });
    expect(
      await api("deleteMessage", {
        chat_id: GROUP,
        message_id: sent.message_id,
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: message to delete not found",
    });
    expect(
      await server.getEphemeralMessage(GROUP, sent.ephemeral_message_id),
    ).toMatchObject({ deleted: false, message: { text: "only you" } });
  });

  it("edits the text and keyboard of an ephemeral message and deletes it through the ephemeral methods", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const bob = await member();
    const id = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "only you",
        reply_markup: button,
        ephemeral_message_parameters: { receiver_user_id: ann },
      })
    ).result.ephemeral_message_id;
    const target = {
      chat_id: GROUP,
      receiver_user_id: ann,
      ephemeral_message_id: id,
    };

    expect(
      await api("editEphemeralMessageText", {
        ...target,
        text: "<b>done</b>",
        parse_mode: "HTML",
        reply_markup: button,
      }),
    ).toMatchObject({ ok: true, result: true });
    expect((await server.getEphemeralMessage(GROUP, id)).message).toMatchObject(
      {
        message_id: 0,
        text: "done",
        entities: [{ type: "bold", offset: 0, length: 4 }],
        reply_markup: button,
        edit_date: expect.any(Number),
      },
    );
    expect(await api("editEphemeralMessageReplyMarkup", target)).toMatchObject({
      ok: true,
      result: true,
    });
    expect(
      (await server.getEphemeralMessage(GROUP, id)).message,
    ).not.toHaveProperty("reply_markup");
    expect(
      await api("editEphemeralMessageText", {
        ...target,
        receiver_user_id: bob,
        text: "not theirs",
      }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(
      await api("deleteEphemeralMessage", {
        chat_id: GROUP,
        ephemeral_message_id: id,
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: invalid receiver_user_id specified",
    });

    expect(await api("deleteEphemeralMessage", target)).toMatchObject({
      ok: true,
      result: true,
    });
    expect(await server.getEphemeralMessage(GROUP, id)).toMatchObject({
      exists: true,
      deleted: true,
    });
    expect(await api("deleteEphemeralMessage", target)).toMatchObject({
      ok: false,
      status: 400,
    });
  });

  it("edits the caption and media of an ephemeral message", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const id = (
      await api("sendPhoto", {
        chat_id: GROUP,
        photo: "https://example.com/a.jpg",
        caption: "old",
        ephemeral_message_parameters: { receiver_user_id: ann },
      })
    ).result.ephemeral_message_id;
    const target = {
      chat_id: GROUP,
      receiver_user_id: ann,
      ephemeral_message_id: id,
    };
    const document = (
      await api("sendDocument", {
        chat_id: GROUP,
        document: "https://example.com/a.pdf",
      })
    ).result.document;

    expect(
      await api("editEphemeralMessageCaption", { ...target, caption: "new" }),
    ).toMatchObject({ ok: true, result: true });
    expect((await server.getEphemeralMessage(GROUP, id)).message).toMatchObject(
      { caption: "new", photo: expect.any(Array) },
    );
    expect(
      await api("editEphemeralMessageMedia", {
        ...target,
        media: { type: "document", media: document.file_id },
      }),
    ).toMatchObject({ ok: true, result: true });
    const { message } = await server.getEphemeralMessage(GROUP, id);
    expect(message).toMatchObject({
      document: { file_id: document.file_id },
    });
    expect(message).not.toHaveProperty("photo");
  });

  it("puts an ephemeral text or caption edit in a text message's text and a media message's caption", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const send = async (method, fields) =>
      (
        await api(method, {
          chat_id: GROUP,
          ...fields,
          ephemeral_message_parameters: { receiver_user_id: ann },
        })
      ).result.ephemeral_message_id;
    const photo = await send("sendPhoto", {
      photo: "https://example.com/a.jpg",
      caption: "cap",
    });
    const text = await send("sendMessage", { text: "hello" });
    const edit = (method, id, fields) =>
      api(method, {
        chat_id: GROUP,
        receiver_user_id: ann,
        ephemeral_message_id: id,
        ...fields,
      });

    expect(
      await edit("editEphemeralMessageText", photo, {
        text: "<b>new</b>",
        parse_mode: "HTML",
      }),
    ).toMatchObject({ ok: true });
    const captioned = (await server.getEphemeralMessage(GROUP, photo)).message;
    expect(captioned).toMatchObject({
      photo: expect.any(Array),
      caption: "new",
      caption_entities: [{ type: "bold", offset: 0, length: 3 }],
    });
    expect(captioned).not.toHaveProperty("text");
    // As a caption, the text may have 1024 characters.
    expect(
      await edit("editEphemeralMessageText", photo, { text: "x".repeat(1025) }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: MEDIA_CAPTION_TOO_LONG",
    });
    expect(
      await edit("editEphemeralMessageCaption", text, { caption: "changed" }),
    ).toMatchObject({ ok: true });
    const changed = (await server.getEphemeralMessage(GROUP, text)).message;
    expect(changed).toMatchObject({ text: "changed" });
    expect(changed).not.toHaveProperty("caption");
    // Telegram has no empty text, and no caption on a sticker.
    const sticker = await send("sendSticker", {
      sticker: "https://example.com/s.webp",
    });
    await edit("editEphemeralMessageCaption", text, { caption: "" });
    await edit("editEphemeralMessageCaption", sticker, { caption: "cap" });
    expect(
      (await server.getEphemeralMessage(GROUP, text)).message,
    ).toMatchObject({ text: "changed" });
    expect(
      (await server.getEphemeralMessage(GROUP, sticker)).message,
    ).not.toHaveProperty("caption");
  });

  it("refuses to send a poll, a dice or a live location as an ephemeral message", async () => {
    const { api, member } = await setup();
    const ann = await member();
    const send = (method, fields) =>
      api(method, {
        chat_id: GROUP,
        ...fields,
        ephemeral_message_parameters: { receiver_user_id: ann },
      });
    const place = { latitude: 1, longitude: 2 };

    for (const [method, fields] of [
      [
        "sendPoll",
        { question: "Ready?", options: [{ text: "Yes" }, { text: "No" }] },
      ],
      ["sendDice", {}],
      ["sendLocation", { ...place, live_period: 60 }],
    ]) {
      expect(await send(method, fields)).toMatchObject({
        status: 400,
        description: "Bad Request: unallowed message content specified",
      });
    }
    expect(await send("sendLocation", place)).toMatchObject({
      ok: true,
      result: { message_id: 0 },
    });
  });

  it("checks an ephemeral send's reply and content before whether the bot may send it", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const stranger = await server.createUser();
    const send = (method, receiver, fields) =>
      api(method, {
        chat_id: GROUP,
        ...fields,
        ephemeral_message_parameters: { receiver_user_id: receiver },
      });
    const missingReply = {
      text: "psst",
      reply_parameters: { message_id: 999999 },
    };
    const notFound = {
      status: 400,
      description: "Bad Request: message to be replied not found",
    };

    expect(await send("sendMessage", stranger, missingReply)).toMatchObject(
      notFound,
    );
    expect(
      await send("sendPoll", stranger, {
        question: "Ready?",
        options: [{ text: "Yes" }, { text: "No" }],
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: unallowed message content specified",
    });
    await server.setBotMembership(GROUP, BOT, { status: "member" });
    expect(await send("sendMessage", ann, missingReply)).toMatchObject(
      notFound,
    );
  });

  it("checks the inline keyboard of an ephemeral edit as the request is read, and its callback_data", async () => {
    const { api, member } = await setup();
    const ann = await member();
    const id = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "only you",
        ephemeral_message_parameters: { receiver_user_id: ann },
      })
    ).result.ephemeral_message_id;
    const edit = (ephemeralMessageId, button) =>
      api("editEphemeralMessageReplyMarkup", {
        chat_id: GROUP,
        receiver_user_id: ann,
        ephemeral_message_id: ephemeralMessageId,
        reply_markup: { inline_keyboard: [[{ text: "Go", ...button }]] },
      });

    expect(await edit(id, { callback_data: "x".repeat(65) })).toMatchObject({
      status: 400,
      description: "Bad Request: BUTTON_DATA_INVALID",
    });
    // A text button is refused before the message is looked up, but after
    // receiver_user_id is read.
    expect(await edit(id + 1, {})).toMatchObject({
      status: 400,
      description:
        "Bad Request: can't parse InlineKeyboardButton: Text buttons are not allowed in the inline keyboard",
    });
    expect(
      await api("editEphemeralMessageReplyMarkup", {
        chat_id: GROUP,
        ephemeral_message_id: id,
        reply_markup: { inline_keyboard: [[{ text: "Go" }]] },
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: invalid receiver_user_id specified",
    });
  });

  it("sends the receiver's button press with the ephemeral message, which no one else can press", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const bob = await member();
    const sent = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Verify",
        reply_markup: button,
        ephemeral_message_parameters: { receiver_user_id: ann },
      })
    ).result;

    await expect(
      server.pressEphemeralButton(GROUP, sent.ephemeral_message_id, bob, "ok"),
    ).rejects.toThrow();
    const press = server.pressEphemeralButton(
      GROUP,
      sent.ephemeral_message_id,
      ann,
      "ok",
    );
    const query = await callbackQuery(api);
    await api("answerCallbackQuery", {
      callback_query_id: query.id,
      text: "thanks",
    });

    expect(await press).toMatchObject({ answered: true, text: "thanks" });
    expect(query).toMatchObject({
      from: { id: ann },
      data: "ok",
      message: {
        message_id: 0,
        ephemeral_message_id: sent.ephemeral_message_id,
        receiver_user: { id: ann },
      },
    });
  });

  it("sends ephemeral messages only to non-bot members of a group or supergroup", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const stranger = await server.createUser();
    await server.addBot({ token: "222:SECOND", username: "second_bot" });
    await server.setBotMembership(GROUP, 222, { status: "member" });
    await server.sendDirectMessage(ann, "hi");
    const basic = await server.createChat({ type: "group", ownerId: OWNER });
    await server.setBotMembership(basic, BOT, { status: "administrator" });
    await server.join(basic, ann);
    const channel = await server.createChat({
      type: "channel",
      ownerId: OWNER,
    });
    await server.setBotMembership(channel, BOT, { status: "administrator" });
    const send = (chat, receiver) =>
      api("sendMessage", {
        chat_id: chat,
        text: "psst",
        ephemeral_message_parameters: { receiver_user_id: receiver },
      });

    expect(await send(basic, ann)).toMatchObject({ ok: true });
    for (const [chat, receiver] of [
      [ann, ann],
      [channel, OWNER],
      [GROUP, stranger],
      [GROUP, 222],
    ]) {
      expect(await send(chat, receiver)).toMatchObject({
        ok: false,
        status: 400,
      });
    }
  });

  it("lets a bot that is not an administrator send one only within 15 seconds of the receiver's callback query", async () => {
    const { server, api, member } = await setup({
      clock: { now: 1_800_000_000_000 },
    });
    const ann = await member();
    const bob = await member();
    const prompt = (
      await api("sendMessage", {
        chat_id: GROUP,
        text: "Verify",
        reply_markup: button,
      })
    ).result;
    await server.setBotMembership(GROUP, BOT, { status: "member" });
    const send = (receiver, callbackQueryId) =>
      api("sendMessage", {
        chat_id: GROUP,
        text: "verified",
        ephemeral_message_parameters: {
          receiver_user_id: receiver,
          ...(callbackQueryId ? { callback_query_id: callbackQueryId } : {}),
        },
      });

    expect(await send(ann)).toMatchObject({ ok: false, status: 400 });
    const press = server.pressButton(GROUP, prompt.message_id, ann, "ok");
    const query = await callbackQuery(api);
    await api("answerCallbackQuery", { callback_query_id: query.id });
    await press;
    await server.advanceTime(15_000);

    expect(await send(bob, query.id)).toMatchObject({
      ok: false,
      status: 400,
    });
    expect(await send(ann, query.id)).toMatchObject({
      ok: true,
      result: { receiver_user: { id: ann } },
    });
    await server.advanceTime(1);
    expect(await send(ann, query.id)).toMatchObject({
      ok: false,
      status: 400,
    });
  });
});

describe("guest bots", () => {
  it("posts a guest bot's reply in the group from that bot, naming the user who called it", async () => {
    const { server, api, member } = await setup();
    const ann = await member();

    const replyId = await server.postGuestBotReply(
      GROUP,
      ann,
      "@helper_bot",
      "see example.org",
    );

    const { message } = await server.getMessage(GROUP, replyId);
    expect(message).toMatchObject({
      from: { is_bot: true, username: "helper_bot" },
      guest_bot_caller_user: { id: ann },
      entities: [{ type: "url" }],
    });
    // The group's own bot can moderate it like any other message.
    expect(
      await api("deleteMessage", { chat_id: GROUP, message_id: replyId }),
    ).toMatchObject({ ok: true });
  });
});

describe("Bot API details", () => {
  it("reads form-encoded booleans as Telegram does: true, yes or 1 in any case", async () => {
    const { server, member } = await setup();
    async function form(method, params) {
      const response = await fetch(`${server.origin}/bot${TOKEN}/${method}`, {
        method: "POST",
        body: new URLSearchParams(params),
      });
      return response.json();
    }
    const ann = await member();
    const gone = await server.post(GROUP, ann, "soon gone");
    await form("deleteMessage", { chat_id: GROUP, message_id: gone });

    const reply = await form("sendMessage", {
      chat_id: GROUP,
      text: "still sent",
      reply_to_message_id: gone,
      allow_sending_without_reply: "True",
    });
    expect(reply).toMatchObject({ ok: true, result: { text: "still sent" } });
    expect(reply.result.reply_to_message).toBeUndefined();
    for (const flag of ["True", "yes", " 1 "]) {
      await form("unbanChatMember", {
        chat_id: GROUP,
        user_id: ann,
        only_if_banned: flag,
      });
      expect((await server.getMember(GROUP, ann)).status).toBe("member");
    }
  });

  it("treats method names case-insensitively and remembers the bot's commands", async () => {
    const { api } = await setup();
    const commands = [{ command: "help", description: "Show help" }];

    await api("SETMYCOMMANDS", { commands });

    expect((await api("getmycommands")).result).toEqual(commands);
  });

  it("keeps one command list per scope and language, and deletes only the one addressed", async () => {
    const { api } = await setup();
    const members = [{ command: "rules", description: "Show the rules" }];
    const admins = [{ command: "ban", description: "Ban a member" }];
    const russian = [{ command: "pravila", description: "Правила" }];
    const chat = { type: "chat", chat_id: GROUP };
    const chatAdmins = { type: "chat_administrators", chat_id: GROUP };
    const commands = async (params) =>
      (await api("getMyCommands", params)).result;

    await api("setMyCommands", { commands: members, scope: chat });
    await api("setMyCommands", { commands: admins, scope: chatAdmins });
    await api("setMyCommands", {
      commands: russian,
      scope: chat,
      language_code: "ru",
    });

    expect(await commands({})).toEqual([]);
    expect(await commands({ scope: { type: "default" } })).toEqual([]);
    expect(await commands({ scope: chat })).toEqual(members);
    expect(
      await commands({ scope: { type: "chat", chat_id: String(GROUP) } }),
    ).toEqual(members);
    expect(await commands({ scope: chatAdmins })).toEqual(admins);
    expect(await commands({ scope: chat, language_code: "ru" })).toEqual(
      russian,
    );

    await api("deleteMyCommands", { scope: chatAdmins });

    expect(await commands({ scope: chatAdmins })).toEqual([]);
    expect(await commands({ scope: chat })).toEqual(members);
    expect(await commands({ scope: chat, language_code: "ru" })).toEqual(
      russian,
    );
  });

  it("refuses a command scope or language_code Telegram cannot use", async () => {
    const { server, api } = await setup();
    const channel = await server.createChat({
      type: "channel",
      ownerId: OWNER,
    });
    await server.setBotMembership(channel, BOT, { status: "administrator" });
    const commands = [{ command: "rules", description: "Show the rules" }];
    const set = (params) => api("setMyCommands", { commands, ...params });
    const refused = (description) => ({
      status: 400,
      description: `Bad Request: ${description}`,
    });
    const unparsable = (reason) =>
      refused(`can't parse BotCommandScope: ${reason}`);
    const member = (userId) => ({
      scope: { type: "chat_member", chat_id: GROUP, user_id: userId },
    });

    expect(await api("getMyCommands", { scope: 5 })).toMatchObject(
      unparsable("BotCommandScope must be an Object"),
    );
    expect(await set({ scope: { type: "bogus" } })).toMatchObject(
      unparsable("Unsupported type specified"),
    );
    // The commands are read first.
    expect(
      await api("setMyCommands", { commands: 5, scope: { type: "bogus" } }),
    ).toMatchObject(refused("expected an Array of BotCommand"));
    expect(await set({ scope: { type: "chat", chat_id: "" } })).toMatchObject(
      unparsable("Empty chat_id specified"),
    );
    expect(
      await set({ scope: { type: "chat_member", chat_id: GROUP } }),
    ).toMatchObject(unparsable('Can\'t find field "user_id"'));
    expect(await set(member(true))).toMatchObject(
      unparsable('Field "user_id" must be a Number'),
    );
    expect(await set(member("ann"))).toMatchObject(
      unparsable('Field "user_id" must be a valid Number'),
    );
    expect(await set(member(0))).toMatchObject(
      unparsable("Invalid user_id specified"),
    );
    expect(
      await set({ scope: { type: "chat", chat_id: -1009999999999 } }),
    ).toMatchObject(refused("chat not found"));
    expect(
      await set({ scope: { type: "chat_administrators", chat_id: OWNER } }),
    ).toMatchObject(refused("can't use specified scope in private chats"));
    expect(
      await api("getMyCommands", { scope: { type: "chat", chat_id: channel } }),
    ).toMatchObject(refused("can't change commands in channel chats"));
    expect(
      await api("deleteMyCommands", { language_code: "RU" }),
    ).toMatchObject(refused("invalid language code specified"));
    expect(
      await set({ scope: { type: "chat", chat_id: OWNER } }),
    ).toMatchObject({ ok: true });
  });

  it("trims commands and descriptions, and refuses ones Telegram refuses", async () => {
    const { api } = await setup();
    const set = (command, description, params = {}) =>
      api("setMyCommands", { commands: [{ command, description }], ...params });
    const refused = (description) => ({
      status: 400,
      description: `Bad Request: ${description}`,
    });

    expect(await set(" /start \n", "  Start the bot ")).toMatchObject({
      ok: true,
    });
    expect((await api("getMyCommands")).result).toEqual([
      { command: "start", description: "Start the bot" },
    ]);
    expect(await set("  /  ", "d")).toMatchObject(
      refused("command must be non-empty"),
    );
    expect(await set("x".repeat(33), "d")).toMatchObject(
      refused("command length must not exceed 32"),
    );
    expect(await set("help", " \n ")).toMatchObject(
      refused("command description must be non-empty"),
    );
    expect(await set("help", "d".repeat(257))).toMatchObject(
      refused("command description length must not exceed 256"),
    );
    // Characters count, not bytes.
    expect(await set("help", "é".repeat(256))).toMatchObject({ ok: true });
    // The scope is checked first.
    expect(await set("", "", { scope: { type: "bogus" } })).toMatchObject(
      refused("can't parse BotCommandScope: Unsupported type specified"),
    );
  });

  it("returns media with the fields the Bot API requires, and files getFile can resolve", async () => {
    const { api } = await setup();
    const video = (
      await api("sendVideo", {
        chat_id: GROUP,
        video: "https://example.com/clip.mp4",
      })
    ).result.video;

    expect(video).toMatchObject({
      file_id: expect.any(String),
      file_unique_id: expect.any(String),
      width: expect.any(Number),
      height: expect.any(Number),
      duration: expect.any(Number),
    });
    expect(await api("getFile", { file_id: video.file_id })).toMatchObject({
      ok: true,
    });
  });

  it("gives file ids, invite links, business connections and login keys opaque identifiers", async () => {
    const { server, api } = await setup();
    const owner = await server.createUser();
    const fileId = (
      await api("sendVideo", {
        chat_id: GROUP,
        video: "https://example.com/a.mp4",
      })
    ).result.video.file_id;
    const identifiers = [
      fileId,
      (await api("getFile", { file_id: fileId })).result.file_path,
      (await api("createChatInviteLink", { chat_id: GROUP })).result
        .invite_link,
      (await api("exportChatInviteLink", { chat_id: GROUP })).result,
      (await server.connectBusiness({ ownerId: owner, rights: {} })).connection
        .id,
      ...(
        await (await fetch(`${server.origin}/.well-known/jwks.json`)).json()
      ).keys.map((key) => key.kid),
    ];

    expect(identifiers).toHaveLength(6);
    for (const identifier of identifiers) {
      expect(identifier).not.toContain("fake");
    }
  });

  it("refuses a file_id or HTTP URL it cannot read, with TDLib's reason", async () => {
    const { api } = await setup();
    const reasons = {
      "not-a-real-file-id":
        "wrong remote file identifier specified: Wrong padding in the string",
      abc$: "wrong remote file identifier specified: Wrong character in the string",
      x: "wrong remote file identifier specified: Wrong string length",
      AAAA: "wrong remote file identifier specified: can't unserialize it. Wrong last symbol",
      AAAE: "wrong remote file identifier specified: can't unserialize it",
      AP8E: "invalid remote file identifier",
      "ftp://example.com/a.jpg":
        "invalid file HTTP URL specified: Unsupported URL protocol",
      "https://example.com:99999/a.jpg":
        "invalid file HTTP URL specified: Wrong port number specified in the URL",
      "https:///a.jpg": "invalid file HTTP URL specified: URL host is empty",
      "https://exa mple.com/a.jpg":
        "invalid file HTTP URL specified: Disallowed character in URL host",
    };

    for (const [photo, reason] of Object.entries(reasons)) {
      expect(await api("sendPhoto", { chat_id: GROUP, photo })).toMatchObject({
        status: 400,
        description: `Bad Request: ${reason}`,
      });
    }
  });

  it("keeps a file's type when it is sent again by file_id", async () => {
    const { api } = await setup();
    const send = (method, field, media) =>
      api(method, { chat_id: GROUP, [field]: media });
    const photo = (
      await send("sendPhoto", "photo", "https://example.com/a.jpg")
    ).result.photo[0];
    const document = (
      await send("sendDocument", "document", "https://example.com/a.pdf")
    ).result.document;
    const animation = (
      await send("sendAnimation", "animation", "https://example.com/a.mp4")
    ).result.animation;

    expect(await send("sendDocument", "document", photo.file_id)).toMatchObject(
      {
        status: 400,
        description: "Bad Request: can't use file of type Photo as Document",
      },
    );
    expect(await send("sendPhoto", "photo", document.file_id)).toMatchObject({
      status: 400,
      description: "Bad Request: can't use file of type Document as Photo",
    });
    const resent = await send("sendDocument", "document", animation.file_id);
    expect(resent.result.animation).toMatchObject({
      file_unique_id: animation.file_unique_id,
    });
  });
});

// https://core.telegram.org/bots/faq#my-bot-is-hitting-limits-how-do-i-avoid-this
describe("flood control", () => {
  const limited = { clock: { now: 1_800_000_000_000 }, floodControl: true };

  it("answers the Bot API server's 429 to a 21st message in a group within a minute", async () => {
    const { server } = await setup(limited);
    const send = (params) =>
      fetch(`${server.origin}/bot${TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: GROUP, ...params }),
      });
    for (let i = 1; i <= 19; i += 1) {
      expect((await send({ text: `notice ${i}` })).status).toBe(200);
      await server.advanceTime(1000);
    }
    // A send refused for its parameters does not count.
    const badButton = { text: "Open", callback_data: "x".repeat(65) };
    expect(
      (
        await send({
          text: "notice 20",
          reply_markup: { inline_keyboard: [[badButton]] },
        })
      ).status,
    ).toBe(400);
    expect((await send({ text: "notice 20" })).status).toBe(200);
    await server.advanceTime(1000);

    const refused = await send({ text: "notice 21" });
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("40");
    expect(await refused.json()).toEqual({
      ok: false,
      error_code: 429,
      description: "Too Many Requests: retry after 40",
      parameters: { retry_after: 40 },
    });
    // Nor does a send refused with 429: asking again gets the same wait.
    expect(await (await send({ text: "notice 21" })).json()).toMatchObject({
      parameters: { retry_after: 40 },
    });
    expect(
      (await server.getMessages(GROUP)).map((message) => message.text),
    ).not.toContain("notice 21");

    await server.advanceTime(40_000);
    expect((await send({ text: "notice 21" })).status).toBe(200);
  });

  // TDLib, for a bot, waits out a flood wait of up to 8 seconds and sends
  // again (NetQueryCreator.cpp total_timeout_limit, NetQueryDelayer::delay).
  it("holds a second message within a second in a chat until it fits, then sends it", async () => {
    const { server, api } = await setup(limited);
    const user = await server.createUser();
    await server.sendDirectMessage(user, "hi");
    expect(
      await api("sendMessage", { chat_id: user, text: "part 1" }),
    ).toMatchObject({ ok: true });

    const second = api("sendMessage", { chat_id: user, text: "part 2" });
    await server.waitFor({
      kind: "call",
      botId: BOT,
      method: "sendMessage",
      params: { text: "part 2" },
    });
    await server.advanceTime(1000);
    expect(await second).toMatchObject({
      ok: true,
      result: { text: "part 2", date: 1_800_000_001 },
    });
  });

  it("answers 429 once a send's waits add up to more than 8 seconds", async () => {
    const { server, api } = await setup(limited);
    const user = await server.createUser();
    await server.sendDirectMessage(user, "hi");
    const sends = Array.from({ length: 10 }, (_, i) =>
      api("sendMessage", { chat_id: user, text: `part ${i + 1}` }),
    );
    for (let i = 1; i <= 10; i += 1) {
      await server.waitFor({
        kind: "call",
        botId: BOT,
        method: "sendMessage",
        params: { text: `part ${i}` },
      });
    }
    // One send fits each second; the others wait again.
    for (let second = 1; second <= 9; second += 1) {
      await server.advanceTime(1000);
    }
    const answers = await Promise.all(sends);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(9);
    expect(answers.filter((answer) => !answer.ok)).toEqual([
      {
        ok: false,
        status: 429,
        error_code: 429,
        description: "Too Many Requests: retry after 1",
        parameters: { retry_after: 1 },
      },
    ]);
  });

  it("counts every message of an album against a group's 20 a minute", async () => {
    const { server, api } = await setup(limited);
    const video = (
      await api("sendVideo", {
        chat_id: GROUP,
        video: "https://example.com/a.mp4",
      })
    ).result.video.file_id;
    const album = {
      chat_id: GROUP,
      media: Array.from({ length: 10 }, () => ({
        type: "video",
        media: video,
      })),
    };
    await server.advanceTime(1000);
    expect((await api("sendMediaGroup", album)).result).toHaveLength(10);

    await server.advanceTime(1000);
    expect(await api("sendMediaGroup", album)).toMatchObject({
      status: 429,
      parameters: { retry_after: 58 },
    });
  });

  it("holds a bot's 31st message within a second across its chats until it fits", async () => {
    const { server, api } = await setup(limited);
    const subscribers = [];
    for (let i = 0; i < 31; i += 1) {
      const id = await server.createUser();
      await server.sendDirectMessage(id, "subscribe");
      subscribers.push(id);
    }
    for (const id of subscribers.slice(0, 30)) {
      expect(
        await api("sendMessage", { chat_id: id, text: "news" }),
      ).toMatchObject({ ok: true });
    }

    const last = api("sendMessage", { chat_id: subscribers[30], text: "news" });
    await server.waitFor({
      kind: "call",
      botId: BOT,
      method: "sendMessage",
      chatId: subscribers[30],
    });
    await server.advanceTime(1000);
    expect(await last).toMatchObject({
      ok: true,
      result: { date: 1_800_000_001 },
    });
  });

  it("answers 429 to a setWebhook with a URL within a second of the previous one", async () => {
    const { server, api } = await setup(limited);
    const url = "http://127.0.0.1:1/hook";
    const tooSoon = {
      status: 429,
      description: "Too Many Requests: retry after 1",
      parameters: { retry_after: 1 },
    };
    expect(await api("setWebhook", { url })).toMatchObject({
      description: "Webhook was set",
    });
    // Refused before the URL is compared with the current one or checked.
    expect(await api("setWebhook", { url })).toMatchObject(tooSoon);
    expect(await api("setWebhook", { url: "not a url" })).toMatchObject(
      tooSoon,
    );
    // Removing the webhook is not limited.
    expect(await api("deleteWebhook")).toMatchObject({
      description: "Webhook was deleted",
    });
    expect(await api("setWebhook", { url: "" })).toMatchObject({
      description: "Webhook is already deleted",
    });
    await server.advanceTime(999);
    expect(await api("setWebhook", { url })).toMatchObject(tooSoon);
    await server.advanceTime(1);
    // A refused URL counts too.
    expect(await api("setWebhook", { url: "not a url" })).toMatchObject({
      status: 400,
    });
    expect(await api("setWebhook", { url })).toMatchObject(tooSoon);
    await server.advanceTime(1000);
    expect(await api("setWebhook", { url })).toMatchObject({
      description: "Webhook was set",
    });
  });
});

describe("moderation physical state", () => {
  it.each([true, "true", false, undefined])(
    "bans in a supergroup without deleting the banned author's messages (revoke=%s)",
    async (revoke) => {
      const { server, api, member } = await setup();
      const ann = await member();
      const a = await server.post(GROUP, ann, "ann");
      expect(
        await api("banChatMember", {
          chat_id: GROUP,
          user_id: ann,
          revoke_messages: revoke,
        }),
      ).toMatchObject({ ok: true });
      expect(await server.getMessage(GROUP, a)).toMatchObject({
        deleted: false,
      });
      expect(
        await api("deleteMessage", { chat_id: GROUP, message_id: a }),
      ).toMatchObject({ ok: true });
      expect(
        (await api("getChatMember", { chat_id: GROUP, user_id: ann })).result
          .status,
      ).toBe("kicked");
    },
  );

  it.each(["restrictChatMember", "banChatMember", "unbanChatMember"])(
    "requires can_restrict_members for %s without changing physical state",
    async (method) => {
      const { server, api, member } = await setup();
      const ann = await member();
      const message = await server.post(GROUP, ann, "kept");
      if (method === "unbanChatMember")
        await api("banChatMember", { chat_id: GROUP, user_id: ann });
      const before = await server.getMember(GROUP, ann),
        beforeMessage = await server.getMessage(GROUP, message);
      await server.setBotMembership(GROUP, BOT, {
        status: "administrator",
        rights: { can_restrict_members: false },
      });
      expect(
        await api(method, {
          chat_id: GROUP,
          user_id: ann,
          permissions: { can_send_messages: false },
        }),
      ).toMatchObject({
        ok: false,
        status: 400,
        description:
          "Bad Request: not enough rights to restrict/unrestrict chat member",
      });
      expect(await server.getMember(GROUP, ann)).toEqual(before);
      expect(await server.getMessage(GROUP, message)).toEqual(beforeMessage);
    },
  );

  it.each(["approveChatJoinRequest", "declineChatJoinRequest"])(
    "requires invite rights for %s and retains the pending request",
    async (method) => {
      const { server, api } = await setup();
      const link = (
        await api("createChatInviteLink", {
          chat_id: GROUP,
          creates_join_request: true,
        })
      ).result.invite_link;
      const ann = await server.createUser();
      await server.joinByLink(link, ann);
      expect((await server.getMember(GROUP, ann)).status).toBe("left");
      await server.setBotMembership(GROUP, BOT, {
        status: "administrator",
        rights: { can_invite_users: false },
      });
      expect(await api(method, { chat_id: GROUP, user_id: ann })).toMatchObject(
        {
          ok: false,
          status: 400,
          description:
            "Bad Request: not enough rights to manage chat join requests",
        },
      );
      expect(await server.getJoinRequests(GROUP)).toEqual([ann]);
      expect((await server.getMember(GROUP, ann)).status).toBe("left");
    },
  );

  it("rejects bulk deletion before deleting any message when a target needs missing rights", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const mine = (await api("sendMessage", { chat_id: GROUP, text: "mine" }))
      .result.message_id;
    const theirs = await server.post(GROUP, ann, "theirs");
    await server.setBotMembership(GROUP, BOT, {
      status: "administrator",
      rights: { can_delete_messages: false },
    });
    expect(
      await api("deleteMessages", {
        chat_id: GROUP,
        message_ids: [mine, theirs],
      }),
    ).toMatchObject({ ok: false, status: 400 });
    expect(await server.getMessage(GROUP, mine)).toMatchObject({
      deleted: false,
    });
    expect(await server.getMessage(GROUP, theirs)).toMatchObject({
      deleted: false,
    });
    await server.setBotMembership(GROUP, BOT, { status: "administrator" });
    expect(
      await api("deleteMessages", {
        chat_id: GROUP,
        message_ids: [mine, theirs, 999],
      }),
    ).toMatchObject({ ok: true });
    expect(await server.getMessage(GROUP, theirs)).toMatchObject({
      deleted: true,
    });
  });

  it.each(["restrictChatMember", "banChatMember"])(
    "normalizes %s until_date boundaries and expires timed state",
    async (method) => {
      const { server, api, member } = await setup();
      const ann = await member();
      const clock = vi.spyOn(Date, "now").mockReturnValue(2_000_000_000_000);
      const now = 2_000_000_000;
      for (const [delta, expected] of [
        [29, 0],
        [30, now + 30],
        [366 * 86400, now + 366 * 86400],
        [366 * 86400 + 1, 0],
      ]) {
        expect(
          await api(method, {
            chat_id: GROUP,
            user_id: ann,
            permissions: { can_send_messages: false },
            until_date: now + delta,
          }),
        ).toMatchObject({ ok: true });
        expect((await server.getMember(GROUP, ann)).until_date).toBe(expected);
      }
      await api(method, {
        chat_id: GROUP,
        user_id: ann,
        permissions: { can_send_messages: false },
        until_date: now + 30,
      });
      clock.mockReturnValue((now + 30) * 1000);
      expect((await server.getMember(GROUP, ann)).status).toBe(
        method === "banChatMember" ? "left" : "member",
      );
    },
  );
});

describe("documented moderation boundaries", () => {
  it("keeps messages after a form-encoded revocation in a basic group and leaves the user removed, not banned", async () => {
    const { server } = await setup();
    const group = await server.createChat({ type: "group", ownerId: OWNER });
    await server.setBotMembership(group, BOT, { status: "administrator" });
    const ann = await server.createUser();
    await server.join(group, ann);
    const message = await server.post(group, ann, "remove this");
    const response = await fetch(`${server.origin}/bot${TOKEN}/banChatMember`, {
      method: "POST",
      body: new URLSearchParams({
        chat_id: String(group),
        user_id: String(ann),
        revoke_messages: "true",
        until_date: String(Math.floor(Date.now() / 1000) + 60),
      }),
    });
    expect(await response.json()).toMatchObject({ ok: true });
    expect(await server.getMessage(group, message)).toMatchObject({
      deleted: false,
    });
    const removed = await server.getMember(group, ann);
    expect(removed.status).toBe("left");
    expect(removed).not.toHaveProperty("until_date");
  });

  it("rejects deletion at 48 hours while allowing it just before that boundary", async () => {
    const { server, api, member } = await setup();
    const ann = await member();
    const clock = vi.spyOn(Date, "now").mockReturnValue(2_000_000_000_000);
    const recent = await server.post(GROUP, ann, "recent");
    const old = await server.post(GROUP, ann, "old");
    clock.mockReturnValue((2_000_000_000 + 48 * 3600 - 1) * 1000);
    expect(
      await api("deleteMessage", { chat_id: GROUP, message_id: recent }),
    ).toMatchObject({ ok: true });
    clock.mockReturnValue((2_000_000_000 + 48 * 3600) * 1000);
    expect(
      await api("deleteMessages", { chat_id: GROUP, message_ids: [old] }),
    ).toMatchObject({ ok: false });
    expect(await server.getMessage(GROUP, old)).toMatchObject({
      deleted: false,
    });
  });
});

it("deletes private dice only after 24 hours", async () => {
  const { server, api } = await setup();
  const ann = await server.createUser();
  await server.sendDirectMessage(ann, "start");
  const clock = vi.spyOn(Date, "now").mockReturnValue(2_000_000_000_000);
  const message = (await api("sendDice", { chat_id: ann })).result.message_id;
  clock.mockReturnValue((2_000_000_000 + 24 * 3600) * 1000);
  expect(
    await api("deleteMessage", { chat_id: ann, message_id: message }),
  ).toMatchObject({ ok: false });

  clock.mockReturnValue((2_000_000_000 + 24 * 3600 + 1) * 1000);
  expect(
    await api("deleteMessage", { chat_id: ann, message_id: message }),
  ).toMatchObject({ ok: true });
});

it("refuses to delete the creation service message of a forum topic", async () => {
  const { server, api } = await setup();
  const group = await server.createChat({ ownerId: OWNER, isForum: true });
  await server.setBotMembership(group, BOT, { status: "administrator" });
  const topic = await server.createTopic(group, "Garden");
  expect(
    await api("deleteMessage", {
      chat_id: group,
      message_id: topic,
    }),
  ).toMatchObject({ ok: false });
  expect(await server.getMessage(group, topic)).toMatchObject({
    deleted: false,
  });
});

it.each(["group", "channel"])(
  "rejects restrictChatMember outside a supergroup (%s)",
  async (type) => {
    const { server, api } = await setup();
    const chat = await server.createChat({ type, ownerId: OWNER });
    await server.setBotMembership(chat, BOT, { status: "administrator" });
    const ann = await server.createUser();
    await server.join(chat, ann);
    const before = await server.getMember(chat, ann);
    expect(
      await api("restrictChatMember", {
        chat_id: chat,
        user_id: ann,
        permissions: { can_send_messages: false },
      }),
    ).toMatchObject({
      ok: false,
      description: "Bad Request: method is available only in supergroups",
    });
    expect(await server.getMember(chat, ann)).toEqual(before);
  },
);

it("keeps promotion and unbanning to supergroups and channels, and needs an admin to ban in a basic group", async () => {
  const { server, api } = await setup();
  const group = await server.createChat({ type: "group", ownerId: OWNER });
  await server.setBotMembership(group, BOT, { status: "administrator" });
  const ann = await server.createUser();
  await server.join(group, ann);
  for (const method of ["promoteChatMember", "unbanChatMember"]) {
    expect(
      await api(method, {
        chat_id: group,
        user_id: ann,
        can_delete_messages: true,
      }),
    ).toMatchObject({
      status: 400,
      description:
        "Bad Request: method is available only in supergroup and channel chats",
    });
  }
  expect((await server.getMember(group, ann)).status).toBe("member");
  await server.setBotMembership(group, BOT, { status: "member" });
  expect(
    await api("banChatMember", { chat_id: group, user_id: ann }),
  ).toMatchObject({
    status: 400,
    description: "Bad Request: CHAT_ADMIN_REQUIRED",
  });
});

// Each expected answer is Telegram's own, recorded with test/live.test.js.
describe("answers recorded in a private chat", () => {
  async function privateSetup() {
    const { server, api } = await setup();
    const ann = await server.createUser({ username: "ann_test" });
    await server.sendDirectMessage(ann, "/start");
    const call = (method, params) => api(method, { chat_id: ann, ...params });
    const upload = async (method, params, files) => {
      const form = new FormData();
      const fields = { chat_id: ann, ...params };
      for (const [name, value] of Object.entries(fields)) {
        form.append(
          name,
          typeof value === "object" ? JSON.stringify(value) : String(value),
        );
      }
      for (const [name, [bytes, fileName]] of Object.entries(files)) {
        form.append(name, new Blob([bytes]), fileName);
      }
      const response = await fetch(`${server.origin}/bot${TOKEN}/${method}`, {
        method: "POST",
        body: form,
      });
      return response.json();
    };
    return { server, ann, call, upload };
  }

  const image = (width, height) => [png(width, height), "a.png"];
  const sizes = ({ photo }) =>
    photo.map(({ width, height }) => `${width}x${height}`).join(" ");

  it("gives a photo in every size Telegram makes", async () => {
    const { upload } = await privateSetup();
    for (const [side, other, expected] of [
      [1, 1, "1x1"],
      [50, 90, "50x90"],
      [91, 91, "90x90 91x91"],
      [96, 90, "90x84 96x90"],
      [320, 320, "90x90 320x320"],
      [321, 200, "90x56 320x199 321x200"],
      [333, 777, "39x90 137x320 333x777"],
      [900, 675, "90x67 320x240 800x600 900x675"],
      [801, 333, "90x37 320x133 800x333 801x333"],
      [1000, 1001, "90x90 320x320 799x800 1000x1001"],
      [100, 2000, "4x90 16x320 40x800 64x1280 100x2000"],
      [1281, 720, "90x51 320x180 800x449 1280x719 1281x720"],
      [2561, 1441, "90x51 320x180 800x450 1280x720 2560x1440"],
      [3000, 2000, "90x60 320x213 800x533 1280x853 2560x1707"],
    ]) {
      const sent = await upload("sendPhoto", {}, { photo: image(side, other) });
      expect(sizes(sent.result)).toBe(expected);
    }
  });

  it("sends the whole photo again by the file_id of any size", async () => {
    const { server, call, upload } = await privateSetup();
    const { result } = await upload(
      "sendPhoto",
      {},
      { photo: image(200, 100) },
    );
    const [small, whole] = result.photo;
    expect(small.file_unique_id).not.toBe(whole.file_unique_id);
    expect(small.file_size).toBeLessThan(whole.file_size);
    expect(
      (await call("sendPhoto", { photo: small.file_id })).result.photo,
    ).toEqual(result.photo);

    const file = (await call("getFile", { file_id: small.file_id })).result;
    expect(file).toMatchObject({
      file_unique_id: small.file_unique_id,
      file_size: small.file_size,
      file_path: expect.stringMatching(/^photos\/.+\.jpg$/),
    });
    const download = await fetch(
      `${server.origin}/file/bot${TOKEN}/${file.file_path}`,
    );
    expect(download.status).toBe(200);
  });

  it("keeps a photo's spoiler and the place of its caption", async () => {
    const { ann, call, upload } = await privateSetup();
    const flags = { show_caption_above_media: true, has_spoiler: true };
    const { result } = await upload(
      "sendPhoto",
      { caption: "one", ...flags },
      { photo: image(200, 100) },
    );
    const { message_id } = result;
    const shown = {
      show_caption_above_media: true,
      has_media_spoiler: true,
    };
    expect(result).toMatchObject(shown);
    const from = { from_chat_id: ann, message_id };
    expect((await call("forwardMessage", from)).result).toMatchObject(shown);

    // An edited caption goes below again unless the edit says otherwise.
    const edited = (
      await call("editMessageCaption", { message_id, caption: "two" })
    ).result;
    expect(edited).not.toHaveProperty("show_caption_above_media");
    expect(edited.has_media_spoiler).toBe(true);
    const replaced = await call("editMessageMedia", {
      message_id,
      media: { type: "photo", media: result.photo[0].file_id },
    });
    expect(replaced.result).not.toHaveProperty("has_media_spoiler");

    // Without a caption there is nothing to place, and a document has neither.
    const bare = await upload("sendPhoto", flags, { photo: image(200, 100) });
    expect(bare.result).not.toHaveProperty("show_caption_above_media");
    const document = await upload(
      "sendDocument",
      { caption: "one", ...flags },
      { document: [Buffer.from("x"), "a.txt"] },
    );
    for (const field of Object.keys(shown)) {
      expect(document.result).not.toHaveProperty(field);
    }
  });

  it("refuses a photo that is no image Telegram takes", async () => {
    const { call, upload } = await privateSetup();
    const whole = png(120, 80);
    const failed = "IMAGE_PROCESS_FAILED";
    const send = async (bytes, params) =>
      (await upload("sendPhoto", params, { photo: [bytes, "a.jpg"] }))
        .description ?? "sent";
    const box = (brand) => Buffer.from(`\0\0\0\x18ftyp${brand}\0\0\0\0`);
    const bmp = Buffer.alloc(54);
    bmp.write("BM", "latin1");
    bmp.writeInt32LE(120, 18);
    bmp.writeInt32LE(-80, 22);
    for (const [name, bytes, taken] of [
      ["text", Buffer.from("hello"), false],
      ["one byte", Buffer.from("x"), false],
      ["PDF", Buffer.from("%PDF-1.4\n%%EOF"), false],
      ["TIFF", Buffer.from("II*\0\b\0\0\0"), false],
      ["HEIC", box("heic"), false],
      ["AVIF", box("avif"), false],
      ["PNG's header", whole.subarray(0, 33), false],
      ["PNG without its end", whole.subarray(0, -12), false],
      ["JPEG without a size", Buffer.from("ffd8ffe00004", "hex"), false],
      ["PNG", whole, true],
      ["BMP", bmp, true],
      [
        "WebP",
        Buffer.from(
          "UklGRiQAAABXRUJQVlA4IBgAAAAwAQCdASoBAAEAAgA0JaQAA3AA/vuUAAA=",
          "base64",
        ),
        true,
      ],
      ["MP4", box("isom"), true],
    ]) {
      expect(await send(bytes), name).toBe(
        taken ? "sent" : `Bad Request: ${failed}`,
      );
    }
    const small = await upload("sendPhoto", {}, { photo: [bmp, "a.bmp"] });
    expect(sizes(small.result)).toBe("90x60 120x80");

    // Telegram's server sees the file last, and an album names the item.
    const bad = [Buffer.from("hello"), "a.png"];
    expect(await send(bad[0], { caption: "x".repeat(1025) })).toBe(
      "Bad Request: message caption is too long",
    );
    const album = async (...files) => {
      const media = files.map((_, index) => ({
        type: "photo",
        media: `attach://file${index}`,
      }));
      const named = files.map((file, index) => [`file${index}`, file]);
      return upload("sendMediaGroup", { media }, Object.fromEntries(named));
    };
    const item = (number, error) =>
      `Bad Request: failed to send message #${number} with the error message "${error}"`;
    for (const [files, description] of [
      [[bad], item(1, failed)],
      [[bad, bad], item(1, failed)],
      [[image(100, 60), bad], item(2, failed)],
      [[image(100, 60), image(100, 2100)], item(2, "PHOTO_INVALID_DIMENSIONS")],
    ]) {
      expect((await album(...files)).description).toBe(description);
    }
    const media = { type: "photo", media: "attach://a" };
    const poll = { question: "Q?", options: [{ text: "a" }, { text: "b" }] };
    const sent = await call("sendMessage", { text: "x" });
    const { message_id } = sent.result;
    for (const [method, params] of [
      ["sendPoll", { ...poll, media }],
      ["editMessageMedia", { message_id, media }],
    ]) {
      expect(await upload(method, params, { a: bad })).toMatchObject({
        error_code: 400,
        description: `Bad Request: ${failed}`,
      });
    }
  });

  it("refuses an empty file, and keeps a file name's extension", async () => {
    const { call, upload } = await privateSetup();
    expect(
      await upload("sendDocument", {}, { document: [Buffer.alloc(0), "a"] }),
    ).toMatchObject({
      error_code: 400,
      description: "Bad Request: file must be non-empty",
    });
    for (const [name, extension] of [
      ["a.PDF", ".PDF"],
      ["a.tar.gz", ".gz"],
      ["x.t-x", ".t-x"],
      ["noext", ""],
    ]) {
      const document = [Buffer.from("hello"), name];
      const { result } = await upload("sendDocument", {}, { document });
      const { file_id } = result.document;
      expect((await call("getFile", { file_id })).result.file_path).toBe(
        `documents/${file_id}${extension}`,
      );
    }
  });

  it("answers the methods for groups and channels", async () => {
    const { ann, call, upload } = await privateSetup();
    const user = { user_id: ann };
    const link = { invite_link: "https://t.me/+nope" };
    const supergroups =
      "method is available only in supergroup and channel chats";
    const invites = "can't invite members to a private chat";
    const requests = "the chat can't have join requests";
    for (const [method, params, reason] of [
      ["banChatMember", user, "can't ban members in private chats"],
      ["unbanChatMember", user, supergroups],
      [
        "restrictChatMember",
        { ...user, permissions: {} },
        "method is available only in supergroups",
      ],
      ["promoteChatMember", user, supergroups],
      [
        "setChatAdministratorCustomTitle",
        { ...user, custom_title: "x" },
        "method is available only in groups and supergroups",
      ],
      [
        "setChatPermissions",
        { permissions: {} },
        "can't change private chat permissions",
      ],
      ["createChatInviteLink", {}, invites],
      ["exportChatInviteLink", {}, invites],
      ["editChatInviteLink", link, invites],
      ["revokeChatInviteLink", link, invites],
      ["approveChatJoinRequest", user, requests],
      ["declineChatJoinRequest", user, requests],
      ["setChatTitle", { title: "x" }, "can't change private chat title"],
      ["setChatTitle", { title: "" }, "title must be non-empty"],
      [
        "setChatDescription",
        { description: "x" },
        "can't change private chat description",
      ],
      ["deleteChatPhoto", {}, "can't change private chat photo"],
      ["leaveChat", {}, "chat member status can't be changed in private chats"],
      [
        "getChatAdministrators",
        {},
        "there are no administrators in the private chat",
      ],
      ["getChatMember", { user_id: 1 }, "member not found"],
    ]) {
      expect(await call(method, params), method).toMatchObject({
        status: 400,
        description: `Bad Request: ${reason}`,
      });
    }
    expect(
      await upload("setChatPhoto", {}, { photo: image(200, 200) }),
    ).toMatchObject({
      description: "Bad Request: can't change private chat photo",
    });
    expect((await call("getChatMemberCount")).result).toBe(2);
    for (const user_id of [ann, BOT]) {
      expect((await call("getChatMember", { user_id })).result).toEqual({
        user: expect.objectContaining({ id: user_id }),
        status: "member",
      });
    }
    // A chat the bot does not know is still not found.
    expect(
      (await call("banChatMember", { chat_id: 1, ...user })).description,
    ).toBe("Bad Request: chat not found");
  });

  it("describes the person in getChat", async () => {
    const { ann, call } = await privateSetup();
    expect((await call("getChat")).result).toMatchObject({
      username: "ann_test",
      active_usernames: ["ann_test"],
      can_send_gift: true,
      accent_color_id: ann % 7,
      accepted_gift_types: {
        unlimited_gifts: true,
        limited_gifts: true,
        unique_gifts: true,
        premium_subscription: true,
        gifts_from_channels: true,
      },
    });
  });

  it("keeps a location's accuracy, and sends a venue without a name", async () => {
    const { call } = await privateSetup();
    const point = { latitude: 1, longitude: 2 };
    for (const [horizontal_accuracy, kept] of [
      [12.5, { horizontal_accuracy: 13 }],
      [0.2, { horizontal_accuracy: 1 }],
      [2000, { horizontal_accuracy: 1500 }],
      [-3, {}],
    ]) {
      const sent = await call("sendLocation", {
        ...point,
        horizontal_accuracy,
      });
      expect(sent.result.location).toEqual({ ...point, ...kept });
    }
    const venue = async (params) =>
      (await call("sendVenue", { ...point, ...params })).result.venue;
    expect(await venue({ title: " t ", foursquare_id: "f" })).toEqual({
      location: point,
      title: "t",
      address: "",
      foursquare_id: "f",
    });
    expect(await venue({ google_place_type: "g" })).toEqual({
      location: point,
      title: "",
      address: "",
      google_place_type: "g",
    });
  });

  it("names a missing message to react to", async () => {
    const { call } = await privateSetup();
    expect(
      await call("setMessageReaction", {
        message_id: 2 ** 31 - 1,
        reaction: [{ type: "emoji", emoji: "👍" }],
      }),
    ).toMatchObject({
      status: 400,
      description: "Bad Request: message to react not found",
    });
  });

  it("unpins everything when a chat without topics is asked for one", async () => {
    const { call } = await privateSetup();
    const { message_id } = (await call("sendMessage", { text: "x" })).result;
    for (const [method, params] of [
      ["unpinAllGeneralForumTopicMessages"],
      ["unpinAllForumTopicMessages", { message_thread_id: 5 }],
    ]) {
      await call("pinChatMessage", { message_id });
      expect((await call("getChat")).result).toHaveProperty("pinned_message");
      expect((await call(method, params)).result).toBe(true);
      expect((await call("getChat")).result).not.toHaveProperty(
        "pinned_message",
      );
    }
  });
});
