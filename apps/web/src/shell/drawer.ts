import { useSyncExternalStore } from "react";

/**
 * The mobile drawer's state lives in the `body.sidebar-open` class. This
 * module owns the drawer logic in one place: a pure Escape key handler, a
 * pure open-state read that never throws without a document, and the
 * `useSyncExternalStore` subscription the toggle uses.
 */

/** The `id` of the drawer `aside`, referenced by the toggle's `aria-controls`. */
export const DRAWER_ID = "sidebar-drawer";

/** The subset of `document.body` the drawer logic needs. */
export interface DrawerBody {
  classList: {
    contains(name: string): boolean;
    remove(name: string): void;
  };
}

/** Reads whether the drawer is open. A missing body reads as closed. */
export function isDrawerOpen(body: DrawerBody | null | undefined): boolean {
  return body?.classList.contains("sidebar-open") ?? false;
}

/** Closes the drawer by removing its open class from the given body. */
export function closeDrawer(body: DrawerBody): void {
  body.classList.remove("sidebar-open");
}

/**
 * Pure key handler for the window-level Escape path. Only `Escape` while
 * the drawer is open closes it; every other input changes nothing.
 */
export function handleDrawerKey(
  event: { key: string },
  body: DrawerBody | null,
): boolean {
  if (event.key !== "Escape" || body === null || !isDrawerOpen(body)) {
    return false;
  }
  closeDrawer(body);
  return true;
}

function subscribe(onChange: () => void): () => void {
  if (typeof document === "undefined") {
    return () => undefined;
  }
  const observer = new MutationObserver(onChange);
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ["class"],
  });
  return () => observer.disconnect();
}

function getSnapshot(): boolean {
  return isDrawerOpen(typeof document === "undefined" ? null : document.body);
}

/**
 * The server snapshot reads the same way as the client snapshot: a server
 * has no document, so the drawer reads as closed there, and a render that
 * finds a document reads the state that document carries.
 */
function getServerSnapshot(): boolean {
  return getSnapshot();
}

/** The drawer's open state, subscribed to over the `body` class. */
export function useDrawerOpen(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
