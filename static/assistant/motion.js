// Purposeful, lightweight 60fps animation helpers for Apply Rocket.
// Every effect automatically respects prefers-reduced-motion.

const REDUCED = () =>
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Spawns a crisp, short-lived spark/confetti burst around an element (auto-cleans DOM). */
export function burstConfetti(anchor, { count = 18, palette = ["#5b5bf6", "#8b5cf6", "#10b981", "#fbbf24", "#ec4899"] } = {}) {
    if (REDUCED() || !anchor || typeof anchor.getBoundingClientRect !== "function") return;
    const rect = anchor.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const host = document.createElement("div");
    host.className = "fx-burst";
    host.style.left = `${cx}px`;
    host.style.top = `${cy}px`;
    for (let i = 0; i < count; i++) {
        const dot = document.createElement("span");
        const angle = (Math.PI * 2 * i) / count + (Math.random() - 0.5) * 0.45;
        const dist = 38 + Math.random() * 58;
        const dx = Math.cos(angle) * dist;
        const dy = Math.sin(angle) * dist - 16;
        dot.style.setProperty("--dx", `${dx.toFixed(1)}px`);
        dot.style.setProperty("--dy", `${dy.toFixed(1)}px`);
        dot.style.setProperty("--rot", `${Math.round(Math.random() * 360)}deg`);
        dot.style.background = palette[i % palette.length];
        dot.style.width = `${5 + Math.round(Math.random() * 4)}px`;
        dot.style.height = `${5 + Math.round(Math.random() * 4)}px`;
        host.append(dot);
    }
    document.body.append(host);
    setTimeout(() => host.remove(), 820);
}

const activeTypers = new WeakMap();

/** Smoothly reveals text in a textarea or text element over ~400-650 ms (cancels safely on user input). */
export function typeReveal(target, fullText, { durationMs = 520, isTextarea = true, onStep, onDone } = {}) {
    if (!target) return;
    const prev = activeTypers.get(target);
    if (prev) prev.cancel();

    const text = String(fullText || "");
    if (REDUCED() || text.length < 16) {
        if (isTextarea) target.value = text;
        else target.textContent = text;
        if (onStep) onStep();
        if (onDone) onDone();
        return;
    }

    let cancelled = false;
    let rafId = 0;
    const start = performance.now();
    const cancel = () => {
        if (cancelled) return;
        cancelled = true;
        cancelAnimationFrame(rafId);
        target.classList.remove("is-typing");
        activeTypers.delete(target);
    };

    const onUserInput = () => cancel();
    if (isTextarea) target.addEventListener("input", onUserInput, { once: true });
    target.classList.add("is-typing");
    activeTypers.set(target, { cancel });

    const tick = (now) => {
        if (cancelled) return;
        const progress = Math.min(1, (now - start) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 2.2);
        const len = Math.max(1, Math.round(text.length * eased));
        const slice = text.slice(0, len);
        if (isTextarea) target.value = slice;
        else target.textContent = slice;
        if (onStep) onStep();
        if (progress < 1) {
            rafId = requestAnimationFrame(tick);
        } else {
            if (isTextarea) target.removeEventListener("input", onUserInput);
            target.classList.remove("is-typing");
            activeTypers.delete(target);
            if (onDone) onDone();
        }
    };
    rafId = requestAnimationFrame(tick);
}

/** Smooth rolling count-up animation for stat numbers. */
export function animateCounter(node, target) {
    if (!node) return;
    const end = Number(target) || 0;
    const prev = Number(node.dataset.fxVal ?? node.textContent ?? 0) || 0;
    node.dataset.fxVal = String(end);
    if (REDUCED() || prev === end) {
        node.textContent = String(end);
        return;
    }
    const start = performance.now();
    const duration = 380;
    const tick = (now) => {
        const p = Math.min(1, (now - start) / duration);
        const eased = 1 - Math.pow(1 - p, 3);
        node.textContent = String(Math.round(prev + (end - prev) * eased));
        if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
}

/** Attaches cursor-following spotlight glow CSS vars (--mx, --my) to cards. */
export function initSpotlight(selector = ".stat-tile, .action-card, .kanban-card") {
    if (REDUCED()) return;
    document.addEventListener("pointermove", (event) => {
        const card = event.target instanceof Element ? event.target.closest(selector) : null;
        if (!card) return;
        const rect = card.getBoundingClientRect();
        card.style.setProperty("--mx", `${event.clientX - rect.left}px`);
        card.style.setProperty("--my", `${event.clientY - rect.top}px`);
    }, { passive: true });
}

/** Smooth radial theme switch using View Transitions API when supported. */
export function transitionTheme(applyFn, originEl) {
    if (REDUCED() || typeof document.startViewTransition !== "function") {
        applyFn();
        return;
    }
    let x = window.innerWidth / 2;
    let y = window.innerHeight / 2;
    if (originEl && typeof originEl.getBoundingClientRect === "function") {
        const r = originEl.getBoundingClientRect();
        x = r.left + r.width / 2;
        y = r.top + r.height / 2;
    }
    const maxRadius = Math.hypot(Math.max(x, window.innerWidth - x), Math.max(y, window.innerHeight - y));
    const vt = document.startViewTransition(() => applyFn());
    vt.ready.then(() => {
        document.documentElement.animate(
            {
                clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${maxRadius}px at ${x}px ${y}px)`],
            },
            {
                duration: 420,
                easing: "cubic-bezier(0.22, 1, 0.36, 1)",
                pseudoElement: "::view-transition-new(root)",
            },
        );
    }).catch(() => undefined);
}

/** Adds staggered CSS entrance delay variables to direct child nodes. */
export function staggerChildren(container, stepMs = 40, maxCount = 12) {
    if (REDUCED() || !container) return;
    Array.from(container.children).slice(0, maxCount).forEach((child, idx) => {
        child.classList.add("fx-stagger");
        child.style.animationDelay = `${idx * stepMs}ms`;
    });
}
