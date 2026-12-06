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

function messagesSection(thread, side, otherName, about) {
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
  }).catch(function (err) {
    showError("portal-error", err.message);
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
// admin.html has a sidebar of views, chosen by the address's #hash:
// #intakes (every form, with comments and messages), #clients (a sheet of
// every account), #manage (status and deadline of each form), #access
// (block or delete accounts), #calendar (forms sent and edited, and
// deadlines, by day) and #client/<id> (one client's portal, as they see it,
// with Garo's controls). Every change Garo makes is sent to the API the
// moment he makes it; a "Saving..." / "Saved" note beside it says how it went.
var admin = document.getElementById("admin");
if (admin) {
  var VIEWS = {
    intakes: "Client intake forms",
    clients: "Clients",
    manage: "Manage intake forms",
    access: "Delete and block clients",
    calendar: "Calendar",
    client: "Client portal",
  };
  var filter = "new";
  var adminList = document.getElementById("admin-list");
  var filterButtons = document.querySelectorAll("[data-filter]");
  var openChats = [];
  var calMonth = new Date();
  calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth(), 1);
  var manageFilter = "all";
  var clientSort = { key: "createdAt", dir: -1 };
  var clientSearch = "";
  var routeId = 0;

  function stopChats(inside) {
    openChats = openChats.filter(function (chat) {
      if (inside && !inside.contains(chat.node)) return true;
      chat.stop();
      return false;
    });
  }

  function clientLink(client, text) {
    if (!client || !client.id) return el("span", null, text || (client && client.name) || "Deleted account");
    var a = el("a", "client-link", text || client.name);
    a.href = "#client/" + client.id;
    return a;
  }

  function mailLink(email) {
    var a = el("a", null, email);
    a.href = "mailto:" + email;
    return a;
  }

  // ----- Saving as you go -----
  function saveFlag() {
    var flag = el("span", "save-flag");
    flag.setAttribute("role", "status");
    return flag;
  }

  function autoSave(flag, request) {
    flag.className = "save-flag saving";
    flag.textContent = "Saving...";
    return request.then(function (data) {
      flag.className = "save-flag saved";
      flag.textContent = "Saved";
      return data;
    }, function (err) {
      flag.className = "save-flag failed";
      flag.textContent = "Not saved: " + err.message;
      throw err;
    });
  }

  function patchIntake(intake, body, flag) {
    return autoSave(flag, api("/admin/intakes/" + intake.id, { method: "PATCH", body: body })).then(function (data) {
      intake.status = data.intake.status;
      intake.deadline = data.intake.deadline;
      intake.statusChangedAt = data.intake.statusChangedAt;
      return data.intake;
    });
  }

  // The stage the client sees on their dashboard, saved when it changes.
  function stageControl(intake, name, onSaved) {
    var wrap = el("span", "auto-field");
    var select = el("select", "stage-select");
    select.setAttribute("aria-label", "Status for " + name);
    STAGES.forEach(function (key) {
      var option = el("option", null, STAGE_LABELS[key]);
      option.value = key;
      option.selected = key === intake.status;
      select.appendChild(option);
    });
    var flag = saveFlag();
    select.addEventListener("change", function () {
      var previous = intake.status;
      select.disabled = true;
      patchIntake(intake, { status: select.value }, flag).then(onSaved, function () {
        select.value = previous;
      }).then(function () {
        select.disabled = false;
      });
    });
    wrap.appendChild(select);
    wrap.appendChild(flag);
    return wrap;
  }

  // The form's deadline, saved when a date is picked; clearing it removes it.
  function deadlineControl(intake, name, onSaved) {
    var wrap = el("label", "auto-field deadline-field");
    wrap.appendChild(el("span", "deadline-label", "Deadline"));
    var input = el("input", "deadline-input");
    input.type = "date";
    input.value = intake.deadline || "";
    input.setAttribute("aria-label", "Deadline for " + name);
    var flag = saveFlag();
    input.addEventListener("change", function () {
      var previous = intake.deadline || "";
      if (input.value === previous) return;
      patchIntake(intake, { deadline: input.value || null }, flag).then(onSaved, function () {
        input.value = previous;
      });
    });
    wrap.appendChild(input);
    wrap.appendChild(flag);
    return wrap;
  }

  // Each form's conversation starts closed, so a long list does not open a
  // socket per form. Forms whose last message is from the client are flagged.
  function adminThread(item, thread, clientName) {
    var wrap = el("div", "thread-toggle");
    var info = item.messages || { count: 0 };
    var waiting = info.lastFrom === "client";
    var button = el("button", "pill", info.count ? "Open messages (" + info.count + ")" : "Message " + clientName);
    button.type = "button";
    wrap.appendChild(button);
    if (waiting) wrap.appendChild(el("span", "badge waiting", "Client waiting"));
    button.addEventListener("click", function () {
      var chat = messagesSection(thread, "garo", clientName);
      openChats.push(chat);
      wrap.replaceWith(chat.node);
      chat.start();
      chat.node.querySelector("textarea").focus();
    });
    return wrap;
  }

  // An intake card with Garo's controls: who sent it, status and deadline
  // (both saved as he changes them), his comments and the conversation.
  function adminIntakeCard(intake, comments, onSaved) {
    var client = intake.client || { name: "Deleted account", email: "" };
    var who = el("div", "intake-client");
    var nameBox = el("strong");
    nameBox.appendChild(clientLink(client));
    who.appendChild(nameBox);
    if (client.email) who.appendChild(mailLink(client.email));
    var controls = el("div", "intake-controls");
    var card;
    function saved(updated) {
      var badge = card.querySelector("header .badge");
      badge.className = "badge " + updated.status;
      badge.textContent = STAGE_LABELS[updated.status] || updated.status;
      showDeadline(card, updated.deadline);
      if (onSaved) onSaved(updated);
    }
    controls.appendChild(stageControl(intake, client.name, saved));
    controls.appendChild(deadlineControl(intake, client.name, saved));
    who.appendChild(controls);
    card = intakeCard(intake, who);
    card.appendChild(commentsSection(comments || [], intake.id));
    card.appendChild(adminThread(intake, "/intakes/" + intake.id, client.name));
    return card;
  }

  function adminConsultationCard(c) {
    var who = el("div", "intake-client");
    var client = c.client || { name: "Deleted account", email: "" };
    var nameBox = el("strong");
    nameBox.appendChild(clientLink(client));
    who.appendChild(nameBox);
    if (client.email) who.appendChild(mailLink(client.email));
    if (c.answers.phone) {
      var tel = el("a", null, c.answers.phone);
      tel.href = "tel:" + c.answers.phone.replace(/[^0-9+]/g, "");
      who.appendChild(tel);
    }
    var card = consultationCard(c, who);
    card.appendChild(adminThread(c, "/consultations/" + c.id, client.name));
    return card;
  }

  // ----- Intake forms -----
  function loadIntakes() {
    stopChats(adminList);
    filterButtons.forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.filter === filter)); });
    var query = filter === "all" ? "" : "?status=" + filter;
    return api("/admin/intakes" + query).then(function (data) {
      adminList.textContent = "";
      if (!data.intakes.length) adminList.appendChild(el("li", "empty", "No intake forms here."));
      data.intakes.forEach(function (intake) {
        adminList.appendChild(adminIntakeCard(intake, intake.comments));
      });
    });
  }

  function loadConsultations() {
    var consultList = document.getElementById("consult-list");
    return api("/admin/consultations").then(function (data) {
      consultList.textContent = "";
      if (!data.consultations.length) consultList.appendChild(el("li", "empty", "No consultation requests yet."));
      data.consultations.forEach(function (c) {
        consultList.appendChild(adminConsultationCard(c));
      });
    });
  }

  filterButtons.forEach(function (b) {
    b.addEventListener("click", function () {
      filter = b.dataset.filter;
      loadIntakes().catch(function (err) { showError("portal-error", err.message); });
    });
  });

  // ----- Sheets (clients, manage, access) -----
  function cell(content) {
    var td = el("td");
    if (content == null || content === "") td.appendChild(el("span", "muted", "None"));
    else if (typeof content === "string") td.textContent = content;
    else td.appendChild(content);
    return td;
  }

  function emptyRow(body, columns, text) {
    var tr = el("tr");
    var td = el("td", "empty-row", text);
    td.colSpan = columns;
    tr.appendChild(td);
    body.appendChild(tr);
  }

  function statusBadge(intake) {
    if (!intake) return null;
    return el("span", "badge " + intake.status, STAGE_LABELS[intake.status] || intake.status);
  }

  function accountBadge(client) {
    return el("span", "badge " + (client.blocked ? "blocked" : "active"), client.blocked ? "Blocked" : "Active");
  }

  function waitingBadge(client) {
    var waiting = (client.intake && client.intake.messages.lastFrom === "client") ||
      (client.consultation && client.consultation.messages.lastFrom === "client");
    return waiting ? el("span", "badge waiting", "Client waiting") : null;
  }

  // Columns of the clients sheet: label, text for sorting and the CSV, and
  // what the cell shows.
  var CLIENT_COLUMNS = [
    { key: "name", label: "Name", value: function (c) { return c.name; }, show: function (c) { return clientLink(c); } },
    { key: "email", label: "Email", value: function (c) { return c.email; }, show: function (c) { return mailLink(c.email); } },
    { key: "createdAt", label: "Joined", value: function (c) { return c.createdAt || ""; }, text: function (c) { return c.createdAt ? formatDate(c.createdAt) : ""; } },
    { key: "form", label: "Intake form", value: function (c) { return c.intake ? "Yes" : "No"; }, show: function (c) {
      return c.intake ? clientLink(c, "Open form") : null;
    } },
    { key: "taxYear", label: "Tax year", value: function (c) { return c.intake ? String(c.intake.taxYear) : ""; } },
    { key: "status", label: "Status", value: function (c) { return c.intake ? STAGE_LABELS[c.intake.status] : ""; },
      order: function (c) { return c.intake ? String(STAGES.indexOf(c.intake.status)) : ""; },
      show: function (c) { return statusBadge(c.intake); } },
    { key: "sent", label: "Form sent", value: function (c) { return c.intake ? c.intake.createdAt : ""; }, text: function (c) { return c.intake ? formatDate(c.intake.createdAt) : ""; } },
    { key: "edited", label: "Last edited", value: function (c) { return c.intake && c.intake.updatedAt || ""; }, text: function (c) { return c.intake && c.intake.updatedAt ? formatDate(c.intake.updatedAt) : ""; } },
    { key: "deadline", label: "Deadline", value: function (c) { return c.intake && c.intake.deadline || ""; }, text: function (c) { return c.intake ? formatDay(c.intake.deadline) : ""; } },
    { key: "consultation", label: "Consultation", value: function (c) { return c.consultation ? c.consultation.createdAt : ""; }, text: function (c) { return c.consultation ? formatDate(c.consultation.createdAt) : ""; } },
    { key: "messages", label: "Messages", value: function (c) { return waitingBadge(c) ? "Client waiting" : ""; }, show: waitingBadge },
    { key: "account", label: "Account", value: function (c) { return c.blocked ? "Blocked" : "Active"; }, show: accountBadge },
  ];

  function columnText(col, c) {
    return col.text ? col.text(c) : col.value(c);
  }

  function sortedClients(clients) {
    var col = CLIENT_COLUMNS.filter(function (c) { return c.key === clientSort.key; })[0] || CLIENT_COLUMNS[2];
    var order = col.order || col.value;
    return clients.slice().sort(function (a, b) {
      var x = String(order(a) || "").toLowerCase(), y = String(order(b) || "").toLowerCase();
      // Blank cells go last whichever way the column is sorted.
      if (!x !== !y) return x ? -1 : 1;
      return x < y ? -clientSort.dir : x > y ? clientSort.dir : 0;
    });
  }

  function matchesSearch(c) {
    var q = clientSearch.trim().toLowerCase();
    return !q || c.name.toLowerCase().indexOf(q) !== -1 || c.email.toLowerCase().indexOf(q) !== -1;
  }

  var clientsCache = [];

  function renderClientsSheet() {
    var table = document.getElementById("clients-table");
    table.textContent = "";
    var head = el("thead");
    var tr = el("tr");
    tr.appendChild(el("th", "row-num", "#"));
    CLIENT_COLUMNS.forEach(function (col) {
      var th = el("th");
      var button = el("button", "sort-button", col.label);
      button.type = "button";
      var sorted = clientSort.key === col.key;
      th.setAttribute("aria-sort", sorted ? (clientSort.dir > 0 ? "ascending" : "descending") : "none");
      if (sorted) button.appendChild(el("span", "sort-arrow", clientSort.dir > 0 ? " ▲" : " ▼"));
      button.addEventListener("click", function () {
        clientSort = { key: col.key, dir: sorted ? -clientSort.dir : 1 };
        renderClientsSheet();
      });
      th.appendChild(button);
      tr.appendChild(th);
    });
    head.appendChild(tr);
    table.appendChild(head);

    var body = el("tbody");
    var rows = sortedClients(clientsCache.filter(matchesSearch));
    rows.forEach(function (c, i) {
      var row = el("tr");
      if (c.blocked) row.className = "is-blocked";
      row.appendChild(el("td", "row-num", String(i + 1)));
      CLIENT_COLUMNS.forEach(function (col) {
        row.appendChild(cell(col.show ? col.show(c) : columnText(col, c)));
      });
      body.appendChild(row);
    });
    if (!rows.length) emptyRow(body, CLIENT_COLUMNS.length + 1, clientsCache.length ? "No clients match your search." : "No client accounts yet.");
    table.appendChild(body);
    document.getElementById("clients-count").textContent = rows.length + (rows.length === 1 ? " client" : " clients") +
      (rows.length !== clientsCache.length ? " of " + clientsCache.length : "");
  }

  function fetchClients() {
    return api("/admin/clients").then(function (data) {
      clientsCache = data.clients;
      return clientsCache;
    });
  }

  document.getElementById("clients-search").addEventListener("input", function (e) {
    clientSearch = e.target.value;
    renderClientsSheet();
  });

  // The sheet as a CSV file that opens in Excel. A cell starting with = + -
  // or @ gets a leading apostrophe so Excel never runs it as a formula.
  document.getElementById("clients-csv").addEventListener("click", function () {
    function csvCell(value) {
      var text = String(value == null ? "" : value);
      if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
      return '"' + text.replace(/"/g, '""') + '"';
    }
    var lines = [CLIENT_COLUMNS.map(function (col) { return csvCell(col.label); }).join(",")];
    sortedClients(clientsCache.filter(matchesSearch)).forEach(function (c) {
      lines.push(CLIENT_COLUMNS.map(function (col) {
        return csvCell(col.key === "form" ? (c.intake ? "Yes" : "No") : columnText(col, c));
      }).join(","));
    });
    var blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    var link = el("a");
    link.href = URL.createObjectURL(blob);
    link.download = "818-clients-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
  });

  function loadClients() {
    return fetchClients().then(renderClientsSheet);
  }

  // ----- Manage intake forms -----
  var manageButtons = document.querySelectorAll("[data-manage-filter]");
  manageButtons.forEach(function (b) {
    b.addEventListener("click", function () {
      manageFilter = b.dataset.manageFilter;
      renderManage();
    });
  });

  function renderManage() {
    manageButtons.forEach(function (b) { b.setAttribute("aria-pressed", String(b.dataset.manageFilter === manageFilter)); });
    var body = document.querySelector("#manage-table tbody");
    body.textContent = "";
    var rows = clientsCache.filter(function (c) {
      if (!c.intake) return false;
      if (manageFilter === "all") return true;
      if (manageFilter === "no-deadline") return !c.intake.deadline;
      return c.intake.status === manageFilter;
    });
    rows.forEach(function (c) {
      var tr = el("tr");
      var changed = el("td", null, c.intake.statusChangedAt ? formatDateTime(c.intake.statusChangedAt) : "");
      function saved(updated) {
        changed.textContent = updated.statusChangedAt ? formatDateTime(updated.statusChangedAt) : "";
      }
      tr.appendChild(cell(clientLink(c)));
      tr.appendChild(cell(String(c.intake.taxYear)));
      tr.appendChild(cell(formatDate(c.intake.createdAt) + (c.intake.updatedAt ? ", edited " + formatDate(c.intake.updatedAt) : "")));
      tr.appendChild(cell(stageControl(c.intake, c.name, saved)));
      tr.appendChild(cell(deadlineControl(c.intake, c.name, saved)));
      tr.appendChild(changed);
      body.appendChild(tr);
    });
    if (!rows.length) emptyRow(body, 6, "No intake forms here.");
  }

  function loadManage() {
    return fetchClients().then(renderManage);
  }

  // ----- Delete and block -----
  function renderAccess() {
    var body = document.querySelector("#access-table tbody");
    body.textContent = "";
    clientsCache.forEach(function (c) {
      var tr = el("tr");
      if (c.blocked) tr.className = "is-blocked";
      var account = cell(accountBadge(c));
      var actionsCell = el("td");
      var actions = el("div", "row-actions");
      actionsCell.appendChild(actions);
      var flag = saveFlag();
      var block = el("button", "mini-button", c.blocked ? "Unblock" : "Block");
      block.type = "button";
      block.addEventListener("click", function () {
        var blocking = !c.blocked;
        if (blocking && !confirm("Block " + c.name + "? They are logged out now and cannot log in until you unblock them.")) return;
        block.disabled = true;
        autoSave(flag, api("/admin/clients/" + c.id, { method: "PATCH", body: { blocked: blocking } })).then(function (data) {
          c.blocked = data.client.blocked;
          tr.className = c.blocked ? "is-blocked" : "";
          account.textContent = "";
          account.appendChild(accountBadge(c));
          block.textContent = c.blocked ? "Unblock" : "Block";
        }, function () {}).then(function () {
          block.disabled = false;
        });
      });
      var remove = el("button", "mini-button danger", "Delete");
      remove.type = "button";
      remove.addEventListener("click", function () {
        var typed = prompt("This permanently deletes " + c.name + "'s account, intake form, consultation, comments and messages. It cannot be undone.\n\nType DELETE to confirm.");
        if (typed == null) return;
        if (typed.trim() !== "DELETE") {
          alert("Nothing was deleted. Type DELETE in capital letters to confirm.");
          return;
        }
        remove.disabled = true;
        block.disabled = true;
        autoSave(flag, api("/admin/clients/" + c.id, { method: "DELETE" })).then(function () {
          clientsCache = clientsCache.filter(function (x) { return x !== c; });
          tr.remove();
          if (!clientsCache.length) emptyRow(body, 5, "No client accounts yet.");
        }, function () {
          remove.disabled = false;
          block.disabled = false;
        });
      });
      actions.appendChild(block);
      actions.appendChild(remove);
      actions.appendChild(flag);
      tr.appendChild(cell(clientLink(c)));
      tr.appendChild(cell(mailLink(c.email)));
      tr.appendChild(cell(statusBadge(c.intake)));
      tr.appendChild(account);
      tr.appendChild(actionsCell);
      body.appendChild(tr);
    });
    if (!clientsCache.length) emptyRow(body, 5, "No client accounts yet.");
  }

  function loadAccess() {
    return fetchClients().then(renderAccess);
  }

  // ----- Calendar -----
  var EVENT_TYPES = {
    created: "Form sent",
    edited: "Form edited",
    deadline: "Deadline",
    consult: "Consultation",
  };
  var EVENT_SHORT = { created: "Sent", edited: "Edited", deadline: "Deadline", consult: "Consult" };

  function dayKey(date) {
    return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
  }

  // Events by local day: "2026-12-04" -> [{ type, client }].
  function calendarEvents() {
    var byDay = {};
    function add(key, type, client) {
      (byDay[key] = byDay[key] || []).push({ type: type, client: client });
    }
    clientsCache.forEach(function (c) {
      if (c.intake) {
        add(dayKey(new Date(c.intake.createdAt)), "created", c);
        if (c.intake.updatedAt) add(dayKey(new Date(c.intake.updatedAt)), "edited", c);
        if (c.intake.deadline) add(c.intake.deadline, "deadline", c);
      }
      if (c.consultation) add(dayKey(new Date(c.consultation.createdAt)), "consult", c);
    });
    var order = Object.keys(EVENT_TYPES);
    Object.keys(byDay).forEach(function (key) {
      byDay[key].sort(function (a, b) { return order.indexOf(a.type) - order.indexOf(b.type); });
    });
    return byDay;
  }

  function renderCalendar() {
    document.getElementById("cal-month").textContent = calMonth.toLocaleDateString("en-US", { month: "long", year: "numeric" });
    var grid = document.getElementById("cal-grid");
    grid.textContent = "";
    ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].forEach(function (d) {
      grid.appendChild(el("div", "cal-weekday", d));
    });
    var events = calendarEvents();
    var today = dayKey(new Date());
    var start = new Date(calMonth.getFullYear(), calMonth.getMonth(), 1 - calMonth.getDay());
    var count = 0;
    for (var i = 0; i < 42; i++) {
      var day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      // Stop after the week that holds the last day of the month.
      if (i % 7 === 0 && i > 0 && day.getMonth() !== calMonth.getMonth()) break;
      var key = dayKey(day);
      var list = events[key] || [];
      var inMonth = day.getMonth() === calMonth.getMonth();
      var box = el("div", "cal-day" + (inMonth ? "" : " outside") + (key === today ? " today" : "") + (list.length ? "" : " no-events"));
      var num = el("span", "cal-num");
      num.appendChild(el("span", "cal-short", String(day.getDate())));
      num.appendChild(el("span", "cal-long", day.toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" })));
      box.appendChild(num);
      list.forEach(function (event) {
        var link = el("a", "cal-event " + event.type);
        link.href = "#client/" + event.client.id;
        link.appendChild(el("span", "cal-type", EVENT_SHORT[event.type]));
        link.appendChild(el("span", "cal-name", event.client.name));
        link.title = EVENT_TYPES[event.type] + ": " + event.client.name + " (" + event.client.email + ")";
        box.appendChild(link);
        if (inMonth) count++;
      });
      grid.appendChild(box);
    }
    var summary = document.getElementById("cal-summary");
    summary.textContent = count ? count + (count === 1 ? " event" : " events") + " this month." : "Nothing this month.";
  }

  function moveMonth(step) {
    calMonth = step === 0 ? new Date(new Date().getFullYear(), new Date().getMonth(), 1)
      : new Date(calMonth.getFullYear(), calMonth.getMonth() + step, 1);
    renderCalendar();
  }
  document.getElementById("cal-prev").addEventListener("click", function () { moveMonth(-1); });
  document.getElementById("cal-next").addEventListener("click", function () { moveMonth(1); });
  document.getElementById("cal-today").addEventListener("click", function () { moveMonth(0); });

  function loadCalendar() {
    return fetchClients().then(renderCalendar);
  }

  // ----- One client's portal -----
  var TRACKER_LABELS = ["Take the form", "Received by Garo", "Garo answers", "Final solution"];

  function statusTracker(status) {
    var list = el("ol", "status-steps");
    list.setAttribute("aria-label", "Intake progress");
    var progress = status ? STAGES.indexOf(status) + 1 : 0;
    TRACKER_LABELS.forEach(function (label, i) {
      var step = el("li", i < progress ? "done" : i === progress ? "current" : "");
      if (i === progress) step.setAttribute("aria-current", "step");
      var dot = el("span", "step-dot");
      dot.setAttribute("aria-hidden", "true");
      step.appendChild(dot);
      step.appendChild(el("span", "step-label", label));
      list.appendChild(step);
    });
    return list;
  }

  function loadClient(id, current) {
    var box = document.getElementById("client-view");
    box.textContent = "";
    box.appendChild(el("p", "muted", "Loading..."));
    return api("/admin/clients/" + id).then(function (data) {
      if (current !== routeId) return;
      var c = data.client;
      document.getElementById("view-title").textContent = c.name;
      box.textContent = "";

      var info = el("div", "client-info");
      info.appendChild(mailLink(c.email));
      if (c.createdAt) info.appendChild(el("span", null, "Joined " + formatDate(c.createdAt)));
      info.appendChild(accountBadge(c));
      var manage = el("a", "client-link", "Block or delete");
      manage.href = "#access";
      info.appendChild(manage);
      box.appendChild(info);
      box.appendChild(el("p", "comments-hint", "This is " + c.name + "'s portal as they see it on their dashboard, with your controls added. Changes save as you make them."));

      var tracker = statusTracker(data.intake && data.intake.status);
      box.appendChild(tracker);

      box.appendChild(el("h2", null, "Intake form"));
      var intakes = el("ul", "intake-list");
      if (data.intake) {
        intakes.appendChild(adminIntakeCard(data.intake, data.comments, function (updated) {
          var next = statusTracker(updated.status);
          tracker.replaceWith(next);
          tracker = next;
        }));
      } else {
        intakes.appendChild(el("li", "empty", c.name + " has not sent an intake form yet."));
      }
      box.appendChild(intakes);

      box.appendChild(el("h2", null, "Free consultation"));
      var consults = el("ul", "intake-list");
      if (data.consultation) consults.appendChild(adminConsultationCard(data.consultation));
      else consults.appendChild(el("li", "empty", "No free consultation request."));
      box.appendChild(consults);
    }, function (err) {
      if (current !== routeId) return;
      box.textContent = "";
      throw err;
    });
  }

  // ----- Sidebar routing -----
  var LOADERS = {
    intakes: function () { return Promise.all([loadIntakes(), loadConsultations()]); },
    clients: loadClients,
    manage: loadManage,
    access: loadAccess,
    calendar: loadCalendar,
    client: loadClient,
  };

  function route() {
    var hash = location.hash.replace(/^#/, "");
    var match = /^client\/([a-f0-9]{24})$/.exec(hash);
    var view = match ? "client" : (VIEWS[hash] && hash !== "client" ? hash : "intakes");
    var current = ++routeId;
    stopChats();
    showError("portal-error", "");
    document.querySelectorAll(".admin-view").forEach(function (section) {
      section.hidden = section.id !== "view-" + view;
    });
    document.querySelectorAll(".admin-sidebar a").forEach(function (a) {
      if (a.dataset.view === (view === "client" ? "clients" : view)) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    document.getElementById("view-title").textContent = VIEWS[view];
    document.title = VIEWS[view] + " | 818 Accounting Serve";
    LOADERS[view](match && match[1], current).catch(function (err) {
      if (current === routeId) showError("portal-error", err.message);
    });
  }

  requireLogin("admin").then(function (user) {
    watchIdle();
    document.getElementById("user-name").textContent = user.name;
    admin.hidden = false;
    window.addEventListener("hashchange", function () {
      route();
      admin.scrollIntoView({ block: "start" });
    });
    route();
  }).catch(function (err) {
    showError("portal-error", err.message);
  });
}
