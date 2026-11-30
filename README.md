# Event-Management

## Site flow

- `index.html` is the login and registration entry page.
- The logged-out Log in / Register control always opens `index.html`, including from guest access.
- The live page's authentication section links to the same `index.html` flow; it does not offer a separate registration form.
- Guests can continue without an account to view only Live program & keynotes; this does not replace or clear a saved login.
- Accounts, passwords, sessions and roles are handled by Supabase Auth (see Backend setup below). New accounts must verify their email before signing in. Mentor, Judge and Super Admin roles are requested at sign-up and approved by a super admin; Super Admins must use an authenticator app (MFA).
- Successful login continues to `live-program.html`.
- Logging out from the live page clears its active session and returns to `index.html`.
- The live page shows menu entries according to the signed-in role. The Public Notice Board is available to every account, including guests; the Team Directory and Super Admin console remain role-restricted. The Mentor 1-on-1 hub lists active mentor sessions, routes team requests to mentors, and opens a chat when a request is accepted.
- Mentor availability and mentorship requests sync in real time between open tabs on the same browser origin using browser storage and `BroadcastChannel`. They are not shared across devices or separate browser profiles; cross-device messaging requires a server-side realtime service.
- On phone-sized screens, main-navigation labels are visually hidden while each icon button retains its accessible name.
- Long broadcast messages scroll across the broadcast bar and pause on hover or keyboard focus; users who prefer reduced motion can scroll the message manually.
- Events and program sessions start empty. Super Admins can publish events, manage settings and keynotes, manage public and private notices, update the coder meal schedule, and manage event-specific Team Directory resources. Account identity and roles use Supabase profiles; event, judging, notice and chat data remain prototype browser data until server tables and RLS policies are added.
- Role checks in the pages only hide menus. The database enforces access with Row Level Security (`supabase/migrations`). Sessions end after 30 minutes idle or 8 hours, and logout revokes the server session.
- Shared page styles and scripts are in `css/` and `js/`; the Limpopo Dev Ecosystem logo is in `assets/`.
- `judging-portal.html` provides the Judge scoring workspace and a Super Admin judge directory. Browser-local scoring is prototype-only; server-backed judging tables, RLS and audit logging still need to be completed.

## Backend setup

1. Create a Supabase project and put its URL and **anon** key in `js/supabase-config.js` (never the service_role key).
2. Run `supabase/migrations/20261127000000_auth_hardening.sql` in the SQL editor.
3. Dashboard > Authentication:
   - Providers > Email: turn on **Confirm email**.
   - Password policy: minimum length 12, require lower-case, upper-case and digits; turn on leaked-password protection if your plan has it.
   - Multi-factor: enable TOTP (enrol and verify).
   - URL configuration: add your site URL to the redirect allow-list.
   - Sessions: JWT expiry 3600 seconds; enable time-boxed and inactivity timeouts if your plan has them.
   - Hooks: point *Password verification attempt* at `public.hook_password_verification_attempt` for per-account lockout.
   - Add exact URL allow-list entries only for the deployed site; set `confirmationUrl` in `js/supabase-config.js` to that exact confirmation URL.
   - Enable server-side rate limits/CAPTCHA and per-session limits when available on the project plan.
4. Make the first super admin with the SQL comment at the bottom of section 5 in the migration.
5. Serve the site on an exact HTTPS origin. Do not place this app at the same GitHub Pages origin as older prototype repositories.
