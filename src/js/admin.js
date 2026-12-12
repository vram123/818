// 818 Accounting Serve: Garo's admin page (pages/admin.html). Loaded after
// main.js, chat.js and portal.js, whose helpers it uses. The API checks every
// permission; this page only decides what to show.
//
// Views are picked by the address's #hash: #view, #view/<id>, #view/<id>/<tab>
// and an optional ?query (for example #cases?queue=waiting_on_me). Every
// change Garo makes is sent to the API the moment he makes it; a "Saving..."
// / "Saved" note beside it says how it went.
(function () {
  var admin = document.getElementById("admin");
  if (!admin) return;

  // Keep in sync with CASE_STATUSES in worker/src/cases.js.
  var STATUS_LABELS = {
    new: "New",
    contacted: "Contacted",
    consult_booked: "Consult booked",
    docs_needed: "Docs needed",
    in_progress: "In progress",
    solution_delivered: "Solution delivered",
    closed: "Closed",
    on_hold: "On hold",
    declined: "Declined",
  };
  var CASE_STATUSES = Object.keys(STATUS_LABELS);
  var PRIORITY_LABELS = { low: "Low", normal: "Normal", high: "High" };
  var SOURCE_LABELS = { intake_form: "Intake form", free_consultation: "Free consultation", manual: "Added by Garo" };
  var QUEUE_LABELS = {
    "": "All cases",
    new: "New requests",
    waiting_on_me: "Waiting on me",
    waiting_on_client: "Waiting on client",
    docs_missing: "Docs missing",
    solutions_due: "Solutions due",
  };

  var openChats = [];
  var routeId = 0;
  // Sections of the Settings view: { order, render(box) -> promise }.
  var SETTINGS_SECTIONS = [];
  var hashParams = new URLSearchParams("");

  // ---------- Small helpers ----------
  function stopChats() {
    openChats.forEach(function (chat) { chat.stop(); });
    openChats = [];
  }

  function clientLink(client, text) {
    if (!client || !client.id) return el("span", null, text || (client && client.name) || "Deleted account");
    var a = el("a", "client-link", text || client.name);
    a.href = "#client/" + client.id;
    return a;
  }

  function caseLink(c, text) {
    var a = el("a", "client-link", text || c.title);
    a.href = "#case/" + c.id;
    return a;
  }

  function mailLink(email) {
    var a = el("a", null, email);
    a.href = "mailto:" + email;
    return a;
  }

  function telLink(phone) {
    var a = el("a", null, phone);
    a.href = "tel:" + phone.replace(/[^0-9+]/g, "");
    return a;
  }

  function ageText(iso) {
    if (!iso) return "";
    var days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
    if (days <= 0) {
      var hours = Math.floor((Date.now() - new Date(iso).getTime()) / 3600000);
      return hours <= 0 ? "Just now" : hours + (hours === 1 ? " hour" : " hours");
    }
    return days + (days === 1 ? " day" : " days");
  }

  function statusBadge(status) {
    return el("span", "badge status-" + status, STATUS_LABELS[status] || status);
  }

  function caseBadges(c) {
    var wrap = el("span", "case-badges");
    if (c.clientWaiting) wrap.appendChild(el("span", "badge waiting", "Client waiting"));
    if (c.unread) wrap.appendChild(el("span", "badge unread", c.unread + " unread"));
    if (c.priority === "high") wrap.appendChild(el("span", "badge priority-high", "High priority"));
    if (c.docsMissing) wrap.appendChild(el("span", "badge docs", c.docsMissing + " docs missing"));
    if (c.isTest) wrap.appendChild(el("span", "badge test", "Test"));
    if (c.archivedAt) wrap.appendChild(el("span", "badge archived", "Archived"));
    return wrap;
  }

  function query(params) {
    var parts = Object.keys(params).filter(function (k) { return params[k] !== "" && params[k] != null && params[k] !== false; })
      .map(function (k) { return encodeURIComponent(k) + "=" + encodeURIComponent(params[k] === true ? "1" : params[k]); });
    return parts.length ? "?" + parts.join("&") : "";
  }

  // A <select> of labelled choices.
  function selectBox(labels, value, ariaLabel, className) {
    var select = el("select", className || "stage-select");
    select.setAttribute("aria-label", ariaLabel);
    Object.keys(labels).forEach(function (key) {
      var option = el("option", null, labels[key]);
      option.value = key;
      option.selected = key === value;
      select.appendChild(option);
    });
    return select;
  }

  function emptyState(text, action) {
    var box = el("div", "empty-state");
    box.appendChild(el("p", null, text));
    if (action) box.appendChild(action);
    return box;
  }

  function loading(box) {
    box.textContent = "";
    box.appendChild(el("p", "muted", "Loading..."));
  }

  // ---------- Saving as you go ----------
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

  // A control that saves one field of a case as soon as it changes, then
  // calls onSaved with the updated case. Puts the old value back on failure.
  function caseField(c, field, control, flag, onSaved) {
    control.addEventListener("change", function () {
      var previous = c[field] == null ? "" : c[field];
      var value = control.value;
      if (value === previous) return;
      var body = {};
      body[field] = field === "deadline" && !value ? null : value;
      control.disabled = true;
      autoSave(flag, api("/admin/cases/" + c.id, { method: "PATCH", body: body })).then(function (data) {
        Object.assign(c, data.case);
        if (onSaved) onSaved(data.case);
      }, function () {
        control.value = previous;
      }).then(function () {
        control.disabled = false;
      });
    });
    return control;
  }

  function fieldWrap(labelText, control, flag) {
    var wrap = el("label", "auto-field");
    if (labelText) wrap.appendChild(el("span", "field-label", labelText));
    wrap.appendChild(control);
    if (flag) wrap.appendChild(flag);
    return wrap;
  }

  // ---------- Cases: board and list ----------
  var caseState = { mode: "board", q: "", priority: "", source: "", queue: "", status: "", tests: false, archived: false, sort: "newest" };
  var casesTimer = null;

  function casesQuery(extra) {
    var p = {
      q: caseState.q.trim(),
      priority: caseState.priority,
      source: caseState.source,
      queue: caseState.queue,
      tests: caseState.tests,
      archived: caseState.archived,
    };
    if (caseState.mode === "list") {
      p.status = caseState.status;
      p.sort = caseState.sort;
    }
    return query(Object.assign(p, extra || {}));
  }

  function buildCaseTools(box, reload) {
    var tools = el("div", "case-tools");

    var modes = el("div", "filters view-toggle");
    modes.setAttribute("role", "group");
    modes.setAttribute("aria-label", "Show cases as");
    [["board", "Board"], ["list", "List"]].forEach(function (m) {
      var b = el("button", null, m[1]);
      b.type = "button";
      b.setAttribute("aria-pressed", String(caseState.mode === m[0]));
      b.addEventListener("click", function () {
        caseState.mode = m[0];
        reload();
      });
      modes.appendChild(b);
    });
    tools.appendChild(modes);

    var search = el("input");
    search.type = "search";
    search.placeholder = "Search name, email, phone or title";
    search.setAttribute("aria-label", "Search cases");
    search.value = caseState.q;
    search.addEventListener("input", function () {
      caseState.q = search.value;
      clearTimeout(casesTimer);
      casesTimer = setTimeout(reload, 300);
    });
    tools.appendChild(search);

    function filterSelect(key, labels, aria) {
      var s = selectBox(labels, caseState[key], aria, "tool-select");
      s.addEventListener("change", function () {
        caseState[key] = s.value;
        reload();
      });
      tools.appendChild(s);
    }
    filterSelect("queue", QUEUE_LABELS, "Show");
    filterSelect("source", Object.assign({ "": "Any source" }, SOURCE_LABELS), "Source");
    filterSelect("priority", Object.assign({ "": "Any priority" }, PRIORITY_LABELS), "Priority");
    if (caseState.mode === "list") filterSelect("status", Object.assign({ "": "Any status" }, STATUS_LABELS), "Status");

    function check(key, text) {
      var label = el("label", "tool-check");
      var input = el("input");
      input.type = "checkbox";
      input.checked = caseState[key];
      input.addEventListener("change", function () {
        caseState[key] = input.checked;
        reload();
      });
      label.appendChild(input);
      label.appendChild(el("span", null, text));
      tools.appendChild(label);
    }
    check("tests", "Show test records");
    check("archived", "Show archived");

    var add = el("button", "pill", "New case");
    add.type = "button";
    add.addEventListener("click", function () { newCaseForm(box, reload); });
    tools.appendChild(add);
    return tools;
  }

  // A small form to open a case by hand for an existing client.
  function newCaseForm(box, reload, presetClient) {
    // box: where the form goes (after its first child); presetClient skips the client list.
    var old = document.getElementById("new-case-form");
    if (old) { old.remove(); return; }
    var form = el("form", "form inline-form");
    form.id = "new-case-form";
    var error = el("p", "portal-error");
    error.setAttribute("role", "alert");
    var clientSelect = el("select");
    clientSelect.name = "clientId";
    clientSelect.required = true;
    var title = el("input");
    title.name = "title";
    title.required = true;
    title.maxLength = 200;
    title.placeholder = "For example: 2025 amended return";
    var priority = selectBox(PRIORITY_LABELS, "normal", "Priority");
    form.appendChild(fieldWrap("Client", clientSelect));
    form.appendChild(fieldWrap("Title", title));
    form.appendChild(fieldWrap("Priority", priority));
    var submit = el("button", "pill", "Open case");
    submit.type = "submit";
    form.appendChild(submit);
    form.appendChild(error);
    box.insertBefore(form, box.children[1] || null);
    function fill(clients) {
      clients.filter(function (c) { return !c.archivedAt; }).forEach(function (c) {
        var o = el("option", null, c.name + " (" + c.email + ")");
        o.value = c.id;
        o.selected = presetClient && presetClient.id === c.id;
        clientSelect.appendChild(o);
      });
      if (!clientSelect.options.length) error.textContent = "There are no client accounts yet.";
    }
    if (presetClient) fill([presetClient]);
    else fetchClients().then(fill, function (err) { error.textContent = err.message; });
    title.focus();
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      submit.disabled = true;
      error.textContent = "";
      api("/admin/cases", { method: "POST", body: { clientId: clientSelect.value, title: title.value, priority: priority.value } }).then(function (data) {
        location.hash = "#case/" + data.case.id;
      }, function (err) {
        error.textContent = err.message;
        submit.disabled = false;
      });
    });
  }

  function loadCases(arg, current) {
    var box = document.getElementById("cases-body");
    if (hashParams.get("queue") != null) {
      caseState.queue = QUEUE_LABELS[hashParams.get("queue")] ? hashParams.get("queue") : "";
      caseState.mode = hashParams.get("mode") === "board" ? "board" : "list";
      hashParams = new URLSearchParams("");
    }
    function reload() {
      var focused = document.activeElement && document.activeElement.type === "search";
      box.textContent = "";
      box.appendChild(buildCaseTools(box, reload));
      var area = el("div", "cases-area");
      box.appendChild(area);
      if (focused) {
        var s = box.querySelector("input[type=search]");
        s.focus();
        s.setSelectionRange(s.value.length, s.value.length);
      }
      loading(area);
      return (caseState.mode === "board" ? renderBoard(area, current) : renderList(area, current, 0)).catch(function (err) {
        area.textContent = "";
        area.appendChild(el("p", "portal-error", err.message));
      });
    }
    return reload();
  }

  function caseCard(c, onMove) {
    var card = el("li", "case-card" + (c.priority === "high" ? " high" : ""));
    card.draggable = true;
    card.tabIndex = 0;
    card.dataset.id = c.id;
    card.setAttribute("aria-describedby", "board-help");
    var top = el("div", "case-card-top");
    top.appendChild(caseLink(c, c.client ? c.client.name : c.title));
    top.appendChild(el("small", "muted", ageText(c.createdAt)));
    card.appendChild(top);
    card.appendChild(el("p", "case-card-title", c.title === SOURCE_LABELS[c.source] ? c.title : c.title + " · " + SOURCE_LABELS[c.source]));
    if (c.helpWanted && c.helpWanted.length) card.appendChild(el("p", "case-card-help", c.helpWanted.join(", ")));
    var badges = caseBadges(c);
    if (badges.childNodes.length) card.appendChild(badges);
    var flag = saveFlag();
    card.appendChild(flag);
    card.addEventListener("dragstart", function (e) {
      e.dataTransfer.setData("text/plain", c.id);
      e.dataTransfer.effectAllowed = "move";
      card.classList.add("dragging");
    });
    card.addEventListener("dragend", function () { card.classList.remove("dragging"); });
    // Left and right arrows move the card to the previous or next column.
    card.addEventListener("keydown", function (e) {
      if (e.target !== card || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      e.preventDefault();
      var i = CASE_STATUSES.indexOf(c.status) + (e.key === "ArrowRight" ? 1 : -1);
      if (i >= 0 && i < CASE_STATUSES.length) onMove(c, CASE_STATUSES[i], true);
    });
    card._flag = flag;
    return card;
  }

  function renderBoard(area, current) {
    return api("/admin/cases" + casesQuery({ limit: 200, sort: "oldest" })).then(function (data) {
      if (current !== routeId) return;
      area.textContent = "";
      var help = el("p", "comments-hint", "Drag a card to another column to change its status, or focus a card and press the left or right arrow key. Changes save right away.");
      help.id = "board-help";
      area.appendChild(help);
      if (data.total > data.cases.length) area.appendChild(el("p", "notice warning", "Showing the oldest " + data.cases.length + " of " + data.total + " cases. Narrow the filters to see the rest."));
      var board = el("div", "board");
      var columns = {};
      var byId = {};
      CASE_STATUSES.forEach(function (status) {
        var col = el("section", "board-col");
        col.setAttribute("aria-label", STATUS_LABELS[status]);
        var head = el("h3", null, STATUS_LABELS[status] + " ");
        var count = el("span", "board-count", "0");
        head.appendChild(count);
        col.appendChild(head);
        var list = el("ul", "board-list");
        col.appendChild(list);
        col.addEventListener("dragover", function (e) {
          e.preventDefault();
          col.classList.add("drop");
        });
        col.addEventListener("dragleave", function () { col.classList.remove("drop"); });
        col.addEventListener("drop", function (e) {
          e.preventDefault();
          col.classList.remove("drop");
          var c = byId[e.dataTransfer.getData("text/plain")];
          if (c && c.status !== status) move(c, status, false);
        });
        columns[status] = { list: list, count: count };
        board.appendChild(col);
      });
      function recount() {
        CASE_STATUSES.forEach(function (s) {
          var n = columns[s].list.querySelectorAll(".case-card").length;
          columns[s].count.textContent = String(n);
          var empty = columns[s].list.querySelector(".board-empty");
          if (!n && !empty) columns[s].list.appendChild(el("li", "board-empty", "Nothing here"));
          if (n && empty) empty.remove();
        });
      }
      function move(c, status, keepFocus) {
        var card = area.querySelector('.case-card[data-id="' + c.id + '"]');
        var from = c.status;
        columns[status].list.appendChild(card);
        c.status = status;
        recount();
        if (keepFocus) card.focus();
        autoSave(card._flag, api("/admin/cases/" + c.id, { method: "PATCH", body: { status: status } })).catch(function () {
          c.status = from;
          columns[from].list.appendChild(card);
          recount();
          if (keepFocus) card.focus();
        });
      }
      data.cases.forEach(function (c) {
        byId[c.id] = c;
        columns[c.status].list.appendChild(caseCard(c, move));
      });
      recount();
      area.appendChild(board);
      if (!data.total) area.appendChild(emptyState("No cases match these filters. New intake forms and consultation requests appear here automatically, or open one with New case."));
    });
  }

  var LIST_SORTS = { newest: "Newest first", oldest: "Oldest first", updated: "Recently updated", deadline: "Deadline", waiting: "Client waiting first" };

  function renderList(area, current, offset) {
    return api("/admin/cases" + casesQuery({ limit: 50, offset: offset })).then(function (data) {
      if (current !== routeId) return;
      if (!offset) {
        area.textContent = "";
        var sortRow = el("div", "sheet-tools");
        var sort = selectBox(LIST_SORTS, caseState.sort, "Sort cases", "tool-select");
        sort.addEventListener("change", function () {
          caseState.sort = sort.value;
          renderList(area, routeId, 0);
        });
        sortRow.appendChild(sort);
        sortRow.appendChild(el("span", "sheet-count", data.total + (data.total === 1 ? " case" : " cases")));
        area.appendChild(sortRow);
        var wrap = el("div", "sheet-wrap");
        var table = el("table", "sheet case-sheet");
        var head = el("thead");
        var tr = el("tr");
        ["Client", "Case", "Source", "Wants help with", "Status", "Priority", "Deadline", "Age", ""].forEach(function (h) { tr.appendChild(el("th", null, h)); });
        head.appendChild(tr);
        table.appendChild(head);
        table.appendChild(el("tbody"));
        wrap.appendChild(table);
        area.appendChild(wrap);
      }
      var body = area.querySelector(".case-sheet tbody");
      data.cases.forEach(function (c) { body.appendChild(caseRow(c)); });
      if (!data.total) {
        var tr2 = el("tr");
        var td = el("td", "empty-row", "No cases match these filters. Try Show: All, or clear the search.");
        td.colSpan = 9;
        tr2.appendChild(td);
        body.appendChild(tr2);
      }
      var more = area.querySelector(".load-more");
      if (more) more.remove();
      if (data.nextOffset != null) {
        more = el("button", "mini-button load-more", "Load more");
        more.type = "button";
        more.addEventListener("click", function () { renderList(area, current, data.nextOffset); });
        area.appendChild(more);
      }
    });
  }

  function caseRow(c) {
    var tr = el("tr");
    if (c.archivedAt) tr.className = "is-blocked";
    function td(content) {
      var cell = el("td");
      if (content == null || content === "") cell.appendChild(el("span", "muted", "None"));
      else if (typeof content === "string") cell.textContent = content;
      else cell.appendChild(content);
      tr.appendChild(cell);
      return cell;
    }
    td(c.client ? clientLink(c.client) : "Deleted account");
    td(caseLink(c));
    td(SOURCE_LABELS[c.source]);
    td((c.helpWanted || []).join(", "));
    var statusFlag = saveFlag();
    var status = caseField(c, "status", selectBox(STATUS_LABELS, c.status, "Status for " + c.title), statusFlag);
    td(fieldWrap(null, status, statusFlag));
    var prFlag = saveFlag();
    td(fieldWrap(null, caseField(c, "priority", selectBox(PRIORITY_LABELS, c.priority, "Priority for " + c.title), prFlag), prFlag));
    var dlFlag = saveFlag();
    var dl = el("input", "deadline-input");
    dl.type = "date";
    dl.value = c.deadline || "";
    dl.setAttribute("aria-label", "Deadline for " + c.title);
    td(fieldWrap(null, caseField(c, "deadline", dl, dlFlag), dlFlag));
    td(ageText(c.createdAt));
    td(caseBadges(c));
    return tr;
  }

  // ---------- One case ----------
  var EVENT_TEXT = {
    created: function (e) { return e.payload.source === "manual" ? "Case opened" : "Request received" + (e.payload.backfilled ? " (from before cases existed)" : ""); },
    status_changed: function (e) { return "Status: " + (STATUS_LABELS[e.payload.from] || e.payload.from) + " → " + (STATUS_LABELS[e.payload.to] || e.payload.to); },
    priority_changed: function (e) { return "Priority: " + PRIORITY_LABELS[e.payload.to]; },
    deadline_changed: function (e) { return e.payload.to ? "Deadline set to " + formatDay(e.payload.to) : "Deadline cleared"; },
    title_changed: function (e) { return "Renamed to " + e.payload.to; },
    upload_link_changed: function (e) { return e.payload.set ? "Upload link set" : "Upload link removed"; },
    archived: function (e) { return "Archived" + (e.payload.reason ? " (" + e.payload.reason + ")" : ""); },
    restored: function () { return "Restored"; },
    intake_edited: function () { return "Client edited the intake form"; },
    message_sent: function (e) { return e.payload.from === "client" ? "Client sent a message" : e.payload.automated ? "Automatic message sent" : "You sent a message"; },
    notification_sent: function () { return "Client emailed: new message waiting"; },
    note_added: function () { return "Note added"; },
    task_added: function (e) { return "Task added: " + (e.payload.title || ""); },
    task_done: function (e) { return "Task done: " + (e.payload.title || ""); },
    doc_requested: function (e) { return "Document requested: " + e.payload.label; },
    doc_sent: function (e) { return "Client says they sent: " + e.payload.label; },
    doc_accepted: function (e) { return "Document accepted: " + e.payload.label; },
    doc_rejected: function (e) { return "Document sent back: " + e.payload.label; },
    doc_reminder: function () { return "Reminder about documents sent"; },
    checklist_applied: function (e) { return "Checklist applied: " + e.payload.name; },
  };

  function eventText(e) {
    return EVENT_TEXT[e.type] ? EVENT_TEXT[e.type](e) : e.type;
  }

  function timelineList(items) {
    var list = el("ol", "timeline");
    if (!items.length) list.appendChild(el("li", "empty", "Nothing yet."));
    items.forEach(function (item) {
      var li = el("li", "timeline-item " + (item.kind || ""));
      li.appendChild(el("span", "timeline-text", item.text));
      li.appendChild(el("small", "muted", formatDateTime(item.at)));
      list.appendChild(li);
    });
    return list;
  }

  // Sections other phases add to the case page: function (box, data, refresh).
  var CASE_SECTIONS = [];

  function openThread(c, about) {
    var name = c.client ? c.client.name : "the client";
    function markRead() {
      api("/admin/cases/" + c.id + "/read", { method: "POST", body: {} }).catch(function () {});
    }
    var chat = messagesSection(c.thread, "garo", name, about, { onMessage: markRead });
    openChats.push(chat);
    markRead();
    return chat;
  }

  function loadCase(id, current) {
    var box = document.getElementById("case-body");
    loading(box);
    return api("/admin/cases/" + id).then(function (data) {
      if (current !== routeId) return;
      var c = data.case;
      document.getElementById("view-title").textContent = c.title;
      document.title = c.title + " | 818 Accounting Serve";
      box.textContent = "";

      var info = el("div", "client-info");
      if (c.client) {
        info.appendChild(clientLink(c.client));
        info.appendChild(mailLink(c.client.email));
        if (c.client.phone) info.appendChild(telLink(c.client.phone));
      }
      info.appendChild(el("span", "muted", SOURCE_LABELS[c.source] + ", opened " + formatDate(c.createdAt)));
      info.appendChild(caseBadges(c));
      box.appendChild(info);

      var controls = el("div", "case-controls");
      var titleFlag = saveFlag();
      var title = el("input", "text-input");
      title.value = c.title;
      title.maxLength = 200;
      controls.appendChild(fieldWrap("Title", caseField(c, "title", title, titleFlag, function (u) {
        document.getElementById("view-title").textContent = u.title;
      }), titleFlag));
      var sFlag = saveFlag();
      controls.appendChild(fieldWrap("Status", caseField(c, "status", selectBox(STATUS_LABELS, c.status, "Status"), sFlag, docsPrompt), sFlag));
      var pFlag = saveFlag();
      controls.appendChild(fieldWrap("Priority", caseField(c, "priority", selectBox(PRIORITY_LABELS, c.priority, "Priority"), pFlag), pFlag));
      var dFlag = saveFlag();
      var dl = el("input", "deadline-input");
      dl.type = "date";
      dl.value = c.deadline || "";
      controls.appendChild(fieldWrap("Deadline", caseField(c, "deadline", dl, dFlag), dFlag));
      var lFlag = saveFlag();
      var link = el("input", "text-input wide-input");
      link.type = "url";
      link.placeholder = "https://... (your secure upload portal)";
      link.value = c.uploadLink || "";
      link.maxLength = 500;
      controls.appendChild(fieldWrap("Upload link", caseField(c, "uploadLink", link, lFlag), lFlag));
      var aFlag = saveFlag();
      var archiveButton = el("button", "mini-button", c.archivedAt ? "Restore case" : "Archive case");
      archiveButton.type = "button";
      archiveButton.addEventListener("click", function () {
        var archiving = !c.archivedAt;
        if (archiving && !confirm("Archive this case? It is hidden from lists but kept, with its messages, for history. You can restore it.")) return;
        archiveButton.disabled = true;
        autoSave(aFlag, api("/admin/cases/" + c.id, { method: "PATCH", body: { archived: archiving } })).then(function (d) {
          Object.assign(c, d.case);
          archiveButton.textContent = c.archivedAt ? "Restore case" : "Archive case";
        }, function () {}).then(function () { archiveButton.disabled = false; });
      });
      controls.appendChild(fieldWrap(null, archiveButton, aFlag));
      box.appendChild(controls);
      var prompt = el("p", "notice", "");
      prompt.hidden = true;
      box.appendChild(prompt);
      function docsPrompt() { prompt.hidden = true; }

      // What the client sent, then the conversation.
      if (data.source) {
        var list = el("ul", "intake-list");
        var source = Object.assign({}, data.source, { client: c.client });
        var card = data.source.kind === "intake_form" ? intakeCard(source) : consultationCard(source);
        if (data.source.archivedAt) card.appendChild(el("p", "notice warning", "The client replaced this form with a newer one."));
        if (data.source.kind === "intake_form" && !data.source.archivedAt) card.appendChild(commentsSection(data.comments || [], data.source.id));
        list.appendChild(card);
        box.appendChild(el("h2", null, data.source.kind === "intake_form" ? "Intake form" : "Free consultation answers"));
        box.appendChild(list);
      }

      box.appendChild(el("h2", null, "Messages"));
      var chat = openThread(c, c.title);
      box.appendChild(chat.node);
      chat.start();

      CASE_SECTIONS.forEach(function (section) { section(box, data, c, prompt); });

      box.appendChild(el("h2", null, "Activity"));
      box.appendChild(timelineList(data.events.map(function (e) { return { text: eventText(e), at: e.createdAt, kind: e.type }; })));
    }, function (err) {
      if (current !== routeId) return;
      box.textContent = "";
      throw err;
    });
  }

  // ---------- Clients, block and delete, calendar ----------
  var clientsCache = [];

  function fetchClients(archived) {
    return api("/admin/clients" + (archived ? "?archived=1" : "")).then(function (data) {
      clientsCache = data.clients;
      return clientsCache;
    });
  }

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

  function accountBadge(client) {
    if (client.archivedAt) return el("span", "badge archived", "Archived");
    return el("span", "badge " + (client.blocked ? "blocked" : "active"), client.blocked ? "Blocked" : "Active");
  }

  var clientSort = { key: "createdAt", dir: -1 };
  var clientFilters = { q: "", tests: false, archived: false };

  var CLIENT_COLUMNS = [
    { key: "name", label: "Name", value: function (c) { return c.name; }, show: function (c) { return clientLink(c); } },
    { key: "email", label: "Email", value: function (c) { return c.email; }, show: function (c) { return mailLink(c.email); } },
    { key: "phone", label: "Phone", value: function (c) { return c.phone; }, show: function (c) { return c.phone ? telLink(c.phone) : null; } },
    { key: "tags", label: "Tags", value: function (c) { return (c.tags || []).join(", "); } },
    { key: "createdAt", label: "Joined", value: function (c) { return c.createdAt || ""; }, text: function (c) { return c.createdAt ? formatDate(c.createdAt) : ""; } },
    { key: "open", label: "Open cases", value: function (c) { return String(c.cases.open); }, order: function (c) { return String(c.cases.open).padStart(4, "0"); } },
    { key: "status", label: "Latest case", value: function (c) { return c.cases.latestStatus ? STATUS_LABELS[c.cases.latestStatus] : ""; },
      order: function (c) { return c.cases.latestStatus ? String(CASE_STATUSES.indexOf(c.cases.latestStatus)) : ""; },
      show: function (c) { return c.cases.latestStatus ? statusBadge(c.cases.latestStatus) : null; } },
    { key: "waiting", label: "Messages", value: function (c) { return c.cases.waiting ? "Client waiting" : ""; },
      show: function (c) { return c.cases.waiting ? el("span", "badge waiting", "Client waiting") : null; } },
    { key: "account", label: "Account", value: function (c) { return (c.archivedAt ? "Archived" : c.blocked ? "Blocked" : "Active") + (c.isTest ? ", test" : ""); },
      show: function (c) {
        var wrap = el("span", "case-badges");
        wrap.appendChild(accountBadge(c));
        if (c.isTest) wrap.appendChild(el("span", "badge test", "Test"));
        return wrap;
      } },
  ];

  function columnText(col, c) {
    return col.text ? col.text(c) : col.value(c);
  }

  function sortedClients(clients) {
    var col = CLIENT_COLUMNS.filter(function (c) { return c.key === clientSort.key; })[0] || CLIENT_COLUMNS[4];
    var order = col.order || col.value;
    return clients.slice().sort(function (a, b) {
      var x = String(order(a) || "").toLowerCase(), y = String(order(b) || "").toLowerCase();
      if (!x !== !y) return x ? -1 : 1;
      return x < y ? -clientSort.dir : x > y ? clientSort.dir : 0;
    });
  }

  function visibleClients() {
    var q = clientFilters.q.trim().toLowerCase();
    return clientsCache.filter(function (c) {
      if (c.isTest && !clientFilters.tests) return false;
      if (!q) return true;
      return [c.name, c.email, c.phone, (c.tags || []).join(" ")].some(function (v) { return String(v || "").toLowerCase().indexOf(q) !== -1; });
    });
  }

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
    var shown = visibleClients();
    var rows = sortedClients(shown);
    rows.forEach(function (c, i) {
      var row = el("tr");
      if (c.blocked || c.archivedAt) row.className = "is-blocked";
      row.appendChild(el("td", "row-num", String(i + 1)));
      CLIENT_COLUMNS.forEach(function (col) {
        row.appendChild(cell(col.show ? col.show(c) : columnText(col, c)));
      });
      body.appendChild(row);
    });
    if (!rows.length) emptyRow(body, CLIENT_COLUMNS.length + 1, clientsCache.length ? "No clients match. Clear the search or show test records." : "No client accounts yet. Clients appear here when they sign up.");
    table.appendChild(body);
    document.getElementById("clients-count").textContent = rows.length + (rows.length === 1 ? " client" : " clients") +
      (rows.length !== clientsCache.length ? " of " + clientsCache.length : "");
  }

  document.getElementById("clients-search").addEventListener("input", function (e) {
    clientFilters.q = e.target.value;
    renderClientsSheet();
  });
  document.getElementById("clients-tests").addEventListener("change", function (e) {
    clientFilters.tests = e.target.checked;
    renderClientsSheet();
  });
  document.getElementById("clients-archived").addEventListener("change", function (e) {
    clientFilters.archived = e.target.checked;
    loadClients().catch(function (err) { showError("portal-error", err.message); });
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
    sortedClients(visibleClients()).forEach(function (c) {
      lines.push(CLIENT_COLUMNS.map(function (col) { return csvCell(columnText(col, c)); }).join(","));
    });
    var blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    var link = el("a");
    link.href = URL.createObjectURL(blob);
    link.download = "818-clients-" + new Date().toISOString().slice(0, 10) + ".csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
  });

  function loadClients() {
    return fetchClients(clientFilters.archived).then(renderClientsSheet);
  }

  var EVENT_TYPES = { created: "Form sent", edited: "Form edited", deadline: "Deadline", consult: "Consultation" };
  var EVENT_SHORT = { created: "Sent", edited: "Edited", deadline: "Deadline", consult: "Consult" };
  var calMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);

  function dayKey(date) {
    return date.getFullYear() + "-" + String(date.getMonth() + 1).padStart(2, "0") + "-" + String(date.getDate()).padStart(2, "0");
  }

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
    document.getElementById("cal-summary").textContent = count ? count + (count === 1 ? " event" : " events") + " this month." : "Nothing this month.";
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

  // ---------- Confirmation dialogs ----------
  // A modal <dialog>: resolves true when Garo confirms. With typed, the
  // confirm button stays off until that exact text is typed.
  function confirmDialog(title, text, options) {
    options = options || {};
    return new Promise(function (resolve) {
      var dialog = el("dialog", "confirm-dialog");
      dialog.setAttribute("aria-labelledby", "confirm-title");
      var form = el("form");
      form.method = "dialog";
      var h = el("h2", null, title);
      h.id = "confirm-title";
      form.appendChild(h);
      form.appendChild(el("p", null, text));
      var input = null;
      if (options.typed) {
        var label = el("label", "auto-field confirm-typed");
        label.appendChild(el("span", "field-label", "Type " + options.typed + " to confirm"));
        input = el("input", "text-input");
        input.autocomplete = "off";
        label.appendChild(input);
        form.appendChild(label);
      }
      var actions = el("div", "row-actions");
      var cancel = el("button", "mini-button", "Cancel");
      cancel.type = "button";
      var ok = el("button", "pill" + (options.danger ? " danger" : ""), options.confirm || "Confirm");
      ok.type = "submit";
      if (input) {
        ok.disabled = true;
        input.addEventListener("input", function () {
          ok.disabled = input.value.trim().toLowerCase() !== options.typed.toLowerCase();
        });
      }
      actions.appendChild(cancel);
      actions.appendChild(ok);
      form.appendChild(actions);
      dialog.appendChild(form);
      document.body.appendChild(dialog);
      var answered = false;
      function done(value) {
        if (answered) return;
        answered = true;
        dialog.close();
        dialog.remove();
        resolve(value);
      }
      cancel.addEventListener("click", function () { done(false); });
      dialog.addEventListener("cancel", function () { done(false); });
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        if (!ok.disabled) done(input ? input.value.trim() : true);
      });
      dialog.showModal();
      (input || cancel).focus();
    });
  }

  // ---------- One client's file ----------
  // Tabs: each is { key, label, render(box, data, client) }. Notes and
  // Documents are added by their sections below.
  var CLIENT_TABS = [
    { key: "timeline", label: "Timeline", render: clientTimeline },
    { key: "intake", label: "Intake answers", render: clientAnswers },
    { key: "messages", label: "Messages", render: clientMessages },
    { key: "past", label: "Past years", render: clientPastYears },
  ];

  function clientTimeline(box, data) {
    box.appendChild(timelineList(data.timeline.map(function (t) {
      if (t.kind === "message") {
        return { kind: "message", at: t.at, text: (t.from === "client" ? "Client" : "You") + (t.caseTitle ? " (" + t.caseTitle + ")" : "") + ": " + t.body };
      }
      return { kind: t.type, at: t.at, text: (t.caseTitle ? t.caseTitle + ": " : "") + eventText(t) };
    })));
  }

  function clientAnswers(box, data) {
    var forms = data.intakes.map(function (i) { return { kind: "intake", doc: i, at: i.createdAt }; })
      .concat(data.consultations.map(function (c) { return { kind: "consult", doc: c, at: c.createdAt }; }))
      .sort(function (a, b) { return new Date(b.at) - new Date(a.at); });
    var list = el("ul", "intake-list");
    forms.forEach(function (f) {
      var card = f.kind === "intake" ? intakeCard(f.doc) : consultationCard(f.doc);
      if (f.doc.archivedAt) {
        card.classList.add("replaced");
        card.insertBefore(el("p", "notice warning", "Replaced by a newer form on " + formatDate(f.doc.archivedAt) + ". Kept for history."), card.children[1] || null);
      }
      list.appendChild(card);
    });
    if (!forms.length) list.appendChild(el("li", "empty", "This client has not sent an intake form or consultation request yet."));
    box.appendChild(list);
    if (data.comments.length) {
      box.appendChild(el("h3", null, "Your comments to the client"));
      var comments = el("ul", "comment-list");
      data.comments.forEach(function (c) {
        var li = el("li", "comment");
        li.appendChild(el("p", null, c.body));
        li.appendChild(el("small", "muted", formatDateTime(c.createdAt)));
        comments.appendChild(li);
      });
      box.appendChild(comments);
    }
  }

  function clientMessages(box, data) {
    var list = el("ul", "intake-list");
    data.cases.forEach(function (k) {
      var item = el("li", "intake-item");
      var head = el("header");
      var title = el("div");
      title.appendChild(caseLink(k));
      title.appendChild(el("small", null, SOURCE_LABELS[k.source] + ", opened " + formatDate(k.createdAt)));
      head.appendChild(title);
      head.appendChild(statusBadge(k.status));
      item.appendChild(head);
      var wrap = el("div", "thread-toggle");
      var open = el("button", "pill", "Open messages");
      open.type = "button";
      wrap.appendChild(open);
      wrap.appendChild(caseBadges(k));
      open.addEventListener("click", function () {
        var chat = openThread(k, k.title);
        wrap.replaceWith(chat.node);
        chat.start();
      });
      item.appendChild(wrap);
      list.appendChild(item);
    });
    if (!data.cases.length) list.appendChild(el("li", "empty", "No cases yet, so no conversations. Open a case to message this client."));
    box.appendChild(list);
  }

  function clientPastYears(box, data) {
    var years = {};
    data.cases.forEach(function (k) {
      var key = k.taxYear ? String(k.taxYear) : "No tax year";
      (years[key] = years[key] || []).push(k);
    });
    var keys = Object.keys(years).sort().reverse();
    if (!keys.length) box.appendChild(emptyState("No cases yet. Past tax years show up here once this client has cases."));
    keys.forEach(function (year) {
      box.appendChild(el("h3", null, year));
      var list = el("ul", "case-list");
      years[year].forEach(function (k) {
        var li = el("li");
        li.appendChild(caseLink(k));
        li.appendChild(statusBadge(k.status));
        li.appendChild(el("small", "muted", k.closedAt ? "closed " + formatDate(k.closedAt) : "opened " + formatDate(k.createdAt)));
        li.appendChild(caseBadges(k));
        list.appendChild(li);
      });
      box.appendChild(list);
    });
  }

  // A contact field that saves on change: PATCH /admin/clients/:id.
  function clientField(client, key, input, flag, toValue, onSaved) {
    input.addEventListener("change", function () {
      var body = {};
      body[key] = toValue ? toValue(input) : input.value;
      input.disabled = true;
      autoSave(flag, api("/admin/clients/" + client.id, { method: "PATCH", body: body })).then(function (data) {
        Object.assign(client, data.client);
        if (onSaved) onSaved(data.client);
      }, function () {
        if (input.type === "checkbox") input.checked = Boolean(client[key]);
        else input.value = key === "tags" ? (client.tags || []).join(", ") : client[key] || "";
      }).then(function () { input.disabled = false; });
    });
    return input;
  }

  function loadClient(id, current, tab) {
    var box = document.getElementById("client-view");
    loading(box);
    return api("/admin/clients/" + id).then(function (data) {
      if (current !== routeId) return;
      var c = data.client;
      document.getElementById("view-title").textContent = c.name;
      document.title = c.name + " | 818 Accounting Serve";
      box.textContent = "";

      var badges = el("div", "client-info");
      badges.appendChild(accountBadge(c));
      if (c.isTest) badges.appendChild(el("span", "badge test", "Test record"));
      if (c.createdAt) badges.appendChild(el("span", "muted", "Joined " + formatDate(c.createdAt)));
      box.appendChild(badges);

      // Contact details, each saved as it changes.
      var contact = el("div", "case-controls");
      function text(key, label, type, max) {
        var input = el("input", "text-input");
        input.type = type || "text";
        input.maxLength = max;
        input.value = c[key] || "";
        var flag = saveFlag();
        contact.appendChild(fieldWrap(label, clientField(c, key, input, flag, null, key === "name" ? function (u) {
          document.getElementById("view-title").textContent = u.name;
        } : null), flag));
      }
      text("name", "Name", "text", 100);
      text("email", "Email", "email", 254);
      text("phone", "Phone", "tel", 25);
      var fromConsult = data.consultations.filter(function (k) { return k.answers.phone; })[0];
      if (!c.phone && fromConsult) contact.querySelector('input[type="tel"]').placeholder = fromConsult.answers.phone + " (from consultation)";
      var tags = el("input", "text-input");
      tags.value = (c.tags || []).join(", ");
      tags.placeholder = "vip, rental, ...";
      var tFlag = saveFlag();
      contact.appendChild(fieldWrap("Tags", clientField(c, "tags", tags, tFlag, function (input) {
        return input.value.split(",").map(function (t) { return t.trim(); }).filter(Boolean);
      }), tFlag));
      var testLabel = el("label", "tool-check");
      var testBox = el("input");
      testBox.type = "checkbox";
      testBox.checked = c.isTest;
      var testFlag = saveFlag();
      clientField(c, "isTest", testBox, testFlag, function (input) { return input.checked; });
      testLabel.appendChild(testBox);
      testLabel.appendChild(el("span", null, "Test record (hidden from lists)"));
      testLabel.appendChild(testFlag);
      contact.appendChild(testLabel);
      box.appendChild(contact);

      // Actions, each behind a confirmation.
      var actions = el("div", "row-actions client-actions");
      var aFlag = saveFlag();
      var openCase = el("button", "pill", "Open a case");
      openCase.type = "button";
      openCase.disabled = Boolean(c.archivedAt);
      openCase.addEventListener("click", function () { newCaseForm(box, null, c); });
      actions.appendChild(openCase);
      var block = el("button", "mini-button", c.blocked ? "Unblock" : "Block");
      block.type = "button";
      block.addEventListener("click", function () {
        var blocking = !c.blocked;
        (blocking ? confirmDialog("Block " + c.name + "?", "They are logged out now and cannot log in until you unblock them. Nothing is deleted.", { confirm: "Block" }) : Promise.resolve(true)).then(function (yes) {
          if (!yes) return;
          autoSave(aFlag, api("/admin/clients/" + c.id, { method: "PATCH", body: { blocked: blocking } })).then(function () { route(); }, function () {});
        });
      });
      actions.appendChild(block);
      var archive = el("button", "mini-button", c.archivedAt ? "Restore" : "Archive");
      archive.type = "button";
      archive.addEventListener("click", function () {
        var archiving = !c.archivedAt;
        (archiving ? confirmDialog("Archive " + c.name + "?", "They are logged out and hidden from your lists. Their forms, cases and messages are kept, and you can restore them from Clients with Show archived.", { confirm: "Archive" }) : Promise.resolve(true)).then(function (yes) {
          if (!yes) return;
          autoSave(aFlag, api("/admin/clients/" + c.id, { method: "PATCH", body: { archived: archiving } })).then(function () { route(); }, function () {});
        });
      });
      actions.appendChild(archive);
      var purge = el("button", "mini-button danger", "Permanently delete");
      purge.type = "button";
      purge.addEventListener("click", function () {
        confirmDialog("Permanently delete " + c.name + "?",
          "Only for a client's request to remove their data. This deletes their account, every form, case, message, note, task and document request, and cannot be undone. To just hide them, use Archive.",
          { typed: c.email, confirm: "Delete forever", danger: true }).then(function (typed) {
          if (!typed) return;
          autoSave(aFlag, api("/admin/clients/" + c.id, { method: "DELETE", body: { confirm: typed } })).then(function () {
            location.hash = "#clients";
          }, function () {});
        });
      });
      actions.appendChild(purge);
      actions.appendChild(aFlag);
      box.appendChild(actions);

      // Open cases at a glance.
      var active = data.cases.filter(function (k) { return !k.archivedAt && ["closed", "declined"].indexOf(k.status) === -1; });
      box.appendChild(el("h2", null, "Active cases"));
      var list = el("ul", "case-list");
      active.forEach(function (k) {
        var li = el("li");
        li.appendChild(caseLink(k));
        li.appendChild(statusBadge(k.status));
        li.appendChild(caseBadges(k));
        list.appendChild(li);
      });
      if (!active.length) list.appendChild(el("li", "empty", "No active cases. Use Open a case to start one."));
      box.appendChild(list);

      // Tabs.
      var current_tab = CLIENT_TABS.filter(function (t) { return t.key === tab; })[0] || CLIENT_TABS[0];
      var tabs = el("nav", "filters client-tabs");
      tabs.setAttribute("aria-label", "Client file");
      CLIENT_TABS.forEach(function (t) {
        var a = el("a", null, t.label);
        a.href = "#client/" + c.id + "/" + t.key;
        if (t === current_tab) a.setAttribute("aria-current", "page");
        tabs.appendChild(a);
      });
      box.appendChild(tabs);
      var panel = el("div", "client-tab");
      box.appendChild(panel);
      current_tab.render(panel, data, c);
    }, function (err) {
      if (current !== routeId) return;
      box.textContent = "";
      throw err;
    });
  }

  // Settings: blocked clients, with Unblock.
  SETTINGS_SECTIONS.push({ order: 30, render: function (box) {
    var section = settingsSection("Blocked clients", "Blocked clients cannot log in. Unblock to let them back in; nothing was deleted.");
    box.appendChild(section);
    var list = el("ul", "case-list");
    section.appendChild(list);
    return fetchClients(true).then(function (clients) {
      var blocked = clients.filter(function (c) { return c.blocked; });
      blocked.forEach(function (c) {
        var li = el("li");
        li.appendChild(clientLink(c));
        li.appendChild(mailLink(c.email));
        var flag = saveFlag();
        var unblock = el("button", "mini-button", "Unblock");
        unblock.type = "button";
        unblock.addEventListener("click", function () {
          unblock.disabled = true;
          autoSave(flag, api("/admin/clients/" + c.id, { method: "PATCH", body: { blocked: false } })).then(function () {
            li.remove();
            if (!list.children.length) list.appendChild(el("li", "empty", "No blocked clients."));
          }, function () { unblock.disabled = false; });
        });
        li.appendChild(unblock);
        li.appendChild(flag);
        list.appendChild(li);
      });
      if (!blocked.length) list.appendChild(el("li", "empty", "No blocked clients."));
    });
  } });

  // ---------- Dashboard ----------
  var COUNTERS = [
    ["new", "New requests", "Not contacted yet"],
    ["waiting_on_me", "Waiting on me", "Client sent the last message"],
    ["waiting_on_client", "Waiting on client", "You spoke last, or asked for documents"],
    ["docs_missing", "Docs missing", "Required documents not in yet"],
    ["solutions_due", "Solutions due", "Deadline within 7 days or past"],
  ];
  // Widgets other sections add to the dashboard: function (box, data).
  var DASHBOARD_WIDGETS = [];

  function caseLine(c, extra) {
    var li = el("li");
    li.appendChild(caseLink(c, (c.client ? c.client.name : "Deleted account") + ": " + c.title));
    if (extra) li.appendChild(extra);
    li.appendChild(caseBadges(c));
    return li;
  }

  function loadDashboard(arg, current) {
    var box = document.getElementById("dashboard-body");
    loading(box);
    return api("/admin/dashboard").then(function (data) {
      if (current !== routeId) return;
      box.textContent = "";
      var tiles = el("div", "stat-tiles");
      COUNTERS.forEach(function (c) {
        var a = el("a", "stat-tile" + (data.counts[c[0]] ? " has-items" : ""));
        a.href = "#cases?queue=" + c[0];
        a.appendChild(el("span", "stat-num", String(data.counts[c[0]])));
        a.appendChild(el("span", "stat-label", c[1]));
        a.appendChild(el("small", "muted", c[2]));
        tiles.appendChild(a);
      });
      box.appendChild(tiles);

      var grid = el("div", "dash-grid");
      box.appendChild(grid);
      function panel(title) {
        var p = el("section", "dash-panel");
        p.appendChild(el("h2", null, title));
        grid.appendChild(p);
        return p;
      }

      var waiting = panel("Oldest unanswered");
      var wl = el("ul", "case-list");
      data.oldestWaiting.forEach(function (c) {
        wl.appendChild(caseLine(c, el("small", "muted", "waiting " + ageText(c.lastClientActivityAt))));
      });
      if (!data.oldestWaiting.length) wl.appendChild(el("li", "empty", "Nobody is waiting on you. Nice work."));
      waiting.appendChild(wl);

      var due = panel("Upcoming deadlines");
      var dl = el("ul", "case-list");
      data.deadlines.forEach(function (c) {
        var overdue = c.deadline < data.today;
        dl.appendChild(caseLine(c, el("small", overdue ? "overdue" : "muted", (overdue ? "overdue since " : "due ") + formatDay(c.deadline))));
      });
      if (!data.deadlines.length) dl.appendChild(el("li", "empty", "No deadlines in the next 45 days. Set one on a case to see it here."));
      due.appendChild(dl);

      DASHBOARD_WIDGETS.forEach(function (widget) { widget(panel, data); });

      var activity = panel("Recent activity");
      activity.classList.add("dash-wide");
      var al = el("ol", "timeline");
      data.activity.forEach(function (e) {
        var li = el("li", "timeline-item " + e.type);
        var line = el("span", "timeline-text");
        var link = el("a", "client-link", (e.clientName || "Deleted account") + ", " + e.caseTitle);
        link.href = "#case/" + e.caseId;
        line.appendChild(link);
        line.appendChild(document.createTextNode(": " + eventText(e)));
        li.appendChild(line);
        li.appendChild(el("small", "muted", formatDateTime(e.createdAt)));
        al.appendChild(li);
      });
      if (!data.activity.length) al.appendChild(el("li", "empty", "No activity yet. New requests and messages show up here."));
      activity.appendChild(al);
    });
  }

  // ---------- Inbox ----------
  var inboxState = { filter: "", q: "" };
  var cleanups = [];
  var templatesCache = null;

  function refreshUnread() {
    var badge = document.getElementById("inbox-badge");
    if (!badge) return;
    api("/admin/inbox/unread?passive=1").then(function (data) {
      badge.textContent = data.unread ? String(data.unread) : "";
      badge.hidden = !data.unread;
      badge.setAttribute("aria-label", data.unread + " unread");
    }, function () {});
  }

  function fetchTemplates() {
    if (templatesCache) return Promise.resolve(templatesCache);
    return api("/admin/templates").then(function (data) {
      templatesCache = data.templates;
      return templatesCache;
    });
  }

  // Template text with its placeholders filled in for this case.
  function fillTemplate(body, c) {
    var name = c.client ? c.client.name : "";
    var values = {
      first_name: name.split(" ")[0] || "",
      name: name,
      tax_year: c.taxYear ? String(c.taxYear) : "",
      case_title: c.title || "",
    };
    return body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, function (m, key) { return key in values ? values[key] : m; });
  }

  // A "Insert a reply template" picker for a conversation's composer.
  function templatePicker(c, chat) {
    var wrap = el("div", "template-picker");
    var select = el("select", "tool-select");
    select.setAttribute("aria-label", "Insert a reply template");
    select.appendChild(el("option", null, "Insert a reply template..."));
    wrap.appendChild(select);
    var manage = el("a", "client-link", "Manage templates");
    manage.href = "#settings";
    wrap.appendChild(manage);
    fetchTemplates().then(function (list) {
      if (!list.length) select.firstChild.textContent = "No templates yet";
      list.forEach(function (t, i) {
        var o = el("option", null, (t.category ? t.category + ": " : "") + t.name);
        o.value = String(i);
        select.appendChild(o);
      });
    }, function () {});
    select.addEventListener("change", function () {
      var t = templatesCache && templatesCache[Number(select.value)];
      select.selectedIndex = 0;
      if (!t) return;
      var area = chat.textarea;
      var text = fillTemplate(t.body, c);
      var start = area.selectionStart, end = area.selectionEnd;
      area.value = area.value.slice(0, start) + text + area.value.slice(end);
      area.focus();
      area.setSelectionRange(start + text.length, start + text.length);
    });
    return wrap;
  }

  function loadInbox(caseId, current) {
    var box = document.getElementById("inbox-body");
    var selected = null;

    function listUrl() {
      return "/admin/inbox" + query({ filter: inboxState.filter, q: inboxState.q.trim() });
    }

    box.textContent = "";
    var layout = el("div", "inbox");
    var listPane = el("section", "inbox-list");
    listPane.setAttribute("aria-label", "Conversations");
    var threadPane = el("section", "inbox-thread");
    threadPane.setAttribute("aria-label", "Conversation");
    var sidePane = el("aside", "inbox-side");
    sidePane.setAttribute("aria-label", "Case summary");
    layout.appendChild(listPane);
    layout.appendChild(threadPane);
    layout.appendChild(sidePane);
    box.appendChild(layout);

    var filters = el("div", "filters");
    filters.setAttribute("role", "group");
    filters.setAttribute("aria-label", "Show conversations");
    [["", "All"], ["unread", "Unread"], ["waiting", "Waiting on me"]].forEach(function (f) {
      var b = el("button", null, f[1]);
      b.type = "button";
      b.setAttribute("aria-pressed", String(inboxState.filter === f[0]));
      b.addEventListener("click", function () {
        inboxState.filter = f[0];
        filters.querySelectorAll("button").forEach(function (x) { x.setAttribute("aria-pressed", String(x === b)); });
        refreshList();
      });
      filters.appendChild(b);
    });
    listPane.appendChild(filters);
    var search = el("input");
    search.type = "search";
    search.placeholder = "Search clients and messages";
    search.setAttribute("aria-label", "Search conversations");
    search.value = inboxState.q;
    var searchTimer = null;
    search.addEventListener("input", function () {
      inboxState.q = search.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(refreshList, 300);
    });
    listPane.appendChild(search);
    var items = el("ul", "conversation-list");
    listPane.appendChild(items);

    function renderList(list) {
      items.textContent = "";
      list.forEach(function (c) {
        var li = el("li");
        var a = el("a", "conversation" + (c.unread ? " unread" : "") + (c.id === caseId ? " active" : ""));
        a.href = "#inbox/" + c.id;
        if (c.id === caseId) a.setAttribute("aria-current", "true");
        var top = el("span", "conversation-top");
        top.appendChild(el("strong", null, c.client ? c.client.name : "Deleted account"));
        top.appendChild(el("small", "muted", ageText(c.last.at)));
        a.appendChild(top);
        a.appendChild(el("span", "conversation-title", c.title));
        a.appendChild(el("span", "conversation-snippet", (c.last.from === "garo" ? "You: " : "") + c.last.snippet));
        var badges = el("span", "case-badges");
        if (c.unread) badges.appendChild(el("span", "badge unread", c.unread + " unread"));
        if (c.clientWaiting) badges.appendChild(el("span", "badge waiting", "Client waiting"));
        if (badges.childNodes.length) a.appendChild(badges);
        li.appendChild(a);
        items.appendChild(li);
      });
      if (!list.length) {
        items.appendChild(el("li", "empty", inboxState.filter || inboxState.q
          ? "No conversations match. Try All or clear the search."
          : "No conversations yet. When a client messages you, or you message them from a case, it shows here."));
      }
    }

    function refreshList(passive) {
      return api(listUrl() + (passive ? (listUrl().indexOf("?") === -1 ? "?" : "&") + "passive=1" : "")).then(function (data) {
        if (current !== routeId) return;
        renderList(data.conversations);
        if (!selected && caseId) {
          selected = data.conversations.filter(function (c) { return c.id === caseId; })[0] || null;
          showConversation();
        }
        refreshUnread();
      });
    }

    function showConversation() {
      threadPane.textContent = "";
      sidePane.textContent = "";
      if (!caseId) {
        threadPane.appendChild(emptyState("Pick a conversation on the left to read and answer it."));
        return;
      }
      var load = selected ? Promise.resolve({ case: selected }) : api("/admin/cases/" + caseId);
      load.then(function (data) {
        if (current !== routeId) return;
        var c = data.case;
        var head = el("div", "inbox-thread-head");
        head.appendChild(el("h2", null, c.client ? c.client.name : "Deleted account"));
        head.appendChild(caseLink(c));
        threadPane.appendChild(head);
        var chat = openThread(c, c.title);
        threadPane.appendChild(chat.node);
        var form = chat.node.querySelector(".message-form");
        form.parentNode.insertBefore(templatePicker(c, chat), form);
        chat.start();

        sidePane.appendChild(el("h3", null, "Case"));
        var sFlag = saveFlag();
        sidePane.appendChild(fieldWrap("Status", caseField(c, "status", selectBox(STATUS_LABELS, c.status, "Status"), sFlag), sFlag));
        var pFlag = saveFlag();
        sidePane.appendChild(fieldWrap("Priority", caseField(c, "priority", selectBox(PRIORITY_LABELS, c.priority, "Priority"), pFlag), pFlag));
        var facts = el("dl", "answers side-facts");
        function fact(label, value) {
          if (!value) return;
          facts.appendChild(el("dt", null, label));
          var dd = el("dd");
          if (typeof value === "string") dd.textContent = value;
          else dd.appendChild(value);
          facts.appendChild(dd);
        }
        fact("Source", SOURCE_LABELS[c.source]);
        fact("Wants help with", (c.helpWanted || []).join(", "));
        if (c.client) {
          fact("Email", mailLink(c.client.email));
          if (c.client.phone) fact("Phone", telLink(c.client.phone));
        }
        fact("Deadline", c.deadline ? formatDay(c.deadline) : "");
        fact("Opened", formatDate(c.createdAt));
        sidePane.appendChild(facts);
        var links = el("p", "side-links");
        links.appendChild(caseLink(c, "Open case"));
        if (c.client) links.appendChild(clientLink(c.client, "Open client"));
        sidePane.appendChild(links);
      }, function (err) {
        threadPane.appendChild(el("p", "portal-error", err.message));
      });
    }

    if (!caseId) showConversation();
    // The list refreshes every 30 seconds while the inbox is open; the open
    // conversation is live on its own.
    var poll = setInterval(function () { refreshList(true).catch(function () {}); }, 30000);
    cleanups.push(function () { clearInterval(poll); });
    return refreshList(false);
  }

  // ---------- Settings ----------

  function settingsSection(title, hint) {
    var section = el("section", "settings-section");
    section.appendChild(el("h2", null, title));
    if (hint) section.appendChild(el("p", "comments-hint", hint));
    return section;
  }

  // An editable list of templates: each field saves when it changes.
  function templateEditor(t, path, fields, onDelete) {
    var item = el("li", "template-item");
    fields.forEach(function (f) {
      var input = f.multiline ? el("textarea") : el("input");
      input.className = f.multiline ? "text-input template-body" : "text-input";
      input.value = t[f.key] || "";
      input.maxLength = f.max;
      if (f.placeholder) input.placeholder = f.placeholder;
      var flag = saveFlag();
      input.addEventListener("change", function () {
        var body = {};
        body[f.key] = input.value;
        autoSave(flag, api(path + "/" + t.id, { method: "PATCH", body: body })).then(function (data) {
          Object.assign(t, data.template || data.checklist || {});
        }, function () { input.value = t[f.key] || ""; });
      });
      item.appendChild(fieldWrap(f.label, input, flag));
    });
    var remove = el("button", "mini-button danger", "Delete");
    remove.type = "button";
    var dFlag = saveFlag();
    remove.addEventListener("click", function () {
      if (!confirm("Delete \"" + t.name + "\"? This cannot be undone.")) return;
      autoSave(dFlag, api(path + "/" + t.id, { method: "DELETE" })).then(function () {
        item.remove();
        if (onDelete) onDelete(t);
      }, function () {});
    });
    var actions = el("div", "row-actions");
    actions.appendChild(remove);
    actions.appendChild(dFlag);
    item.appendChild(actions);
    return item;
  }

  SETTINGS_SECTIONS.push({ order: 10, render: function (box) {
    var section = settingsSection("Reply templates", "Insert these from the message box in the Inbox or on a case. Placeholders: {{first_name}}, {{name}}, {{tax_year}}, {{case_title}}.");
    box.appendChild(section);
    var list = el("ul", "template-list");
    section.appendChild(list);
    var fields = [
      { key: "name", label: "Name", max: 100 },
      { key: "category", label: "Category", max: 50, placeholder: "Optional" },
      { key: "body", label: "Text", max: 2000, multiline: true },
    ];
    function empty() {
      if (!list.querySelector(".template-item") && !list.querySelector(".empty")) list.appendChild(el("li", "empty", "No reply templates yet. Add your most common answers below."));
    }
    var form = el("form", "form inline-form");
    var name = el("input");
    name.required = true;
    name.maxLength = 100;
    var category = el("input");
    category.maxLength = 50;
    category.placeholder = "Optional";
    var text = el("textarea");
    text.required = true;
    text.maxLength = 2000;
    text.placeholder = "Hi {{first_name}}, ...";
    form.appendChild(fieldWrap("Name", name));
    form.appendChild(fieldWrap("Category", category));
    form.appendChild(fieldWrap("Text", text));
    var add = el("button", "pill", "Add template");
    add.type = "submit";
    form.appendChild(add);
    var error = el("p", "portal-error");
    error.setAttribute("role", "alert");
    form.appendChild(error);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      add.disabled = true;
      error.textContent = "";
      api("/admin/templates", { method: "POST", body: { name: name.value, category: category.value, body: text.value } }).then(function (data) {
        templatesCache = null;
        var e2 = list.querySelector(".empty");
        if (e2) e2.remove();
        list.appendChild(templateEditor(data.template, "/admin/templates", fields, function () { templatesCache = null; empty(); }));
        form.reset();
      }, function (err) { error.textContent = err.message; }).then(function () { add.disabled = false; });
    });
    section.appendChild(el("h3", null, "New template"));
    section.appendChild(form);
    return api("/admin/templates").then(function (data) {
      templatesCache = data.templates;
      data.templates.forEach(function (t) {
        list.appendChild(templateEditor(t, "/admin/templates", fields, function () { templatesCache = null; empty(); }));
      });
      empty();
    });
  } });

  function loadSettings(arg, current) {
    var box = document.getElementById("settings-body");
    box.textContent = "";
    var chain = Promise.resolve();
    SETTINGS_SECTIONS.slice().sort(function (a, b) { return a.order - b.order; }).forEach(function (section) {
      chain = chain.then(function () { if (current === routeId) return section.render(box); });
    });
    return chain;
  }

  // ---------- Internal notes and tasks ----------
  // Only Garo sees these; they are never sent to a client.
  function notesPanel(notes, owner) {
    var box = el("div", "notes-panel");
    var list = el("ul", "note-list");
    box.appendChild(list);
    function empty() {
      if (!list.querySelector(".note") && !list.querySelector(".empty")) list.appendChild(el("li", "empty", "No notes yet. Add what you want to remember about this client; they never see it."));
    }
    function item(n) {
      var li = el("li", "note" + (n.pinned ? " pinned" : ""));
      var text = el("p", "note-body", n.body);
      li.appendChild(text);
      var meta = el("div", "comment-meta");
      meta.appendChild(el("small", "muted", (n.pinned ? "Pinned. " : "") + formatDateTime(n.updatedAt || n.createdAt)));
      var flag = saveFlag();
      var pin = el("button", "link-button", n.pinned ? "Unpin" : "Pin");
      pin.type = "button";
      pin.addEventListener("click", function () {
        autoSave(flag, api("/admin/notes/" + n.id, { method: "PATCH", body: { pinned: !n.pinned } })).then(function (d) {
          li.replaceWith(item(d.note));
        }, function () {});
      });
      var edit = el("button", "link-button", "Edit");
      edit.type = "button";
      edit.addEventListener("click", function () {
        var area = el("textarea", "text-input template-body");
        area.value = n.body;
        area.maxLength = 5000;
        area.setAttribute("aria-label", "Edit note");
        text.replaceWith(area);
        area.focus();
        area.addEventListener("change", function () {
          autoSave(flag, api("/admin/notes/" + n.id, { method: "PATCH", body: { body: area.value } })).then(function (d) {
            li.replaceWith(item(d.note));
          }, function () {});
        });
      });
      var remove = el("button", "link-button", "Delete");
      remove.type = "button";
      remove.addEventListener("click", function () {
        confirmDialog("Delete this note?", "It cannot be brought back.", { confirm: "Delete", danger: true }).then(function (yes) {
          if (!yes) return;
          autoSave(flag, api("/admin/notes/" + n.id, { method: "DELETE" })).then(function () { li.remove(); empty(); }, function () {});
        });
      });
      meta.appendChild(pin);
      meta.appendChild(edit);
      meta.appendChild(remove);
      meta.appendChild(flag);
      li.appendChild(meta);
      return li;
    }
    notes.forEach(function (n) { list.appendChild(item(n)); });
    empty();
    var form = el("form", "form comment-form");
    var area = el("textarea");
    area.required = true;
    area.maxLength = 5000;
    area.placeholder = "Only you see this note";
    area.setAttribute("aria-label", "New note");
    form.appendChild(area);
    var error = el("p", "portal-error");
    error.setAttribute("role", "alert");
    form.appendChild(error);
    var add = el("button", "pill", "Add note");
    add.type = "submit";
    form.appendChild(add);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      add.disabled = true;
      error.textContent = "";
      api("/admin/notes", { method: "POST", body: Object.assign({ body: area.value }, owner) }).then(function (d) {
        var e2 = list.querySelector(".empty");
        if (e2) e2.remove();
        list.insertBefore(item(d.note), list.querySelector(".note:not(.pinned)"));
        area.value = "";
      }, function (err) { error.textContent = err.message; }).then(function () { add.disabled = false; });
    });
    box.appendChild(form);
    return box;
  }

  function taskItem(t, showWhere) {
    var li = el("li", "task" + (t.status === "done" ? " done" : ""));
    var flag = saveFlag();
    var check = el("input");
    check.type = "checkbox";
    check.checked = t.status === "done";
    check.setAttribute("aria-label", "Done: " + t.title);
    check.addEventListener("change", function () {
      autoSave(flag, api("/admin/tasks/" + t.id, { method: "PATCH", body: { status: check.checked ? "done" : "open" } })).then(function (d) {
        t.status = d.task.status;
        li.classList.toggle("done", t.status === "done");
      }, function () { check.checked = t.status === "done"; });
    });
    li.appendChild(check);
    var main = el("span", "task-main");
    main.appendChild(el("span", "task-title", t.title));
    if (showWhere && (t.clientName || t.caseTitle)) {
      var where = t.caseId ? el("a", "client-link", (t.clientName ? t.clientName + ", " : "") + t.caseTitle) : el("a", "client-link", t.clientName);
      where.href = t.caseId ? "#case/" + t.caseId : "#client/" + t.clientId;
      main.appendChild(where);
    }
    li.appendChild(main);
    var due = el("input", "deadline-input");
    due.type = "date";
    due.value = t.dueDate || "";
    due.setAttribute("aria-label", "Due date for " + t.title);
    due.addEventListener("change", function () {
      autoSave(flag, api("/admin/tasks/" + t.id, { method: "PATCH", body: { dueDate: due.value || null } })).then(function (d) {
        t.dueDate = d.task.dueDate;
      }, function () { due.value = t.dueDate || ""; });
    });
    li.appendChild(due);
    var remove = el("button", "link-button", "Delete");
    remove.type = "button";
    remove.setAttribute("aria-label", "Delete task " + t.title);
    remove.addEventListener("click", function () {
      autoSave(flag, api("/admin/tasks/" + t.id, { method: "DELETE" })).then(function () { li.remove(); }, function () {});
    });
    li.appendChild(remove);
    li.appendChild(flag);
    return li;
  }

  function tasksPanel(tasks, owner) {
    var box = el("div", "tasks-panel");
    var list = el("ul", "task-list");
    tasks.forEach(function (t) { list.appendChild(taskItem(t)); });
    if (!tasks.length) list.appendChild(el("li", "empty", "No tasks. Add one below to remind yourself of a next step."));
    box.appendChild(list);
    var form = el("form", "form inline-form task-form");
    var title = el("input");
    title.required = true;
    title.maxLength = 200;
    title.placeholder = "For example: call about the 1099";
    var due = el("input");
    due.type = "date";
    form.appendChild(fieldWrap("New task", title));
    form.appendChild(fieldWrap("Due", due));
    var add = el("button", "pill", "Add task");
    add.type = "submit";
    form.appendChild(add);
    var error = el("p", "portal-error");
    error.setAttribute("role", "alert");
    form.appendChild(error);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      add.disabled = true;
      error.textContent = "";
      api("/admin/tasks", { method: "POST", body: Object.assign({ title: title.value, dueDate: due.value || null }, owner) }).then(function (d) {
        var e2 = list.querySelector(".empty");
        if (e2) e2.remove();
        list.appendChild(taskItem(d.task));
        form.reset();
      }, function (err) { error.textContent = err.message; }).then(function () { add.disabled = false; });
    });
    box.appendChild(form);
    return box;
  }

  CASE_SECTIONS.push(function (box, data, c) {
    box.appendChild(el("h2", null, "Internal notes"));
    box.appendChild(el("p", "comments-hint", "Only you see notes and tasks. They are never shown to the client."));
    box.appendChild(notesPanel(data.notes || [], { caseId: c.id }));
    box.appendChild(el("h2", null, "Tasks"));
    box.appendChild(tasksPanel(data.tasks || [], { caseId: c.id }));
  });

  CLIENT_TABS.splice(3, 0, { key: "notes", label: "Notes and tasks", render: function (box, data, c) {
    box.appendChild(el("p", "comments-hint", "Only you see notes and tasks. They are never shown to the client."));
    box.appendChild(el("h3", null, "Notes"));
    box.appendChild(notesPanel(data.notes || [], { clientId: c.id }));
    box.appendChild(el("h3", null, "Tasks"));
    box.appendChild(tasksPanel(data.tasks || [], { clientId: c.id }));
  } });

  DASHBOARD_WIDGETS.push(function (panel, data) {
    var p = panel("My tasks");
    var groups = [["overdue", "Overdue"], ["today", "Due today"], ["upcoming", "Next two weeks"], ["someday", "No due date"]];
    var any = false;
    groups.forEach(function (g) {
      var tasks = (data.tasks && data.tasks[g[0]]) || [];
      if (!tasks.length) return;
      any = true;
      p.appendChild(el("h3", "task-group" + (g[0] === "overdue" ? " overdue" : ""), g[1] + " (" + tasks.length + ")"));
      var list = el("ul", "task-list");
      tasks.forEach(function (t) { list.appendChild(taskItem(t, true)); });
      p.appendChild(list);
    });
    if (!any) p.appendChild(el("p", "muted", "No open tasks. Add tasks on a case or a client's file."));
  });

  // ---------- Document checklists ----------
  var DOC_LABELS = { requested: "Requested", uploaded: "Client sent it", accepted: "Accepted", rejected: "Sent back" };

  // One request with Garo's actions. onChange(result) runs after a save.
  function docRow(d, onChange, showCase) {
    var li = el("li", "doc doc-" + d.status);
    var main = el("div", "doc-main");
    var title = el("strong", null, d.label + (d.required ? "" : " (optional)"));
    main.appendChild(title);
    if (showCase) {
      var where = el("a", "client-link", d.clientName + ", " + d.caseTitle);
      where.href = "#case/" + d.caseId;
      main.appendChild(where);
    }
    if (d.description) main.appendChild(el("small", "muted", d.description));
    if (d.status === "rejected" && d.rejectionReason) main.appendChild(el("small", "overdue", "Sent back: " + d.rejectionReason));
    li.appendChild(main);
    var meta = el("div", "doc-meta");
    meta.appendChild(el("span", "badge doc-status " + d.status, DOC_LABELS[d.status]));
    if (d.dueDate) meta.appendChild(el("small", d.status !== "accepted" && d.dueDate < dayKey(new Date()) ? "overdue" : "muted", "due " + formatDay(d.dueDate)));
    li.appendChild(meta);
    var actions = el("div", "row-actions");
    var flag = saveFlag();
    function patch(body) {
      return autoSave(flag, api("/admin/documents/" + d.id, { method: "PATCH", body: body })).then(function (res) {
        var next = docRow(Object.assign({}, d, res.document), onChange, showCase);
        li.replaceWith(next);
        if (onChange) onChange(res);
      }, function () {});
    }
    if (d.status === "uploaded" || d.status === "requested" || d.status === "rejected") {
      var accept = el("button", "mini-button", "Accept");
      accept.type = "button";
      accept.addEventListener("click", function () { patch({ status: "accepted" }); });
      actions.appendChild(accept);
    }
    if (d.status === "uploaded" || d.status === "accepted") {
      var reject = el("button", "mini-button", "Send back");
      reject.type = "button";
      reject.addEventListener("click", function () {
        reasonDialog(d.label).then(function (reason) {
          if (reason) patch({ status: "rejected", rejectionReason: reason });
        });
      });
      actions.appendChild(reject);
    }
    var remove = el("button", "link-button", "Remove");
    remove.type = "button";
    remove.addEventListener("click", function () {
      confirmDialog("Remove " + d.label + "?", "It comes off the client's checklist.", { confirm: "Remove" }).then(function (yes) {
        if (!yes) return;
        autoSave(flag, api("/admin/documents/" + d.id, { method: "DELETE" })).then(function () {
          li.remove();
          if (onChange) onChange(null);
        }, function () {});
      });
    });
    actions.appendChild(remove);
    actions.appendChild(flag);
    li.appendChild(actions);
    return li;
  }

  // Asks why a document goes back; resolves with the reason or null.
  function reasonDialog(label) {
    return new Promise(function (resolve) {
      var dialog = el("dialog", "confirm-dialog");
      var form = el("form");
      form.appendChild(el("h2", null, "Send back " + label + "?"));
      form.appendChild(el("p", null, "The client sees your reason in your conversation and is asked to send it again. Do not include Social Security or account numbers."));
      var area = el("textarea", "text-input template-body");
      area.required = true;
      area.maxLength = 500;
      area.setAttribute("aria-label", "Reason");
      area.placeholder = "For example: the second page is missing.";
      form.appendChild(area);
      var actions = el("div", "row-actions");
      var cancel = el("button", "mini-button", "Cancel");
      cancel.type = "button";
      var ok = el("button", "pill", "Send back");
      ok.type = "submit";
      actions.appendChild(cancel);
      actions.appendChild(ok);
      form.appendChild(actions);
      dialog.appendChild(form);
      document.body.appendChild(dialog);
      function done(v) { dialog.close(); dialog.remove(); resolve(v); }
      cancel.addEventListener("click", function () { done(null); });
      dialog.addEventListener("cancel", function () { done(null); });
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        if (area.value.trim()) done(area.value.trim());
      });
      dialog.showModal();
      area.focus();
    });
  }

  function docsPanel(c, documents, prompt) {
    var box = el("div", "docs-panel");
    if (!c.uploadLink) box.appendChild(el("p", "notice warning", "Set an upload link above so the client knows where to send documents. This portal does not store files."));
    var list = el("ul", "doc-list");
    function refreshEmpty() {
      var e = list.querySelector(".empty");
      if (list.querySelector(".doc")) { if (e) e.remove(); }
      else if (!e) list.appendChild(el("li", "empty", "No documents requested yet. Add one below or apply a checklist."));
    }
    function onChange(res) {
      refreshEmpty();
      if (res && res.allRequiredAccepted && c.status === "docs_needed" && prompt) {
        prompt.hidden = false;
        prompt.textContent = "";
        prompt.appendChild(el("strong", null, "All required documents are accepted. "));
        var move = el("button", "mini-button", "Move to In progress");
        move.type = "button";
        move.addEventListener("click", function () {
          move.disabled = true;
          api("/admin/cases/" + c.id, { method: "PATCH", body: { status: "in_progress" } }).then(function () { route(); }, function (err) {
            prompt.appendChild(el("span", "portal-error", " " + err.message));
          });
        });
        prompt.appendChild(move);
        prompt.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
    documents.forEach(function (d) { list.appendChild(docRow(d, onChange)); });
    refreshEmpty();
    box.appendChild(list);

    var tools = el("div", "doc-tools");
    var flag = saveFlag();
    var apply = el("select", "tool-select");
    apply.setAttribute("aria-label", "Apply a checklist");
    apply.appendChild(el("option", null, "Apply a checklist..."));
    api("/admin/checklists").then(function (data) {
      data.checklists.forEach(function (t) {
        var o = el("option", null, t.name + " (" + t.items.length + ")");
        o.value = t.id;
        apply.appendChild(o);
      });
      if (!data.checklists.length) apply.firstChild.textContent = "No checklists yet (add them in Settings)";
    }, function () {});
    apply.addEventListener("change", function () {
      var id = apply.value;
      apply.selectedIndex = 0;
      if (!id) return;
      autoSave(flag, api("/admin/cases/" + c.id + "/checklists/" + id, { method: "POST", body: {} })).then(function (res) {
        list.textContent = "";
        res.documents.forEach(function (d) { list.appendChild(docRow(d, onChange)); });
        refreshEmpty();
      }, function () {});
    });
    tools.appendChild(apply);
    var remind = el("button", "mini-button", "Send a reminder");
    remind.type = "button";
    remind.addEventListener("click", function () {
      confirmDialog("Remind " + (c.client ? c.client.name : "the client") + "?", "This posts a message listing the documents still missing, and emails them that they have a new message.", { confirm: "Send reminder" }).then(function (yes) {
        if (!yes) return;
        autoSave(flag, api("/admin/cases/" + c.id + "/remind", { method: "POST", body: {} })).catch(function () {});
      });
    });
    tools.appendChild(remind);
    tools.appendChild(flag);
    box.appendChild(tools);

    var form = el("form", "form inline-form");
    var label = el("input");
    label.required = true;
    label.maxLength = 120;
    label.placeholder = "For example: 2025 W-2 from employer";
    var desc = el("input");
    desc.maxLength = 500;
    desc.placeholder = "Optional";
    var due = el("input");
    due.type = "date";
    var req = el("input");
    req.type = "checkbox";
    req.checked = true;
    form.appendChild(fieldWrap("Document", label));
    form.appendChild(fieldWrap("Details", desc));
    form.appendChild(fieldWrap("Due", due));
    var reqLabel = el("label", "tool-check");
    reqLabel.appendChild(req);
    reqLabel.appendChild(el("span", null, "Required"));
    form.appendChild(reqLabel);
    var add = el("button", "pill", "Request document");
    add.type = "submit";
    form.appendChild(add);
    var error = el("p", "portal-error");
    error.setAttribute("role", "alert");
    form.appendChild(error);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      add.disabled = true;
      error.textContent = "";
      api("/admin/cases/" + c.id + "/documents", { method: "POST", body: { label: label.value, description: desc.value, dueDate: due.value || null, required: req.checked } }).then(function (res) {
        list.appendChild(docRow(res.document, onChange));
        refreshEmpty();
        form.reset();
        req.checked = true;
      }, function (err) { error.textContent = err.message; }).then(function () { add.disabled = false; });
    });
    box.appendChild(form);
    return box;
  }

  // On the case page, before notes.
  CASE_SECTIONS.unshift(function (box, data, c, prompt) {
    box.appendChild(el("h2", null, "Documents"));
    box.appendChild(el("p", "comments-hint", "The client sees this checklist on their portal, sends files through your upload link, and marks each one as sent."));
    box.appendChild(docsPanel(c, data.documents || [], prompt));
  });

  CLIENT_TABS.splice(2, 0, { key: "documents", label: "Documents", render: function (box, data) {
    var byCase = {};
    (data.documents || []).forEach(function (d) { (byCase[d.caseId] = byCase[d.caseId] || []).push(d); });
    var any = false;
    data.cases.forEach(function (k) {
      if (!byCase[k.id]) return;
      any = true;
      var h = el("h3");
      h.appendChild(caseLink(k));
      box.appendChild(h);
      var list = el("ul", "doc-list");
      byCase[k.id].forEach(function (d) { list.appendChild(docRow(d)); });
      box.appendChild(list);
    });
    if (!any) box.appendChild(emptyState("No documents requested from this client yet. Open one of their cases to request documents or apply a checklist."));
  } });

  function loadDocuments(arg, current) {
    var box = document.getElementById("documents-body");
    loading(box);
    return api("/admin/documents").then(function (data) {
      if (current !== routeId) return;
      box.textContent = "";
      box.appendChild(el("h2", null, "Waiting for your review (" + data.toReview.length + ")"));
      var review = el("ul", "doc-list");
      data.toReview.forEach(function (d) { review.appendChild(docRow(d, null, true)); });
      if (!data.toReview.length) review.appendChild(el("li", "empty", "Nothing to review. Documents clients mark as sent show up here."));
      box.appendChild(review);
      box.appendChild(el("h2", null, "Still missing (" + data.missing.length + ")"));
      var missing = el("ul", "doc-list");
      data.missing.forEach(function (d) { missing.appendChild(docRow(d, null, true)); });
      if (!data.missing.length) missing.appendChild(el("li", "empty", "Nothing missing. Request documents from a case page."));
      box.appendChild(missing);
    });
  }

  // Settings: checklist templates. Items are one per line; "(optional)" at
  // the end of a line makes that document optional.
  function itemsToText(items) {
    return items.map(function (i) { return i.label + (i.required ? "" : " (optional)"); }).join("\n");
  }
  function textToItems(text, old) {
    var byLabel = {};
    (old || []).forEach(function (i) { byLabel[i.label.toLowerCase()] = i; });
    return text.split("\n").map(function (line) { return line.trim(); }).filter(Boolean).map(function (line) {
      var optional = /\(optional\)\s*$/i.test(line);
      var label = line.replace(/\s*\(optional\)\s*$/i, "");
      var before = byLabel[label.toLowerCase()];
      return { label: label, description: before ? before.description : "", required: !optional };
    });
  }

  SETTINGS_SECTIONS.push({ order: 20, render: function (box) {
    var section = settingsSection("Document checklists", "Apply one to a case to request all its documents at once. One document per line; add (optional) at the end of a line for documents that are not required.");
    box.appendChild(section);
    var list = el("ul", "template-list");
    section.appendChild(list);
    function editor(t) {
      var item = el("li", "template-item");
      var name = el("input", "text-input");
      name.value = t.name;
      name.maxLength = 100;
      var nFlag = saveFlag();
      name.addEventListener("change", function () {
        autoSave(nFlag, api("/admin/checklists/" + t.id, { method: "PATCH", body: { name: name.value } })).then(function (d) { Object.assign(t, d.checklist); }, function () { name.value = t.name; });
      });
      item.appendChild(fieldWrap("Name", name, nFlag));
      var area = el("textarea", "text-input template-body");
      area.value = itemsToText(t.items);
      var iFlag = saveFlag();
      area.addEventListener("change", function () {
        autoSave(iFlag, api("/admin/checklists/" + t.id, { method: "PATCH", body: { items: textToItems(area.value, t.items) } })).then(function (d) { Object.assign(t, d.checklist); }, function () { area.value = itemsToText(t.items); });
      });
      item.appendChild(fieldWrap("Documents", area, iFlag));
      var remove = el("button", "mini-button danger", "Delete");
      remove.type = "button";
      var dFlag = saveFlag();
      remove.addEventListener("click", function () {
        confirmDialog("Delete the " + t.name + " checklist?", "Cases it was applied to keep their documents.", { confirm: "Delete", danger: true }).then(function (yes) {
          if (!yes) return;
          autoSave(dFlag, api("/admin/checklists/" + t.id, { method: "DELETE" })).then(function () { item.remove(); }, function () {});
        });
      });
      var actions = el("div", "row-actions");
      actions.appendChild(remove);
      actions.appendChild(dFlag);
      item.appendChild(actions);
      return item;
    }
    var form = el("form", "form inline-form");
    var name = el("input");
    name.required = true;
    name.maxLength = 100;
    var area = el("textarea");
    area.required = true;
    area.placeholder = "W-2 from each employer\nLast year's tax return\n1098 mortgage interest statement (optional)";
    form.appendChild(fieldWrap("Name", name));
    form.appendChild(fieldWrap("Documents", area));
    var add = el("button", "pill", "Add checklist");
    add.type = "submit";
    form.appendChild(add);
    var error = el("p", "portal-error");
    error.setAttribute("role", "alert");
    form.appendChild(error);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      add.disabled = true;
      error.textContent = "";
      api("/admin/checklists", { method: "POST", body: { name: name.value, items: textToItems(area.value) } }).then(function (d) {
        var e2 = list.querySelector(".empty");
        if (e2) e2.remove();
        list.appendChild(editor(d.checklist));
        form.reset();
      }, function (err) { error.textContent = err.message; }).then(function () { add.disabled = false; });
    });
    section.appendChild(el("h3", null, "New checklist"));
    section.appendChild(form);
    return api("/admin/checklists").then(function (data) {
      data.checklists.forEach(function (t) { list.appendChild(editor(t)); });
      if (!data.checklists.length) list.appendChild(el("li", "empty", "No checklists yet. Add one below."));
    });
  } });

  // ---------- Security: two-factor login ----------
  function codeForm(buttonText, onCode, danger) {
    var form = el("form", "form inline-form");
    var input = el("input");
    input.autocomplete = "one-time-code";
    input.maxLength = 20;
    input.required = true;
    input.placeholder = "123456";
    form.appendChild(fieldWrap("Authenticator or recovery code", input));
    var button = el("button", "pill" + (danger ? " danger" : ""), buttonText);
    button.type = "submit";
    form.appendChild(button);
    var error = el("p", "portal-error");
    error.setAttribute("role", "alert");
    form.appendChild(error);
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      button.disabled = true;
      error.textContent = "";
      onCode(input.value).catch(function (err) {
        error.textContent = err.message;
        button.disabled = false;
      });
    });
    return form;
  }

  function showRecoveryCodes(box, codes) {
    var note = el("div", "notice warning recovery-box");
    note.appendChild(el("strong", null, "Save these recovery codes now. "));
    note.appendChild(document.createTextNode("Each one logs you in once if you lose your phone. They will not be shown again."));
    var list = el("ol", "recovery-codes");
    codes.forEach(function (c) { list.appendChild(el("li", null, c)); });
    note.appendChild(list);
    var download = el("button", "mini-button", "Download as a text file");
    download.type = "button";
    download.addEventListener("click", function () {
      var blob = new Blob(["818 Accounting Serve admin recovery codes\r\nEach code works once.\r\n\r\n" + codes.join("\r\n") + "\r\n"], { type: "text/plain" });
      var a = el("a");
      a.href = URL.createObjectURL(blob);
      a.download = "818-recovery-codes.txt";
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    });
    note.appendChild(download);
    box.appendChild(note);
  }

  SETTINGS_SECTIONS.push({ order: 40, render: function (box) {
    var section = settingsSection("Security", "Two-factor login: after your password, enter the 6-digit code from an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password and others) instead of the daily admin code.");
    box.appendChild(section);
    var body = el("div");
    section.appendChild(body);
    function render() {
      body.textContent = "";
      return api("/admin/2fa").then(function (st) {
        if (st.enabled) {
          body.appendChild(el("p", null, "Two-factor login is on since " + formatDate(st.enabledAt) + ". Recovery codes left: " + st.recoveryLeft + "."));
          body.appendChild(el("h3", null, "New recovery codes"));
          body.appendChild(el("p", "comments-hint", "Replaces all your recovery codes."));
          body.appendChild(codeForm("Make new codes", function (code) {
            return api("/admin/2fa/recovery-codes", { method: "POST", body: { code: code } }).then(function (d) {
              render().then(function () { showRecoveryCodes(body, d.recoveryCodes); });
            });
          }));
          body.appendChild(el("h3", null, "Turn off two-factor login"));
          body.appendChild(el("p", "comments-hint", "Login goes back to your password and the daily admin code."));
          body.appendChild(codeForm("Turn off", function (code) {
            return api("/admin/2fa/disable", { method: "POST", body: { code: code } }).then(render);
          }, true));
          return;
        }
        body.appendChild(el("p", null, "Two-factor login is off."));
        var start = el("button", "pill", "Set up an authenticator app");
        start.type = "button";
        body.appendChild(start);
        start.addEventListener("click", function () {
          start.disabled = true;
          api("/admin/2fa/setup", { method: "POST", body: {} }).then(function (d) {
            start.remove();
            var steps = el("ol", "setup-steps");
            var one = el("li");
            one.appendChild(document.createTextNode("In your authenticator app, add an account and choose to enter a setup key. Account: 818 Accounting Serve. Key: "));
            one.appendChild(el("code", "setup-key", d.secret.replace(/(.{4})/g, "$1 ").trim()));
            one.appendChild(document.createTextNode(" (time based). On your phone you can also tap "));
            var link = el("a", "client-link", "this setup link");
            link.href = d.uri;
            one.appendChild(link);
            one.appendChild(document.createTextNode("."));
            steps.appendChild(one);
            steps.appendChild(el("li", null, "Type the 6-digit code the app shows to finish."));
            body.appendChild(steps);
            body.appendChild(codeForm("Turn on", function (code) {
              return api("/admin/2fa/enable", { method: "POST", body: { code: code } }).then(function (r) {
                render().then(function () { showRecoveryCodes(body, r.recoveryCodes); });
              });
            }));
          }, function (err) {
            start.disabled = false;
            body.appendChild(el("p", "portal-error", err.message));
          });
        });
      });
    }
    return render();
  } });

  // ---------- Routing ----------
  var VIEWS = {
    dashboard: { title: "Dashboard", nav: "dashboard", load: loadDashboard },
    inbox: { title: "Inbox", nav: "inbox", load: loadInbox },
    cases: { title: "Cases", nav: "cases", load: loadCases },
    case: { title: "Case", nav: "cases", load: loadCase, needsId: true },
    clients: { title: "Clients", nav: "clients", load: loadClients },
    client: { title: "Client", nav: "clients", load: loadClient, needsId: true },
    calendar: { title: "Calendar", nav: "calendar", load: loadCalendar },
    documents: { title: "Documents", nav: "documents", load: loadDocuments },
    settings: { title: "Settings", nav: "settings", load: loadSettings },
  };
  var DEFAULT_VIEW = "dashboard";

  function parseHash() {
    var hash = location.hash.replace(/^#/, "");
    var q = hash.indexOf("?");
    var path = q === -1 ? hash : hash.slice(0, q);
    var parts = path.split("/");
    return { view: parts[0], id: parts[1], tab: parts[2], params: new URLSearchParams(q === -1 ? "" : hash.slice(q + 1)) };
  }

  function route() {
    var h = parseHash();
    // Old links: #intakes and #manage now live in Cases.
    if (h.view === "intakes" || h.view === "manage") h.view = "cases";
    if (h.view === "access") h.view = "settings";
    var spec = VIEWS[h.view];
    if (h.view === "inbox" && h.id && !/^[a-f0-9]{24}$/.test(h.id)) h.id = null;
    if (!spec || (spec.needsId && !/^[a-f0-9]{24}$/.test(h.id || ""))) {
      h.view = DEFAULT_VIEW;
      spec = VIEWS[DEFAULT_VIEW];
    }
    hashParams = h.params;
    var current = ++routeId;
    stopChats();
    cleanups.forEach(function (fn) { fn(); });
    cleanups = [];
    refreshUnread();
    showError("portal-error", "");
    document.querySelectorAll(".admin-view").forEach(function (section) {
      section.hidden = section.id !== "view-" + h.view;
    });
    document.querySelectorAll(".admin-sidebar a").forEach(function (a) {
      if (a.dataset.view === spec.nav) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    document.getElementById("view-title").textContent = spec.title;
    document.title = spec.title + " | 818 Accounting Serve";
    spec.load(h.id, current, h.tab).catch(function (err) {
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
})();
