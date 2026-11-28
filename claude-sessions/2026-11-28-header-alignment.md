# 2026-11-28: Header alignment

## Goal
Line up the navbar with the top bar above it.

## Changes
- `src/css/styles.css`: `.menu` now has `margin-left: auto`, so the nav links sit on the right next to Get Started instead of floating in the middle of the navbar. Below 1100px the Log In and Sign Up links now line up with the right edge of the top bar.
- New `@media (max-width: 380px)` rule makes the logo and menu a little smaller so Log In fits on small phones.

## Left for the user
Nothing.

## Back links
- Every page in `pages/` except `coming-soon.html` now has a "← Back" link under the header (`nav.back-row > a.back-link`).
- `src/js/main.js` makes it go to the previous page when the visitor came from this site, otherwise it follows the link (home, or the dashboard from the intake form).
- Styles in `src/css/styles.css` (`.back-row`, `.back-link`), and a note in CLAUDE.md.
