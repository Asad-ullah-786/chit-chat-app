import { createClient } from "@supabase/supabase-js";

const config = import.meta.env;
const supabaseUrl = config.VITE_SUPABASE_URL;
const supabaseKey = config.VITE_SUPABASE_ANON_KEY;
const supabase = supabaseUrl && supabaseKey
  ? createClient(supabaseUrl, supabaseKey, {
    auth: { autoRefreshToken: true, detectSessionInUrl: true, persistSession: true, flowType: "pkce" },
  })
  : null;

let currentUser = null;
let conversations = [];
let searchResults = [];
let activeChatId = null;
let activeMessages = [];
let conversationChannel = null;
let inboxChannel = null;
let typingTimeout = null;
let searchTimeout = null;
let searchSequence = 0;
let authMode = "login";

const $ = (selector) => document.querySelector(selector);
const appShell = $(".app-shell");
const authScreen = $("#authScreen");
const chatList = $("#chatList");
const messagesNode = $("#messages");
const messageArea = $("#messageArea");

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function getInitials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] || "").join("").toUpperCase();
}

function avatarColor(userId) {
  const colors = ["#db8b9e", "#8295db", "#66aaa4", "#b383cf", "#e5a56c", "#8aaf79", "#d27c64"];
  const index = Array.from(userId).reduce((total, character) => total + character.charCodeAt(0), 0);
  return colors[index % colors.length];
}

function formatTime(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === new Date().toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  if (date.toDateString() === new Date(Date.now() - 86_400_000).toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function setAvatar(element, user, className) {
  element.className = `avatar ${className}`;
  element.style.setProperty("--avatar-bg", avatarColor(user.id));
  element.textContent = getInitials(user.display_name || user.name || "User");
  element.setAttribute("aria-label", user.display_name || user.name || "User");
}

function showAuth(mode = "login", feedback = "") {
  authMode = mode;
  appShell.hidden = true;
  authScreen.hidden = false;
  updateAuthMode();
  $("#authFeedback").textContent = feedback;
}

function showSetupError() {
  showAuth("login", "The Supabase project isn't connected yet. Add the project URL and publishable key to the Vercel environment variables.");
  $("#authSubmit").disabled = true;
}

function updateAuthMode() {
  const signup = authMode === "signup";
  $("#loginTab").classList.toggle("active", !signup);
  $("#signupTab").classList.toggle("active", signup);
  $("#loginTab").setAttribute("aria-selected", String(!signup));
  $("#signupTab").setAttribute("aria-selected", String(signup));
  $("#nameField").hidden = !signup;
  $("#authTitle").innerHTML = signup ? 'Make room for<br /><span>good chats.</span>' : 'Good to have<br />you <span>back.</span>';
  $("#authSubtitle").textContent = signup
    ? "Create your little corner for the people who matter."
    : "Pick up where your favorite conversations left off.";
  $("#authSubmit").innerHTML = signup ? 'Create account <span aria-hidden="true">→</span>' : 'Log in <span aria-hidden="true">→</span>';
  $("#passwordInput").setAttribute("autocomplete", signup ? "new-password" : "current-password");
  $("#authFeedback").textContent = "";
  clearAuthErrors();
}

function clearAuthErrors() {
  ["nameError", "emailError", "passwordError"].forEach((id) => { $(`#${id}`).textContent = ""; });
}

function validateAuth() {
  clearAuthErrors();
  $("#authFeedback").textContent = "";
  const name = $("#nameInput").value.trim();
  const email = $("#emailInput").value.trim().toLowerCase();
  const password = $("#passwordInput").value;
  let valid = true;

  if (authMode === "signup" && (!name || Array.from(name).length > 60)) {
    $("#nameError").textContent = "Enter a name between 1 and 60 characters.";
    valid = false;
  }
  if (!email) {
    $("#emailError").textContent = "Please enter your email address.";
    valid = false;
  } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    $("#emailError").textContent = "Enter a valid email address.";
    valid = false;
  }
  const passwordLength = Array.from(password).length;
  if (passwordLength < 8 || passwordLength > 128) {
    $("#passwordError").textContent = "Use a password between 8 and 128 characters.";
    valid = false;
  }
  return { valid, name, email, password };
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const form = validateAuth();
  if (!form.valid || !supabase) return;

  const button = $("#authSubmit");
  button.disabled = true;
  button.textContent = authMode === "signup" ? "Creating account..." : "Signing in...";
  try {
    if (authMode === "signup") {
      const { data, error } = await supabase.auth.signUp({
        email: form.email,
        password: form.password,
        options: { data: { display_name: form.name }, emailRedirectTo: window.location.origin },
      });
      if (error) throw error;
      if (data.session) {
        await startApp(data.user, data.session.access_token);
      } else {
        $("#passwordInput").value = "";
        $("#authFeedback").textContent = "Account created. Check your email to confirm it, then log in.";
      }
      return;
    }

    const { data, error } = await supabase.auth.signInWithPassword({
      email: form.email,
      password: form.password,
    });
    if (error) throw error;
    await startApp(data.user, data.session.access_token);
    $("#passwordInput").value = "";
  } catch (error) {
    $("#authFeedback").textContent = error.message || "We couldn't complete that request. Please try again.";
  } finally {
    button.disabled = false;
    button.innerHTML = authMode === "signup"
      ? 'Create account <span aria-hidden="true">→</span>'
      : 'Log in <span aria-hidden="true">→</span>';
  }
}

function displayError(error, context) {
  console.error(`${context}:`, error);
  messagesNode.innerHTML = `<div class="empty-search">${escapeHtml(error.message || "Something went wrong. Please try again.")}</div>`;
  $("#conversationIntro").hidden = true;
}

async function loadConversations() {
  const { data, error } = await supabase.rpc("list_my_conversations");
  if (error) throw error;
  conversations = (data || []).map((row) => ({
    id: row.conversation_id,
    otherUser: {
      id: row.other_user_id,
      display_name: row.other_name,
      online: false,
    },
    lastMessage: row.last_message || "",
    lastMessageAt: row.last_message_at,
    unread: Number(row.unread_count || 0),
  }));
  renderChatList();
}

function renderChatList(filter = $("#chatSearch").value.trim().toLowerCase()) {
  const existing = conversations.filter((conversation) => {
    const preview = `${conversation.otherUser.display_name} ${conversation.lastMessage}`.toLowerCase();
    return !filter || preview.includes(filter);
  });
  const results = filter.length >= 2
    ? searchResults.filter((profile) => !conversations.some((conversation) => conversation.otherUser.id === profile.id))
    : [];
  const unreadTotal = conversations.reduce((total, conversation) => total + conversation.unread, 0);
  $("#inboxCount").textContent = unreadTotal;
  $("#inboxCount").hidden = unreadTotal === 0;
  $("#markReadButton").hidden = unreadTotal === 0;
  chatList.innerHTML = "";

  existing.forEach((conversation) => {
    const button = document.createElement("button");
    const user = conversation.otherUser;
    button.type = "button";
    button.className = `chat-row${conversation.id === activeChatId ? " active" : ""}`;
    button.setAttribute("role", "listitem");
    button.setAttribute("aria-label", `Chat with ${user.display_name}`);
    button.innerHTML = `
      <span class="chat-avatar-wrap">
        <span class="avatar chat-avatar" style="--avatar-bg:${avatarColor(user.id)}">${escapeHtml(getInitials(user.display_name))}</span>
        ${user.online ? '<span class="online-dot"></span>' : ""}
      </span>
      <span class="chat-copy">
        <span class="chat-person"><strong>${escapeHtml(user.display_name)}</strong><span class="chat-time">${escapeHtml(formatTime(conversation.lastMessageAt))}</span></span>
        <span class="chat-preview-line"><span class="chat-preview">${escapeHtml(conversation.lastMessage || "Start a conversation")}</span>${conversation.unread ? `<span class="unread-badge">${conversation.unread}</span>` : ""}</span>
      </span>`;
    button.addEventListener("click", () => { void openConversation(conversation.id); });
    chatList.appendChild(button);
  });

  results.forEach((profile) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chat-row";
    button.setAttribute("role", "listitem");
    button.setAttribute("aria-label", `Start a chat with ${profile.display_name}`);
    button.innerHTML = `
      <span class="chat-avatar-wrap"><span class="avatar chat-avatar" style="--avatar-bg:${avatarColor(profile.id)}">${escapeHtml(getInitials(profile.display_name))}</span></span>
      <span class="chat-copy">
        <span class="chat-person"><strong>${escapeHtml(profile.display_name)}</strong></span>
        <span class="chat-preview-line"><span class="chat-preview">Start a conversation</span></span>
      </span>`;
    button.addEventListener("click", () => { void startDirectChat(profile); });
    chatList.appendChild(button);
  });

  if (!existing.length && !results.length) {
    const message = filter ? "No people or chats found. Try a different name." : "No conversations yet. Search for someone to say hello.";
    chatList.innerHTML = `<div class="empty-search">${escapeHtml(message)}</div>`;
  }
}

async function searchProfiles(query) {
  const sequence = ++searchSequence;
  if (query.length < 2) {
    searchResults = [];
    renderChatList(query.toLowerCase());
    return;
  }
  const { data, error } = await supabase.rpc("search_profiles", { search_term: query });
  if (sequence !== searchSequence) return;
  if (error) {
    console.error("Could not search profiles.", error);
    searchResults = [];
  } else {
    searchResults = data || [];
  }
  renderChatList(query.toLowerCase());
}

async function startDirectChat(profile) {
  $("#chatFeedback").hidden = true;
  try {
    const { data, error } = await supabase.rpc("start_direct_conversation", {
      target_user_id: profile.id,
    });
    if (error) throw error;
    $("#chatSearch").value = "";
    searchResults = [];
    await loadConversations();
    await openConversation(data);
    appShell.classList.add("mobile-chat-open");
  } catch (error) {
    $("#chatFeedback").textContent = error.message || "Couldn't start this conversation.";
    $("#chatFeedback").hidden = false;
  }
}

function renderMessages() {
  messagesNode.innerHTML = "";
  if (activeMessages.length) {
    const divider = document.createElement("div");
    divider.className = "day-divider";
    const latest = new Date(activeMessages[activeMessages.length - 1].created_at);
    divider.textContent = latest.toDateString() === new Date().toDateString()
      ? "TODAY"
      : latest.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" }).toUpperCase();
    messagesNode.appendChild(divider);
  }

  activeMessages.forEach((message, index) => {
    const mine = message.sender_id === currentUser.id;
    const otherUser = conversations.find((conversation) => conversation.id === activeChatId)?.otherUser;
    const row = document.createElement("div");
    row.className = `message-row${mine ? " mine" : ""}`;
    row.innerHTML = `
      <span class="avatar message-avatar" style="--avatar-bg:${avatarColor(otherUser?.id || "")}">${escapeHtml(getInitials(otherUser?.display_name || "User"))}</span>
      <div class="message-content">
        <div class="message-bubble">${escapeHtml(message.body)}</div>
        <div class="message-meta"><time datetime="${escapeHtml(message.created_at)}">${escapeHtml(formatTime(message.created_at))}</time>${mine ? '<span class="message-status" aria-label="Sent">✓✓</span>' : ""}</div>
      </div>`;
    row.style.animationDelay = `${Math.min(index, 6) * 18}ms`;
    messagesNode.appendChild(row);
  });
  $("#conversationIntro").hidden = activeMessages.length > 0;
  requestAnimationFrame(() => { messageArea.scrollTop = messageArea.scrollHeight; });
}

function renderEmptyConversation() {
  activeChatId = null;
  activeMessages = [];
  $("#recipientName").textContent = "Your conversations";
  $("#recipientStatus").textContent = "Find someone to start chatting";
  $("#statusDot").classList.add("offline");
  $("#introName").textContent = "Welcome to ChitChat";
  $("#introNote").textContent = "Search for a person by name, or choose a conversation.";
  $("#introAvatar").className = "avatar intro-avatar";
  $("#introAvatar").textContent = "CC";
  $("#introAvatar").style.setProperty("--avatar-bg", "#7658e8");
  $("#typingRow").hidden = true;
  $("#messageInput").disabled = true;
  $("#messageInput").placeholder = "Choose a conversation to send a message";
  $("#sendMessageButton").disabled = true;
  renderMessages();
}

async function markConversationRead(conversationId) {
  const { error } = await supabase
    .from("conversation_participants")
    .update({ last_read_at: new Date().toISOString() })
    .eq("conversation_id", conversationId)
    .eq("user_id", currentUser.id);
  if (error) console.error("Could not mark conversation as read.", error);
  const conversation = conversations.find((item) => item.id === conversationId);
  if (conversation) conversation.unread = 0;
  renderChatList();
}

function updatePresence() {
  if (!conversationChannel) return;
  const presence = conversationChannel.presenceState();
  const others = Object.values(presence).flat().filter((state) => state.user_id !== currentUser.id);
  const online = others.length > 0;
  const typing = others.some((state) => state.typing);
  const activeConversation = conversations.find((conversation) => conversation.id === activeChatId);
  if (activeConversation) activeConversation.otherUser.online = online;
  $("#statusDot").classList.toggle("offline", !online);
  $("#recipientStatus").textContent = online ? "Active now" : "Away";
  $("#typingRow").hidden = !typing;
  renderChatList();
}

function connectRealtime(conversationId) {
  const channel = supabase
    .channel(`conversation:${conversationId}`, {
      config: { private: true, presence: { key: currentUser.id } },
    })
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "messages",
      filter: `conversation_id=eq.${conversationId}`,
    }, (payload) => {
      if (activeChatId !== conversationId) return;
      if (!activeMessages.some((message) => message.id === payload.new.id)) {
        activeMessages.push(payload.new);
        renderMessages();
      }
      if (payload.new.sender_id !== currentUser.id) void markConversationRead(conversationId);
      void loadConversations().catch((error) => console.error("Could not refresh conversations.", error));
    })
    .on("presence", { event: "sync" }, updatePresence)
    .subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        try {
          await channel.track({ user_id: currentUser.id, typing: false });
        } catch (error) {
          console.error("Could not publish conversation presence.", error);
        }
      }
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.error(`Realtime connection ${status.toLowerCase()} for this conversation.`);
      }
    });
  conversationChannel = channel;
}

function connectInboxRealtime() {
  if (inboxChannel) void supabase.removeChannel(inboxChannel);
  inboxChannel = supabase
    .channel(`inbox:${currentUser.id}`, { config: { private: true } })
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "messages",
    }, (payload) => {
      void loadConversations().catch((error) => console.error("Could not refresh the inbox.", error));
      if (payload.new.conversation_id === activeChatId && payload.new.sender_id !== currentUser.id) {
        void markConversationRead(activeChatId);
      }
    })
    .subscribe((status) => {
      if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
        console.error(`Inbox realtime connection ${status.toLowerCase()}.`);
      }
    });
}

async function openConversation(conversationId) {
  const conversation = conversations.find((item) => item.id === conversationId);
  if (!conversation) return;
  $("#chatFeedback").hidden = true;
  const previousConversation = conversations.find((item) => item.id === activeChatId);
  if (previousConversation && previousConversation.id !== conversationId) {
    previousConversation.otherUser.online = false;
  }
  activeChatId = conversationId;
  activeMessages = [];
  if (conversationChannel) {
    await supabase.removeChannel(conversationChannel);
    conversationChannel = null;
  }

  const user = conversation.otherUser;
  setAvatar($("#recipientAvatar"), user, "header-avatar");
  setAvatar($("#introAvatar"), user, "intro-avatar");
  setAvatar($("#typingAvatar"), user, "typing-avatar");
  $("#recipientName").textContent = user.display_name;
  $("#recipientStatus").textContent = "Connecting...";
  $("#statusDot").classList.add("offline");
  $("#introName").textContent = user.display_name;
  $("#introNote").textContent = `This is the beginning of your conversation with ${user.display_name.split(" ")[0]}.`;
  $("#messageInput").disabled = false;
  $("#messageInput").placeholder = "Write a message...";
  $("#sendMessageButton").disabled = false;
  $("#typingRow").hidden = true;
  renderMessages();
  renderChatList();
  appShell.classList.add("mobile-chat-open");

  const { data, error } = await supabase
    .from("messages")
    .select("id, conversation_id, sender_id, body, created_at")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) {
    displayError(error, "Could not load messages");
    return;
  }
  if (activeChatId !== conversationId) return;
  activeMessages = data || [];
  renderMessages();
  await markConversationRead(conversationId);
  connectRealtime(conversationId);
  $("#messageInput").focus({ preventScroll: true });
}

async function sendMessage(text) {
  const body = text.trim();
  if (!body || body.length > 2000 || !activeChatId) return;
  const button = $("#sendMessageButton");
  button.disabled = true;
  const { data, error } = await supabase
    .from("messages")
    .insert({ conversation_id: activeChatId, sender_id: currentUser.id, body })
    .select("id, conversation_id, sender_id, body, created_at")
    .single();
  button.disabled = false;
  if (error) {
    $("#chatFeedback").textContent = error.message;
    $("#chatFeedback").hidden = false;
    console.error("Could not send message.", error);
    return;
  }

  if (!activeMessages.some((message) => message.id === data.id)) {
    activeMessages.push(data);
    renderMessages();
  }
  void loadConversations().catch((loadError) => console.error("Could not refresh conversations.", loadError));
  sendTypingState(false);
  $("#messageInput").value = "";
}

function sendTypingState(typing) {
  if (!conversationChannel) return;
  window.clearTimeout(typingTimeout);
  void conversationChannel.track({ user_id: currentUser.id, typing });
  if (typing) {
    typingTimeout = window.setTimeout(() => {
      if (conversationChannel) void conversationChannel.track({ user_id: currentUser.id, typing: false });
    }, 1400);
  }
}

async function startApp(user, accessToken) {
  if (currentUser?.id === user.id && !appShell.hidden) return;
  if (currentUser && currentUser.id !== user.id) await disconnectRealtime();
  currentUser = {
    id: user.id,
    email: user.email,
    display_name: user.user_metadata?.display_name || user.email?.split("@")[0] || "ChitChat member",
  };
  authScreen.hidden = true;
  appShell.hidden = false;
  if (accessToken) await supabase.realtime.setAuth(accessToken);
  $("#accountName").textContent = currentUser.display_name;
  setAvatar($("#accountAvatar"), currentUser, "avatar-user");
  $("#messageInput").disabled = true;
  $("#sendMessageButton").disabled = true;
  $("#chatFeedback").hidden = true;
  $("#chatSearch").value = "";
  searchResults = [];

  try {
    connectInboxRealtime();
    await loadConversations();
    if (conversations.length) await openConversation(conversations[0].id);
    else renderEmptyConversation();
  } catch (error) {
    displayError(error, "Could not load conversations");
  }
}

async function handleLogout() {
  $("#logoutButton").disabled = true;
  try {
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
    await disconnectRealtime();
    currentUser = null;
    conversations = [];
    activeChatId = null;
    showAuth("login");
  } catch (error) {
    console.error("Could not log out.", error);
    $("#chatFeedback").textContent = error.message || "Couldn't log out. Please try again.";
    $("#chatFeedback").hidden = false;
  } finally {
    $("#logoutButton").disabled = false;
  }
}

async function disconnectRealtime() {
  window.clearTimeout(typingTimeout);
  if (supabase && conversationChannel) {
    await supabase.removeChannel(conversationChannel);
    conversationChannel = null;
  }
  if (supabase && inboxChannel) {
    await supabase.removeChannel(inboxChannel);
    inboxChannel = null;
  }
}

$("#messageForm").addEventListener("submit", (event) => {
  event.preventDefault();
  void sendMessage($("#messageInput").value);
});
$("#messageInput").addEventListener("input", (event) => {
  sendTypingState(event.currentTarget.value.trim().length > 0);
});
$("#chatSearch").addEventListener("input", (event) => {
  window.clearTimeout(searchTimeout);
  const query = event.currentTarget.value.trim();
  searchTimeout = window.setTimeout(() => {
    void searchProfiles(query);
  }, 250);
});
$("#composeButton").addEventListener("click", () => {
  $("#chatSearch").focus();
  if (window.matchMedia("(max-width: 650px)").matches) {
    $("#chatSearch").scrollIntoView({ behavior: "smooth", block: "center" });
  }
});
$("#backButton").addEventListener("click", () => {
  appShell.classList.remove("mobile-chat-open");
  $("#messageInput").blur();
});
$("#markReadButton").addEventListener("click", async () => {
  const unread = conversations.filter((conversation) => conversation.unread > 0);
  await Promise.all(unread.map((conversation) => markConversationRead(conversation.id)));
});
$("#logoutButton").addEventListener("click", () => { void handleLogout(); });
$("#loginTab").addEventListener("click", () => { authMode = "login"; updateAuthMode(); });
$("#signupTab").addEventListener("click", () => { authMode = "signup"; updateAuthMode(); });
$("#passwordToggle").addEventListener("click", () => {
  const input = $("#passwordInput");
  const visible = input.type === "password";
  input.type = visible ? "text" : "password";
  $("#passwordToggle").textContent = visible ? "Hide" : "Show";
});
$("#authForm").addEventListener("submit", (event) => { void handleAuthSubmit(event); });
document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (!authScreen.hidden) return;
    $("#chatSearch").focus();
  }
  if (event.key === "Escape" && appShell.classList.contains("mobile-chat-open")) {
    appShell.classList.remove("mobile-chat-open");
  }
});

async function initialize() {
  if (!supabase) {
    showSetupError();
    return;
  }
  supabase.auth.onAuthStateChange((event, session) => {
    if (session) {
      void supabase.realtime.setAuth(session.access_token);
      if (event !== "INITIAL_SESSION") {
        window.setTimeout(() => { void startApp(session.user, session.access_token); }, 0);
      }
      return;
    }
    if (event === "SIGNED_OUT") {
      window.setTimeout(() => {
        void disconnectRealtime();
        currentUser = null;
        conversations = [];
        showAuth("login");
      }, 0);
    }
  });
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    if (data.session) await startApp(data.session.user, data.session.access_token);
    else showAuth("login");
  } catch (error) {
    showAuth("login", error.message || "Couldn't connect to the account service.");
  }
}

void initialize();
