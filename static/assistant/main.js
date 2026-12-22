// Apply Rocket: calm workspace shell, sliding nav, Ctrl+K palette, Home quick-start, and 2-step Compose.
import { $, api, confirmDialog, el, hideNotice, newRequestKey, setBusy, showNotice, timeAgo, toast } from "./util.js";
import { currentView, go, initShell, onViewChange } from "./shell.js";
import { currentProfile, initProfile, onProfileChange, saveProfileFields } from "./profile.js";
import { initGmail } from "./gmail.js";
import { getInput, getPreviewUrl, initInput, resetInput } from "./input.js";
import { clearReview, collectDetails, detailsProblem, initReview, renderContext, renderSavedDetails } from "./review.js";
import { getTone, initComposer, resetComposer, setMailState, setRewriting, showDraft } from "./composer.js";
import { initHistory, isFollowUpDue, loadHistory, onHistoryChange } from "./history.js";
import { initBatch } from "./batch.js";
import { initSetup } from "./setup.js";

const STEPS = ["input", "compose"];
const STATUS_LABELS = { draft: "Draft", sent: "Sent", failed: "Failed", sending: "Sending", "follow-up": "Follow-up" };
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const state = {
    step: "input",
    context: null,
    historyId: null,
    sendKey: null,
    edited: false,
    attachTouched: false,
    sent: false,
    sending: false,
    hasDraft: false,
    lastDraftMode: null,
    username: "",
};

// ---- Theme ----

function applyTheme(theme) {
    const next = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
        const active = btn.dataset.themeChoice === next;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", String(active));
    });
    try {
        localStorage.setItem("applyRocketTheme", next);
    } catch {
        // ignore private mode errors
    }
}

function initTheme() {
    applyTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light");
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
        btn.addEventListener("click", () => applyTheme(btn.dataset.themeChoice));
    });
}

// ---- Sliding Sidebar Indicator ----

function moveNavIndicator() {
    const indicator = $("navIndicator");
    const active = document.querySelector("#mainNav .nav-item.active");
    if (!indicator || !active || window.innerWidth <= 780) {
        if (indicator) indicator.style.opacity = "0";
        return;
    }
    indicator.style.opacity = "1";
    indicator.style.height = `${active.offsetHeight}px`;
    indicator.style.transform = `translateY(${active.offsetTop}px)`;
}

// ---- Animated Stat Counter ----

function animateNumber(id, target) {
    const node = $(id);
    if (!node) return;
    const prev = Number(node.dataset.val || node.textContent || 0) || 0;
    node.dataset.val = String(target);
    if (prev === target || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
        node.textContent = String(target);
        return;
    }
    const start = performance.now();
    const duration = 320;
    const tick = (now) => {
        const p = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - p, 3);
        node.textContent = String(Math.round(prev + (target - prev) * eased));
        if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
}

// ---- Greeting ----

function renderGreeting() {
    if ($("homeDate")) {
        $("homeDate").textContent = new Date().toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
    }
    if ($("homeTitle")) {
        const hour = new Date().getHours();
        const greet = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
        $("homeTitle").textContent = state.username ? `${greet}, ${state.username}` : greet;
    }
}

// ---- Profile-to-Job Match Score (instant, zero extra API calls) ----

function renderMatchScore(ctx) {
    const pill = $("matchPill");
    if (!pill) return;
    const profile = currentProfile();
    const skills = (profile && profile.skills) || [];
    const corpus = `${ctx.extractedText || ""} ${ctx.context || ""} ${(ctx.importantDetails || []).join(" ")} ${ctx.jobTitle || ""}`.toLowerCase();
    if (!skills.length || !corpus.trim()) {
        pill.hidden = true;
        return;
    }
    const matched = skills.filter((s) => s.trim().length >= 2 && corpus.includes(s.trim().toLowerCase()));
    if (!matched.length && skills.length < 3) {
        pill.hidden = true;
        return;
    }
    const pct = Math.min(100, Math.round((matched.length / Math.min(skills.length, Math.max(matched.length + 2, 4))) * 100));
    pill.hidden = false;
    pill.className = `match-pill ${pct >= 70 ? "" : pct >= 40 ? "mid" : "low"}`;
    pill.textContent = matched.length ? `${pct}% match · ${matched.slice(0, 3).join(", ")}` : "Check skill keywords";
    pill.title = matched.length ? `Matched from your profile skills: ${matched.join(", ")}` : "None of your profile skills appeared verbatim in the post.";
}

// ---- Details Drawer ----

function setDetailsOpen(open) {
    const drawer = $("reviewCard");
    const btn = $("toggleDetailsBtn");
    if (!drawer || !btn) return;
    drawer.hidden = !open;
    btn.setAttribute("aria-expanded", String(open));
}

// ---- Stepper ----

function updateStepper() {
    document.querySelectorAll(".stepper li").forEach((item) => {
        const step = item.dataset.step;
        const index = STEPS.indexOf(step);
        const currentIndex = STEPS.indexOf(state.step);
        item.classList.toggle("active", step === state.step);
        item.classList.toggle("done", index < currentIndex);
        const button = item.querySelector(".step-btn");
        if (!button) return;
        if (step === "input") button.disabled = false;
        else if (step === "compose") button.disabled = !(state.context || state.hasDraft);
    });
}

function goTo(step, { animate = true } = {}) {
    const prev = state.step;
    state.step = step;
    const inputCard = $("inputCard");
    const workspace = $("workspace");
    inputCard.hidden = step !== "input";
    workspace.hidden = step === "input";
    if (animate && prev !== step) {
        inputCard.classList.remove("anim-back");
        workspace.classList.remove("anim-forward");
        void (step === "input" ? inputCard : workspace).offsetWidth;
        if (step === "input") inputCard.classList.add("anim-back");
        else workspace.classList.add("anim-forward");
    }
    updateStepper();
}

function startNewDraft() {
    Object.assign(state, {
        context: null,
        historyId: null,
        sendKey: null,
        edited: false,
        attachTouched: false,
        sent: false,
        hasDraft: false,
        lastDraftMode: null,
    });
}

const retryable = (error) => error.status === 0 || error.status === 429 || error.status >= 500;

// ---- AI Status ----

function renderAiStatus(data) {
    const pill = $("aiStatusPill");
    const label = $("aiStatusText");
    const homeCard = $("homeAiCard");
    const homeState = $("homeAiState");
    const homeSub = $("homeAiSub");

    let cls = "unknown";
    let text = "AI";
    let homeShort = "Checking";
    if (!data || !data.configured || data.status === "not_configured") {
        cls = "warn";
        text = "AI off";
        homeShort = "Not set up";
    } else if (data.status === "ok" || data.status === "configured") {
        cls = "ok";
        text = data.activeModel ? data.activeModel.replace("gemini-", "") : "AI ready";
        homeShort = "Ready";
    } else if (data.code === "api_key_invalid") {
        cls = "error";
        text = "Key issue";
        homeShort = "Key issue";
    } else if (data.code === "quota_exceeded") {
        cls = "warn";
        text = "Quota hit";
        homeShort = "Quota hit";
    } else if (data.status === "error") {
        cls = "error";
        text = "AI issue";
        homeShort = "Issue";
    }

    if (pill && label) {
        pill.className = `ai-status-pill ${cls}`;
        label.textContent = text;
        pill.title = data && data.message ? `${data.message} (click to verify)` : "Click to verify Gemini API key";
    }
    if (homeCard && homeState && homeSub) {
        homeCard.className = `metric metric-btn ${cls}`;
        homeState.textContent = homeShort;
        homeSub.textContent = data && data.activeModel ? data.activeModel : "Tap to verify";
    }
}

async function refreshAiStatus({ probe = false, force = false, notify = false } = {}) {
    const pill = $("aiStatusPill");
    const label = $("aiStatusText");
    if (probe && pill && label) {
        pill.disabled = true;
        label.textContent = "Checking…";
    }
    try {
        const query = probe ? `?probe=1${force ? "&force=1" : ""}` : "";
        const data = await api(`/api/ai/status${query}`);
        renderAiStatus(data);
        if (notify) {
            const type = data.status === "ok" ? "success" : (data.status === "not_configured" || data.code === "quota_exceeded" ? "info" : "error");
            toast(type, data.message || "AI status updated.");
        }
        return data;
    } catch (error) {
        if (notify) toast("error", error.message || "Couldn't check AI status.");
        return null;
    } finally {
        if (pill) pill.disabled = false;
    }
}

// ---- Home Recent Activity ----

function renderHomeHistory(records) {
    const list = $("homeRecentList");
    if (!list) return;
    const statusOf = (r) => String(r.status || "draft").toLowerCase().replace(/[^a-z-]/g, "");
    const sent = records.filter((r) => statusOf(r) === "sent");
    const drafts = records.filter((r) => statusOf(r) === "draft" || statusOf(r) === "follow-up");
    const due = records.filter(isFollowUpDue);
    const weekAgo = Date.now() - WEEK_MS;
    const thisWeek = sent.filter((r) => new Date(r.sent_at || r.updated_at).getTime() > weekAgo).length;

    animateNumber("homeStatSent", sent.length);
    animateNumber("homeStatFollowup", due.length);
    if ($("homeStatWeek")) $("homeStatWeek").textContent = `${thisWeek} this week`;
    if ($("homeStatDraft")) $("homeStatDraft").textContent = `${drafts.length} draft${drafts.length === 1 ? "" : "s"}`;

    const recent = records.slice(0, 5);
    if (!recent.length) {
        list.replaceChildren(el("p", { className: "empty-line", text: "No emails yet. Paste a message above to send your first email." }));
        return;
    }
    list.replaceChildren(
        ...recent.map((record) => {
            const status = statusOf(record);
            const meta = [record.recipient || "No recipient", record.company].filter(Boolean).join(" · ");
            const dueTag = isFollowUpDue(record) ? el("span", { className: "tag warn", text: "Follow up" }) : null;
            const modeTag = record.generation_mode === "ai"
                ? el("span", { className: "tag ai-tag", text: "AI" })
                : record.generation_mode === "template"
                    ? el("span", { className: "tag warn", text: "Template" })
                    : null;
            return el(
                "button",
                {
                    type: "button",
                    className: "history-row",
                    onClick: () => loadRecord(record, { reuse: status === "sent" }),
                },
                el("span", { className: "history-main" }, el("strong", { text: record.subject || "(no subject)" }), el("span", { className: "history-meta", text: meta })),
                el(
                    "span",
                    { className: "history-side" },
                    dueTag,
                    modeTag,
                    el("span", { className: `pill ${status}`, text: STATUS_LABELS[status] || status }),
                    el("time", { text: timeAgo(record.sent_at || record.updated_at || record.created_at) }),
                ),
            );
        }),
    );
}

// ---- Compose Flow (2 Steps) ----

function renderSourcePeek(label) {
    const url = getPreviewUrl();
    const text = getInput().text.trim().replace(/\s+/g, " ");
    $("sourcePeekImage").hidden = !url;
    if (url) $("sourcePeekImage").src = url;
    $("sourcePeekText").textContent = label || (url ? `Screenshot${text ? " + note" : ""}` : text.slice(0, 64));
}

async function extractAndWrite() {
    const input = getInput();
    const text = input.text.trim();
    const notice = $("inputNotice");
    hideNotice(notice);
    if (!input.file && text.replace(/\s/g, "").length < 10) {
        showNotice(notice, "error", "Paste a message or job post, or drop a screenshot first.");
        $("pasteInput").focus();
        return;
    }

    const button = $("analyzeBtn");
    if (button.disabled) return;
    setBusy(button, true, input.file ? "Reading & writing…" : "Writing email…");
    try {
        const senderEmail = (currentProfile() && currentProfile().email) || "";
        let data;
        if (input.file) {
            const form = new FormData();
            form.append("screenshot", input.file, input.file.name);
            if (senderEmail) form.append("senderEmail", senderEmail);
            data = await api("/api/email-assistant/extract", { method: "POST", form });
        } else {
            data = await api("/api/email-assistant/extract", { method: "POST", json: { text, senderEmail } });
        }

        startNewDraft();
        state.context = data.context;
        resetComposer();
        renderContext(data.context, currentProfile());
        if (input.file && text) $("ctxNote").value = text.slice(0, 1000);
        renderSourcePeek();
        renderMatchScore(data.context);
        setDetailsOpen(Boolean(!data.context.recipientEmail && !data.context.needsRecipientConfirmation));
        goTo("compose");

        await generate({ regenerate: false, quietMissing: true });
    } catch (error) {
        showNotice(notice, "error", error.message, retryable(error) ? { label: "Try again", onClick: extractAndWrite } : undefined);
    } finally {
        setBusy(button, false);
    }
}

async function generate({ regenerate = false, allowTemplateOverwrite = false, quietMissing = false } = {}) {
    const notice = regenerate ? $("composeNotice") : $("reviewNotice");
    hideNotice($("reviewNotice"));
    hideNotice($("composeNotice"));
    const details = collectDetails();
    const problem = detailsProblem(details);
    if (problem) {
        setDetailsOpen(true);
        showNotice($("reviewNotice"), "error", problem.message);
        if (!quietMissing) problem.field.focus();
        setMailState("empty");
        return;
    }
    if (regenerate && state.edited && !allowTemplateOverwrite) {
        const confirmed = await confirmDialog({
            title: "Rewrite this email?",
            message: "Your unsaved edits will be replaced.",
            confirmLabel: "Rewrite",
        });
        if (!confirmed) return;
    }

    const button = regenerate ? $("regenerateBtn") : $("generateBtn");
    if (button.disabled) return;
    const firstDraft = $("mailForm").hidden;
    const hadAiDraft = state.hasDraft && state.lastDraftMode === "ai";
    setBusy(button, true, regenerate ? "Rewriting" : "Updating");
    if (firstDraft) setMailState("loading");
    else if (regenerate) setRewriting(true);

    try {
        const { saveSenderName, ...payload } = details;
        if (saveSenderName && payload.senderName) {
            const saved = await saveProfileFields({ fullName: payload.senderName }).catch(() => null);
            if (saved) $("nameAsk").hidden = true;
        }
        const tone = getTone();
        const data = await api("/api/email-assistant/draft", {
            method: "POST",
            json: { ...payload, style: tone.style, length: tone.length, historyId: state.historyId },
        });
        refreshAiStatus();
        if (regenerate && !allowTemplateOverwrite && hadAiDraft && data.draft.mode === "template") {
            const reason = data.draft.aiError || (data.draft.warnings && data.draft.warnings[0]) || "AI unavailable.";
            showNotice(
                $("composeNotice"),
                "warn",
                `Kept your AI draft. ${reason}`,
                {
                    label: "Use template anyway",
                    onClick: () => {
                        state.historyId = data.historyId;
                        state.hasDraft = true;
                        state.lastDraftMode = "template";
                        showDraft(data.draft, { to: details.recipientEmail, regenerate: true });
                        updateStepper();
                        loadHistory();
                    },
                },
            );
            return;
        }
        state.historyId = data.historyId;
        state.hasDraft = true;
        state.lastDraftMode = data.draft.mode || null;
        if (!state.sendKey) state.sendKey = newRequestKey();
        showDraft(data.draft, { to: details.recipientEmail, regenerate });
        updateStepper();
        loadHistory();
    } catch (error) {
        if (firstDraft) setMailState("empty");
        showNotice(notice, "error", error.message, retryable(error) ? { label: "Try again", onClick: () => generate({ regenerate }) } : undefined);
    } finally {
        setBusy(button, false);
        setRewriting(false);
    }
}

async function loadRecord(record, { reuse }) {
    if (state.edited && !state.sent) {
        const confirmed = await confirmDialog({
            title: "Open another email?",
            message: "Unsaved edits will be lost.",
            confirmLabel: "Open email",
        });
        if (!confirmed) return;
    }
    startNewDraft();
    resetInput();
    state.context = {
        sourceType: record.source_type || "clipboard",
        recipientEmail: record.recipient || null,
        companyName: record.company || null,
        jobTitle: record.role || null,
    };
    state.historyId = reuse ? null : record.id;
    state.hasDraft = true;
    state.lastDraftMode = record.generation_mode || null;
    state.sendKey = newRequestKey();
    renderSavedDetails(record, currentProfile());
    renderSourcePeek(reuse ? `Reusing: ${record.subject || "sent email"}` : `Draft: ${record.subject || "untitled"}`);
    if ($("matchPill")) $("matchPill").hidden = true;
    setDetailsOpen(false);
    const failed = record.status === "failed";
    const warnings = failed && record.error ? [`Last send failed: ${record.error}`] : [];
    showDraft(
        {
            subject: record.subject,
            body: record.body,
            attachResume: Boolean(record.attach_resume || record.attachment),
            warnings,
            mode: record.generation_mode || null,
            aiErrorCode: record.ai_error_code || null,
        },
        { to: record.recipient, status: failed ? "failed" : "draft" },
    );
    state.attachTouched = true;
    goTo("compose");
    go("compose");
}

async function newEmail() {
    if (state.step !== "input" && state.edited && !state.sent) {
        const confirmed = await confirmDialog({
            title: "Start a new email?",
            message: "Unsaved edits will be discarded.",
            confirmLabel: "Start new",
        });
        if (!confirmed) return;
    }
    startNewDraft();
    resetInput();
    clearReview();
    resetComposer();
    if ($("matchPill")) $("matchPill").hidden = true;
    setDetailsOpen(false);
    goTo("input");
    go("compose");
    $("pasteInput").focus();
}

// ---- Home Quick Start ----

function initHomeQuickStart() {
    const input = $("homeQuickInput");
    const btn = $("homeQuickBtn");
    if (!input || !btn) return;
    const launch = async () => {
        const text = input.value.trim();
        if (text.replace(/\s/g, "").length < 10) {
            go("compose");
            goTo("input");
            $("pasteInput").focus();
            return;
        }
        $("pasteInput").value = text;
        input.value = "";
        go("compose");
        goTo("input", { animate: false });
        await extractAndWrite();
    };
    btn.addEventListener("click", launch);
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            launch();
        }
    });
}

// ---- Command Palette (Ctrl+K) ----

function initCommandPalette() {
    const dialog = $("cmdPalette");
    const search = $("cmdSearch");
    const list = $("cmdList");
    if (!dialog || !search || !list) return;

    const actions = [
        { label: "Go to Home", hint: "Dashboard", run: () => go("home") },
        { label: "New 2-step email", hint: "Compose", run: () => newEmail() },
        { label: "Open Bulk send (AI)", hint: "Outreach", run: () => go("batch") },
        { label: "Open History & CRM", hint: "Tracker", run: () => go("history") },
        { label: "Open Profile", hint: "Resume", run: () => go("profile") },
        { label: "Check Gemini AI status", hint: "Probe key", run: () => refreshAiStatus({ probe: true, force: true, notify: true }) },
        { label: "Switch to Light theme", hint: "Theme", run: () => applyTheme("light") },
        { label: "Switch to Dark theme", hint: "Theme", run: () => applyTheme("dark") },
    ];

    let selectedIdx = 0;
    let filtered = actions;

    const renderList = () => {
        const q = search.value.trim().toLowerCase();
        filtered = q ? actions.filter((a) => a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q)) : actions;
        selectedIdx = Math.min(selectedIdx, Math.max(0, filtered.length - 1));
        list.replaceChildren(
            ...filtered.map((item, idx) =>
                el(
                    "button",
                    {
                        type: "button",
                        className: `cmd-item${idx === selectedIdx ? " selected" : ""}`,
                        onClick: () => {
                            dialog.close();
                            item.run();
                        },
                    },
                    el("span", { text: item.label }),
                    el("span", { text: item.hint }),
                ),
            ),
        );
    };

    const open = () => {
        search.value = "";
        selectedIdx = 0;
        renderList();
        dialog.showModal();
        search.focus();
    };

    if ($("cmdTrigger")) $("cmdTrigger").addEventListener("click", open);
    search.addEventListener("input", () => { selectedIdx = 0; renderList(); });
    search.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown") {
            event.preventDefault();
            selectedIdx = (selectedIdx + 1) % Math.max(1, filtered.length);
            renderList();
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            selectedIdx = (selectedIdx - 1 + filtered.length) % Math.max(1, filtered.length);
            renderList();
        } else if (event.key === "Enter" && filtered[selectedIdx]) {
            event.preventDefault();
            dialog.close();
            filtered[selectedIdx].run();
        }
    });
    document.addEventListener("keydown", (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
            event.preventDefault();
            if (dialog.open) dialog.close();
            else open();
        }
    });
}

function acceptsPastedImage(event) {
    if (currentView() !== "compose") return false;
    const target = event.target instanceof Element ? event.target : null;
    if (target && $("inputCard").contains(target)) return true;
    const editable = target && target.closest("input, textarea, select, [contenteditable]");
    return state.step === "input" && !editable;
}

// ---- Boot ----

initTheme();
initShell();
initComposer(state, { generate, newEmail, refreshAiStatus });
initInput({ onAnalyze: extractAndWrite, acceptsPastedImage });
initReview();
onProfileChange(() => { if (state.context) renderMatchScore(state.context); });
initProfile();
initGmail();
onHistoryChange(renderHomeHistory);
initHistory({
    open: (record) => loadRecord(record, { reuse: false }),
    reuse: (record) => loadRecord(record, { reuse: true }),
    compose: newEmail,
});
initBatch();
initSetup();
initHomeQuickStart();
initCommandPalette();
renderGreeting();
updateStepper();
refreshAiStatus();
requestAnimationFrame(moveNavIndicator);
window.addEventListener("resize", moveNavIndicator);

document.querySelectorAll("[data-go-step]").forEach((button) => {
    button.addEventListener("click", () => {
        const target = button.dataset.goStep;
        if (target === "input") {
            goTo("input");
            $("pasteInput").focus();
        } else if (target === "compose" && (state.context || state.hasDraft)) {
            goTo("compose");
        }
    });
});

if ($("toggleDetailsBtn")) {
    $("toggleDetailsBtn").addEventListener("click", () => setDetailsOpen($("reviewCard").hidden));
}
if ($("aiStatusPill")) $("aiStatusPill").addEventListener("click", () => refreshAiStatus({ probe: true, force: true, notify: true }));
if ($("homeAiCard")) $("homeAiCard").addEventListener("click", () => refreshAiStatus({ probe: true, force: true, notify: true }));
$("newEmailBtn").addEventListener("click", newEmail);
$("generateBtn").addEventListener("click", () => generate({ regenerate: true }));
$("sourcePeek").addEventListener("click", () => {
    goTo("input");
    $("pasteInput").focus();
});
$("reviewCard").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        generate({ regenerate: true });
    }
});
onViewChange((view) => {
    requestAnimationFrame(moveNavIndicator);
    if (view === "history" || view === "home") loadHistory();
});
api("/api/auth/me").then((data) => {
    state.username = data.username || "";
    $("accountName").textContent = state.username;
    renderGreeting();
}).catch(() => undefined);
$("logoutBtn").addEventListener("click", async () => {
    if (state.edited && !state.sent) {
        const confirmed = await confirmDialog({
            title: "Log out?",
            message: "Unsaved edits will be lost.",
            confirmLabel: "Log out",
        });
        if (!confirmed) return;
    }
    state.edited = false;
    await api("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    location.replace("/login");
});
window.addEventListener("beforeunload", (event) => {
    if (state.edited && !state.sent) event.preventDefault();
});
