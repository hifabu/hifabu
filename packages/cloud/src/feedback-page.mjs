import { createHash } from "node:crypto";
import { canonicalFeedbackId } from "./feedback-client.mjs";
import { escapeHtml, loginStyleHash, page } from "./login-page.mjs";
import { cloudRoutes } from "./transport.mjs";

export const adminFeedbackPath = "/admin/feedback";
export const accountFeedbackPath = "/account/feedback";

const style = `
.feedback { max-width: 1080px; gap: 26px; }
.feedback > *, #feedback > *, .board > * { min-width: 0; }
.feedback h2, .feedback h3 { margin: 0; }
.feedback h2 { font-size: 18px; }
.feedback h3 { font-size: 15px; }
.feedback nav, .actions, .meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; }
.feedback nav { padding-bottom: 14px; border-bottom: 1px solid var(--line); }
.feedback nav a, .feedback nav [aria-current] { display: inline-flex; align-items: center; height: 34px; font-size: 14px; }
.feedback [aria-current] { font-weight: 600; }
.identity { margin-left: auto; overflow-wrap: anywhere; }
#feedback, .section { display: grid; gap: 12px; }
#feedback { gap: 24px; }
.mine, .detail { width: 100%; max-width: 680px; margin: 0 auto; }
.board { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 18px; align-items: start; }
.board h2 { border-bottom: 1px solid var(--line); padding-bottom: 6px; font-size: 15px; }
.item { display: grid; gap: 3px; padding: 10px 12px; border: 1px solid var(--line); background: var(--paper);
  border-radius: 8px; text-decoration: none; overflow-wrap: anywhere; min-height: 34px; }
.board > section { padding: 12px; border: 1px solid var(--line); border-radius: 10px; }
.board section[data-drop-active] { outline: 2px solid var(--ink); outline-offset: 2px; }
.board .section { gap: 8px; }
.board [draggable=true] { cursor: grab; }
.board .item { border: 0; background: none; }
.board .item:hover { text-decoration: underline; }
.board-card { border: 1px solid var(--line); border-radius: 8px; background: var(--paper); }
.board-card[aria-busy=true] { opacity: .65; }
.board-actions { padding: 0 8px 8px; gap: 4px; }
.feedback .board-actions button { min-height: 32px; padding: 3px 8px; }
.board-result { position: sticky; bottom: 12px; z-index: 1; background: var(--paper); }
.board-result button, .board-result a { white-space: nowrap; }
.board .waiting { border-top: 1px solid var(--line); padding-top: 10px; }
@media (hover: hover) and (pointer: fine) {
  .board-card:not(:hover):not(:focus-within) .board-actions { opacity: 0; }
}
.item:hover { border-color: var(--ink-muted); }
.mine .items, details .items { border-top: 1px solid var(--line); }
.mine .item, details .item { border: 0; border-bottom: 1px solid var(--line); border-radius: 0; background: none; }
.mine .item:hover, details .item:hover { background: var(--paper); text-decoration: underline; }
.mine .item-title { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; }
.meta, .muted { color: var(--ink-muted); font-size: 13px; }
.meta { overflow-wrap: anywhere; }
.feedback-number { overflow-wrap: anywhere; }
.feedback-number-id { white-space: nowrap; }
#feedback[data-admin=true] .feedback-number-prefix { user-select: none; }
.pill { width: fit-content; border: 1px solid var(--line); border-radius: 999px; padding: 0 9px; font-size: 13px; }
.warning { border-color: #e6c84f; background: #fff8dc; color: #6b5d1c; }
.good { border-color: var(--success-line); background: var(--success-bg); color: var(--success); }
.note { padding: 12px 16px; border: 1px solid var(--line); border-radius: 8px; }
.note.warning { border-color: #e6c84f; }
.note.good { border-color: var(--success-line); }
.detail h1, .plain, .timeline { overflow-wrap: anywhere; white-space: pre-wrap; }
.timeline { margin: 0; padding-left: 22px; }
.timeline li + li { margin-top: 6px; }
.photos { display: flex; flex-wrap: wrap; gap: 12px; }
.photos img { display: block; max-width: 100%; max-height: 200px; object-fit: contain; border: 1px solid var(--line); border-radius: 8px; }
.steps { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px; }
.steps span { border-top: 3px solid var(--line); padding-top: 6px; }
.steps .reached { border-color: var(--ink); }
summary { cursor: pointer; min-height: 34px; padding-block: 5px; }
.feedback button { min-height: 38px; font-size: 14px; }
.feedback button:disabled { opacity: .6; cursor: wait; }
.feedback form { border: 0; border-top: 1px solid var(--line); border-radius: 0; background: none; padding: 14px 0 0; }
.feedback input, .feedback textarea { font: inherit; color: inherit; max-width: 100%; }
.feedback textarea, .feedback input[type=text] {
  width: 100%; border: 1px solid var(--control); border-radius: 8px; background: var(--paper); padding: 7px 10px; min-height: 38px;
}
.feedback textarea { min-height: 80px; resize: vertical; }
.feedback input[type=file] { display: block; min-height: 38px; }
.feedback input[type=file]::file-selector-button { font: inherit; min-height: 34px; }
.feedback label { display: grid; gap: 3px; min-width: 0; font-size: 14px; }
.feedback fieldset { min-width: 0; border: 0; margin: 0; padding: 0; display: grid; gap: 6px; }
.feedback legend { margin-bottom: 6px; }
.feedback .part { display: grid; grid-template-columns: 90px minmax(0, 1fr); align-items: center; gap: 10px; }
.feedback .part label { display: flex; align-items: center; gap: 8px; min-height: 34px; }
.feedback [hidden] { display: none; }
.empty { padding: 36px 0; text-align: center; }
@media (any-pointer: coarse) {
  .board-card:not(:hover):not(:focus-within) .board-actions { opacity: 1; }
}
@media (max-width: 760px) {
  body { padding: 16px; }
  .board { grid-template-columns: 1fr; }
  .identity { margin-left: 0; }
}
@media (prefers-color-scheme: dark) {
  .warning { background: #2e2a17; color: #f3dd85; }
}
`;

const routes = Object.fromEntries(cloudRoutes.filter(({ command }) => command.startsWith("feedback."))
  .map(({ command, method, path }) => [command, { method, path }]));

// Runs in the page. All material read from the commands is rendered as text nodes.
function runFeedbackPage(routes, canonicalFeedbackId) {
  const root = document.getElementById("feedback");
  const admin = root.dataset.admin === "true";
  const policyVersion = root.dataset.policy;
  const base = location.pathname;
  const query = new URLSearchParams(location.search);
  const requestedId = query.get("id");
  const id = requestedId === null ? null : canonicalFeedbackId(requestedId) ?? "!";
  if (requestedId !== id) {
    query.set("id", id);
    history.replaceState(history.state, "", base + "?" + query + location.hash);
  }
  const command = admin ? "feedback.admin." : "feedback.";
  const labels = { received: "已收到", needs_info: "需要补充", scheduled: "已排期", in_progress: "处理中", released: "已发布", declined: "暂不做" };
  const parts = { plugin: "插件", executor: "发布机", website: "网站" };
  const guide = "在 Claude 里说「提个问题」就能提，可以附截图。";
  const entries = new Map();
  let adminSummaries;
  let offset = 0;

  const pending = new Set(["received", "needs_info"]);
  const boardMoves = {
    received: ["scheduled", "declined"], needs_info: ["scheduled", "declined"],
    scheduled: ["return"], in_progress: ["return"], declined: ["return"], released: [],
  };
  const saving = new Set();
  const refreshNeeded = new Set();
  const expanded = new Set();
  const narrow = matchMedia("(max-width: 760px)");
  const finePointer = matchMedia("(any-pointer: fine)");
  let pointerType;
  let dragging;
  let resultBar;

  function el(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    node.append(...children.flat().filter((child) => child != null && child !== false));
    return node;
  }

  const p = (value, className = "") => el("p", { class: className }, value);
  const button = (label, click, className = "") => {
    const node = el("button", { type: "button", class: className }, label);
    node.addEventListener("click", click);
    return node;
  };
  const link = (label, href, className = "link-text") => el("a", { href, class: className }, label);
  const format = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });
  const time = (value) => el("time", { datetime: new Date(value).toISOString() }, format.format(value));
  const presentTitle = ({ body, id }) => {
    const line = body?.trim().split(/\r?\n/)[0];
    const chars = line ? [...line] : [];
    return chars.length > 48 ? chars.slice(0, 48).join("") + "…" : line || id;
  };

  function feedbackNumber({ id, displayId = id }, compact) {
    const suffix = "-" + id;
    const prefix = displayId.endsWith(suffix) ? displayId.slice(0, -suffix.length) : "";
    const chars = [...prefix];
    const name = compact && chars.length > 14 ? chars.slice(0, 13).join("") + "…" : prefix;
    return el("span", { class: "feedback-number", "data-feedback-id": id, ...(compact && { title: displayId }) },
      name ? el("span", { class: "feedback-number-prefix" }, name) : null,
      name ? el("wbr") : null,
      el("span", { class: "feedback-number-id" },
        name ? el("span", { class: "feedback-number-prefix" }, "-") : null, id));
  }

  if (admin) document.addEventListener("copy", (event) => {
    const selected = window.getSelection();
    if (!selected || selected.isCollapsed || !event.clipboardData) return;
    const anchor = selected.anchorNode;
    const element = anchor?.nodeType === 1 ? anchor : anchor?.parentElement;
    const number = element?.closest("[data-feedback-id]");
    if (!number?.contains(selected.focusNode)) return;
    event.clipboardData.setData("text/plain", number.dataset.feedbackId);
    event.preventDefault();
  });
  const status = ({ status }) => (admin ? { released: "已上线", declined: "不做" }[status] : undefined) ?? labels[status];
  const question = (item) => item.messages.find(({ sender, round }) => sender === "owner" && round === item.activeRound)?.body;
  const instructions = (components) => Object.entries(parts).flatMap(([key, label]) => {
    const version = components?.[key];
    if (!version) return [];
    if (key === "website") return ["网站已更新，刷新就能用"];
    return [label + " " + version + " 起可用" + (key === "executor" ? "，在发布机上更新" : "")];
  });

  function route(name, fields = {}) {
    const args = { ...fields };
    const { method, path } = routes[name];
    return { method, args, path: path.replace(/:([A-Za-z]+)/g, (_, key) => {
      const value = args[key];
      delete args[key];
      return encodeURIComponent(value);
    }) };
  }

  async function call(name, fields, file) {
    const { method, args, path } = route(name, fields);
    const query = method === "GET" || file ? new URLSearchParams(args).toString() : "";
    let response;
    let result;
    try {
      response = await fetch(path + (query ? "?" + query : ""), {
        method, mode: "same-origin", redirect: "error", cache: "no-store",
        signal: AbortSignal.timeout(file ? 25000 : 12000),
        ...(method === "POST" && {
          body: file ?? JSON.stringify(args),
          headers: { "Content-Type": file ? file.type : "application/json" },
        }),
      });
      result = await response.json();
    } catch {
      throw new Error("服务器没有回应，请再试一次。");
    }
    if (!response.ok) throw Object.assign(new Error(result.message), { status: response.status, code: result.error_code });
    return result;
  }

  function itemLink(item) {
    const title = presentTitle(item);
    const adminStatus = { received: item.supplemented ? "对方已补充" : "新收到", needs_info: "等对方补充" };
    const tip = !admin && (item.status === "needs_info" ? question(item) :
      item.status === "released" ? instructions(item.releasedComponents).join("；") :
      item.status === "declined" ? item.declineReason :
      item.status === "received" ? "已收到，看过后会在这里更新" : "");
    const description = admin ? [
      el("span", {}, title), el("span", { class: "meta" },
        el("span", {}, feedbackNumber(item, true), " · " + (adminStatus[item.status] ?? status(item)))),
    ] : [
      el("span", { class: "item-title" }, el("span", {}, title), statusPill(item)),
      el("span", { class: "meta" }, feedbackNumber(item, true)), tip && p(tip, "muted plain"),
    ];
    return link(description.filter(Boolean), base + "?id=" + encodeURIComponent(item.id), "item");
  }

  function statusPill(item) {
    const tone = { needs_info: " warning", released: " good" }[item.status] ?? "";
    return el("span", { class: "pill" + tone }, status(item));
  }

  function clearDrag() {
    dragging = undefined;
    root.querySelector("[data-drop-active]")?.removeAttribute("data-drop-active");
  }

  if (admin && id === null) {
    root.addEventListener("pointerdown", (event) => { pointerType = event.pointerType; });
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") clearDrag(); });
  }

  const boardLabel = { scheduled: "做", declined: "不做", return: "放回待确认" };

  function boardCard(item) {
    const destinations = boardMoves[item.status];
    const disabled = saving.has(item.id) || refreshNeeded.has(item.id);
    const dragEnabled = finePointer.matches && destinations.length > 0 && !disabled;
    const card = el("article", { class: "board-card", "data-card": item.id, draggable: String(dragEnabled),
      "aria-busy": String(saving.has(item.id)) }, itemLink(item));
    const title = card.firstElementChild;
    title.id = "feedback-title-" + item.id;
    title.draggable = false;
    if (destinations.length) card.append(el("div", { class: "actions board-actions" },
      destinations.map((target) => {
        const control = button(boardLabel[target], () => moveCard(item, target), "link-secondary");
        control.disabled = disabled;
        control.setAttribute("aria-describedby", title.id);
        return control;
      })));
    card.addEventListener("dragstart", (event) => {
      if (!dragEnabled || saving.has(item.id) || pointerType === "touch" || event.target !== card) {
        event.preventDefault();
        return;
      }
      dragging = item;
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", item.id);
    });
    card.addEventListener("dragend", clearDrag);
    return card;
  }

  function dropColumn(node, target) {
    const validDrop = () => dragging && boardMoves[dragging.status].includes(target) && !saving.has(dragging.id);
    node.addEventListener("dragover", (event) => {
      if (!validDrop()) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      node.setAttribute("data-drop-active", "");
    });
    node.addEventListener("dragleave", (event) => {
      if (!node.contains(event.relatedTarget)) node.removeAttribute("data-drop-active");
    });
    node.addEventListener("drop", (event) => {
      if (!validDrop()) return;
      event.preventDefault();
      const item = dragging;
      clearDrag();
      moveCard(item, target);
    });
    return node;
  }

  const targetLabel = (item) => item.status === "scheduled" ? "在做（已排期）" : status(item);

  function moveCard(item, target) {
    const operation = target === "return" || target === "undo" ? target : "move";
    const args = { id: item.id, revision: item.revision, ...(operation === "move" && { status: target }) };
    return saveBoard(item, operation, args);
  }

  async function saveBoard(item, operation, args) {
    if (saving.has(item.id) || refreshNeeded.has(item.id)) return;
    saving.add(item.id);
    const card = root.querySelector('[data-card="' + item.id + '"]');
    if (card) {
      card.draggable = false;
      card.setAttribute("aria-busy", "true");
      for (const control of card.querySelectorAll("button")) control.disabled = true;
    }
    const activeResult = root.querySelector(".board-result");
    if (activeResult?.dataset.id === item.id) {
      for (const control of activeResult.querySelectorAll("button")) control.disabled = true;
    }
    try {
      const receipt = await call(command + operation, args);
      const updated = { ...item, ...receipt };
      entries.set(item.id, updated);
      adminSummaries.set(item.id, updated);
      resultBar = {
        id: item.id, text: item.id + " · " + (operation === "undo" ? "已撤销，恢复为" : "已移至") +
          (operation === "return" ? "待确认" : targetLabel(updated)),
        ...(operation !== "undo" && { undo: () => moveCard(updated, "undo"), reason: updated.status === "declined" }),
      };
      await refreshCard(item.id);
    } catch (failure) {
      const conflict = failure.code === "feedback_state_conflict";
      const refreshed = conflict && await refreshCard(item.id);
      if (conflict && !refreshed) refreshNeeded.add(item.id);
      resultBar = {
        id: item.id, failed: true, text: conflict
          ? (refreshed ? "这条反馈已被更新，已刷新。" : "这条反馈已被更新，请刷新后再操作。")
          : "没保存成功，可以再试一次。",
        ...(conflict && !refreshed && { refresh: true }),
        ...(!conflict && { retry: () => saveBoard(item, operation, args) }),
      };
    } finally {
      saving.delete(item.id);
      renderList();
      root.querySelector(".board-result")?.focus();
    }
  }

  async function refreshCard(id) {
    try {
      const current = await call(command + "show", { id });
      entries.set(id, current);
      adminSummaries.set(id, current);
    } catch (failure) {
      if (failure.status !== 404) return false;
      entries.delete(id);
      adminSummaries.delete(id);
    }
    return true;
  }

  function boardResult() {
    if (!resultBar) return null;
    const { id, text, failed, undo, reason, retry, refresh } = resultBar;
    return el("div", { class: "actions note board-result" + (failed ? "" : " good"), tabindex: "-1", "data-id": id },
      el("span", { role: failed ? "alert" : "status" }, text),
      undo && button("撤销", undo, "link-secondary"),
      reason && link("写原因", base + "?id=" + encodeURIComponent(id) + "&note=1"),
      retry && button("再试一次", retry, "link-secondary"),
      refresh && link("刷新", base));
  }

  function renderBoard(items) {
    const matching = (...statuses) => items.filter((item) => statuses.includes(item.status));
    const cards = (records) => records.filter(({ id }) => entries.has(id)).map(({ id }) => boardCard(entries.get(id)));
    const group = (records) => {
      const visible = cards(records);
      return visible.length ? el("div", { class: "section" }, visible) :
        p(records.length ? "加载更多反馈后可查看" : "没有", "muted");
    };
    const fresh = matching("received").sort((a, b) => Number(b.supplemented) - Number(a.supplemented));
    const waiting = matching("needs_info");
    const doing = matching("scheduled", "in_progress");
    const done = (label, records, target) => {
      const key = label + "-column";
      const overflow = records.slice(5);
      const content = el("div", { class: "section" }, group(records.slice(0, 5)));
      if (overflow.length) {
        const more = el("details", expanded.has(label) ? { open: "" } : {},
          el("summary", {}, "还有 " + overflow.length + " 条"), group(overflow));
        more.addEventListener("toggle", () => more.open ? expanded.add(label) : expanded.delete(label));
        content.append(more);
      }
      const column = el("section", { class: "section", "aria-label": label });
      if (narrow.matches) {
        const fold = el("details", expanded.has(key) ? { open: "" } : {}, el("summary", {}, label + " " + records.length), content);
        fold.addEventListener("toggle", () => fold.open ? expanded.add(key) : expanded.delete(key));
        column.append(fold);
      } else {
        column.append(el("h2", {}, label + " " + records.length), content);
      }
      return target ? dropColumn(column, target) : column;
    };

    root.replaceChildren(el("div", { class: "section" },
      el("h1", {}, fresh.length ? "有 " + fresh.length + " 条反馈待确认" : "没有反馈待确认"),
      p(!items.length ? "用户在 Claude 里说「提个问题」就会到这里。" :
        finePointer.matches ? "把卡片拖到「在做」或「不做」，也可以用卡片上的按钮。" : "用卡片上的按钮决定做不做。", "muted")),
    el("div", { class: "board" },
      dropColumn(el("section", { class: "section", "aria-label": "待确认" }, el("h2", {}, "待确认 " + fresh.length),
        group(fresh), waiting.length ? el("div", { class: "section waiting" }, el("h3", {}, "等对方补充"), group(waiting)) : null), "return"),
      dropColumn(el("section", { class: "section", "aria-label": "在做" }, el("h2", {}, "在做 " + doing.length), group(doing)), "scheduled"),
      done("已上线", matching("released")), done("不做", matching("declined"), "declined")));
  }

  function renderList() {
    const items = [...(adminSummaries ?? entries).values()];
    if (admin) {
      renderBoard(items);
    } else if (!items.length && offset === null) {
      root.replaceChildren(el("h1", {}, "我的反馈"), el("div", { class: "empty section" },
        p("你还没提过反馈。"), p("用插件时遇到问题，在 Claude 里说「提个问题」，可以附截图。", "muted")));
    } else {
      const asked = items.filter((item) => item.status === "needs_info");
      const other = items.filter((item) => item.status !== "needs_info");
      const section = (label, records) => el("section", { class: "section" }, el("h2", {}, label),
        el("div", { class: "items" }, records.map(itemLink)));
      root.replaceChildren(el("div", { class: "section" }, el("h1", {}, "我的反馈"), p(guide, "muted")),
        ...(asked.length ? [section("需要你补充", asked)] : []),
        ...(other.length ? [section(asked.length ? "其他" : "全部", other)] : []));
    }
    if (offset !== null) root.append(el("div", {}, button("加载更多反馈", loadList, "link-secondary")));
    const result = boardResult();
    if (result) root.append(result);
  }

  async function adminListPage() {
    if (!adminSummaries) {
      const records = new Map();
      let nextOffset = 0;
      do {
        const result = await call(command + "list", { limit: 100, offset: nextOffset });
        for (const item of result.feedback) records.set(item.id, item);
        nextOffset = result.nextOffset;
      } while (nextOffset !== null);
      // Load returned supplements first even when they are older than the first page.
      const priority = (item) => pending.has(item.status) ? (item.supplemented ? 0 : 1) :
        ["scheduled", "in_progress"].includes(item.status) ? 2 : 3;
      const sorted = [...records.values()].sort((left, right) => priority(left) - priority(right));
      adminSummaries = new Map(sorted.map((item) => [item.id, item]));
    }
    const unloaded = [...adminSummaries.values()].filter(({ id }) => !entries.has(id));
    return { feedback: unloaded.slice(0, 24), nextOffset: unloaded.length > 24 ? offset + 24 : null };
  }

  async function loadList(event) {
    if (event) event.currentTarget.disabled = true;
    try {
      const result = await (admin ? adminListPage() : call(command + "list", { limit: 24, offset }));
      const details = await Promise.all(result.feedback.map((item) =>
        call(command + "show", { id: item.id }).catch((error) => {
          if (error.status !== 404) throw error;
          return null;
        })));
      for (const [index, item] of details.entries()) {
        if (item) {
          if ((entries.get(item.id)?.revision ?? 0) > item.revision) continue;
          entries.set(item.id, item);
          adminSummaries?.set(item.id, item);
        } else {
          adminSummaries?.delete(result.feedback[index].id);
        }
      }
      offset = result.nextOffset;
      renderList();
    } catch (error) {
      showReadError("没读到反馈", error, loadList, () => entries.size && renderList());
    }
  }

  function showReadError(title, error, retry, restore = () => {}) {
    restore();
    if (!root.querySelector("h1") || !entries.size) root.replaceChildren(el("h1", {}, title));
    root.querySelector(".read-error")?.remove();
    const message = el("div", { class: "section read-error", role: "alert" },
      p(error.status === 404 ? "这条反馈不存在。" : error.message, "message"));
    if (error.status === 401) message.append(link("登录", "/login"));
    else if (error.status !== 404) message.append(el("div", {}, button("再试一次", retry, "link-secondary")));
    if (id !== null) message.append(link(admin ? "返回" : "返回我的反馈", base));
    const more = [...root.querySelectorAll("button")].find((node) => node.textContent === "加载更多反馈");
    if (more) more.disabled = true;
    root.append(message);
  }

  function textField(label, name, limit, tag = "textarea", required = true) {
    const input = el(tag, { name, maxlength: limit, ...(required && { required: "" }), ...(tag === "input" && { type: "text" }) });
    return el("label", {}, label, input);
  }

  function form(label, fields, submit, cancel) {
    const error = p("", "message");
    error.setAttribute("role", "alert");
    error.hidden = true;
    const save = el("button", { type: "submit" }, label);
    const actions = el("div", { class: "actions" }, save);
    if (cancel) actions.append(button(cancel.label, cancel.run, "link-text"));
    const inputs = el("fieldset", {}, fields, actions);
    const node = el("form", {}, inputs, error);
    node.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = new FormData(node);
      inputs.disabled = true;
      error.hidden = true;
      try {
        await submit(values);
      } catch (failure) {
        error.hidden = false;
        error.replaceChildren(failure.code === "feedback_state_conflict" ? "这条反馈已更新，请刷新后再操作。" : failure.message);
        if (failure.code === "feedback_state_conflict") {
          error.append(" ", link("刷新", location.pathname + location.search));
          save.disabled = true;
        }
      } finally {
        inputs.disabled = false;
      }
    });
    return node;
  }

  function focusFirst(node) {
    node.querySelector("textarea, input, button")?.focus();
  }

  function canUndo(item) {
    const undone = new Set(item.events.map(({ undoesEventId }) => undoesEventId));
    const previous = item.events.findLast((entry) => ["progress", "returned"].includes(entry.kind) && !undone.has(entry.id));
    return previous?.toStatus === item.status && !item.events.some((entry) => entry.id > previous.id && entry.kind === "replied");
  }

  function adminControls(item) {
    const target = el("div");
    const args = { id: item.id, revision: item.revision };
    const move = (status, evidence) => call(command + "move", { ...args, status, ...(evidence && { evidence }) });
    const refresh = async (operation, message) => {
      try {
        await operation;
        await loadDetail(message);
      } catch (failure) {
        if (failure.code !== "feedback_state_conflict") throw failure;
        await loadDetail("这条反馈已被更新，已刷新。", true);
      }
    };
    const actions = el("div", { class: "actions" });
    let triggered;
    const cancel = { label: "取消", run() { target.replaceChildren(actions); triggered?.focus(); } };
    function action(label, fields, submit, className = "", submitLabel = label) {
      actions.append(button(label, (event) => {
        triggered = event.currentTarget;
        const editor = form(submitLabel, fields(), submit, cancel);
        target.replaceChildren(editor);
        focusFirst(editor);
      }, className));
    }
    const nonblank = (value, prompt) => {
      if (!value?.trim()) throw new Error(prompt);
      return value.trim();
    };
    function immediate(label, operation, fields, message) {
      const control = button(label, async () => {
        for (const entry of target.querySelectorAll("button")) entry.disabled = true;
        try {
          await refresh(call(command + operation, { ...args, ...fields }), message);
        } catch (failure) {
          for (const entry of target.querySelectorAll("button")) entry.disabled = false;
          target.querySelector(".message")?.remove();
          target.append(el("p", { class: "message", role: "alert" }, "没保存成功，可以再试一次。" + failure.message));
          control.focus();
        }
      }, "link-secondary");
      actions.append(control);
    }
    if (pending.has(item.status)) {
      immediate("做", "move", { status: "scheduled" }, "已排期");
    }
    if (item.status === "received" && item.body !== null) {
      action("问提交的人", () => [textField("想问什么", "body", 4000),
        p("对方在「我的反馈」里会看到，补充以后这条会回到最前面。", "muted")],
      (values) => refresh(call(command + "ask", { ...args, body: nonblank(values.get("body"), "请填写想问的问题。") }), "已问提交的人"),
      "link-secondary", "发给对方");
    }
    if (item.status === "scheduled") {
      target.append(form("开始做了", [], () => refresh(move("in_progress"), "已开始做了")));
    }
    if (item.status === "in_progress") {
      action("标为已上线", () => [
        el("fieldset", {}, el("legend", {}, "改了哪些地方，从哪个版本起能用"),
          Object.entries(parts).map(([key, label]) => el("div", { class: "part" },
            el("label", {}, el("input", { type: "checkbox", name: key }), label),
            textField(label + (key === "website" ? "上线时间" : "版本号"), key + "Version", 1000, "input", false)))),
        textField("怎么确认能用的", "confirmation", 1000),
        p("用户拿得到才算发布，只合并了代码不算。对方会看到版本和更新办法，看不到你怎么确认的。", "muted"),
      ], (values) => {
        const selected = Object.keys(parts).filter((key) => values.has(key));
        if (!selected.length) throw new Error("至少选一个地方，并写上版本或上线时间。");
        const components = Object.fromEntries(selected.map((key) => [key,
          nonblank(values.get(key + "Version"), "请填写" + parts[key] + "版本或上线时间。")]));
        const confirmation = nonblank(values.get("confirmation"), "请填写怎么确认能用的。");
        return refresh(move("released", { components, confirmation }), "已标为上线，对方能看到怎么更新");
      });
    }
    if (pending.has(item.status) || ["scheduled", "in_progress"].includes(item.status)) {
      immediate("不做", "move", { status: "declined" }, "已移至不做");
    }
    if (["scheduled", "in_progress", "declined"].includes(item.status)) {
      immediate("放回待确认", "return", {}, "已放回待确认");
      const field = item.status === "declined" ? "reason" : "basis";
      const label = field === "reason" ? "写原因" : "写排期依据";
      action(label, () => {
        const editor = textField(field === "reason" ? "不做的原因" : "排期依据", field, 1000);
        editor.querySelector("textarea").value = item.evidence?.[field] ?? "";
        return [editor, p(field === "reason" ? "对方会原样看到这句话。" : "只有你能看到。", "muted")];
      }, (values) => refresh(call(command + "note", { ...args, evidence: {
        [field]: nonblank(values.get(field), "请填写后再保存。"),
      } }), "已保存"), "link-text", "保存");
      if (query.has("note") && field === "reason") {
        requestAnimationFrame(() => {
          if (target.isConnected && query.has("note")) {
            query.delete("note");
            history.replaceState(history.state, "", base + "?" + query);
            [...actions.children].find((control) => control.textContent === label)?.click();
          }
        });
      }
    }
    if (canUndo(item)) immediate(item.status === "released" ? "撤销上线，改回处理中" : "撤销上一步", "undo", {}, "已撤销上一步");
    const defaultView = [...target.children, actions];
    cancel.run = () => { target.replaceChildren(...defaultView); triggered?.focus(); };
    target.append(actions);
    return target;
  }

  async function upload(item, request, position, file) {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error("请选择 PNG、JPEG 或 WebP 截图。");
    return call("feedback.image.upload", {
      id: item.id, requestId: request.requestId, position, policyVersion,
      ...(request.round != null && { round: request.round }),
    }, file);
  }

  const fileInput = (multiple) => el("input", {
    type: "file", name: "images", accept: "image/png,image/jpeg,image/webp", ...(multiple ? { multiple: "" } : { required: "" }),
  });

  function replyForm(item) {
    const prompt = "会发给 Hifabu，由 Hifabu 的人查看。截图最多 3 张，发之前看看里面有没有不想给人看的内容。";
    let requestId;
    const editor = form("发送补充", [
      textField("你的补充", "body", 4000, "textarea", false), el("label", {}, "加一张截图", fileInput(true)), p(prompt, "muted"),
    ], async (values) => {
      const files = values.getAll("images").filter((file) => file.name);
      const body = values.get("body").trim();
      if (!body && !files.length) throw new Error("请写下补充内容或添加截图。");
      const reserved = (item.imageRequests ?? []).filter(({ round }) => round !== item.activeRound)
        .reduce((count, request) => count + request.images.length, 0);
      if (files.length > 3 - reserved) throw new Error("这条反馈最多能附 3 张截图，请减少所选截图。");
      requestId ??= crypto.randomUUID();
      const receipt = await call(command + "reply", {
        id: item.id, revision: item.revision, round: item.activeRound, clientId: requestId, body,
        policyVersion, expectedImages: files.length,
      });
      const failures = [];
      for (const [index, file] of files.entries()) {
        if (receipt.images[index].status === "received") continue;
        try {
          await upload(item, { requestId, round: item.activeRound }, index + 1, file);
        } catch (error) {
          failures.push("截图 " + (index + 1) + "（" + file.name + "）没传上。" + error.message);
        }
      }
      await loadDetail(failures.length ? failures.join(" ") : "补充已发送", failures.length > 0);
    });
    editor.addEventListener("input", () => { requestId = undefined; });
    return editor;
  }

  function materials(item) {
    const heading = el("h2", {}, admin ? "用户原话" : "你提的内容");
    const section = el("section", { class: "section" }, heading);
    if (item.body === null) {
      section.append(p("原文和截图已删除。", "muted"));
      return section;
    }
    section.append(p(item.body, "plain"));
    const environment = item.environment;
    if (environment) section.append(p([
      environment.pluginVersion && "插件 " + environment.pluginVersion, environment.os,
    ].filter(Boolean).join(" · "), "muted plain"));
    for (const message of item.messages.filter(({ sender, round }) => admin || sender === "submitter" || round !== item.activeRound)) {
      if (!message.body) continue;
      section.append(el("div", { class: "section" },
        el("div", { class: "meta" }, message.sender === "owner" ? "想问什么" : admin ? "对方已补充" : "你的补充", time(message.createdAt)),
        p(message.body, "plain")));
    }
    for (const request of item.imageRequests ?? []) {
      const photos = el("div", { class: "photos" });
      const title = request.round == null ? "原反馈截图" : "补充截图";
      for (const image of request.images) {
        const label = title + " " + image.position;
        if (image.status === "received") {
          const { path } = route("feedback.image.get", { id: item.id, clientId: image.clientId });
          const img = el("img", { src: path, alt: label, loading: "lazy" });
          img.addEventListener("error", () => { img.replaceWith(p(label + "没读到，请刷新重试。", "muted")); });
          photos.append(link(img, path, "photo"));
        } else {
          const missing = el("div", { class: "section" }, p(label + "没传上。" + (image.message ?? ""), "muted"));
          if (!admin && policyVersion) {
            missing.append(el("details", {}, el("summary", {}, "补传" + label), form("上传截图", [
              el("label", {}, "选择截图", fileInput(false)),
              p("会发给 Hifabu，由 Hifabu 的人查看。发之前看看截图里面有没有不想给人看的内容。", "muted"),
            ], async (values) => {
              await upload(item, request, image.position, values.get("images"));
              await loadDetail("截图已上传");
            })));
          }
          photos.append(missing);
        }
      }
      section.append(photos);
    }
    return section;
  }

  function timeline(item) {
    return el("section", { class: "section" }, el("h2", {}, "经过"), el("ol", { class: "timeline" },
      item.events.map((event) => {
        const evidence = event.evidence;
        const label = {
          submitted: "提交", replied: "对方已补充", progress_undone: "撤销上一步",
          returned: "放回待确认", note: "补写说明",
          erased: "原文和截图已删除", expired: "原文和截图已到期",
        }[event.kind] ?? status({ status: event.toStatus }) ?? "更新反馈";
        const note = [event.kind === "note" && [
          event.previousEvidence?.basis ?? event.previousEvidence?.reason ?? "未填写",
          event.evidence?.basis ?? event.evidence?.reason,
        ].join(" → "), event.kind !== "note" && evidence?.basis, event.kind !== "note" && evidence?.reason, ...instructions(evidence?.components), evidence?.confirmation].filter(Boolean).join("；");
        return el("li", {}, time(event.at), " " + label + (note ? " · " + note : ""));
      })));
  }

  function privacyControls(item) {
    const withdraw = ["received", "needs_info"].includes(item.status);
    if (!withdraw && item.body === null) return null;
    const label = withdraw ? "撤回这条反馈" : "删掉原文和截图";
    const target = el("div");
    const open = button(label, () => {
      const editor = form(withdraw ? "撤回并删除" : label, [
        p(withdraw ? "撤回后不再处理，原文和截图会删掉，不能恢复。" :
          "原文和截图会删掉，不能恢复。处理照常进行，进度还能在这里看。"),
      ], async () => {
        await call(command + (withdraw ? "withdraw" : "erase"), { id: item.id, ...(withdraw && { revision: item.revision }) });
        if (withdraw) location.assign(base);
        else await loadDetail("原文和截图已删除。");
      }, { label: withdraw ? "不撤回" : "不删", run() { target.replaceChildren(open); open.focus(); } });
      target.replaceChildren(editor);
      editor.querySelector(".link-text").focus();
    }, "link-text");
    target.append(open);
    return target;
  }

  function mineProgress(item) {
    const stages = ["received", "scheduled", "in_progress", "released"];
    const index = stages.indexOf(item.status === "needs_info" ? "received" : item.status);
    const notes = [];
    if (index >= 0) notes.push(el("div", { class: "steps", "aria-label": "处理进度" }, stages.map((stage, step) =>
      el("span", { class: "muted" + (step <= index ? " reached" : ""), ...(step === index && { "aria-current": "step" }) }, labels[stage]))));
    if (question(item)) notes.push(p(question(item), "note warning plain"),
      policyVersion ? replyForm(item) : p("暂时不能发送补充，请稍后再试。", "muted"));
    if (item.status === "released") notes.push(el("div", { class: "note good section" },
      p("已经修好。"), instructions(item.releasedComponents).map((text) => p(text + "。", "plain"))),
    p("还是不行的话，在 Claude 里再提一条，写上 " + item.id + "。", "muted"));
    if (item.status === "declined") notes.push(p(item.declineReason, "note plain"));
    return notes;
  }

  async function loadDetail(message, failed = false) {
    try {
      const item = await call(command + "show", { id });
      const alert = typeof message === "string" ? el("p", { role: failed ? "alert" : "status", class: failed ? "message" : "note good", tabindex: "-1" }, message) : null;
      const title = el("h1", {}, presentTitle(item));
      root.classList.add("detail");
      root.replaceChildren(el("div", {}, link(admin ? "返回" : "返回我的反馈", base)),
        el("div", { class: "section" }, title, el("div", { class: "meta" },
          statusPill(item), feedbackNumber(item, false), el("span", {}, time(item.submittedAt), " 提交"),
          ...(admin && item.supplemented ? [el("span", {}, "对方已补充")] : []))),
        ...[alert, ...(admin ? [adminControls(item), materials(item), timeline(item)] :
          [...mineProgress(item), materials(item), privacyControls(item)])].filter(Boolean));
      alert?.focus();
    } catch (error) {
      showReadError(error.status === 404 ? "这条反馈不存在" : "没读到反馈", error, loadDetail);
    }
  }

  // Recheck access after history navigation restores a page with old material.
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) {
      root.replaceChildren();
      location.reload();
    }
  });
  if (admin && id === null) {
    const refreshLayout = () => { if (adminSummaries) renderList(); };
    narrow.addEventListener("change", refreshLayout);
    finePointer.addEventListener("change", refreshLayout);
  }
  if (id === null) loadList();
  else loadDetail();
}

const script = "(" + runFeedbackPage.toString() + ")(" + JSON.stringify(routes) + ", " + canonicalFeedbackId.toString() + ");";
const hash = (source) => createHash("sha256").update(source).digest("base64");
export const feedbackPageCsp = [
  "default-src 'none'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'",
  "style-src 'sha256-" + loginStyleHash + "' 'sha256-" + hash(style) + "'",
  "script-src 'sha256-" + hash(script) + "'", "img-src 'self'", "connect-src 'self'",
].join("; ");

export function feedbackPage({ admin, session, policyVersion }) {
  const title = admin ? "反馈" : "我的反馈";
  const header = '<nav aria-label="Hifabu"><strong>Hifabu</strong><a href="/account">我的 Hifabu</a>' +
    (admin ? '<a href="/admin">管理</a>' : '') + '<span aria-current="page">' + title + '</span>' +
    '<span class="identity muted">' + escapeHtml(admin ? "所有者" : session.email) + '</span></nav>';
  return page(title, '<div id="feedback" class="' + (admin ? '' : 'mine') + '" data-admin="' + admin +
    '" data-policy="' + escapeHtml(policyVersion ?? "") + '"><h1>' + title +
    '</h1><p role="status">正在读取反馈…</p><noscript>请启用 JavaScript 来查看反馈。</noscript></div>',
  { header, extraStyle: style, mainClass: "feedback", script });
}
