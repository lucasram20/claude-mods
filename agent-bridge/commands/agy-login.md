---
description: Sign in to Google Antigravity through its own CLI, in a profile separate from your terminal's agy login
---
Sign the user in to Google Antigravity for this plugin. The sign-in is Google's own: every step below runs `agy`, and nothing here signs in with Google on its own.

If `$ARGUMENTS` holds an authorization code and a sign-in is already waiting, skip to step 4 with that code.

1. Call `agy_status`.
   - If `installed` is false, tell the user to install the Antigravity CLI from https://antigravity.google/docs/install so that `agy` is on PATH, then stop.
   - If `signedIn` is true, tell the user they are already signed in to Google Antigravity, then stop.
2. Call `agy_login_start`. Show the user the `url` as a link and tell them to: open it, sign in with Google, then copy the authorization code the page shows.
3. Ask the user to paste the code here, then wait for their reply. The code works once and expires, so do not continue without it.
4. Call `agy_login_submit` with the code.
5. If `ok` is true, tell the user they are signed in to Google Antigravity. Do not repeat the code in your reply.
6. If `ok` is false, show the `error`. Say that a code only works once, then offer to start again at step 2.
