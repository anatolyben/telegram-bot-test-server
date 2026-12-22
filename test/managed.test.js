// Managed bots (createManagedBot, managed_bot, getManagedBotToken and the
// calls after it), and what a bot sets about itself.
import http from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { startTestServer } from "../src/index.js";
import { makeContext, renderMessage } from "../src/ui/render.js";

const TOKEN = "123456:TEST";
const SECOND = "654321:SECOND";
const GROUP = -1001000000001;
const OWNER = 5000000001;

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function setup(options = {}) {
  const server = await startTestServer({
    botToken: TOKEN,
    botUsername: "maker_bot",
    chats: [{ id: GROUP, title: "Test Group", ownerId: OWNER }],
    managesBots: true,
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
  const updates = async (token = TOKEN) => {
    const { result } = await api("getUpdates", { timeout: 1 }, token);
    if (result.length) {
      await api("getUpdates", { offset: result.at(-1).update_id + 1 }, token);
    }
    return result;
  };
  const create = (more = {}) =>
    server.createManagedBot(OWNER, {
      name: "Helper",
      username: "helper_bot",
      ...more,
    });
  return { server, api, updates, create };
}

/** A webhook that keeps what it gets. */
async function webhook() {
  const got = [];
  const listener = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      got.push(JSON.parse(Buffer.concat(chunks).toString()));
      response.end();
    });
  });
  await new Promise((done) => listener.listen(0, "127.0.0.1", done));
  cleanups.push(() => new Promise((done) => listener.close(done)));
  return { got, url: `http://127.0.0.1:${listener.address().port}/hook` };
}

describe("creating a managed bot", () => {
  it("tells the manager, which gets the token that opens the bot", async () => {
    const { server, api, updates, create } = await setup();
    const made = await create();
    const bot = {
      id: made.id,
      is_bot: true,
      first_name: "Helper",
      username: "helper_bot",
    };
    expect(made).toEqual({
      ...bot,
      token: expect.stringMatching(/^\d+:[\w-]{35}$/),
    });
    const [update, ...rest] = await updates();
    expect(rest).toEqual([]);
    expect(update.managed_bot).toMatchObject({ user: { id: OWNER }, bot });

    const { result: token } = await api("getManagedBotToken", {
      user_id: made.id,
    });
    expect(token).toBe(made.token);
    // A new bot has BotFather's defaults: privacy mode on.
    expect((await api("getMe", {}, token)).result).toMatchObject({
      ...bot,
      can_read_all_group_messages: false,
      can_manage_bots: false,
    });
    await server.sendDirectMessage(OWNER, "/start", { botId: made.id });
    expect((await updates(token))[0].message.text).toBe("/start");
    expect(
      (await api("sendMessage", { chat_id: OWNER, text: "Hi" }, token)).ok,
    ).toBe(true);
    const listed = await (await fetch(`${server.origin}/_fake/bots`)).json();
    expect(listed.at(-1)).toMatchObject({
      id: made.id,
      owner_id: OWNER,
      manager_id: 123456,
    });
  });

  it("needs a manager that manages bots, a name and a free username", async () => {
    const { server, api, create } = await setup({
      managesBots: false,
      publicChats: [{ username: "Taken_Bot", type: "bot" }],
    });
    await expect(create()).rejects.toThrow("MANAGER_PERMISSION_MISSING");
    await api("setMySettings", { can_manage_bots: true });
    expect((await api("getMe")).result.can_manage_bots).toBe(true);
    for (const [given, refusal] of [
      [{ name: " " }, "NAME_INVALID"],
      [{ name: "a".repeat(65) }, "NAME_INVALID"],
      [{ username: "bot" }, "USERNAME_INVALID"],
      [{ username: "no spaces bot" }, "USERNAME_INVALID"],
      [{ username: "helper" }, "USERNAME_SUFFIX_MISSING"],
      [{ username: "MAKER_BOT" }, "USERNAME_OCCUPIED"],
      [{ username: "taken_bot" }, "USERNAME_OCCUPIED"],
      [{ managerId: 42 }, "bot not found"],
    ]) {
      await expect(create(given), refusal).rejects.toThrow(refusal);
    }
    await expect(
      server.createManagedBot(123456, { name: "A", username: "a_bot" }),
    ).rejects.toThrow("Only a person can create a bot");
    const { id } = await create();
    await expect(create()).rejects.toThrow("USERNAME_OCCUPIED");
    // Deleted, its username is free again.
    await server.deleteBot(id);
    expect((await create()).username).toBe("helper_bot");
  });

  it("takes what a t.me/newbot link suggests, which the person may change", async () => {
    const { server, updates } = await setup();
    const link = "https://t.me/newbot/Maker_Bot/trip_helper?name=Trip+Helper";
    // The app appends "bot" to a username without it.
    expect(await server.createManagedBot(OWNER, { link })).toMatchObject({
      first_name: "Trip Helper",
      username: "trip_helperbot",
    });
    expect(
      await server.createManagedBot(OWNER, {
        link: "tg://newbot?manager=maker_bot&username=x_bot&name=X",
        username: "other_bot",
      }),
    ).toMatchObject({ first_name: "X", username: "other_bot" });
    expect(await updates()).toHaveLength(2);
    await expect(
      server.createManagedBot(OWNER, { link: "https://t.me/newbot/maker_bot" }),
    ).rejects.toThrow("NAME_INVALID");
    await expect(
      server.createManagedBot(OWNER, { link: "https://t.me/maker_bot" }),
    ).rejects.toThrow("not a t.me/newbot link");
    await expect(
      server.createManagedBot(OWNER, { link: "https://t.me/newbot/nobody" }),
    ).rejects.toThrow("@nobody is no bot of this server");
  });

  it("shares one made from a request_managed_bot button with the manager", async () => {
    const { server, api, updates } = await setup({ ui: true });
    await server.sendDirectMessage(OWNER, "/start");
    const keyboard = (...requests) => ({
      keyboard: requests.map((request) => [
        { text: "New bot", request_managed_bot: request },
      ]),
    });
    const ask = async (more) =>
      api("sendMessage", { chat_id: OWNER, text: "Make one", ...more });
    const one = await ask({
      reply_markup: keyboard({
        request_id: 7,
        suggested_name: "Mine",
        suggested_username: "mine_bot",
      }),
    });
    await updates();
    const made = await server.createManagedBot(OWNER, {
      messageId: one.result.message_id,
    });
    const [created, shared] = await updates();
    expect(created.managed_bot.bot.id).toBe(made.id);
    expect(shared.message).toMatchObject({
      from: { id: OWNER },
      managed_bot_created: { bot: { id: made.id, username: "mine_bot" } },
    });
    expect(
      renderMessage({ message: shared.message }, makeContext({})),
    ).toContain("created the bot @mine_bot");

    const two = await ask({
      reply_markup: keyboard({ request_id: 1 }, { request_id: 2 }),
    });
    const from = (requestId) =>
      server.createManagedBot(OWNER, {
        messageId: two.result.message_id,
        requestId,
        name: "B",
        username: "b_two_bot",
      });
    await expect(from()).rejects.toThrow("give request_id");
    await expect(from(3)).rejects.toThrow("no such request_managed_bot button");
    expect((await from(2)).username).toBe("b_two_bot");

    expect(await ask({ reply_markup: keyboard({}) })).toMatchObject({
      status: 400,
      description: `Bad Request: can't parse KeyboardButton: Can't find field "request_id"`,
    });
    expect(
      await ask({ chat_id: GROUP, reply_markup: keyboard({ request_id: 1 }) }),
    ).toMatchObject({
      status: 400,
      description:
        "Bad Request: managed bots can be requested in private chats only",
    });
    await api("setMySettings", { can_manage_bots: false });
    expect(
      (await ask({ reply_markup: keyboard({ request_id: 1 }) })).status,
    ).toBe(404);
    expect((await server.getCalls()).unimplemented).toEqual([
      "request_managed_bot without can_manage_bots",
    ]);
  });
});

describe("a managed bot's token", () => {
  it("is replaced by the manager: the old one and its webhook end, its updates wait", async () => {
    const { server, api, updates, create } = await setup();
    const { id, token } = await create();
    await updates();
    const old = await webhook();
    await api("setWebhook", { url: old.url }, token);
    await server.sendDirectMessage(OWNER, "one", { botId: id });
    expect(old.got.map((update) => update.message.text)).toEqual(["one"]);

    const { result: next } = await api("replaceManagedBotToken", {
      user_id: id,
    });
    expect(next).toMatch(new RegExp(`^${id}:`));
    expect(next).not.toBe(token);
    expect(await api("getMe", {}, token)).toMatchObject({
      status: 401,
      description: "Unauthorized",
    });
    expect((await api("getManagedBotToken", { user_id: id })).result).toBe(
      next,
    );
    expect((await updates())[0].managed_bot).toMatchObject({
      user: { id: OWNER },
      bot: { id },
    });
    expect((await api("getWebhookInfo", {}, next)).result.url).toBe("");
    await server.sendDirectMessage(OWNER, "two", { botId: id });
    expect(old.got).toHaveLength(1);
    expect((await updates(next)).map((update) => update.message.text)).toEqual([
      "two",
    ]);
  });

  it("is replaced from the manager's webhook without waiting for it", async () => {
    const { api, create } = await setup();
    const got = [];
    const replaced = [];
    let first;
    let answered;
    const second = new Promise((done) => (answered = done));
    const listener = http.createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", async () => {
        got.push(JSON.parse(Buffer.concat(chunks).toString()));
        if (got.length === 1) {
          const user_id = got[0].managed_bot.bot.id;
          first = (await api("getManagedBotToken", { user_id })).result;
          replaced.push(await api("replaceManagedBotToken", { user_id }));
        }
        response.end();
        if (got.length === 2) answered();
      });
    });
    await new Promise((done) => listener.listen(0, "127.0.0.1", done));
    cleanups.push(() => new Promise((done) => listener.close(done)));
    await api("setWebhook", {
      url: `http://127.0.0.1:${listener.address().port}/hook`,
      allowed_updates: ["managed_bot"],
    });
    const { id } = await create();
    expect(replaced).toEqual([
      { status: 200, ok: true, result: expect.any(String) },
    ]);
    expect(replaced[0].result).not.toBe(first);
    await second;
    expect(got.map((update) => update.managed_bot.bot.id)).toEqual([id, id]);
  });

  it("is replaced by the owner, of which the manager hears", async () => {
    const { server, api, updates, create } = await setup();
    const { id, token } = await create();
    await updates();
    const waiting = api("getUpdates", { timeout: 20 }, token);
    await server.waitFor({
      kind: "call",
      botId: id,
      method: "getUpdates",
      stage: "received",
    });
    const next = await server.replaceBotToken(id);
    expect((await waiting).result).toEqual([]);
    expect((await api("getMe", {}, token)).status).toBe(401);
    expect((await api("getMe", {}, next)).result.id).toBe(id);
    expect((await updates())[0].managed_bot.bot.id).toBe(id);
    await expect(server.replaceBotToken(123456)).rejects.toThrow(
      "the first bot's token can't be replaced",
    );
    // An update nobody confirmed waits for the new token.
    await server.sendDirectMessage(OWNER, "pending", { botId: id });
    const last = await server.replaceBotToken(id);
    expect((await updates(last))[0].message.text).toBe("pending");
    await updates();
    // A bot nobody manages: its owner replaces its token, and no bot hears.
    await server.addBot({ token: SECOND, username: "second_bot" });
    await server.replaceBotToken(654321);
    expect((await api("getMe", {}, SECOND)).status).toBe(401);
    expect(await updates()).toEqual([]);
  });

  it("is only for the bot's own manager", async () => {
    const { server, api, create } = await setup();
    const { id, token } = await create();
    await server.addBot({
      token: SECOND,
      username: "second_bot",
      managesBots: true,
    });
    const refusal = async (userId, caller = TOKEN) =>
      (await api("getManagedBotToken", { user_id: userId }, caller))
        .description;
    expect(await refusal(undefined)).toBe(
      "Bad Request: invalid user_id specified",
    );
    expect(await refusal(42)).toBe("Bad Request: user not found");
    expect(await refusal(id, SECOND)).toBe("Bad Request: user not found");
    expect(await refusal(OWNER)).toBe("Bad Request: user is not a bot");
    // Once it knows the bot, it still does not manage it.
    for (const bot of [id, 654321]) await server.setBotMembership(GROUP, bot);
    expect(await refusal(id, SECOND)).toBe("Bad Request: BOT_INVALID");
    expect(await refusal(123456, token)).toBe("Bad Request: BOT_INVALID");
    await server.deleteBot(id);
    expect(await refusal(id)).toBe("Bad Request: user is deleted");
  });

  it("survives a snapshot's restore with the bot it belongs to", async () => {
    const { server, api, updates, create } = await setup();
    const { id, token } = await create();
    await updates();
    await api("setMyDescription", { description: "Before" }, token);
    const saved = await server.snapshot();
    await api("replaceManagedBotToken", { user_id: id });
    await server.restore(saved);
    expect((await api("getMyDescription", {}, token)).result).toEqual({
      description: "Before",
    });
    const { result: next } = await api("replaceManagedBotToken", {
      user_id: id,
    });
    expect((await api("getMe", {}, next)).result.id).toBe(id);
  });
});

describe("a managed bot's access settings", () => {
  it("leave only the owner and the added users in", async () => {
    const { server, api, updates, create } = await setup({
      topicsEnabled: true,
    });
    const { id } = await create();
    const [ann, bob] = [
      await server.createUser({ first_name: "Ann" }),
      await server.createUser({ first_name: "Bob" }),
    ];
    for (const user of [ann, bob]) await server.sendDirectMessage(user, "hi");
    await updates();
    const settings = async () =>
      (await api("getManagedBotAccessSettings", { user_id: id })).result;
    const set = (params) =>
      api("setManagedBotAccessSettings", { user_id: id, ...params });
    expect(await settings()).toEqual({ is_access_restricted: false });
    await server.sendDirectMessage(bob, "in", { botId: id });

    expect(
      await set({ is_access_restricted: true, added_user_ids: [ann] }),
    ).toMatchObject({ result: true });
    expect(await settings()).toMatchObject({
      is_access_restricted: true,
      added_users: [{ id: ann, first_name: "Ann" }],
    });
    for (const user of [OWNER, ann]) {
      await server.sendDirectMessage(user, "in", { botId: id });
    }
    await expect(
      server.sendDirectMessage(bob, "out", { botId: id }),
    ).rejects.toThrow("The bot's access is restricted");

    for (const [added, reason] of [
      ["x", "can't parse added_user_ids JSON object"],
      [{}, "expected an Array of user identifiers"],
      [
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
        "too many user identifiers specified",
      ],
      [[true], "user identifier must be a Number"],
      [["x"], "can't parse user identifier as a Number"],
      [[0], "invalid user identifier specified"],
      [[42], "user not found"],
    ]) {
      expect(
        (await set({ is_access_restricted: true, added_user_ids: added }))
          .description,
      ).toBe(`Bad Request: ${reason}`);
    }
    // "Ignored if is_access_restricted is False".
    expect(
      (await set({ is_access_restricted: false, added_user_ids: "x" })).ok,
    ).toBe(true);
    expect(await settings()).toEqual({ is_access_restricted: false });
    await server.sendDirectMessage(bob, "in again", { botId: id });
  });
});

describe("what a bot sets about itself", () => {
  it.each([
    ["Description", "description", 512],
    ["ShortDescription", "short_description", 120],
  ])("keeps its %s by language", async (name, field, max) => {
    const { server, api } = await setup();
    const get = async (params) =>
      (await api(`getMy${name}`, params)).result[field];
    const set = (text, language) =>
      api(`setMy${name}`, {
        ...(text === undefined ? {} : { [field]: text }),
        ...(language ? { language_code: language } : {}),
      });
    expect(await get()).toBe("");
    expect(await set("Helps you")).toMatchObject({ ok: true, result: true });
    await set("Допомагає", "uk");
    expect(await get()).toBe("Helps you");
    expect(await get({ language_code: "uk" })).toBe("Допомагає");
    expect(await get({ language_code: "de" })).toBe("Helps you");
    await set(undefined, "uk");
    expect(await get({ language_code: "uk" })).toBe("Helps you");
    expect((await set("x", "ukr")).description).toBe(
      "Bad Request: invalid language code specified",
    );
    expect((await set("ї".repeat(max))).ok).toBe(true);
    expect((await set("x".repeat(max + 1))).status).toBe(404);
    expect((await server.getCalls()).unimplemented).toEqual([
      `setMy${name} longer than ${max} characters`,
    ]);
  });

  it("changes its name for everyone, or for one language", async () => {
    const { server, api } = await setup();
    await api("setMyName", { name: "Maker" });
    await api("setMyName", { name: "Майстер", language_code: "uk" });
    expect((await api("getMe")).result.first_name).toBe("Maker");
    expect((await api("getMyName")).result).toEqual({ name: "Maker" });
    expect((await api("getMyName", { language_code: "uk" })).result).toEqual({
      name: "Майстер",
    });
    expect((await api("setMyName", { name: "" })).status).toBe(404);
    expect((await server.getCalls()).unimplemented).toEqual([
      "setMyName without a name",
    ]);
  });

  it("sets its menu button for everyone, or for one user", async () => {
    const { server, api } = await setup();
    await server.sendDirectMessage(OWNER, "hi");
    const get = async (params) =>
      (await api("getChatMenuButton", params)).result;
    const set = (button, params) =>
      api("setChatMenuButton", { menu_button: button, ...params });
    const app = (url) => ({ type: "web_app", text: "Open", web_app: { url } });
    expect(await get()).toEqual({ type: "commands" });
    expect(await get({ chat_id: OWNER })).toEqual({ type: "default" });
    expect((await set(app("https://Example.com"))).result).toBe(true);
    expect(await get()).toEqual(app("https://example.com/"));
    // The default type does nothing to everyone's button.
    await set({ type: "default" });
    expect((await get()).type).toBe("web_app");
    await set({ type: "commands" }, { chat_id: OWNER });
    expect(await get({ chat_id: OWNER })).toEqual({ type: "commands" });
    await api("setChatMenuButton", { chat_id: OWNER });
    expect(await get({ chat_id: OWNER })).toEqual({ type: "default" });
    for (const [button, reason] of [
      ["x", "can't parse menu button JSON object"],
      [[], "can't parse menu button: MenuButton must be an Object"],
      [
        { type: "x" },
        "can't parse menu button: MenuButton has unsupported type",
      ],
      [
        { type: "web_app", text: "Open" },
        `can't parse menu button: Can't find field "web_app"`,
      ],
      [
        { ...app("https://a.b"), text: "" },
        "menu button text must be non-empty",
      ],
      [
        app("http://a.b"),
        "menu button Web App URL 'http://a.b' is invalid: Only HTTPS links are allowed",
      ],
      [
        app("https://localhost"),
        "menu button Web App URL 'https://localhost' is invalid: Wrong HTTP URL",
      ],
    ]) {
      expect((await set(button)).description).toBe(`Bad Request: ${reason}`);
    }
    expect(await get({ chat_id: 42 })).toBeUndefined();
    expect(
      (await api("getChatMenuButton", { chat_id: GROUP })).description,
    ).toBe("Bad Request: invalid chat_id specified");
  });

  it("sets the administrator rights it suggests, for groups and for channels", async () => {
    const { api } = await setup();
    const get = async (params) =>
      (await api("getMyDefaultAdministratorRights", params)).result;
    const set = (rights, params) =>
      api("setMyDefaultAdministratorRights", { rights, ...params });
    const none = await get();
    expect(none).toMatchObject({ can_manage_chat: false, is_anonymous: false });
    expect(none).toHaveProperty("can_manage_topics");
    expect(none).not.toHaveProperty("can_post_messages");
    await set({ can_delete_messages: true, can_post_messages: true });
    expect(await get()).toEqual({
      ...none,
      can_manage_chat: true,
      can_delete_messages: true,
    });
    const channel = { for_channels: true };
    expect(await get(channel)).toMatchObject({ can_post_messages: false });
    await set({ can_post_messages: true, can_pin_messages: true }, channel);
    const suggested = await get(channel);
    expect(suggested).toMatchObject({ can_post_messages: true });
    expect(suggested).not.toHaveProperty("can_pin_messages");
    await api("setMyDefaultAdministratorRights");
    expect(await get()).toEqual(none);
    expect((await set({ can_invite_users: 1 })).description).toBe(
      `Bad Request: can't parse ChatAdministratorRights: Field "can_invite_users" must be of type Boolean`,
    );
  });
});
