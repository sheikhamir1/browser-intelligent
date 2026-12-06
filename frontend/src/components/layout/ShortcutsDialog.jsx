/**
 * Keyboard cheat-sheet (F-UX-14) - press `?` anywhere to open it.
 *
 * Lists only shortcuts that are actually wired: `mod+k` (command palette,
 * registered in CommandPalette), `b` and `n` (registered in App), the
 * composer keys, and the document drawer's tab keys. Single-letter
 * hotkeys are disabled while typing in a form field, so `?` never fires when
 * the user is writing a question.
 */
import { Keyboard } from "lucide-react";

import { Kbd } from "@/components/ui/Forms.jsx";
import { Modal } from "@/components/ui/Overlays.jsx";

export const SHORTCUTS = [
  { keys: ["Ctrl", "K"], label: "Open the command palette (search pages and conversations)" },
  { keys: ["?"], label: "Show this keyboard shortcuts dialog" },
  { keys: ["N"], label: "Start a new chat" },
  { keys: ["B"], label: "Toggle the sidebar" },
  { keys: ["Esc"], label: "Close a dialog, drawer, or menu" },
  { keys: ["Enter"], label: "Send the chat message (in the composer)" },
  { keys: ["Shift", "Enter"], label: "New line in the composer" },
  { keys: ["↑", "↓"], label: "Move in the command palette" },
  { keys: ["←", "→"], label: "Switch tabs in the document preview (Chunks / Full text / Ingest details)" },
  { keys: ["Home", "End"], label: "First / last tab in the document preview" },
];

export function ShortcutsDialog({ open, onOpenChange }) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Keyboard shortcuts"
      description="Press ? anywhere to see this list. Single-letter shortcuts do not fire while you are typing."
      size="md"
    >
      <div className="space-y-1" role="table" aria-label="Keyboard shortcuts">
        <div className="flex items-center gap-2 px-1 pb-2 text-[11px] font-semibold tracking-wide text-muted uppercase" role="row">
          <Keyboard className="size-3.5" aria-hidden /> Shortcut
          <span className="ms-auto">What it does</span>
        </div>
        {SHORTCUTS.map((shortcut) => (
          <div
            key={shortcut.label}
            role="row"
            className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg px-1 py-1.5 text-[13px] hover:bg-surface-2"
          >
            <span className="inline-flex min-w-32 items-center gap-1" role="cell">
              {shortcut.keys.map((key) => (
                <Kbd key={key}>{key}</Kbd>
              ))}
            </span>
            <span className="min-w-0 flex-1 text-ink-soft" role="cell">
              {shortcut.label}
            </span>
          </div>
        ))}
        <p className="px-1 pt-2 text-[11.5px] leading-relaxed text-muted">
          On macOS, <Kbd>Ctrl</Kbd> above means <Kbd>⌘</Kbd> (Command). Clicking a citation like [1] in an answer
          highlights its source card; hovering the marker peeks at the passage first.
        </p>
      </div>
    </Modal>
  );
}

export default ShortcutsDialog;
