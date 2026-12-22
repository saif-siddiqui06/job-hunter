// History view + Kanban Tracker Board + Follow-up due filter + CRM details.
import { $, api, confirmDialog, el, formatTime, timeAgo, toast } from "./util.js";

const SOURCE_LABELS = { screenshot: "From a screenshot", clipboard: "From pasted text" };
const STATUS_LABELS = { draft: "Draft", sent: "Sent", failed: "Not sent", sending: "Sending", "follow-up": "Follow-up" };
const STAGES = [
    { id: "applied", label: "Applied" },
    { id: "replied", label: "Replied" },
    { id: "interview", label: "Interview" },
    { id: "offer", label: "Offer" },
    { id: "rejected", label: "Rejected" },
];
const STAGE_LABELS = Object.fromEntries(STAGES.map((s) => [s.id, s.label]));
const REOPENABLE = new Set(["draft", "failed", "follow-up"]);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

let records = [];
let activeRecord = null;
let hooks = { open: () => {}, reuse: () => {}, compose: () => {} };
const changeListeners = new Set();

export const onHistoryChange = (listener) => changeListeners.add(listener);
export const historyRecords = () => records;

const statusOf = (record) => String(record.status || "draft").toLowerCase().replace(/[^a-z-]/g, "");
const whenOf = (record) => record.sent_at || record.updated_at || record.created_at;
const todayIso = () => new Date().toISOString().slice(0, 10);

export function isFollowUpDue(record) {
    if (!record.follow_up_at || statusOf(record) !== "sent") return false;
    if (record.stage && ["replied", "interview", "offer", "rejected"].includes(record.stage)) return false;
    return record.follow_up_at <= todayIso();
}

function renderStats() {
    const count = (status) => records.filter((record) => statusOf(record) === status).length;
    const weekAgo = Date.now() - WEEK_MS;
    const dueCount = records.filter(isFollowUpDue).length;
    $("statSent").textContent = count("sent");
    $("statDraft").textContent = count("draft") + count("follow-up");
    $("statFailed").textContent = count("failed");
    $("statWeek").textContent = records.filter((r) => statusOf(r) === "sent" && new Date(r.sent_at || r.updated_at).getTime() > weekAgo).length;
    const open = dueCount || records.filter((record) => REOPENABLE.has(statusOf(record))).length;
    const badge = $("navHistoryCount");
    badge.hidden = open === 0;
    badge.textContent = open;
    badge.title = dueCount ? `${dueCount} follow-up${dueCount === 1 ? "" : "s"} due` : `${open} unsent`;
}

function matches(record) {
    const filter = document.querySelector('input[name="historyFilter"]:checked').value;
    const status = statusOf(record);
    if (filter === "due" && !isFollowUpDue(record)) return false;
    if (filter === "draft" && !(status === "draft" || status === "follow-up")) return false;
    if (filter !== "all" && filter !== "draft" && filter !== "due" && status !== filter) return false;
    const query = $("historySearch").value.trim().toLowerCase();
    if (!query) return true;
    return [record.recipient, record.company, record.role, record.subject, record.notes, record.stage]
        .some((value) => (value || "").toLowerCase().includes(query));
}

function renderRow(record) {
    const status = statusOf(record);
    const initial = (record.company || record.recipient || "?").trim().charAt(0) || "?";
    const meta = [record.recipient || "No recipient yet", record.company, record.role].filter(Boolean).join(" · ");
    const when = whenOf(record);
    const dueTag = isFollowUpDue(record) ? el("span", { className: "tag warn", text: "Follow up due" }) : null;
    const stageTag = record.stage && STAGE_LABELS[record.stage]
        ? el("span", { className: "tag", text: STAGE_LABELS[record.stage] })
        : null;
    const modeTag = record.generation_mode === "ai"
        ? el("span", { className: "tag ai-tag", text: "AI" })
        : record.generation_mode === "template"
            ? el("span", { className: "tag warn", text: "Template" })
            : null;
    return el(
        "button",
        { type: "button", className: "history-row", onClick: () => openDetail(record), "aria-label": `${STATUS_LABELS[status] || status}: ${record.subject || "no subject"}` },
        el("span", { className: "history-avatar", "aria-hidden": "true", text: initial }),
        el("span", { className: "history-main" }, el("strong", { text: record.subject || "(no subject)" }), el("span", { className: "history-meta", text: meta })),
        el(
            "span",
            { className: "history-side" },
            el("span", { className: "history-pills" }, dueTag, stageTag, modeTag, el("span", { className: `pill ${status}`, text: STATUS_LABELS[status] || status })),
            when ? el("time", { datetime: when, title: formatTime(when), text: timeAgo(when) }) : null,
        ),
    );
}

async function moveStage(record, nextStage) {
    try {
        const data = await api(`/api/update-activity/${encodeURIComponent(record.id)}`, { method: "PATCH", json: { stage: nextStage } });
        records = data.activities || records;
        render();
        toast("success", `Moved to ${STAGE_LABELS[nextStage]}.`);
    } catch (error) {
        toast("error", error.message);
    }
}

function renderBoard(visible) {
    const board = $("historyBoardWrap");
    if (!board) return;
    const tracked = visible.filter((r) => statusOf(r) === "sent" || r.stage);
    board.replaceChildren(
        ...STAGES.map((stage, idx) => {
            const colItems = tracked.filter((r) => (r.stage || "applied") === stage.id);
            return el(
                "div",
                { className: "kanban-col" },
                el("div", { className: "kanban-col-head" }, el("span", { text: stage.label }), el("span", { className: "tag", text: String(colItems.length) })),
                ...(colItems.length
                    ? colItems.map((record) =>
                        el(
                            "div",
                            { className: "kanban-card" },
                            el("strong", { text: record.company || record.role || record.subject || "(untitled)" }),
                            el("small", { text: record.recipient || "" }),
                            isFollowUpDue(record) ? el("span", { className: "tag warn", text: "Follow-up due" }) : null,
                            el(
                                "div",
                                { className: "kanban-card-actions" },
                                idx > 0
                                    ? el("button", { type: "button", className: "chip", text: "‹", title: `Move to ${STAGES[idx - 1].label}`, onClick: () => moveStage(record, STAGES[idx - 1].id) })
                                    : el("span"),
                                el("button", { type: "button", className: "link-btn", text: "View", onClick: () => openDetail(record) }),
                                idx < STAGES.length - 1
                                    ? el("button", { type: "button", className: "chip", text: "›", title: `Move to ${STAGES[idx + 1].label}`, onClick: () => moveStage(record, STAGES[idx + 1].id) })
                                    : el("span"),
                            ),
                        ),
                    )
                    : [el("p", { className: "muted-note", text: "Empty" })]),
            );
        }),
    );
}

function renderEmpty() {
    const filtered = records.length > 0;
    return el(
        "div",
        { className: "empty-state" },
        el("h3", { text: filtered ? "Nothing matches" : "No emails yet" }),
        el("p", { text: filtered ? "Try a different filter or search." : "Emails you write with Compose show up here with their status." }),
        filtered ? null : el("button", { type: "button", className: "btn btn-primary", text: "Write your first email", onClick: () => hooks.compose() }),
    );
}

function render() {
    renderStats();
    const visible = records.filter(matches);
    const modeRadio = document.querySelector('input[name="historyViewMode"]:checked');
    const isBoard = modeRadio && modeRadio.value === "board";
    if ($("historyListWrap")) $("historyListWrap").hidden = isBoard;
    if ($("historyBoardWrap")) $("historyBoardWrap").hidden = !isBoard;
    if (isBoard) renderBoard(visible);
    else $("activityList").replaceChildren(...(visible.length ? visible.map(renderRow) : [renderEmpty()]));
    changeListeners.forEach((listener) => listener(records));
}

async function saveCrmField(changes) {
    if (!activeRecord) return;
    try {
        const data = await api(`/api/update-activity/${encodeURIComponent(activeRecord.id)}`, { method: "PATCH", json: changes });
        records = data.activities || records;
        activeRecord = records.find((r) => r.id === activeRecord.id) || activeRecord;
        render();
        toast("success", "Saved.");
    } catch (error) {
        toast("error", error.message);
    }
}

function openDetail(record) {
    activeRecord = record;
    const status = statusOf(record);
    const dialog = $("historyDialog");
    const pill = $("historyDialogStatus");
    pill.className = `pill ${status}`;
    pill.textContent = STATUS_LABELS[status] || status;
    $("historyDialogTitle").textContent = record.subject || "(no subject)";

    const rows = [
        ["To", record.recipient || "No recipient yet"],
        ["Company", record.company],
        ["Role", record.role],
        ["Source", SOURCE_LABELS[record.source_type]],
        ["Generated by", record.generation_mode === "ai" ? `AI${record.ai_provider ? ` (${record.ai_provider})` : ""}` : (record.generation_mode === "template" ? "Basic template" : null)],
        ["Attachment", record.attachment ? record.attachment.filename : null],
        ["Created", record.created_at ? formatTime(record.created_at) : null],
        ["Sent", record.sent_at ? formatTime(record.sent_at) : null],
    ].filter(([, value]) => value);
    $("historyDialogMeta").replaceChildren(...rows.flatMap(([label, value]) => [el("dt", { text: label }), el("dd", { text: value })]));
    if ($("crmStage")) $("crmStage").value = record.stage || "";
    if ($("crmFollowUp")) $("crmFollowUp").value = record.follow_up_at || "";
    if ($("crmNotes")) $("crmNotes").value = record.notes || "";
    $("historyDialogBody").textContent = record.body || "";
    $("historyDialogError").hidden = !(status === "failed" && record.error);
    $("historyDialogError").textContent = record.error || "";

    const close = () => dialog.close();
    const actions = [];
    if (status !== "sent" && status !== "sending") {
        actions.push(el("button", { type: "button", className: "btn btn-quiet", text: "Delete", onClick: () => { close(); removeRecord(record); } }));
    }
    if (REOPENABLE.has(status)) {
        actions.push(el("button", { type: "button", className: "btn btn-primary", text: "Open in Compose", onClick: () => { close(); hooks.open(record); } }));
    } else if (status === "sent") {
        actions.push(el("button", { type: "button", className: "btn btn-quiet", text: "Reuse as new email", onClick: () => { close(); hooks.reuse(record); } }));
    }
    $("historyDialogActions").replaceChildren(...actions);
    dialog.showModal();
}

async function removeRecord(record) {
    const confirmed = await confirmDialog({
        title: "Delete from history?",
        message: `Remove "${record.subject || "this draft"}" permanently?`,
        confirmLabel: "Delete",
        danger: true,
    });
    if (!confirmed) return;
    try {
        records = (await api(`/api/delete-activity/${encodeURIComponent(record.id)}`, { method: "DELETE" })).activities;
        render();
        toast("info", "Deleted from history.");
    } catch (error) {
        toast("error", error.message);
    }
}

export async function loadHistory() {
    try {
        records = (await api("/api/list-activities")).activities || [];
        render();
    } catch (error) {
        $("activityList").replaceChildren(el("div", { className: "empty-state" }, el("h3", { text: "Couldn't load your history" }), el("p", { text: error.message })));
    }
}

export function initHistory(sharedHooks) {
    hooks = { ...hooks, ...sharedHooks };
    $("refreshActivityBtn").addEventListener("click", loadHistory);
    $("historySearch").addEventListener("input", render);
    document.querySelectorAll('input[name="historyFilter"]').forEach((radio) => radio.addEventListener("change", render));
    document.querySelectorAll('input[name="historyViewMode"]').forEach((radio) => radio.addEventListener("change", render));
    if ($("crmStage")) $("crmStage").addEventListener("change", () => saveCrmField({ stage: $("crmStage").value }));
    if ($("crmFollowUp")) $("crmFollowUp").addEventListener("change", () => saveCrmField({ follow_up_at: $("crmFollowUp").value || null }));
    if ($("crmNotes")) $("crmNotes").addEventListener("change", () => saveCrmField({ notes: $("crmNotes").value }));
    return loadHistory();
}
