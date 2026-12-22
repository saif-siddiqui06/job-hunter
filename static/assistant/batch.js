// Bulk send: AI outreach writer + CSV personalization + streaming send from connected Gmail.
import { $, EMAIL_RE, api, confirmDialog, el, hideNotice, setBusy, showNotice, toast } from "./util.js";
import { burstConfetti, typeReveal } from "./motion.js";
import { currentProfile, onProfileChange } from "./profile.js";
import { openGmailDialog, refreshGmail } from "./gmail.js";

const EMAIL_COLUMNS = ["email", "e-mail"];
const NAME_COLUMNS = ["name", "full_name", "full name", "first_name", "first name"];

const BATCH_PRESETS = {
    cold: {
        role: "Software Engineer",
        purpose: "Introduce my background, highlight my strongest relevant skills from my profile, and ask if they have any suitable openings or time for a quick chat.",
        style: "professional",
        length: "short",
    },
    referral: {
        role: "Backend Developer",
        purpose: "Politely ask for a brief chat or referral advice regarding engineering opportunities on their team, keeping it easy to say yes to.",
        style: "friendly",
        length: "short",
    },
    internship: {
        role: "Software Engineering Intern",
        purpose: "Express enthusiasm for internship opportunities, highlight hands-on projects and core skills from my profile, and share my resume.",
        style: "concise",
        length: "short",
    },
};

let csvFile = null;
let recipients = []; // [{ email, name }]
let hasNameColumn = false;
let uploadFile = null;

function splitCsvLine(line) {
    const cells = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === '"') inQuotes = !inQuotes;
        else if (ch === "," && !inQuotes) {
            cells.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }
    cells.push(current.trim());
    return cells;
}

/** Mirrors the server's CSV reading closely enough to preview recipients and {{name}} tokens. */
function parseRecipients(text) {
    const rows = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim());
    if (!rows.length) {
        hasNameColumn = false;
        return [];
    }
    const header = splitCsvLine(rows[0]).map((cell) => cell.toLowerCase());
    const emailCol = Math.max(0, header.findIndex((cell) => EMAIL_COLUMNS.includes(cell)));
    const nameCol = header.findIndex((cell) => NAME_COLUMNS.includes(cell));
    hasNameColumn = nameCol !== -1;

    const list = [];
    for (const row of rows.slice(1)) {
        const cells = splitCsvLine(row);
        const email = (cells[emailCol] || "").trim();
        if (!email.includes("@")) continue;
        const name = nameCol !== -1 ? (cells[nameCol] || "").trim() : "";
        list.push({ email, name });
    }
    return list;
}

function personalize(template, name) {
    if (!template) return "";
    const full = (name || "").trim();
    const first = full ? full.split(/\s+/)[0] : "";
    return template
        .replaceAll("{{name}}", full || "there")
        .replaceAll("{name}", full || "there")
        .replaceAll("{{first_name}}", first || "there")
        .replaceAll("{first_name}", first || "there");
}

function renderSamplePreview() {
    const box = $("batchSamplePreview");
    if (!box) return;
    const subject = $("subject").value.trim();
    const message = $("message").value.trim();
    const usesToken = /\{\{?(?:name|first_name)\}?\}/.test(subject + message);
    if (!recipients.length || !usesToken || (!subject && !message)) {
        box.hidden = true;
        return;
    }
    const first = recipients[0];
    $("batchSampleSubject").textContent = `To ${first.email}: ${personalize(subject, first.name) || "(no subject)"}`;
    $("batchSampleBody").textContent = personalize(message, first.name);
    box.hidden = false;
}

function renderRecipients() {
    const preview = $("csvPreview");
    const zone = $("csvZone");
    zone.classList.toggle("has-file", Boolean(csvFile));
    $("csvLabel").textContent = csvFile ? csvFile.name : "Drop a CSV or click to choose";
    $("csvHint").textContent = csvFile ? `${recipients.length} recipient${recipients.length === 1 ? "" : "s"} found · click to replace` : 'Needs an "email" column, like: email,name';
    preview.hidden = !csvFile;
    if (!csvFile) {
        renderSamplePreview();
        return;
    }
    const invalid = recipients.filter((r) => !EMAIL_RE.test(r.email)).length;
    preview.replaceChildren(
        el("strong", { text: recipients.length ? `Sending to ${recipients.length} recipient${recipients.length === 1 ? "" : "s"}` : "No email addresses found in this file" }),
        ...recipients.slice(0, 6).map((r) => el("span", { className: "tag", text: r.name ? `${r.name} <${r.email}>` : r.email })),
        recipients.length > 6 ? el("span", { className: "tag", text: `+${recipients.length - 6} more` }) : null,
        hasNameColumn ? el("span", { className: "tag good", text: "name column detected ({{first_name}} ready)" }) : null,
        invalid ? el("span", { className: "tag warn", text: `${invalid} look invalid` }) : null,
    );
    updateSendLabel();
    renderSamplePreview();
}

async function setCsv(file) {
    if (!file) return;
    if (!/\.csv$/i.test(file.name)) {
        showNotice($("result"), "error", "Choose a .csv file.");
        return;
    }
    csvFile = file;
    recipients = parseRecipients(await file.text());
    hideNotice($("result"));
    renderRecipients();
}

function attachChoice() {
    return document.querySelector('input[name="batchAttach"]:checked').value;
}

function renderAttachment() {
    const resume = currentProfile() && currentProfile().resume;
    const profileOption = document.querySelector('input[name="batchAttach"][value="profile"]');
    profileOption.disabled = !resume;
    $("batchProfileResume").textContent = resume ? `(${resume.filename})` : "(none uploaded yet)";
    if (!resume && profileOption.checked) document.querySelector('input[name="batchAttach"][value="none"]').checked = true;
    $("resumeName").textContent = attachChoice() === "upload" && uploadFile ? `Attaching ${uploadFile.name}` : "";
}

function updateSendLabel() {
    $("sendBtn").textContent = recipients.length ? `Send to ${recipients.length} recipient${recipients.length === 1 ? "" : "s"}` : "Send batch";
}

function setProgress(percent, label, count) {
    $("progressWrap").hidden = false;
    $("progressBar").style.width = `${percent}%`;
    if (label) $("progressLabel").textContent = label;
    if (count) $("progressCount").textContent = count;
}

async function readProgress(response) {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let done = null;
    const handle = (event) => {
        if (event.type === "error") throw new Error(event.error || "Something went wrong while sending.");
        if (event.type === "start") setProgress(0, "Preparing emails", `0 / ${event.total}`);
        if (event.type === "progress") setProgress(event.percent, `${event.status === "sent" ? "Sent to" : "Failed:"} ${event.recipient}`, `${event.current} / ${event.total}`);
        if (event.type === "done") done = event;
    };
    for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop();
        lines.filter((line) => line.trim()).forEach((line) => handle(JSON.parse(line)));
    }
    if (buffer.trim()) handle(JSON.parse(buffer));
    return done;
}

async function generateBulkEmail() {
    const notice = $("batchAiNotice");
    const modePill = $("batchAiModePill");
    const button = $("batchAiGenerateBtn");
    hideNotice(notice);

    const role = $("batchAiRole").value.trim();
    const company = $("batchAiCompany").value.trim();
    const purpose = $("batchAiPurpose").value.trim();
    if (!role && !company && !purpose) {
        showNotice(notice, "error", "Enter a target role or briefly describe what you want to say.");
        $("batchAiRole").focus();
        return;
    }

    setBusy(button, true, "Writing with AI");
    try {
        const data = await api("/api/batch/generate", {
            method: "POST",
            json: {
                role,
                company,
                purpose,
                style: $("batchAiStyle").value,
                length: $("batchAiLength").value,
                personalizeName: $("batchAiPersonalize").checked,
                attachResume: attachChoice() !== "none",
            },
        });
        const draft = data.draft;
        $("subject").value = draft.subject || "";
        typeReveal($("message"), draft.body || "", {
            durationMs: 460,
            isTextarea: true,
            onStep: renderSamplePreview,
            onDone: renderSamplePreview,
        });

        if (modePill) {
            modePill.hidden = false;
            modePill.className = draft.mode === "ai" ? "pill ai" : "pill basic";
            modePill.textContent = draft.mode === "ai" ? "AI draft" : "Template";
        }
        if (draft.mode === "template") {
            const msg = (draft.warnings && draft.warnings[0]) || draft.aiError || "AI was unavailable, so a basic template was used.";
            showNotice(notice, "warn", msg, { label: "Retry with AI", onClick: generateBulkEmail });
        } else if (draft.warnings && draft.warnings.length) {
            showNotice(notice, "warn", draft.warnings[0]);
        } else {
            toast("success", "AI bulk email generated. Review below before sending.");
        }
    } catch (error) {
        showNotice(notice, "error", error.message, { label: "Try again", onClick: generateBulkEmail });
    } finally {
        setBusy(button, false);
    }
}

async function sendBatch(event) {
    event.preventDefault();
    const subject = $("subject").value.trim();
    const message = $("message").value.trim();
    const result = $("result");
    hideNotice(result);
    if (!subject || !message) return showNotice(result, "error", "Add a subject and a message (or click Generate with AI).");
    if (!csvFile || !recipients.length) return showNotice(result, "error", "Add a CSV with at least one email address.");
    if (attachChoice() === "upload" && !uploadFile) return showNotice(result, "error", "Choose the file to attach, or pick another attachment option.");

    const status = await refreshGmail();
    if (!status.connected) {
        showNotice(result, "info", "Connect Gmail first, then click Send again.", { label: "Connect Gmail", onClick: openGmailDialog });
        openGmailDialog();
        return;
    }
    const confirmed = await confirmDialog({
        title: `Send to ${recipients.length} recipient${recipients.length === 1 ? "" : "s"}?`,
        message: `Send "${subject}" from ${status.account || "your Gmail"}.`,
        confirmLabel: "Send batch",
    });
    if (!confirmed) return;

    const form = new FormData();
    form.append("auth_method", "connected");
    form.append("subject", subject);
    form.append("message", message);
    form.append("csv", csvFile, csvFile.name);
    if (attachChoice() === "upload") form.append("resume", uploadFile, uploadFile.name);
    if (attachChoice() === "profile") {
        form.append("use_profile_resume", "1");
        const bSel = $("batchResumeSelect");
        if (bSel && !bSel.hidden && bSel.value) form.append("resume_id", bSel.value);
    }

    const button = $("sendBtn");
    setBusy(button, true, "Sending");
    setProgress(0, "Starting", `0 / ${recipients.length}`);
    try {
        const response = await fetch("/send", { method: "POST", body: form, credentials: "same-origin", headers: { "X-Requested-With": "ApplyRocket" } });
        if (!response.ok || !(response.headers.get("content-type") || "").includes("application/x-ndjson")) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data.error || "Something went wrong while sending.");
        }
        const done = await readProgress(response);
        if (done) {
            const failed = done.failed ? `, ${done.failed} failed` : "";
            if (!done.failed && done.count > 0) burstConfetti(button, { count: 24 });
            showNotice(result, done.failed ? "warn" : "success", `Done. ${done.count} of ${done.total} emails sent${failed}.`);
            toast(done.failed ? "info" : "success", `Batch finished: ${done.count} sent${failed}.`);
        }
    } catch (error) {
        showNotice(result, "error", error.message === "Failed to fetch" ? "Connection error. Make sure the app is still running." : error.message);
    } finally {
        setBusy(button, false);
        updateSendLabel();
        setTimeout(() => { $("progressWrap").hidden = true; }, 1500);
    }
}

function insertPlaceholder(token) {
    const field = $("message");
    const start = field.selectionStart ?? field.value.length;
    const end = field.selectionEnd ?? field.value.length;
    field.value = field.value.slice(0, start) + token + field.value.slice(end);
    field.selectionStart = field.selectionEnd = start + token.length;
    field.focus();
    renderSamplePreview();
}

function clearForm() {
    $("emailForm").reset();
    csvFile = null;
    recipients = [];
    hasNameColumn = false;
    uploadFile = null;
    hideNotice($("result"));
    $("progressWrap").hidden = true;
    renderRecipients();
    renderAttachment();
    updateSendLabel();
}

export function initBatch() {
    const zone = $("csvZone");
    const input = $("csvFile");
    zone.addEventListener("click", () => input.click());
    zone.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            input.click();
        }
    });
    zone.addEventListener("dragover", (event) => {
        event.preventDefault();
        zone.classList.add("dragging");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("dragging"));
    zone.addEventListener("drop", (event) => {
        event.preventDefault();
        zone.classList.remove("dragging");
        setCsv(event.dataTransfer.files[0]);
    });
    input.addEventListener("change", () => setCsv(input.files[0]));

    document.querySelectorAll('input[name="batchAttach"]').forEach((radio) => {
        radio.addEventListener("change", () => {
            if (radio.value === "upload" && !uploadFile) $("resumeFile").click();
            renderAttachment();
        });
    });
    $("resumeFile").addEventListener("change", () => {
        uploadFile = $("resumeFile").files[0] || null;
        renderAttachment();
    });

    document.querySelectorAll("[data-batch-preset]").forEach((chip) => {
        chip.addEventListener("click", () => {
            const preset = BATCH_PRESETS[chip.dataset.batchPreset];
            if (!preset) return;
            $("batchAiRole").value = preset.role;
            $("batchAiPurpose").value = preset.purpose;
            $("batchAiStyle").value = preset.style;
            $("batchAiLength").value = preset.length;
            $("batchAiPurpose").focus();
        });
    });

    if ($("batchAiGenerateBtn")) $("batchAiGenerateBtn").addEventListener("click", generateBulkEmail);
    for (const id of ["batchAiRole", "batchAiCompany", "batchAiPurpose"]) {
        if ($(id)) {
            $(id).addEventListener("keydown", (event) => {
                if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                    event.preventDefault();
                    generateBulkEmail();
                }
            });
        }
    }
    $("subject").addEventListener("input", renderSamplePreview);
    $("message").addEventListener("input", renderSamplePreview);
    $("emailForm").addEventListener("submit", sendBatch);
    $("clearBtn").addEventListener("click", clearForm);
    if ($("insertNameBtn")) $("insertNameBtn").addEventListener("click", () => insertPlaceholder("{{name}}"));
    if ($("insertFirstNameBtn")) $("insertFirstNameBtn").addEventListener("click", () => insertPlaceholder("{{first_name}}"));
    onProfileChange(renderAttachment);
    renderAttachment();
}
