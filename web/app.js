(() => {
  "use strict";

  const urlToken = new URLSearchParams(location.search).get("token") || "";
  const state = {
    token: urlToken || sessionStorage.getItem("apc-token") || "",
    health: null,
    runtime: null,
    targets: [],
    sessions: [],
    workflows: [],
    adapters: [],
    adapterActions: [],
    evidence: [],
    sessionId: sessionStorage.getItem("apc-session") || "",
    observation: null,
    activeView: "control",
    busy: false,
  };

  if (urlToken) history.replaceState({}, "", "/dashboard");

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const escapeHtml = (value) => String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
  const formatTime = (value) => {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  };
  const formatDateTime = (value) => {
    if (!value) return "—";
    const date = new Date(value);
    return Number.isNaN(date.valueOf()) ? String(value) : date.toLocaleString();
  };
  const currentSession = () => state.sessions.find((session) => session.id === state.sessionId) || null;

  async function api(path, options = {}, allowAnonymous = false) {
    const headers = { "content-type": "application/json", "x-apc-source": "dashboard", ...(options.headers || {}) };
    if (!allowAnonymous && state.token) headers.authorization = `Bearer ${state.token}`;
    const response = await fetch(path, { ...options, headers });
    const payload = await response.json().catch(() => ({ ok: false, error: { message: `HTTP ${response.status}` } }));
    if (!response.ok || payload.ok === false && payload.error) {
      const error = new Error(payload.error?.message || `HTTP ${response.status}`);
      error.code = payload.error?.code;
      error.status = response.status;
      throw error;
    }
    return payload.data;
  }

  function toast(title, message = "", error = false) {
    const item = document.createElement("div");
    item.className = `toast${error ? " error" : ""}`;
    item.innerHTML = `<strong>${escapeHtml(title)}</strong><span>${escapeHtml(message)}</span>`;
    $("#toast-region").append(item);
    setTimeout(() => item.remove(), 5200);
  }

  function setBusy(value) {
    state.busy = value;
    $("#refresh-all").disabled = value;
    $("#observe").disabled = value;
    $("#send-command").disabled = value;
  }

  async function bootstrap() {
    if (!state.token) {
      showAuth();
      return;
    }
    sessionStorage.setItem("apc-token", state.token);
    hideAuth();
    setBusy(true);
    try {
      state.health = await api("/api/health", {}, true);
      [state.runtime, state.targets, state.sessions, state.workflows, state.adapters, state.evidence] = await Promise.all([
        api("/api/runtime"),
        api("/api/targets"),
        api("/api/sessions"),
        api("/api/workflows"),
        api("/api/adapters"),
        api("/api/evidence?limit=150"),
      ]);
      if (!state.sessionId || !state.sessions.some((session) => session.id === state.sessionId)) {
        state.sessionId = state.sessions.find((session) => session.status !== "ended")?.id || "";
      }
      if (state.sessionId) {
        sessionStorage.setItem("apc-session", state.sessionId);
        await refreshSession(false);
      }
      renderAll();
    } catch (error) {
      if (error.status === 401) {
        state.token = "";
        sessionStorage.removeItem("apc-token");
        showAuth();
      }
      toast("Connection failed", error.message, true);
    } finally {
      setBusy(false);
    }
  }

  function showAuth() {
    document.body.classList.add("auth-visible");
    $("#auth-gate").classList.remove("hidden");
    $("#workspace").setAttribute("aria-hidden", "true");
  }

  function hideAuth() {
    document.body.classList.remove("auth-visible");
    $("#auth-gate").classList.add("hidden");
    $("#workspace").removeAttribute("aria-hidden");
  }

  async function pollStatus() {
    if (!state.token || state.busy || document.visibilityState !== "visible") return;
    try {
      const [health, sessions] = await Promise.all([api("/api/health", {}, true), api("/api/sessions")]);
      state.health = health;
      state.sessions = sessions;
      if (state.sessionId && !sessions.some((session) => session.id === state.sessionId)) {
        state.sessionId = "";
        state.observation = null;
        state.adapterActions = [];
        sessionStorage.removeItem("apc-session");
      }
      renderChrome();
      renderSession();
      renderWorkflows();
      renderAdapterActions();
    } catch (error) {
      if (error.status === 401) {
        state.token = "";
        sessionStorage.removeItem("apc-token");
        showAuth();
      }
    }
  }

  async function refreshAll(showMessage = true) {
    if (!state.token || state.busy) return;
    setBusy(true);
    try {
      [state.health, state.runtime, state.targets, state.sessions, state.workflows, state.adapters, state.evidence] = await Promise.all([
        api("/api/health", {}, true),
        api("/api/runtime"),
        api("/api/targets"),
        api("/api/sessions"),
        api("/api/workflows"),
        api("/api/adapters"),
        api(`/api/evidence?limit=150${state.sessionId ? `&sessionId=${encodeURIComponent(state.sessionId)}` : ""}`),
      ]);
      if (state.sessionId && state.sessions.some((session) => session.id === state.sessionId)) {
        await refreshSession(false);
      }
      renderAll();
      if (showMessage) toast("Refreshed", "Controller state is current.");
    } catch (error) {
      toast("Refresh failed", error.message, true);
    } finally {
      setBusy(false);
    }
  }

  async function refreshSession(observe = false) {
    if (!state.sessionId) return;
    try {
      if (observe) {
        const result = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/observe`, { method: "POST", body: "{}" });
        consumeCommandResult(result);
      } else {
        const session = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}`);
        upsertSession(session);
        const active = currentSession();
        if (active?.status === "active" && !state.observation) {
          const result = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/observe`, { method: "POST", body: "{}" });
          consumeCommandResult(result);
        }
      }
      state.adapterActions = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/adapter-actions`);
    } catch (error) {
      toast("Session refresh failed", error.message, true);
    }
  }

  function upsertSession(session) {
    if (!session) return;
    const index = state.sessions.findIndex((candidate) => candidate.id === session.id);
    if (index >= 0) state.sessions[index] = session;
    else state.sessions.unshift(session);
  }

  function consumeCommandResult(result) {
    if (!result) return;
    if (result.session) upsertSession(result.session);
    if (result.observation) state.observation = result.observation;
    $("#command-response").textContent = JSON.stringify(result, null, 2);
    renderSession();
    renderTree();
    renderCapture();
  }

  async function runSessionAction(action, body = {}) {
    if (!state.sessionId) {
      toast("No session", "Choose a target first.", true);
      return null;
    }
    setBusy(true);
    try {
      const result = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/${action}`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      consumeCommandResult(result);
      await refreshEvidence();
      if (result.ok === false) toast("Action stopped", result.message, true);
      return result;
    } catch (error) {
      toast("Action failed", error.message, true);
      $("#command-response").textContent = JSON.stringify({ ok: false, error: { code: error.code, message: error.message } }, null, 2);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function refreshEvidence() {
    state.evidence = await api(`/api/evidence?limit=150${state.sessionId ? `&sessionId=${encodeURIComponent(state.sessionId)}` : ""}`);
    renderEvidence();
    renderCommandLog();
  }

  function renderAll() {
    renderChrome();
    renderSession();
    renderTargets();
    renderWorkflows();
    renderAdapterActions();
    renderTree();
    renderCapture();
    renderEvidence();
    renderCommandLog();
    renderSettings();
  }

  function renderChrome() {
    const session = currentSession();
    const status = session?.status || "none";
    const pill = $("#sidebar-status");
    pill.textContent = status === "none" ? "NO SESSION" : status.toUpperCase();
    pill.className = `status-pill ${status === "none" ? "neutral" : status}`;
    $("#bridge-name").textContent = state.health?.bridge?.name || "Disconnected";
    $("#end-session").disabled = !session || session.status === "ended";
    $("#pause-resume").disabled = !session || session.status === "ended" || session.status === "faulted";
    $("#pause-resume").textContent = session?.status === "faulted" ? "Faulted — end session" : session?.status === "paused" ? "Resume" : "Pause";
  }

  function renderSession() {
    const session = currentSession();
    const hasSession = Boolean(session && session.status !== "ended");
    $("#empty-session").classList.toggle("hidden", hasSession);
    $("#session-console").classList.toggle("hidden", !hasSession);
    const faulted = session?.status === "faulted";
    $("#session-fault-banner").classList.toggle("hidden", !faulted);
    $("#session-fault-message").textContent = faulted
      ? `${session.lastError || "A background safety invariant was violated."} End this session and start a newly approved session; resume is disabled.`
      : "";
    $("#metric-target").textContent = session?.target?.processName || "None";
    $("#metric-pid").textContent = session ? `PID ${session.target.processId} · ${session.target.title}` : "Select a target to begin";
    $("#metric-session").textContent = session?.id || "—";
    $("#metric-started").textContent = session ? `Started ${formatDateTime(session.createdAt)}` : "Not started";
    $("#metric-actions").textContent = `${session?.actionCount || 0} actions`;
    const selected = session?.selectedElement;
    $("#focus-name").textContent = selected?.name || selected?.automationId || "No control selected";
    $("#focus-details").textContent = selected
      ? `${selected.controlType} · ${selected.patterns.join(", ") || "read only"}`
      : "Observe the target to build the accessibility map.";
    renderChrome();
  }

  function isDenied(target) {
    const reason = String(target.approvalReason || "").toLowerCase();
    return reason.includes("is denied") || reason.includes("matches a denied");
  }

  function renderTargets() {
    const container = $("#target-list");
    if (!state.targets.length) {
      container.innerHTML = `<div class="empty-session"><div><h2>No top-level windows found</h2><p>Open a normal application window, then refresh.</p></div></div>`;
      return;
    }
    container.innerHTML = state.targets.map((target) => {
      const denied = isDenied(target);
      const status = denied ? "denied" : target.approved ? "allowed" : "approval";
      const label = denied ? "DENIED" : target.approved ? "ALLOWLISTED" : "APPROVAL REQUIRED";
      return `<article class="target-card ${denied ? "denied" : ""}">
        <div>
          <div><span class="badge ${status}">${label}</span></div>
          <h3>${escapeHtml(target.title)}</h3>
          <p>${escapeHtml(target.approvalReason || "No policy decision available.")}</p>
          <div class="target-meta">
            <span>Process: ${escapeHtml(target.processName)}</span><span>PID: ${target.processId}</span>
            <span>HWND: ${escapeHtml(target.hwnd)}</span><span>${target.bounds.width}×${target.bounds.height}</span>
            <span>${target.minimized ? "Minimized" : "Visible"}</span>
          </div>
        </div>
        <div class="target-actions">
          <button class="primary-button start-target" data-target-id="${escapeHtml(target.id)}" ${denied ? "disabled" : ""}>${target.approved ? "Start session" : "Approve & start"}</button>
        </div>
      </article>`;
    }).join("");
    $$(".start-target").forEach((button) => button.addEventListener("click", () => startTarget(button.dataset.targetId)));
  }

  async function startTarget(targetId) {
    setBusy(true);
    try {
      const target = state.targets.find((candidate) => candidate.id === targetId);
      if (!target) throw new Error("Target is no longer present.");
      let approvalToken;
      if (!target.approved) {
        const grant = await api("/api/targets/approve", { method: "POST", body: JSON.stringify({ targetId }) });
        approvalToken = grant.token;
      }
      const result = await api("/api/sessions", {
        method: "POST",
        body: JSON.stringify({ targetId, approvalToken }),
      });
      state.sessionId = result.session.id;
      sessionStorage.setItem("apc-session", state.sessionId);
      consumeCommandResult(result);
      state.sessions = await api("/api/sessions");
      await refreshEvidence();
      switchView("control");
      toast("Session started", target.title);
    } catch (error) {
      toast("Could not start session", error.message, true);
    } finally {
      setBusy(false);
    }
  }

  function renderTree() {
    const container = $("#accessibility-tree");
    const session = currentSession();
    const elements = state.observation?.elements || [];
    const query = $("#tree-search").value.trim().toLowerCase();
    const filtered = query
      ? elements.filter((element) => [element.name, element.automationId, element.controlType, element.className].some((value) => String(value).toLowerCase().includes(query)))
      : elements;
    $("#tree-count").textContent = `${filtered.length} of ${elements.length} controls`;
    if (!filtered.length) {
      container.innerHTML = `<div class="frame-placeholder">${elements.length ? "No controls match the filter." : "Observe the target to load controls."}</div>`;
      return;
    }
    container.innerHTML = filtered.map((element) => `<button class="tree-row depth-${Math.min(element.depth, 8)} ${element.id === session?.selectedElement?.id ? "selected" : ""} ${element.offscreen ? "offscreen" : ""}" role="option" aria-selected="${element.id === session?.selectedElement?.id}" data-element-id="${escapeHtml(element.id)}">
      <span class="tree-glyph">${element.visualHint ? `#${element.visualHint}` : element.actionable ? "›" : "·"}</span>
      <span class="tree-main"><span class="tree-name">${escapeHtml(element.name || element.automationId || "Unnamed control")}</span><span class="tree-role">${escapeHtml(element.controlType)}${element.automationId ? ` · ${escapeHtml(element.automationId)}` : ""}</span></span>
      <span class="pattern-count">${element.patterns.length}</span>
    </button>`).join("");
    $$(".tree-row").forEach((row) => row.addEventListener("click", () => runSessionAction("select", { selector: { id: row.dataset.elementId } })));
  }

  function renderCapture() {
    const observation = state.observation;
    const image = $("#target-image");
    const placeholder = $("#frame-placeholder");
    if (!observation?.screenshotBase64) {
      image.removeAttribute("src");
      image.classList.add("hidden");
      placeholder.classList.remove("hidden");
      $("#capture-time").textContent = "No frame";
      return;
    }
    image.src = `data:${observation.screenshotMimeType || "image/png"};base64,${observation.screenshotBase64}`;
    image.classList.remove("hidden");
    placeholder.classList.add("hidden");
    $("#capture-time").textContent = `Captured ${formatTime(observation.capturedAt)}`;
  }

  function renderCommandLog() {
    const container = $("#command-log");
    const events = state.evidence.slice(0, 80);
    if (!events.length) {
      container.innerHTML = `<div class="frame-placeholder">No evidence events for this session.</div>`;
      return;
    }
    container.innerHTML = events.map((event) => `<article class="log-entry">
      <div class="log-entry-head"><div><time>${formatTime(event.timestamp)}</time> <span class="log-command">${escapeHtml(event.command || event.type)}</span></div><span class="log-result ${event.ok ? "ok" : "fail"}">${event.ok ? "OK" : "STOPPED"}</span></div>
      <p>${escapeHtml(event.message)}</p>
    </article>`).join("");
  }

  function renderEvidence() {
    const table = $("#evidence-table");
    if (!state.evidence.length) {
      table.innerHTML = `<tr><td colspan="6">No evidence has been recorded.</td></tr>`;
      return;
    }
    table.innerHTML = state.evidence.map((event) => `<tr>
      <td>${escapeHtml(formatDateTime(event.timestamp))}</td>
      <td><code>${escapeHtml(event.type)}</code></td>
      <td>${escapeHtml(event.command || "—")}</td>
      <td>${escapeHtml(event.route || "—")}</td>
      <td><span class="badge ${event.ok ? "allowed" : "denied"}">${event.ok ? "OK" : "STOPPED"}</span></td>
      <td>${escapeHtml(event.message)}</td>
    </tr>`).join("");
  }

  function renderWorkflows() {
    const container = $("#workflow-list");
    if (!state.workflows.length) {
      container.innerHTML = `<div class="empty-session"><div><h2>No workflows registered</h2><p>Add versioned definitions to config/workflows.json.</p></div></div>`;
      return;
    }
    container.innerHTML = state.workflows.map((workflow) => `<article class="workflow-card">
      <div>
        <div><span class="badge ${workflow.destructive ? "denied" : "allowed"}">${workflow.destructive ? "DESTRUCTIVE" : "SAFE"}</span></div>
        <h3>${escapeHtml(workflow.name)}</h3>
        <p>${escapeHtml(workflow.description)}</p>
        <div class="workflow-meta"><span>ID: ${escapeHtml(workflow.id)}</span><span>${workflow.steps.length} steps</span><span>${Object.keys(workflow.inputs || {}).length} inputs</span></div>
      </div>
      <div class="workflow-actions"><button class="primary-button run-workflow" data-workflow-id="${escapeHtml(workflow.id)}" ${currentSession()?.status === "active" ? "" : "disabled"}>Run workflow</button></div>
    </article>`).join("");
    $$(".run-workflow").forEach((button) => button.addEventListener("click", () => runWorkflow(button.dataset.workflowId)));
  }

  async function runWorkflow(workflowId) {
    const workflow = state.workflows.find((candidate) => candidate.id === workflowId);
    if (!workflow || !state.sessionId) return;
    const inputs = {};
    for (const [name, definition] of Object.entries(workflow.inputs || {})) {
      const value = window.prompt(`Workflow input: ${name}`, definition.default ?? "");
      if (value === null) return;
      if (definition.type === "number") inputs[name] = Number(value);
      else if (definition.type === "boolean") inputs[name] = value.toLowerCase() === "true";
      else inputs[name] = value;
    }
    setBusy(true);
    try {
      const result = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/workflow`, {
        method: "POST",
        body: JSON.stringify({ workflowId, inputs }),
      });
      $("#command-response").textContent = JSON.stringify(result, null, 2);
      await refreshSession(true);
      await refreshEvidence();
      renderAll();
      toast(result.ok ? "Workflow completed" : "Workflow stopped", result.ok ? workflow.name : result.error, !result.ok);
    } catch (error) {
      toast("Workflow failed", error.message, true);
    } finally {
      setBusy(false);
    }
  }

  function renderAdapterActions() {
    const container = $("#adapter-action-list");
    if (!state.sessionId || currentSession()?.status === "ended") {
      container.innerHTML = `<div class="target-card"><div><h3>Start a session to resolve adapters</h3><p>Adapter compatibility is target-specific.</p></div></div>`;
      return;
    }
    if (!state.adapterActions.length) {
      container.innerHTML = `<div class="target-card"><div><h3>No adapter actions match this target</h3><p>UI Automation and registered workflows remain available. Add an adapter definition only when the app needs deterministic native operations.</p></div></div>`;
      return;
    }
    container.innerHTML = state.adapterActions.map((action) => `<article class="workflow-card">
      <div>
        <div><span class="badge ${action.destructive ? "denied" : "allowed"}">${action.destructive ? "DESTRUCTIVE" : action.readOnly ? "READ ONLY" : "APP ACTION"}</span></div>
        <h3>${escapeHtml(action.title)}</h3>
        <p>${escapeHtml(action.description)}</p>
        <div class="workflow-meta"><span>${escapeHtml(action.adapterName)}</span><span>ID: ${escapeHtml(action.id)}</span></div>
      </div>
      <div class="workflow-actions"><button class="primary-button run-adapter-action" data-action-id="${escapeHtml(action.id)}">Run action</button></div>
    </article>`).join("");
    $$(".run-adapter-action").forEach((button) => button.addEventListener("click", () => runAdapterAction(button.dataset.actionId)));
  }

  async function runAdapterAction(actionId) {
    const action = state.adapterActions.find((candidate) => candidate.id === actionId);
    if (!action || !state.sessionId) return;
    const input = {};
    const schema = action.inputSchema || {};
    for (const [name, definition] of Object.entries(schema.properties || {})) {
      const value = window.prompt(`Adapter input: ${name}`, definition.default ?? "");
      if (value === null) return;
      if (definition.type === "number" || definition.type === "integer") input[name] = Number(value);
      else if (definition.type === "boolean") input[name] = value.toLowerCase() === "true";
      else input[name] = value;
    }
    const result = await runSessionAction("adapter-action", { actionId, input });
    if (result) toast(result.ok ? "Adapter action completed" : "Adapter action stopped", result.message, !result.ok);
  }

  function renderSettings() {
    const container = $("#settings-grid");
    const cards = [
      ["Runtime", state.runtime],
      ["Bridge", state.health?.bridge],
      ["Policy", state.runtime?.policy],
      ["Safety invariants", state.health?.guarantees],
    ];
    container.innerHTML = cards.map(([title, value]) => `<article class="setting-card"><h3>${escapeHtml(title)}</h3><pre>${escapeHtml(JSON.stringify(value || {}, null, 2))}</pre></article>`).join("");
  }

  function switchView(name) {
    state.activeView = name;
    $$(".view").forEach((view) => view.classList.toggle("active", view.id === `view-${name}`));
    $$(".nav-item").forEach((item) => item.classList.toggle("active", item.dataset.view === name));
    const titles = {
      control: ["Controller", "Virtual navigation and Windows UI Automation without global input injection."],
      targets: ["Targets", "Choose exactly one approved top-level application window."],
      workflows: ["Workflows", "Execute deterministic, versioned semantic action sequences."],
      logs: ["Evidence", "Inspect the local action ledger and validation trail."],
      settings: ["Settings", "Review the active runtime, bridge capabilities, and policy."],
      help: ["Help", "Understand the guarantees, compatibility levels, and control surface."],
    };
    const [title, subtitle] = titles[name] || titles.control;
    $("#page-title").textContent = title;
    $("#page-subtitle").textContent = subtitle;
  }

  async function sendCommandEditor() {
    let command;
    try {
      command = JSON.parse($("#command-json").value);
    } catch (error) {
      toast("Invalid command JSON", error.message, true);
      return;
    }
    const result = await runSessionAction("command", command);
    if (result) toast(result.ok ? "Command completed" : "Command stopped", result.message, !result.ok);
  }

  function bindEvents() {
    $("#save-token").addEventListener("click", () => {
      state.token = $("#token-input").value.trim();
      bootstrap();
    });
    $("#token-input").addEventListener("keydown", (event) => {
      if (event.key === "Enter") $("#save-token").click();
    });
    $$(".nav-item").forEach((item) => item.addEventListener("click", () => switchView(item.dataset.view)));
    $$('[data-jump="targets"]').forEach((button) => button.addEventListener("click", () => switchView("targets")));
    $("#refresh-all").addEventListener("click", () => refreshAll());
    $("#refresh-targets").addEventListener("click", async () => {
      state.targets = await api("/api/targets");
      renderTargets();
      toast("Targets refreshed", `${state.targets.length} windows found.`);
    });
    $("#observe").addEventListener("click", () => runSessionAction("observe"));
    $("#inspect").addEventListener("click", () => runSessionAction("inspect"));
    $("#command-observe").addEventListener("click", () => runSessionAction("observe"));
    $("#send-command").addEventListener("click", sendCommandEditor);
    $("#copy-response").addEventListener("click", async () => {
      await navigator.clipboard.writeText($("#command-response").textContent || "");
      toast("Copied", "Command response copied to the clipboard.");
    });
    $("#tree-search").addEventListener("input", renderTree);
    $("#refresh-logs").addEventListener("click", refreshEvidence);
    $("#refresh-evidence").addEventListener("click", refreshEvidence);
    $("#reload-adapters").addEventListener("click", async () => {
      await api("/api/adapters/reload", { method: "POST", body: "{}" });
      state.adapters = await api("/api/adapters");
      if (state.sessionId) state.adapterActions = await api(`/api/sessions/${encodeURIComponent(state.sessionId)}/adapter-actions`);
      renderAdapterActions();
      toast("Adapters reloaded", `${state.adapters.length} adapter definitions available.`);
    });
    $("#reload-workflows").addEventListener("click", async () => {
      await api("/api/workflows/reload", { method: "POST", body: "{}" });
      state.workflows = await api("/api/workflows");
      renderWorkflows();
      toast("Workflows reloaded", `${state.workflows.length} definitions available.`);
    });
    $("#pause-resume").addEventListener("click", async () => {
      const session = currentSession();
      if (!session) return;
      await runSessionAction(session.status === "paused" ? "resume" : "pause");
    });
    $("#end-session").addEventListener("click", async () => {
      if (!currentSession()) return;
      const result = await runSessionAction("end", { reason: "Ended from the local dashboard." });
      if (result) {
        state.observation = null;
        state.adapterActions = [];
        state.sessionId = "";
        sessionStorage.removeItem("apc-session");
        renderAll();
      }
    });
    $("#open-demo").addEventListener("click", () => window.open("/demo", "apc-demo-target", "popup=yes,width=1060,height=760"));
    $("#stop-controller").addEventListener("click", async () => {
      if (!window.confirm("Stop Agent Personal Controller and end all sessions?")) return;
      try {
        await api("/api/operator/end-all", { method: "POST", body: JSON.stringify({ reason: "Dashboard shutdown" }) });
        await api("/api/operator/shutdown", { method: "POST", body: "{}" });
        toast("Controller stopping", "The local server accepted the shutdown request.");
        setTimeout(() => { document.body.innerHTML = `<main class="empty-session"><div><h1>Controller stopped</h1><p>You may close this tab or restart the local launcher.</p></div></main>`; }, 350);
      } catch (error) { toast("Shutdown failed", error.message, true); }
    });
    $$("[data-command]").forEach((button) => button.addEventListener("click", async () => {
      const command = button.dataset.command;
      if (["next", "previous", "up", "down", "left", "right"].includes(command)) {
        await runSessionAction("navigate", { direction: command });
      } else if (command === "scroll-down") {
        await runSessionAction("scroll", { direction: "down", amount: "small" });
      } else {
        await runSessionAction(command);
      }
    }));
    $("#set-text-action").addEventListener("click", () => {
      const selected = currentSession()?.selectedElement;
      $("#text-dialog-title").textContent = selected?.name || selected?.automationId || "Selected field";
      $("#text-value").value = selected?.value || "";
      $("#text-dialog").showModal();
      setTimeout(() => $("#text-value").focus(), 0);
    });
    $("#confirm-set-text").addEventListener("click", async (event) => {
      event.preventDefault();
      $("#text-dialog").close();
      await runSessionAction("set-text", { text: $("#text-value").value });
    });
    $("#target-image").addEventListener("click", async (event) => {
      const image = event.currentTarget;
      if (!image.naturalWidth || !image.naturalHeight) return;
      const rect = image.getBoundingClientRect();
      const x = (event.clientX - rect.left) * (image.naturalWidth / rect.width);
      const y = (event.clientY - rect.top) * (image.naturalHeight / rect.height);
      await runSessionAction("move", { x, y });
    });
  }

  bindEvents();
  bootstrap();
  setInterval(pollStatus, 3000);
})();
