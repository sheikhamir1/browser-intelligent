/**
 * Central toast helpers (U-UX-11).
 *
 * One place defines how the app talks after an action: severity naming, the
 * Undo affordance, and error surfacing. Mutation hooks call these instead of
 * reaching for sonner directly, so wording/duration/action conventions stay
 * consistent (and a future design pass touches one file).
 */
import { toast } from "sonner";

export function toastSuccess(message, options) {
  return toast.success(message, options);
}

export function toastError(message, options) {
  return toast.error(message, options);
}

export function toastWarning(message, options) {
  return toast.warning(message, options);
}

export function toastInfo(message, options) {
  return toast.info(message, options);
}

/**
 * Success toast with an Undo action. `onUndo` may be async; failures surface
 * as an error toast rather than an unhandled rejection in the click handler.
 */
export function toastWithUndo(message, onUndo, { undoLabel = "Undo" } = {}) {
  return toast.success(message, {
    action: {
      label: undoLabel,
      onClick: () => {
        void (async () => {
          try {
            await onUndo();
          } catch (error) {
            toast.error(`Undo failed: ${error?.message ?? error}`);
          }
        })();
      },
    },
  });
}
