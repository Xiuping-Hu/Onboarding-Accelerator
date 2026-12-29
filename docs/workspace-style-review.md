# Workspace style review

The review found two low-contrast labels and inconsistent handling of long
names. The changes keep the existing logo artwork, sign-in layout, navigation,
task state and chat behavior.

## Shared visual decisions

**Brand and sign-in (35, 39).** The [login lockup](../apps/web/src/app/login/components/LoginBrand.tsx)
reserves a 339 × 119 aspect ratio and caps its width at the available space.
The [navigation rail](../apps/web/src/app/workspace/components/navigation/WorkspaceNavigation.tsx)
has a separate 56 × 56 image slot. Both expose the product name. Keep the
different image treatments for those slots. The [login tests](../apps/web/src/app/login/components/LoginScreen.test.tsx)
check the reserved dimensions, decorative image and shared styles. The
original logo design process cannot be inferred from these files.

The [Tailwind theme](../apps/web/src/app/globals.css) now defines the sign-in
heading, muted copy, divider and repeated icon gradient once. The existing
login purple also identifies sources in chat and Resources. The Microsoft
mark, wordmark and primary action color are unchanged. Workspace aliases
reuse the existing card, heading, border, muted, primary and secondary values.
This keeps alerts using the shared card colors consistent with task rows.

## Small text (39, 209)

| Text and surface                                           | Before | After | Decision                                                                                                                                                                                      |
| ---------------------------------------------------------- | -----: | ----: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Completed or waived task and completed stage on pale green |   4.43 |  4.56 | Keep `#2d7f5e` text and lighten the shared tint from `#eaf7f1` to `#eefaf5`.                                                                                                                  |
| Resource type on pale purple                               |   4.23 |  5.64 | Use the existing `#4b45e6` sign-in accent for source labels, including the [chat source list](../apps/web/src/app/workspace/components/assistant/AssistantSourceList.tsx) on hover and focus. |
| Update notice on pale purple                               |  15.15 | 15.15 | Keep the workspace heading color.                                                                                                                                                             |
| Muted task details on white                                |   4.94 |  4.94 | Keep the current foreground.                                                                                                                                                                  |

The [theme tests](../apps/web/src/app/workspace/components/workspaceStyles.test.ts)
compile the selected Tailwind utilities in memory. They compare unrounded
sRGB contrast ratios with the [W3C minimum for normal text](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html).
The table rounds for display. The checks cover these solid-color pairs only.

## Long content and stability (83, 209)

[Task rows](../apps/web/src/app/workspace/components/tasks/OnboardingTaskRow.tsx)
previously allowed the content column to shrink but left unbroken text
without a wrapping opportunity. Both the full and compact rows now use the
same `overflow-wrap: anywhere` treatment as chat bubbles and
[workspace notices](../apps/web/src/app/workspace/components/WorkspaceNotice.tsx).
The checkbox retains its width. The metadata grid can shrink, and the
complete dependency message remains associated with the disabled control.
Roadmap and task headings inherit the wrap rule. The
[task tests](../apps/web/src/app/workspace/components/tasks/RoadmapPriorities.test.tsx)
exercise long task and stage prerequisites, unbroken titles and Chinese copy.

The [resource card](../apps/web/src/app/workspace/resources/components/ResourceCard.tsx)
overrides the default single-line badge locally. The title and literal preview
can wrap, while the preview keeps its existing line limit.
[Source tests](../apps/web/src/app/workspace/components/SourceExcerpt.test.tsx)
compare the same synthetic source across chat and Resources.

## Roadmap stage progress (39, 52, 83, 209)

The 1280 px Chromium capture showed one of three tasks satisfied. The native
bar had a green fill and a square gray track despite the existing accent
utility. The [stage card](../apps/web/src/app/workspace/components/overview/RoadmapStageCard.tsx)
now uses the workspace assistant color for the fill and its soft tint for
the track. Both ends are rounded. The native `progress` element retains its
value, maximum, accessible name and count text. The browser calculates the
filled width.

Outside forced colors, the card disables native painting and styles the
[Chromium fill](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Selectors/::-webkit-progress-value)
and [Firefox fill](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Selectors/::-moz-progress-bar)
separately. Forced colors retain native painting. A flexible grid column lets
the bar shrink with the card. Long headings, descriptions and status labels
can wrap independently of the task count.

The theme tests render the card at 1 of 3, check its accessible values and
compile the rendered classes to inspect both engines' selectors and media
conditions. During browser review, compare empty, partial and complete
stages with forced colors off and on. Check that long names leave the bar
inside the card at each width. The original screenshot documents the
pre-change appearance only.

## Verification

Run these isolated component checks from `apps/web` with local dependencies.

```powershell
node --import tsx --test --test-concurrency=1 src/app/login/components/LoginScreen.test.tsx src/app/login/components/LoginInteraction.test.tsx src/app/workspace/components/workspaceStyles.test.ts src/app/workspace/components/SourceExcerpt.test.tsx src/app/workspace/components/WorkspaceStatusAlert.test.tsx
node --import tsx --test --test-concurrency=1 src/app/workspace/components/tasks/RoadmapPriorities.test.tsx src/app/workspace/components/tasks/OnboardingTaskRow.test.tsx src/app/workspace/components/assistant/AssistantSourcesPopover.test.tsx
node --import tsx --test --test-concurrency=1 src/app/workspace/components/assistant/WorkspaceChat.test.tsx
```

JSDOM verifies text, associations, classes and controls. It cannot measure
overflow or layout shifts. At **320, 390 and 1280 CSS pixels**, check the
sign-in logo before and after image load, then compare Overview and Tasks
with the same long prerequisite. Verify that the checkbox stays visible,
the retry button remains reachable beside a long notice, and the same source
label wraps in chat and Resources without horizontal page scrolling. Repeat
with the assistant open.

### Measured navigation shifts

The original [progress and roadmap placeholders](../apps/web/src/app/workspace/components/overview/DashboardState.tsx)
each used the same short stack of lines. When a chart, stage and progress
bar appeared, the upcoming task card moved down by 384 CSS pixels in a
390 px viewport. The progress placeholder now shares the chart grid with
the loaded card. The roadmap reserves room for the stage marker and card.
The [tasks page](../apps/web/src/app/workspace/tasks/components/TasksDashboard.tsx)
also reserves its heading, metadata and action space. Its loading rows
allow extra room for wrapping in narrow containers. These sizes apply
only during loading. Published content retains its natural height.

Run `node scripts/verify-onboarding-browser.mjs --roadmap` from the sibling
Integrated directory using its local test setup in `docs/verification/worklog-alignment.md`.
The fixture uses one published stage, three tasks and one initial completion.
The browser observes unexpected movement until the target settles after
fonts and animations. The maximum session-window score excludes recent
input. Separate pages cover the additional viewport widths.

| Local Chromium sample     |   Before |    After |
| ------------------------- | -------: | -------: |
| Overview, 390 px          | 0.315676 |        0 |
| Direct Tasks load, 320 px | 0.143856 | 0.000841 |
| Direct Tasks load, 390 px | 0.103244 | 0.000559 |

The remaining small task-page movement came from the assistant tab strip
during session initialization. Switching pages in the existing document at
1280 px produced zero in both task samples. The measurement covers the
observed navigation interval. It cannot identify the original historical
incident or establish a full-session production score.
