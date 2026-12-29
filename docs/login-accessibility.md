# Microsoft sign-in accessibility

The signed-out page has one native **Continue with Microsoft** link. Tab moves focus to it and
Enter follows `/api/auth/microsoft/start`. The link works before hydration. The reusable default
variant keeps its encoded `returnTo`, including local paths with query strings and fragments.
The authentication service remains responsible for checking destinations.

## What users should experience

- At 320 CSS pixels, the brand, heading, alert and sign-in label fit the available width.
  Short screens scroll vertically. Focus leaves space around the link, including in forced colors.
- After an ordinary click or Enter, the login variant displays **Opening Microsoft…** and announces
  the transition through a status region. The link retains focus and suppresses repeat activations.
  Browser shortcuts for opening a link in another tab or window retain their normal behavior.
- Restoring the page from the back-forward cache resets the link. If the page stays open for
  15 seconds, **Try Microsoft again** invites a manual retry. The timer never initiates navigation.
- A failed callback displays a fixed message in a visible alert. The link references that alert
  through `aria-describedby`. Provider details, error URLs and other arbitrary strings stay out of
  the message.

## Drafts on signed-out pages

A browser can carry a fragment across a redirect to `/login`. Once the login component mounts,
it removes the reserved `#onboarding-draft=` fragment from the current history entry. It also
handles later fragment changes and restored pages. Login discards the payload without decoding,
displaying, storing or forwarding it. The path, query, router state and ordinary anchors remain
intact. Clearing the address depends on JavaScript. The fragment may be visible before it runs.

Only `/workspace` can offer an imported draft for review. Other workspace pages discard it.
The [website receiver](../apps/web/src/features/workspace/importedDraft.ts) rechecks the
[extension's draft rules](../extension/src/draft.js) before displaying plain text. These checks
cannot detect every kind of private information. The user must still approve insertion and
separately send the message.

## Local verification

Run the component tests from the repository root with the installed dependencies.

```powershell
Set-Location apps/web
node --import tsx --test "src/app/login/**/*.test.tsx"
```

For browser checks, render [LoginScreen](../apps/web/src/app/login/components/LoginScreen.tsx)
in an isolated, temporary document with the application Tailwind styles and local branding.
Use a fresh browser profile. Block network requests and intercept link navigation after the
component's click handler. Record whether each activation was already cancelled. Run both the
default state and the fixed callback error state. Keep real accounts, cookies and credentials
out of the fixture.

1. Check narrow widths around 320, 390, 480 and 520 pixels with a vertical scrollbar. Check a
   short landscape viewport, a laptop and the 1536 × 1024 desktop baseline. Compare the label
   and logo bounds with the button edges and the brand text with the visible page width.
2. Press Tab. Check that the complete focus ring is visible with the error message above it.
   Repeat in forced colors and reduced motion. Hover and press the link without shifting its box.
3. Press Enter twice. Expect one allowed attempt followed by one cancelled attempt. Check the busy
   state, status announcement and accessible error description.
4. Simulate a persisted `pageshow` and retry. In a separate attempt, wait 15 seconds. Check that
   the count stays unchanged until a deliberate retry.
5. In a fresh offline profile, intercept a synthetic `/workspace#onboarding-draft=Sample`
   navigation and return a 307 redirect to the login fixture. Confirm that neither request
   contains the fragment, the address and navigation history are clear after mount, the sign-in
   link stays unchanged, and `#login-title` still works. Chrome 159 passed this redirect check.

### Browser checks performed

Chrome 159 and Edge 159 on Windows each passed both states at the following CSS viewport sizes.

- 320 × 480, 320 × 568, 340 × 550, 360 × 740, 375 × 667, 390 × 844, 400 × 650 and 412 × 915
- 424 × 740, 445 × 710, 478 × 722, 480 × 800, 485 × 740, 490 × 672, 494 × 640 and 495 × 768
- 500 × 586, 519 × 600, 520 × 610, 540 × 350, 768 × 512, 1024 × 768, 1100 × 700, 1280 × 720,
  1366 × 768 and 1536 × 1024

Chrome also exercised Tab, Enter, pointer hover and press, forced colors, reduced motion,
the browser accessibility tree and a real 15-second wait. Edge used programmatic link activation
and virtual time for the retry check. Both fixtures cancelled all navigation.

This fixture exercises layout and interaction. Microsoft authentication, account permissions and
callback processing require separate authorized integration tests.
