import { $, el, badge } from "../../shared/dom.js";
import { firstLine } from "../../shared/store.js";
import { linkLabel } from "../../shared/flow.js";
import { renderMarkdown } from "../../markdown.js";
import { renderAttachmentLinks } from "./image-composer.js";

// 접어서 보여 줄 만큼 긴 요청인지. 줄 수나 글자 수가 많으면 접는다.
export const USER_FOLD_LINES = 8;
export const USER_FOLD_CHARS = 600;
export function longUserText(text = "") {
  return text.length > USER_FOLD_CHARS || text.split("\n").length > USER_FOLD_LINES;
}
import { createReportView, appendLinkedText } from "./report-view.js";
import { showError } from "../../shared/error-report.js";
import { SUBTASK_STATUS } from "../../shared/subtasks.js";

// 도구 줄 요약("Read: 경로", "파일 수정: a.png, b.png", "파일 변경: add a.png")에서 이미지 경로를 꺼낸다. 최대 6개.
const TOOL_IMAGE = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/i;
export function toolImagePaths(text = "") {
  const value = String(text ?? "");
  const single = value.match(/^(?:Read|Write|Edit|MultiEdit|NotebookEdit): (.+)$/);
  if (single) return TOOL_IMAGE.test(single[1].trim()) ? [single[1].trim()] : [];
  const changes = value.match(/^파일 (?:수정|변경): (.+)$/);
  if (!changes) return [];
  // 지운 파일은 보여 줄 것이 없다.
  const items = changes[1].split(", ").filter((item) => !/^delete\s/i.test(item)).map((item) => item.replace(/^(?:add|update|modify)\s+/i, "").trim());
  return [...new Set(items.filter((item) => TOOL_IMAGE.test(item)))].slice(0, 6);
}

/** Render conversation history; user decisions are commands supplied by the controller. */
export function createConversationView({ api, getSession, sessionById, selectSession, onTaskReference, onPlanDecision, onPlanError, onQuestionAnswer, onPermissionDecision, onSubtaskFocus }) {
  const reports = createReportView({ api, getSession, sessionById, selectSession, onTaskReference });
  const PLAN_STATUS = { pending: "승인 대기", applied: "실행함", rejected: "거절함", invalid: "형식 오류" };

  // 오케스트레이터가 쓴 계획. 승인하면 세션·연결·요청을 만든다.
  function renderPlan(ev) {
    const s = getSession();
    const plan = ev.plan;
    const name = (ref) => {
      if (ref === s.id) return "오케스트레이터";
      return plan?.sessions.find((x) => x.key === ref)?.title ?? sessionById(ref)?.title ?? ref;
    };
    const section = (title, items) => items.length
      ? el("div", { class: "plan-section" }, el("div", { class: "plan-label" }, title), el("ul", {}, ...items))
      : null;
    const node = el("li", { class: `ev plan ${ev.status}` },
      el("div", { class: "plan-head" }, el("b", {}, "계획"), el("span", { class: `pill plan-${ev.status}` }, PLAN_STATUS[ev.status] ?? ev.status)),
      ev.error ? el("div", { class: "plan-error" }, ev.error) : null);
    if (plan) {
      node.append(
        section("세션", plan.sessions.map((x) => x.id
          ? el("li", {}, el("span", { class: "muted" }, "기존 "), x.title)
          : el("li", { title: x.roleText }, badge(x.agent), ` ${x.title} `,
            el("span", { class: "muted" }, [x.roleName && `역할 ${x.roleName}`, x.permission, x.isolate ? `워크트리 ${x.worktreeName}` : "원본 폴더"].filter(Boolean).join(" · "))))),
        section("연결", plan.links.map((l) => el("li", {}, `${name(l.from)} → ${name(l.to)}`, el("span", { class: "muted" }, ` · ${linkLabel(l)}`)))),
        section("요청", plan.send.map((m) => el("li", { title: m.prompt }, el("b", {}, name(m.to)), ` ${firstLine(m.prompt)}`))));
    }
    const decide = async (action, reason) => {
      try {
        await onPlanDecision(s.id, ev.planId, { action, reason });
      } catch (err) {
        showError(err, { action: action === "approve" ? "계획 승인" : "계획 거절", sessionId: action === "approve" ? s.id : null });
      }
    };
    if (ev.status === "pending") {
      node.append(el("div", { class: "plan-actions" },
        el("button", { class: "primary sm", onclick: () => decide("approve") }, "승인하고 실행"),
        el("button", { class: "ghost sm", onclick: () => {
          const reason = prompt("거절 이유 (적으면 오케스트레이터가 계획을 고칩니다)");
          if (reason !== null) decide("reject", reason);
        } }, "거절")));
    } else if (ev.status === "invalid") {
      node.append(el("div", { class: "plan-actions" },
        el("button", { class: "ghost sm", onclick: () => onPlanError(s.id, ev.error).catch((err) => showError(err, { action: "오케스트레이터에게 오류 알리기" })) }, "오케스트레이터에게 오류 알리기")));
    } else if (ev.result) {
      node.append(el("div", { class: "plan-result" }, ev.result));
    }
    return node;
  }

  // ── 에이전트의 질문 ─────────────────────────────────────────────
  const QUESTION_FENCE = "agenthub-question";
  const QUESTION_BLOCK = new RegExp("```" + QUESTION_FENCE + "\\s*\\n[\\s\\S]*?```", "g");
  // 메시지 블록은 보낸 메시지 줄로 따로 보여 주므로 답변 본문에서 뺀다(서버의 messages.mjs와 같다).
  const MESSAGE_FENCE = "agenthub-message";
  const MESSAGE_BLOCK = new RegExp("```" + MESSAGE_FENCE + "\\s*\\n[\\s\\S]*?```", "g");
  const MESSAGE_VIA = { answer: "답을 기다리던 상대에게 전달", live: "작업 중에 전달", queue: "대기열로 전달" };
  const QUESTION_STATUS = { pending: "답을 기다림", answered: "답함", skipped: "지나감", invalid: "형식 오류" };

  // 선택지를 고르거나 직접 적어 답한다. 답은 다음 요청으로 에이전트에게 간다.
  function renderQuestion(ev) {
    const s = getSession();
    const pending = ev.status === "pending";
    const node = el("li", { class: `ev question ${ev.status}` },
      el("div", { class: "plan-head" }, el("b", {}, "질문"), el("span", { class: `pill q-${ev.status}` }, ev.implementationApproved ? "구현 승인" : QUESTION_STATUS[ev.status] ?? ev.status)),
      ev.error ? el("div", { class: "plan-error" }, ev.error) : null);
    if (!ev.questions) return node;
    // 답했거나 지나간 질문은 버튼 없이 질문과 고른 답만 글로 남긴다.
    if (!pending) {
      ev.questions.forEach((q, i) => {
        const a = ev.answers?.[i];
        const answer = [...(a?.selected ?? []), a?.text].filter(Boolean).join(", ");
        node.append(el("div", { class: "q-item done" },
          el("div", { class: "q-question" }, q.header ? el("span", { class: "q-header" }, q.header) : null, q.question),
          el("div", { class: "q-answer" }, answer ? `→ ${answer}` : el("span", { class: "muted" }, ev.implementationApproved ? "계획을 승인하고 구현을 시작했습니다." : "답하지 않음"))));
      });
      return node;
    }

    const picks = ev.questions.map((_, i) => new Set(ev.answers?.[i]?.selected ?? []));
    const texts = [];
    const canImplement = (ev.planTurn || s?.planTurn) && !s?.chat && !ev.live;
    const submit = async (mode) => {
      const answers = ev.questions.map((_, i) => ({ selected: [...picks[i]], text: texts[i].value.trim() }));
      if (mode !== "implement" && !answers.some((a) => a.selected.length || a.text)) return showError("답을 고르거나 적으세요.", { action: "질문에 답하기" });
      const buttons = [...node.querySelectorAll(".plan-actions button")];
      buttons.forEach((item) => { item.disabled = true; });
      try {
        await onQuestionAnswer(s.id, ev.questionId, answers, mode);
      } catch (err) {
        showError(err, { action: "질문에 답하기" });
        buttons.forEach((item) => { item.disabled = false; });
      }
    };

    ev.questions.forEach((q, i) => {
      const group = el("div", { class: "q-options" });
      for (const o of q.options) {
        const attrs = { type: "button", class: `q-option${picks[i].has(o.label) ? " picked" : ""}`, "data-label": o.label };
        if (!pending) attrs.disabled = "";
        group.append(el("button", {
          ...attrs,
          onclick: () => {
            const on = !picks[i].has(o.label);
            if (!q.multiSelect) picks[i].clear();
            if (on) picks[i].add(o.label);
            else picks[i].delete(o.label);
            for (const b of group.children) b.classList.toggle("picked", picks[i].has(b.dataset.label));
          },
        }, el("b", {}, o.label), o.description ? el("span", { class: "muted" }, o.description) : null));
      }
      const textAttrs = { class: "q-text", placeholder: pending ? "직접 답 적기 · Enter로 답하기" : "" };
      if (!pending) textAttrs.disabled = "";
      const text = el("input", textAttrs);
      text.value = ev.answers?.[i]?.text ?? "";
      text.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) node.querySelector(".q-submit")?.click();
      });
      texts.push(text);
      node.append(el("div", { class: "q-item" },
        el("div", { class: "q-question" }, q.header ? el("span", { class: "q-header" }, q.header) : null, q.question,
          q.multiSelect ? el("span", { class: "muted" }, " (여러 개 고를 수 있음)") : null),
        q.options.length ? group : null,
        text));
    });
    if (pending) {
      node.append(el("div", { class: "plan-actions" },
        el("button", { class: `${canImplement ? "ghost" : "primary"} sm q-submit`, onclick: () => submit() }, canImplement ? "계획 계속" : "답하기"),
        canImplement ? el("button", { class: "primary sm q-implement", title: "계획 모드를 끝내고 파일 수정을 허용해 구현을 시작합니다.", onclick: () => submit("implement") }, "승인하고 구현") : null));
    }
    return node;
  }

  // 실행 중에 CLI가 묻는 권한 요청. 답할 때까지 CLI가 기다린다.
  const PERMISSION_STATUS = { pending: "허용을 기다림", allowed: "허용함", denied: "거절함", skipped: "지나감" };
  const PLAN_APPROVAL_STATUS = { pending: "승인을 기다림", allowed: "승인함", denied: "수정 요청함", skipped: "지나감" };

  function renderPermission(ev) {
    const s = getSession();
    const decide = async (decision, button) => {
      let message;
      if (decision === "deny") {
        message = prompt(ev.planApproval ? "계획에서 고칠 점 (비워 두어도 됩니다)" : "거절 이유나 대신 할 일 (비워 두어도 됩니다)");
        if (message === null) return;
      }
      for (const b of button.parentElement.children) b.disabled = true;
      try {
        await onPermissionDecision(s.id, ev.requestId, { decision, message });
      } catch (err) {
        showError(err, { action: ev.planApproval ? "계획 승인 응답" : "권한 요청 응답" });
        for (const b of button.parentElement.children) b.disabled = false;
      }
    };
    if (ev.planApproval) return renderPlanApproval(ev, decide);
    const label = ev.status === "allowed" && ev.decision === "always" ? (ev.rememberLabel ? ev.rememberLabel + "함" : "항상 허용함") : PERMISSION_STATUS[ev.status] ?? ev.status;
    const node = el("li", { class: `ev permission ${ev.status}` },
      el("div", { class: "plan-head" }, el("b", {}, "권한 요청"), el("span", { class: `pill p-${ev.status}` }, label)),
      el("div", { class: "perm-tool mono" }, ev.text),
      ev.reason ? el("div", { class: "muted" }, ev.reason) : null,
      ev.detail ? el("details", {}, el("summary", {}, "자세히"), el("pre", { class: "perm-detail" }, ev.detail)) : null);
    if (ev.status === "pending") {
      node.append(el("div", { class: "plan-actions" },
        el("button", { class: "primary sm", title: "이 요청만 허용합니다. 같은 요청이 다시 오면 또 묻습니다.", onclick: (e) => decide("allow", e.currentTarget) }, "이번만 허용"),
        ev.canRemember ? el("button", { class: "ghost sm", title: ev.rememberDescription ?? "이 세션에서는 같은 요청을 다시 묻지 않습니다. 세션 설정에서 지울 수 있습니다.", onclick: (e) => decide("always", e.currentTarget) }, ev.rememberLabel ?? "이 세션에서 계속 허용") : null,
        el("button", { class: "ghost sm danger", onclick: (e) => decide("deny", e.currentTarget) }, "거절")));
    }
    return node;
  }

  // 계획 모드(/plan)에서 세운 계획. 승인하면 그대로 진행하고, 수정 요청은 계획 모드에서 다시 세우게 한다.
  function renderPlanApproval(ev, decide) {
    const node = el("li", { class: `ev permission plan-approval ${ev.status}` },
      el("div", { class: "plan-head" }, el("b", {}, "계획 승인"), el("span", { class: `pill p-${ev.status}` }, PLAN_APPROVAL_STATUS[ev.status] ?? ev.status)));
    const body = el("div", { class: "md plan-approval-body" });
    body.innerHTML = renderMarkdown(ev.detail ?? "", { sessionId: getSession()?.id });
    node.append(body);
    if (ev.status === "pending") {
      node.append(el("div", { class: "plan-actions" },
        el("button", { class: "primary sm", onclick: (e) => decide("allow", e.currentTarget) }, "승인하고 진행"),
        el("button", { class: "ghost sm", onclick: (e) => decide("deny", e.currentTarget) }, "수정 요청")));
    }
    return node;
  }

  // 다른 창을 보고 있거나 다른 세션을 열어 둔 사이에 온 질문·권한 요청은 알림으로 알린다.

  // ── 도구 호출 ───────────────────────────────────────────────────
  // 도구 호출(명령 실행, 파일 읽기 등)은 한 줄로 접어 두고, 누르면 입력과 출력을 펼친다.
  // 결과(tool_result)는 아직 결과가 없는 가장 앞의 도구 호출에 붙인다(CLI가 호출한 순서대로 결과를 보낸다).
  const EXPAND_TOOLS_KEY = "agenthub-expand-tools";
  const expandTools = () => localStorage.getItem(EXPAND_TOOLS_KEY) === "1";

  // 긴 요청은 처음 몇 줄만 보이게 접고 "더 보기"로 펼친다. 버튼 글자는 CSS로 그려 메시지 글자에 섞이지 않게 한다.
  function renderUserText(node, ev) {
    const text = ev.text ?? "";
    if (!longUserText(text)) return reports.renderUser(node, text, ev.references);
    const body = el("div", { class: "user-text" });
    reports.renderUser(body, text, ev.references);
    const toggle = el("button", { type: "button", class: "ev-fold", "aria-expanded": "false" });
    const set = (open) => {
      node.classList.toggle("folded", !open);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.dataset.label = open ? "접기" : "더 보기";
      toggle.setAttribute("aria-label", open ? "요청 접기" : "요청 더 보기");
    };
    toggle.addEventListener("click", () => set(node.classList.contains("folded")));
    node.classList.add("foldable");
    node.append(body, toggle);
    set(false);
  }

  function renderTool(ev, cls) {
    const body = el("div", { class: "tool-body" });
    if (ev.detail) body.append(el("div", { class: "tool-label" }, "입력"), el("pre", { class: "tool-input" }, ev.detail));
    const details = el("details", {},
      el("summary", {}, ev.label ? el("span", { class: "tool-kind" }, ev.label) : null, el("span", { class: "tool-name" }, ev.text ?? ""), el("span", { class: "tool-state" })),
      body);
    details.open = expandTools();
    const node = el("li", { class: `${cls} pending`, title: ev.label ? `${ev.label} · ${ev.detail || ev.text || ""}` : ev.detail || ev.text || "", ...(ev.toolUseId ? { "data-tool-use-id": ev.toolUseId } : {}) }, details, toolImages(ev));
    renderSubtaskBadge(node);
    return node;
  }

  // 도구가 읽거나 쓴 이미지(Read·Write·Edit의 파일, Codex 파일 변경)는 도구 줄 아래 썸네일로 보인다.
  // 누르면 미리보기 창에서 대화 속 다른 이미지와 함께 넘겨 본다.
  function toolImages(ev) {
    const paths = getSession() ? toolImagePaths(ev.text) : [];
    return paths.length ? el("div", { class: "tool-images" }, ...paths.map(imageThumb)) : null;
  }

  function imageThumb(path) {
    const session = getSession();
    const name = path.split(/[\\/]/).pop();
    const image = el("img", { alt: name, loading: "lazy", src: `/api/sessions/${encodeURIComponent(session.id)}/artifact/content?path=${encodeURIComponent(path)}` });
    const link = el("a", { href: "#", class: "report-ref tool-image", title: path, "data-report-path": path, "data-report-image": "true" }, image);
    image.addEventListener("error", () => {
      // 열 수 없는 이미지는 이름만 남기고 미리보기 창의 넘겨 보기에서 뺀다.
      link.classList.add("unavailable"); link.classList.remove("report-ref"); delete link.dataset.reportImage;
      link.replaceChildren(el("span", {}, `⚠ ${name}`)); link.title = `${path}\n이미지를 불러오지 못했습니다`;
    }, { once: true });
    return link;
  }

  // 끝난 턴의 "작업 과정"은 접혀 있어 도구 줄이 그려지지 않는다. 그 안에서 읽거나 쓴 이미지는 접힌 줄 아래에 모아 보인다.
  function addWorkImages(work, ev) {
    if (!getSession()) return;
    for (const path of toolImagePaths(ev.text)) {
      if (work.images.has(path) || work.images.size >= 12) continue;
      work.images.add(path);
      if (!work.strip) { work.strip = el("div", { class: "tool-images work-images" }); work.node.append(work.strip); }
      work.strip.append(imageThumb(path));
    }
  }

  // ── 하위 작업 연결 ──────────────────────────────────────────────
  // 하위 작업을 띄운 도구 호출(Agent·Task·백그라운드 명령) 줄에 그 작업의 상태를 붙인다. 누르면 하위 작업 패널의 카드로 간다.
  function renderSubtaskBadge(node) {
    const id = node.dataset.toolUseId;
    const task = id ? (getSession()?.subtasks ?? []).find((item) => item.toolUseId === id && !item.ambient) : null;
    const old = node.querySelector(":scope > details > summary > .subtask-link");
    if (!task) return old?.remove();
    const text = `하위 작업 · ${SUBTASK_STATUS[task.status] ?? task.status}`;
    if (old?.dataset.taskId === task.id && old.textContent === text) return;
    const badge = el("button", { type: "button", class: `subtask-link ${task.status}`, "data-task-id": task.id, title: `${task.description || "하위 작업"} · 하위 작업 패널에서 보기`, onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      onSubtaskFocus?.(task.id);
    } }, text);
    if (old) old.replaceWith(badge);
    else node.querySelector(":scope > details > summary > .tool-state").before(badge);
  }

  // 하위 작업 목록이 바뀌었다. 이미 그린 도구 호출 줄의 상태 표시만 고친다.
  function updateSubtaskLinks(list) {
    for (const node of list.querySelectorAll("li.ev.tool[data-tool-use-id]")) renderSubtaskBadge(node);
  }

  // 같은 실행에서 아직 결과를 받지 않은 도구에만 출력을 붙인다.
  function attachToolResult(pendingTools, ev) {
    const tool = pendingTools.shift();
    if (!tool) return false;
    tool.classList.remove("pending");
    tool.classList.add(ev.isError ? "failed" : "done");
    const text = ev.text ?? "";
    const lines = text ? text.split("\n").length : 0;
    tool.querySelector(".tool-state").textContent = ev.isError ? "오류" : lines ? `${lines}줄` : "";
    tool.querySelector(".tool-body").append(el("div", { class: "tool-label" }, "출력"),
      el("pre", { class: `tool-output${ev.isError ? " is-error" : ""}` }, text || "(출력 없음)"));
    return true;
  }

  const histories = new WeakMap();
  const answerText = (ev) => (ev.text ?? "").replace(QUESTION_BLOCK, "").replace(MESSAGE_BLOCK, "").trim();
  const isSettled = () => !["running", "paused"].includes(getSession()?.state);

  function appendRendered(list, ev, pendingTools) {
    if (ev.kind === "tool_result" && attachToolResult(pendingTools, ev)) return;
    const node = renderEvent(ev);
    if (ev.kind === "tool") pendingTools.push(node);
    list.append(node);
    return node;
  }

  // 가져온 기록에는 완료 이벤트가 없을 수 있어 다음 독립 요청도 경계로 쓴다.
  // 실행 중에 붙인 요청은 같은 작업이며, 완료 뒤의 로그·질문은 그 결과에 속한다.
  function turns(events, settled) {
    const result = [];
    let current = { events: [], complete: false };
    for (const ev of events) {
      const nextRequest = ev.kind === "user" && !ev.injected;
      const nextOutput = current.complete && ["user", "text", "thinking", "tool"].includes(ev.kind);
      if (current.events.length && (nextRequest || nextOutput)) {
        result.push({ ...current, complete: true });
        current = { events: [], complete: false };
      }
      current.events.push(ev);
      if (ev.kind === "result") current.complete = true;
    }
    if (current.events.length) result.push({ ...current, complete: current.complete || settled });
    return result;
  }

  function renderTurn(list, turn, pendingTools) {
    if (!turn.complete) {
      for (const ev of turn.events) appendRendered(list, ev, pendingTools);
      return;
    }
    const failed = turn.events.some((ev) => ev.kind === "error") && !turn.events.some((ev) => ev.kind === "result");
    const answer = failed ? null : turn.events.findLast((ev) => ev.kind === "text" && answerText(ev));
    let work = null;
    const toolGroups = [];
    for (const ev of turn.events) {
      if (ev.kind === "tool_result" && toolGroups.length) { toolGroups.shift().events.push(ev); continue; }
      // 사용자 결정과 오류는 접힌 작업 과정 안에 감추지 않는다.
      const visible = ev === answer || ["user", "error", "question", "permission", "plan", "handoff"].includes(ev.kind) || (ev.kind === "result" && !answer);
      if (visible) {
        appendRendered(list, ev, pendingTools);
        if (ev !== answer) work = null;
        continue;
      }
      // 중간 출력 없이 답변만 한 경우 완료 통계만 따로 접는 묶음은 만들지 않는다.
      if (ev.kind === "result" && !work) continue;
      if (ev.kind === "text" && !answerText(ev)) continue;
      if (!work) {
        const body = el("ol", { class: "work-events" });
        const summary = el("summary", {}, "작업 과정");
        const details = el("details", {}, summary, body);
        const node = el("li", { class: "ev work" }, details);
        list.append(node);
        const group = work = { body, summary, node, events: [], count: 0, images: new Set(), strip: null };
        let loaded = false;
        details.addEventListener("toggle", () => {
          if (!details.open || loaded) return;
          loaded = true;
          const pending = [];
          for (const event of group.events) {
            const node = appendRendered(body, event, pending);
            if (node) for (const child of node.querySelectorAll("details")) child.open = false;
          }
        });
      }
      work.events.push(ev);
      if (ev.kind === "tool") { toolGroups.push(work); addWorkImages(work, ev); }
      work.summary.textContent = `작업 과정 · ${++work.count}개`;
    }
  }

  function drawTurn(list, turn) {
    const fragment = document.createDocumentFragment();
    turn.pendingTools = [];
    renderTurn(fragment, turn, turn.pendingTools);
    const previous = turn.nodes ?? [];
    turn.nodes = [...fragment.childNodes];
    if (previous[0]?.parentNode === list) list.insertBefore(fragment, previous[0]);
    else list.append(fragment);
    for (const node of previous) node.remove();
  }

  // 실행 중에 붙인 요청의 반영 상태. 예전 기록(delivery 없음)은 표시하지 않는다.
  const DELIVERY = { sent: "전달됨 · 반영 확인 중", applied: "반영됨", requeued: "반영 못 함 · 대기열로 되돌림", dropped: "반영 못 함 · 중지해서 보내지 않음" };
  const deliveryBadge = (ev) => ev.injected && DELIVERY[ev.delivery] ? el("span", { class: `delivery ${ev.delivery}` }, DELIVERY[ev.delivery]) : null;

  // 이미 그린 이벤트의 일부가 바뀌었다(추가 요청의 반영 상태). 그 줄만 고친다.
  function updateEvent(list, seq, patch) {
    const ev = histories.get(list)?.events.find((item) => item.seq === seq);
    if (ev) Object.assign(ev, patch);
    const node = list.querySelector(`li.ev.user[data-seq="${seq}"]`);
    if (!node || !("delivery" in patch)) return;
    node.querySelector(".delivery")?.remove();
    const badge = deliveryBadge({ injected: true, ...patch });
    if (badge) node.append(badge);
  }

  // ── 답을 쓰는 중인 글 ───────────────────────────────────────────
  // 기록에 남지 않는 글자 조각을 목록 끝 한 줄에 이어 붙인다. 최종 답변·도구 호출이 오거나 턴이 끝나면 지운다.
  const DRAFT_END = new Set(["text", "thinking", "tool", "result", "error", "user"]);
  const drafts = new WeakMap(); // 목록 → { id, sessionId, text, node }

  function appendDraft(list, draftId, text) {
    if (isSettled()) return clearDraft(list);
    let draft = drafts.get(list);
    if (!draft || draft.id !== draftId) {
      draft?.node.remove();
      draft = { id: draftId, sessionId: getSession()?.id, text: "", node: el("li", { class: "ev text draft", "aria-live": "off" }) };
      drafts.set(list, draft);
    }
    draft.text += text;
    draft.node.textContent = draft.text;
    if (draft.node !== list.lastElementChild) list.append(draft.node);
  }

  function clearDraft(list) {
    drafts.get(list)?.node.remove();
    drafts.delete(list);
  }

  function appendEvent(list, ev) {
    if (DRAFT_END.has(ev.kind)) clearDraft(list);
    const history = histories.get(list);
    if (!history) return renderEvents(list, [ev]);
    history.events.push(ev);
    let turn = history.groups.at(-1);
    const boundary = ev.kind === "user" && !ev.injected || turn?.complete && ["user", "text", "thinking", "tool"].includes(ev.kind);
    if (turn?.events.length && boundary) {
      if (!turn.complete) { turn.complete = true; drawTurn(list, turn); }
      turn = null;
    }
    if (!turn) { turn = { events: [], complete: false, nodes: [], pendingTools: [] }; history.groups.push(turn); }
    turn.events.push(ev);
    history.settled = false;
    if (ev.kind === "result" || turn.complete) {
      turn.complete = true;
      drawTurn(list, turn);
    } else {
      const node = appendRendered(list, ev, turn.pendingTools);
      if (node) turn.nodes.push(node);
    }
  }

  // 첨부 이미지는 새 탭이 아니라 미리보기 창에서 열고, 대화 속 이미지·영상을 이어서 넘겨 본다.
  const mediaLists = new WeakSet();
  function watchMedia(list) {
    if (mediaLists.has(list)) return;
    mediaLists.add(list);
    list.addEventListener("click", (event) => {
      const thumb = event.target.closest("a.tool-image[data-report-path]:not(.unavailable)");
      if (thumb && list.contains(thumb)) {
        event.preventDefault();
        void reports.open({ path: thumb.dataset.reportPath, label: thumb.dataset.reportPath.split(/[\\/]/).pop(), kind: "image" }, getSession(), reports.mediaGallery(list));
        return;
      }
      const link = event.target.closest(".event-attachments a[href]:not(.file)");
      if (!link || !list.contains(link) || event.ctrlKey || event.metaKey || event.shiftKey || event.button !== 0) return;
      event.preventDefault();
      void reports.open({ url: link.getAttribute("href"), label: link.title || link.textContent, kind: "image" }, getSession(), reports.mediaGallery(list));
    });
  }

  function renderEvents(list, events) {
    watchMedia(list);
    const draft = drafts.get(list);
    const history = { events: [...events], settled: isSettled(), sessionId: getSession()?.id };
    history.groups = turns(history.events, history.settled);
    histories.set(list, history);
    list.replaceChildren();
    for (const turn of history.groups) drawTurn(list, turn);
    // 다시 그려도 같은 세션의 쓰는 중인 글은 끝에 남긴다.
    if (draft && !history.settled && draft.sessionId === history.sessionId) list.append(draft.node);
    else clearDraft(list);
  }

  // 실패·중단은 result가 없으므로 실제 실행 상태가 끝났을 때 마지막 과정도 접는다.
  function settleEvents(list) {
    if (isSettled()) clearDraft(list);
    const history = histories.get(list);
    if (history && history.sessionId === getSession()?.id && !history.settled && isSettled()) {
      history.settled = true;
      const turn = history.groups.at(-1);
      if (turn && !turn.complete) { turn.complete = true; drawTurn(list, turn); }
    }
  }

  $("s-expand-tools").checked = expandTools();
  $("s-expand-tools").addEventListener("change", (e) => {
    localStorage.setItem(EXPAND_TOOLS_KEY, e.target.checked ? "1" : "0");
    for (const d of document.querySelectorAll(".events li.ev.tool > details")) d.open = e.target.checked;
  });

  function renderEvent(ev) {
    const cls = `ev ${ev.kind}${ev.isError ? " is-error" : ""}${ev.injected ? " injected" : ""}`;
    if (ev.kind === "tool") return renderTool(ev, cls);
    if (ev.kind === "plan") return renderPlan(ev);
    if (ev.kind === "question") return renderQuestion(ev);
    if (ev.kind === "permission") return renderPermission(ev);
    // 질문 블록은 아래 질문 카드로 보여 주므로 답변 본문에서는 뺀다.
    if (ev.kind === "text") {
      // 에이전트 답변은 마크다운으로 보여 준다(renderMarkdown이 원문을 이스케이프한다).
      const text = answerText(ev);
      if (!text) return el("li", { class: "ev hidden-empty", hidden: true });
      const node = el("li", { class: `${cls} md` });
      node.innerHTML = renderMarkdown(text, { sessionId: getSession()?.id });
      reports.enhance(node, text, { references: ev.references });
      if (ev.attachments?.length) node.append(renderAttachmentLinks(ev.attachments));
      return node;
    }
    if (ev.kind === "message") {
      // 이 세션이 다른 세션에 보낸 메시지
      return el("li", { class: `${cls} handoff` },
        el("details", {},
          el("summary", {}, ev.call ? "📞 " : "✉ ", el("a", { href: "#", onclick: (e) => { e.preventDefault(); if (sessionById(ev.to)) selectSession(ev.to); } }, ev.toTitle),
            `${ev.call ? " 세션을 불렀습니다" : "에게 보낸 메시지"} · ${MESSAGE_VIA[ev.via] ?? ""}`),
          appendLinkedText(el("div", { class: "handoff-body" }), ev.text)));
    }
    if (ev.kind === "handoff") {
      // handoff 도구로 알린 판정과 전달할 내용. 턴이 끝나면 이 판정으로 연결을 고른다.
      const head = [ev.verdict ? `판정 "${ev.verdict}"` : "판정 없음", ev.content ? `전달할 내용 ${ev.content.length.toLocaleString()}자` : "이번 답변을 넘김"].join(" · ");
      if (!ev.content) return el("li", { class: `${cls} handoff` }, el("span", { class: "muted" }, `⇢ ${head}`));
      return el("li", { class: `${cls} handoff` },
        el("details", {}, el("summary", {}, `⇢ ${head}`), appendLinkedText(el("div", { class: "handoff-body" }), ev.content)));
    }
    if (ev.kind === "user" && ev.from) {
      // 연결된 세션에서 넘어온 요청은 접어서 보여 준다.
      const open = (e) => {
        e.preventDefault();
        if (sessionById(ev.from)) selectSession(ev.from);
      };
      return el("li", { class: `${cls} handoff` },
        el("details", {},
          el("summary", {}, el("a", { href: "#", onclick: open }, `${ev.call ? "📞" : ev.message || ev.reply ? "✉" : "↳"} ${ev.fromTitle}`),
            ev.call ? "에서 온 호출" : ev.reply ? "에게서 온 답" : ev.message ? "에게서 온 메시지" : "에서 넘어온 작업"),
          appendLinkedText(el("div", { class: "handoff-body" }), ev.text)));
    }
    const node = el("li", { class: cls, ...(ev.kind === "user" && Number.isInteger(ev.seq) ? { "data-seq": ev.seq } : {}) });
    if (ev.kind === "user") renderUserText(node, ev);
    else appendLinkedText(node, ev.text ?? "");
    if (ev.attachments?.length) node.append(renderAttachmentLinks(ev.attachments));
    const delivery = deliveryBadge(ev);
    if (delivery) node.append(delivery);
    if (ev.detail) node.title = ev.detail;
    return node;
  }

  return { renderEvents, appendEvent, settleEvents, updateEvent, appendDraft, clearDraft, updateSubtaskLinks };
}
