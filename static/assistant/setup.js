// Setup banner on Home: stays visible only until Gmail, Profile, and Resume are complete.
import { $ } from "./util.js";
import { currentProfile, onProfileChange } from "./profile.js";
import { gmailStatus, onGmailChange, openGmailDialog } from "./gmail.js";

function render() {
    const profile = currentProfile() || {};
    const steps = {
        setupGmail: Boolean(gmailStatus().connected),
        setupProfile: Boolean(profile.fullName && profile.experience),
        setupResume: Boolean(profile.resume),
    };
    let done = 0;
    for (const [id, complete] of Object.entries(steps)) {
        const node = $(id);
        if (node) node.classList.toggle("done", complete);
        done += complete ? 1 : 0;
    }
    const total = Object.keys(steps).length;
    const card = $("setupCard");
    if (card) card.hidden = done === total;
    if ($("setupCount")) $("setupCount").textContent = `${done} of ${total} done`;
}

export function initSetup() {
    if ($("setupGmailBtn")) $("setupGmailBtn").addEventListener("click", openGmailDialog);
    onProfileChange(render);
    onGmailChange(render);
    render();
}
