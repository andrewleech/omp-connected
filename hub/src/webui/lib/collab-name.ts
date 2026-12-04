// The display name the Collab guest sends as the sender of browser prompts.
// The guest iframe is same-origin, so it reads this key from the dashboard's
// localStorage and falls back to "guest" when it is unset.

export const COLLAB_NAME_KEY = "omp.collab.name";
const MAX_NAME_LENGTH = 64;

/** A trimmed name capped at the host's limit, or null when blank. */
export function normalizeCollabName(raw: string): string | null {
  const name = raw.trim().slice(0, MAX_NAME_LENGTH).trim();
  return name === "" ? null : name;
}

/**
 * The guest writes its "guest" default back to this key after connecting, so
 * a stored "guest" means no name was ever chosen.
 */
export function storedCollabName(
  storage: Pick<Storage, "getItem">,
): string | null {
  try {
    const name = normalizeCollabName(storage.getItem(COLLAB_NAME_KEY) ?? "");
    return name?.toLowerCase() === "guest" ? null : name;
  } catch {
    return null;
  }
}

let pending: Promise<void> | null = null;

/**
 * Resolves once a display name is stored. The prompt cannot be dismissed.
 * Concurrent callers share one dialog.
 */
export function ensureCollabName(
  storage: Pick<Storage, "getItem" | "setItem"> = localStorage,
): Promise<void> {
  if (storedCollabName(storage) !== null) return Promise.resolve();
  pending ??= promptForName(storage).finally(() => {
    pending = null;
  });
  return pending;
}

function promptForName(storage: Pick<Storage, "setItem">): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const dialog = document.createElement("dialog");
  dialog.setAttribute("aria-labelledby", "collab-name-title");
  dialog.style.cssText =
    "background:#131a21;border:1px solid #344453;border-radius:.6rem;color:inherit;max-width:94vw;padding:1rem;width:26rem";
  const form = document.createElement("form");
  form.style.cssText = "display:grid;gap:.6rem";
  const title = document.createElement("h2");
  title.id = "collab-name-title";
  title.textContent = "Your name";
  title.style.cssText = "font-size:1rem;margin:0";
  const note = document.createElement("p");
  note.textContent =
    "Shown to other participants and recorded in the session log with each message you send from this browser.";
  note.style.cssText = "margin:0;font-size:.85rem;color:#9fb0bf";
  const input = document.createElement("input");
  input.type = "text";
  input.maxLength = MAX_NAME_LENGTH;
  input.required = true;
  input.autocomplete = "name";
  input.setAttribute("aria-label", "Your name");
  input.style.cssText =
    "background:#111920;border:1px solid #3c4b59;border-radius:.4rem;color:inherit;font:inherit;padding:.5rem;width:100%;box-sizing:border-box";
  const actions = document.createElement("div");
  actions.style.cssText = "display:flex;gap:.5rem;justify-content:flex-end";
  const save = document.createElement("button");
  save.type = "submit";
  save.textContent = "Save";
  save.style.cssText =
    "background:#1d2a36;border:1px solid #3c4b59;border-radius:.45rem;color:inherit;cursor:pointer;font:inherit;padding:.45rem .8rem";
  actions.append(save);
  form.append(title, note, input, actions);
  dialog.append(form);

  form.onsubmit = (event) => {
    event.preventDefault();
    const name = normalizeCollabName(input.value);
    if (name === null) return;
    if (name.toLowerCase() === "guest") {
      input.setCustomValidity("Choose a name other than guest");
      input.reportValidity();
      return;
    }
    try {
      storage.setItem(COLLAB_NAME_KEY, name);
    } catch {
      // Storage blocked: the guest falls back to "guest".
    }
    dialog.close();
  };
  input.addEventListener("input", () => input.setCustomValidity(""));
  dialog.addEventListener("cancel", (event) => event.preventDefault());
  dialog.addEventListener("close", () => {
    dialog.remove();
    resolve();
  });
  document.body.append(dialog);
  dialog.showModal();
  input.focus();
  return promise;
}
