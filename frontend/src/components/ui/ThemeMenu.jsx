/**
 * Theme picker.
 *
 * Two shapes of the same registry (`lib/theme.js`):
 *   - `ThemeMenu`    - compact popover for the header, one row per theme with a
 *                      live swatch, so the choice is visual rather than a name;
 *   - `ThemeGrid`    - the Settings card, larger cards with a description.
 *
 * The swatch is rendered from the theme's own tokens by scoping `data-theme` on
 * a nested element. That works because every token block in index.css is a
 * `[data-theme="..."]` selector, so it applies to any subtree, not just <html>.
 * No colour is duplicated in JS.
 */
import { Check, Contrast, Flame, Moon, Sun, Zap } from "lucide-react";

import { cn } from "@/lib/format.js";
import { THEMES } from "@/lib/theme.js";
import { useTheme } from "@/hooks/useTheme.js";
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger, Tooltip } from "@/components/ui/Overlays.jsx";
import { IconButton } from "@/components/ui/Button.jsx";

const ICONS = { sun: Sun, moon: Moon, contrast: Contrast, zap: Zap, flame: Flame };

/** A miniature of the real app: canvas, rail, card, accent pill. */
function ThemeSwatch({ id, className }) {
  return (
    <span
      data-theme={id}
      aria-hidden
      className={cn(
        "relative grid h-7 w-11 shrink-0 grid-cols-[3px_1fr] gap-px overflow-hidden rounded-md border border-line bg-canvas p-1",
        className,
      )}
    >
      <span className="rounded-full bg-surface-2" />
      <span className="flex flex-col gap-px">
        <span className="h-1.5 rounded-sm bg-surface-2" />
        <span className="h-2 rounded-sm bg-surface" />
        <span className="h-1 w-2/3 rounded-full bg-accent" />
      </span>
    </span>
  );
}

/**
 * Header control: one click cycles themes, the menu picks an exact one. Cycling
 * is the common case (light <-> dark), so it stays a single tap.
 */
export function ThemeMenu() {
  const { theme, meta, setTheme, cycle } = useTheme();
  const Current = ICONS[meta.icon] ?? Moon;

  return (
    <div className="flex items-center">
      <Tooltip content={`Theme: ${meta.label} - click to cycle`}>
        <IconButton label={`Theme: ${meta.label}. Click to cycle themes.`} variant="ghost" onClick={cycle}>
          <Current className="size-4" />
        </IconButton>
      </Tooltip>

      <Menu>
        <MenuTrigger asChild>
          <button
            type="button"
            aria-label="Choose a theme"
            className="-ms-1 rounded-md p-1 text-muted transition-colors hover:bg-surface-2 hover:text-ink"
          >
            <span className="block size-1.5 rounded-full bg-current" />
          </button>
        </MenuTrigger>
        <MenuContent className="min-w-[248px]">
          <MenuLabel>Appearance</MenuLabel>
          {THEMES.map((option) => {
            const Icon = ICONS[option.icon] ?? Moon;
            const active = option.id === theme;
            return (
              <MenuItem
                key={option.id}
                onSelect={() => setTheme(option.id)}
                className={cn("gap-2.5", active && "bg-surface-2")}
              >
                <ThemeSwatch id={option.id} />
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <Icon className="size-3.5 shrink-0 text-muted" aria-hidden />
                  <span className="truncate">{option.label}</span>
                </span>
                {active ? <Check className="size-3.5 shrink-0 text-[color:var(--accent)]" aria-hidden /> : null}
              </MenuItem>
            );
          })}
        </MenuContent>
      </Menu>
    </div>
  );
}

/** Settings card body: the same themes as larger, described cards. */
export function ThemeGrid() {
  const { theme, setTheme } = useTheme();

  return (
    // 2 columns, not 3: there are five themes, so a 3-wide grid always leaves a
    // ragged final row. Two columns gives 2+2+1, which at least keeps a consistent
    // card width and pairs with the column the grid sits in.
    <div className="grid gap-2.5 sm:grid-cols-2">
      {THEMES.map((option) => {
        const Icon = ICONS[option.icon] ?? Moon;
        const active = option.id === theme;
        return (
          <button
            key={option.id}
            type="button"
            onClick={() => setTheme(option.id)}
            aria-pressed={active}
            className={cn(
              "group relative flex flex-col gap-2 rounded-xl border p-3 text-left transition-all duration-200",
              "hover:-translate-y-px hover:shadow-panel",
              active
                ? "border-[color:var(--accent)] bg-[color:var(--accent-soft)]/45 shadow-panel"
                : "border-line bg-surface hover:border-line-strong",
            )}
          >
            <div className="flex items-center gap-2">
              <ThemeSwatch id={option.id} className="h-8 w-12" />
              <span className="flex min-w-0 flex-1 items-center gap-1.5">
                <Icon className="size-3.5 shrink-0 text-muted" aria-hidden />
                <span className="truncate text-[13px] font-semibold">{option.label}</span>
              </span>
              {active ? (
                <span className="grid size-4 shrink-0 place-items-center rounded-full bg-[color:var(--accent)] text-[color:var(--accent-ink)]">
                  <Check className="size-2.5" aria-hidden />
                </span>
              ) : null}
            </div>
            <p className="text-[11.5px] leading-relaxed text-muted">{option.description}</p>
          </button>
        );
      })}
    </div>
  );
}

export default ThemeMenu;
