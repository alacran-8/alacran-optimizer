// Glass overlay panel for multi-step flows (confirm -> progress -> result).
// Unlike modal.confirm it stays open while its content changes.
import { h } from "../dom";
import { glass } from "./glass";

export interface Sheet {
  body: HTMLElement;
  /** Replace the content with a short cross-fade. */
  show(...nodes: Node[]): void;
  /** While false, Escape and backdrop clicks do nothing (operation running). */
  setDismissable(v: boolean): void;
  close(): void;
  closed: Promise<void>;
}

export function openSheet(wide = false): Sheet {
  const previous = document.activeElement as HTMLElement | null;
  const body = h("div", "sheet-body");
  const panel = glass(h("div", wide ? "sheet sheet-wide" : "sheet", body));
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.tabIndex = -1;
  const overlay = h("div", "sheet-overlay", panel);
  let dismissable = true;
  let done!: () => void;
  const closed = new Promise<void>((r) => (done = r));

  const onKey = (e: KeyboardEvent) => {
    if (document.querySelector(".modal-overlay")) return; // the dialog on top handles keys
    if (e.key === "Tab") {
      // keep focus inside the sheet
      const items = [
        ...panel.querySelectorAll<HTMLElement>("button, input, select, summary, a[href], [tabindex]"),
      ].filter((x) => x.tabIndex >= 0 && !x.matches(":disabled") && x.checkVisibility());
      const i = items.indexOf(document.activeElement as HTMLElement);
      const edge = e.shiftKey ? i <= 0 : i < 0 || i === items.length - 1;
      if (edge) {
        e.preventDefault();
        items[e.shiftKey ? items.length - 1 : 0]?.focus();
      }
    }
    if (e.key === "Escape" && dismissable) {
      e.preventDefault();
      close();
    }
  };
  function close() {
    document.removeEventListener("keydown", onKey, true);
    overlay.classList.add("leaving");
    window.setTimeout(() => overlay.remove(), 160);
    previous?.focus?.();
    done();
  }
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay && dismissable) close();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);

  return {
    body,
    show(...nodes) {
      body.classList.remove("swap");
      void body.offsetWidth; // restart the animation
      body.classList.add("swap");
      body.replaceChildren(...nodes);
      const title = body.querySelector("h3")?.textContent ?? body.querySelector("input")?.ariaLabel;
      panel.setAttribute("aria-label", title ?? "");
      // Without a main control (progress) the panel itself keeps the focus.
      (body.querySelector<HTMLElement>("[data-autofocus]") ?? panel).focus();
    },
    setDismissable(v) {
      dismissable = v;
    },
    close,
    closed,
  };
}
