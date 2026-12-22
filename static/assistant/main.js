// Apply Rocket: Home dashboard, theme toggle, and 2-step Compose flow (Upload & Extract -> Review & Send).
import { $, api, confirmDialog, el, hideNotice, newRequestKey, setBusy, showNotice, timeAgo, toast } from "./util.js";
import { currentView, go, initShell, onViewChange } from "./shell.js";
import { currentProfile, initProfile, onProfileChange, saveProfileFields } from "./profile.js";
import { initGmail } from "./gmail.js";
import { getInput, getPreviewUrl, initInput, resetInput } from "./input.js";
import { clearReview, collectDetails, detailsProblem, initReview, renderContext, renderSavedDetails } from "./review.js";
import { initComposer, resetComposer, setMailState, setRewriting, showDraft, syncToneControls } from "./composer.js";
import { initHistory, isFollowUpDue, loadHistory, onHistoryChange } from "./history.js";
import { initBatch } from "./batch.js";
import { initSetup } from "./setup.js";
import { initFeatures, openFollowupSequence, renderHomeChart, runJobFit, syncResumeSelectors } from "./features.js";
import { animateCounter, initSpotlight, staggerChildren, transitionTheme } from "./motion.js";

const STEPS = ["input", "compose"];
const PROFILE_WEIGHTS = { fullName: 20, experience: 20, resume: 15, skills: 10, headline: 10, email: 5, phone: 5, linkedinUrl: 10, portfolioUrl: 5 };
const STATUS_LABELS = { draft: "Draft", sent: "Sent", failed: "Not sent", sending: "Sending", "follow-up": "Follow-up" };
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
};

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
        // ignore storage errors in private mode
    }
}

function moveNavIndicator() {
    const indicator = $("navIndicator");
    const active = document.querySelector("#mainNav .nav-item.active");
    if (!indicator || !active || window.innerWidth <= 860) {
        if (indicator) indicator.style.opacity = "0";
        return;
    }
    indicator.style.opacity = "1";
    indicator.style.height = `${active.offsetHeight}px`;
    indicator.style.transform = `translateY(${active.offsetTop}px)`;
}

function initTheme() {
    const current = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
    applyTheme(current);
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
        btn.addEventListener("click", () => {
            if (document.documentElement.dataset.theme === btn.dataset.themeChoice) return;
            transitionTheme(() => applyTheme(btn.dataset.themeChoice), btn);
        });
    });
}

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

function goTo(step) {
    state.step = step;
    $("inputCard").hidden = step !== "input";
    $("workspace").hidden = step === "input";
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
const selected = (name) => document.querySelector(`input[name="${name}"]:checked`).value;

function setRadio(name, value) {
    const target = document.querySelector(`input[name="${name}"][value="${value}"]`);
    if (target) target.checked = true;
}

function renderAiStatus(data) {
    const pill = $("aiStatusPill");
    const label = $("aiStatusText");
    const homeCard = $("homeAiCard");
    const homeState = $("homeAiState");
    const homeSub = $("homeAiSub");

    let cls = "unknown";
    let text = "AI status";
    let homeShort = "Checking";
    if (!data || !data.configured || data.status === "not_configured") {
        cls = "warn";
        text = "AI not configured";
        homeShort = "Not set up";
    } else if (data.status === "ok" || data.status === "configured") {
        cls = "ok";
        text = data.activeModel ? `AI ready · ${data.activeModel}` : "AI ready";
        homeShort = "Ready";
    } else if (data.code === "api_key_invalid") {
        cls = "error";
        text = "AI key issue";
        homeShort = "Key issue";
    } else if (data.code === "quota_exceeded") {
        cls = "warn";
        text = "AI quota reached";
        homeShort = "Quota hit";
    } else if (data.status === "error") {
        cls = "error";
        text = "AI unavailable";
        homeShort = "Issue";
    }

    if (pill && label) {
        pill.className = `ai-status-pill ${cls}`;
        label.textContent = text;
        pill.title = data && data.message ? `${data.message} (click to re-check)` : "Click to test Gemini API connection";
    }
    if (homeCard && homeState && homeSub) {
        homeCard.className = `stat-tile stat-tile-btn ${cls}`;
        homeState.textContent = homeShort;
        homeSub.textContent = data && data.activeModel ? data.activeModel : (data && data.message ? data.message.slice(0, 48) : "Tap to verify key");
    }
}

async function refreshAiStatus({ probe = false, force = false, notify = false } = {}) {
    const pill = $("aiStatusPill");
    const label = $("aiStatusText");
    const homeState = $("homeAiState");
    if (probe && pill && label) {
        pill.disabled = true;
        label.textContent = "Checking AI…";
    }
    if (probe && homeState) homeState.textContent = "Checking…";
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

function renderHomeProfile(profile) {
    if (!profile || !$("homeProfileScore")) return;
    let total = 0;
    for (const [key, weight] of Object.entries(PROFILE_WEIGHTS)) {
        const value = key === "resume" ? profile.resume : profile[key];
        if (Array.isArray(value) ? value.length : value) total += weight;
    }
    $("homeProfileScore").textContent = `${total}%`;
    $("homeResumeState").textContent = profile.resume ? `Resume: ${profile.resume.filename}` : "No resume uploaded";
}

function renderHomeHistory(records) {
    const list = $("homeRecentList");
    if (!list) return;
    const statusOf = (r) => String(r.status || "draft").toLowerCase().replace(/[^a-z-]/g, "");
    const sent = records.filter((r) => statusOf(r) === "sent");
    const drafts = records.filter((r) => statusOf(r) === "draft" || statusOf(r) === "follow-up");
    const weekAgo = Date.now() - WEEK_MS;
    const thisWeek = sent.filter((r) => new Date(r.sent_at || r.updated_at).getTime() > weekAgo).length;

    animateCounter($("homeStatSent"), sent.length);
    if ($("homeStatWeek")) $("homeStatWeek").textContent = `${thisWeek} this week`;
    animateCounter($("homeStatDraft"), drafts.length);

    const dueCount = records.filter(isFollowUpDue).length;
    const dueCard = $("homeFollowupCard");
    if (dueCard) {
        dueCard.hidden = dueCount === 0;
        if (dueCount && $("homeFollowupTitle")) {
            $("homeFollowupTitle").textContent = `${dueCount} follow-up${dueCount === 1 ? "" : "s"} due today`;
        }
    }
    const queued = records.filter((r) => statusOf(r) === "queued");
    const qCard = $("homeQueueCard");
    if (qCard) {
        qCard.hidden = queued.length === 0;
        if (queued.length && $("homeQueueTitle")) {
            const firstSlot = queued.map((q) => q.scheduled_for).filter(Boolean).sort()[0];
            $("homeQueueTitle").textContent = `${queued.length} email${queued.length === 1 ? "" : "s"} queued for morning send`;
            $("homeQueueSub").textContent = firstSlot
                ? `Next slot: ${firstSlot.replace("T", " ")} (weekdays 9:30–10:30 AM open best).`
                : "Best recruiter open window: weekdays 9:30–10:30 AM.";
        }
    }
    renderHomeChart(records);

    const recent = records.slice(0, 4);
    if (!recent.length) {
        list.replaceChildren(el("p", { className: "muted-note", text: "No emails yet. Create your first email in Compose or Bulk send." }));
        return;
    }
    list.replaceChildren(
        ...recent.map((record) => {
            const status = statusOf(record);
            const meta = [record.recipient || "No recipient", timeAgo(record.sent_at || record.updated_at || record.created_at)].filter(Boolean).join(" · ");
            const modeTag = record.generation_mode === "ai"
                ? el("span", { className: "tag ai-tag", text: "AI" })
                : record.generation_mode === "template"
                    ? el("span", { className: "tag warn", text: "Template" })
                    : null;
            return el(
                "button",
                {
                    type: "button",
                    className: "home-recent-row",
                    onClick: () => loadRecord(record, { reuse: status === "sent" }),
                },
                el(
                    "span",
                    { className: "home-recent-main" },
                    el("strong", { text: record.subject || "(no subject)" }),
                    el("span", { text: meta }),
                ),
                el(
                    "span",
                    { className: "home-recent-side" },
                    modeTag,
                    el("span", { className: `pill ${status}`, text: STATUS_LABELS[status] || status }),
                ),
            );
        }),
    );
    staggerChildren(list, 40);
}

function renderSourcePeek(label) {
    const url = getPreviewUrl();
    const text = getInput().text.trim().replace(/\s+/g, " ");
    $("sourcePeekImage").hidden = !url;
    if (url) $("sourcePeekImage").src = url;
    $("sourcePeekText").textContent = label || (url ? `Screenshot${text ? " + your note" : ""}` : text.slice(0, 120));
}

/** 2-Step Compose: Step 1 extracts details AND immediately writes the draft into Step 2. */
async function extractAndWrite() {
    const input = getInput();
    const text = input.text.trim();
    const notice = $("inputNotice");
    hideNotice(notice);
    if (!input.file && text.replace(/\s/g, "").length < 10) {
        showNotice(notice, "error", "Paste a message or job post, or add a screenshot first.");
        $("pasteInput").focus();
        return;
    }

    const button = $("analyzeBtn");
    if (button.disabled) return;
    const startStyle = $("startStyle") ? $("startStyle").value : "professional";
    const startLength = $("startLength") ? $("startLength").value : "short";
    const startNote = $("startNote") ? $("startNote").value.trim() : "";

    setBusy(button, true, input.file ? "Reading & writing" : "Extracting & writing");
    $("inputCard").setAttribute("aria-busy", "true");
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
        setRadio("style", startStyle);
        setRadio("length", startLength);
        if (startNote) $("ctxNote").value = startNote;
        else if (input.file && text) $("ctxNote").value = text.slice(0, 1000);
        syncToneControls();
        renderSourcePeek();
        syncResumeSelectors(currentProfile(), data.context.jobTitle || "");
        goTo("compose");

        // Run Job-Fit score in parallel without blocking draft generation!
        runJobFit(data.context.extractedText || text, data.context.jobTitle || "");

        // Automatically draft the email as part of Step 1 -> Step 2!
        await generate({ regenerate: false, quietMissing: true });
    } catch (error) {
        showNotice(notice, "error", error.message, retryable(error) ? { label: "Try again", onClick: extractAndWrite } : undefined);
    } finally {
        setBusy(button, false);
        $("inputCard").removeAttribute("aria-busy");
    }
}

async function generate({ regenerate = false, allowTemplateOverwrite = false, quietMissing = false } = {}) {
    const notice = regenerate ? $("composeNotice") : $("reviewNotice");
    hideNotice($("reviewNotice"));
    hideNotice($("composeNotice"));
    const details = collectDetails();
    const problem = detailsProblem(details);
    if (problem) {
        showNotice($("reviewNotice"), "error", problem.message);
        if (!quietMissing) problem.field.focus();
        setMailState("empty");
        return;
    }
    if (regenerate && state.edited && !allowTemplateOverwrite) {
        const confirmed = await confirmDialog({
            title: "Rewrite this email?",
            message: "Rewriting will replace your unsaved edits to the subject and message.",
            confirmLabel: "Rewrite",
        });
        if (!confirmed) return;
    }

    const button = regenerate ? $("regenerateBtn") : $("generateBtn");
    if (button.disabled) return;
    const firstDraft = $("mailForm").hidden;
    const hadAiDraft = state.hasDraft && state.lastDraftMode === "ai";
    setBusy(button, true, regenerate ? "Rewriting" : "Writing email");
    if (firstDraft) {
        setMailState("loading");
        if (window.innerWidth <= 1100) $("composeCard").scrollIntoView({ behavior: "smooth", block: "start" });
    } else if (regenerate) {
        setRewriting(true);
    }
    try {
        const { saveSenderName, ...payload } = details;
        if (saveSenderName && payload.senderName) {
            const saved = await saveProfileFields({ fullName: payload.senderName }).catch(() => null);
            if (saved) $("nameAsk").hidden = true;
        }
        const data = await api("/api/email-assistant/draft", {
            method: "POST",
            json: { ...payload, style: selected("style"), length: selected("length"), historyId: state.historyId },
        });
        refreshAiStatus();
        if (regenerate && !allowTemplateOverwrite && hadAiDraft && data.draft.mode === "template") {
            const reason = data.draft.aiError || (data.draft.warnings && data.draft.warnings[0]) || "AI generation is temporarily unavailable.";
            showNotice(
                $("composeNotice"),
                "warn",
                `Kept your previous AI draft. ${reason}`,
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
        syncToneControls();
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
            message: "Unsaved edits to your current email will be lost.",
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
    renderSourcePeek(reuse ? `Reusing: ${record.subject || "sent email"}` : `Saved draft: ${record.subject || "untitled"}`);
    const failed = record.status === "failed";
    const warnings = failed && record.error ? [`Last send attempt failed: ${record.error}`] : [];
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
            message: "Unsaved edits to your current email will be discarded.",
            confirmLabel: "Start new",
        });
        if (!confirmed) return;
    }
    startNewDraft();
    resetInput();
    if ($("startNote")) $("startNote").value = "";
    clearReview();
    resetComposer();
    goTo("input");
    go("compose");
    $("pasteInput").focus();
}

function acceptsPastedImage(event) {
    if (currentView() !== "compose") return false;
    const target = event.target instanceof Element ? event.target : null;
    if (target && $("inputCard").contains(target)) return true;
    const editable = target && target.closest("input, textarea, select, [contenteditable]");
    return state.step === "input" && !editable;
}

initTheme();
initShell();
initSpotlight();
requestAnimationFrame(moveNavIndicator);
window.addEventListener("resize", moveNavIndicator);
initComposer(state, { generate, newEmail, refreshAiStatus, openFollowupSequence });
initInput({ onAnalyze: extractAndWrite, acceptsPastedImage });
initReview();
onProfileChange(renderHomeProfile);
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
initFeatures({
    refreshAiStatus,
    getComposeState: () => state,
    applyDraft: (draft, { openCompose = false, keepTo = false } = {}) => {
        state.hasDraft = true;
        state.lastDraftMode = draft.mode || null;
        if (!state.context) state.context = { sourceType: "clipboard" };
        if (!state.sendKey) state.sendKey = newRequestKey();
        showDraft(draft, { to: keepTo ? $("mailTo").value.trim() : "", regenerate: keepTo });
        if (openCompose) {
            goTo("compose");
            go("compose");
        }
        updateStepper();
    },
});
updateStepper();
refreshAiStatus();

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

if ($("aiStatusPill")) {
    $("aiStatusPill").addEventListener("click", () => refreshAiStatus({ probe: true, force: true, notify: true }));
}
if ($("homeAiCard")) {
    $("homeAiCard").addEventListener("click", () => refreshAiStatus({ probe: true, force: true, notify: true }));
}

$("newEmailBtn").addEventListener("click", newEmail);
$("generateBtn").addEventListener("click", () => generate({ regenerate: true }));
$("sourcePeek").addEventListener("click", () => {
    goTo("input");
    $("pasteInput").focus();
});
document.addEventListener("keydown", (event) => {
    // Alt+N starts a new email from anywhere (Ctrl+N is reserved by Chrome for a new window).
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "n") {
        event.preventDefault();
        newEmail();
        return;
    }
    // Ctrl+Enter / Cmd+Enter triggers Send when viewing the ready email composer even outside a field.
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        const anyModalOpen = Boolean(document.querySelector("dialog[open]"));
        if (anyModalOpen) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target && (target.closest("#inputCard") || target.closest("#reviewCard") || target.closest("#mailForm") || target.closest("#view-batch"))) {
            return; // handled by the local container listener
        }
        if (currentView() === "compose" && state.step === "compose" && !$("mailForm").hidden && !state.sending && !state.sent) {
            event.preventDefault();
            $("sendMailBtn").click();
        }
    }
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
api("/api/auth/me").then((data) => { $("accountName").textContent = data.username || ""; }).catch(() => undefined);
$("logoutBtn").addEventListener("click", async () => {
    if (state.edited && !state.sent) {
        const confirmed = await confirmDialog({
            title: "Log out?",
            message: "Unsaved edits to this email will be lost.",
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
