import { DEFAULTS, MAX_SESSIONS, accountName, limitPageUrl, logoutUrl, refreshBadge, roleName, signOutOrder } from "./sessions.js";
import { SignInError, connect, detectFromHistory, hasSession, matchesSession, portalStartUrl, search, sessionFor } from "./portal.js";
import { parseConsoleUrl, sessionTabCounts, sessionUrl, stableUrl, tabsBySession } from "./links.js";

// Commercial AWS regions, for the region field's suggestions (any valid region code is still accepted).
const REGIONS = {
  "us-east-1": "US East (N. Virginia)", "us-east-2": "US East (Ohio)", "us-west-1": "US West (N. California)", "us-west-2": "US West (Oregon)",
  "af-south-1": "Africa (Cape Town)", "ap-east-1": "Asia Pacific (Hong Kong)", "ap-east-2": "Asia Pacific (Taipei)",
  "ap-south-1": "Asia Pacific (Mumbai)", "ap-south-2": "Asia Pacific (Hyderabad)", "ap-southeast-1": "Asia Pacific (Singapore)",
  "ap-southeast-2": "Asia Pacific (Sydney)", "ap-southeast-3": "Asia Pacific (Jakarta)", "ap-southeast-4": "Asia Pacific (Melbourne)",
  "ap-southeast-5": "Asia Pacific (Malaysia)", "ap-southeast-6": "Asia Pacific (New Zealand)", "ap-southeast-7": "Asia Pacific (Thailand)",
  "ap-northeast-1": "Asia Pacific (Tokyo)", "ap-northeast-2": "Asia Pacific (Seoul)", "ap-northeast-3": "Asia Pacific (Osaka)",
  "ca-central-1": "Canada (Central)", "ca-west-1": "Canada West (Calgary)", "eu-central-1": "Europe (Frankfurt)", "eu-central-2": "Europe (Zurich)",
  "eu-west-1": "Europe (Ireland)", "eu-west-2": "Europe (London)", "eu-west-3": "Europe (Paris)", "eu-south-1": "Europe (Milan)",
  "eu-south-2": "Europe (Spain)", "eu-north-1": "Europe (Stockholm)", "il-central-1": "Israel (Tel Aviv)", "me-south-1": "Middle East (Bahrain)",
  "me-central-1": "Middle East (UAE)", "mx-central-1": "Mexico (Central)", "sa-east-1": "South America (São Paulo)"
};
let historyPrefixes = []; // portal prefixes found in the browsing history, most visited first
const $ = id => document.getElementById(id);
const form = $("settings");
let settings = DEFAULTS;
let sessions = { live: [] };
let accounts = [];        // [{ accountId, accountName, email }]
let pins = [];            // [{ accountId, role, url?, title? }]: permission sets, or pages in them (synced)
let page = null;          // { differentiator, accountId, destination, title } when the current tab is a console page
let accountsNote = null;  // { text, error?, action? } shown above the account list
const expanded = new Set(); // account IDs showing their permission sets
const roles = new Map();  // account ID -> permission set names, "loading" or an Error
let portalClient = null;  // promise of the portal API client, created on first use
const portal = () => portalClient ??= connect(settings.prefix).catch(e => { portalClient = null; throw e; });
let rows = [];            // what each selectable row does: { session }, { account } or { accountId, role, url?, session? }
let selected = 0;
const collapsed = new Set(); // section keys folded by the user (remembered in storage.local)
let renaming = null;      // the pin being renamed inline
let limit = null;         // at 5/5: { row, order, tabs, choice, busy } while the user picks a session to sign out of
let tabs = new Map();     // differentiator -> that session's console tabs, last used first
const tabsOpen = new Set(); // differentiators of sessions showing their tabs
let currentTab = null;    // the tab the popup was opened over

const time = sec => new Date(sec * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const el = (tag, props = {}, ...children) => { const e = Object.assign(document.createElement(tag), props); e.append(...children); return e; };
const button = (text, className, onclick) => el("button", { className: `btn ${className}`, textContent: text, onclick });

// Right after the current tab, and in its tab group if it has one (not at the end of the window).
async function openTab(url) {
  const [current] = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = await chrome.tabs.create({ url, ...(current && { index: current.index + 1, openerTabId: current.id }) });
  if (current?.groupId >= 0) await chrome.tabs.group({ tabIds: tab.id, groupId: current.groupId });
  window.close();
}

async function focusTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
  window.close();
}

async function openOrFocus(url, match) {
  const [tab] = await chrome.tabs.query({ url: match });
  tab ? focusTab(tab) : openTab(url);
}

const consoleTabs = async () => tabsBySession(await chrome.tabs.query({ url: "https://*.console.aws.amazon.com/*" }));
const loadTabs = () => consoleTabs().then(t => { tabs = t; render(); });

// Account rows open their permission sets, tab rows switch to their tab; the others open the console
// (at the pinned page, if any). newTab (⌘/Ctrl): a new tab even when the session already has one.
function activate(row, newTab = false) {
  if (row.account) return toggle(row.account);
  if (row.tab) return focusTab(row.tab);
  openConsole(row, newTab);
}

// Decided on a fresh session list (one may have started since the popup opened): reuse the session for
// this account + permission set if there is one (switching to its last-used tab, unless a page or a new tab
// is asked for); otherwise, at 5/5, ask which session to sign out first.
async function openConsole(row, newTab = false) {
  const accountId = rowAccountId(row);
  const role = row.role ?? (row.session ? roleName(row.session.principal_arn) : "");
  sessions = await refreshBadge();
  const s = sessions.live.find(x => x.differentiator === row.session?.differentiator) ?? (role && sessionFor(accountId, role, sessions.live));
  const [last] = s && !row.url && !newTab ? (await consoleTabs()).get(s.differentiator) ?? [] : [];
  if (last) return focusTab(last);
  if (s) return openTab(sessionUrl(s, row.url, settings.region));
  if (sessions.live.length >= MAX_SESSIONS) return showLimit({ ...row, accountId, role });
  openTab(stableUrl(settings.prefix, accountId, role, row.url));
}

async function showLimit(row) {
  const tabs = sessionTabCounts((await chrome.tabs.query({ url: "https://*.console.aws.amazon.com/*" })).map(t => t.url));
  limit = { row, order: signOutOrder(sessions.live, tabs), tabs, choice: 0 };
  $("search").hidden = true;
  render();
}

function closeLimit() {
  limit = null;
  $("search").hidden = false;
  render();
  $("q").focus();
}

async function signOutAndOpen() {
  const s = limit.order[limit.choice];
  limit.busy = true;
  render();
  await fetch(logoutUrl(s, settings.region), { credentials: "include" }).catch(() => {});
  sessions = await refreshBadge();
  if (sessions.live.some(l => l.differentiator === s.differentiator)) {
    limit.busy = false;
    render();
    return toast("Couldn't sign out of that session");
  }
  const { row } = limit;
  closeLimit();
  openConsole(row);
}

function limitPanel() {
  const { row, order, tabs, choice, busy } = limit;
  const name = accounts.find(a => a.accountId === row.accountId)?.accountName ?? row.accountId;
  const tabText = n => n ? `open in ${n} tab${n > 1 ? "s" : ""}` : "not open in any tab";
  return el("div", { className: "limit" },
    el("h2", {}, "Session limit reached", el("small", { textContent: `(${MAX_SESSIONS}/${MAX_SESSIONS})` })),
    el("p", { className: "note" }, "Sign out of one session to open ",
      el("b", { textContent: `${name}${row.role ? ` · ${row.role}` : ""}${row.title ? ` → ${row.title}` : ""}` }), "."),
    el("div", { role: "radiogroup", ariaLabel: "Session to sign out of" }, ...order.map((s, i) => el("label", {
      className: `choice${i === choice ? " sel" : ""}`, onclick: () => { limit.choice = i; render(); }
    }, el("input", { type: "radio", name: "signout", checked: i === choice, disabled: busy }),
      info(sessionName(s), roleName(s.principal_arn), [`${tabText(tabs.get(s.differentiator) ?? 0)} · expires ${time(s.expiry)}`], s.principal_arn)))),
    el("div", { className: "limit-actions" },
      Object.assign(button("Cancel", "link", closeLimit), { disabled: busy }),
      Object.assign(button(busy ? "Signing out…" : "Sign out & open", "primary", signOutAndOpen), { disabled: busy })));
}

function note({ text, error, action }, className = "") {
  return el("div", { className: `note ${error ? "error" : ""} ${className}` }, text, action ? " " : "", action ?? "");
}

const errorNote = (e, what) => e instanceof SignInError
  ? { text: `Sign in to the access portal to see your ${what}.`, action: button("Sign in", "primary", () => openTab(portalStartUrl(settings.prefix))) }
  : { text: `Couldn't load your ${what}: ${e.message}`, error: true };

function addRow(row, className, ...children) {
  const i = rows.push(row) - 1;
  const div = el("div", { className: `row ${className}`, onclick: ev => activate(row, ev.metaKey || ev.ctrlKey), onmousemove: () => selected !== i && select(i, false) }, ...children);
  div.dataset.i = i;
  return div;
}

const activeTag = title => el("span", { className: "status", textContent: "Active", title });
// On a row that needs a new session while all 5 are used.
const limitTag = () => sessions.live.length >= MAX_SESSIONS
  ? el("span", { className: "status full", textContent: "Limit reached", title: "You'll be asked to sign out of a session first" }) : "";

// AWS sometimes sends an empty account alias: use the account name from the portal instead.
const sessionName = s => s.account_alias || accounts.find(a => a.accountId === s.principal_arn?.split(":")[4])?.accountName || accountName(s);

const info = (title, role, detail = [], tooltip = "") =>
  el("div", { className: "info", title: tooltip },
    el("span", { className: "title" }, title, role ? el("span", { className: "role", textContent: ` · ${role}` }) : ""),
    detail.length ? el("small", {}, ...detail) : "");

let toastTimer;
function toast(text) {
  const t = $("toast");
  Object.assign(t, { textContent: text, hidden: false });
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 1500);
}

const copyText = (text, done) => navigator.clipboard.writeText(text).then(() => toast(done), () => toast("Couldn't copy"));
const copyAccountId = id => copyText(id, `Copied ${id}`);

// Browser bookmark in an "AWS" folder under Other bookmarks / Other favorites (optional permission, asked on first use).
async function bookmark(title, url) {
  if (!await chrome.permissions.request({ permissions: ["bookmarks"] })) return;
  const [root] = await chrome.bookmarks.getTree();
  const other = root.children[1];
  const folder = other.children.find(c => !c.url && c.title === "AWS") ?? await chrome.bookmarks.create({ parentId: other.id, title: "AWS" });
  await chrome.bookmarks.create({ parentId: folder.id, title, url });
  toast(`Bookmarked in ${other.title} › AWS`);
}

// Account ID followed by a copy icon, like the access portal.
const accountIdWithCopy = id => [id, el("button", {
  className: "copy", title: "Copy account ID (⌘C / Ctrl+C)", ariaLabel: `Copy account ID ${id}`,
  innerHTML: '<svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 1h8a2 2 0 0 1 2 2v8h-1.5V3a.5.5 0 0 0-.5-.5H5V1Zm-2 3h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm0 1.5a.5.5 0 0 0-.5.5v7a.5.5 0 0 0 .5.5h7a.5.5 0 0 0 .5-.5V6a.5.5 0 0 0-.5-.5H3Z"/></svg>',
  onclick: ev => { ev.stopPropagation(); copyAccountId(id); }
})];

const rowAccountId = row => row.account?.accountId ?? row.accountId ?? row.session?.principal_arn?.split(":")[4];

const samePin = (a, b) => a.accountId === b.accountId && a.role === b.role && (a.url ?? "") === (b.url ?? "");
const isPinned = p => pins.some(x => samePin(x, p));

function togglePin(p) {
  const was = pins;
  pins = isPinned(p) ? pins.filter(x => !samePin(x, p)) : [...pins, p];
  // storage.sync allows 8 KB per item (about 40 page pins)
  chrome.storage.sync.set({ pins }).catch(() => { pins = was; render(); toast("Too many pins: unpin some first"); });
  render();
}

const pinButton = (p, label) => {
  const on = isPinned(p);
  return el("button", {
    className: `pin${on ? " on" : ""}`, textContent: on ? "★" : "☆",
    title: on ? "Unpin" : "Pin for one-click sign-in", ariaLabel: `${on ? "Unpin" : "Pin"} ${label}`,
    onclick: ev => { ev.stopPropagation(); togglePin(p); }
  });
};

// A pin's custom name, if any: it replaces the account name wherever that permission set shows up.
const pinLabel = (accountId, role) => pins.find(x => samePin(x, { accountId, role }))?.label;
const sessionLabel = s => pinLabel(rowAccountId({ session: s }), roleName(s.principal_arn)) || sessionName(s);

// An active session; if its permission set is pinned, it can be renamed here too (✎ / F2).
function sessionRow(s) {
  const accountId = rowAccountId({ session: s }), role = roleName(s.principal_arn);
  const stored = pins.find(x => samePin(x, { accountId, role }));
  const pin = stored && { ...stored, accountName: sessionName(s) };
  return addRow({ session: s, pin }, "",
    pin && renaming && samePin(renaming, pin) ? renameField(pin)
      : info(sessionLabel(s), role, [...accountIdWithCopy(accountId), ` · expires ${time(s.expiry)}`], s.principal_arn),
    tabsChip(s),
    Object.assign(button("Sign out", "", ev => { ev.stopPropagation(); signOut(s); }), { title: "Sign out of this session (Delete)" }),
    // Unpinned: an invisible ✎ keeps the Sign out buttons aligned.
    pin ? renameButton(pin) : el("button", { className: "rename-btn", textContent: "✎", disabled: true, ariaHidden: "true", style: "visibility: hidden" }),
    pinButton({ accountId, role }, `${sessionName(s)} ${role}`));
}

// "2 tabs ▸": shows the session's console tabs under it (→ / ←).
function tabsChip(s) {
  const n = tabs.get(s.differentiator)?.length;
  if (!n) return "";
  const open = tabsOpen.has(s.differentiator);
  return el("button", {
    className: "tabs-chip", textContent: `${n} tab${n > 1 ? "s" : ""} ${open ? "▾" : "▸"}`, ariaExpanded: open,
    title: `${open ? "Hide" : "Show"} its tabs (${open ? "←" : "→"}). Enter switches to the last used one; ⌘/Ctrl+Enter opens a new tab.`,
    onclick: ev => { ev.stopPropagation(); toggleTabs(s); }
  });
}

function toggleTabs(s, open = !tabsOpen.has(s.differentiator)) {
  if (open) tabsOpen.add(s.differentiator); else tabsOpen.delete(s.differentiator);
  render();
  select(rows.findIndex(r => r.session === s && !r.role && !r.url) + (open ? 1 : 0));
}

// A console tab of an active session, listed under it. ("of", not "session": Delete must not sign out from here.)
const tabRow = (t, s) => addRow({ tab: t, of: s }, "sub",
  info(t.title || new URL(t.url).pathname, null, [], t.url),
  t.id === currentTab?.id ? el("small", { className: "here", textContent: "Current tab" }) : "");

const renameButton = p => el("button", { className: "rename-btn", textContent: "✎", title: "Rename (F2)", ariaLabel: `Rename ${p.label || p.accountName}`,
  onclick: ev => { ev.stopPropagation(); startRename(p); } });

// A permission set row in an opened account.
function roleRow(account, role) {
  const s = sessionFor(account.accountId, role, sessions.live);
  return addRow({ accountId: account.accountId, role, session: s }, "sub", info(role),
    s ? activeTag("Opens your existing console session") : limitTag(),
    pinButton({ accountId: account.accountId, role }, `${account.accountName} ${role}`));
}

// A pinned permission set, or a pinned page in it, with no active session.
function pinRow(p) {
  const page = p.url ? `→ ${p.title || new URL(p.url).pathname}` : "";
  // Renamed: the custom name replaces the account name, which moves to the detail line.
  const detail = p.label ? [`${p.accountName} `, page] : p.url ? [page] : accountIdWithCopy(p.accountId);
  return addRow({ accountId: p.accountId, role: p.role, url: p.url, title: p.title, pin: p }, "",
    renaming && samePin(renaming, p) ? renameField(p) : info(p.label || p.accountName, p.role || "any role", detail, p.url ?? ""),
    limitTag(),
    renameButton(p),
    pinButton(p, `${p.accountName} ${p.role} ${p.title ?? ""}`));
}

// A pinned page of an active session, listed under it. A custom name replaces the page title.
function pageRow(p, s) {
  const page = `→ ${p.title || new URL(p.url).pathname}`;
  return addRow({ accountId: p.accountId, role: p.role, url: p.url, title: p.title, session: s, pin: p }, "sub",
    renaming && samePin(renaming, p) ? renameField(p) : info(p.label || page, null, p.label ? [page] : [], p.url),
    renameButton(p),
    pinButton(p, `${p.accountName} ${p.role} ${p.title ?? ""}`));
}

function startRename(p) {
  renaming = p;
  render();
  const input = document.querySelector("input.rename");
  input.focus();
  input.select();
}

// Inline name editor: Enter or leaving the field saves, Esc cancels; an empty name restores the default.
function renameField(p) {
  const input = el("input", {
    className: "rename", value: renaming.draft ?? (p.label || p.accountName), ariaLabel: "Pin name", placeholder: p.accountName,
    onclick: ev => ev.stopPropagation(),
    oninput: () => { renaming.draft = input.value; },
    // A redraw (sessions or accounts arriving) recreates the field and refocuses it: only a real blur saves.
    onblur: () => setTimeout(() => document.activeElement?.matches("input.rename") || renamePin(p, input.value)),
    onkeydown: ev => {
      ev.stopPropagation(); // keep ↑↓/Enter/Delete for the field, not the list
      if (ev.key === "Enter") renamePin(p, input.value);
      else if (ev.key === "Escape") { ev.preventDefault(); renamePin(p, null); }
    }
  });
  return el("div", { className: "info" }, input);
}

function renamePin(p, name) {
  if (!renaming) return; // Enter already saved; this is the blur that follows
  renaming = null;
  const label = name?.trim();
  if (name !== null) {
    const was = pins;
    pins = pins.map(({ label: old, ...x }) => samePin(x, p) ? { ...x, ...(label && label !== p.accountName ? { label } : {}) } : { ...x, ...(old ? { label: old } : {}) });
    chrome.storage.sync.set({ pins }).catch(() => { pins = was; render(); toast("Couldn't save: too many pins"); });
  }
  render();
  $("q").focus();
}

// The console page in the current tab: copy its stable link, bookmark it or pin it.
function pageCard() {
  if (!page || !settings.prefix) return null;
  const s = sessions.live.find(x => x.differentiator === page.differentiator);
  const role = s ? roleName(s.principal_arn) : "";
  const name = accounts.find(a => a.accountId === page.accountId)?.accountName ?? (s ? sessionName(s) : page.accountId);
  const link = stableUrl(settings.prefix, page.accountId, role, page.destination);
  return el("div", { className: "page-card" },
    info(name, role, [page.title], link),
    button("Copy link", "", () => copyText(link, "Stable link copied")),
    button("Bookmark", "", () => bookmark(`${name}${role ? ` · ${role}` : ""} — ${page.title}`, link)),
    pinButton({ accountId: page.accountId, role, url: page.destination, title: page.title }, "this page"),
    el("small", { className: "here", textContent: "Current tab" }));
}

// A section heading that folds its content (built only when shown, so ↑/↓ skip folded rows).
// While searching, every section shows its matches.
function section(nodes, key, title, count, content) {
  const searching = !!$("q").value;
  const open = searching || !collapsed.has(key);
  nodes.push(el("h2", {
    className: `section${searching ? "" : " foldable"}`, ariaExpanded: open, title: searching ? "" : open ? "Collapse" : "Expand",
    onclick: searching ? null : () => {
      if (!collapsed.delete(key)) collapsed.add(key);
      chrome.storage.local.set({ collapsed: [...collapsed] });
      render();
    }
  }, el("span", { className: "chevron", textContent: open ? "▾" : "▸" }), title, count ? el("small", { textContent: count }) : ""));
  if (open) nodes.push(...content());
}

// An account row, followed by its permission sets when expanded.
function accountRows(a) {
  const open = expanded.has(a.accountId);
  const nodes = [addRow({ account: a }, "",
    el("span", { className: "chevron", textContent: open ? "▾" : "▸" }),
    info(a.accountName, null, [...accountIdWithCopy(a.accountId), ` · ${a.email}`]),
    hasSession(a.accountId, sessions.live) ? activeTag("You have a console session in this account") : "")];
  const list = open && roles.get(a.accountId);
  if (list === "loading") nodes.push(note({ text: "Loading permission sets…" }, "sub"));
  else if (list instanceof Error) nodes.push(note(errorNote(list, "permission sets"), "sub"));
  else if (list) nodes.push(...list.map(role => roleRow(a, role)));
  return nodes;
}

async function toggle(a, open = !expanded.has(a.accountId)) {
  if (!open) { expanded.delete(a.accountId); return render(); }
  expanded.add(a.accountId);
  if (roles.get(a.accountId) === "loading") return render();
  if (!Array.isArray(roles.get(a.accountId))) {
    roles.set(a.accountId, "loading");
    render();
    try { roles.set(a.accountId, await (await portal()).roles(a.accountId)); }
    catch (e) { roles.set(a.accountId, e); }
  }
  render();
  const first = rows.findIndex(r => r.role && r.accountId === a.accountId);
  if (first >= 0) select(first);
}

function render() {
  const q = $("q").value;
  const n = sessions.live.length;
  const counter = $("counter");
  counter.hidden = !!sessions.error;
  counter.textContent = `${n}/${MAX_SESSIONS} sessions`;
  counter.className = `counter${n >= MAX_SESSIONS ? " full" : n === MAX_SESSIONS - 1 ? " warn" : ""}`;

  rows = [];
  if (limit) return $("results").replaceChildren(limitPanel());
  const side = [], nodes = []; // right column, left column
  const card = !q && pageCard();
  if (card) side.push(card); // no heading: the card says it's the current tab
  // Pins work before the account list loads (the name then falls back to the account ID).
  const named = pins.map(p => ({ ...(accounts.find(a => a.accountId === p.accountId) ?? { accountName: p.accountId, email: "" }), ...p }));
  // A pin with an active session is listed under Active sessions instead: a permission set as the session
  // itself (with its ★), a page under its session. When searching, a session shows if it or one of its pages matches.
  const sessionPages = s => {
    const own = named.filter(p => p.url && sessionFor(p.accountId, p.role, [s]));
    return matchesSession(s, q, `${sessionLabel(s)} ${sessionName(s)}`) ? own : search(own, q);
  };
  const liveMatches = sessions.live.map(s => [s, sessionPages(s)])
    .filter(([s, pages]) => pages.length || matchesSession(s, q, `${sessionLabel(s)} ${sessionName(s)}`));
  if (sessions.error) {
    section(side, "sessions", "Active sessions", "", () => [note({ text: "Can't read your console sessions. Are you signed in to the AWS console?", error: true })]);
  } else if (!q || liveMatches.length) {
    section(side, "sessions", "Active sessions", `(${n}/${MAX_SESSIONS})`, () => [...(n ? [] : [note({ text: "No active console session." })]),
      ...liveMatches.flatMap(([s, pages]) => [sessionRow(s),
        ...(tabsOpen.has(s.differentiator) ? (tabs.get(s.differentiator) ?? []).map(t => tabRow(t, s)) : []),
        ...pages.map(p => pageRow(p, s))])]);
  }

  const shownPins = search(named.filter(p => !sessionFor(p.accountId, p.role, sessions.live)), q);
  if (shownPins.length) section(side, "pinned", "Pinned", `(${shownPins.length})`, () => shownPins.map(pinRow));

  const matches = search(accounts, q);
  if (matches.length || !shownPins.length || accountsNote) // no empty heading when only pins match
    nodes.push( // not foldable: it has a column of its own
      el("h2", {}, "Accounts", accounts.length ? el("small", { textContent: `(${matches.length})` }) : ""),
      ...(accountsNote ? [note(accountsNote)] : []),
      ...(q && accounts.length && !matches.length && !shownPins.length ? [note({ text: `No account matches “${q}”.` })] : []),
      ...matches.slice(0, 300).flatMap(accountRows));

  // Rows are numbered right column first, so ↓ from the search box goes to sessions and pins before accounts.
  // The columns are rebuilt on each redraw: keep where they were scrolled to.
  const scrolled = Object.fromEntries([...$("results").children].map(c => [c.tagName + c.className, c.scrollTop]));
  const columns = [el("div", {}, ...nodes), el("aside", {}, ...side)].filter(c => c.childElementCount);
  $("results").replaceChildren(...columns);
  for (const c of columns) c.scrollTop = scrolled[c.tagName + c.className] ?? 0;
  select(Math.min(selected, rows.length - 1), false);
  document.querySelector("input.rename")?.focus();
}

function select(i, scroll = true) {
  selected = Math.max(0, i);
  for (const r of document.querySelectorAll(".row")) r.classList.toggle("sel", +r.dataset.i === selected);
  if (scroll) document.querySelector(".row.sel")?.scrollIntoView({ block: "nearest" });
}

// One call (per page of 100 accounts); a saved copy shows instantly while it refreshes.
async function loadAccounts() {
  if (!settings.prefix) {
    accounts = [];
    accountsNote = { text: "Set your access portal prefix in ⚙ Settings to search your accounts." };
    return render();
  }
  const { accounts: saved } = await chrome.storage.local.get("accounts");
  if (saved?.prefix === settings.prefix) accounts = saved.list;
  accountsNote = accounts.length ? null : { text: "Loading your accounts…" };
  render();
  try {
    accounts = await (await portal()).accounts();
    accountsNote = accounts.length ? null : { text: "No account is assigned to you in this access portal." };
    await chrome.storage.local.set({ accounts: { prefix: settings.prefix, list: accounts } });
  } catch (e) {
    accountsNote = e instanceof SignInError && accounts.length
      ? { ...errorNote(e, "accounts"), text: "Saved list. Sign in to the access portal to refresh it." }
      : errorNote(e, "accounts");
  }
  render();
}

// Forget everything fetched from the portal (Refresh, or a new portal prefix).
function resetPortal() {
  portalClient = null;
  roles.clear();
  expanded.clear();
}

async function signOut(s) {
  // Show progress on the session's Sign out button (the action may come from the Delete key on another row).
  const i = rows.findIndex(r => r.session === s && !r.role);
  const btn = document.querySelector(`.row[data-i="${i}"] button`);
  if (btn) Object.assign(btn, { disabled: true, textContent: "Signing out…" });
  await fetch(logoutUrl(s, settings.region), { credentials: "include" }).catch(() => {});
  sessions = await refreshBadge();
  render();
  // AWS changed something or the logout needs its page: let AWS do it in a tab.
  if (sessions.live.some(l => l.differentiator === s.differentiator)) chrome.tabs.create({ url: logoutUrl(s, settings.region) });
}

function showSettings(on) {
  limit = null;
  form.hidden = !on;
  for (const id of ["search", "results", "footer"]) $(id).hidden = on;
  $("toggle-settings").setAttribute("aria-pressed", on);
  (on ? form.prefix : $("q")).focus();
  if (on) suggestFromHistory();
}

// Input with a suggestion list. Unlike <datalist>, which filters by the current value (so a pre-filled
// field only suggests itself), it shows every option on focus and filters only once you type.
function combobox(input, getOptions) {
  const list = el("ul", { className: "combo", hidden: true, role: "listbox" });
  input.after(list);
  let typed = false, active = -1, shown = [];
  const pick = o => { input.value = o.value; list.hidden = true; };
  const render = () => {
    const q = typed ? input.value.toLowerCase() : "";
    shown = getOptions().filter(o => `${o.value} ${o.label ?? ""}`.toLowerCase().includes(q));
    list.replaceChildren(...shown.map((o, i) => el("li", {
      role: "option",
      className: [i === active && "active", o.value === input.value && "current"].filter(Boolean).join(" "),
      onmousedown: ev => { ev.preventDefault(); pick(o); } // preventDefault keeps focus in the input
    }, el("b", { textContent: o.value }), o.label ? el("span", { textContent: o.label }) : "")));
    list.hidden = !shown.length;
    list.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  };
  const open = () => { typed = false; active = -1; render(); };
  input.addEventListener("focus", open);
  input.addEventListener("click", () => list.hidden && open()); // already focused after a pick
  input.addEventListener("input", () => { typed = true; active = -1; render(); });
  input.addEventListener("blur", () => { list.hidden = true; });
  input.addEventListener("keydown", ev => {
    if (list.hidden) return;
    const n = shown.length;
    if (ev.key === "ArrowDown") active = (active + 1) % n;
    else if (ev.key === "ArrowUp") active = active <= 0 ? n - 1 : active - 1;
    else if (ev.key === "Enter" && active >= 0) pick(shown[active]);
    else if (ev.key === "Escape") list.hidden = true;
    else return;
    ev.preventDefault();
    if (!list.hidden) render();
  });
}

// Optional "history" permission: only asked for when the user clicks the button.
async function suggestFromHistory() {
  const granted = await chrome.permissions.contains({ permissions: ["history"] });
  $("history-btn").hidden = granted;
  if (!granted) return;
  const items = await chrome.history.search({ text: "aws", startTime: 0, maxResults: 10000 });
  const { prefixes, regions } = detectFromHistory(items);
  historyPrefixes = prefixes;
  if (document.activeElement === form.prefix) form.prefix.dispatchEvent(new Event("focus")); // show them now
  if (!form.prefix.value && prefixes[0]) form.prefix.value = prefixes[0];
  if (!settings.prefix && regions[0]) form.region.value = regions[0]; // first setup only: never override a saved region
  $("history-hint").textContent = prefixes.length
    ? `Found in your browsing history: ${prefixes.join(", ")}.`
    : "No access portal found in your browsing history.";
}

$("q").addEventListener("input", () => {
  selected = 0;
  render();
  // Narrowed down to one account: show its permission sets right away.
  const matches = search(accounts, $("q").value);
  if ($("q").value && matches.length === 1) toggle(matches[0], true);
});
document.addEventListener("keydown", ev => {
  if (limit && !limit.busy) { // session picker: ↑↓ choose, Enter signs out and opens, Esc goes back
    const n = limit.order.length;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") limit.choice = (limit.choice + (ev.key === "ArrowDown" ? 1 : n - 1)) % n;
    else if (ev.key === "Enter") signOutAndOpen();
    else if (ev.key === "Escape") return ev.preventDefault(), closeLimit();
    else return;
    ev.preventDefault();
    return render();
  }
  if (!form.hidden || !rows.length) return;
  const row = rows[selected];
  const q = $("q");
  const caretAtEnd = q.selectionStart === q.value.length; // otherwise ← → move the caret in the search box
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    select((selected + (ev.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
  } else if (ev.key === "Enter") {
    ev.preventDefault();
    activate(row, ev.metaKey || ev.ctrlKey);
  } else if (ev.key.toLowerCase() === "c" && (ev.metaKey || ev.ctrlKey) && q.selectionStart === q.selectionEnd && rowAccountId(row)) {
    // ⌘C / Ctrl+C with no text selected in the search box: copy the selected row's account ID.
    ev.preventDefault();
    copyAccountId(rowAccountId(row));
  } else if (ev.key === "F2" && row.pin) {
    ev.preventDefault();
    startRename(row.pin);
  } else if (row.session && ((ev.key === "Delete" && caretAtEnd) || (ev.key === "Backspace" && !q.value))) {
    // Delete (fn+delete on a Mac), or Backspace with an empty search box: sign out of the selected session.
    ev.preventDefault();
    signOut(row.session);
  } else if ((ev.key === "ArrowRight" || ev.key === "ArrowLeft") && caretAtEnd && (row.of || (row.session && !row.role && !row.url && tabs.has(row.session.differentiator)))) {
    // A session's tabs: → shows them, ← hides them (from the session or one of its tabs).
    ev.preventDefault();
    toggleTabs(row.of ?? row.session, ev.key === "ArrowRight");
  } else if (ev.key === "ArrowRight" && caretAtEnd && row.account && !expanded.has(row.account.accountId)) {
    ev.preventDefault();
    toggle(row.account, true);
  } else if (ev.key === "ArrowLeft" && caretAtEnd && (row.role || expanded.has(row.account?.accountId))) {
    ev.preventDefault();
    const accountId = row.account?.accountId ?? row.accountId;
    toggle(accounts.find(a => a.accountId === accountId), false);
    select(rows.findIndex(r => r.account?.accountId === accountId));
  }
});
$("history-btn").onclick = () => chrome.permissions.request({ permissions: ["history"] }).then(ok => ok && suggestFromHistory());
combobox(form.prefix, () => historyPrefixes.map(value => ({ value })));
combobox(form.region, () => Object.entries(REGIONS).map(([value, label]) => ({ value, label })));
$("toggle-settings").onclick = () => showSettings(form.hidden);
$("refresh").onclick = () => { refreshBadge().then(s => { sessions = s; render(); }); loadTabs(); resetPortal(); loadAccounts(); };
$("portal").onclick = () => settings.prefix ? openTab(portalStartUrl(settings.prefix)) : showSettings(true);
$("limit").onclick = () => openOrFocus(limitPageUrl(settings.region), "https://*.signin.aws.amazon.com/sessions/limit*");

form.onsubmit = async ev => {
  ev.preventDefault();
  settings = { prefix: form.prefix.value.trim().toLowerCase(), region: form.region.value.trim() };
  await chrome.storage.sync.set(settings);
  resetPortal();
  accounts = [];
  $("welcome").hidden = true;
  showSettings(false);
  refreshBadge().then(s => { sessions = s; render(); });
  loadAccounts();
};

const stored = await chrome.storage.sync.get({ ...DEFAULTS, pins: [] });
for (const key of (await chrome.storage.local.get({ collapsed: [] })).collapsed) collapsed.add(key);
settings = { prefix: stored.prefix, region: stored.region };
pins = stored.pins.map(p => typeof p === "string" ? { accountId: p.split("/")[0], role: p.split("/")[1] } : p); // "id/role" in an earlier version
[currentTab] = await chrome.tabs.query({ active: true, currentWindow: true });
const consolePage = currentTab?.url && parseConsoleUrl(currentTab.url);
if (consolePage) page = { ...consolePage, title: currentTab.title || "AWS console" };
chrome.storage.sync.remove("pinned"); // whole-account pins from an earlier version
form.prefix.value = settings.prefix;
form.region.value = settings.region;
$("welcome").hidden = !!settings.prefix;
if (!settings.prefix) showSettings(true);
render();
refreshBadge().then(s => { sessions = s; render(); });
loadTabs();
loadAccounts();
