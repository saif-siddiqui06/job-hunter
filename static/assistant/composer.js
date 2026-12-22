// Email pane: editable preview, attachment, rewrite, save, copy and the explicit Send.
import { $, EMAIL_RE, api, confirmDialog, el, formatTime, hideNotice, newRequestKey, renderNotices, setBusy, showNotice, toast } from "./util.js";
import { burstConfetti, typeReveal } from "./motion.js";
import { currentProfile, hasResume, onProfileChange, uploadResume } from "./profile.js";
import { gmailStatus, methodLabel, onGmailChange, openGmailDialog, refreshGmail } from "./gmail.js";
import { collectDetails } from "./review.js";
import { loadHistory } from "./history.js";
import { go } from "./shell.js";

let state;
let hooks;

const notice = () => $("composeNotice");

export function setMailState(mode) {
    $("mailEmpty").hidden = mode !== "empty";
    $("mailSkeleton").hidden = mode !== "loading";
    $("mailForm").hidden = mode !== "ready";
}

export function setRewriting(busy) {
    const wrap = $("mailBodyWrap");
    const overlay = $("mailRewriteOverlay");
    if (wrap) wrap.classList.toggle("is-rewriting", busy);
    if (overlay) overlay.hidden = !busy;
    if ($("retryAiBtn")) $("retryAiBtn").disabled = busy;
    if ($("quickStyle")) $("quickStyle").disabled = busy;
    if ($("quickLength")) $("quickLength").disabled = busy;
}

function updateCounts() {
    const counts = $("mailCounts");
    if (!counts) return;
    const text = ($("mailBody").value || "").trim();
    const words = text ? text.split(/\s+/).filter(Boolean).length : 0;
    const chars = ($("mailBody").value || "").length;
    counts.textContent = `${words} word${words === 1 ? "" : "s"} · ${chars.toLocaleString()} char${chars === 1 ? "" : "s"}`;
}

export function syncToneControls() {
    const style = document.querySelector('input[name="style"]:checked');
    const length = document.querySelector('input[name="length"]:checked');
    if ($("quickStyle") && style) $("quickStyle").value = style.value;
    if ($("quickLength") && length) $("quickLength").value = length.value;
}

function setModeIndicator(draft) {
    const pill = $("mailModePill");
    const banner = $("aiFallbackBanner");
    if (pill) {
        if (draft && draft.mode === "ai") {
            pill.hidden = false;
            pill.className = "pill ai";
            pill.textContent = "AI draft";
        } else if (draft && draft.mode === "template") {
            pill.hidden = false;
            pill.className = "pill basic";
            pill.textContent = "Template";
        } else {
            pill.hidden = true;
        }
    }
    if (banner) {
        const isTemplate = Boolean(draft && draft.mode === "template");
        banner.hidden = !isTemplate;
        if (isTemplate) {
            const titles = {
                api_key_invalid: "Gemini API key issue — template used",
                quota_exceeded: "Gemini quota reached — template used",
                not_configured: "AI not configured — template used",
                model_unavailable: "Gemini model unavailable — template used",
                timeout: "AI timed out — template used",
            };
            $("aiFallbackTitle").textContent = titles[draft.aiErrorCode] || "Basic template used";
            const fallbackMsg = (draft.warnings && draft.warnings[0]) || draft.aiError || "AI generation was unavailable, so a basic template was used.";
            $("aiFallbackText").textContent = fallbackMsg;
        }
    }
}

function setStatusPill(status) {
    const pill = $("mailStatus");
    pill.hidden = !status;
    if (!status) return;
    pill.className = `pill ${status}`;
    pill.textContent = { draft: "Draft", queued: "Queued", sent: "Sent", failed: "Not sent" }[status] || status;
}

function renderFrom() {
    const status = gmailStatus();
    const from = $("mailFrom");
    if (status.connected) {
        from.replaceChildren(el("strong", { text: status.account || "Your Gmail" }), ` · ${methodLabel(status.method)}`);
    } else {
        from.replaceChildren(
            el("button", { type: "button", className: "link-btn", text: "Connect Gmail to send", onClick: openGmailDialog }),
        );
    }
}

function renderAttachment() {
    const resume = currentProfile() && currentProfile().resume;
    const box = $("attachResume");
    if (!resume) box.checked = false;
    box.disabled = !resume || state.sent;
    $("attachmentName").textContent = resume ? (box.checked ? resume.filename : `Attach ${resume.filename}`) : "No resume on file";
    $("changeResumeBtn").textContent = resume ? "Change" : "Upload resume";
}

function autoGrow() {
    const body = $("mailBody");
    body.style.height = "auto";
    body.style.height = `${Math.min(Math.max(body.scrollHeight + 2, 320), 1000)}px`;
}

function setSent(sent) {
    state.sent = sent;
    for (const id of ["mailTo", "mailSubject", "mailBody"]) $(id).readOnly = sent;
    for (const id of ["regenerateBtn", "saveDraftBtn", "changeResumeBtn", "retryAiBtn", "quickStyle", "quickLength"]) {
        if ($(id)) $(id).disabled = sent;
    }
    const button = $("sendMailBtn");
    button.disabled = sent;
    button.classList.toggle("sent", sent);
    if (sent) button.textContent = "Sent";
    else if (!button.getAttribute("aria-busy")) button.replaceChildren(...sendLabel());
    renderAttachment();
}

let sendContent = [];
const sendLabel = () => sendContent.map((node) => node.cloneNode(true));

/** Puts a generated (or reopened) draft into the composer. */
export function showDraft(draft, { to = "", regenerate = false, status = "draft", animate = true } = {}) {
    if (!regenerate || !$("mailTo").value.trim()) $("mailTo").value = to || "";
    $("mailSubject").value = draft.subject || "";
    const bodyEl = $("mailBody");
    const targetBody = draft.body || "";
    if (!state.attachTouched) $("attachResume").checked = Boolean(draft.attachResume) && hasResume();
    const isTemplate = draft.mode === "template";
    const warnings = isTemplate ? (draft.warnings || []).slice(1) : (draft.warnings || []);
    setModeIndicator(draft);
    renderNotices($("draftWarnings"), warnings, "warn");
    state.edited = false;
    hideNotice(notice());
    setMailState("ready");
    setStatusPill(status);
    setSent(false);
    renderFrom();
    updateCounts();
    syncToneControls();
    if (animate && status === "draft" && targetBody) {
        typeReveal(bodyEl, targetBody, {
            durationMs: 480,
            isTextarea: true,
            onStep: () => {
                autoGrow();
                updateCounts();
            },
            onDone: () => {
                autoGrow();
                updateCounts();
            },
        });
    } else {
        bodyEl.value = targetBody;
        requestAnimationFrame(autoGrow);
    }
}

export function resetComposer() {
    for (const id of ["mailTo", "mailSubject", "mailBody"]) $(id).value = "";
    $("attachResume").checked = false;
    setModeIndicator(null);
    setRewriting(false);
    updateCounts();
    renderNotices($("draftWarnings"), []);
    hideNotice(notice());
    setStatusPill(null);
    setMailState("empty");
    setSent(false);
}

function sendProblem(to, subject, body) {
    if (!to) return { field: "mailTo", message: "No recipient email found. Who should this email be sent to?" };
    if (!EMAIL_RE.test(to)) return { field: "mailTo", message: "The recipient email address isn't valid. Enter a single address like name@company.com." };
    if (!subject) return { field: "mailSubject", message: "Add a subject before sending." };
    if (!body) return { field: "mailBody", message: "The email body is empty." };
    if ($("attachResume").checked && !hasResume()) return { field: "attachResume", message: "Your resume isn't on file. Upload it or untick the attachment." };
    return null;
}

function actionFor(code) {
    if (code === "gmail_not_connected" || code === "gmail_auth") return { label: "Connect Gmail", onClick: openGmailDialog };
    if (code === "resume_missing") return { label: "Upload resume", onClick: () => $("composeResumeInput").click() };
    return undefined;
}

async function send() {
    if (state.sending || state.sent) return;
    const to = $("mailTo").value.trim();
    const subject = $("mailSubject").value.trim();
    const body = $("mailBody").value.trim();
    const problem = sendProblem(to, subject, body);
    if (problem) {
        showNotice(notice(), "error", problem.message);
        $(problem.field).focus();
        return;
    }

    const button = $("sendMailBtn");
    state.sending = true;
    button.classList.add("launching");
    setTimeout(() => button.classList.remove("launching"), 560);
    setBusy(button, true, "Sending");
    $("regenerateBtn").disabled = true;
    $("saveDraftBtn").disabled = true;
    hideNotice(notice());
    try {
        const status = await refreshGmail();
        if (!status.connected) {
            showNotice(notice(), "info", "Connect Gmail first. Your email stays right here; click Send again once you're connected.", { label: "Connect Gmail", onClick: openGmailDialog });
            openGmailDialog();
            return;
        }
        if (!state.sendKey) state.sendKey = newRequestKey();
        const details = collectDetails();
        const resumeSelect = $("composeResumeSelect");
        const resumeId = resumeSelect && !resumeSelect.hidden ? resumeSelect.value : null;
        const followUpDays = Number($("followUpDays") ? $("followUpDays").value : 0) || 0;
        const data = await api("/api/email-assistant/send", {
            method: "POST",
            headers: { "Idempotency-Key": state.sendKey },
            json: {
                to,
                subject,
                body,
                attachResume: $("attachResume").checked,
                resumeId,
                followUpDays,
                historyId: state.historyId,
                companyName: details.companyName,
                jobTitle: details.jobTitle,
                sourceType: details.sourceType,
            },
        });
        state.historyId = data.historyId;
        setBusy(button, false);
        setSent(true);
        setStatusPill("sent");
        burstConfetti(button, { count: 22 });
        const when = data.sentAt ? ` at ${formatTime(data.sentAt)}` : "";
        const message = data.alreadySent ? `This email was already sent${when}, so it wasn't sent again.` : `Email sent to ${to}${when}.`;
        showNotice(notice(), "success", message, { label: "Write another", onClick: hooks.newEmail });
        toast("success", data.alreadySent ? "Already sent earlier. Not sent twice." : `Sent to ${to}`);
    } catch (error) {
        if (error.data && error.data.historyId) state.historyId = error.data.historyId;
        if (error.status >= 500 || error.status === 0) setStatusPill("failed");
        const keep = /draft/i.test(error.message) ? "" : " Your email is still here.";
        showNotice(notice(), "error", `${error.message}${keep}`, actionFor(error.code));
    } finally {
        state.sending = false;
        if (!state.sent) {
            setBusy(button, false);
            button.replaceChildren(...sendLabel());
            $("regenerateBtn").disabled = false;
            $("saveDraftBtn").disabled = false;
        }
        loadHistory();
    }
}

async function saveDraft() {
    const payload = {
        recipient: $("mailTo").value.trim(),
        subject: $("mailSubject").value.trim(),
        body: $("mailBody").value.trim(),
        attachResume: $("attachResume").checked,
    };
    if (!payload.subject || !payload.body) {
        showNotice(notice(), "error", "Add a subject and message before saving.");
        return;
    }
    const button = $("saveDraftBtn");
    setBusy(button, true, "Saving");
    try {
        if (state.historyId) {
            await api(`/api/update-activity/${encodeURIComponent(state.historyId)}`, { method: "PATCH", json: payload });
        } else {
            if (!payload.recipient) throw new Error("Add a recipient before saving this draft.");
            const data = await api("/api/log-activity", { method: "POST", json: { ...payload, status: "draft" } });
            state.historyId = data.activity.id;
        }
        state.edited = false;
        toast("success", "Draft saved to History.");
        loadHistory();
    } catch (error) {
        showNotice(notice(), "error", error.message);
    } finally {
        setBusy(button, false);
    }
}

function nextBestSendSlot() {
    const slot = new Date();
    const isWeekday = (d) => d.getDay() !== 0 && d.getDay() !== 6;
    if (!isWeekday(slot) || slot.getHours() > 9 || (slot.getHours() === 9 && slot.getMinutes() >= 30)) {
        slot.setDate(slot.getDate() + 1);
    }
    while (!isWeekday(slot)) slot.setDate(slot.getDate() + 1);
    slot.setHours(9, 30, 0, 0);
    return slot;
}

async function queueForMorning() {
    const payload = {
        recipient: $("mailTo").value.trim(),
        subject: $("mailSubject").value.trim(),
        body: $("mailBody").value.trim(),
        attachResume: $("attachResume").checked,
    };
    if (!payload.recipient || !EMAIL_RE.test(payload.recipient)) {
        showNotice(notice(), "error", "Add a valid recipient email before queueing.");
        $("mailTo").focus();
        return;
    }
    if (!payload.subject || !payload.body) {
        showNotice(notice(), "error", "Add a subject and message before queueing.");
        return;
    }
    const slot = nextBestSendSlot();
    const isoLocal = `${slot.getFullYear()}-${String(slot.getMonth() + 1).padStart(2, "0")}-${String(slot.getDate()).padStart(2, "0")}T09:30`;
    const label = slot.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const button = $("queueDraftBtn");
    setBusy(button, true, "Queueing…");
    try {
        if (state.historyId) {
            await api(`/api/update-activity/${encodeURIComponent(state.historyId)}`, {
                method: "PATCH",
                json: { ...payload, status: "queued", scheduled_for: isoLocal },
            });
        } else {
            const data = await api("/api/log-activity", {
                method: "POST",
                json: { ...payload, status: "queued", scheduled_for: isoLocal },
            });
            state.historyId = data.activity.id;
        }
        state.edited = false;
        setStatusPill("queued");
        toast("success", `Queued for morning send (${label}).`);
        showNotice(notice(), "info", `Queued for ${label}. Find it anytime under History → Queued.`);
        loadHistory();
    } catch (error) {
        showNotice(notice(), "error", error.message);
    } finally {
        setBusy(button, false);
    }
}

async function copyEmail() {
    const text = `Subject: ${$("mailSubject").value.trim()}\n\n${$("mailBody").value.trim()}`;
    try {
        await navigator.clipboard.writeText(text);
        toast("success", "Copied subject and message.");
    } catch {
        $("mailBody").select();
        toast("info", "Press Ctrl+C to copy the selected message.");
    }
}

async function followUp() {
    const subject = $("mailSubject").value.trim();
    const body = $("mailBody").value.trim();
    const to = $("mailTo").value.trim();
    if (!subject && !body) {
        showNotice(notice(), "error", "Write or generate an email first, then I can draft a follow-up to it.");
        return;
    }
    if (state.edited && !state.sent) {
        const confirmed = await confirmDialog({
            title: "Replace with a follow-up?",
            message: "Unsaved edits to this email will be replaced with the follow-up draft.",
            confirmLabel: "Write follow-up",
        });
        if (!confirmed) return;
    }
    const button = $("followUpBtn");
    setBusy(button, true, "Drafting follow-up");
    try {
        const data = await api("/api/generate-follow-up", { method: "POST", json: { subject, body, recipient: to } });
        state.historyId = null;
        state.hasDraft = true;
        state.lastDraftMode = data.mode || null;
        state.sendKey = newRequestKey();
        state.attachTouched = false;
        showDraft({
            subject: data.subject,
            body: data.body,
            attachResume: false,
            warnings: data.warnings || [],
            mode: data.mode || null,
            aiErrorCode: data.aiErrorCode || null,
            aiError: data.aiError || null,
        }, { to, regenerate: true });
        if (hooks.refreshAiStatus) hooks.refreshAiStatus();
        toast("info", data.mode === "ai" ? "AI follow-up drafted. Review before sending." : "Template follow-up drafted. Review before sending.");
    } catch (error) {
        showNotice(notice(), "error", error.message);
    } finally {
        setBusy(button, false);
    }
}

function useInBatch() {
    $("subject").value = $("mailSubject").value;
    $("message").value = $("mailBody").value;
    go("batch");
    toast("info", "Subject and message copied into Batch send.");
}

export function initComposer(sharedState, sharedHooks) {
    state = sharedState;
    hooks = sharedHooks;
    sendContent = Array.from($("sendMailBtn").childNodes, (node) => node.cloneNode(true));

    for (const id of ["mailSubject", "mailBody"]) $(id).addEventListener("input", () => { state.edited = true; });
    $("mailBody").addEventListener("input", () => {
        autoGrow();
        updateCounts();
    });
    document.querySelectorAll('input[name="style"], input[name="length"]').forEach((radio) => {
        radio.addEventListener("change", syncToneControls);
    });
    if ($("quickStyle")) {
        $("quickStyle").addEventListener("change", () => {
            const target = document.querySelector(`input[name="style"][value="${$("quickStyle").value}"]`);
            if (target) target.checked = true;
        });
    }
    if ($("quickLength")) {
        $("quickLength").addEventListener("change", () => {
            const target = document.querySelector(`input[name="length"][value="${$("quickLength").value}"]`);
            if (target) target.checked = true;
        });
    }
    if ($("retryAiBtn")) {
        $("retryAiBtn").addEventListener("click", () => hooks.generate({ regenerate: true }));
    }
    $("attachResume").addEventListener("change", () => {
        state.attachTouched = true;
        renderAttachment();
    });
    $("changeResumeBtn").addEventListener("click", () => $("composeResumeInput").click());
    $("composeResumeInput").addEventListener("change", async () => {
        const file = $("composeResumeInput").files[0];
        $("composeResumeInput").value = "";
        if (!file) return;
        try {
            await uploadResume(file);
            $("attachResume").checked = true;
            state.attachTouched = true;
            renderAttachment();
            toast("success", `Resume uploaded and attached: ${file.name}`);
        } catch (error) {
            showNotice(notice(), "error", error.message);
        }
    });

    $("sendMailBtn").addEventListener("click", send);
    $("mailForm").addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            if (!state.sending && !state.sent) send();
        }
    });
    if ($("queueDraftBtn")) $("queueDraftBtn").addEventListener("click", queueForMorning);
    $("saveDraftBtn").addEventListener("click", saveDraft);
    $("copyBtn").addEventListener("click", copyEmail);
    $("regenerateBtn").addEventListener("click", () => hooks.generate({ regenerate: true }));
    $("followUpBtn").addEventListener("click", () => {
        if (hooks.openFollowupSequence) hooks.openFollowupSequence();
        else followUp();
    });
    $("useInBatchBtn").addEventListener("click", useInBatch);
    onProfileChange(renderAttachment);
    onGmailChange(renderFrom);
    resetComposer();
}
