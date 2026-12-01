# UniGuard changes: December 1, 2026

Branch: `fix/full-audit-and-realtime`

Desktop sidebar redesign, resident Home updates, and fixes for controls that gave no response. This update has no new migrations and no changes to the Supabase functions.

## Barangay and LDRRMO (desktop)

- **Glass sidebar:** translucent panel, fading dividers, and a softly lit current page with a marker on the edge. Barangay stays navy and LDRRMO stays charcoal. Devices set to reduce transparency get a solid panel.
- **Full height:** the sidebar fills the console frame. The white border and the light line around its corners are gone.
- **Lighter backdrops:** pale blue for barangay, light cool gray for LDRRMO (windows 1100px and wider).
- **Foldable groups** (Resources, Reports & insights, Public guides):
  - Clicking a folded group opens it and shows its first page. Clicking again folds it.
  - Reopening a group that holds the current page keeps that page.
  - A folded group no longer reopens by itself when live data refreshes.
  - With the sidebar closed to icons, clicking a group goes to its first page.

## Super Admin (desktop)

- Notifications moved from the sidebar to a bell with a count at the top right of Overview, Accounts and Activity.
- Settings is now the last item in the menu list.
- The foot shows the account and a rounded Sign out button.
- The logo, icons, labels and account row share the same alignment, with even spacing.

## Resident

- **Hover and pin** (1280px and wider): the sidebar is closed to icons by default. It opens on hover or keyboard focus and moves the page over. The pin keeps it open, is remembered on the device and is shared with the other portals. It replaces the minimize button and stays visible for touchscreens. Narrower screens keep the menu drawer.
- **Sidebar size:** rows keep their full size in short windows, and the list keeps its scroll position. Short windows now scroll the list.
- **White background:** one white surface runs behind the sidebar, header and page (1280px and wider).
- **Home address reminder:** redesigned in crimson with a map motif and an Add address button, on desktop and phones. It opens the same settings and can still be dismissed.

## Fixes

| Problem | Now |
|---|---|
| Open dropdowns closed whenever live data refreshed | They stay open until an option is chosen or the user clicks outside |
| Dispatch Refresh gave no response | Reports that data is up to date, or that the connection or refresh failed |
| Test alarm gave no visible response | Confirms that the alarm is playing |
| Refresh and Try Again on the older account and activity pages gave no response | Show "Refreshing…" |
| A live refresh dropped keyboard focus in the sidebar and closed it | Focus stays on the same item, in every portal that uses these sidebars |
| Road status edit and remove icons and Settings switches had no accessible names | Labeled for screen readers |

The database test message now names the full range it runs (001–096).

## Files changed

| Area | Files |
|---|---|
| Styles | `css/rail.css`, `css/resident.css`, `css/screens-additions.css`, `css/superadmin.css` |
| Scripts | `js/app.js`, `js/barangay.js`, `js/dispatch.js`, `js/rail.js`, `js/roadwork.js`, `js/screens.superadmin.js`, `js/screens.web.js`, `js/settings.js` |
| Shell and cache | `index.html` (asset versions), `sw.js` (cache version `uniguard-v755`) |
| Tests | `tests/database.mjs` |
| Documentation | `README.md`, `README-CHANGES-2026-12-01.md` |

## Testing

The service worker, database and browser tests pass. They include the full migration chain in an in-memory database and 248 page checks across all roles on desktop and mobile.

To run them, with Node.js installed:

```sh
cd tests
npm ci
npx playwright install chromium
npm test
```

Sidebars and buttons were also checked in the app's preview mode in Chromium. The sidebars (including the resident hover and pin), bell and dropdowns were checked in WebKit (Safari's engine). The resident Home redesign was checked in Chromium only.

**Not yet tested:** live sign-in and saving, push and SMS delivery, photo uploads to the server, and physical phones (GPS and audible alarms).

## Before deploying

1. Confirm that the live Supabase project has the migrations through 096 and the current functions.
2. Update `BUILD` in `env.js`.
3. After deploying, reload once or twice so the new cached version takes over.
4. Verify the sample shelter and hotline records with the MDRRMO.
