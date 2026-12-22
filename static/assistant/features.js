// Feature suite: Job-fit ring, 1-click polish, 3 subject ideas, AI reply, animated follow-up sequences,
// Saved templates library, Multiple resumes picker, and Home 7-day outreach chart.
import { $, api, confirmDialog, el, hideNotice, setBusy, showNotice, toast } from "./util.js";
import { currentProfile, loadProfile, onProfileChange } from "./profile.js";
import { staggerChildren, typeReveal } from "./motion.js";

let composerHooks = {
    applyDraft: () => {},
    getComposeState: () => ({}),
    refreshAiStatus: () => {},
};
let activeSeqStep = 1;
let prevSeqStep = 1;
let seqDraft = null;
let templateTarget = "compose";

// ---- #1 Job-Fit Score Ring ----

export async function runJobFit(text, jobTitle) {
    const card = $("fitCard");
    if (!card) return;
    if (!text && !jobTitle) {
        card.hidden = true;
        return;
    }
    try {
        const data = await api("/api/email-assistant/fit", {
            method: "POST",
            json: { text: text || "", jobTitle: jobTitle || "" },
        });
        const fit = data.fit;
        if (!fit) return;
        const pct = Math.max(0, Math.min(100, Number(fit.score) || 0));
        const ring = $("fitRing");
        const color = pct >= 70 ? "var(--good)" : pct >= 45 ? "var(--accent)" : "var(--warn)";
        ring.style.setProperty("--pct", String(pct));
        ring.style.setProperty("--ring-color", color);
        $("fitScore").textContent = `${pct}%`;
        $("fitTip").textContent = fit.tip || "";
        const tags = [
            ...(fit.matched || []).slice(0, 4).map((m) => el("span", { className: "tag good", text: `✓ ${m}` })),
            ...(fit.missing || []).slice(0, 4).map((m) => el("span", { className: "tag warn", text: `+ ${m}` })),
        ];
        $("fitTags").replaceChildren(...tags);
        card.hidden = false;
    } catch {
        card.hidden = true;
    }
}

// ---- #2 1-Click Polish Chips ----

async function runPolish(action, chip) {
    const subject = $("mailSubject").value.trim();
    const body = $("mailBody").value.trim();
    if (!body) {
        toast("error", "Generate or write an email body first.");
        return;
    }
    if (chip) chip.classList.add("busy");
    document.querySelectorAll(".polish-chip").forEach((b) => { b.disabled = true; });
    try {
        const data = await api("/api/email-assistant/polish", {
            method: "POST",
            json: { subject, body, action },
        });
        composerHooks.applyDraft(data.draft, { keepTo: true });
        composerHooks.refreshAiStatus();
        toast(data.draft.mode === "ai" ? "success" : "info", data.draft.mode === "ai" ? "Email polished." : "Applied basic polish (AI unavailable).");
    } catch (error) {
        toast("error", error.message);
    } finally {
        if (chip) chip.classList.remove("busy");
        document.querySelectorAll(".polish-chip").forEach((b) => { b.disabled = false; });
    }
}

// ---- #3 Subject Line Ideas ----

async function loadSubjectIdeas() {
    const btn = $("subjectIdeasBtn");
    const tray = $("subjectIdeasTray");
    setBusy(btn, true, "Thinking…");
    try {
        const data = await api("/api/email-assistant/subjects", {
            method: "POST",
            json: {
                subject: $("mailSubject").value.trim(),
                body: $("mailBody").value.trim(),
                jobTitle: $("ctxRole") ? $("ctxRole").value.trim() : "",
                companyName: $("ctxCompany") ? $("ctxCompany").value.trim() : "",
            },
        });
        const ideas = data.ideas || [];
        if (!ideas.length) {
            toast("info", "No subject ideas returned.");
            return;
        }
        tray.replaceChildren(
            ...ideas.map((idea) =>
                el(
                    "button",
                    {
                        type: "button",
                        className: "subject-idea-chip",
                        onClick: () => {
                            $("mailSubject").value = idea.text;
                            $("mailSubject").dispatchEvent(new Event("input"));
                            tray.hidden = true;
                            toast("success", "Subject updated.");
                        },
                    },
                    el("em", { text: idea.style }),
                    el("span", { text: idea.text }),
                ),
            ),
        );
        tray.hidden = false;
    } catch (error) {
        toast("error", error.message);
    } finally {
        setBusy(btn, false);
    }
}

// ---- #4 Smart AI Reply Assistant ----

function initReplyDialog() {
    const dialog = $("replyDialog");
    const openBtn = $("openReplyBtn");
    if (!dialog || !openBtn) return;

    openBtn.addEventListener("click", () => {
        hideNotice($("replyNotice"));
        dialog.showModal();
        $("replyInput").focus();
    });

    $("replyInput").addEventListener("keydown", (event) => {
        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            $("replyGenerateBtn").click();
        }
    });

    $("replyGenerateBtn").addEventListener("click", async () => {
        const message = $("replyInput").value.trim();
        const notice = $("replyNotice");
        hideNotice(notice);
        if (message.length < 10) {
            showNotice(notice, "error", "Paste the recruiter's message first.");
            return;
        }
        const btn = $("replyGenerateBtn");
        setBusy(btn, true, "Drafting reply…");
        try {
            const data = await api("/api/email-assistant/reply", {
                method: "POST",
                json: { message, style: $("replyStyle").value },
            });
            dialog.close();
            $("replyInput").value = "";
            composerHooks.applyDraft(data.draft, { openCompose: true, keepTo: true });
            composerHooks.refreshAiStatus();
            toast("success", "Reply drafted. Review details before sending.");
        } catch (error) {
            showNotice(notice, "error", error.message);
        } finally {
            setBusy(btn, false);
        }
    });
}

// ---- #5 Animated Follow-up Sequence Modal ----

async function generateSequenceStep(step) {
    const dir = step >= prevSeqStep ? "slide-forward" : "slide-back";
    prevSeqStep = activeSeqStep;
    activeSeqStep = step;
    document.querySelectorAll("[data-seq-step]").forEach((btn) => {
        const s = Number(btn.dataset.seqStep);
        btn.classList.toggle("active", s === step);
        btn.classList.toggle("completed", s < step);
    });
    if ($("seqLine1")) $("seqLine1").classList.toggle("filled", step >= 2);
    if ($("seqLine2")) $("seqLine2").classList.toggle("filled", step >= 3);
    const card = $("seqPreviewCard");
    const loading = $("seqLoading");
    const useBtn = $("seqUseBtn");
    loading.hidden = false;
    useBtn.disabled = true;
    try {
        const data = await api("/api/generate-follow-up", {
            method: "POST",
            json: {
                subject: $("mailSubject").value.trim(),
                body: $("mailBody").value.trim(),
                recipient: $("mailTo").value.trim(),
                sequenceStep: step,
            },
        });
        seqDraft = data;
        $("seqSubject").textContent = data.subject || "Follow-up";
        card.classList.remove("animate", "slide-forward", "slide-back");
        void card.offsetWidth;
        card.classList.add(dir);
        typeReveal($("seqBody"), data.body || "", { durationMs: 420, isTextarea: false });
        useBtn.disabled = false;
        composerHooks.refreshAiStatus();
    } catch (error) {
        toast("error", error.message);
    } finally {
        loading.hidden = true;
    }
}

export function openFollowupSequence() {
    const dialog = $("followupDialog");
    if (!dialog) return;
    if (!$("mailSubject").value.trim() && !$("mailBody").value.trim()) {
        toast("error", "Write or generate an email first.");
        return;
    }
    dialog.showModal();
    generateSequenceStep(1);
}

// ---- #9 Saved Templates Library ----

async function openTemplates(target = "compose") {
    templateTarget = target;
    const dialog = $("templatesDialog");
    const list = $("templatesList");
    if (!dialog || !list) return;
    list.replaceChildren(el("p", { className: "muted-note", text: "Loading templates…" }));
    dialog.showModal();
    try {
        const data = await api("/api/templates");
        const items = data.templates || [];
        if (!items.length) {
            list.replaceChildren(el("p", { className: "muted-note", text: "No saved templates yet. Click '★ Save template' on any draft to keep it here." }));
            return;
        }
        list.replaceChildren(
            ...items.map((tpl) =>
                el(
                    "div",
                    { className: "template-card" },
                    el(
                        "div",
                        { className: "template-card-copy" },
                        el("strong", { text: tpl.title }),
                        el("small", { text: tpl.subject || "(no subject)" }),
                    ),
                    el(
                        "div",
                        { className: "template-card-actions" },
                        el("button", {
                            type: "button",
                            className: "btn btn-primary",
                            text: "Use",
                            onClick: () => {
                                if (templateTarget === "batch") {
                                    $("subject").value = tpl.subject || "";
                                    $("message").value = tpl.body || "";
                                    $("subject").dispatchEvent(new Event("input"));
                                } else {
                                    composerHooks.applyDraft({ subject: tpl.subject, body: tpl.body, mode: "template", warnings: [] }, { openCompose: true, keepTo: true });
                                }
                                dialog.close();
                                toast("success", `Loaded "${tpl.title}".`);
                            },
                        }),
                        el("button", {
                            type: "button",
                            className: "btn btn-quiet",
                            text: "Delete",
                            onClick: async () => {
                                const ok = await confirmDialog({ title: "Delete template?", message: `Remove "${tpl.title}"?`, confirmLabel: "Delete", danger: true });
                                if (!ok) return;
                                await api(`/api/templates/${encodeURIComponent(tpl.id)}`, { method: "DELETE" });
                                openTemplates(templateTarget);
                            },
                        }),
                    ),
                ),
            ),
        );
        staggerChildren(list, 35);
    } catch (error) {
        list.replaceChildren(el("p", { className: "muted-note", text: error.message }));
    }
}

async function saveTemplate(source = "compose") {
    const subject = source === "batch" ? $("subject").value.trim() : $("mailSubject").value.trim();
    const body = source === "batch" ? $("message").value.trim() : $("mailBody").value.trim();
    if (!subject && !body) {
        toast("error", "Write or generate an email first.");
        return;
    }
    const title = window.prompt("Template name (e.g. Cold Outreach, Referral Ask):", subject.slice(0, 40) || "My Template");
    if (!title || !title.trim()) return;
    try {
        await api("/api/templates", {
            method: "POST",
            json: { title: title.trim(), subject, body, category: source === "batch" ? "outreach" : "application" },
        });
        toast("success", `Saved "${title.trim()}" to Templates.`);
    } catch (error) {
        toast("error", error.message);
    }
}

// ---- #10 Multi-Resume Manager & Selectors ----

export function syncResumeSelectors(profile, jobTitle = "") {
    const resumes = (profile && profile.resumes) || [];
    const populate = (id) => {
        const select = $(id);
        if (!select) return;
        if (resumes.length <= 1) {
            select.hidden = true;
            select.replaceChildren();
            return;
        }
        select.replaceChildren(
            ...resumes.map((r) => el("option", { value: r.id, text: `${r.label}${r.isDefault ? " (default)" : ""}` })),
        );
        // Auto-match label to job title if provided!
        const roleLower = (jobTitle || "").toLowerCase();
        const match = roleLower
            ? resumes.find((r) => r.label.toLowerCase().split(/\s+/).some((w) => w.length >= 3 && roleLower.includes(w)))
            : null;
        if (match) select.value = match.id;
        else {
            const def = resumes.find((r) => r.isDefault);
            if (def) select.value = def.id;
        }
        select.hidden = false;
    };
    populate("composeResumeSelect");
    populate("batchResumeSelect");

    const list = $("resumeList");
    if (!list) return;
    if (!resumes.length) {
        list.replaceChildren();
        return;
    }
    list.replaceChildren(
        ...resumes.map((r) =>
            el(
                "div",
                { className: "resume-item" },
                el(
                    "div",
                    { className: "resume-item-info" },
                    el("strong", { text: r.label }),
                    el("span", { text: `${r.filename} · ${Math.max(1, Math.round(r.size / 1024))} KB` }),
                ),
                el(
                    "div",
                    { className: "resume-item-actions" },
                    r.isDefault
                        ? el("span", { className: "tag good", text: "Default" })
                        : el("button", {
                            type: "button",
                            className: "btn btn-quiet",
                            text: "Set default",
                            onClick: async () => {
                                await api(`/api/profile/resumes/${encodeURIComponent(r.id)}/default`, { method: "POST" });
                                await loadProfile();
                                toast("success", `"${r.label}" set as default.`);
                            },
                        }),
                    el("button", {
                        type: "button",
                        className: "link-btn",
                        text: "Delete",
                        onClick: async () => {
                            await api(`/api/profile/resumes/${encodeURIComponent(r.id)}`, { method: "DELETE" });
                            await loadProfile();
                            toast("info", "Resume removed.");
                        },
                    }),
                ),
            ),
        ),
    );
}

// ---- #8 Home 7-Day Outreach Chart ----

export function renderHomeChart(records) {
    const chart = $("homeChart");
    const pill = $("homeStreakPill");
    if (!chart) return;
    const days = [];
    const now = new Date();
    for (let i = 6; i >= 0; i--) {
        const d = new Date(now);
        d.setDate(now.getDate() - i);
        days.push({
            iso: d.toISOString().slice(0, 10),
            label: d.toLocaleDateString([], { weekday: "short" }),
            count: 0,
        });
    }
    let totalWeek = 0;
    for (const r of records) {
        if (String(r.status || "").toLowerCase() !== "sent") continue;
        const iso = (r.sent_at || r.updated_at || "").slice(0, 10);
        const bucket = days.find((d) => d.iso === iso);
        if (bucket) {
            bucket.count++;
            totalWeek++;
        }
    }
    const max = Math.max(1, ...days.map((d) => d.count));
    chart.replaceChildren(
        ...days.map((d, idx) =>
            el(
                "div",
                { className: "chart-col", title: `${d.iso}: ${d.count} sent` },
                el(
                    "div",
                    { className: "chart-bar-wrap" },
                    el("div", {
                        className: `chart-bar${d.count === 0 ? " empty" : ""}`,
                        style: `height:${d.count === 0 ? 8 : Math.max(18, Math.round((d.count / max) * 100))}%;animation-delay:${idx * 55}ms`,
                    }),
                ),
                el("span", { className: "chart-label", text: d.label }),
            ),
        ),
    );
    if (pill) pill.textContent = `${totalWeek} sent this week`;
}

// ---- Init ----

export function initFeatures(hooks) {
    composerHooks = { ...composerHooks, ...hooks };

    document.querySelectorAll("[data-polish]").forEach((chip) => {
        chip.addEventListener("click", () => runPolish(chip.dataset.polish, chip));
    });
    if ($("fitBoostBtn")) $("fitBoostBtn").addEventListener("click", () => runPolish("boost_fit", $("fitBoostBtn")));
    if ($("subjectIdeasBtn")) $("subjectIdeasBtn").addEventListener("click", loadSubjectIdeas);
    initReplyDialog();

    document.querySelectorAll("[data-seq-step]").forEach((btn) => {
        btn.addEventListener("click", () => generateSequenceStep(Number(btn.dataset.seqStep)));
    });
    if ($("seqRegenBtn")) $("seqRegenBtn").addEventListener("click", () => generateSequenceStep(activeSeqStep));
    if ($("seqUseBtn")) {
        $("seqUseBtn").addEventListener("click", () => {
            if (!seqDraft) return;
            $("followupDialog").close();
            composerHooks.applyDraft({
                subject: seqDraft.subject,
                body: seqDraft.body,
                attachResume: false,
                mode: seqDraft.mode,
                warnings: seqDraft.warnings || [],
                aiErrorCode: seqDraft.aiErrorCode || null,
                aiError: seqDraft.aiError || null,
            }, { keepTo: true });
            toast("success", "Follow-up loaded into composer.");
        });
    }

    if ($("openTemplatesBtn")) $("openTemplatesBtn").addEventListener("click", () => openTemplates("compose"));
    if ($("batchLoadTemplateBtn")) $("batchLoadTemplateBtn").addEventListener("click", () => openTemplates("batch"));
    if ($("saveTemplateBtn")) $("saveTemplateBtn").addEventListener("click", () => saveTemplate("compose"));
    if ($("batchSaveTemplateBtn")) $("batchSaveTemplateBtn").addEventListener("click", () => saveTemplate("batch"));

    if ($("addNamedResumeBtn")) {
        $("addNamedResumeBtn").addEventListener("click", () => $("namedResumeInput").click());
    }
    if ($("namedResumeInput")) {
        $("namedResumeInput").addEventListener("change", async () => {
            const file = $("namedResumeInput").files[0];
            $("namedResumeInput").value = "";
            if (!file) return;
            const form = new FormData();
            form.append("resume", file, file.name);
            form.append("label", $("namedResumeLabel").value.trim());
            try {
                await api("/api/profile/resumes", { method: "POST", form });
                $("namedResumeLabel").value = "";
                await loadProfile();
                toast("success", `Added resume: ${file.name}`);
            } catch (error) {
                toast("error", error.message);
            }
        });
    }

    onProfileChange((p) => syncResumeSelectors(p, $("ctxRole") ? $("ctxRole").value : ""));
    syncResumeSelectors(currentProfile());
}
