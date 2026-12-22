// Apply Rocket: app shell + the compose flow (source -> details -> email -> confirmed send).
import { $, api, confirmDialog, hideNotice, newRequestKey, setBusy, showNotice, toast } from "./util.js";
import { currentView, go, initShell, onViewChange } from "./shell.js";
import { currentProfile, initProfile, saveProfileFields } from "./profile.js";
import { initGmail } from "./gmail.js";
import { getInput, getPreviewUrl, initInput, resetInput } from "./input.js";
import { clearReview, collectDetails, detailsProblem, initReview, renderContext, renderSavedDetails } from "./review.js";
import { initComposer, resetComposer, setMailState, setRewriting, showDraft, syncToneControls } from "./composer.js";
import { initHistory, loadHistory } from "./history.js";
import { initBatch } from "./batch.js";
import { initSetup } from "./setup.js";

const STEPS = ["input", "review", "compose"];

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

function updateStepper() {
    document.querySelectorAll(".stepper li").forEach((item) => {
        const step = item.dataset.step;
        const index = STEPS.indexOf(step);
        item.classList.toggle("active", step === state.step);
        item.classList.toggle("done", index < STEPS.indexOf(state.step));
        const button = item.querySelector(".step-btn");
        if (!button) return;
        if (step === "input") button.disabled = false;
        else if (step === "review") button.disabled = !state.context;
        else if (step === "compose") button.disabled = !state.hasDraft;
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

function renderAiStatus(data) {
    const pill = $("aiStatusPill");
    const label = $("aiStatusText");
    if (!pill || !label) return;
    let cls = "unknown";
    let text = "AI status";
    if (!data || !data.configured || data.status === "not_configured") {
        cls = "warn";
        text = "AI not configured";
    } else if (data.status === "ok" || data.status === "configured") {
        cls = "ok";
        text = data.activeModel ? `AI ready · ${data.activeModel}` : "AI ready";
    } else if (data.code === "api_key_invalid") {
        cls = "error";
        text = "AI key issue";
    } else if (data.code === "quota_exceeded") {
        cls = "warn";
        text = "AI quota reached";
    } else if (data.status === "error") {
        cls = "error";
        text = "AI unavailable";
    }
    pill.className = `ai-status-pill ${cls}`;
    label.textContent = text;
    pill.title = data && data.message ? `${data.message} (click to re-check)` : "Click to test Gemini API connection";
}

async function refreshAiStatus({ probe = false, force = false, notify = false } = {}) {
    const pill = $("aiStatusPill");
    const label = $("aiStatusText");
    if (probe && pill && label) {
        pill.disabled = true;
        label.textContent = "Checking AI…";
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

function renderSourcePeek(label) {
    const url = getPreviewUrl();
    const text = getInput().text.trim().replace(/\s+/g, " ");
    $("sourcePeekImage").hidden = !url;
    if (url) $("sourcePeekImage").src = url;
    $("sourcePeekText").textContent = label || (url ? `Screenshot${text ? " + your note" : ""}` : text.slice(0, 120));
}

async function analyze() {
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
    setBusy(button, true, input.file ? "Reading screenshot" : "Analyzing");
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
        if (input.file && text) $("ctxNote").value = text.slice(0, 1000);
        renderSourcePeek();
        goTo("review");
        refreshAiStatus();
        const firstGap = document.querySelector("#reviewCard .needs-attention");
        (firstGap || $("generateBtn")).focus({ preventScroll: true });
    } catch (error) {
        showNotice(notice, "error", error.message, retryable(error) ? { label: "Try again", onClick: analyze } : undefined);
    } finally {
        setBusy(button, false);
        $("inputCard").removeAttribute("aria-busy");
    }
}

async function generate({ regenerate = false, allowTemplateOverwrite = false } = {}) {
    const notice = regenerate ? $("composeNotice") : $("reviewNotice");
    hideNotice($("reviewNotice"));
    hideNotice($("composeNotice"));
    const details = collectDetails();
    const problem = detailsProblem(details);
    if (problem) {
        showNotice($("reviewNotice"), "error", problem.message);
        problem.field.focus();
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
    setBusy(button, true, regenerate ? "Rewriting" : "Writing your email");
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
        // Protect an existing AI draft from being silently overwritten by a template during an AI outage.
        if (regenerate && !allowTemplateOverwrite && hadAiDraft && data.draft.mode === "template") {
            const reason = data.draft.aiError || (data.draft.warnings && data.draft.warnings[0]) || "AI generation is temporarily unavailable.";
            showNotice(
                $("composeNotice"),
                "warn",
                `Kept your previous AI draft. ${reason}`,
                { label: "Use template anyway", onClick: () => {
                    state.historyId = data.historyId;
                    state.hasDraft = true;
                    state.lastDraftMode = "template";
                    showDraft(data.draft, { to: details.recipientEmail, regenerate: true });
                    updateStepper();
                    loadHistory();
                } },
            );
            return;
        }
        state.historyId = data.historyId;
        state.hasDraft = true;
        state.lastDraftMode = data.draft.mode || null;
        if (!state.sendKey) state.sendKey = newRequestKey();
        showDraft(data.draft, { to: details.recipientEmail, regenerate });
        syncToneControls();
        goTo("compose");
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
    clearReview();
    resetComposer();
    goTo("input");
    go("compose");
    $("pasteInput").focus();
}

/** Pasted images go to Compose when pasted in the source box, or anywhere non-editable on step 1. */
function acceptsPastedImage(event) {
    if (currentView() !== "compose") return false;
    const target = event.target instanceof Element ? event.target : null;
    if (target && $("inputCard").contains(target)) return true;
    const editable = target && target.closest("input, textarea, select, [contenteditable]");
    return state.step === "input" && !editable;
}

initShell();
initComposer(state, { generate, newEmail, refreshAiStatus });
initInput({ onAnalyze: analyze, acceptsPastedImage });
initReview();
initProfile();
initGmail();
initHistory({
    open: (record) => loadRecord(record, { reuse: false }),
    reuse: (record) => loadRecord(record, { reuse: true }),
    compose: newEmail,
});
initBatch();
initSetup();
updateStepper();
refreshAiStatus();

document.querySelectorAll("[data-go-step]").forEach((button) => {
    button.addEventListener("click", () => {
        const target = button.dataset.goStep;
        if (target === "input") {
            goTo("input");
            $("pasteInput").focus();
        } else if (target === "review" && state.context) {
            goTo("review");
        } else if (target === "compose" && state.hasDraft) {
            goTo("compose");
        }
    });
});

if ($("aiStatusPill")) {
    $("aiStatusPill").addEventListener("click", () => refreshAiStatus({ probe: true, force: true, notify: true }));
}

$("newEmailBtn").addEventListener("click", newEmail);
$("generateBtn").addEventListener("click", () => generate());
$("sourcePeek").addEventListener("click", () => {
    goTo("input");
    $("pasteInput").focus();
});
$("reviewCard").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        generate();
    }
});
onViewChange((view) => {
    if (view === "history") loadHistory();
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
