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
let friendRequests = [];
let searchResults = [];
let activeChatId = null;
let activeMessages = [];
let conversationChannel = null;
let inboxChannel = null;
let conversationOpenSequence = 0;
let realtimeDisconnectPromise = null;
let typingTimeout = null;
let searchTimeout = null;
let searchSequence = 0;
let authMode = "login";
let passwordRecoveryMode = false;
let avatarPreviewObjectUrl = null;
let settingsReturnFocus = null;
const usernamePattern = /^[a-z0-9][a-z0-9_]{2,39}$/;

const $ = (selector) => document.querySelector(selector);
const appShell = $(".app-shell");
const authScreen = $("#authScreen");
const chatList = $("#chatList");
const messagesNode = $("#messages");
const messageArea = $("#messageArea");

document.documentElement.dataset.theme = localStorage.getItem("chitchat-theme") === "dark" ? "dark" : "light";

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]);
}

function getInitials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0] || "").join("").toUpperCase();
}

function normalizeUsername(value) {
  return value.trim().replace(/^@/, "").toLowerCase();
}

function chatNameMarkup(user) {
  return `<span class="chat-name"><strong>${escapeHtml(user.display_name)}</strong>${user.username ? `<span class="chat-handle">@${escapeHtml(user.username)}</span>` : ""}</span>`;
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

function getAvatarUrl(avatarPath) {
  if (!avatarPath || !supabase) return "";
  return supabase.storage.from("avatars").getPublicUrl(avatarPath).data.publicUrl;
}

function avatarMarkup(user, className) {
  const name = user.display_name || user.name || "User";
  const imageUrl = getAvatarUrl(user.avatar_path);
  return `<span class="avatar ${className}" style="--avatar-bg:${avatarColor(user.id)}" aria-label="${escapeHtml(name)}">${imageUrl ? `<img src="${escapeHtml(imageUrl)}" alt="" loading="lazy" />` : escapeHtml(getInitials(name))}</span>`;
}

function setAvatar(element, user, className) {
  element.className = `avatar ${className}`;
  element.style.setProperty("--avatar-bg", avatarColor(user.id));
  const name = user.display_name || user.name || "User";
  const imageUrl = getAvatarUrl(user.avatar_path);
  element.replaceChildren();
  if (imageUrl) {
    const image = document.createElement("img");
    image.src = imageUrl;
    image.alt = "";
    image.loading = "lazy";
    element.append(image);
  } else {
    element.textContent = getInitials(name);
  }
  element.setAttribute(
    "aria-label",
    className.includes("profile-avatar-button") ? `Open profile and settings for ${name}` : name,
  );
}

function showAuth(mode = "login", feedback = "") {
  authMode = mode;
  passwordRecoveryMode = mode === "recovery";
  appShell.hidden = true;
  authScreen.hidden = false;
  $("#settingsModal").hidden = true;
  updateAuthMode();
  $("#authFeedback").textContent = feedback;
}

function showSetupError() {
  showAuth("login", "The Supabase project isn't connected yet. Add the project URL and publishable key to the Vercel environment variables.");
  $("#authSubmit").disabled = true;
}

function updateAuthMode() {
  const signup = authMode === "signup";
  const recovery = authMode === "recovery";
  $(".auth-tabs").hidden = recovery;
  $("#loginTab").classList.toggle("active", !signup && !recovery);
  $("#signupTab").classList.toggle("active", signup);
  $("#loginTab").setAttribute("aria-selected", String(!signup && !recovery));
  $("#signupTab").setAttribute("aria-selected", String(signup));
  $("#nameField").hidden = !signup;
  $("#usernameField").hidden = !signup;
  $("#emailField").hidden = recovery;
  $("#confirmPasswordField").hidden = !recovery;
  $("#forgotPasswordButton").hidden = signup || recovery;
  $("#recoveryBackButton").hidden = !recovery;
  $("#passwordLabelText").textContent = recovery ? "New password" : "Password";
  $("#authTitle").innerHTML = signup
    ? 'Make room for<br /><span>good chats.</span>'
    : recovery
      ? 'Choose a <span>new password.</span>'
      : 'Good to have<br />you <span>back.</span>';
  $("#authSubtitle").textContent = signup
    ? "Create your little corner for the people who matter."
    : recovery
      ? "Set a new password to get back into ChitChat."
      : "Pick up where your favorite conversations left off.";
  $("#authSubmit").innerHTML = signup
    ? 'Create account <span aria-hidden="true">→</span>'
    : recovery
      ? 'Update password <span aria-hidden="true">→</span>'
      : 'Log in <span aria-hidden="true">→</span>';
  $("#passwordInput").setAttribute("autocomplete", signup || recovery ? "new-password" : "current-password");
  $("#passwordInput").placeholder = recovery ? "Enter a new password" : "Enter your password";
  $("#authFeedback").textContent = "";
  clearAuthErrors();
}

function clearAuthErrors() {
  ["nameError", "usernameError", "emailError", "passwordError", "confirmPasswordError"].forEach((id) => { $(`#${id}`).textContent = ""; });
}

function validateAuth() {
  clearAuthErrors();
  $("#authFeedback").textContent = "";
  const name = $("#nameInput").value.trim();
  const username = normalizeUsername($("#usernameInput").value);
  const email = $("#emailInput").value.trim().toLowerCase();
  const password = $("#passwordInput").value;
  let valid = true;

  if (authMode === "signup" && (!name || Array.from(name).length > 60)) {
    $("#nameError").textContent = "Enter a name between 1 and 60 characters.";
    valid = false;
  }
  if (authMode === "signup" && !usernamePattern.test(username)) {
    $("#usernameError").textContent = "Use 3–40 letters, numbers, or underscores. Start with a letter or number.";
    valid = false;
  }
  if (authMode !== "recovery") {
    if (!email) {
      $("#emailError").textContent = "Please enter your email address.";
      valid = false;
    } else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      $("#emailError").textContent = "Enter a valid email address.";
      valid = false;
    }
  }
  const passwordLength = Array.from(password).length;
  if (passwordLength < 8 || passwordLength > 128) {
    $("#passwordError").textContent = "Use a password between 8 and 128 characters.";
    valid = false;
  }
  const confirmation = $("#confirmPasswordInput").value;
  if (authMode === "recovery" && confirmation !== password) {
    $("#confirmPasswordError").textContent = "The passwords don't match.";
    valid = false;
  }
  return { valid, name, username, email, password, confirmation };
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  const form = validateAuth();
  if (!form.valid || !supabase) return;

  const button = $("#authSubmit");
  button.disabled = true;
  button.textContent = authMode === "signup"
    ? "Creating account..."
    : authMode === "recovery"
      ? "Updating password..."
      : "Signing in...";
  try {
    if (authMode === "signup") {
      const { data, error } = await supabase.auth.signUp({
        email: form.email,
        password: form.password,
        options: { data: { display_name: form.name, username: form.username }, emailRedirectTo: window.location.origin },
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

    if (authMode === "recovery") {
      const { data, error } = await supabase.auth.updateUser({ password: form.password });
      if (error) throw error;
      passwordRecoveryMode = false;
      const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
      if (sessionError) throw sessionError;
      await startApp(data.user, sessionData.session?.access_token);
      showPeopleFeedback("Your password has been updated.");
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
    $("#authFeedback").textContent = error.code === "23505" || /profiles_username_unique|username/i.test(error.message || "")
      ? "That username is already taken. Try another one."
      : error.message || "We couldn't complete that request. Please try again.";
  } finally {
    button.disabled = false;
    button.innerHTML = authMode === "signup"
      ? 'Create account <span aria-hidden="true">→</span>'
      : authMode === "recovery"
        ? 'Update password <span aria-hidden="true">→</span>'
        : 'Log in <span aria-hidden="true">→</span>';
  }
}

async function handleForgotPassword() {
  if (!supabase) return;
  const email = $("#emailInput").value.trim().toLowerCase();
  $("#emailError").textContent = "";
  $("#authFeedback").textContent = "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    $("#emailError").textContent = "Enter your account email first.";
    $("#emailInput").focus();
    return;
  }

  const button = $("#forgotPasswordButton");
  button.disabled = true;
  try {
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin,
    });
    if (error) throw error;
    $("#authFeedback").textContent = "If an account exists for this email, password reset instructions have been sent.";
  } catch (error) {
    $("#authFeedback").textContent = error.message || "Couldn't send password reset instructions.";
  } finally {
    button.disabled = false;
  }
}

function openProfileSettings(event) {
  if (!currentUser) return;
  settingsReturnFocus = event?.currentTarget || $("#settingsButton");
  $("#profileNameInput").value = currentUser.display_name;
  $("#profileEmailInput").value = currentUser.email || "";
  $("#profileUsernameInput").value = currentUser.username;
  $("#profileBioInput").value = currentUser.bio || "";
  $("#darkModeToggle").checked = document.documentElement.dataset.theme === "dark";
  $("#profileFeedback").textContent = "";
  $("#profileFeedback").classList.remove("error");
  $("#passwordChangeFeedback").textContent = "";
  $("#passwordChangeFeedback").classList.remove("error");
  setAvatar($("#profileAvatarPreview"), currentUser, "settings-avatar");
  $("#settingsModal").hidden = false;
  $("#profileUsernameInput").focus();
}

function closeProfileSettings() {
  $("#settingsModal").hidden = true;
  $("#avatarInput").value = "";
  if (avatarPreviewObjectUrl) {
    URL.revokeObjectURL(avatarPreviewObjectUrl);
    avatarPreviewObjectUrl = null;
  }
  if (currentUser) setAvatar($("#profileAvatarPreview"), currentUser, "settings-avatar");
  const returnFocus = settingsReturnFocus || $("#settingsButton");
  settingsReturnFocus = null;
  returnFocus.focus({ preventScroll: true });
}

async function copyUsername() {
  if (!currentUser) return;
  try {
    await navigator.clipboard.writeText(`@${currentUser.username}`);
    setSettingsFeedback("#profileFeedback", "Username copied. Share it so others can find you.");
  } catch (error) {
    setSettingsFeedback("#profileFeedback", error.message || "Couldn't copy your username.", true);
  }
}

function setSettingsFeedback(selector, message, isError = false) {
  const feedback = $(selector);
  feedback.textContent = message;
  feedback.classList.toggle("error", isError);
}

function handleAvatarSelection(event) {
  const file = event.currentTarget.files?.[0];
  if (!file) return;
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) {
    setSettingsFeedback("#profileFeedback", "Choose a PNG, JPG, or WebP image smaller than 5 MB.", true);
    event.currentTarget.value = "";
    return;
  }

  if (avatarPreviewObjectUrl) URL.revokeObjectURL(avatarPreviewObjectUrl);
  avatarPreviewObjectUrl = URL.createObjectURL(file);
  const preview = $("#profileAvatarPreview");
  preview.replaceChildren();
  const image = document.createElement("img");
  image.src = avatarPreviewObjectUrl;
  image.alt = "";
  preview.append(image);
  setSettingsFeedback("#profileFeedback", "Photo selected. Save your profile to upload it.");
}

async function saveProfile(event) {
  event.preventDefault();
  const name = $("#profileNameInput").value.trim();
  const username = normalizeUsername($("#profileUsernameInput").value);
  const bio = $("#profileBioInput").value.trim();
  if (!name || Array.from(name).length > 60) {
    setSettingsFeedback("#profileFeedback", "Enter a name between 1 and 60 characters.", true);
    return;
  }
  if (!usernamePattern.test(username)) {
    setSettingsFeedback("#profileFeedback", "Use 3–40 letters, numbers, or underscores. Start with a letter or number.", true);
    return;
  }
  if (Array.from(bio).length > 160) {
    setSettingsFeedback("#profileFeedback", "Your bio must be 160 characters or fewer.", true);
    return;
  }

  const button = $("#saveProfileButton");
  const file = $("#avatarInput").files?.[0];
  const oldAvatarPath = currentUser.avatar_path;
  let uploadedAvatarPath = null;
  let profileSaved = false;
  button.disabled = true;
  setSettingsFeedback("#profileFeedback", "");
  try {
    if (file) {
      const extensionByType = {
        "image/jpeg": "jpg",
        "image/png": "png",
        "image/webp": "webp",
      };
      uploadedAvatarPath = `${currentUser.id}/${crypto.randomUUID()}.${extensionByType[file.type]}`;
      const { error: uploadError } = await supabase.storage
        .from("avatars")
        .upload(uploadedAvatarPath, file, { contentType: file.type, cacheControl: "3600", upsert: false });
      if (uploadError) throw uploadError;
    }

    const updates = { display_name: name, username };
    if (uploadedAvatarPath) updates.avatar_path = uploadedAvatarPath;
    const { data, error } = await supabase
      .from("profiles")
      .update(updates)
      .eq("id", currentUser.id)
      .select("username, display_name, avatar_path")
      .single();
    if (error) throw error;
    profileSaved = true;
    currentUser = {
      ...currentUser,
      display_name: data.display_name,
      username: data.username,
      avatar_path: data.avatar_path || null,
    };
    const { data: authData, error: metadataError } = await supabase.auth.updateUser({
      data: {
        display_name: name,
        avatar_path: data.avatar_path || null,
        bio,
      },
    });
    if (!metadataError) currentUser.bio = authData.user.user_metadata?.bio || "";
    $("#accountName").textContent = currentUser.display_name;
    $("#accountUsername").textContent = `@${currentUser.username}`;
    setAvatar($("#accountAvatar"), currentUser, "avatar-user profile-avatar-button");
    try {
      await Promise.all([loadConversations(), loadFriendRequests()]);
    } catch (refreshError) {
      console.error("Profile saved, but chat details could not be refreshed.", refreshError);
    }
    if (uploadedAvatarPath && oldAvatarPath && oldAvatarPath !== uploadedAvatarPath) {
      const { error: removeError } = await supabase.storage.from("avatars").remove([oldAvatarPath]);
      if (removeError) console.warn("Could not remove the previous profile photo.", removeError);
    }
    if (avatarPreviewObjectUrl) {
      URL.revokeObjectURL(avatarPreviewObjectUrl);
      avatarPreviewObjectUrl = null;
    }
    $("#avatarInput").value = "";
    setSettingsFeedback(
      "#profileFeedback",
      metadataError
        ? `Profile saved, but the bio couldn't be saved: ${metadataError.message}`
        : "Profile updated.",
      Boolean(metadataError),
    );
  } catch (error) {
    if (uploadedAvatarPath && !profileSaved) {
      const { error: cleanupError } = await supabase.storage.from("avatars").remove([uploadedAvatarPath]);
      if (cleanupError) console.warn("Could not remove the incomplete profile photo upload.", cleanupError);
    }
    setSettingsFeedback(
      "#profileFeedback",
      error.code === "23505" || /profiles_username_unique|username/i.test(error.message || "")
        ? "That username is already taken. Try another one."
        : profileSaved
          ? "Profile saved, but some chat details could not be refreshed. Reload the page to see them."
          : error.message || "Couldn't update your profile.",
      true,
    );
  } finally {
    button.disabled = false;
  }
}

async function changePassword(event) {
  event.preventDefault();
  const currentPassword = $("#currentPasswordInput").value;
  const password = $("#newPasswordInput").value;
  const confirmation = $("#confirmChangePasswordInput").value;
  const length = Array.from(password).length;
  if (length < 8 || length > 128) {
    setSettingsFeedback("#passwordChangeFeedback", "Use a new password between 8 and 128 characters.", true);
    return;
  }
  if (password !== confirmation) {
    setSettingsFeedback("#passwordChangeFeedback", "The new passwords don't match.", true);
    return;
  }

  const button = $("#changePasswordButton");
  button.disabled = true;
  setSettingsFeedback("#passwordChangeFeedback", "");
  try {
    const { error: verificationError } = await supabase.auth.signInWithPassword({
      email: currentUser.email,
      password: currentPassword,
    });
    if (verificationError) throw new Error("Your current password is incorrect.");
    const { error } = await supabase.auth.updateUser({ password });
    if (error) throw error;
    $("#changePasswordForm").reset();
    setSettingsFeedback("#passwordChangeFeedback", "Password updated successfully.");
  } catch (error) {
    setSettingsFeedback("#passwordChangeFeedback", error.message || "Couldn't update your password.", true);
  } finally {
    button.disabled = false;
  }
}

function setDarkMode(enabled) {
  const theme = enabled ? "dark" : "light";
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("chitchat-theme", theme);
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
      username: row.other_username,
      avatar_path: row.other_avatar_path,
      online: false,
    },
    lastMessage: row.last_message || "",
    lastMessageAt: row.last_message_at,
    unread: Number(row.unread_count || 0),
  }));
  renderChatList();
}

async function loadFriendRequests() {
  const { data, error } = await supabase.rpc("list_my_friend_requests");
  if (error) throw error;
  friendRequests = (data || []).map((row) => ({
    id: row.request_id,
    otherUser: {
      id: row.other_user_id,
      display_name: row.other_name,
      username: row.other_username,
      avatar_path: row.other_avatar_path,
    },
    direction: row.direction,
    createdAt: row.created_at,
  }));
  renderChatList();
}

function renderChatList(filter = $("#chatSearch").value.trim().toLowerCase()) {
  const existing = conversations.filter((conversation) => {
    const preview = `${conversation.otherUser.display_name} ${conversation.otherUser.username || ""} ${conversation.lastMessage}`.toLowerCase();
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

  if (friendRequests.length) {
    const heading = document.createElement("div");
    heading.className = "list-section-heading";
    heading.innerHTML = `<span>Friend requests</span><span class="request-count">${friendRequests.length}</span>`;
    chatList.appendChild(heading);

    friendRequests.forEach((request) => {
      const incoming = request.direction === "incoming";
      const row = document.createElement("div");
      row.className = "chat-row friend-request-row";
      row.setAttribute("role", "listitem");
      row.innerHTML = `
        ${avatarMarkup(request.otherUser, "chat-avatar")}
        <span class="chat-copy">
          <span class="chat-person">${chatNameMarkup(request.otherUser)}</span>
          <span class="chat-preview-line"><span class="chat-preview">${incoming ? "Wants to connect" : "Waiting for reply"}</span></span>
        </span>
        ${incoming ? `<span class="request-actions">
          <button type="button" class="request-accept">Accept</button>
          <button type="button" class="request-decline">Decline</button>
        </span>` : ""}`;
      if (incoming) {
        row.querySelector(".request-accept").addEventListener("click", (event) => {
          void respondToFriendRequest(request, true, event.currentTarget);
        });
        row.querySelector(".request-decline").addEventListener("click", (event) => {
          void respondToFriendRequest(request, false, event.currentTarget);
        });
      }
      chatList.appendChild(row);
    });
  }

  existing.forEach((conversation) => {
    const button = document.createElement("button");
    const user = conversation.otherUser;
    button.type = "button";
    button.className = `chat-row${conversation.id === activeChatId ? " active" : ""}`;
    button.setAttribute("role", "listitem");
    button.setAttribute("aria-label", `Chat with ${user.display_name}`);
    button.innerHTML = `
      <span class="chat-avatar-wrap">
        ${avatarMarkup(user, "chat-avatar")}
        ${user.online ? '<span class="online-dot"></span>' : ""}
      </span>
      <span class="chat-copy">
        <span class="chat-person">${chatNameMarkup(user)}<span class="chat-time">${escapeHtml(formatTime(conversation.lastMessageAt))}</span></span>
        <span class="chat-preview-line"><span class="chat-preview">${escapeHtml(conversation.lastMessage || "Start a conversation")}</span>${conversation.unread ? `<span class="unread-badge">${conversation.unread}</span>` : ""}</span>
      </span>`;
    button.addEventListener("click", () => { void openConversation(conversation.id); });
    chatList.appendChild(button);
  });

  results.forEach((profile) => {
    const button = document.createElement("button");
    const pendingRequest = friendRequests.find((request) => request.otherUser.id === profile.id);
    const incoming = pendingRequest?.direction === "incoming";
    const outgoing = pendingRequest?.direction === "outgoing";
    button.type = "button";
    button.className = `chat-row add-person-row${outgoing ? " request-pending" : ""}`;
    button.disabled = outgoing;
    button.setAttribute("role", "listitem");
    button.setAttribute("aria-label", incoming
    ? `Accept friend request from ${profile.display_name}`
      : outgoing
        ? `Friend request sent to ${profile.display_name}`
        : `Send a friend request to ${profile.display_name}`);
    button.innerHTML = `
      <span class="chat-avatar-wrap">${avatarMarkup(profile, "chat-avatar")}</span>
      <span class="chat-copy">
        <span class="chat-person">${chatNameMarkup(profile)}</span>
        <span class="chat-preview-line"><span class="chat-preview">${incoming ? "Accept friend request" : outgoing ? "Request sent" : "Send friend request"}</span></span>
      </span>`;
    if (incoming) {
      button.addEventListener("click", () => { void respondToFriendRequest(pendingRequest, true, button); });
    } else if (!outgoing) {
      button.addEventListener("click", () => { void sendFriendRequest(profile, button); });
    }
    chatList.appendChild(button);
  });

  if (!existing.length && !results.length && !friendRequests.length) {
    const message = filter
      ? "No people or chats found. Try their @username or display name."
      : "No conversations yet. Choose Add people to find someone.";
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

async function sendFriendRequest(profile, button) {
  $("#peopleFeedback").hidden = true;
  button.disabled = true;
  try {
    const { data, error } = await supabase.rpc("send_friend_request", {
      target_user_id: profile.id,
    });
    if (error) throw error;
    await loadFriendRequests();
    if (data === "accepted") {
      await loadConversations();
      const conversation = conversations.find((item) => item.otherUser.id === profile.id);
      if (conversation) {
        await openConversation(conversation.id);
        appShell.classList.add("mobile-chat-open");
      }
      showPeopleFeedback(`You're connected with ${profile.display_name}. You can start chatting.`);
    } else {
      showPeopleFeedback(`Friend request sent to ${profile.display_name}.`);
    }
  } catch (error) {
    button.disabled = false;
    showPeopleFeedback(error.message || "Couldn't send the friend request.", true);
  }
}

async function respondToFriendRequest(request, accept, button) {
  $("#peopleFeedback").hidden = true;
  button.disabled = true;
  try {
    const { data, error } = await supabase.rpc("respond_to_friend_request", {
      request_id: request.id,
      accept_request: accept,
    });
    if (error) throw error;
    await Promise.all([loadFriendRequests(), loadConversations()]);
    if (accept && data) {
      await openConversation(data);
      appShell.classList.add("mobile-chat-open");
      showPeopleFeedback(`You're connected with ${request.otherUser.display_name}. Start chatting!`);
    } else {
      showPeopleFeedback(`Friend request from ${request.otherUser.display_name} declined.`);
    }
  } catch (error) {
    button.disabled = false;
    showPeopleFeedback(error.message || "Couldn't update the friend request.", true);
  }
}

function showPeopleFeedback(message, isError = false) {
  const feedback = $("#peopleFeedback");
  feedback.textContent = message;
  feedback.classList.toggle("error", isError);
  feedback.hidden = false;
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
      ${avatarMarkup(otherUser || { id: "", display_name: "User" }, "message-avatar")}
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
  $("#introNote").textContent = "Add people to your ChitChat friends to start a conversation.";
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

async function connectRealtime(conversationId, openSequence) {
  if (realtimeDisconnectPromise) await realtimeDisconnectPromise;
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  const topic = `realtime:conversation:${conversationId}`;
  if (conversationChannel?.topic === topic && conversationChannel.joinedOnce) return;
  if (conversationChannel) {
    const previousChannel = conversationChannel;
    conversationChannel = null;
    await supabase.removeChannel(previousChannel);
  }
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  const existingChannel = supabase.getChannels().find((item) => item.topic === topic);
  if (existingChannel) await supabase.removeChannel(existingChannel);
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;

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

async function connectInboxRealtime() {
  if (realtimeDisconnectPromise) await realtimeDisconnectPromise;
  const topic = `realtime:inbox:${currentUser.id}`;
  if (inboxChannel?.topic === topic && inboxChannel.joinedOnce) return;
  if (inboxChannel) {
    const previousChannel = inboxChannel;
    inboxChannel = null;
    await supabase.removeChannel(previousChannel);
  }
  const existingChannel = supabase.getChannels().find((item) => item.topic === topic);
  if (existingChannel) await supabase.removeChannel(existingChannel);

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
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "friend_requests",
      filter: `recipient_id=eq.${currentUser.id}`,
    }, () => {
      void loadFriendRequests().catch((error) => console.error("Could not refresh friend requests.", error));
      void loadConversations().catch((error) => console.error("Could not refresh conversations.", error));
    })
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "friend_requests",
      filter: `sender_id=eq.${currentUser.id}`,
    }, () => {
      void loadFriendRequests().catch((error) => console.error("Could not refresh friend requests.", error));
      void loadConversations().catch((error) => console.error("Could not refresh conversations.", error));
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
  if (activeChatId === conversationId && conversationChannel?.joinedOnce) {
    appShell.classList.add("mobile-chat-open");
    return;
  }
  const openSequence = ++conversationOpenSequence;
  $("#chatFeedback").hidden = true;
  const previousConversation = conversations.find((item) => item.id === activeChatId);
  if (previousConversation && previousConversation.id !== conversationId) {
    previousConversation.otherUser.online = false;
  }
  activeChatId = conversationId;
  activeMessages = [];
  if (conversationChannel) {
    const previousChannel = conversationChannel;
    conversationChannel = null;
    await supabase.removeChannel(previousChannel);
  }
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;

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
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  activeMessages = data || [];
  renderMessages();
  await markConversationRead(conversationId);
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  await connectRealtime(conversationId, openSequence);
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
  const { data: profile, error: profileError } = await supabase
    .from("profiles")
    .select("username, display_name, avatar_path")
    .eq("id", user.id)
    .single();
  if (profileError) throw profileError;
  currentUser = {
    id: user.id,
    email: user.email,
    username: profile.username,
    display_name: profile.display_name,
    bio: user.user_metadata?.bio || "",
    avatar_path: profile.avatar_path,
  };
  authScreen.hidden = true;
  appShell.hidden = false;
  if (accessToken) await supabase.realtime.setAuth(accessToken);
  $("#accountName").textContent = currentUser.display_name;
  $("#accountUsername").textContent = `@${currentUser.username}`;
  setAvatar($("#accountAvatar"), currentUser, "avatar-user profile-avatar-button");
  $("#messageInput").disabled = true;
  $("#sendMessageButton").disabled = true;
  $("#chatFeedback").hidden = true;
  $("#chatSearch").value = "";
  searchResults = [];
  $("#peopleFeedback").hidden = true;

  try {
    await connectInboxRealtime();
    await Promise.all([loadConversations(), loadFriendRequests()]);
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
    friendRequests = [];
    activeChatId = null;
    renderChatList();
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
  if (realtimeDisconnectPromise) return realtimeDisconnectPromise;
  window.clearTimeout(typingTimeout);
  const channels = [conversationChannel, inboxChannel].filter(Boolean);
  conversationChannel = null;
  inboxChannel = null;
  if (!supabase || channels.length === 0) return;
  realtimeDisconnectPromise = Promise.all(channels.map((channel) => supabase.removeChannel(channel)));
  try {
    await realtimeDisconnectPromise;
  } finally {
    realtimeDisconnectPromise = null;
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
$("#settingsButton").addEventListener("click", openProfileSettings);
$("#accountAvatar").addEventListener("click", openProfileSettings);
$("#closeSettingsButton").addEventListener("click", closeProfileSettings);
$("#settingsBackdrop").addEventListener("click", closeProfileSettings);
$("#profileForm").addEventListener("submit", (event) => { void saveProfile(event); });
$("#copyUsernameButton").addEventListener("click", () => { void copyUsername(); });
$("#avatarInput").addEventListener("change", handleAvatarSelection);
$("#changePasswordForm").addEventListener("submit", (event) => { void changePassword(event); });
$("#darkModeToggle").addEventListener("change", (event) => { setDarkMode(event.currentTarget.checked); });
$("#forgotPasswordButton").addEventListener("click", () => { void handleForgotPassword(); });
$("#recoveryBackButton").addEventListener("click", () => { showAuth("login"); });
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
  if (event.key === "Escape" && !$("#settingsModal").hidden) {
    closeProfileSettings();
    return;
  }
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
    if (event === "PASSWORD_RECOVERY") {
      showAuth("recovery", "Enter a new password for your account.");
      return;
    }
    if (session) {
      void supabase.realtime.setAuth(session.access_token);
      if (event !== "INITIAL_SESSION" && !passwordRecoveryMode) {
        window.setTimeout(() => { void startApp(session.user, session.access_token); }, 0);
      }
      return;
    }
    if (event === "SIGNED_OUT") {
      window.setTimeout(() => {
        void disconnectRealtime().catch((error) => console.error("Could not disconnect realtime channels.", error));
        currentUser = null;
        conversations = [];
        friendRequests = [];
        passwordRecoveryMode = false;
        showAuth("login");
      }, 0);
    }
  });
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) throw error;
    if (passwordRecoveryMode) showAuth("recovery", "Enter a new password for your account.");
    else if (data.session) await startApp(data.session.user, data.session.access_token);
    else showAuth("login");
  } catch (error) {
    showAuth("login", error.message || "Couldn't connect to the account service.");
  }
}

void initialize();
