import assert from "node:assert/strict";
import test from "node:test";
import { filterConversations } from "../conversation-filters.mjs";

const conversations = [
  {
    id: "direct",
    otherUser: { display_name: "Amina Khan", username: "amina" },
    lastMessage: "See you soon",
    isArchived: false,
    isGroup: false,
    isPinned: false,
    unread: 0,
  },
  {
    id: "unread-pinned",
    otherUser: { display_name: "Bilal Ahmed", username: "bilal" },
    lastMessage: "Project update",
    isArchived: false,
    isGroup: false,
    isPinned: true,
    unread: 2,
  },
  {
    id: "group",
    otherUser: { display_name: "Weekend plans", username: null },
    lastMessage: "Saturday works",
    isArchived: false,
    isGroup: true,
    isPinned: false,
    unread: 1,
  },
  {
    id: "archived-group",
    otherUser: { display_name: "Old project", username: null },
    lastMessage: "Archived note",
    isArchived: true,
    isGroup: true,
    isPinned: true,
    unread: 0,
  },
];

test("shows all conversations in the selected folder and searches names, handles, and previews", () => {
  assert.deepEqual(
    filterConversations(conversations, { query: "PROJECT" }).map(({ id }) => id),
    ["unread-pinned"],
  );
  assert.deepEqual(
    filterConversations(conversations, { query: "@amina" }).map(({ id }) => id),
    ["direct"],
  );
  assert.deepEqual(
    filterConversations(conversations, { query: "amina" }).map(({ id }) => id),
    ["direct"],
  );
});

test("filters unread, group, and pinned chats without including archived conversations", () => {
  assert.deepEqual(
    filterConversations(conversations, { category: "unread" }).map(({ id }) => id),
    ["unread-pinned", "group"],
  );
  assert.deepEqual(
    filterConversations(conversations, { category: "groups" }).map(({ id }) => id),
    ["group"],
  );
  assert.deepEqual(
    filterConversations(conversations, { category: "pinned" }).map(({ id }) => id),
    ["unread-pinned"],
  );
});

test("keeps archived filters separate and combines them with search", () => {
  assert.deepEqual(
    filterConversations(conversations, { archived: true, category: "groups", query: "archived" }).map(({ id }) => id),
    ["archived-group"],
  );
  assert.deepEqual(
    filterConversations(conversations, { archived: true, category: "unread" }),
    [],
  );
});

test("rejects unsupported filter categories", () => {
  assert.throws(
    () => filterConversations(conversations, { category: "friends" }),
    { name: "RangeError" },
  );
  assert.throws(
    () => filterConversations(conversations, { category: "toString" }),
    { name: "RangeError" },
  );
});

