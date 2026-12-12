// 818 Accounting Serve: client portal (login, signup, dashboard, intake, admin).
// Loaded after main.js, which defines API_BASE. These pages only decide what
// to show; the API checks every permission.

var PORTAL_OFF = "The client portal is not available yet. Please call 310-941-1144 or email " + CONTACT_EMAIL + ".";
var UNREACHABLE = "Could not reach the client portal. Please try again, or call 310-941-1144.";

// Keep in sync with SENSITIVE in worker/src/intake.js.
var SENSITIVE = [/\b\d{3}[-\s]\d{2}[-\s]\d{4}\b/, /\d{9,}/, /\b(?:\d{4}[-\s]){3}\d{4}\b/];
var SENSITIVE_MESSAGE = "Please remove Social Security, bank or account numbers from your notes. Garo will ask for those separately.";

var LABELS = {
  taxYear: "Tax year",
  filingStatus: "Filing status",
  dependents: "Dependents",
  incomeSources: "Income",
  businessType: "Business type",
  caResident: "Lived in California",
  multiState: "Income in more than one state",
  homeowner: "Owns a home",
  letters: "IRS or FTB letters",
  services: "Services wanted",
  notes: "Notes",
};

// Free consultation answers (pages/consultation.html, worker/src/consultation.js).
var CONSULT_LABELS = {
  filing: "Filing status",
  work: "Income from",
  business: "Business setup",
  income: "Household income",
  help: "Wants help with",
  plans: "Plans this year",
  phone: "Phone",
  notes: "Notes",
};

// Intake progress, in order. Keep in sync with STAGES in worker/src/api.js.
var STAGES = ["new", "reviewed", "answered", "final"];
var STAGE_LABELS = { new: "Sent", reviewed: "Received by Garo", answered: "Garo answered", final: "Final solution" };

// A session ends after this long with no activity. Keep in sync with
// IDLE_MINUTES in worker/src/auth.js, which is what actually enforces it.
var IDLE_MINUTES = 10;
var IDLE_MS = IDLE_MINUTES * 60000;
var EXPIRED_MESSAGE = "Your session has expired. Please log in again.";

var never = new Promise(function () {});

// Answers from the free consultation (pages/consultation.html), kept in this
// tab's sessionStorage until the person has an account. The dashboard sends
// them to POST /consultation and clears them.
var PENDING_KEY = "pending-consultation";
function pendingConsultation() {
  try { return JSON.parse(sessionStorage.getItem(PENDING_KEY) || "null"); } catch (e) { return null; }
}
function clearPendingConsultation() {
  try { sessionStorage.removeItem(PENDING_KEY); } catch (e) {}
}

function currentPage() {
  return location.pathname.split("/").pop();
}

// Sends the person to the login page, which shows EXPIRED_MESSAGE and brings
// them back here after they log in.
function sessionExpired() {
  location.replace("login.html?expired=1&next=" + encodeURIComponent(currentPage()));
  return never;
}

function api(path, options) {
  options = options || {};
  if (!API_BASE) return Promise.reject(new Error(PORTAL_OFF));
  return fetch(API_BASE + path, {
    method: options.method || "GET",
    credentials: "include",
    headers: options.body ? { "Content-Type": "application/json" } : {},
    body: options.body ? JSON.stringify(options.body) : undefined,
  }).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (data) {
      if (res.ok) return data;
      if (res.status === 401 && data.code === "session_expired") return sessionExpired();
      var err = new Error(data.error || "Something went wrong. Please try again.");
      err.status = res.status;
      throw err;
    });
  }, function () {
    throw new Error(UNREACHABLE);
  });
}

function homeFor(user) {
  return user.role === "admin" ? "admin.html" : "dashboard.html";
}

// Only bare page names, so ?next= cannot send people to another site.
function nextPage(fallback) {
  var next = new URLSearchParams(location.search).get("next");
  return next && /^[a-z-]+\.html$/.test(next) ? next : fallback;
}

// Resolves with the user, or sends them to the right page and never resolves.
function requireLogin(role) {
  return api("/auth/me").then(function (data) {
    if (role && data.user.role !== role) {
      location.replace(homeFor(data.user));
      return never;
    }
    return data.user;
  }, function (err) {
    if (err.status === 401) {
      location.replace("login.html?next=" + encodeURIComponent(currentPage()));
      return never;
    }
    throw err;
  });
}

// Runs on pages that need a login. Any click, key or scroll counts as
// activity and, at most once a minute, tells the API so it keeps the session
// alive (typing a long form does not time out). The first interaction after
// IDLE_MINUTES of nothing goes to the login page instead of doing anything.
// The last activity time is shared through localStorage, so using the portal
// in one tab keeps the others from timing out.
var ACTIVE_KEY = "portal-last-active";
function watchIdle() {
  var lastActive = Date.now();
  var lastPing = Date.now();
  function stored() {
    try { return Number(localStorage.getItem(ACTIVE_KEY)) || 0; } catch (e) { return 0; }
  }
  function store(time) {
    try { localStorage.setItem(ACTIVE_KEY, String(time)); } catch (e) {}
  }
  store(lastActive);
  function onActivity(e) {
    var now = Date.now();
    if (now - Math.max(lastActive, stored()) > IDLE_MS) {
      if (e.cancelable) e.preventDefault();
      e.stopImmediatePropagation();
      sessionExpired();
      return;
    }
    lastActive = now;
    store(now);
    if (now - lastPing > 60000) {
      lastPing = now;
      api("/auth/me").catch(function () {});
    }
  }
  ["pointerdown", "keydown", "input", "change", "submit", "wheel", "touchstart"].forEach(function (type) {
    window.addEventListener(type, onActivity, { capture: true, passive: type === "wheel" || type === "touchstart" });
  });
}

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function showError(id, message) {
  var box = document.getElementById(id);
  if (box) box.textContent = message;
}

function formatDate(iso) {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
}

// A deadline is a plain "YYYY-MM-DD" date, so it is read as that day here
// rather than as midnight UTC (which is the day before in California).
function parseDay(day) {
  var p = String(day).split("-");
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

function formatDay(day) {
  return day ? parseDay(day).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "";
}

// The deadline line under an intake card's dates (empty when there is none).
function showDeadline(card, deadline) {
  var line = card.querySelector(".intake-deadline");
  if (!line) return;
  line.textContent = deadline ? "Deadline " + formatDay(deadline) : "";
  line.hidden = !deadline;
}

// One intake as a card: date, status and every answer. Uses textContent only,
// so nothing a client types can run as HTML.
function intakeCard(intake, extra) {
  var card = el("li", "intake-item");
  var head = el("header");
  var title = el("div");
  title.appendChild(el("strong", null, intake.answers.taxYear + " tax year"));
  var dates = "Sent " + formatDate(intake.createdAt);
  if (intake.updatedAt) dates += ", edited " + formatDate(intake.updatedAt);
  title.appendChild(el("small", null, dates));
  title.appendChild(el("small", "intake-deadline"));
  head.appendChild(title);
  head.appendChild(el("span", "badge " + intake.status, STAGE_LABELS[intake.status] || intake.status));
  card.appendChild(head);
  showDeadline(card, intake.deadline);
  if (extra) card.appendChild(extra);

  var list = el("dl", "answers");
  Object.keys(LABELS).forEach(function (key) {
    var value = intake.answers[key];
    if (key === "taxYear" || value == null || value === "") return;
    list.appendChild(el("dt", null, LABELS[key]));
    list.appendChild(el("dd", null, Array.isArray(value) ? value.join(", ") || "None" : String(value)));
  });
  card.appendChild(list);
  return card;
}

// One free consultation request as a card. textContent only, as above.
function consultationCard(c, extra) {
  var card = el("li", "intake-item");
  var head = el("header");
  var title = el("div");
  title.appendChild(el("strong", null, "Free consultation"));
  title.appendChild(el("small", null, "Sent " + formatDate(c.createdAt)));
  head.appendChild(title);
  card.appendChild(head);
  if (extra) card.appendChild(extra);
  var list = el("dl", "answers");
  Object.keys(CONSULT_LABELS).forEach(function (key) {
    var value = c.answers[key];
    if (value == null || value === "") return;
    if (key === "income") value = "About $" + value.toLocaleString("en-US") + (value >= 500000 ? "+" : "");
    list.appendChild(el("dt", null, CONSULT_LABELS[key]));
    list.appendChild(el("dd", null, Array.isArray(value) ? value.join(", ") : String(value)));
  });
  card.appendChild(list);
  return card;
}

function formatDateTime(iso) {
  return new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
}

var COMMENT_SENSITIVE = "Please do not put Social Security, bank or account numbers in comments.";

// Garo's comments on a client's intake. With an intakeId (admin page) each
// comment gets a Delete button and there is a box to add one; without it
// (client dashboard) the list is read-only. textContent only, as above.
function commentsSection(comments, intakeId) {
  var editable = Boolean(intakeId);
  var box = el("section", "comments");
  box.appendChild(el("h3", null, editable ? "Comments for the client" : "Comments from Garo"));
  if (editable) box.appendChild(el("p", "comments-hint", "The client sees these on their dashboard."));
  var list = el("ul", "comment-list");
  var empty = el("li", "empty", editable ? "No comments yet." : "Garo has not added any comments yet.");
  var error = el("p", "portal-error");
  error.setAttribute("role", "alert");
  box.appendChild(list);

  function refreshEmpty() {
    if (list.querySelector(".comment")) {
      if (empty.parentNode) empty.remove();
    } else {
      list.appendChild(empty);
    }
  }

  function addItem(comment) {
    var item = el("li", "comment");
    item.appendChild(el("p", null, comment.body));
    var meta = el("div", "comment-meta");
    meta.appendChild(el("small", null, formatDateTime(comment.createdAt)));
    if (editable) {
      var remove = el("button", "link-button", "Delete");
      remove.type = "button";
      remove.addEventListener("click", function () {
        if (!confirm("Delete this comment? The client will no longer see it.")) return;
        remove.disabled = true;
        api("/admin/comments/" + comment.id, { method: "DELETE" }).then(function () {
          item.remove();
          refreshEmpty();
        }, function (err) {
          error.textContent = err.message;
          remove.disabled = false;
        });
      });
      meta.appendChild(remove);
    }
    item.appendChild(meta);
    list.appendChild(item);
  }

  comments.forEach(addItem);
  refreshEmpty();

  if (editable) {
    var form = el("form", "form comment-form");
    var label = el("label", null, "Add a comment");
    var text = el("textarea");
    text.name = "body";
    text.maxLength = 2000;
    text.required = true;
    text.placeholder = "What you need from the client, or what you recommend";
    label.appendChild(text);
    form.appendChild(label);
    form.appendChild(error);
    var send = el("button", "pill", "Add comment");
    send.type = "submit";
    form.appendChild(send);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var body = text.value.trim();
      if (!body) return;
      if (SENSITIVE.some(function (re) { return re.test(body); })) {
        error.textContent = COMMENT_SENSITIVE;
        return;
      }
      error.textContent = "";
      send.disabled = true;
      api("/admin/intakes/" + intakeId + "/comments", { method: "POST", body: { body: body } }).then(function (data) {
        addItem(data.comment);
        refreshEmpty();
        text.value = "";
      }, function (err) {
        error.textContent = err.message;
      }).then(function () {
        send.disabled = false;
      });
    });
    box.appendChild(form);
  } else {
    box.appendChild(error);
  }
  return box;
}

// ---------- Live messages ----------
// A conversation between the client and Garo on one intake form or free
// consultation request. thread is "/intakes/<id>" or "/consultations/<id>".
// Messages are sent with POST <thread>/messages and arrive over a WebSocket
// (<thread>/live) the moment either side sends one, along with typing
// notices and whether the other side has the conversation open. Whenever the
// socket (re)connects, the page first fetches anything it missed, with
// passive=1 so this automatic traffic never keeps an idle session alive.
// side is "client" or "garo"; otherName is who the person is talking to.
// textContent only, as above.
var MESSAGE_SENSITIVE = "Please do not put Social Security, bank or account numbers in messages.";

function liveUrl(thread) {
  return API_BASE.replace(/^http/, "ws") + thread + "/live";
}

// options.onMessage(message) runs for each message from the other side (the
// admin page uses it to mark the conversation read while it is open).
function messagesSection(thread, side, otherName, about, options) {
  options = options || {};
  var box = el("section", "thread");
  var head = el("div", "thread-head");
  head.appendChild(el("h3", null, "Messages with " + otherName));
  var status = el("span", "thread-status", "Connecting...");
  head.appendChild(status);
  box.appendChild(head);
  box.appendChild(el("p", "comments-hint", side === "garo"
    ? "The client sees these on their dashboard right away."
    : "Ask Garo anything about " + (about || "this form") + ". Never send Social Security, bank or account numbers here."));

  var list = el("ol", "message-list");
  list.setAttribute("aria-live", "polite");
  var empty = el("li", "empty", "No messages yet.");
  list.appendChild(empty);
  box.appendChild(list);
  var typing = el("p", "thread-typing");
  box.appendChild(typing);

  var form = el("form", "form message-form");
  var text = el("textarea");
  text.name = "body";
  text.maxLength = 2000;
  text.rows = 2;
  text.required = true;
  text.placeholder = "Write a message";
  text.setAttribute("aria-label", "Message to " + otherName);
  form.appendChild(text);
  var send = el("button", "pill", "Send");
  send.type = "submit";
  form.appendChild(send);
  var error = el("p", "portal-error");
  error.setAttribute("role", "alert");
  form.appendChild(error);
  box.appendChild(form);

  var seen = {};
  var lastAt = null;
  var socket = null;
  var stopped = false;
  var retries = 0;
  var retryTimer = null;
  var pingTimer = null;
  var typingTimer = null;
  var lastTypingSent = 0;
  var otherOnline = false;
  var connected = false;

  function showStatus() {
    if (!connected) return;
    status.textContent = otherOnline ? otherName + " is here now" : "Live";
    status.classList.toggle("online", otherOnline);
  }

  function add(message) {
    if (seen[message.id]) return;
    seen[message.id] = true;
    if (!lastAt || message.createdAt > lastAt) lastAt = message.createdAt;
    if (empty.parentNode) empty.remove();
    var mine = message.from === side;
    var item = el("li", "message " + (mine ? "mine" : "theirs"));
    item.appendChild(el("p", null, message.body));
    item.appendChild(el("small", null, (mine ? "You" : otherName) + ", " + formatDateTime(message.createdAt)));
    // Kept in time order even if a catch-up and a push arrive out of order.
    var next = Array.prototype.find.call(list.querySelectorAll(".message"), function (m) {
      return m.dataset.at > message.createdAt;
    });
    item.dataset.at = message.createdAt;
    list.insertBefore(item, next || null);
    if (!mine) typing.textContent = "";
    if (!mine && options.onMessage) options.onMessage(message);
    var nearBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 120;
    if (mine || nearBottom) list.scrollTop = list.scrollHeight;
  }

  function catchUp() {
    var query = "?passive=1" + (lastAt ? "&after=" + encodeURIComponent(lastAt) : "");
    return api(thread + "/messages" + query).then(function (data) {
      data.messages.forEach(add);
    });
  }

  function retryLater() {
    connected = false;
    status.classList.remove("online");
    if (stopped) return;
    status.textContent = "Reconnecting...";
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connect, Math.min(30000, 1000 * Math.pow(2, retries++)));
  }

  function openSocket() {
    if (stopped) return;
    try {
      socket = new WebSocket(liveUrl(thread));
    } catch (e) {
      retryLater();
      return;
    }
    socket.onopen = function () {
      retries = 0;
      connected = true;
      showStatus();
      clearInterval(pingTimer);
      pingTimer = setInterval(function () {
        if (socket && socket.readyState === 1) socket.send("ping");
      }, 30000);
    };
    socket.onmessage = function (e) {
      if (e.data === "pong") return;
      var event;
      try { event = JSON.parse(e.data); } catch (err) { return; }
      if (event.type === "message") add(event.message);
      else if (event.type === "presence") {
        otherOnline = Boolean(event.online && event.online[side === "garo" ? "client" : "garo"]);
        showStatus();
      } else if (event.type === "typing") {
        typing.textContent = otherName + " is typing...";
        clearTimeout(typingTimer);
        typingTimer = setTimeout(function () { typing.textContent = ""; }, 4000);
      }
    };
    socket.onclose = function () {
      clearInterval(pingTimer);
      socket = null;
      // Code 4000 is the room asking for a fresh session check: reconnect now.
      retryLater();
    };
  }

  // A failed catch-up for an expired session sends the person to the login
  // page (api() does that); any other failure just tries again later.
  function connect() {
    if (stopped) return;
    catchUp().then(openSocket, function (err) {
      if (err.status === 404) {
        status.textContent = "Unavailable";
        stopped = true;
        return;
      }
      retryLater();
    });
  }

  text.addEventListener("input", function () {
    var now = Date.now();
    if (socket && socket.readyState === 1 && now - lastTypingSent > 3000) {
      lastTypingSent = now;
      socket.send(JSON.stringify({ type: "typing" }));
    }
  });
  // Enter sends; Shift+Enter starts a new line.
  text.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var body = text.value.trim();
    if (!body) return;
    if (SENSITIVE.some(function (re) { return re.test(body); })) {
      error.textContent = MESSAGE_SENSITIVE;
      return;
    }
    error.textContent = "";
    send.disabled = true;
    api(thread + "/messages", { method: "POST", body: { body: body } }).then(function (data) {
      add(data.message);
      text.value = "";
    }, function (err) {
      error.textContent = err.message;
    }).then(function () {
      send.disabled = false;
      text.focus();
    });
  });

  return {
    node: box,
    textarea: text,
    start: connect,
    stop: function () {
      stopped = true;
      clearTimeout(retryTimer);
      clearInterval(pingTimer);
      if (socket) socket.close(1000);
    },
  };
}

// Logout buttons on any portal page.
document.querySelectorAll("[data-logout]").forEach(function (button) {
  button.addEventListener("click", function () {
    api("/auth/logout", { method: "POST", body: {} }).catch(function () {}).then(function () {
      location.href = "login.html";
    });
  });
});

function submitting(form, busy) {
  var button = form.querySelector("button[type=submit]");
  if (button) button.disabled = busy;
}

// ---------- Log in ----------
var loginForm = document.getElementById("login-form");
if (loginForm) {
  if (!API_BASE) showError("portal-error", PORTAL_OFF);
  else if (new URLSearchParams(location.search).get("expired")) showError("portal-error", EXPIRED_MESSAGE);
  // Garo leaves the email blank and enters his password plus his daily
  // admin code. The code box appears once a password is typed
  // with no email, so clients (who type their email first) never see it.
  var codeRow = document.getElementById("code-row");
  var toggleCode = function () {
    codeRow.hidden = !(!loginForm.elements.email.value.trim() && loginForm.elements.password.value);
  };
  loginForm.elements.email.addEventListener("input", toggleCode);
  loginForm.elements.password.addEventListener("input", toggleCode);
  loginForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var email = loginForm.elements.email.value.trim();
    var password = loginForm.elements.password.value;
    var code = loginForm.elements.code.value.replace(/\s/g, "");
    showError("portal-error", "");
    submitting(loginForm, true);
    // The API decides who is an admin; this only picks the route.
    var request = email
      ? api("/auth/login", { method: "POST", body: { email: email, password: password } })
      : api("/auth/admin-login", { method: "POST", body: { password: password, code: code } });
    request.then(function (data) {
      location.href = nextPage(homeFor(data.user));
    }, function (err) {
      showError("portal-error", err.message);
      submitting(loginForm, false);
    });
  });
}

// ---------- Sign up ----------
var signupForm = document.getElementById("signup-form");
if (signupForm) {
  if (!API_BASE) showError("portal-error", PORTAL_OFF);
  // Coming from the free consultation: fill in the name and email they gave,
  // and log in sends them to the dashboard, which saves the answers.
  var pending = pendingConsultation();
  if (pending) {
    document.getElementById("consult-note").hidden = false;
    if (pending.name) signupForm.elements.name.value = pending.name;
    if (pending.email) signupForm.elements.email.value = pending.email;
    document.querySelectorAll('a[href="login.html"]').forEach(function (a) { a.href = "login.html?next=dashboard.html"; });
  }
  signupForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var f = signupForm.elements;
    if (f.password.value !== f.confirm.value) {
      showError("portal-error", "The passwords do not match.");
      return;
    }
    showError("portal-error", "");
    submitting(signupForm, true);
    api("/auth/signup", {
      method: "POST",
      body: { name: f.name.value, email: f.email.value, password: f.password.value },
    }).then(function () {
      location.href = pendingConsultation() ? "dashboard.html" : "intake.html";
    }, function (err) {
      showError("portal-error", err.message);
      submitting(signupForm, false);
    });
  });
}

// ---------- Client dashboard ----------
var dashboard = document.getElementById("dashboard");
if (dashboard) {
  requireLogin("client").then(function (user) {
    watchIdle();
    document.getElementById("user-name").textContent = user.name;
    var params = new URLSearchParams(location.search);
    if (params.get("sent")) document.getElementById("sent-note").hidden = false;
    if (params.get("saved")) document.getElementById("saved-note").hidden = false;
    var pending = pendingConsultation();
    if (!pending) return;
    return api("/consultation", { method: "POST", body: pending.answers }).then(function () {
      clearPendingConsultation();
      document.getElementById("consult-saved-note").hidden = false;
    }, function (err) {
      // Bad answers will not get better on a retry, so drop them; a network
      // error keeps them for the next visit to the dashboard in this tab.
      if (err.status === 400) clearPendingConsultation();
      showError("portal-error", "Your consultation answers could not be saved: " + err.message);
    });
  }).then(function () {
    return api("/intake");
  }).then(function (data) {
    var intake = data.intake;

    // Steps before this one are done: none without a form, one once it is
    // sent, and one more for each stage Garo moves it to.
    var progress = intake ? STAGES.indexOf(intake.status) + 1 : 0;
    document.querySelectorAll("#status-steps li").forEach(function (step, i) {
      step.classList.toggle("done", i < progress);
      step.classList.toggle("current", i === progress);
      if (i === progress) step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
    });

    document.getElementById("replace-warning").hidden = !intake;
    var list = document.getElementById("intake-list");
    list.textContent = "";
    if (!intake) {
      list.appendChild(el("li", "empty", "You have not sent an intake form yet."));
      return;
    }
    var actions = el("div", "intake-actions");
    var edit = el("a", "pill", "Edit");
    edit.href = "intake.html?edit=1";
    edit.setAttribute("aria-label", "Edit your intake form");
    actions.appendChild(edit);
    var card = intakeCard(intake);
    card.appendChild(commentsSection(data.comments || []));
    var chat = messagesSection("/intakes/" + intake.id, "client", "Garo");
    card.appendChild(chat.node);
    card.appendChild(actions);
    list.appendChild(card);
    chat.start();
  }).then(function () {
    return api("/consultation");
  }).then(function (data) {
    if (!data.consultation) return;
    // Chat with Garo about the consultation, so someone who has not sent an
    // intake form yet can still talk to him.
    var card = consultationCard(data.consultation);
    var chat = messagesSection("/consultations/" + data.consultation.id, "client", "Garo", "your consultation");
    card.appendChild(chat.node);
    document.getElementById("consult-list").appendChild(card);
    document.getElementById("consult-section").hidden = false;
    chat.start();
  }).then(function () {
    return api("/my/cases");
  }).then(function (data) {
    showMyDocuments(data.cases);
    // Requests Garo opened himself have their own conversation here.
    var others = data.cases.filter(function (c) { return c.source === "manual"; });
    var list = document.getElementById("case-list");
    others.forEach(function (c) {
      var card = el("li", "intake-item");
      var head = el("header");
      head.appendChild(el("strong", null, c.title));
      card.appendChild(head);
      var chat = messagesSection(c.thread, "client", "Garo", c.title);
      card.appendChild(chat.node);
      list.appendChild(card);
      chat.start();
    });
    document.getElementById("cases-section").hidden = !others.length;
  }).catch(function (err) {
    showError("portal-error", err.message);
  });
}

// The document checklist Garo set on the client's cases: what is needed,
// the upload link, and a button to say each one was sent.
var CLIENT_DOC_LABELS = { requested: "Needed", uploaded: "Sent, Garo is reviewing", accepted: "Accepted", rejected: "Please send again" };

function showMyDocuments(cases) {
  var box = document.getElementById("docs-list");
  if (!box) return;
  box.textContent = "";
  var withDocs = cases.filter(function (c) { return c.documents && c.documents.length; });
  document.getElementById("docs-section").hidden = !withDocs.length;
  withDocs.forEach(function (c) {
    var card = el("div", "intake-item my-docs");
    var head = el("header");
    head.appendChild(el("strong", null, c.title));
    if (c.uploadLink) {
      var link = el("a", "pill", "Open the secure upload page");
      link.href = c.uploadLink;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      head.appendChild(link);
    }
    card.appendChild(head);
    if (!c.uploadLink) card.appendChild(el("p", "comments-hint", "Garo will send you a secure link for uploading these."));
    var list = el("ul", "doc-list");
    c.documents.forEach(function (d) {
      var li = el("li", "doc doc-" + d.status);
      var main = el("div", "doc-main");
      main.appendChild(el("strong", null, d.label + (d.required ? "" : " (optional)")));
      if (d.description) main.appendChild(el("small", "muted", d.description));
      if (d.rejectionReason) main.appendChild(el("small", "overdue", "Garo: " + d.rejectionReason));
      li.appendChild(main);
      var meta = el("div", "doc-meta");
      meta.appendChild(el("span", "badge doc-status " + d.status, CLIENT_DOC_LABELS[d.status]));
      if (d.dueDate && d.status !== "accepted") meta.appendChild(el("small", "muted", "due " + formatDay(d.dueDate)));
      li.appendChild(meta);
      if (d.status === "requested" || d.status === "rejected") {
        var actions = el("div", "row-actions");
        var sent = el("button", "mini-button", "I sent this");
        sent.type = "button";
        sent.setAttribute("aria-label", "I sent " + d.label);
        var error = el("span", "portal-error");
        error.setAttribute("role", "alert");
        sent.addEventListener("click", function () {
          sent.disabled = true;
          error.textContent = "";
          api("/documents/" + d.id + "/sent", { method: "POST", body: {} }).then(function () {
            return api("/my/cases").then(function (data) { showMyDocuments(data.cases); });
          }, function (err) {
            error.textContent = err.message;
            sent.disabled = false;
          });
        });
        actions.appendChild(sent);
        actions.appendChild(error);
        li.appendChild(actions);
      }
      list.appendChild(li);
    });
    card.appendChild(list);
    box.appendChild(card);
  });
}

// ---------- Intake form ----------
var intakeForm = document.getElementById("intake-form");
if (intakeForm) {
  // The last four tax years, newest first, so the form never needs a yearly edit.
  var years = document.getElementById("tax-years");
  var thisYear = new Date().getFullYear();
  for (var y = thisYear; y > thisYear - 4; y--) {
    var label = el("label", "choice");
    var input = el("input");
    input.type = "radio";
    input.name = "taxYear";
    input.value = y;
    input.required = true;
    label.appendChild(input);
    label.appendChild(el("span", null, String(y)));
    years.appendChild(label);
  }

  // Business type only matters when "Business" is checked.
  var businessBox = intakeForm.querySelector('input[name=incomeSources][value="Business"]');
  var businessType = document.getElementById("business-type");
  businessBox.addEventListener("change", function () {
    businessType.hidden = !businessBox.checked;
    businessType.querySelectorAll("input").forEach(function (i) { i.required = businessBox.checked; });
  });

  // intake.html?edit=1 fills the form with the client's current answers and
  // saves them in place; otherwise sending creates a new form that replaces it.
  var editing = new URLSearchParams(location.search).get("edit") === "1";

  function fill(answers) {
    // A saved year older than the four listed still needs a choice to show.
    if (!intakeForm.querySelector('input[name=taxYear][value="' + answers.taxYear + '"]')) {
      var old = years.firstChild.cloneNode(true);
      old.querySelector("input").value = answers.taxYear;
      old.querySelector("span").textContent = String(answers.taxYear);
      years.appendChild(old);
    }
    intakeForm.querySelectorAll("input[type=radio], input[type=checkbox]").forEach(function (i) {
      var value = answers[i.name];
      i.checked = Array.isArray(value) ? value.indexOf(i.value) !== -1 : value != null && String(value) === i.value;
    });
    intakeForm.elements.dependents.value = answers.dependents;
    intakeForm.elements.notes.value = answers.notes || "";
    businessBox.dispatchEvent(new Event("change"));
  }

  requireLogin("client").then(function () {
    watchIdle();
    if (!editing) return;
    return api("/intake").then(function (data) {
      if (!data.intake) {
        editing = false;
        return;
      }
      fill(data.intake.answers);
      document.querySelector(".portal h1").textContent = "Edit your intake form";
      intakeForm.querySelector("button[type=submit]").firstChild.textContent = "Save Changes ";
    });
  }).then(function () {
    intakeForm.hidden = false;
  }).catch(function (err) {
    showError("portal-error", err.message);
  });

  intakeForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var f = intakeForm.elements;
    function checked(name) {
      return Array.prototype.filter.call(intakeForm.querySelectorAll('input[name="' + name + '"]'), function (i) {
        return i.checked;
      }).map(function (i) { return i.value; });
    }
    var answers = {
      taxYear: Number(f.taxYear.value),
      filingStatus: f.filingStatus.value,
      dependents: Number(f.dependents.value),
      incomeSources: checked("incomeSources"),
      caResident: f.caResident.value,
      multiState: f.multiState.value,
      homeowner: f.homeowner.value,
      letters: f.letters.value,
      services: checked("services"),
      notes: f.notes.value.trim(),
    };
    if (answers.incomeSources.indexOf("Business") !== -1) answers.businessType = f.businessType.value;
    if (!answers.incomeSources.length) {
      showError("intake-error", "Please choose at least one kind of income.");
      return;
    }
    if (SENSITIVE.some(function (re) { return re.test(answers.notes); })) {
      showError("intake-error", SENSITIVE_MESSAGE);
      f.notes.focus();
      return;
    }
    showError("intake-error", "");
    submitting(intakeForm, true);
    api("/intake", { method: editing ? "PUT" : "POST", body: answers }).then(function () {
      location.href = editing ? "dashboard.html?saved=1" : "dashboard.html?sent=1";
    }, function (err) {
      showError("intake-error", err.message);
      submitting(intakeForm, false);
    });
  });
}

// ---------- Accountant view ----------
// admin.html is run by src/js/admin.js, loaded after this file. It uses the
// helpers above (api, el, intakeCard, consultationCard, commentsSection,
// messagesSection, ...).
