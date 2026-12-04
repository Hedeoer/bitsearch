export interface ManualCopyRequest {
  label: string;
  value: string;
}

export type CopyTextResult = "copied" | "manual";

type ManualCopyListener = (request: ManualCopyRequest) => void;

const listeners = new Set<ManualCopyListener>();

export function subscribeManualCopy(listener: ManualCopyListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function tryExecCommandCopy(value: string): boolean {
  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";

  const activeElement = document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;

  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
    activeElement?.focus();
  }
}

export async function copyText(
  value: string,
  options?: { label?: string },
): Promise<CopyTextResult> {
  if (
    typeof navigator !== "undefined"
    && navigator.clipboard
    && typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(value);
      return "copied";
    } catch {
      // Fall through to legacy execCommand copy and manual copy modal.
    }
  }

  if (tryExecCommandCopy(value)) {
    return "copied";
  }

  if (listeners.size > 0) {
    const request: ManualCopyRequest = {
      label: options?.label ?? "Value",
      value,
    };
    for (const listener of listeners) {
      listener(request);
    }
    return "manual";
  }

  throw new Error("Clipboard copy is unavailable in this browser context");
}
