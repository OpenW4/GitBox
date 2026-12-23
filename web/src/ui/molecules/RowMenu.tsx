import { DotsThreeVerticalIcon, type Icon as PhosphorIcon } from "@phosphor-icons/react";
import { DropdownMenu } from "radix-ui";
import { cn } from "../cn";

export interface RowMenuAction {
  label: string;
  icon?: PhosphorIcon;
  /** Drawn in the bad tone: an action that removes something. */
  destructive?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

/** A row's overflow menu: a ⋮ button (32 px, 44 px on phones) that opens its actions. `label` names the button for screen readers. */
export function RowMenu({ label, actions, className }: { label: string; actions: RowMenuAction[]; className?: string }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger
        aria-label={label}
        className={cn("relative z-10 inline-flex size-8 shrink-0 items-center justify-center rounded text-ink/60 hover:bg-ink/[0.06] hover:text-ink data-[state=open]:bg-ink/[0.06] max-md:size-11", className)}
      >
        <DotsThreeVerticalIcon weight="bold" aria-hidden />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} className="z-50 min-w-[160px] rounded-md border border-line-strong bg-raised p-1 shadow-[0_12px_32px_rgba(0,0,0,0.28)] animate-rise">
          {actions.map((a) => (
            <DropdownMenu.Item
              key={a.label}
              disabled={a.disabled}
              onSelect={a.onSelect}
              className={cn(
                "flex h-8 cursor-default items-center gap-2.5 rounded px-2 text-sm outline-none data-[disabled]:opacity-50 data-[highlighted]:bg-ink/[0.07] max-md:h-11",
                a.destructive && "text-bad",
              )}
            >
              {a.icon && <a.icon aria-hidden />}
              {a.label}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
