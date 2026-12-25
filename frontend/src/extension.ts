import { STORE_ID } from "./landing/config";

type Runtime = {
  lastError?: unknown;
  sendMessage?: (id: string, message: unknown, reply: (answer?: Record<string, unknown>) => void) => void;
};

/** Send the extension a message. Null when nothing answered: not installed, too old, or not listening. */
function ask(message: object): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const runtime = (globalThis as { chrome?: { runtime?: Runtime } }).chrome?.runtime;
    if (!runtime?.sendMessage) return resolve(null);
    setTimeout(() => resolve(null), 2000);
    try {
      runtime.sendMessage(STORE_ID, message, (answer) => {
        void runtime.lastError; // Read, or Chrome logs it as unhandled.
        resolve(answer ?? null);
      });
    } catch {
      resolve(null);
    }
  });
}

/**
 * Open the extension's panel beside this page. Call it straight from a click:
 * Chrome opens the panel for nothing less.
 */
export const openPanel = async (): Promise<boolean> => (await ask({ type: "open-panel" }))?.opened === true;

/** Hand the panel the session it asked for. False if no panel is waiting for one. */
export const givePanelSession = async (session: object): Promise<boolean> =>
  (await ask({ type: "signed-in", session }))?.signedIn === true;
