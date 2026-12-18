import { renderMessageContent } from "/format.js";
import { formatWait, getRetryAfterSeconds } from "/retry.js";

const form = document.querySelector("#chat-form");
const input = document.querySelector("#message-input");
const conversation = document.querySelector("#conversation");
const notice = document.querySelector("#notice");
const sendButton = form.querySelector("button[type='submit']");

// Must match HISTORY_MAX_MESSAGES in src/config.ts (the server trims to that anyway).
const MAX_HISTORY_MESSAGES = 8;
let history = [];

// While rate-limited, Send stays disabled until this time (ms since the epoch).
let cooldownUntil = 0;
let cooldownTimer;

function isCoolingDown() {
  return Date.now() < cooldownUntil;
}

// Disable Send and show a countdown until the server's retry time has passed.
function startCooldown(seconds) {
  cooldownUntil = Date.now() + seconds * 1000;
  clearInterval(cooldownTimer);
  sendButton.disabled = true;
  // The server's message is already announced in the conversation; don't announce every tick.
  notice.setAttribute("aria-live", "off");

  const tick = () => {
    const remaining = (cooldownUntil - Date.now()) / 1000;
    if (remaining <= 0) {
      clearInterval(cooldownTimer);
      notice.setAttribute("aria-live", "polite");
      notice.textContent = "You can send messages again.";
      sendButton.disabled = false;
      return;
    }
    notice.textContent = `You can send another message in ${formatWait(remaining)}.`;
  };
  tick();
  cooldownTimer = setInterval(tick, 1000);
}

// Add a safely rendered message and an optional link to human support.
function addMessage(role, content, handoff = false) {
  const article = document.createElement("article");
  article.className = `message ${role === "user" ? "user-message" : "assistant-message"}`;

  const label = document.createElement("span");
  label.className = "message-label";
  label.textContent = role === "user" ? "You" : "Concierge";

  article.append(label);

  let linkCount = 0;
  if (role === "user") {
    const paragraph = document.createElement("p");
    paragraph.textContent = content;
    article.append(paragraph);
  } else {
    // Assistant replies may contain lists, bold text and links.
    linkCount = renderMessageContent(document, article, content).links;
  }

  // Only add the generic support link when the reply doesn't already link somewhere.
  if (handoff && linkCount === 0) {
    const link = document.createElement("a");
    link.className = "handoff-link";
    link.href = "https://codeyourfuture.io/";
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Contact CodeYourFuture";
    article.append(link);
  }

  conversation.append(article);
  conversation.scrollTop = conversation.scrollHeight;
  return article;
}

// Show immediate feedback while the model is generating its reply.
function addTypingIndicator() {
  const article = document.createElement("article");
  article.className = "message assistant-message typing-message";

  const label = document.createElement("span");
  label.className = "message-label";
  label.textContent = "Concierge";

  const status = document.createElement("p");
  status.className = "typing-status";
  status.setAttribute("role", "status");
  status.textContent = "Thinking";

  const dots = document.createElement("span");
  dots.className = "typing-dots";
  dots.setAttribute("aria-hidden", "true");
  for (let index = 0; index < 3; index += 1) {
    dots.append(document.createElement("span"));
  }

  status.append(dots);
  article.append(label, status);
  conversation.append(article);
  conversation.scrollTop = conversation.scrollHeight;
  return article;
}

// Send one user turn, update the visible transcript, and keep only recent history.
async function sendMessage(message) {
  const trimmed = message.trim();
  // Enter and repeated clicks cannot get round the countdown.
  if (trimmed.length === 0 || isCoolingDown()) return;

  input.value = "";
  notice.textContent = "";
  sendButton.disabled = true;
  input.disabled = true;
  const userMessage = addMessage("user", trimmed);
  const typingIndicator = addTypingIndicator();

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ message: trimmed, history: { messages: history } }),
    });
    let finalData;
    try {
      finalData = await response.json();
    } catch {
      throw new Error("The concierge returned an invalid response. Please try again.");
    }
    if (!response.ok) {
      const waitSeconds = getRetryAfterSeconds(response.status, response.headers.get("retry-after"), finalData);
      if (waitSeconds !== undefined) startCooldown(waitSeconds);
      throw new Error(finalData.error ?? "The message could not be sent.");
    }

    typingIndicator.remove();
    userMessage.querySelector("p").textContent = finalData.safeUserMessage;
    addMessage("assistant", finalData.result.reply, finalData.result.handoff);
    history = [
      ...history,
      { role: "user", content: finalData.safeUserMessage },
      { role: "assistant", content: finalData.result.reply },
    ].slice(-MAX_HISTORY_MESSAGES);

    if (finalData.piiRedacted) {
      notice.textContent = "We removed contact or identifying details before processing your message.";
    }
  } catch (error) {
    typingIndicator.remove();
    addMessage(
      "assistant",
      error instanceof Error && error.message !== "Failed to fetch"
        ? error.message
        : "I can't connect to the concierge right now. Please visit the [CodeYourFuture website](https://codeyourfuture.io/) or [Signposts](https://signposts.codeyourfuture.io/) for support.",
      error instanceof Error && error.message === "Failed to fetch",
    );
  } finally {
    sendButton.disabled = isCoolingDown();
    input.disabled = false;
    input.focus();
  }
}

// Stop the browser's normal form submission and send the current message instead.
form.addEventListener("submit", (event) => {
  event.preventDefault();
  void sendMessage(input.value);
});

// Enter sends the message.
// Shift+Enter inserts a new line.
input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});