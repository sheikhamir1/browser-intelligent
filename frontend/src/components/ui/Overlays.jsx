/**
 * Overlay primitives (Radix-backed).
 *
 * Radix supplies what is genuinely hard to get right by hand: focus trapping,
 * scroll locking, `Esc`/outside-click semantics, correct dialog vs sheet
 * announcements. We only style the content and keep the API tiny (`Modal`,
 * `Drawer`, `ConfirmDialog`, `Tooltip`, `Menu`).
 */
import { forwardRef, useRef } from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import * as MenuPrimitive from "@radix-ui/react-dropdown-menu";
import { ChevronRight, X } from "lucide-react";

import { cn } from "@/lib/format.js";
import { Button } from "@/components/ui/Button.jsx";

const Overlay = ({ as: Tag = DialogPrimitive.Overlay, className, ...rest }) => (
  <Tag
    className={cn("fixed inset-0 z-40 bg-black/55 backdrop-blur-[2px] animate-[fade_120ms_ease-out]", className)}
    {...rest}
  />
);

/**
 * Explicit focus return for controlled dialogs (U-UX-04).
 *
 * Radix restores focus to its Trigger, but most of our dialogs open from
 * plain buttons/store flags (no Trigger), leaving focus on <body> after
 * close. Capture the focused element when the dialog opens (onOpenAutoFocus
 * fires before Radix moves focus) and restore it on close.
 */
function useReturnFocus() {
  const targetRef = useRef(null);
  return {
    onOpenAutoFocus: () => {
      targetRef.current = document.activeElement;
    },
    onCloseAutoFocus: (event) => {
      event.preventDefault();
      const target = targetRef.current;
      if (target instanceof HTMLElement && document.contains(target)) target.focus();
    },
  };
}

/**
 * Centered dialog. `size` maps to a max-width; content scrolls inside so the
 * header/footer stay reachable on short viewports.
 */
export function Modal({ open, onOpenChange, title, description, footer, children, size = "md", closeLabel = "Close dialog" }) {
  const returnFocus = useReturnFocus();
  const width = { sm: "max-w-md", md: "max-w-2xl", lg: "max-w-4xl", xl: "max-w-6xl" }[size] ?? "max-w-2xl";
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <Overlay />
        <DialogPrimitive.Content
          {...returnFocus}
          className={cn(
            "fixed top-1/2 left-1/2 z-50 flex max-h-[92vh] w-[calc(100vw-2rem)] -translate-x-1/2 -translate-y-1/2",
            "flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-panel",
            "animate-[pop_160ms_ease-out]",
            width,
          )}
        >
          <header className="flex items-start justify-between gap-4 border-b border-line px-4 py-3">
            <div className="min-w-0">
              <DialogPrimitive.Title className="truncate text-[15px] font-semibold tracking-tight">
                {title}
              </DialogPrimitive.Title>
              {description ? (
                <DialogPrimitive.Description className="mt-0.5 text-[12.5px] leading-relaxed text-muted">
                  {description}
                </DialogPrimitive.Description>
              ) : (
                // Radix warns (a11y) when a dialog has no description; an empty
                // element satisfies it without adding visible noise.
                <DialogPrimitive.Description className="sr-only">{title}</DialogPrimitive.Description>
              )}
            </div>
            <DialogPrimitive.Close asChild>
              <button
                type="button"
                aria-label={closeLabel}
                className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-ink"
              >
                <X className="size-4" />
              </button>
            </DialogPrimitive.Close>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
          {footer ? (
            <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2/50 px-4 py-3">
              {footer}
            </footer>
          ) : null}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/** Right-hand sheet: the document preview. Same primitives, different geometry. */
export function Drawer({ open, onOpenChange, title, subtitle, actions, children, width = "w-full sm:w-[560px] lg:w-[660px]" }) {
  const returnFocus = useReturnFocus();
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <Overlay />
        <DialogPrimitive.Content
          {...returnFocus}
          className={cn(
            "fixed inset-y-0 right-0 z-50 flex h-full flex-col border-l border-line bg-surface shadow-panel",
            "animate-[pop_160ms_ease-out]",
            width,
          )}
        >
          <header className="flex items-start gap-3 border-b border-line px-4 py-3">
            <div className="min-w-0 flex-1">
              <DialogPrimitive.Title asChild>
                <h2 className="truncate text-[15px] font-semibold tracking-tight">{title}</h2>
              </DialogPrimitive.Title>
              {subtitle ? <div className="mt-0.5 truncate text-[12.5px] text-muted">{subtitle}</div> : null}
              {subtitle || title ? null : <DialogPrimitive.Description className="sr-only">Panel</DialogPrimitive.Description>}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {actions}
              <DialogPrimitive.Close asChild>
                <button
                  type="button"
                  aria-label="Close panel"
                  className="rounded-lg p-1.5 text-muted transition-colors hover:bg-surface-2 hover:text-ink"
                >
                  <X className="size-4" />
                </button>
              </DialogPrimitive.Close>
            </div>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{children}</div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/**
 * Confirmation for destructive work. `tone="danger"` swaps the confirm button to
 * red and the caller supplies the verb ("Delete 3 documents").
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Confirm",
  cancelLabel = "Cancel",
  tone = "danger",
  busy = false,
  onConfirm,
}) {
  return (
    <Modal
      open={open}
      onOpenChange={busy ? () => {} : onOpenChange}
      title={title}
      description={description}
      size="sm"
      footer={
        <>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
            {cancelLabel}
          </Button>
          <Button variant={tone === "danger" ? "danger" : "primary"} onClick={onConfirm} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {/* The body repeats the count because a user who tabs past the description
          should still see exactly what is about to happen. */}
      <p className="text-[13px] leading-relaxed text-ink-soft">{description}</p>
    </Modal>
  );
}

export const TooltipProvider = TooltipPrimitive.Provider;

/** Hover/focus tooltip. `side` defaults to top because most triggers sit in rows.
 *
 * Props (and ref) are forwarded to the trigger: this component is routinely
 * used as a Radix `asChild` child (e.g. MenuTrigger → Tooltip → button), where
 * Slot passes the parent primitive's handlers/ref *through* this component.
 * Dropping them silently breaks the outer trigger (kebab menus never opened).
 */
export const Tooltip = forwardRef(function Tooltip(
  { content, children, side = "top", align = "center", delay = 250, disabled, ...rest },
  ref,
) {
  if (!content || disabled) return children;
  return (
    <TooltipPrimitive.Root delayDuration={delay}>
      <TooltipPrimitive.Trigger asChild ref={ref} {...rest}>
        {children}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          align={align}
          sideOffset={6}
          className={cn(
            "z-50 max-w-[280px] rounded-lg border border-line bg-surface-3 px-2.5 py-1.5 text-[12px] leading-snug text-ink-soft shadow-panel",
            "animate-[pop_120ms_ease-out]",
          )}
        >
          {content}
          <TooltipPrimitive.Arrow className="fill-[var(--surface-3)]" />
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  );
});

export const Menu = MenuPrimitive.Root;
export const MenuTrigger = MenuPrimitive.Trigger;

/** Styled dropdown used by row action buttons. */
export const MenuContent = forwardRef(function MenuContent({ className, children, align = "end", ...rest }, ref) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Content
        ref={ref}
        align={align}
        sideOffset={6}
        className={cn(
          "z-50 min-w-[190px] overflow-hidden rounded-xl border border-line bg-surface p-1 shadow-panel",
          "animate-[pop_120ms_ease-out]",
          className,
        )}
        {...rest}
      >
        {children}
      </MenuPrimitive.Content>
    </MenuPrimitive.Portal>
  );
});

export function MenuItem({ icon, children, danger, disabled, onSelect, className, ...rest }) {
  return (
    <MenuPrimitive.Item
      disabled={disabled}
      onSelect={onSelect}
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] outline-none select-none",
        "focus:bg-surface-2 data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        danger ? "text-[color:var(--danger)] focus:bg-[color:var(--danger-soft)]" : "text-ink-soft focus:text-ink",
        className,
      )}
      {...rest}
    >
      {icon ? <span className="text-muted">{icon}</span> : null}
      <span className="truncate">{children}</span>
    </MenuPrimitive.Item>
  );
}

export const MenuSeparator = () => <MenuPrimitive.Separator className="my-1 h-px bg-line" />;

/** Submenu pair (e.g. "Copy to collection ▸") matching MenuItem/MenuContent styling. */
export const MenuSub = MenuPrimitive.Sub;

export const MenuSubTrigger = forwardRef(function MenuSubTrigger({ icon, children, className, ...rest }, ref) {
  return (
    <MenuPrimitive.SubTrigger
      ref={ref}
      className={cn(
        "flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] outline-none select-none",
        "focus:bg-surface-2 data-[state=open]:bg-surface-2 text-ink-soft focus:text-ink",
        className,
      )}
      {...rest}
    >
      {icon ? <span className="text-muted">{icon}</span> : null}
      <span className="truncate">{children}</span>
      <ChevronRight className="ms-auto size-3.5 text-muted" aria-hidden />
    </MenuPrimitive.SubTrigger>
  );
});

export const MenuSubContent = forwardRef(function MenuSubContent({ className, ...rest }, ref) {
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.SubContent
        ref={ref}
        sideOffset={4}
        className={cn(
          "z-50 min-w-[170px] overflow-hidden rounded-xl border border-line bg-surface p-1 shadow-panel",
          "animate-[pop_120ms_ease-out]",
          className,
        )}
        {...rest}
      />
    </MenuPrimitive.Portal>
  );
});
export const MenuLabel = ({ children }) => (
  <MenuPrimitive.Label className="px-2 py-1 text-[11px] font-semibold tracking-wide text-muted uppercase">
    {children}
  </MenuPrimitive.Label>
);
