# Assistant source popover

The [source control](../apps/web/src/app/workspace/components/assistant/AssistantSourcesPopover.tsx)
supports inline citations and older answers with a single source list. Both use the existing
non-modal Radix popover. The numbered trigger has a 34 × 34 CSS pixel target. Its count matches
the unique links shown in citation order. Different sections in the same document can share a
title and source ID. Each section keeps its own preview link and context.

## Reading and navigation

- Click the trigger or use Enter or Space. Focus moves to the first link. Each link announces that
  it opens a new tab and uses `rel="noopener noreferrer"`.
- Tab moves through the links and then to the next visible, enabled control after the trigger.
  If the trigger is the last control, focus returns to it. Shift+Tab from the first link and
  Escape also return focus to the trigger.
- Long names and domains wrap. The list scrolls within the height available above or below the
  trigger. Scrolling the conversation repositions the popover. Once the trigger leaves the
  scrollable area, the popover closes without pulling the conversation back to that message.
- A source set marked unavailable, or one with an unresolved link, shows only a generic status.
  Closing the disclosure removes its links from the page. A different source set or restored
  access starts closed. The client acts on the supplied access state. The source endpoint checks
  current permissions again when someone follows a protected link.

## Reproduction

From the repository root with installed dependencies, run the focused interaction and mapping tests.

```powershell
Set-Location apps/web
node --import tsx --test "src/app/workspace/components/assistant/**/*.test.tsx" src/features/workspace/sourceLinks.test.ts
```

For browser checks, mount the real `TypedMarkdown` and popover components with the application
styles in a temporary scrolling thread. Use synthetic references, including two sections from
one handbook, an unbroken title, a long domain and enough items to require scrolling. Block
outbound requests and cancel link navigation. Test a reference in the middle, near the bottom
and near the top of the thread. Confirm the popover tracks its trigger, the list has no horizontal
overflow and the page width stays unchanged.

Chrome 159 and Edge 159 each passed 66 position checks across both entry points, three trigger
positions and these CSS viewport sizes.

- 320 × 320, 320 × 460, 320 × 568, 360 × 520, 390 × 520 and 390 × 844
- 480 × 280, 640 × 320, 768 × 512, 1024 × 768 and 1280 × 720

Chrome also exercised keyboard focus, wheel scrolling through the list boundary, off-screen
dismissal, 150% and 200% page scaling, forced colors and reduced motion. The Edge fixture used
virtual time, finished entry animations and dispatched scroll events after moving the thread.
It checked immediate removal of the open links on 22 simulated access withdrawals. These checks
used no account, live authentication, external navigation or database.
