// Topics in a bot's private chats (Bot API 9.3 on, "threaded mode"),
// createForumTopic, and the settings that turn topics on.
import { afterEach, describe, expect, it } from "vitest";

import { startTestServer } from "../src/index.js";
import {
  chatListEntries,
  makeContext,
  renderDraft,
  renderMessage,
  renderPaneHeader,
} from "../src/ui/render.js";

const TOKEN = "123456:TEST";
const SECOND = "654321:SECOND";
const GROUP = -1001000000001;
const OWNER = 5000000001;
const BLUE = 0x6fb9f0;

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()();
});

async function setup(options = {}) {
  const server = await startTestServer({
    botToken: TOKEN,
    chats: [{ id: GROUP, title: "Test Group", ownerId: OWNER }],
    topicsEnabled: true,
    usersCreateTopics: true,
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
  const updates = async () => {
    const { result } = await api("getUpdates", { timeout: 1 });
    if (result.length) {
      await api("getUpdates", { offset: result.at(-1).update_id + 1 });
    }
    return result;
  };
  await server.sendDirectMessage(OWNER, "hi");
  await updates();
  const create = async (name = "Plans") =>
    (await api("createForumTopic", { chat_id: OWNER, name })).result
      .message_thread_id;
  const say = (text, more = {}) =>
    api("sendMessage", { chat_id: OWNER, text, ...more });
  return { server, api, updates, create, say };
}

describe("the bot's settings", () => {
  it("turns topics on and off, and says so in getMe", async () => {
    const { api } = await setup({
      topicsEnabled: false,
      usersCreateTopics: false,
    });
    const me = async () => (await api("getMe")).result;
    expect(await me()).toMatchObject({
      has_topics_enabled: false,
      has_topic_sidebar: false,
      allows_users_to_create_topics: false,
    });
    const topic = { chat_id: OWNER, name: "Plans" };
    expect(await api("createForumTopic", topic)).toMatchObject({
      status: 400,
      description: "Bad Request: the chat is not a forum",
    });
    expect(
      await api("setMySettings", {
        has_topics_enabled: true,
        allows_users_to_create_topics: "true",
        has_topic_sidebar: true,
      }),
    ).toMatchObject({ ok: true, result: true });
    expect(await me()).toMatchObject({
      has_topics_enabled: true,
      has_topic_sidebar: true,
      allows_users_to_create_topics: true,
    });
    expect((await api("createForumTopic", topic)).ok).toBe(true);
    await api("setMySettings", { has_topics_enabled: false });
    expect(await me()).toMatchObject({
      has_topics_enabled: false,
      allows_users_to_create_topics: true,
    });
  });

  it("changes privacy mode, join request queries and joining groups", async () => {
    const { server, api } = await setup();
    const { id } = await server.addBot({ token: SECOND, username: "two_bot" });
    await api(
      "setMySettings",
      {
        can_read_all_group_messages: false,
        supports_join_request_queries: true,
        can_join_groups: false,
      },
      SECOND,
    );
    expect((await api("getMe", {}, SECOND)).result).toMatchObject({
      can_read_all_group_messages: false,
      supports_join_request_queries: true,
      can_join_groups: false,
    });
    await expect(server.setBotMembership(GROUP, id)).rejects.toThrow(
      "BOT_GROUPS_BLOCKED",
    );
    const channel = await server.createChat({
      ownerId: OWNER,
      type: "channel",
    });
    await server.setBotMembership(channel, id);
    await api("setMySettings", { can_join_groups: true }, SECOND);
    await server.setBotMembership(GROUP, id);
  });

  it("takes a setting it does not model only as it already is", async () => {
    const { server, api } = await setup();
    expect(
      await api("setMySettings", {
        supports_guest_queries: false,
        can_connect_to_business: true,
        callback_query_mode: "default",
        inline_feedback_share_denominator: 0,
      }),
    ).toMatchObject({ ok: true, result: true });
    expect((await api("setMySettings")).ok).toBe(true);
    const refused = await api("setMySettings", {
      supports_guest_queries: true,
      has_topics_enabled: false,
    });
    expect(refused.status).toBe(404);
    expect((await api("getMe")).result.has_topics_enabled).toBe(true);
    await api("setMySettings", { callback_query_mode: "auto" });
    await api("setMySettings", { inline_query_placeholder: "Search" });
    await api("setMySettings", { inline_feedback_share_denominator: 10 });
    expect((await server.getCalls()).unimplemented).toEqual([
      "setMySettings with supports_guest_queries",
      "setMySettings with callback_query_mode",
      "setMySettings with inline_query_placeholder",
      "setMySettings with inline_feedback_share_denominator",
    ]);
    expect(
      (await api("setMySettings", { callback_query_mode: "other" }))
        .description,
    ).toBe("Bad Request: unsupported callback query mode specified");
    expect(
      (await api("setMySettings", { inline_feedback_share_denominator: 7 }))
        .description,
    ).toBe("Bad Request: invalid share denominator specified");
  });
});

describe("a bot's topics in a private chat", () => {
  it("creates one, with a service message the bot gets too", async () => {
    const { server, api, updates } = await setup();
    const made = await api("createForumTopic", {
      chat_id: OWNER,
      name: "  Trip   to Lisbon ",
      icon_color: 0xffd67e,
    });
    const id = made.result.message_thread_id;
    expect(made.result).toEqual({
      message_thread_id: id,
      name: "Trip to Lisbon",
      icon_color: 0xffd67e,
    });
    const [{ message }] = await updates();
    expect(message).toMatchObject({
      message_id: id,
      message_thread_id: id,
      is_topic_message: true,
      from: { is_bot: true },
      chat: { id: OWNER, type: "private" },
      forum_topic_created: { name: "Trip to Lisbon", icon_color: 0xffd67e },
    });
    expect(message.chat).not.toHaveProperty("is_forum");
    expect((await server.getDirectMessages(OWNER))[0].message_id).toBe(id);
    const plain = await api("createForumTopic", { chat_id: OWNER, name: "A" });
    expect(plain.result.icon_color).toBe(BLUE);
  });

  it("refuses a bad name, color or chat", async () => {
    const { server, api } = await setup();
    const make = (fields) =>
      api("createForumTopic", { chat_id: OWNER, name: "A", ...fields });
    expect((await make({ name: " \n " })).description).toBe(
      "Bad Request: name must be non-empty",
    );
    expect((await make({ icon_color: 0x1000000 })).description).toBe(
      "Bad Request: invalid icon color specified",
    );
    expect((await make({ chat_id: 42 })).description).toBe(
      "Bad Request: chat not found",
    );
    const stranger = await server.createUser();
    expect((await make({ chat_id: stranger })).description).toBe(
      "Forbidden: bot can't initiate conversation with a user",
    );
    expect((await make({ name: "a".repeat(200) })).result.name).toHaveLength(
      128,
    );
    expect((await make({ icon_color: 5 })).status).toBe(404);
    expect((await make({ icon_custom_emoji_id: "53" })).status).toBe(404);
    expect((await server.getCalls()).unimplemented).toEqual([
      "createForumTopic with an icon_color not listed",
      "createForumTopic with icon_custom_emoji_id",
    ]);
  });

  it("sends into a topic, and nowhere that is no topic", async () => {
    const { server, api, create, say } = await setup();
    const topic = await create();
    const sent = await say("In it", { message_thread_id: topic });
    expect(sent.result).toMatchObject({
      message_thread_id: topic,
      is_topic_message: true,
    });
    // Only a supergroup's messages answer their topic's first message.
    expect(sent.result).not.toHaveProperty("reply_to_message");
    const outside = (await say("Outside")).result;
    expect(outside).not.toHaveProperty("message_thread_id");
    for (const wrong of [1, 999, outside.message_id]) {
      expect(await say("x", { message_thread_id: wrong })).toMatchObject({
        status: 400,
        description: "Bad Request: message thread not found",
      });
    }
    const rich = await api("sendRichMessage", {
      chat_id: OWNER,
      message_thread_id: topic,
      rich_message: { markdown: "# Plan" },
    });
    expect(rich.result.message_thread_id).toBe(topic);
    await api("setMySettings", { has_topics_enabled: false });
    expect((await say("x", { message_thread_id: topic })).description).toBe(
      "Bad Request: message thread not found",
    );
    expect(
      (await server.getDirectMessages(OWNER)).filter((m) => m.text === "x"),
    ).toEqual([]);
  });

  it("keeps an answer in the topic of the message it answers", async () => {
    const { server, create, say, updates } = await setup();
    const topic = await create();
    const asked = await server.sendDirectMessage(OWNER, {
      text: "Where?",
      threadId: topic,
    });
    expect((await updates()).at(-1).message).toMatchObject({
      message_id: asked,
      message_thread_id: topic,
      is_topic_message: true,
    });
    const answer = await say("Here", {
      reply_parameters: { message_id: asked },
    });
    expect(answer.result).toMatchObject({
      message_thread_id: topic,
      reply_to_message: { message_id: asked },
    });
    await server.sendDirectMessage(OWNER, {
      text: "Thanks",
      replyTo: answer.result.message_id,
    });
    expect((await updates()).at(-1).message.message_thread_id).toBe(topic);
  });

  it("renames and deletes a topic with its messages", async () => {
    const { server, api, create, say, updates } = await setup();
    const topic = await create();
    const other = await create("Other");
    await say("Gone", { message_thread_id: topic });
    await say("Kept", { message_thread_id: other });
    await updates();
    const edit = (fields) =>
      api("editForumTopic", {
        chat_id: OWNER,
        message_thread_id: topic,
        ...fields,
      });
    expect(await edit({ name: "Lisbon" })).toMatchObject({ result: true });
    expect((await updates())[0].message).toMatchObject({
      message_thread_id: topic,
      forum_topic_edited: { name: "Lisbon" },
    });
    expect((await edit({ name: "Lisbon" })).description).toBe(
      "Bad Request: TOPIC_NOT_MODIFIED",
    );
    expect(
      (await edit({ message_thread_id: 999, name: "x" })).description,
    ).toBe("Bad Request: TOPIC_ID_INVALID");
    const drop = () =>
      api("deleteForumTopic", { chat_id: OWNER, message_thread_id: topic });
    expect((await drop()).result).toBe(true);
    expect((await drop()).description).toBe("Bad Request: TOPIC_ID_INVALID");
    expect(
      (await server.getDirectMessages(OWNER)).map(
        (m) => m.text ?? m.forum_topic_created?.name,
      ),
    ).toEqual(["Kept", "Other", "hi"]);
    expect(await updates()).toEqual([]);
  });

  it("closes, hides and unpins as in a private chat", async () => {
    const { server, api, create, say } = await setup();
    const topic = await create();
    const where = { chat_id: OWNER, message_thread_id: topic };
    for (const method of [
      "closeForumTopic",
      "reopenForumTopic",
      "closeGeneralForumTopic",
      "hideGeneralForumTopic",
    ]) {
      expect((await api(method, where)).description).toBe(
        "Bad Request: the chat is not a supergroup forum",
      );
    }
    const { result } = await say("Pin me", { message_thread_id: topic });
    const outside = (await say("And me")).result;
    for (const { message_id } of [result, outside]) {
      await api("pinChatMessage", { chat_id: OWNER, message_id });
    }
    expect((await api("unpinAllForumTopicMessages", where)).ok).toBe(true);
    expect(
      (await api("getChat", { chat_id: OWNER })).result.pinned_message.text,
    ).toBe("And me");
    await api("editGeneralForumTopic", { chat_id: OWNER, name: "Main" });
    await api("unpinAllGeneralForumTopicMessages", { chat_id: OWNER });
    expect((await server.getCalls()).unimplemented).toEqual([
      "editGeneralForumTopic in a private chat",
      "unpinning the messages of no topic of a private chat",
    ]);
  });

  it("keeps the topics of two bots and two people apart", async () => {
    const { server, api, create } = await setup();
    const second = await server.addBot({
      token: SECOND,
      username: "two_bot",
      topicsEnabled: true,
    });
    const topic = await create();
    await server.sendDirectMessage(OWNER, "hi", { botId: second.id });
    const other = await server.createUser();
    await server.sendDirectMessage(other, "hi");
    const send = (chat_id, token) =>
      api(
        "sendMessage",
        { chat_id, text: "x", message_thread_id: topic },
        token,
      );
    expect((await send(OWNER, SECOND)).status).toBe(400);
    expect((await send(other, TOKEN)).status).toBe(400);
    expect((await send(OWNER, TOKEN)).ok).toBe(true);
  });
});

describe("a person's topics in a private chat", () => {
  it("creates a named one, or one the app opened", async () => {
    const { server, updates } = await setup();
    const named = await server.createDirectTopic(OWNER, { name: "Garden" });
    const opened = await server.createDirectTopic(OWNER);
    await server.sendDirectMessage(OWNER, { text: "Hello", threadId: opened });
    const messages = (await updates()).map((update) => update.message);
    expect(messages).toMatchObject([
      {
        message_id: named,
        from: { id: OWNER },
        forum_topic_created: { name: "Garden", icon_color: BLUE },
      },
      {
        message_id: opened,
        forum_topic_created: { name: "New Chat", is_name_implicit: true },
      },
      { text: "Hello", message_thread_id: opened, is_topic_message: true },
    ]);
    expect(messages[0].forum_topic_created).not.toHaveProperty(
      "is_name_implicit",
    );
  });

  it("lists, renames and deletes them, as the bot names an opened one", async () => {
    const { server, api, updates } = await setup();
    const topic = await server.createDirectTopic(OWNER);
    const list = async () =>
      await (
        await fetch(`${server.origin}/_fake/users/${OWNER}/topics`)
      ).json();
    expect(await list()).toEqual([
      { message_thread_id: topic, name: "New Chat", is_name_implicit: true },
    ]);
    await api("editForumTopic", {
      chat_id: OWNER,
      message_thread_id: topic,
      name: "Trip",
    });
    expect(await list()).toEqual([{ message_thread_id: topic, name: "Trip" }]);
    await server.renameDirectTopic(OWNER, topic, "Holiday");
    expect((await updates()).at(-1).message).toMatchObject({
      from: { id: OWNER },
      message_thread_id: topic,
      forum_topic_edited: { name: "Holiday" },
    });
    await expect(
      server.renameDirectTopic(OWNER, topic, "Holiday"),
    ).rejects.toThrow("TOPIC_NOT_MODIFIED");
    await expect(server.deleteDirectMessage(OWNER, topic)).rejects.toThrow(
      "deleteDirectTopic",
    );
    await server.deleteDirectTopic(OWNER, topic);
    expect(await list()).toEqual([]);
    await expect(server.deleteDirectTopic(OWNER, topic)).rejects.toThrow(
      "TOPIC_ID_INVALID",
    );
    expect(await updates()).toEqual([]);
  });

  it("needs a bot with topics, and one that lets people make them", async () => {
    const { server, api } = await setup({ usersCreateTopics: false });
    await expect(server.createDirectTopic(OWNER)).rejects.toThrow(
      "BOT_FORUM_CREATE_FORBIDDEN",
    );
    await api("setMySettings", { has_topics_enabled: false });
    await expect(server.createDirectTopic(OWNER)).rejects.toThrow(
      "The chat is not a forum",
    );
    await expect(
      server.sendDirectMessage(OWNER, { text: "x", threadId: 1 }),
    ).rejects.toThrow("message thread not found");
  });

  it("never gives a topic the General topic's id", async () => {
    const { server } = await setup();
    const { id } = await server.addBot({
      token: SECOND,
      username: "two_bot",
      topicsEnabled: true,
      usersCreateTopics: true,
    });
    const topic = await server.createDirectTopic(OWNER, { botId: id });
    expect(topic).toBeGreaterThan(1);
  });
});

describe("drafts in topics", () => {
  it("shows one in each topic, until the bot writes there", async () => {
    const { server, api, create, say, updates } = await setup();
    const topic = await create();
    await updates();
    const draft = (text, more = {}) =>
      api("sendMessageDraft", {
        chat_id: OWNER,
        draft_id: 4,
        text,
        can_stop: true,
        ...more,
      });
    await draft("Outside");
    await draft("Inside", { message_thread_id: topic });
    const inside = { threadId: topic };
    expect(await server.getDraft(OWNER)).not.toHaveProperty(
      "message_thread_id",
    );
    expect(await server.getDraft(OWNER, inside)).toMatchObject({
      message_thread_id: topic,
      text: "Inside",
    });
    await say("Done");
    expect(await server.getDraft(OWNER)).toBeNull();
    expect(await server.getDraft(OWNER, inside)).not.toBeNull();
    await server.stopDraft(OWNER, inside);
    expect(await server.getDraft(OWNER, inside)).toBeNull();
    expect(await updates()).toMatchObject([
      {
        stopped_message_generation: {
          chat: { id: OWNER },
          message_thread_id: topic,
          draft_id: 4,
        },
      },
    ]);
    expect((await draft("x", { message_thread_id: 999 })).status).toBe(404);
    expect((await server.getCalls()).unimplemented).toEqual([
      "a message draft in a topic that does not exist",
    ]);
  });

  it("keeps a draft while the bot creates, renames or pins", async () => {
    const { server, api, create, say } = await setup();
    const { message_id: pinned } = (await say("Read this")).result;
    const topic = await create();
    const draft = (more) =>
      api("sendMessageDraft", {
        chat_id: OWNER,
        draft_id: 4,
        text: "a",
        can_stop: true,
        ...more,
      });
    await draft({});
    await draft({ message_thread_id: topic });
    await create("More");
    await api("pinChatMessage", { chat_id: OWNER, message_id: pinned });
    expect(await server.getDraft(OWNER)).toMatchObject({ text: "a" });
    const renamed = await api("editForumTopic", {
      chat_id: OWNER,
      message_thread_id: topic,
      name: "Trip",
    });
    expect(renamed.ok).toBe(true);
    const inside = { threadId: topic };
    expect(await server.getDraft(OWNER, inside)).toMatchObject({ text: "a" });
    // Nor does a service message end the answer the user stopped.
    await server.stopDraft(OWNER);
    await create("Third");
    await draft({});
    expect(await server.getDraft(OWNER)).toBeNull();
  });

  it("ends each draft at its own time, after a restore too", async () => {
    const { server, api, create } = await setup({ clock: { now: 1.8e12 } });
    const topic = await create();
    const draft = (more) =>
      api("sendMessageDraft", {
        chat_id: OWNER,
        draft_id: 4,
        text: "a",
        ...more,
      });
    await draft({});
    await server.advanceTime(20_000);
    await draft({ message_thread_id: topic });
    const mark = await server.snapshot();
    await server.restore(mark);
    await server.advanceTime(10_000);
    expect(await server.getDraft(OWNER)).toBeNull();
    expect(await server.getDraft(OWNER, { threadId: topic })).not.toBeNull();
    await server.advanceTime(20_000);
    expect(await server.getDraft(OWNER, { threadId: topic })).toBeNull();
  });
});

describe("a group's topics", () => {
  it("lets a bot with can_manage_topics create one", async () => {
    const { server, api, updates } = await setup();
    const { id } = (await api("getMe")).result;
    const forum = await server.createChat({
      ownerId: OWNER,
      type: "supergroup",
      isForum: true,
    });
    await server.setBotMembership(forum, id, {
      status: "administrator",
      rights: { can_restrict_members: true },
    });
    const make = () => api("createForumTopic", { chat_id: forum, name: "Q" });
    const allow = (can_manage_topics) =>
      api("setChatPermissions", {
        chat_id: forum,
        permissions: { can_send_messages: true, can_manage_topics },
      });
    await allow(false);
    expect(await make()).toMatchObject({
      status: 400,
      description: "Bad Request: not enough rights to create a topic",
    });
    // Where every member may, no source says whether such a bot may too.
    await allow(true);
    expect((await make()).status).toBe(404);
    await server.setBotMembership(forum, id, {
      status: "administrator",
      rights: { can_manage_topics: true },
    });
    await updates();
    const { result } = await make();
    expect(result).toMatchObject({ name: "Q", icon_color: BLUE });
    expect((await updates())[0].message).toMatchObject({
      message_id: result.message_thread_id,
      forum_topic_created: { name: "Q" },
    });
    const asked = await server.post(forum, OWNER, {
      text: "When?",
      threadId: result.message_thread_id,
    });
    const answer = await api("sendMessage", {
      chat_id: forum,
      text: "Now",
      reply_parameters: { message_id: asked },
    });
    expect(answer.result.message_thread_id).toBe(result.message_thread_id);
    expect(
      (await api("createForumTopic", { chat_id: GROUP, name: "Q" }))
        .description,
    ).toBe("Bad Request: the chat is not a forum");
  });
});

describe("the viewer", () => {
  it("offers a private chat's topics, and filters its drafts by them", async () => {
    const { server, api, create, say } = await setup({ ui: true });
    const topic = await create("Trip <1>");
    await say("Inside", { message_thread_id: topic });
    await say("Outside");
    await api("sendMessageDraft", {
      chat_id: OWNER,
      message_thread_id: topic,
      draft_id: 2,
      text: "Wri",
    });
    const read = async (query = "") =>
      (
        await fetch(`${server.viewerUrl}/api/chats/${OWNER}:123456${query}`)
      ).json();
    const page = await read();
    expect(page.chat).toMatchObject({
      is_forum: true,
      topics: [{ message_thread_id: topic, name: "Trip <1>" }],
    });
    // It has topics, and is still called a private chat.
    const rows = [
      chatListEntries({ chats: [page.chat] })[0].html,
      renderPaneHeader({ panel: "chat", ref: page.chat.key }, { page }),
    ].join();
    expect(rows).toContain('<span class="tv-chip">private</span>');
    expect(rows).not.toMatch(/\bforum\b(?!=)/);
    const context = makeContext(page);
    const inside = page.items.find((item) => item.message?.text === "Inside");
    expect(renderMessage(inside, context)).toContain("Trip &lt;1&gt;</div>");
    expect(renderDraft(page.drafts[0], context)).toMatch(/Trip.*Wri/s);
    const general = await read("?topic=general");
    expect(general.items.map((item) => item.message.text)).toEqual([
      "hi",
      "Outside",
    ]);
    expect(general.drafts).toBeUndefined();
    const filtered = await read(`?topic=${topic}`);
    expect(filtered.items.at(-1).message.text).toBe("Inside");
    expect(filtered.drafts).toHaveLength(1);
  });

  it("keeps the topics of a deleted bot's private chat", async () => {
    const { server, api } = await setup({ ui: true });
    const { id } = await server.addBot({
      token: SECOND,
      username: "second_bot",
      topicsEnabled: true,
    });
    await server.sendDirectMessage(OWNER, "hi", { botId: id });
    const params = { chat_id: OWNER, name: "Plans" };
    const { message_thread_id } = (
      await api("createForumTopic", params, SECOND)
    ).result;
    await server.deleteBot(id);
    const page = await fetch(`${server.viewerUrl}/api/chats/${OWNER}:${id}`);
    expect((await page.json()).chat).toMatchObject({
      is_forum: true,
      topics: [{ message_thread_id, name: "Plans" }],
    });
  });
});
