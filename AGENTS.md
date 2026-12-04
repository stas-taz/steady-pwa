# Steady PWA — Agent & Engineering Rules

## Mandatory QA Gates Before Commit / Push

1. **Standard E2E Gate (required before EVERY commit & push):**
   - Before any `git commit` or `git push` touching `index.html`, `sw.js`, or `home.html`, you **MUST** run:
     ```bash
     node scripts/e2e_full.mjs
     ```
   - Do not commit or push until `scripts/e2e_full.mjs` exits with code `0` (**100% PASS**, `0` `ERR_RUNTIME`, `0` `pageerror`, `0` console errors, `0px` horizontal overflow).
   - A local Git hook (`.git/hooks/pre-push`) enforces `node scripts/e2e_full.mjs` automatically whenever `index.html` or `sw.js` is changed.

2. **Exhaustive Combinatorial Crawler (required after major changes):**
   - After any substantial changes to onboarding, drug regimens, Soft Paywall, `I18N`, modals, or Doctor PDF generation, additionally run:
     ```bash
     node scripts/e2e_exhaustive.mjs
     ```
   - Fix any discovered runtime errors, raw i18n keys, `NaN`/`undefined`, layout overflows, double-click issues, or dead buttons until **100% PASS**.

## Critical `I18N` & Single-File Safety Rules (`index.html`)

- `const I18N = {...};` is stored on a **single line** in `index.html`, immediately followed by `PDF_SIL_PATHS`, `REPORT_LANG_META`, and `PDF_I18N`.
- **NEVER** match `I18N` with a multi-line regex like `/const I18N = \{[\s\S]*?\n\s*\};/` — it will swallow and delete `PDF_SIL_PATHS`, `REPORT_LANG_META`, and `PDF_I18N`, causing `ReferenceError: REPORT_LANG_META is not defined` on the Care tab! Always match strictly on the single line (`/const I18N = \{[^\n]*\};/`).
- After any `I18N` edit, verify:
  1. `PDF_SIL_PATHS`, `REPORT_LANG_META`, and `PDF_I18N` are all intact.
  2. Full key symmetry across all **10 languages** (`ru, en, es, de, fr, it, pt, nl, pl, tr`) with `0` missing/extra/empty strings.
  3. **Zero** occurrences of the abbreviation `«АД»` (`/\bАД\b/`) in Russian (`ru`) strings — always write «давление».

## Release & Git Hygiene

- Keep `APP_VERSION` in `index.html` and `CACHE_VERSION` in `sw.js` in sync on releases.
- Never stage `.DS_Store`, temporary scratch scripts, or screenshots.
- Keep `index.html` 100% offline-first: **0 external network requests** on PWA boot and **0 unescaped user strings** in `innerHTML` (always use `escHtml()`).
