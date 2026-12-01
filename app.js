import { createClient } from "@supabase/supabase-js";
import { filterConversations } from "./conversation-filters.mjs";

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
let blockedUsers = [];
let blockedContacts = [];
let notifications = [];
let activeChatId = null;
let activeMessages = [];
let messageSearchResults = [];
let messageSearchSequence = 0;
let messageSearchTimeout = null;
let conversationChannel = null;
let inboxChannel = null;
let conversationOpenSequence = 0;
let realtimeDisconnectPromise = null;
let typingTimeout = null;
let searchTimeout = null;
let searchSequence = 0;
let replyingToMessage = null;
let editingMessageId = null;
let pendingAttachment = null;
let activeCall = null;
let incomingCall = null;
let callTimeout = null;
let callDurationInterval = null;
let callStartedAt = null;
let presenceHeartbeat = null;
let showingArchived = false;
let chatFilter = "all";
let hasOlderMessages = false;
let loadingOlderMessages = false;
let managingGroupId = null;
const earlyCallCandidates = new Map();
const messagePageSize = 50;
const messageColumns = "id, conversation_id, sender_id, body, created_at, delivered_at, edited_at, reply_to, pinned_at, forwarded_from, is_forwarded, attachment_path, attachment_name, attachment_mime, attachment_size, sender:profiles!messages_sender_id_fkey(id, display_name, username, avatar_path)";
const messageEmojis = ["👍", "❤️", "😂", "😮", "😢", "🎉"];
const allowedAttachmentTypes = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif",
  "video/mp4", "video/webm",
  "audio/mpeg", "audio/mp4", "audio/ogg", "audio/wav", "audio/webm",
  "application/pdf", "text/plain", "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-powerpoint", "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);
let authMode = "login";
let passwordRecoveryMode = false;
let avatarPreviewObjectUrl = null;
let settingsReturnFocus = null;
let forwardingMessageId = null;
let forwardReturnFocus = null;
const usernamePattern = /^[a-z0-9][a-z0-9_]{2,39}$/;

const $ = (selector) => document.querySelector(selector);
const appShell = $(".app-shell");
const authScreen = $("#authScreen");
const chatList = $("#chatList");
const messagesNode = $("#messages");
const messageArea = $("#messageArea");

document.documentElement.dataset.theme = localStorage.getItem("chitchat-theme") === "dark" ? "dark" : "light";

async function getCallIceServers() {
  const iceServers = [{ urls: "stun:stun.l.google.com:19302" }];
  if (config.VITE_TURN_ENABLED !== "true") return iceServers;
  const { data, error } = await supabase.functions.invoke("ice-servers");
  if (error) throw new Error(`Couldn't retrieve secure TURN credentials: ${error.message}`);
  if (!Array.isArray(data?.iceServers) || !data.iceServers.length) {
    throw new Error("The ICE server endpoint returned no TURN servers.");
  }
  return data.iceServers;
}

function showUploadProgress() {
  $("#uploadProgressWrap").hidden = false;
  updateUploadProgress(0, 100);
}

function updateUploadProgress(loaded, total) {
  const progress = $("#uploadProgress");
  const percent = total ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
  progress.value = percent;
  progress.setAttribute("aria-valuetext", `Uploading ${percent}%`);
  $("#uploadProgressLabel").textContent = `Uploading · ${percent}%`;
}

function hideUploadProgress() {
  $("#uploadProgressWrap").hidden = true;
  $("#uploadProgress").value = 0;
}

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

function conversationDraftKey(conversationId) {
  return currentUser && conversationId
    ? `chitchat-draft:${currentUser.id}:${conversationId}`
    : null;
}

function getConversationDraft(conversationId) {
  const key = conversationDraftKey(conversationId);
  return key ? sessionStorage.getItem(key) || "" : "";
}

function saveConversationDraft(conversationId, value) {
  const key = conversationDraftKey(conversationId);
  if (!key) return;
  if (value) sessionStorage.setItem(key, value);
  else sessionStorage.removeItem(key);
}

function chatNameMarkup(user) {
  const detail = user.isGroup
    ? `<span class="chat-group-size">${user.memberCount} members</span>`
    : user.username ? `<span class="chat-handle">@${escapeHtml(user.username)}</span>` : "";
  return `<span class="chat-name"><strong>${escapeHtml(user.display_name)}</strong>${detail}</span>`;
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

function getAvatarUrl(avatarPath, isGroup = false) {
  if (!avatarPath || !supabase) return "";
  return supabase.storage.from(isGroup ? "group-avatars" : "avatars").getPublicUrl(avatarPath).data.publicUrl;
}

function uploadStorageObject(bucket, path, file, onProgress = () => {}) {
  return new Promise(async (resolve, reject) => {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (error) throw error;
      if (!data.session?.access_token) throw new Error("Sign in again before uploading files.");
      const request = new XMLHttpRequest();
      const objectPath = path.split("/").map(encodeURIComponent).join("/");
      request.open("POST", `${supabaseUrl}/storage/v1/object/${bucket}/${objectPath}`);
      request.setRequestHeader("apikey", supabaseKey);
      request.setRequestHeader("Authorization", `Bearer ${data.session.access_token}`);
      request.setRequestHeader("Content-Type", file.type || "application/octet-stream");
      request.setRequestHeader("Cache-Control", "max-age=3600");
      request.setRequestHeader("x-upsert", "false");
      request.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) onProgress(event.loaded, event.total);
      });
      request.addEventListener("load", () => {
        if (request.status >= 200 && request.status < 300) {
          resolve();
          return;
        }
        let response;
        try {
          response = JSON.parse(request.responseText);
        } catch {
          response = null;
        }
        reject(new Error(response?.message || response?.error || `Storage upload failed (${request.status}).`));
      });
      request.addEventListener("error", () => reject(new Error("The file upload failed because of a network error.")));
      request.addEventListener("timeout", () => reject(new Error("The file upload timed out. Please try again.")));
      request.timeout = 120000;
      request.send(file);
    } catch (error) {
      reject(error);
    }
  });
}

function avatarMarkup(user, className) {
  const name = user.display_name || user.name || "User";
  const imageUrl = getAvatarUrl(user.avatar_path, user.isGroup);
  return `<span class="avatar ${className}" style="--avatar-bg:${avatarColor(user.id)}" aria-label="${escapeHtml(name)}">${imageUrl ? `<img src="${escapeHtml(imageUrl)}" alt="" loading="lazy" />` : escapeHtml(getInitials(name))}</span>`;
}

function setAvatar(element, user, className) {
  element.className = `avatar ${className}`;
  element.style.setProperty("--avatar-bg", avatarColor(user.id));
  const name = user.display_name || user.name || "User";
  const imageUrl = getAvatarUrl(user.avatar_path, user.isGroup);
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
  void supabase.from("user_presence")
    .select("show_last_seen")
    .eq("user_id", currentUser.id)
    .maybeSingle()
    .then(({ data, error }) => {
      if (error) throw error;
      if (currentUser) $("#lastSeenToggle").checked = data?.show_last_seen ?? true;
    })
    .catch((error) => {
      console.error("Could not load last-seen settings.", error);
      setSettingsFeedback("#profileFeedback", error.message || "Couldn't load privacy settings.", true);
    });
  const notificationsToggle = $("#browserNotificationsToggle");
  notificationsToggle.disabled = !("Notification" in window) || Notification.permission === "denied";
  notificationsToggle.checked = "Notification" in window
    && Notification.permission === "granted"
    && localStorage.getItem(`chitchat-notifications:${currentUser.id}`) === "enabled";
  $("#messageSoundToggle").checked = localStorage.getItem(`chitchat-message-sound:${currentUser.id}`) === "enabled";
  $("#profileFeedback").textContent = "";
  $("#profileFeedback").classList.remove("error");
  $("#passwordChangeFeedback").textContent = "";
  $("#passwordChangeFeedback").classList.remove("error");
  setAvatar($("#profileAvatarPreview"), currentUser, "settings-avatar");
  void renderBlockedUsers();
  $("#reportReviewSection").hidden = true;
  void supabase.rpc("can_review_reports")
    .then(({ data, error }) => {
      if (error) throw error;
      if (!$("#settingsModal").hidden) $("#reportReviewSection").hidden = !data;
    })
    .catch((error) => console.error("Could not check report-review access.", error));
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

function reportStatusLabel(status) {
  return ({
    open: "Open",
    in_review: "In review",
    resolved: "Resolved",
    dismissed: "Dismissed",
  })[status] || status;
}

async function openReportDashboard() {
  $("#adminReportsModal").hidden = false;
  $("#adminReportsList").replaceChildren();
  $("#adminReportsFeedback").textContent = "Loading reports…";
  $("#adminReportsFeedback").classList.remove("error");
  await loadReportDashboard();
}

async function loadReportDashboard() {
  try {
    const { data, error } = await supabase.rpc("list_user_reports");
    if (error) throw error;
    const list = $("#adminReportsList");
    list.replaceChildren();
    if (!data?.length) {
      $("#adminReportsFeedback").textContent = "No reports to review.";
      return;
    }
    $("#adminReportsFeedback").textContent = `${data.length} report${data.length === 1 ? "" : "s"}`;
    data.forEach((report) => {
      const card = document.createElement("article");
      card.className = "report-card";
      const title = document.createElement("strong");
      title.textContent = `${report.category} · ${reportStatusLabel(report.status)}`;
      const parties = document.createElement("p");
      parties.textContent = `${report.reporter_name} reported ${report.reported_name}`;
      const details = document.createElement("p");
      details.textContent = report.details || "No additional details.";
      const date = document.createElement("time");
      date.dateTime = report.created_at;
      date.textContent = new Date(report.created_at).toLocaleString();
      const controls = document.createElement("div");
      controls.className = "report-controls";
      const status = document.createElement("select");
      status.className = "settings-input";
      status.setAttribute("aria-label", `Status for report ${report.report_id}`);
      ["open", "in_review", "resolved", "dismissed"].forEach((value) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = reportStatusLabel(value);
        option.selected = value === report.status;
        status.append(option);
      });
      const save = document.createElement("button");
      save.type = "button";
      save.className = "settings-utility-button";
      save.textContent = "Save status";
      save.addEventListener("click", async () => {
        save.disabled = true;
        try {
          const { error: updateError } = await supabase.rpc("update_user_report", {
            target_report_id: report.report_id,
            target_status: status.value,
          });
          if (updateError) throw updateError;
          $("#adminReportsFeedback").textContent = "Report status updated.";
          await loadReportDashboard();
        } catch (error) {
          $("#adminReportsFeedback").textContent = error.message || "Couldn't update the report.";
          $("#adminReportsFeedback").classList.add("error");
        } finally {
          save.disabled = false;
        }
      });
      controls.append(status, save);
      card.append(title, parties, details, date, controls);
      list.append(card);
    });
  } catch (error) {
    console.error("Could not load the report dashboard.", error);
    $("#adminReportsFeedback").textContent = error.message || "Couldn't load the report dashboard.";
    $("#adminReportsFeedback").classList.add("error");
  }
}

function closeReportDashboard() {
  $("#adminReportsModal").hidden = true;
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
      showUploadProgress();
      await uploadStorageObject("avatars", uploadedAvatarPath, file, updateUploadProgress);
    }

    const updates = { display_name: name, username, bio };
    if (uploadedAvatarPath) updates.avatar_path = uploadedAvatarPath;
    const { data, error } = await supabase
      .from("profiles")
      .update(updates)
      .eq("id", currentUser.id)
      .select("username, display_name, avatar_path, bio")
      .single();
    if (error) throw error;
    profileSaved = true;
    currentUser = {
      ...currentUser,
      display_name: data.display_name,
      username: data.username,
      avatar_path: data.avatar_path || null,
      bio: data.bio || "",
    };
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
    setSettingsFeedback("#profileFeedback", "Profile updated.");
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
    hideUploadProgress();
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
      isGroup: row.is_group,
      memberCount: Number(row.group_member_count || 0),
    },
    lastMessage: row.last_message || "",
    lastMessageAt: row.last_message_at,
    unread: Number(row.unread_count || 0),
    isPinned: row.is_pinned,
    isArchived: row.is_archived,
    isMuted: row.is_muted,
    otherLastReadAt: row.other_last_read_at,
    myLastReadAt: row.my_last_read_at,
    isGroup: row.is_group,
  })).filter((conversation) => conversation.isGroup || !blockedContacts.includes(conversation.otherUser.id));
  renderChatList();
}

async function loadBlockedUsers() {
  const { data, error } = await supabase
    .from("user_blocks")
    .select("blocker_id, blocked_id")
    .or(`blocker_id.eq.${currentUser.id},blocked_id.eq.${currentUser.id}`);
  if (error) throw error;
  blockedUsers = (data || [])
    .filter((row) => row.blocker_id === currentUser.id)
    .map((row) => row.blocked_id);
  blockedContacts = (data || []).map((row) => (
    row.blocker_id === currentUser.id ? row.blocked_id : row.blocker_id
  ));
}

async function renderBlockedUsers() {
  const list = $("#blockedUsersList");
  if (!list || !currentUser) return;
  list.replaceChildren();
  if (!blockedUsers.length) {
    list.innerHTML = '<p class="settings-hint">You have not blocked anyone.</p>';
    return;
  }
  const { data, error } = await supabase
    .from("profiles")
    .select("id, display_name, username")
    .in("id", blockedUsers);
  if (error) {
    setSettingsFeedback("#profileFeedback", error.message || "Couldn't load blocked accounts.", true);
    return;
  }
  (data || []).forEach((profile) => {
    const row = document.createElement("div");
    row.className = "blocked-user-row";
    row.innerHTML = `<span><strong>${escapeHtml(profile.display_name)}</strong><small>@${escapeHtml(profile.username)}</small></span><button class="settings-utility-button" type="button" data-unblock-user="${escapeHtml(profile.id)}">Unblock</button>`;
    row.querySelector("[data-unblock-user]").addEventListener("click", () => { void unblockUser(profile); });
    list.appendChild(row);
  });
}

async function loadNotifications() {
  const { data, error } = await supabase
    .from("notifications")
    .select("id, conversation_id, actor_id, actor_name, body, read_at, created_at")
    .order("created_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  notifications = data || [];
  renderNotifications();
}

function renderNotifications() {
  const unreadCount = notifications.filter((notification) => !notification.read_at).length;
  const badge = $("#notificationBadge");
  badge.hidden = unreadCount === 0;
  badge.textContent = unreadCount > 9 ? "9+" : String(unreadCount);
  const list = $("#notificationList");
  list.replaceChildren();
  if (!notifications.length) {
    const empty = document.createElement("p");
    empty.className = "notification-empty";
    empty.textContent = "You are all caught up.";
    list.append(empty);
    return;
  }
  notifications.forEach((notification) => {
    const conversation = conversations.find((item) => item.id === notification.conversation_id);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `notification-item${notification.read_at ? "" : " unread"}`;
    button.dataset.notificationId = notification.id;
    const title = document.createElement("strong");
    title.textContent = notification.actor_name || conversation?.otherUser.display_name || "New message";
    const body = document.createElement("span");
    body.textContent = notification.body || "Sent an attachment";
    const time = document.createElement("time");
    time.dateTime = notification.created_at;
    time.textContent = formatTime(notification.created_at);
    button.append(title, body, time);
    button.addEventListener("click", () => { void openNotification(notification); });
    list.append(button);
  });
}

async function markNotificationsRead(conversationId = null, notificationId = null) {
  if (!currentUser) return;
  let query = supabase.from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("recipient_id", currentUser.id)
    .is("read_at", null);
  if (conversationId) query = query.eq("conversation_id", conversationId);
  if (notificationId) query = query.eq("id", notificationId);
  const { data, error } = await query.select("id, read_at");
  if (error) {
    console.error("Could not mark notifications as read.", error);
    $("#notificationsFeedback").textContent = error.message || "Couldn't mark notifications as read.";
    $("#notificationsFeedback").classList.add("error");
    return;
  }
  const updated = new Map((data || []).map((notification) => [notification.id, notification.read_at]));
  notifications = notifications.map((notification) => (
    updated.has(notification.id) ? { ...notification, read_at: updated.get(notification.id) } : notification
  ));
  renderNotifications();
  $("#notificationsFeedback").textContent = data?.length ? "Notifications marked as read." : "No unread notifications.";
  $("#notificationsFeedback").classList.remove("error");
}

async function openNotification(notification) {
  await markNotificationsRead(null, notification.id);
  $("#notificationsModal").hidden = true;
  if (!conversations.some((item) => item.id === notification.conversation_id)) {
    try {
      await loadConversations();
    } catch (error) {
      console.error("Could not open the notification conversation.", error);
      showPeopleFeedback(error.message || "Couldn't load that conversation.", true);
      return;
    }
  }
  if (conversations.some((item) => item.id === notification.conversation_id)) {
    await openConversation(notification.conversation_id);
  }
}

function openNotifications() {
  $("#notificationsFeedback").textContent = "";
  $("#notificationsFeedback").classList.remove("error");
  $("#notificationsModal").hidden = false;
  void loadNotifications().catch((error) => {
    console.error("Could not load notifications.", error);
    $("#notificationsFeedback").textContent = error.message || "Couldn't load notifications.";
    $("#notificationsFeedback").classList.add("error");
  });
}

function closeNotifications() {
  $("#notificationsModal").hidden = true;
}

async function unblockUser(profile) {
  const { error } = await supabase.rpc("unblock_user", { target_user_id: profile.id });
  if (error) {
    setSettingsFeedback("#profileFeedback", error.message || "Couldn't unblock this account.", true);
    return;
  }
  blockedUsers = blockedUsers.filter((id) => id !== profile.id);
  await Promise.all([renderBlockedUsers(), loadConversations()]);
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
  const existing = filterConversations(conversations, {
    archived: showingArchived,
    category: chatFilter,
    query: filter,
  });
  const results = !showingArchived && chatFilter === "all" && filter.length >= 2
    ? searchResults.filter((profile) => !conversations.some((conversation) => conversation.otherUser.id === profile.id))
    : [];
  const visibleFriendRequests = friendRequests.length > 0 && !showingArchived && chatFilter === "all";
  const unreadTotal = conversations
    .filter((conversation) => !conversation.isArchived)
    .reduce((total, conversation) => total + conversation.unread, 0);
  const archivedCount = conversations.filter((conversation) => conversation.isArchived).length;
  const folderConversations = conversations.filter((conversation) => conversation.isArchived === showingArchived);
  const filterCounts = {
    all: folderConversations.length,
    unread: folderConversations.filter((conversation) => conversation.unread > 0).length,
    groups: folderConversations.filter((conversation) => conversation.isGroup).length,
    pinned: folderConversations.filter((conversation) => conversation.isPinned).length,
  };
  document.querySelectorAll("[data-chat-filter]").forEach((button) => {
    const category = button.dataset.chatFilter;
    const selected = category === chatFilter;
    button.classList.toggle("active", selected);
    button.setAttribute("aria-pressed", String(selected));
    button.querySelector(".chat-filter-count").textContent = filterCounts[category];
  });
  $("#inboxCount").textContent = unreadTotal;
  $("#inboxCount").hidden = showingArchived || unreadTotal === 0;
  $("#markReadButton").hidden = showingArchived || unreadTotal === 0;
  $("#archivedToggle").textContent = showingArchived ? "Back to inbox" : `Archived${archivedCount ? ` (${archivedCount})` : ""}`;
  $("#archivedToggle").setAttribute("aria-pressed", String(showingArchived));
  $("#navInbox").classList.toggle("active", !showingArchived);
  $("#navArchived").classList.toggle("active", showingArchived);
  $("#navArchived").setAttribute("aria-pressed", String(showingArchived));
  $(".section-heading h1").childNodes[0].textContent = showingArchived ? "Archived " : "Inbox ";
  chatList.innerHTML = "";

  if (visibleFriendRequests) {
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
    const shell = document.createElement("div");
    shell.className = "chat-row-shell";
    shell.setAttribute("role", "listitem");
    const button = document.createElement("button");
    const user = conversation.otherUser;
    button.type = "button";
    button.className = `chat-row${conversation.id === activeChatId ? " active" : ""}`;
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
    const menu = document.createElement("details");
    menu.className = "chat-row-menu";
    menu.innerHTML = `
      <summary aria-label="Conversation options for ${escapeHtml(user.display_name)}" title="Conversation options">•••</summary>
      <div class="chat-row-menu-items">
        <button type="button" data-conversation-action="isPinned">${conversation.isPinned ? "Unpin chat" : "Pin chat"}</button>
        ${conversation.lastMessageAt && conversation.unread === 0 ? '<button type="button" data-conversation-action="markUnread">Mark as unread</button>' : ""}
        <button type="button" data-conversation-action="isArchived">${conversation.isArchived ? "Move to inbox" : "Archive chat"}</button>
        <button type="button" data-conversation-action="isMuted">${conversation.isMuted ? "Unmute chat" : "Mute notifications"}</button>
        ${conversation.isGroup ? '<button type="button" data-conversation-action="manageGroup">Manage group</button><button type="button" data-conversation-action="leaveGroup">Leave group</button>' : ""}
      </div>`;
    menu.addEventListener("click", (event) => {
      const actionButton = event.target.closest("button[data-conversation-action]");
      if (!actionButton) return;
      event.preventDefault();
      menu.open = false;
      if (actionButton.dataset.conversationAction === "manageGroup") {
        void openGroupManager(conversation);
        return;
      }
      void updateConversationPreference(conversation, actionButton.dataset.conversationAction).catch((error) => {
        console.error("Could not update this conversation.", error);
        showPeopleFeedback(error.message || "Couldn't update this conversation.", true);
      });
    });
    shell.append(button, menu);
    chatList.appendChild(shell);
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

  if (!existing.length && !results.length && !visibleFriendRequests) {
    const message = filter
      ? showingArchived
        ? "No archived conversations match your search."
        : chatFilter === "all"
          ? "No people or chats found. Try their @username or display name."
          : `No ${chatFilter} conversations match your search.`
      : showingArchived
        ? "No archived conversations. Use a conversation menu to archive a chat."
        : chatFilter === "unread"
          ? "No unread conversations. You’re all caught up."
          : chatFilter === "groups"
            ? "No group conversations yet. Create a group to get started."
            : chatFilter === "pinned"
              ? "No pinned conversations. Pin a chat from its options menu."
              : "No conversations yet. Choose Add people to find someone.";
    chatList.innerHTML = `<div class="empty-search">${escapeHtml(message)}</div>`;
  }
}

async function updateConversationPreference(conversation, preference) {
  if (preference === "markUnread") {
    const { error } = await supabase
      .from("conversation_participants")
      .update({ is_manually_unread: true })
      .eq("conversation_id", conversation.id)
      .eq("user_id", currentUser.id);
    if (error) {
      showPeopleFeedback(error.message || "Couldn't mark this conversation as unread.", true);
      return;
    }
    try {
      await loadConversations();
    } catch (loadError) {
      console.error("Conversation marked unread, but the inbox could not be refreshed.", loadError);
      showPeopleFeedback("Conversation marked unread, but the inbox could not be refreshed.", true);
      return;
    }
    showPeopleFeedback(`"${conversation.otherUser.display_name}" marked as unread.`);
    return;
  }
  if (preference === "leaveGroup" && conversation.isGroup) {
    if (!window.confirm(`Leave "${conversation.otherUser.display_name}"?`)) return;
    const { error } = await supabase.rpc("leave_group_conversation", {
      target_conversation_id: conversation.id,
    });
    if (error) {
      showPeopleFeedback(error.message || "Couldn't leave this group.", true);
      return;
    }
    if (activeChatId === conversation.id) {
      conversationOpenSequence += 1;
      if (conversationChannel) await supabase.removeChannel(conversationChannel);
      conversationChannel = null;
      activeChatId = null;
      renderEmptyConversation();
    }
    await loadConversations();
    showPeopleFeedback(`You left "${conversation.otherUser.display_name}".`);
    return;
  }
  if (!["isPinned", "isArchived", "isMuted"].includes(preference)) return;
  const column = {
    isPinned: "is_pinned",
    isArchived: "is_archived",
    isMuted: "is_muted",
  }[preference];
  const { data, error } = await supabase
    .from("conversation_participants")
    .update({ [column]: !conversation[preference] })
    .eq("conversation_id", conversation.id)
    .eq("user_id", currentUser.id)
    .select(column)
    .single();
  if (error) {
    showPeopleFeedback(error.message || "Couldn't update this conversation.", true);
    return;
  }
  conversation[preference] = data[column];
  renderChatList();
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
    searchResults = (data || []).filter((profile) => !blockedContacts.includes(profile.id));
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

async function updateBrowserNotifications(event) {
  const toggle = event.currentTarget;
  const storageKey = `chitchat-notifications:${currentUser.id}`;
  if (!("Notification" in window)) {
    toggle.checked = false;
    setSettingsFeedback("#profileFeedback", "This browser does not support desktop notifications.", true);
    return;
  }
  try {
    if (toggle.checked && Notification.permission !== "granted") {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        toggle.checked = false;
        localStorage.removeItem(storageKey);
        setSettingsFeedback("#profileFeedback", "Browser notification permission was not granted.", true);
        return;
      }
    }
    if (toggle.checked) localStorage.setItem(storageKey, "enabled");
    else localStorage.removeItem(storageKey);
    setSettingsFeedback(
      "#profileFeedback",
      toggle.checked ? "Desktop message notifications enabled." : "Desktop message notifications disabled.",
    );
  } catch (error) {
    toggle.checked = false;
    setSettingsFeedback("#profileFeedback", error.message || "Couldn't update notification settings.", true);
  }
}

function notifyIncomingMessage(message) {
  if (
    !message
    || !currentUser
    || message.sender_id === currentUser.id
  ) return;
  const conversation = conversations.find((item) => item.id === message.conversation_id);
  if (conversation?.isMuted) return;
  if (
    !document.hidden
    && message.conversation_id !== activeChatId
    && localStorage.getItem(`chitchat-message-sound:${currentUser.id}`) === "enabled"
  ) {
    try {
      const audio = new AudioContext();
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = 740;
      gain.gain.setValueAtTime(0.06, audio.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.13);
      oscillator.connect(gain).connect(audio.destination);
      oscillator.start();
      oscillator.stop(audio.currentTime + 0.13);
      oscillator.onended = () => { void audio.close(); };
    } catch (error) {
      console.warn("Could not play the message notification sound.", error);
    }
  }
  if (
    message.conversation_id === activeChatId
    || !document.hidden
    || !("Notification" in window)
    || Notification.permission !== "granted"
    || localStorage.getItem(`chitchat-notifications:${currentUser.id}`) !== "enabled"
  ) return;
  let notification;
  try {
    notification = new Notification(conversation?.otherUser.display_name || "New ChitChat message", {
      body: message.body || "Sent an attachment",
      icon: "/favicon.svg",
      tag: `chitchat-${message.conversation_id}`,
    });
  } catch (error) {
    console.warn("Could not display a browser notification.", error);
    return;
  }
  notification.onclick = () => {
    window.focus();
    void loadConversations()
      .then(() => {
        if (conversations.some((item) => item.id === message.conversation_id)) {
          return openConversation(message.conversation_id);
        }
        return undefined;
      })
      .then(() => appShell.classList.add("mobile-chat-open"))
      .catch((error) => console.error("Could not open the notified conversation.", error));
  };
}

function notifyIncomingCall(call, user) {
  if (
    !document.hidden
    || !("Notification" in window)
    || Notification.permission !== "granted"
    || localStorage.getItem(`chitchat-notifications:${currentUser.id}`) !== "enabled"
  ) return;
  try {
    const notification = new Notification(`Incoming ${call.kind} call`, {
      body: `${user.display_name} is calling you.`,
      icon: "/favicon.svg",
      tag: `chitchat-call-${call.id}`,
      requireInteraction: true,
    });
    notification.onclick = () => {
      window.focus();
      appShell.classList.add("mobile-chat-open");
      $("#callOverlay").hidden = false;
    };
  } catch (error) {
    console.warn("Could not display the incoming call notification.", error);
  }
}

function renderAttachmentMarkup(message) {
  const name = escapeHtml(message.attachment_name || "Attachment");
  if (!message.attachment_url) {
    return `<div class="message-attachment unavailable">${name} · unavailable</div>`;
  }
  const url = escapeHtml(message.attachment_url);
  if (message.attachment_mime?.startsWith("image/")) {
    return `<a class="message-attachment image-attachment" href="${url}" target="_blank" rel="noopener noreferrer"><img src="${url}" alt="${name}" loading="lazy" /></a>`;
  }
  if (message.attachment_mime?.startsWith("video/")) {
    return `<video class="message-attachment media-attachment" controls preload="metadata" src="${url}">${name}</video>`;
  }
  if (message.attachment_mime?.startsWith("audio/")) {
    return `<audio class="message-attachment audio-attachment" controls preload="metadata" src="${url}">${name}</audio>`;
  }
  return `<a class="message-attachment file-attachment" href="${url}" target="_blank" rel="noopener noreferrer" download="${name}"><span aria-hidden="true">↓</span><span>${name}</span></a>`;
}

function renderMessageReactions(message) {
  const totals = new Map();
  (message.reactions || []).forEach((reaction) => {
    const total = totals.get(reaction.emoji) || { count: 0, mine: false };
    total.count += 1;
    total.mine ||= reaction.user_id === currentUser.id;
    totals.set(reaction.emoji, total);
  });
  if (!totals.size) return "";
  return `<div class="reaction-list">${Array.from(totals, ([emoji, total]) => `
    <button type="button" class="reaction-pill${total.mine ? " mine" : ""}" data-message-action="react" data-message-id="${escapeHtml(message.id)}" data-emoji="${escapeHtml(emoji)}" aria-label="${escapeHtml(emoji)} reaction, ${total.count}">${escapeHtml(emoji)} <span>${total.count}</span></button>`).join("")}</div>`;
}

async function hydrateMessage(message) {
  if (!message.attachment_path) return { ...message, attachment_url: null };
  const { data, error } = await supabase.storage
    .from("chat-attachments")
    .createSignedUrl(message.attachment_path, 3600);
  if (error) {
    console.error("Could not create an attachment link.", error);
    return { ...message, attachment_url: null };
  }
  return { ...message, attachment_url: data.signedUrl };
}

async function hydrateMessages(messages) {
  const paths = messages.filter((message) => message.attachment_path).map((message) => message.attachment_path);
  if (!paths.length) return messages.map((message) => ({ ...message, attachment_url: null }));
  const { data, error } = await supabase.storage
    .from("chat-attachments")
    .createSignedUrls(paths, 3600);
  if (error) {
    console.error("Could not create conversation attachment links.", error);
    return messages.map((message) => ({ ...message, attachment_url: null }));
  }
  const urls = new Map((data || []).map((item) => [item.path, item.signedUrl]));
  return messages.map((message) => ({
    ...message,
    attachment_url: message.attachment_path ? urls.get(message.attachment_path) || null : null,
  }));
}

async function loadMessageReactions() {
  const messageIds = activeMessages.map((message) => message.id);
  if (!messageIds.length) return;
  const reactions = [];
  for (let offset = 0; offset < messageIds.length; offset += 100) {
    const { data, error } = await supabase
      .from("message_reactions")
      .select("id, message_id, user_id, emoji")
      .in("message_id", messageIds.slice(offset, offset + 100));
    if (error) throw error;
    reactions.push(...(data || []));
  }
  const reactionsByMessage = new Map();
  reactions.forEach((reaction) => {
    const items = reactionsByMessage.get(reaction.message_id) || [];
    items.push(reaction);
    reactionsByMessage.set(reaction.message_id, items);
  });
  activeMessages = activeMessages.map((message) => ({
    ...message,
    reactions: reactionsByMessage.get(message.id) || [],
  }));
}

function renderMessages({ scrollToBottom = true } = {}) {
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
    const conversation = conversations.find((item) => item.id === activeChatId);
    const otherUser = message.sender || conversation?.otherUser;
    const seen = mine
      && conversation?.otherLastReadAt
      && new Date(conversation.otherLastReadAt) >= new Date(message.created_at);
    const delivered = mine && Boolean(message.delivered_at);
    const reply = activeMessages.find((item) => item.id === message.reply_to);
    const row = document.createElement("div");
    row.className = `message-row${mine ? " mine" : ""}${message.pinned_at ? " pinned" : ""}`;
    row.dataset.messageId = message.id;
    const messageFlags = [
      message.pinned_at ? '<span class="message-flag pinned-flag">Pinned</span>' : "",
      message.is_forwarded ? '<span class="message-flag forwarded-flag">Forwarded</span>' : "",
    ].filter(Boolean).join("");
    const replyMarkup = message.reply_to
      ? `<div class="reply-preview"><strong>${escapeHtml(reply?.sender_id === currentUser.id ? "You" : reply?.sender?.display_name || otherUser?.display_name || "Message")}</strong><span>${escapeHtml(reply?.body || reply?.attachment_name || "Replied message")}</span></div>`
      : "";
    const bodyMarkup = message.body
      ? `<div class="message-bubble">${replyMarkup}${escapeHtml(message.body)}</div>`
      : "";
    const contentMarkup = editingMessageId === message.id
      ? `<div class="message-edit"><textarea maxlength="2000" aria-label="Edit message">${escapeHtml(message.body)}</textarea><div><button type="button" data-message-action="save-edit">Save</button><button type="button" data-message-action="cancel-edit">Cancel</button></div></div>`
      : `${bodyMarkup}${message.attachment_path ? renderAttachmentMarkup(message) : ""}`;
    const actionsMarkup = editingMessageId === message.id ? "" : `
      <div class="message-actions">
        <button type="button" data-message-action="reply">Reply</button>
        <button type="button" data-message-action="forward">Forward</button>
        <button type="button" data-message-action="pin">${message.pinned_at ? "Unpin" : "Pin"}</button>
        ${messageEmojis.slice(0, 4).map((emoji) => `<button type="button" data-message-action="react" data-emoji="${emoji}" aria-label="React ${emoji}">${emoji}</button>`).join("")}
        ${mine ? '<button type="button" data-message-action="edit">Edit</button><button type="button" data-message-action="delete">Delete</button>' : ""}
      </div>`;
    row.innerHTML = `
      ${avatarMarkup(otherUser || { id: "", display_name: "User" }, "message-avatar")}
      <div class="message-content">
        ${messageFlags ? `<div class="message-flags">${messageFlags}</div>` : ""}
        ${contentMarkup}
        ${actionsMarkup}
        ${renderMessageReactions(message)}
        ${conversation?.isGroup && !mine ? `<span class="group-sender-name">${escapeHtml(message.sender?.display_name || "Member")}</span>` : ""}
        <div class="message-meta"><time datetime="${escapeHtml(message.created_at)}">${escapeHtml(formatTime(message.created_at))}</time>${message.edited_at ? "<span>edited</span>" : ""}${mine ? `<span class="message-status${seen ? " seen" : delivered ? " delivered" : ""}" aria-label="${seen ? "Seen" : delivered ? "Delivered" : "Sent"}">${seen || delivered ? "✓✓" : "✓"}</span>` : ""}</div>
      </div>`;
    row.style.animationDelay = `${Math.min(index, 6) * 18}ms`;
    messagesNode.appendChild(row);
  });
  applyMessageSearch();
  $("#conversationIntro").hidden = activeMessages.length > 0;
  $("#loadOlderButton").hidden = !hasOlderMessages;
  if (scrollToBottom) requestAnimationFrame(() => { messageArea.scrollTop = messageArea.scrollHeight; });
}

function applyMessageSearch() {
  const query = $("#messageSearchInput").value.trim();
  const rows = [...messagesNode.querySelectorAll(".message-row")];
  const resultIds = new Set(messageSearchResults.map((message) => message.id));
  let visibleMatches = 0;
  rows.forEach((row) => {
    const matched = query.length < 2 || resultIds.has(row.dataset.messageId);
    row.hidden = !matched;
    if (matched) visibleMatches += 1;
  });
  $("#messageSearchInput").setAttribute(
    "aria-description",
    query.length >= 2 ? `${messageSearchResults.length} matching messages in this conversation` : "Search the complete conversation history",
  );
  $("#messageSearchCount").textContent = query.length >= 2
    ? `${messageSearchResults.length} found`
    : query ? "Type at least 2 characters" : "";
  $("#messageSearchResults").hidden = query.length < 2;
  if (query.length >= 2) renderMessageSearchResults();
  else $("#messageSearchResults").replaceChildren();
}

function renderMessageSearchResults() {
  const container = $("#messageSearchResults");
  container.replaceChildren();
  if (!messageSearchResults.length) {
    const empty = document.createElement("p");
    empty.className = "search-result-empty";
    empty.textContent = "No matching messages in this conversation.";
    container.appendChild(empty);
    return;
  }
  messageSearchResults.forEach((message) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "message-search-result";
    button.dataset.searchMessageId = message.id;
    const heading = document.createElement("span");
    heading.className = "message-search-result-heading";
    const sender = document.createElement("strong");
    sender.textContent = message.sender?.display_name || (message.sender_id === currentUser.id ? "You" : "Member");
    const time = document.createElement("time");
    time.dateTime = message.created_at;
    time.textContent = formatTime(message.created_at);
    heading.append(sender, time);
    const preview = document.createElement("span");
    preview.className = "message-search-result-preview";
    preview.textContent = message.body || message.attachment_name || "Attachment";
    button.append(heading, preview);
    button.addEventListener("click", () => { void jumpToSearchResult(message.id); });
    container.appendChild(button);
  });
}

async function searchFullHistory(query) {
  const normalizedQuery = query.trim();
  const sequence = ++messageSearchSequence;
  if (normalizedQuery.length < 2 || !activeChatId) {
    messageSearchResults = [];
    applyMessageSearch();
    return;
  }
  const conversationId = activeChatId;
  $("#messageSearchCount").textContent = "Searching…";
  try {
    const { data, error } = await supabase.rpc("search_messages", {
      target_conversation_id: conversationId,
      search_term: normalizedQuery,
      result_limit: 100,
    });
    if (error) throw error;
    if (sequence !== messageSearchSequence || activeChatId !== conversationId) return;
    const hydrated = await hydrateMessages(data || []);
    const senderIds = [...new Set(hydrated.map((message) => message.sender_id).filter(Boolean))];
    if (senderIds.length) {
      const { data: senders, error: senderError } = await supabase
        .from("profiles")
        .select("id, display_name, username, avatar_path")
        .in("id", senderIds);
      if (senderError) throw senderError;
      const sendersById = new Map((senders || []).map((sender) => [sender.id, sender]));
      messageSearchResults = hydrated.map((message) => ({
        ...message,
        sender: sendersById.get(message.sender_id) || null,
      }));
    } else {
      messageSearchResults = hydrated;
    }
    if (sequence === messageSearchSequence) applyMessageSearch();
  } catch (error) {
    if (sequence !== messageSearchSequence) return;
    console.error("Could not search conversation history.", error);
    messageSearchResults = [];
    applyMessageSearch();
    showChatFeedback(error.message || "Couldn't search the full conversation history.");
  }
}

async function jumpToSearchResult(messageId) {
  const conversationId = activeChatId;
  const button = $("#messageSearchResults").querySelector(`[data-search-message-id="${CSS.escape(messageId)}"]`);
  if (button) button.disabled = true;
  try {
    while (
      activeChatId === conversationId
      && !activeMessages.some((message) => message.id === messageId)
      && hasOlderMessages
    ) {
      const loaded = await loadOlderMessages();
      if (!loaded) break;
    }
    if (activeChatId !== conversationId) return;
    const row = messagesNode.querySelector(`[data-message-id="${CSS.escape(messageId)}"]`);
    if (!row) {
      showChatFeedback("This message could not be loaded. Try searching again.");
      return;
    }
    row.scrollIntoView({ behavior: "smooth", block: "center" });
    row.classList.add("search-result-highlight");
    window.setTimeout(() => row.classList.remove("search-result-highlight"), 1800);
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

function updateReplyBanner() {
  const banner = $("#replyBanner");
  if (!replyingToMessage) {
    banner.hidden = true;
    $("#replyLabel").textContent = "";
    return;
  }
  const recipient = conversations.find((item) => item.id === activeChatId)?.otherUser;
  const sender = replyingToMessage.sender_id === currentUser.id ? "yourself" : recipient?.display_name || "message";
  $("#replyLabel").textContent = `Replying to ${sender}: ${replyingToMessage.body || replyingToMessage.attachment_name || "attachment"}`;
  banner.hidden = false;
}

function openForwardDialog(message) {
  forwardingMessageId = message.id;
  forwardReturnFocus = document.activeElement;
  const select = $("#forwardConversationSelect");
  select.replaceChildren();
  conversations.forEach((conversation) => {
    const option = document.createElement("option");
    option.value = conversation.id;
    option.textContent = conversation.isGroup
      ? `${conversation.otherUser.display_name} · Group`
      : conversation.otherUser.display_name;
    select.appendChild(option);
  });
  select.value = activeChatId;
  $("#forwardMessagePreview").textContent = message.body || `Attachment: ${message.attachment_name || "file"}`;
  $("#forwardFeedback").textContent = "";
  $("#forwardFeedback").classList.remove("error");
  $("#forwardModal").hidden = false;
  select.focus();
}

function closeForwardDialog() {
  $("#forwardModal").hidden = true;
  forwardingMessageId = null;
  if (forwardReturnFocus?.isConnected) forwardReturnFocus.focus();
  forwardReturnFocus = null;
}

async function forwardMessage(event) {
  event.preventDefault();
  const message = activeMessages.find((item) => item.id === forwardingMessageId);
  const destination = conversations.find((item) => item.id === $("#forwardConversationSelect").value);
  if (!message || !destination) {
    $("#forwardFeedback").textContent = "Choose a conversation and try again.";
    $("#forwardFeedback").classList.add("error");
    return;
  }
  const button = $("#forwardSubmit");
  button.disabled = true;
  let uploadedPath = null;
  let sent = false;
  try {
    let attachment = {};
    if (message.attachment_path) {
      const { data: fileData, error: downloadError } = await supabase.storage
        .from("chat-attachments")
        .download(message.attachment_path);
      if (downloadError) throw downloadError;
      const file = new File([fileData], message.attachment_name, { type: message.attachment_mime });
      if (!allowedAttachmentTypes.has(file.type) || file.size > 25 * 1024 * 1024) {
        throw new Error("This attachment cannot be forwarded because it is not supported or exceeds 25 MB.");
      }
      const extension = file.name.split(".").pop().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
      uploadedPath = `${destination.id}/${currentUser.id}/${crypto.randomUUID()}${extension ? `.${extension}` : ""}`;
      showUploadProgress();
      await uploadStorageObject("chat-attachments", uploadedPath, file, updateUploadProgress);
      attachment = {
        attachment_path: uploadedPath,
        attachment_name: file.name.slice(0, 255),
        attachment_mime: file.type,
        attachment_size: file.size,
      };
    }

    const { data, error } = await supabase
      .from("messages")
      .insert({
        conversation_id: destination.id,
        sender_id: currentUser.id,
        body: message.body,
        forwarded_from: message.id,
        ...attachment,
      })
      .select(messageColumns)
      .single();
    if (error) throw error;
    sent = true;
    uploadedPath = null;

    if (activeChatId === destination.id && !activeMessages.some((item) => item.id === data.id)) {
      activeMessages.push({ ...(await hydrateMessage(data)), reactions: [] });
      renderMessages();
    }
    await loadConversations();
    closeForwardDialog();
  } catch (error) {
    if (!sent && uploadedPath) {
      const { error: cleanupError } = await supabase.storage.from("chat-attachments").remove([uploadedPath]);
      if (cleanupError) console.error("Could not clean up an incomplete forwarded attachment.", cleanupError);
    }
    if (sent) {
      console.error("Message forwarded, but the conversation view could not be refreshed.", error);
      closeForwardDialog();
      showChatFeedback("Message forwarded, but the conversation view could not be refreshed.");
    } else {
      console.error("Could not forward the message.", error);
      $("#forwardFeedback").textContent = error.message || "Couldn't forward this message.";
      $("#forwardFeedback").classList.add("error");
    }
  } finally {
    hideUploadProgress();
    button.disabled = false;
  }
}

function updateAttachmentPreview() {
  $("#attachmentPreview").hidden = !pendingAttachment;
  $("#attachmentPreviewName").textContent = pendingAttachment
    ? `${pendingAttachment.name} · ${(pendingAttachment.size / 1024 / 1024).toFixed(1)} MB`
    : "";
}

function showChatFeedback(message, isError = true) {
  const feedback = $("#chatFeedback");
  feedback.textContent = message;
  feedback.classList.toggle("success", !isError);
  feedback.hidden = false;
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
  $("#attachmentButton").disabled = true;
  $("#emojiButton").disabled = true;
  $("#voiceCallButton").disabled = true;
  $("#videoCallButton").disabled = true;
  $("#messageSearchButton").disabled = true;
  $("#conversationOptionsButton").disabled = true;
  renderMessages();
}

function openGroupCreator() {
  const friends = conversations.filter((conversation) => !conversation.isGroup);
  const list = $("#groupFriendsList");
  list.replaceChildren();
  $("#groupFeedback").textContent = "";
  $("#groupFeedback").classList.remove("error");
  $("#groupNameInput").value = "";
  if (!friends.length) {
    list.innerHTML = '<p class="empty-search">Add and accept friend requests before creating a group.</p>';
  } else {
    friends.forEach((conversation) => {
      const friend = conversation.otherUser;
      const label = document.createElement("label");
      label.className = "group-friend-option";
      label.innerHTML = `
        <input type="checkbox" name="groupMember" value="${escapeHtml(friend.id)}" />
        ${avatarMarkup(friend, "chat-avatar")}
        <span class="group-friend-copy"><strong>${escapeHtml(friend.display_name)}</strong><span>@${escapeHtml(friend.username || "")}</span></span>`;
      list.appendChild(label);
    });
  }
  $("#groupModal").hidden = false;
  $("#groupNameInput").focus();
}

function closeGroupCreator() {
  $("#groupModal").hidden = true;
  $("#groupForm").reset();
}

async function openGroupManager(conversation) {
  managingGroupId = conversation.id;
  const feedback = $("#groupManageFeedback");
  feedback.textContent = "";
  feedback.classList.remove("error");
  $("#groupManageTitle").textContent = conversation.otherUser.display_name;
  $("#groupRenameInput").value = conversation.otherUser.display_name;
  $("#groupManageModal").hidden = false;
  try {
    const { data: members, error } = await supabase.rpc("list_group_members", {
      target_conversation_id: conversation.id,
    });
    if (error) throw error;
    const currentMember = (members || []).find((member) => member.user_id === currentUser.id);
    const isAdmin = Boolean(currentMember?.is_admin);
    const memberList = $("#groupMembersList");
    memberList.replaceChildren();
    (members || []).forEach((member) => {
      const row = document.createElement("div");
      row.className = "group-member-row";
      const memberProfile = {
        id: member.user_id,
        display_name: member.display_name,
        avatar_path: member.avatar_path,
      };
      row.innerHTML = `${avatarMarkup(memberProfile, "chat-avatar")}<span class="group-friend-copy"><strong>${escapeHtml(member.display_name)}</strong><span>${member.is_admin ? "Admin" : `@${escapeHtml(member.username)}`}</span></span>${isAdmin && member.user_id !== currentUser.id ? `<button type="button" class="settings-utility-button" data-remove-group-member="${escapeHtml(member.user_id)}">Remove</button>` : ""}`;
      row.querySelector("[data-remove-group-member]")?.addEventListener("click", () => {
        void removeGroupMember(conversation, member);
      });
      memberList.appendChild(row);
    });
    $("#groupRenameInput").disabled = !isAdmin;
    $("#renameGroupButton").hidden = !isAdmin;
    $("#addGroupMembersForm").hidden = !isAdmin;
    $("#groupPhotoField").hidden = !isAdmin;
    if (!isAdmin) return;
    const memberIds = new Set((members || []).map((member) => member.user_id));
    const friends = conversations
      .filter((item) => !item.isGroup && !memberIds.has(item.otherUser.id))
      .map((item) => item.otherUser);
    const friendList = $("#groupAddFriendsList");
    friendList.replaceChildren();
    if (!friends.length) {
      friendList.innerHTML = '<p class="settings-hint">All your accepted friends are already in this group.</p>';
      $("#addGroupMembersButton").disabled = true;
      return;
    }
    $("#addGroupMembersButton").disabled = false;
    friends.forEach((friend) => {
      const label = document.createElement("label");
      label.className = "group-friend-option";
      label.innerHTML = `<input type="checkbox" name="addGroupMember" value="${escapeHtml(friend.id)}" />${avatarMarkup(friend, "chat-avatar")}<span class="group-friend-copy"><strong>${escapeHtml(friend.display_name)}</strong><span>@${escapeHtml(friend.username || "")}</span></span>`;
      friendList.appendChild(label);
    });
  } catch (error) {
    feedback.textContent = error.message || "Couldn't load group details.";
    feedback.classList.add("error");
  }
}

async function handleGroupAvatarChange(event) {
  const input = event.currentTarget;
  const file = input.files?.[0];
  const conversation = conversations.find((item) => item.id === managingGroupId);
  if (!file || !conversation?.isGroup) return;
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) {
    setSettingsFeedback("#groupManageFeedback", "Choose a PNG, JPEG, or WebP image smaller than 5 MB.", true);
    input.value = "";
    return;
  }
  const path = `${conversation.id}/groups/${currentUser.id}/${crypto.randomUUID()}`;
  input.disabled = true;
  try {
    showUploadProgress();
    await uploadStorageObject("group-avatars", path, file, updateUploadProgress);
    const { error: updateError } = await supabase.rpc("set_group_avatar", {
      target_conversation_id: conversation.id,
      target_avatar_path: path,
    });
    if (updateError) {
      const { error: cleanupError } = await supabase.storage.from("group-avatars").remove([path]);
      if (cleanupError) console.error("Could not clean up the rejected group photo.", cleanupError);
      throw updateError;
    }
    await loadConversations();
    if (activeChatId === conversation.id) await openConversation(conversation.id);
    await openGroupManager(conversations.find((item) => item.id === conversation.id) || conversation);
    setSettingsFeedback("#groupManageFeedback", "Group photo updated.");
  } catch (error) {
    setSettingsFeedback("#groupManageFeedback", error.message || "Couldn't update the group photo.", true);
  } finally {
    hideUploadProgress();
    input.disabled = false;
    input.value = "";
  }
}

function closeGroupManager() {
  $("#groupManageModal").hidden = true;
  $("#addGroupMembersForm").reset();
}

async function renameGroup(event) {
  event.preventDefault();
  const conversation = conversations.find((item) => item.id === managingGroupId);
  if (!conversation?.isGroup) return;
  const name = $("#groupRenameInput").value.trim();
  const { error } = await supabase.rpc("rename_group", {
    target_conversation_id: conversation.id,
    target_name: name,
  });
  if (error) {
    setSettingsFeedback("#groupManageFeedback", error.message || "Couldn't rename this group.", true);
    return;
  }
  await loadConversations();
  $("#groupManageTitle").textContent = name;
  if (activeChatId === conversation.id) await openConversation(conversation.id);
  setSettingsFeedback("#groupManageFeedback", "Group name updated.");
}

async function addGroupMembers(event) {
  event.preventDefault();
  const conversation = conversations.find((item) => item.id === managingGroupId);
  if (!conversation?.isGroup) return;
  const memberIds = [...$("#groupAddFriendsList").querySelectorAll('input[name="addGroupMember"]:checked')]
    .map((input) => input.value);
  if (!memberIds.length) {
    setSettingsFeedback("#groupManageFeedback", "Select at least one friend to add.", true);
    return;
  }
  const button = $("#addGroupMembersButton");
  button.disabled = true;
  try {
    const { error } = await supabase.rpc("add_group_members", {
      target_conversation_id: conversation.id,
      target_user_ids: memberIds,
    });
    if (error) throw error;
    await loadConversations();
    await openGroupManager(conversation);
    setSettingsFeedback("#groupManageFeedback", "Members added to the group.");
  } catch (error) {
    setSettingsFeedback("#groupManageFeedback", error.message || "Couldn't add these members.", true);
  } finally {
    button.disabled = false;
  }
}

async function removeGroupMember(conversation, member) {
  if (!window.confirm(`Remove ${member.display_name} from this group?`)) return;
  const { error } = await supabase.rpc("remove_group_member", {
    target_conversation_id: conversation.id,
    target_user_id: member.user_id,
  });
  if (error) {
    setSettingsFeedback("#groupManageFeedback", error.message || "Couldn't remove this member.", true);
    return;
  }
  await loadConversations();
  if (member.user_id === currentUser.id) return;
  await openGroupManager(conversation);
  setSettingsFeedback("#groupManageFeedback", `${member.display_name} was removed.`);
}

async function manageConversationOptions() {
  const conversation = conversations.find((item) => item.id === activeChatId);
  if (!conversation) return;
  if (conversation.isGroup) {
    await openGroupManager(conversation);
    return;
  }
  const action = window.prompt("Type BLOCK to block this person, or REPORT to report them.");
  if (!action) return;
  if (action.trim().toLowerCase() === "block") {
    if (!window.confirm(`Block ${conversation.otherUser.display_name}? They won't be able to message you.`)) return;
    const { error } = await supabase.rpc("block_user", { target_user_id: conversation.otherUser.id });
    if (error) {
      showChatFeedback(error.message || "Couldn't block this account.");
      return;
    }
    blockedUsers.push(conversation.otherUser.id);
    blockedContacts.push(conversation.otherUser.id);
    conversationOpenSequence += 1;
    if (conversationChannel) await supabase.removeChannel(conversationChannel);
    conversationChannel = null;
    activeChatId = null;
    renderEmptyConversation();
    await loadConversations();
    showPeopleFeedback(`${conversation.otherUser.display_name} has been blocked.`);
    return;
  }
  if (action.trim().toLowerCase() !== "report") return;
  const category = window.prompt("Report category: SPAM, HARASSMENT, INAPPROPRIATE, or OTHER.");
  if (!category) return;
  const details = window.prompt("Optional details (up to 500 characters).") || "";
  const { error } = await supabase.rpc("report_user", {
    target_user_id: conversation.otherUser.id,
    report_category: category.trim().toLowerCase(),
    report_details: details.slice(0, 500),
  });
  if (error) {
    showChatFeedback(error.message || "Couldn't submit this report.");
    return;
  }
  showChatFeedback("Report submitted. Thanks for helping keep ChitChat safe.", false);
}

async function createGroup(event) {
  event.preventDefault();
  const name = $("#groupNameInput").value.trim();
  const memberIds = Array.from($("#groupFriendsList").querySelectorAll('input[name="groupMember"]:checked'))
    .map((input) => input.value);
  const feedback = $("#groupFeedback");
  if (!name || Array.from(name).length > 60) {
    feedback.textContent = "Enter a group name between 1 and 60 characters.";
    feedback.classList.add("error");
    return;
  }
  if (memberIds.length < 2) {
    feedback.textContent = "Choose at least two friends to create a group.";
    feedback.classList.add("error");
    return;
  }
  const button = $("#createGroupSubmit");
  button.disabled = true;
  feedback.textContent = "";
  feedback.classList.remove("error");
  try {
    const { data: conversationId, error } = await supabase.rpc("create_group_conversation", {
      target_name: name,
      target_user_ids: memberIds,
    });
    if (error) throw error;
    await loadConversations();
    closeGroupCreator();
    await openConversation(conversationId);
    showPeopleFeedback(`Group "${name}" created.`);
  } catch (error) {
    feedback.textContent = error.message || "Couldn't create this group.";
    feedback.classList.add("error");
  } finally {
    button.disabled = false;
  }
}

async function broadcastReadReceipt(conversationId, lastReadAt) {
  const conversation = conversations.find((item) => item.id === conversationId);
  if (conversation?.isGroup || activeChatId !== conversationId || conversationChannel?.state !== "joined") return;
  try {
    const result = await conversationChannel.send({
      type: "broadcast",
      event: "read-receipt",
      payload: {
        conversation_id: conversationId,
        user_id: currentUser.id,
        last_read_at: lastReadAt,
      },
    });
    if (result.status !== "ok") console.warn(`Could not broadcast a read receipt (${result.status}).`);
  } catch (error) {
    console.warn("Could not broadcast a read receipt.", error);
  }
}

async function markConversationRead(conversationId) {
  const lastReadAt = new Date().toISOString();
  const { error } = await supabase
    .from("conversation_participants")
    .update({ last_read_at: lastReadAt, is_manually_unread: false })
    .eq("conversation_id", conversationId)
    .eq("user_id", currentUser.id);
  if (error) {
    console.error("Could not mark conversation as read.", error);
    if (activeChatId === conversationId) showChatFeedback("Your messages loaded, but the read receipt could not be updated.");
    return;
  }
  const conversation = conversations.find((item) => item.id === conversationId);
  if (conversation) {
    conversation.unread = 0;
    conversation.myLastReadAt = lastReadAt;
  }
  renderChatList();
  await markConversationDelivered(conversationId);
  await markNotificationsRead(conversationId);
  await broadcastReadReceipt(conversationId, lastReadAt);
}

async function markConversationDelivered(conversationId) {
  const { error } = await supabase.rpc("mark_conversation_delivered", {
    target_conversation_id: conversationId,
  });
  if (error) {
    console.error("Could not update message delivery receipts.", error);
    if (activeChatId === conversationId) showChatFeedback(error.message || "Messages loaded, but delivery receipts could not be updated.");
  }
}

function updatePresence() {
  if (!conversationChannel) return;
  const presence = conversationChannel.presenceState();
  const othersByUser = new Map(
    Object.values(presence).flat()
      .filter((state) => state.user_id !== currentUser.id)
      .map((state) => [state.user_id, state]),
  );
  const others = [...othersByUser.values()];
  const online = others.length > 0;
  const typing = others.some((state) => state.typing);
  const activeConversation = conversations.find((conversation) => conversation.id === activeChatId);
  if (activeConversation) activeConversation.otherUser.online = online;
  $("#statusDot").classList.toggle("offline", !online);
  $("#recipientStatus").textContent = activeConversation?.isGroup
    ? `${activeConversation.otherUser.memberCount} members · ${others.length} online`
    : online ? "Active now" : "Away";
  if (!activeConversation?.isGroup && activeConversation) {
    void loadPeerLastSeen(activeConversation.otherUser.id, activeChatId);
  }
  $("#typingRow").hidden = !typing;
  renderChatList();
}

async function loadPeerLastSeen(userId, conversationId) {
  const { data, error } = await supabase
    .from("user_presence")
    .select("last_seen_at, show_last_seen")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    console.error("Could not load a contact's last-seen status.", error);
    return;
  }
  const conversation = conversations.find((item) => item.id === conversationId);
  if (
    activeChatId !== conversationId
    || conversation?.otherUser.online
    || !data?.show_last_seen
    || !data.last_seen_at
  ) return;
  $("#recipientStatus").textContent = `Last seen ${formatTime(data.last_seen_at)}`;
}

async function updateMyPresence() {
  if (!currentUser) return;
  const { error } = await supabase.rpc("update_my_presence");
  if (error) console.error("Could not update your last-seen status.", error);
}

async function updateLastSeenVisibility(event) {
  const toggle = event.currentTarget;
  const { error } = await supabase.rpc("set_last_seen_visibility", {
    show_status: toggle.checked,
  });
  if (error) {
    toggle.checked = !toggle.checked;
    setSettingsFeedback("#profileFeedback", error.message || "Couldn't update last-seen privacy.", true);
    return;
  }
  setSettingsFeedback("#profileFeedback", toggle.checked ? "Last-seen status is visible to friends." : "Last-seen status is hidden.");
}

function updateCallPanel(kind, status, incoming = false) {
  const person = conversations.find((item) => item.id === activeChatId)?.otherUser;
  const call = activeCall || incomingCall;
  $("#callTitle").textContent = kind === "video" ? "Video call" : "Voice call";
  $("#callStatus").textContent = status;
  $("#callParticipantName").textContent = call?.isGroup
    ? `${person?.display_name || "Group"} · ${call.participantIds?.size || 1} participants`
    : person?.display_name || "ChitChat member";
  if (person) setAvatar($("#callAvatar"), person, "call-avatar");
  $("#incomingCallActions").hidden = !incoming;
  $("#activeCallActions").hidden = incoming;
  $("#toggleVideoButton").hidden = kind !== "video" || incoming;
  $("#callOverlay").hidden = false;
}

function startCallDuration() {
  if (callStartedAt) return;
  callStartedAt = Date.now();
  const update = () => {
    const seconds = Math.floor((Date.now() - callStartedAt) / 1000);
    $("#callDuration").textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  };
  update();
  callDurationInterval = window.setInterval(update, 1000);
}

function createPeerConnection(call) {
  const peer = new RTCPeerConnection({ iceServers: call.iceServers || [{ urls: "stun:stun.l.google.com:19302" }] });
  call.peerConnection = peer;
  call.localStream.getTracks().forEach((track) => peer.addTrack(track, call.localStream));
  peer.onicecandidate = (event) => {
    if (event.candidate) {
      void sendCallSignal(call, "candidate", { candidate: event.candidate.toJSON() })
        .catch((error) => console.error("Could not send a call network candidate.", error));
    }
  };
  peer.ontrack = (event) => {
    const remoteTracks = event.streams[0]?.getTracks() || [event.track];
    remoteTracks.forEach((track) => {
      if (!call.remoteStream.getTracks().some((existing) => existing.id === track.id)) {
        call.remoteStream.addTrack(track);
      }
    });
    const remoteVideo = $("#remoteCallVideo");
    const audioStream = new MediaStream(call.remoteStream.getAudioTracks());
    $("#remoteCallAudio").srcObject = audioStream;
    if (call.remoteStream.getVideoTracks().length) {
      remoteVideo.srcObject = call.remoteStream;
      remoteVideo.hidden = false;
      $("#callPlaceholder").hidden = true;
      void remoteVideo.play().catch((error) => console.warn("Remote video is waiting for playback permission.", error));
    }
    if (audioStream.getAudioTracks().length) {
      void $("#remoteCallAudio").play().catch((error) => console.warn("Remote audio is waiting for playback permission.", error));
    }
  };
  peer.onconnectionstatechange = () => {
    if (activeCall !== call) return;
    if (peer.connectionState === "connected") {
      window.clearTimeout(callTimeout);
      $("#callStatus").textContent = "Connected";
      startCallDuration();
    } else if (peer.connectionState === "failed") {
      void finishCall(true);
      showChatFeedback("The call connection failed. Check your network and try again.");
    }
  };
  return peer;
}

async function sendCallSignal(call, type, fields = {}) {
  if (!call.conversationId || !call.peerId) throw new Error("Call signaling recipient is unavailable.");
  const { error } = await supabase.rpc("send_call_signal", {
    target_conversation_id: call.conversationId,
    target_user_id: call.peerId,
    signal_payload: {
      type,
      call_id: call.id,
      kind: call.kind,
      ...fields,
    },
  });
  if (error) throw error;
}

async function applyQueuedCallCandidates(call) {
  const candidates = [...(earlyCallCandidates.get(call.id) || []), ...call.pendingCandidates];
  earlyCallCandidates.delete(call.id);
  call.pendingCandidates = [];
  for (const candidate of candidates) {
    await call.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
  }
}

async function loadGroupCallProfiles(conversationId) {
  const { data, error } = await supabase.rpc("list_group_members", {
    target_conversation_id: conversationId,
  });
  if (error) throw error;
  return new Map((data || []).map((member) => [member.user_id, {
    id: member.user_id,
    display_name: member.display_name,
    username: member.username,
    avatar_path: member.avatar_path,
    isAdmin: member.is_admin,
  }]));
}

function createGroupPeerView(call, peerId, stream) {
  const grid = $("#remoteCallGrid");
  grid.hidden = false;
  let tile = grid.querySelector(`[data-call-peer="${CSS.escape(peerId)}"]`);
  if (!tile) {
    tile = document.createElement("div");
    tile.className = "remote-call-tile";
    tile.dataset.callPeer = peerId;
    const profile = call.memberProfiles.get(peerId);
    const label = document.createElement("span");
    label.className = "remote-call-name";
    label.textContent = profile?.display_name || "Group member";
    if (call.kind === "video") {
      const video = document.createElement("video");
      video.autoplay = true;
      video.playsInline = true;
      tile.append(video);
    } else {
      const audio = document.createElement("audio");
      audio.autoplay = true;
      audio.className = "group-call-audio";
      tile.append(audio);
    }
    tile.append(label);
    grid.append(tile);
  }
  const media = tile.querySelector("video, audio");
  media.srcObject = stream;
  void media.play().catch((error) => console.warn("Group-call media is waiting for playback permission.", error));
  $("#callPlaceholder").hidden = true;
}

function updateGroupCallStatus(call, status = "Connected") {
  if (activeCall !== call) return;
  const connected = [...call.peerConnections.values()]
    .filter((peer) => peer.peerConnection.connectionState === "connected").length;
  if (connected) startCallDuration();
  updateCallPanel(call.kind, `${status} · ${call.participantIds.size} participants${connected ? ` · ${connected} connected` : ""}`);
}

function createGroupPeerConnection(call, peerId, initiator) {
  const existing = call.peerConnections.get(peerId);
  if (existing) return existing;
  const peerConnection = new RTCPeerConnection({ iceServers: call.iceServers || [{ urls: "stun:stun.l.google.com:19302" }] });
  const peer = { peerConnection, remoteStream: new MediaStream(), initiator };
  call.peerConnections.set(peerId, peer);
  call.localStream.getTracks().forEach((track) => peerConnection.addTrack(track, call.localStream));
  peerConnection.onicecandidate = (event) => {
    if (event.candidate) {
      void sendCallSignal({ ...call, peerId }, "candidate", { candidate: event.candidate.toJSON() })
        .catch((error) => console.error("Could not send a group-call network candidate.", error));
    }
  };
  peerConnection.ontrack = (event) => {
    (event.streams[0]?.getTracks() || [event.track]).forEach((track) => {
      if (!peer.remoteStream.getTracks().some((existingTrack) => existingTrack.id === track.id)) {
        peer.remoteStream.addTrack(track);
      }
    });
    createGroupPeerView(call, peerId, peer.remoteStream);
  };
  peerConnection.onconnectionstatechange = () => {
    if (activeCall !== call) return;
    if (peerConnection.connectionState === "failed") {
      peerConnection.close();
      call.peerConnections.delete(peerId);
      call.participantIds.delete(peerId);
      $("#remoteCallGrid").querySelector(`[data-call-peer="${CSS.escape(peerId)}"]`)?.remove();
    }
    updateGroupCallStatus(call);
  };
  return peer;
}

async function flushGroupCallCandidates(call, peerId, peer) {
  const candidates = call.pendingCandidates.get(peerId) || [];
  call.pendingCandidates.delete(peerId);
  for (const candidate of candidates) {
    await peer.peerConnection.addIceCandidate(new RTCIceCandidate(candidate));
  }
}

async function createGroupPeerOffer(call, peerId) {
  if (call.peerConnections.has(peerId) || !call.participantIds.has(peerId)) return;
  const peer = createGroupPeerConnection(call, peerId, true);
  const offer = await peer.peerConnection.createOffer();
  await peer.peerConnection.setLocalDescription(offer);
  await sendCallSignal({ ...call, peerId }, "offer", { description: peer.peerConnection.localDescription });
}

async function startGroupCall(kind, conversation) {
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    showChatFeedback("Voice and video calls are not supported by this browser.");
    return;
  }
  let memberProfiles;
  try {
    memberProfiles = await loadGroupCallProfiles(conversation.id);
  } catch (error) {
    showChatFeedback(error.message || "Couldn't load group members for the call.");
    return;
  }
  const invitees = [...memberProfiles.keys()].filter((id) => id !== currentUser.id);
  if (!invitees.length) {
    showChatFeedback("Add someone to the group before starting a call.");
    return;
  }
  const call = {
    id: crypto.randomUUID(),
    kind,
    isGroup: true,
    conversationId: conversation.id,
    hostId: currentUser.id,
    peerId: null,
    initiator: true,
    participantIds: new Set([currentUser.id]),
    inviteeIds: new Set(invitees),
    memberProfiles,
    peerConnections: new Map(),
    pendingCandidates: new Map(),
    localStream: null,
  };
  activeCall = call;
  $("#callPlaceholder").hidden = false;
  $("#remoteCallGrid").replaceChildren();
  $("#remoteCallGrid").hidden = true;
  $("#localCallVideo").hidden = true;
  updateCallPanel(kind, "Starting group call…");
  try {
    call.iceServers = await getCallIceServers();
    call.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === "video" });
    if (activeCall !== call) {
      call.localStream.getTracks().forEach((track) => track.stop());
      return;
    }
    if (kind === "video") {
      $("#localCallVideo").srcObject = call.localStream;
      $("#localCallVideo").hidden = false;
      void $("#localCallVideo").play().catch((error) => console.warn("Local video is waiting for playback permission.", error));
    }
    const results = await Promise.allSettled(invitees.map((peerId) => (
      sendCallSignal({ ...call, peerId }, "invite")
    )));
    const failures = results.filter((result) => result.status === "rejected");
    failures.forEach((result) => console.error("Could not invite a group-call participant.", result.reason));
    if (failures.length === invitees.length) throw failures[0].reason;
    updateGroupCallStatus(call, "Calling group members");
    callTimeout = window.setTimeout(() => {
      if (activeCall !== call || call.participantIds.size > 1) return;
      void finishCall(true, "cancel");
      showChatFeedback("No one answered the group call.", false);
    }, 35000);
  } catch (error) {
    console.error("Could not start the group call.", error);
    if (activeCall === call) await finishCall(false);
    showChatFeedback(error.message || "Couldn't start the group call. Check microphone and camera permissions.");
  }
}

async function acceptGroupCall(request) {
  let memberProfiles;
  try {
    memberProfiles = await loadGroupCallProfiles(request.conversationId);
  } catch (error) {
    showChatFeedback(error.message || "Couldn't load group members for the call.");
    await finishCall(true, "reject");
    return;
  }
  if (!memberProfiles.has(request.hostId)) {
    showChatFeedback("The caller is no longer a member of this group.");
    await finishCall(true, "reject");
    return;
  }
  const call = {
    ...request,
    initiator: false,
    memberProfiles,
    participantIds: new Set([currentUser.id, request.hostId]),
    peerConnections: new Map(),
    pendingCandidates: new Map(),
    localStream: null,
  };
  incomingCall = null;
  activeCall = call;
  updateCallPanel(call.kind, "Joining group call…");
  $("#callPlaceholder").hidden = false;
  try {
    call.iceServers = await getCallIceServers();
    call.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: call.kind === "video" });
    if (activeCall !== call) {
      call.localStream.getTracks().forEach((track) => track.stop());
      return;
    }
    if (call.kind === "video") {
      $("#localCallVideo").srcObject = call.localStream;
      $("#localCallVideo").hidden = false;
      void $("#localCallVideo").play().catch((error) => console.warn("Local video is waiting for playback permission.", error));
    }
    await sendCallSignal({ ...call, peerId: call.hostId }, "accept");
    updateGroupCallStatus(call, "Waiting for members");
  } catch (error) {
    console.error("Could not join the group call.", error);
    if (activeCall === call) await finishCall(true, "reject");
    showChatFeedback(error.message || "Couldn't join the group call. Check microphone and camera permissions.");
  }
}

async function handleGroupCallSignal(payload) {
  if (
    !payload
    || !currentUser
    || payload.to_user_id !== currentUser.id
    || !payload.call_id
    || !payload.conversation_id
  ) return;
  const conversation = conversations.find((item) => item.id === payload.conversation_id);
  if (!conversation?.isGroup) return;
  if (
    incomingCall?.isGroup
    && incomingCall.id === payload.call_id
    && incomingCall.conversationId === payload.conversation_id
    && incomingCall.hostId === payload.from_user_id
    && ["cancel", "hangup"].includes(payload.type)
  ) {
    await finishCall(false);
    showChatFeedback("The group call ended.", false);
    return;
  }
  if (payload.type === "invite") {
    if (!["voice", "video"].includes(payload.kind) || activeCall || incomingCall) return;
    const memberProfiles = await loadGroupCallProfiles(conversation.id);
    if (!memberProfiles.has(payload.from_user_id)) return;
    incomingCall = {
      id: payload.call_id,
      kind: payload.kind,
      isGroup: true,
      conversationId: conversation.id,
      hostId: payload.from_user_id,
      peerId: payload.from_user_id,
      participantIds: new Set([payload.from_user_id]),
      memberProfiles,
    };
    const inviter = memberProfiles.get(payload.from_user_id);
    updateCallPanel(payload.kind, `Incoming group call · ${inviter?.display_name || "Group member"} is calling`, true);
    notifyIncomingCall(incomingCall, {
      display_name: `${conversation.otherUser.display_name} (${inviter?.display_name || "Group member"})`,
    });
    return;
  }
  const call = activeCall?.isGroup && activeCall.id === payload.call_id
    ? activeCall
    : null;
  if (!call || call.conversationId !== payload.conversation_id) return;
  const senderId = payload.from_user_id;
  if (!call.memberProfiles.has(senderId)) return;

  if (payload.type === "accept" && call.initiator && currentUser.id === call.hostId) {
    if (call.participantIds.size >= 8) {
      await sendCallSignal({ ...call, peerId: senderId }, "busy");
      return;
    }
    call.participantIds.add(senderId);
    const roster = [...call.participantIds];
    await sendCallSignal({ ...call, peerId: senderId }, "roster", { participant_ids: roster });
    await Promise.all([...call.participantIds]
      .filter((peerId) => peerId !== currentUser.id && peerId !== senderId)
      .map((peerId) => sendCallSignal({ ...call, peerId }, "join", { participant_id: senderId })));
    if (currentUser.id.localeCompare(senderId) < 0) await createGroupPeerOffer(call, senderId);
    updateGroupCallStatus(call, "Group call");
    return;
  }
  if (payload.type === "roster" && senderId === call.hostId && Array.isArray(payload.participant_ids)) {
    const participantIds = payload.participant_ids.filter((id) => call.memberProfiles.has(id));
    participantIds.push(currentUser.id);
    call.participantIds = new Set(participantIds);
    for (const peerId of call.participantIds) {
      if (peerId !== currentUser.id && currentUser.id.localeCompare(peerId) < 0) {
        await createGroupPeerOffer(call, peerId);
      }
    }
    updateGroupCallStatus(call, "Group call");
    return;
  }
  if (payload.type === "join" && call.participantIds.has(senderId) && call.memberProfiles.has(payload.participant_id)) {
    const participantId = payload.participant_id;
    if (call.participantIds.size < 8) call.participantIds.add(participantId);
    if (currentUser.id.localeCompare(participantId) < 0) await createGroupPeerOffer(call, participantId);
    updateGroupCallStatus(call, "Group call");
    return;
  }
  if (payload.type === "offer" && call.participantIds.has(senderId) && payload.description) {
    const peer = createGroupPeerConnection(call, senderId, false);
    await peer.peerConnection.setRemoteDescription(new RTCSessionDescription(payload.description));
    await flushGroupCallCandidates(call, senderId, peer);
    const answer = await peer.peerConnection.createAnswer();
    await peer.peerConnection.setLocalDescription(answer);
    await sendCallSignal({ ...call, peerId: senderId }, "answer", { description: peer.peerConnection.localDescription });
    updateGroupCallStatus(call, "Connecting");
    return;
  }
  if (payload.type === "answer" && call.peerConnections.has(senderId) && payload.description) {
    const peer = call.peerConnections.get(senderId);
    if (peer.initiator) {
      await peer.peerConnection.setRemoteDescription(new RTCSessionDescription(payload.description));
      await flushGroupCallCandidates(call, senderId, peer);
      updateGroupCallStatus(call, "Connecting");
    }
    return;
  }
  if (payload.type === "candidate" && payload.candidate) {
    const peer = call.peerConnections.get(senderId);
    if (peer?.peerConnection.remoteDescription) {
      await peer.peerConnection.addIceCandidate(new RTCIceCandidate(payload.candidate));
    } else {
      const candidates = call.pendingCandidates.get(senderId) || [];
      if (candidates.length < 64) candidates.push(payload.candidate);
      call.pendingCandidates.set(senderId, candidates);
    }
    return;
  }
  if (payload.type === "reject" || payload.type === "busy") {
    if (call.initiator) {
      updateGroupCallStatus(call, `${call.memberProfiles.get(senderId)?.display_name || "A member"} ${payload.type === "busy" ? "is busy" : "declined"}`);
    } else if (senderId === call.hostId && payload.type === "busy") {
      await finishCall(false);
      showChatFeedback("This group call has reached its 8-person limit.", false);
    }
    return;
  }
  if (payload.type === "leave" || (payload.type === "hangup" && senderId !== call.hostId)) {
    call.peerConnections.get(senderId)?.peerConnection.close();
    call.peerConnections.delete(senderId);
    call.participantIds.delete(senderId);
    call.pendingCandidates.delete(senderId);
    $("#remoteCallGrid").querySelector(`[data-call-peer="${CSS.escape(senderId)}"]`)?.remove();
    updateGroupCallStatus(call, "Group call");
    return;
  }
  if (["hangup", "cancel"].includes(payload.type) && senderId === call.hostId) {
    await finishCall(false);
  }
}

async function handleCallSignal(payload) {
  if (!currentUser) return;
  const activeConversation = conversations.find((item) => item.id === activeChatId);
  if (activeConversation?.isGroup || activeCall?.isGroup || incomingCall?.isGroup) {
    await handleGroupCallSignal(payload);
    return;
  }
  if (activeConversation?.isGroup) return;
  const otherUser = activeConversation?.otherUser;
  if (
    !payload
    || payload.conversation_id !== activeChatId
    || payload.from_user_id !== otherUser?.id
    || payload.to_user_id !== currentUser.id
    || !payload.call_id
  ) return;

  if (payload.type === "offer") {
    if (!["voice", "video"].includes(payload.kind) || !payload.description) return;
    if (activeCall || incomingCall) {
      await sendCallSignal({
        id: payload.call_id,
        kind: payload.kind,
        conversationId: activeChatId,
        peerId: payload.from_user_id,
        channel: conversationChannel,
      }, "busy");
      return;
    }
    incomingCall = {
      id: payload.call_id,
      kind: payload.kind,
      conversationId: activeChatId,
      peerId: payload.from_user_id,
      channel: conversationChannel,
      offer: payload.description,
    };
    updateCallPanel(incomingCall.kind, `Incoming call from ${otherUser.display_name}`, true);
    notifyIncomingCall(incomingCall, otherUser);
    return;
  }

  if (payload.type === "candidate") {
    if (!payload.candidate) return;
    if (activeCall?.id === payload.call_id) {
      if (activeCall.peerConnection?.remoteDescription) {
        await activeCall.peerConnection.addIceCandidate(new RTCIceCandidate(payload.candidate));
      } else {
        activeCall.pendingCandidates.push(payload.candidate);
      }
    } else if (!incomingCall || incomingCall.id === payload.call_id) {
      if (!earlyCallCandidates.has(payload.call_id) && earlyCallCandidates.size >= 5) {
        earlyCallCandidates.delete(earlyCallCandidates.keys().next().value);
      }
      const candidates = earlyCallCandidates.get(payload.call_id) || [];
      if (candidates.length < 64) candidates.push(payload.candidate);
      earlyCallCandidates.set(payload.call_id, candidates);
    }
    return;
  }

  if (payload.type === "answer" && activeCall?.id === payload.call_id && activeCall.initiator) {
    if (!payload.description) return;
    await activeCall.peerConnection.setRemoteDescription(new RTCSessionDescription(payload.description));
    await applyQueuedCallCandidates(activeCall);
    $("#callStatus").textContent = "Connecting…";
    return;
  }

  if (["hangup", "reject", "cancel", "busy"].includes(payload.type)) {
    if (activeCall?.id === payload.call_id || incomingCall?.id === payload.call_id) {
      await finishCall(false);
      showChatFeedback(payload.type === "busy" ? "The person is busy." : "Call ended.", false);
    }
  }
}

async function handleInboxCallSignal(payload) {
  if (!payload || payload.to_user_id !== currentUser.id || !payload.conversation_id) return;
  let conversation = conversations.find((item) => item.id === payload.conversation_id);
  if (!conversation && ["offer", "invite"].includes(payload.type)) {
    await loadConversations();
    conversation = conversations.find((item) => item.id === payload.conversation_id);
  }
  if (!conversation) return;
  const activeRequest = activeCall || incomingCall;
  if (
    activeRequest
    && (activeRequest.id !== payload.call_id || activeRequest.conversationId !== payload.conversation_id)
    && ["offer", "invite"].includes(payload.type)
  ) {
    await sendCallSignal({
      id: payload.call_id,
      kind: payload.kind,
      conversationId: payload.conversation_id,
      peerId: payload.from_user_id,
    }, "busy");
    return;
  }
  if (
    ["offer", "invite"].includes(payload.type)
    && !activeRequest
    && activeChatId !== payload.conversation_id
  ) await openConversation(payload.conversation_id);
  if (conversation.isGroup || activeCall?.isGroup || incomingCall?.isGroup) {
    await handleGroupCallSignal(payload);
    return;
  }
  if (activeChatId !== payload.conversation_id) return;
  await handleCallSignal(payload);
}

async function startCall(kind) {
  if (!activeChatId || conversationChannel?.state !== "joined" || activeCall || incomingCall) return;
  const conversation = conversations.find((item) => item.id === activeChatId);
  if (conversation?.isGroup) {
    await startGroupCall(kind, conversation);
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    showChatFeedback("Voice and video calls are not supported by this browser.");
    return;
  }
  const otherUser = conversations.find((item) => item.id === activeChatId)?.otherUser;
  if (!otherUser) return;
  const call = {
    id: crypto.randomUUID(),
    kind,
    conversationId: activeChatId,
    peerId: otherUser.id,
    channel: conversationChannel,
    initiator: true,
    pendingCandidates: [],
    remoteStream: new MediaStream(),
  };
  activeCall = call;
  updateCallPanel(kind, "Waiting for microphone and camera permission");
  $("#callPlaceholder").hidden = false;
  $("#remoteCallVideo").hidden = true;
  $("#localCallVideo").hidden = true;
  try {
    call.iceServers = await getCallIceServers();
    call.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: kind === "video" });
    if (activeCall !== call) {
      call.localStream.getTracks().forEach((track) => track.stop());
      return;
    }
    if (kind === "video") {
      $("#localCallVideo").srcObject = call.localStream;
      $("#localCallVideo").hidden = false;
      void $("#localCallVideo").play().catch((error) => console.warn("Local video is waiting for playback permission.", error));
    }
    const peer = createPeerConnection(call);
    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    await sendCallSignal(call, "offer", { description: peer.localDescription });
    $("#callStatus").textContent = `Calling ${otherUser.display_name}…`;
    if (peer.connectionState !== "connected") {
      callTimeout = window.setTimeout(() => {
        if (activeCall !== call) return;
        void sendCallSignal(call, "cancel").catch((error) => console.error("Could not cancel the unanswered call.", error));
        void finishCall(false);
        showChatFeedback("No answer. You can try calling again.", false);
      }, 35000);
    }
  } catch (error) {
    console.error("Could not start the call.", error);
    if (activeCall !== call) return;
    await finishCall(false);
    showChatFeedback(error.message || "Couldn't start the call. Check microphone and camera permissions.");
  }
}

async function acceptIncomingCall() {
  const request = incomingCall;
  if (!request) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    showChatFeedback("Voice and video calls are not supported by this browser.");
    await finishCall(true, "reject");
    return;
  }
  if (request.isGroup) {
    await acceptGroupCall(request);
    return;
  }
  incomingCall = null;
  const call = {
    ...request,
    initiator: false,
    pendingCandidates: [],
    remoteStream: new MediaStream(),
  };
  activeCall = call;
  updateCallPanel(call.kind, "Waiting for microphone and camera permission");
  $("#callPlaceholder").hidden = false;
  try {
    call.iceServers = await getCallIceServers();
    call.localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: call.kind === "video" });
    if (activeCall !== call) {
      call.localStream.getTracks().forEach((track) => track.stop());
      return;
    }
    if (call.kind === "video") {
      $("#localCallVideo").srcObject = call.localStream;
      $("#localCallVideo").hidden = false;
      void $("#localCallVideo").play().catch((error) => console.warn("Local video is waiting for playback permission.", error));
    }
    const peer = createPeerConnection(call);
    await peer.setRemoteDescription(new RTCSessionDescription(request.offer));
    await applyQueuedCallCandidates(call);
    const answer = await peer.createAnswer();
    await peer.setLocalDescription(answer);
    await sendCallSignal(call, "answer", { description: peer.localDescription });
    $("#callStatus").textContent = "Connecting…";
  } catch (error) {
    console.error("Could not accept the call.", error);
    if (activeCall !== call) return;
    await finishCall(true, "reject");
    showChatFeedback(error.message || "Couldn't accept the call. Check microphone and camera permissions.");
  }
}

async function finishCall(sendSignal = false, signalType = "hangup") {
  const call = activeCall || incomingCall;
  window.clearTimeout(callTimeout);
  callTimeout = null;
  window.clearInterval(callDurationInterval);
  callDurationInterval = null;
  callStartedAt = null;
  activeCall = null;
  incomingCall = null;
  if (call) earlyCallCandidates.delete(call.id);
  if (call?.isGroup && signalType === "hangup" && !call.initiator) signalType = "leave";
  if (sendSignal && call) {
    const recipients = call.isGroup
      ? [...new Set([...(call.participantIds || []), ...(call.inviteeIds || [])])].filter((userId) => userId !== currentUser.id)
      : [call.peerId].filter(Boolean);
    const results = await Promise.allSettled(recipients.map((peerId) => (
      sendCallSignal({ ...call, peerId }, signalType)
    )));
    results.filter((result) => result.status === "rejected").forEach((result) => {
      console.error("Could not notify a participant that the call ended.", result.reason);
    });
  }
  if (call?.peerConnection) {
    call.peerConnection.ontrack = null;
    call.peerConnection.onicecandidate = null;
    call.peerConnection.close();
  }
  call?.peerConnections?.forEach((peer) => {
    peer.peerConnection.ontrack = null;
    peer.peerConnection.onicecandidate = null;
    peer.peerConnection.close();
  });
  call?.localStream?.getTracks().forEach((track) => track.stop());
  $("#localCallVideo").srcObject = null;
  $("#remoteCallVideo").srcObject = null;
  $("#remoteCallAudio").srcObject = null;
  $("#remoteCallGrid").replaceChildren();
  $("#remoteCallGrid").hidden = true;
  $("#callDuration").textContent = "";
  $("#remoteCallVideo").hidden = true;
  $("#localCallVideo").hidden = true;
  $("#callPlaceholder").hidden = false;
  $("#callOverlay").hidden = true;
  $("#muteCallButton").textContent = "Mute";
  $("#toggleVideoButton").textContent = "Turn camera off";
}

async function connectRealtime(conversationId, openSequence) {
  if (realtimeDisconnectPromise) await realtimeDisconnectPromise;
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  const topic = `realtime:conversation:${conversationId}`;
  if (
    conversationChannel?.topic === topic
    && ["joining", "joined"].includes(conversationChannel.state)
  ) return;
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
      event: "*",
      schema: "public",
      table: "messages",
      filter: `conversation_id=eq.${conversationId}`,
    }, (payload) => {
      void (async () => {
        if (activeChatId !== conversationId) return;
          if (payload.eventType === "DELETE") {
            activeMessages = activeMessages.filter((message) => message.id !== payload.old.id);
          } else {
            const message = await hydrateMessage(payload.new);
            const index = activeMessages.findIndex((item) => item.id === message.id);
            if (index < 0) activeMessages.push(message);
            else activeMessages[index] = { ...activeMessages[index], ...message };
          }
        await loadMessageReactions();
        renderMessages();
        if (payload.new?.sender_id && payload.new.sender_id !== currentUser.id) {
          void markConversationRead(conversationId);
        }
        void loadConversations().catch((error) => console.error("Could not refresh conversations.", error));
      })().catch((error) => {
        console.error("Could not apply a live message update.", error);
        if (activeChatId === conversationId) showChatFeedback("A live message update could not be loaded.");
      });
    })
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "message_reactions",
    }, (payload) => {
      if (!activeMessages.some((message) => message.id === (payload.new?.message_id || payload.old?.message_id))) return;
      void loadMessageReactions()
        .then(renderMessages)
        .catch((error) => console.error("Could not refresh message reactions.", error));
    })
    .on("broadcast", { event: "read-receipt" }, ({ payload }) => {
      const peerId = conversations.find((item) => item.id === conversationId)?.otherUser.id;
      if (
        !payload
        || payload.conversation_id !== conversationId
        || payload.user_id !== peerId
        || typeof payload.last_read_at !== "string"
      ) return;
      const activeConversation = conversations.find((item) => item.id === conversationId);
      if (!activeConversation) return;
      activeConversation.otherLastReadAt = payload.last_read_at;
      renderMessages();
    })
    .on("presence", { event: "sync" }, updatePresence)
    .subscribe(async (status) => {
      if (status === "SUBSCRIBED") {
        try {
          await channel.track({ user_id: currentUser.id, typing: false });
          const conversation = conversations.find((item) => item.id === conversationId);
          if (conversation?.myLastReadAt) {
            void broadcastReadReceipt(conversationId, conversation.myLastReadAt);
          }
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
  if (inboxChannel?.topic === topic && ["joining", "joined"].includes(inboxChannel.state)) return;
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
      if (payload.new.sender_id !== currentUser.id) {
        void markConversationDelivered(payload.new.conversation_id);
      }
      if (payload.new.conversation_id === activeChatId && payload.new.sender_id !== currentUser.id) {
        void markConversationRead(activeChatId);
      }
    })
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "notifications",
      filter: `recipient_id=eq.${currentUser.id}`,
    }, (payload) => {
      const notification = payload.new;
      notifications = [notification, ...notifications.filter((item) => item.id !== notification.id)].slice(0, 50);
      renderNotifications();
      notifyIncomingMessage({
        conversation_id: notification.conversation_id,
        sender_id: notification.actor_id,
        body: notification.body,
      });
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
    .on("broadcast", { event: "call-signal" }, ({ payload }) => {
      void handleInboxCallSignal(payload).catch((error) => {
        console.error("Could not process an incoming call signal.", error);
        showChatFeedback(error.message || "An incoming call could not be connected.");
      });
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
  if (
    activeChatId === conversationId
    && ["joining", "joined"].includes(conversationChannel?.state)
  ) {
    appShell.classList.add("mobile-chat-open");
    return;
  }
  const openSequence = ++conversationOpenSequence;
  if (activeCall || incomingCall) await finishCall(true);
  if (activeChatId && activeChatId !== conversationId) {
    saveConversationDraft(activeChatId, $("#messageInput").value);
  }
  $("#chatFeedback").hidden = true;
  replyingToMessage = null;
  pendingAttachment = null;
  editingMessageId = null;
  $("#attachmentInput").value = "";
  $("#emojiPicker").hidden = true;
  $("#emojiButton").setAttribute("aria-expanded", "false");
  updateReplyBanner();
  updateAttachmentPreview();
  const previousConversation = conversations.find((item) => item.id === activeChatId);
  if (previousConversation && previousConversation.id !== conversationId) {
    previousConversation.otherUser.online = false;
  }
  activeChatId = conversationId;
  $("#messageInput").value = getConversationDraft(conversationId);
  messageSearchSequence += 1;
  window.clearTimeout(messageSearchTimeout);
  messageSearchResults = [];
  $("#messageSearchInput").value = "";
  $("#messageSearchCount").textContent = "";
  $("#messageSearchResults").replaceChildren();
  $("#messageSearchResults").hidden = true;
  $("#messageSearchButton").disabled = false;
  $("#conversationOptionsButton").disabled = false;
  activeMessages = [];
  hasOlderMessages = false;
  loadingOlderMessages = false;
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
  $("#recipientStatus").textContent = conversation.isGroup
    ? `${conversation.otherUser.memberCount} members`
    : "Connecting...";
  $("#statusDot").classList.add("offline");
  $("#introName").textContent = user.display_name;
  $("#introNote").textContent = `This is the beginning of your conversation with ${user.display_name.split(" ")[0]}.`;
  $("#messageInput").disabled = false;
  $("#messageInput").placeholder = "Write a message...";
  $("#sendMessageButton").disabled = false;
  $("#attachmentButton").disabled = false;
  $("#emojiButton").disabled = false;
  $("#voiceCallButton").disabled = false;
  $("#videoCallButton").disabled = false;
  $("#voiceCallButton").title = conversation.isGroup ? "Start a group voice call (up to 8 participants)" : "Voice call";
  $("#videoCallButton").title = conversation.isGroup ? "Start a group video call (up to 8 participants)" : "Video call";
  $("#typingRow").hidden = true;
  renderMessages();
  renderChatList();
  appShell.classList.add("mobile-chat-open");

  const { data, error } = await supabase
    .from("messages")
    .select(messageColumns)
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(messagePageSize);
  if (error) {
    displayError(error, "Could not load messages");
    return;
  }
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  hasOlderMessages = (data || []).length === messagePageSize;
  const hydratedMessages = await hydrateMessages([...(data || [])].reverse());
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  activeMessages = hydratedMessages;
  await loadMessageReactions();
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  renderMessages();
  await connectRealtime(conversationId, openSequence);
  if (openSequence !== conversationOpenSequence || activeChatId !== conversationId) return;
  await markConversationRead(conversationId);
  $("#messageInput").focus({ preventScroll: true });
}

async function loadOlderMessages() {
  if (!activeChatId || !hasOlderMessages || loadingOlderMessages || !activeMessages.length) return false;
  const conversationId = activeChatId;
  const firstMessage = activeMessages[0];
  const previousHeight = messageArea.scrollHeight;
  loadingOlderMessages = true;
  $("#loadOlderButton").hidden = false;
  $("#loadOlderButton").disabled = true;
  $("#loadOlderButton").textContent = "Loading earlier messages…";
  try {
    const { data, error } = await supabase
      .from("messages")
      .select(messageColumns)
      .eq("conversation_id", conversationId)
      .or(`created_at.lt.${firstMessage.created_at},and(created_at.eq.${firstMessage.created_at},id.lt.${firstMessage.id})`)
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(messagePageSize);
    if (error) throw error;
    if (activeChatId !== conversationId) return;
    const olderMessages = await hydrateMessages([...(data || [])].reverse());
    if (activeChatId !== conversationId) return;
    hasOlderMessages = (data || []).length === messagePageSize;
    activeMessages = [...olderMessages, ...activeMessages];
    await loadMessageReactions();
    renderMessages({ scrollToBottom: false });
    requestAnimationFrame(() => {
      messageArea.scrollTop += messageArea.scrollHeight - previousHeight;
    });
    return true;
  } catch (error) {
    console.error("Could not load earlier messages.", error);
    if (activeChatId === conversationId) showChatFeedback(error.message || "Couldn't load earlier messages.");
    return false;
  } finally {
    loadingOlderMessages = false;
    $("#loadOlderButton").disabled = false;
    $("#loadOlderButton").textContent = "Load earlier messages";
    $("#loadOlderButton").hidden = !hasOlderMessages;
  }
}

async function sendMessage(text, file = pendingAttachment) {
  const body = text.trim();
  if ((!body && !file) || body.length > 2000 || !activeChatId) return;
  if (file && (!allowedAttachmentTypes.has(file.type) || file.size > 25 * 1024 * 1024)) {
    showChatFeedback("Choose a supported file smaller than 25 MB.");
    return;
  }
  const conversationId = activeChatId;
  const replyTo = replyingToMessage?.id || null;
  const button = $("#sendMessageButton");
  button.disabled = true;
  let uploadedPath = null;
  try {
    let attachment = {};
    if (file) {
      const extension = file.name.split(".").pop().toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10);
      const fileId = crypto.randomUUID();
      uploadedPath = `${conversationId}/${currentUser.id}/${fileId}${extension ? `.${extension}` : ""}`;
      showUploadProgress();
      await uploadStorageObject("chat-attachments", uploadedPath, file, updateUploadProgress);
      attachment = {
        attachment_path: uploadedPath,
        attachment_name: file.name.slice(0, 255),
        attachment_mime: file.type,
        attachment_size: file.size,
      };
    }
    const { data, error } = await supabase
      .from("messages")
      .insert({
        conversation_id: conversationId,
        sender_id: currentUser.id,
        body,
        reply_to: replyTo,
        ...attachment,
      })
      .select(messageColumns)
      .single();
    if (error) throw error;
    const message = await hydrateMessage(data);
    if (getConversationDraft(conversationId) === text) saveConversationDraft(conversationId, "");
    if (activeChatId === conversationId && !activeMessages.some((item) => item.id === message.id)) {
      activeMessages.push({ ...message, reactions: [] });
      renderMessages();
    }
    if (activeChatId === conversationId) {
      replyingToMessage = null;
      pendingAttachment = null;
      $("#attachmentInput").value = "";
      if ($("#messageInput").value === text) $("#messageInput").value = "";
      saveConversationDraft(conversationId, $("#messageInput").value);
      updateReplyBanner();
      updateAttachmentPreview();
      $("#chatFeedback").hidden = true;
      sendTypingState($("#messageInput").value.trim().length > 0);
    }
    void loadConversations().catch((loadError) => console.error("Could not refresh conversations.", loadError));
  } catch (error) {
    if (uploadedPath) {
      const { error: cleanupError } = await supabase.storage.from("chat-attachments").remove([uploadedPath]);
      if (cleanupError) console.error("Could not remove an unsent attachment.", cleanupError);
    }
    console.error("Could not send a message.", error);
    if (activeChatId === conversationId) {
      showChatFeedback(error.message || "Couldn't send your message. Please try again.");
    }
  } finally {
    hideUploadProgress();
    button.disabled = !activeChatId;
  }
}

async function toggleMessageReaction(messageId, emoji) {
  const message = activeMessages.find((item) => item.id === messageId);
  if (!message || !messageEmojis.includes(emoji)) return;
  const existing = (message.reactions || []).find((item) => item.user_id === currentUser.id && item.emoji === emoji);
  const result = existing
    ? await supabase.from("message_reactions").delete().eq("id", existing.id)
    : await supabase.from("message_reactions").insert({
      message_id: messageId,
      user_id: currentUser.id,
      emoji,
    });
  if (result.error) {
    showChatFeedback(result.error.message || "Couldn't update the reaction.");
    return;
  }
  try {
    await loadMessageReactions();
    renderMessages();
  } catch (error) {
    console.error("Could not reload message reactions.", error);
    showChatFeedback("Your reaction was saved, but the reaction list could not be refreshed.");
  }
}

async function saveMessageEdit(row) {
  const messageId = row.dataset.messageId;
  const body = row.querySelector(".message-edit textarea").value.trim();
  if (!body || body.length > 2000) {
    showChatFeedback("Edited messages must contain 1–2000 characters.");
    return;
  }
  const { data, error } = await supabase
    .from("messages")
    .update({ body, edited_at: new Date().toISOString() })
    .eq("id", messageId)
    .eq("sender_id", currentUser.id)
    .select(messageColumns)
    .single();
  if (error) {
    showChatFeedback(error.message || "Couldn't edit this message.");
    return;
  }
  const message = await hydrateMessage(data);
  activeMessages = activeMessages.map((item) => item.id === messageId
    ? { ...item, ...message }
    : item);
  editingMessageId = null;
  renderMessages();
  void loadConversations().catch((loadError) => console.error("Could not refresh conversations.", loadError));
}

async function deleteMessage(messageId) {
  const message = activeMessages.find((item) => item.id === messageId);
  if (!message || message.sender_id !== currentUser.id) return;
  if (!window.confirm("Delete this message for everyone in the conversation?")) return;
  const { error } = await supabase
    .from("messages")
    .delete()
    .eq("id", messageId)
    .eq("sender_id", currentUser.id);
  if (error) {
    showChatFeedback(error.message || "Couldn't delete this message.");
    return;
  }
  activeMessages = activeMessages.filter((item) => item.id !== messageId);
  renderMessages();
  void loadConversations().catch((loadError) => console.error("Could not refresh conversations.", loadError));
  if (message.attachment_path) {
    const { error: storageError } = await supabase.storage
      .from("chat-attachments")
      .remove([message.attachment_path]);
    if (storageError) {
      console.error("The message was deleted, but its attachment cleanup failed.", storageError);
      showChatFeedback("Message deleted. Its stored file could not be cleaned up.", false);
    }
  }
}

async function toggleMessagePin(message) {
  const shouldPin = !message.pinned_at;
  const { error } = await supabase.rpc("set_message_pinned", {
    target_message_id: message.id,
    should_pin: shouldPin,
  });
  if (error) {
    showChatFeedback(error.message || "Couldn't update the pinned message.");
    return;
  }
  activeMessages = activeMessages.map((item) => item.id === message.id
    ? { ...item, pinned_at: shouldPin ? new Date().toISOString() : null }
    : item);
  renderMessages({ scrollToBottom: false });
}

function openEmojiPicker() {
  const picker = $("#emojiPicker");
  if (!picker.hidden) {
    picker.hidden = true;
    $("#emojiButton").setAttribute("aria-expanded", "false");
    return;
  }
  picker.replaceChildren();
  ["😀", "😂", "🥰", "😍", "😊", "😉", "😎", "😭", "😮", "😢", "👍", "👎", "❤️", "💜", "🙏", "🎉", "🔥", "✨"].forEach((emoji) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "emoji-choice";
    button.textContent = emoji;
    button.setAttribute("aria-label", `Insert ${emoji}`);
    button.addEventListener("click", () => {
      const input = $("#messageInput");
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.value = `${input.value.slice(0, start)}${emoji}${input.value.slice(end)}`;
      input.setSelectionRange(start + emoji.length, start + emoji.length);
      input.focus();
      picker.hidden = true;
      $("#emojiButton").setAttribute("aria-expanded", "false");
      sendTypingState(input.value.trim().length > 0);
    });
    picker.appendChild(button);
  });
  picker.hidden = false;
  $("#emojiButton").setAttribute("aria-expanded", "true");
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
    .select("username, display_name, avatar_path, bio")
    .eq("id", user.id)
    .single();
  if (profileError) throw profileError;
  currentUser = {
    id: user.id,
    email: user.email,
    username: profile.username,
    display_name: profile.display_name,
    bio: profile.bio || "",
    avatar_path: profile.avatar_path,
  };
  void updateMyPresence();
  window.clearInterval(presenceHeartbeat);
  presenceHeartbeat = window.setInterval(() => {
    if (document.visibilityState === "visible") void updateMyPresence();
  }, 60_000);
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
  $("#messageSearchInput").value = "";
  $("#messageSearchInput").hidden = true;
  showingArchived = false;
  searchResults = [];
  $("#peopleFeedback").hidden = true;

  try {
    await connectInboxRealtime();
    await loadBlockedUsers();
    await Promise.all([loadConversations(), loadFriendRequests(), loadNotifications()]);
    const initialConversation = conversations.find((conversation) => !conversation.isArchived);
    if (initialConversation) await openConversation(initialConversation.id);
    else renderEmptyConversation();
  } catch (error) {
    displayError(error, "Could not load conversations");
  }
}

async function handleLogout() {
  $("#logoutButton").disabled = true;
  try {
    await updateMyPresence();
    const { error } = await supabase.auth.signOut();
    if (error) throw error;
    await disconnectRealtime();
    currentUser = null;
    $("#notificationsModal").hidden = true;
    $("#adminReportsModal").hidden = true;
    conversations = [];
    friendRequests = [];
    blockedUsers = [];
    blockedContacts = [];
    notifications = [];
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
  window.clearInterval(presenceHeartbeat);
  presenceHeartbeat = null;
  conversationOpenSequence += 1;
  if (activeCall || incomingCall) void finishCall(false);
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
  void sendMessage($("#messageInput").value, pendingAttachment);
});
$("#forwardForm").addEventListener("submit", (event) => { void forwardMessage(event); });
$("#closeForwardButton").addEventListener("click", closeForwardDialog);
$("#forwardBackdrop").addEventListener("click", closeForwardDialog);
$("#messages").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-message-action]");
  if (!button) return;
  const row = button.closest(".message-row");
  const message = activeMessages.find((item) => item.id === row?.dataset.messageId);
  if (!message) return;
  const action = button.dataset.messageAction;
  if (action === "reply") {
    replyingToMessage = message;
    updateReplyBanner();
    $("#messageInput").focus();
  } else if (action === "forward") {
    openForwardDialog(message);
  } else if (action === "pin") {
    void toggleMessagePin(message).catch((error) => {
      console.error("Could not update a pinned message.", error);
      showChatFeedback("Couldn't update the pinned message.");
    });
  } else if (action === "react") {
    void toggleMessageReaction(message.id, button.dataset.emoji)
      .catch((error) => console.error("Could not update a message reaction.", error));
  } else if (action === "edit") {
    editingMessageId = message.id;
    renderMessages();
    messagesNode.querySelector(".message-edit textarea")?.focus();
  } else if (action === "cancel-edit") {
    editingMessageId = null;
    renderMessages();
  } else if (action === "save-edit") {
    void saveMessageEdit(row).catch((error) => {
      console.error("Could not save an edited message.", error);
      showChatFeedback("Couldn't save the edited message.");
    });
  } else if (action === "delete") {
    void deleteMessage(message.id).catch((error) => {
      console.error("Could not delete a message.", error);
      showChatFeedback("Couldn't delete this message.");
    });
  }
});
$("#cancelReplyButton").addEventListener("click", () => {
  replyingToMessage = null;
  updateReplyBanner();
});
$("#removeAttachmentButton").addEventListener("click", () => {
  pendingAttachment = null;
  $("#attachmentInput").value = "";
  updateAttachmentPreview();
});
$("#attachmentButton").addEventListener("click", () => $("#attachmentInput").click());
$("#attachmentInput").addEventListener("change", (event) => {
  const [file] = event.currentTarget.files;
  if (!file) return;
  if (!allowedAttachmentTypes.has(file.type) || file.size > 25 * 1024 * 1024) {
    showChatFeedback("Choose a supported photo, video, audio, or document smaller than 25 MB.");
    event.currentTarget.value = "";
    return;
  }
  pendingAttachment = file;
  updateAttachmentPreview();
  $("#chatFeedback").hidden = true;
});
$("#emojiButton").addEventListener("click", openEmojiPicker);
$("#voiceCallButton").addEventListener("click", () => { void startCall("voice"); });
$("#videoCallButton").addEventListener("click", () => { void startCall("video"); });
$("#acceptCallButton").addEventListener("click", () => { void acceptIncomingCall(); });
$("#declineCallButton").addEventListener("click", () => { void finishCall(true, "reject"); });
$("#endCallButton").addEventListener("click", () => { void finishCall(true); });
$("#muteCallButton").addEventListener("click", () => {
  const tracks = activeCall?.localStream?.getAudioTracks() || [];
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled;
  tracks.forEach((track) => { track.enabled = enabled; });
  $("#muteCallButton").textContent = enabled ? "Mute" : "Unmute";
});
$("#toggleVideoButton").addEventListener("click", () => {
  const tracks = activeCall?.localStream?.getVideoTracks() || [];
  if (!tracks.length) return;
  const enabled = !tracks[0].enabled;
  tracks.forEach((track) => { track.enabled = enabled; });
  $("#toggleVideoButton").textContent = enabled ? "Turn camera off" : "Turn camera on";
});
$("#messageInput").addEventListener("input", (event) => {
  saveConversationDraft(activeChatId, event.currentTarget.value);
  sendTypingState(event.currentTarget.value.trim().length > 0);
});
$("#chatSearch").addEventListener("input", (event) => {
  window.clearTimeout(searchTimeout);
  const query = event.currentTarget.value.trim();
  searchTimeout = window.setTimeout(() => {
    void searchProfiles(query);
  }, 250);
});
$("#chatFilters").addEventListener("click", (event) => {
  const button = event.target.closest("button[data-chat-filter]");
  if (!button) return;
  chatFilter = button.dataset.chatFilter;
  renderChatList();
});
$("#composeButton").addEventListener("click", () => {
  chatFilter = "all";
  renderChatList();
  $("#chatSearch").focus();
  if (window.matchMedia("(max-width: 650px)").matches) {
    $("#chatSearch").scrollIntoView({ behavior: "smooth", block: "center" });
  }
});
$("#settingsButton").addEventListener("click", openProfileSettings);
$("#accountAvatar").addEventListener("click", openProfileSettings);
$("#notificationsButton").addEventListener("click", openNotifications);
$("#closeNotificationsButton").addEventListener("click", closeNotifications);
$("#notificationsBackdrop").addEventListener("click", closeNotifications);
$("#markNotificationsReadButton").addEventListener("click", () => { void markNotificationsRead(); });
$("#createGroupButton").addEventListener("click", openGroupCreator);
$("#closeGroupButton").addEventListener("click", closeGroupCreator);
$("#groupBackdrop").addEventListener("click", closeGroupCreator);
$("#groupForm").addEventListener("submit", (event) => { void createGroup(event); });
$("#closeGroupManageButton").addEventListener("click", closeGroupManager);
$("#groupManageBackdrop").addEventListener("click", closeGroupManager);
$("#groupRenameForm").addEventListener("submit", (event) => { void renameGroup(event); });
$("#addGroupMembersForm").addEventListener("submit", (event) => { void addGroupMembers(event); });
$("#groupAvatarInput").addEventListener("change", (event) => { void handleGroupAvatarChange(event); });
$("#openReportDashboardButton").addEventListener("click", () => { void openReportDashboard(); });
$("#closeAdminReportsButton").addEventListener("click", closeReportDashboard);
$("#adminReportsBackdrop").addEventListener("click", closeReportDashboard);
$("#closeSettingsButton").addEventListener("click", closeProfileSettings);
$("#settingsBackdrop").addEventListener("click", closeProfileSettings);
$("#profileForm").addEventListener("submit", (event) => { void saveProfile(event); });
$("#copyUsernameButton").addEventListener("click", () => { void copyUsername(); });
$("#avatarInput").addEventListener("change", handleAvatarSelection);
$("#changePasswordForm").addEventListener("submit", (event) => { void changePassword(event); });
$("#darkModeToggle").addEventListener("change", (event) => { setDarkMode(event.currentTarget.checked); });
$("#lastSeenToggle").addEventListener("change", (event) => { void updateLastSeenVisibility(event); });
$("#browserNotificationsToggle").addEventListener("change", (event) => { void updateBrowserNotifications(event); });
$("#messageSoundToggle").addEventListener("change", (event) => {
  localStorage.setItem(`chitchat-message-sound:${currentUser.id}`, event.currentTarget.checked ? "enabled" : "disabled");
});
$("#messageSearchButton").addEventListener("click", () => {
  const input = $("#messageSearchInput");
  input.hidden = !input.hidden;
  if (input.hidden) {
    messageSearchSequence += 1;
    window.clearTimeout(messageSearchTimeout);
    input.value = "";
    messageSearchResults = [];
    applyMessageSearch();
  } else {
    input.focus();
  }
});
$("#messageSearchInput").addEventListener("input", (event) => {
  const query = event.currentTarget.value.trim();
  window.clearTimeout(messageSearchTimeout);
  if (query.length < 2) {
    messageSearchSequence += 1;
    messageSearchResults = [];
    applyMessageSearch();
    return;
  }
  $("#messageSearchCount").textContent = "Searching…";
  messageSearchTimeout = window.setTimeout(() => {
    void searchFullHistory(query);
  }, 250);
});
$("#conversationOptionsButton").addEventListener("click", () => { void manageConversationOptions(); });
$("#forgotPasswordButton").addEventListener("click", () => { void handleForgotPassword(); });
$("#recoveryBackButton").addEventListener("click", () => { showAuth("login"); });
$("#backButton").addEventListener("click", () => {
  appShell.classList.remove("mobile-chat-open");
  $("#messageInput").blur();
});
$("#archivedToggle").addEventListener("click", () => {
  showingArchived = !showingArchived;
  renderChatList();
});
$("#navInbox").addEventListener("click", () => {
  showingArchived = false;
  renderChatList();
});
$("#navPeople").addEventListener("click", () => {
  showingArchived = false;
  chatFilter = "all";
  renderChatList();
  $("#chatSearch").focus();
});
$("#navArchived").addEventListener("click", () => {
  showingArchived = !showingArchived;
  renderChatList();
});
$("#markReadButton").addEventListener("click", async () => {
  const unread = conversations.filter((conversation) => !conversation.isArchived && conversation.unread > 0);
  await Promise.all(unread.map((conversation) => markConversationRead(conversation.id)));
});
$("#loadOlderButton").addEventListener("click", () => { void loadOlderMessages(); });
messageArea.addEventListener("scroll", () => {
  if (messageArea.scrollTop <= 24) void loadOlderMessages();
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
document.addEventListener("visibilitychange", () => {
  if (currentUser) void updateMyPresence();
});
window.addEventListener("pagehide", () => {
  if (currentUser) void updateMyPresence();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !$("#forwardModal").hidden) {
    closeForwardDialog();
    return;
  }
  if (event.key === "Escape" && !$("#notificationsModal").hidden) {
    closeNotifications();
    return;
  }
  if (event.key === "Escape" && !$("#adminReportsModal").hidden) {
    closeReportDashboard();
    return;
  }
  if (event.key === "Escape" && !$("#settingsModal").hidden) {
    closeProfileSettings();
    return;
  }
  if (event.key === "Escape" && !$("#groupManageModal").hidden) {
    closeGroupManager();
    return;
  }
  if (event.key === "Escape" && !$("#groupModal").hidden) {
    closeGroupCreator();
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
        blockedUsers = [];
        blockedContacts = [];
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
