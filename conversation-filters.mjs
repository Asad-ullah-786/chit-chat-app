const categoryMatchers = {
  all: () => true,
  unread: (conversation) => conversation.unread > 0,
  groups: (conversation) => conversation.isGroup,
  pinned: (conversation) => conversation.isPinned,
};

export function filterConversations(conversations, {
  archived = false,
  category = "all",
  query = "",
} = {}) {
  const matchesCategory = Object.hasOwn(categoryMatchers, category)
    ? categoryMatchers[category]
    : null;
  if (!matchesCategory) throw new RangeError(`Unknown conversation filter: ${category}`);

  const normalizedQuery = String(query || "").trim().toLowerCase().replace(/^@/, "");
  return conversations.filter((conversation) => {
    if (conversation.isArchived !== archived || !matchesCategory(conversation)) return false;
    const searchable = [
      conversation.otherUser?.display_name,
      conversation.otherUser?.username,
      conversation.lastMessage,
    ].filter(Boolean).join(" ").toLowerCase();
    return !normalizedQuery || searchable.includes(normalizedQuery);
  });
}
