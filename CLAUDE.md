# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

`langsys-js-vue` is a Vue 3 binding over the framework-agnostic [`langsys-js-typescript`](https://github.com/langsys/langsys-js-typescript) package. The base SDK owns the API client, translation lifecycle, token discovery, DOM tokenizer, and SSR-aware token strategies. This package is intentionally thin and contains only Vue-native concerns.

It is the Vue sibling of [`langsys-js-react`](https://github.com/langsys/langsys-js-react) and [`langsys-js-svelte`](https://github.com/langsys/langsys-js-svelte) and exposes the same capabilities, adapted to Vue idioms: where Svelte uses `$store` auto-subscription and React uses `useSyncExternalStore`, Vue uses composables that bridge signals into `shallowRef`s.

## Layout

```
src/
    index.ts                  # public exports — LangsysApp wrapper, composables, components, raw signals, type re-exports
    adapters.ts               # useSignal (Signal → shallowRef), createLocaleStore, refToLocaleSource (Ref → Signal), refToWriteGrant (Ref → provider)
    composables.ts            # useT / useCurrentLocale / useTranslations / useLocaleStore / useWriteEnabled; localeHeaders (FRM-6) and serverScope, read in the request scope
    navigation.ts             # syncNavigation(router) — Vue Router afterEach → core notifyNavigation() (HINT-13)
    server-message.ts         # useServerMessage() — reactive wrapper over core renderServerMessage() (MSG-5)
    server.ts                 # `langsys-js-vue/server` (server-only entry): request scopes for SSR (SRV-7)
    block-vnodes.ts           # slot vnodes ↔ the core's block tree, for <Translate>/<Phrase> (SRV-1, MARK-1); the VAR-7 guard; <DontTranslate> read as its element (TOK-1)
    compiler.ts               # `langsys-js-vue/compiler` (build-time): the template transform; expressions → the core's naming shapes (VAR-6, VAR-2)
    components/
        Translate.ts          # Vue thin wrapper around langsys-js-typescript's vanilla DOM Translate class
        Phrase.ts             # wrapper around the vanilla Phrase rich-text handler
        DontTranslate.ts      # presentational translate="no" host
        unit-category.ts      # a unit's category and previous category, its own or the enclosing unit's (MOVE-4), provided down
    adapters.test.ts          # adapter contracts: locale store, Ref→Signal, Ref→grant provider
    composables.test.ts       # useWriteEnabled — SSR, hydration latch, tri-state, teardown
    components.test.ts        # structural (SSR-rendered) component coverage
    rendered.test.ts          # the tri-state through rendered DOM output; a subtree that hydrates late under <Suspense>
    route-reentry.test.ts     # t() re-entry at the new URL under vue-router, behind URL-moved + re-render controls
    surface.test.ts           # BIND-6 proxy: .d.ts-derived surface, bound forwarding, WIRE-5 export
    surface-types.test.ts     # compile-time: no core-private members in the type, no extra config keys
    destructuring.test.ts     # the 0.2.1 destructuring shape; GRANT-3 promise identity
    write-enabled-absence.test.ts # the raw writeEnabled signal stays withheld
    upstream-precondition.test.ts # the resolved core carries the 838 surface (symlink guard)
    marker-ssr.test.ts        # MARK-1: served <Translate> host identity vs the core's own stamp
    hydration-handoff.test.ts # SRV-4: synchronous seed before mount vs an unseeded control
    hydration-handoff-init.test.ts # SRV-4: init() seeds only after its round trip (own process)
    api-redirect.test.ts      # WIRE-5: apiUrl through the init override reaches a stubbed transport; ICU-5: the catalog request declares icu (own process)
    navigation-contract.test.ts # HINT-13 on the SDK test clone: layout, KeepAlive, param reuse, cached blocks (own process)
    resolved-contract.test.ts # GATE-10 on the SDK test clone: data-ls-resolved through each wrapper (own process)
    server-message.test.ts    # MSG-5 shared render vectors through a mounted component; MSG-12 page half
    messages-previous-category.test.ts # MSG-5/MSG-6: messagesPreviousCategory reaches the core through the init override; a renamed messages category's templates render (own process)
    legacy-keys-passthrough.test.ts # MIG: legacyKeys reach the core through the init override (own process)
    snapshot-passthrough.test.ts # SNAP-2/3: loadSnapshot forwarded; refusals reach the caller
    ssr-scope.test.ts         # SRV-7/SRV-2: request scopes — run, provide (Nuxt), enter; the enter-in-plugin hazard; what else reads the provided scope
    ssr-scope-contract.test.ts # SRV-1/SRV-3 through a scope, on the SDK test clone (own process)
    ssr-subscriptions.test.ts # server renders leave no subscription on the core's signals
    block-vnodes.test.ts      # slot → tree mapping, fallbacks, re-attachment through `source`
    block-ssr.test.ts         # <Translate>/<Phrase> served translated and stamped; hydration parity
    move-nested.test.ts       # MOVE-4: a nested unit naming no category takes the block's category and move, on the tree path, in a block that falls back, through components; controls naming their own
    category-move.test.ts     # MOVE-1..5: previousCategory through <Translate>/<Phrase>/nested <Phrase>, inCategory() via useT() and the compiler's t() rewrite; stamps, ids, the scope's record
    docs-icu7.test.ts         # ICU-7: README, README-SSR, TESTING, _dev_/*.md and example/ write phrases flat; the scan's own failing cases
    seed-files.test.ts        # the seed files are their worlds rendered, each one the clone's seeder accepts, ids and addresses in Vue's range
    compiler.test.ts          # VAR-2 shared naming vectors, the transform on all four compile paths, t() rewriting, VAR-7, values inside an exclusion (TOK-1)
    locale-headers.test.ts    # FRM-6: localeHeaders() re-exported and forwarded; the scope's locale inside a scope
    variables-contract.test.ts # VAR-1/6/7 on the SDK test clone: two users, with and without the transform (own process)
    handoff-contract.test.ts  # seedCatalog(…, seed): a server-collected block is never sent by the client (own process)
    block-modes.test.ts       # <Translate> through the page's life: slot path changes, child text updates, unmount in the settle window, KeepAlive
    block-updates-contract.test.ts # a slot that changes after mount, or while <KeepAlive> holds it, registers what it now shows (own process)
    catalog-supersede-contract.test.ts # a locale switch through the binding's store that overtakes a catalog fetch (own process)
    require-credentials.test.ts # WIRE-4: under requireCredentials, a failed registration reaches the app's errorHandler, before init() too; t() throws at first use (own process)
    unconfigured.test.ts      # WIRE-4: an app with no credentials boots, renders its source with params filled, fetches nothing (own process)
    register-once-contract.test.ts # REG-7: a block mounted as init() starts, re-registered on every t change, is sent once (own process)
    switch-during-registration-contract.test.ts # REG-13: a registration answered after a locale switch keeps the switched catalog (own process)
    ssr-register.test.ts      # a server render registers inside its request scope (provided or run), or not at all
    ssr-credentials-contract.test.ts # SRV-2: two concurrent server renders, each under its own scope's project id and key; none inherits init()'s (own process)
    client-registers-contract.test.ts # SRV-7: a block the server rendered and left to the client is registered from the hydrated page, under the served id (own process)
    reference-lists-contract.test.ts # REF-1: a list call through the binding answers the core's held list and sends nothing (own process)
    move-categories-contract.test.ts # MOVE-1/3/4 on the SDK test clone: moved content renders its previous category's translation and registers with it; the API copies it (own process)
    announce-release.test.ts  # REL-1: the release announcement script, with stand-ins for curl, npm and gh; the >128 KiB case bites on Linux only
test/helpers/contract-fixture.ts # starts the forwarder in front of the SDK test clone; reads back only what the API holds
test/helpers/contract-worlds.ts  # the worlds the clone is seeded with: fixed ids and addresses in Vue's range 79, a pool per world, passes
test/helpers/contract-addresses.mjs # the caller-address formula, shared with _dev_/contract/world.mjs
test/helpers/contract-seeds/   # one module per contract file (and the playground's, Nuxt's): its worlds, rendered to _dev_/contract/seeds/
test/helpers/contract-held.ts  # shapes a catalog read for assertions
test/helpers/stub-api.ts       # a stand-in for the API's transport, for unit suites; evidence of nothing a server does
test/helpers/wait.ts           # sleep/until for in-process waits (25ms polls)
test/helpers/icu-docs.ts      # ICU-7's documentation scan: an ICU construct outside a named exempt passage is a finding
test/fixtures/server-message-vectors.json # vendored byte-exact from langsys-js-typescript — never edit
test/fixtures/var-naming-vectors.json     # vendored byte-exact from langsys-js-typescript — never edit
test/fixtures/snapshot-vectors.json       # vendored byte-exact from langsys-js-typescript — never edit
test/fixtures/laravel-inertia-failed-form-page.json # vendored byte-exact from langsys-php-laravel (MSG-12) — never edit
test/fixtures/mattermost-marked.cjs # vendored byte-exact from mattermost/marked (lib/marked.js at 467bc9e, blob 7196cde), the renderer of Mattermost's web and desktop apps (REL-1) — never edit
.github/scripts/announce-release.sh # REL-1: announces a release in Langsys Logs as the langsys bot (publish.yml), or prints the payload (DRY_RUN, announce-dry-run.yml)
contract-fixture/             # the contract forwarder, vendored byte-exact from the core (tree id cited in CONFORMANCE.md) — never edit
_dev_/contract/seeds/         # the seed files the SDK test clone reads (SDK_TEST_SEED_PATHS); rendered by src/seed-files.test.ts -u — never hand-edit
_dev_/contract/world.mjs      # a script's world (playground, Nuxt) read from its seed file
_dev_/mutations.mjs           # CONF-3: every cited mutation, re-runnable in a temporary worktree (npm run test:mutations)
_dev_/check-conformance.py    # CONFORMANCE.md against the spec files it is given: header blobs, one row per rule, canonical statuses and tiers, core citations, the tally (--selftest)
_dev_/conformance-probes.py   # re-measures every absence probe in CONFORMANCE.md over src/ and the core at a commit (--check)
example/                      # Vite playground (npm run dev) — not published
example/nuxt/                 # Nuxt app in the documented SSR shape; built and served by npm run test:nuxt
_dev_/nuxt-e2e.mjs            # builds example/nuxt with Nuxt against packed tarballs, serves it against the SDK test clone
_dev_/fixture.mjs             # npm run fixture: the forwarder on :8789 as the playground's world, for TESTING.md
TESTING.md                    # testing by hand: link the local core, run the forwarder and the playground, one check per feature
```

That's the entire surface. Every other concern — HTTP, missing-token registration, persistence, SSR strategies, lookup/interpolation logic — lives in `langsys-js-typescript`.

Components are authored as `defineComponent` + `h()` render functions in plain `.ts` (no SFCs) so tsup alone builds the package and consumers never need a `.vue` compiler for the library.

## How the wrapping works

1. **`LangsysApp` is a `Proxy` over the base SDK's singleton, not a wrapper class.** It forwards every member **by reference** and overrides exactly two: `init` (widens `UserLocaleStore` to a `Signal<string>` and `writeGrant` to accept a `Ref`) and `setWriteGrant` (accepts a `Ref`). Forwarded **methods** are **bound to the core instance** and cached, so `const { getCountries } = LangsysApp` stays callable — the shape `0.2.1` shipped, which unbound forwarding breaks. Accessor-computed values (`get t()`) and plain state pass through **unwrapped**: `t` returns a `TFunction` that needs no receiver, and this binding's reactivity depends on that closure's identity, so wrapping it would put a layer between the core's identity signal and anyone comparing against it. A hand-written class that enumerates one delegating method per core method silently drops whatever the core adds next, with a green typecheck and a green suite, because nothing references what is missing. Measure the core's surface against its `.d.ts`, not a prototype walk: the walk also finds the core's `private` methods, which TypeScript erases at runtime and which are not API. Apps that already own the locale in a `Ref` adapt it with `refToLocaleSource` (the Vue analog of the Svelte wrapper's `adaptStore`), which uses a `flush: 'sync'` watcher to preserve the Signal contract (synchronous notify, immediate first fire).

2. **Composables (`useT`, `useCurrentLocale`, `useTranslations`)** — each wraps a base-SDK signal with `useSignal`: seed a `shallowRef` from `signal.get()`, subscribe (the base `subscribe` fires synchronously and returns an unsubscribe function), and dispose with the current effect scope (`onScopeDispose`, guarded by `getCurrentScope()` so module-level use works too). `shallowRef` is required — signal payloads like `TFunction` must not be deeply proxied, and the signal replaces the whole value on every change.

3. **`useWriteEnabled()` — the one composable that does _not_ just wrap `useSignal`.** The base SDK's `writeEnabled` is browser-authoritative (only ever written client-side, `undefined` for the whole of a server render), so this composable does three things instead: under SSR it returns a detached `shallowRef(undefined)` and never subscribes (the signal is a process-wide singleton that would outlive the request); during the hydration pass it publishes `undefined` and adopts the live value on a **macrotask** (`setTimeout(0)`), latched by a module-level `pastHydration` flag keyed on the first _call_; after that, calls fall through to `useSignal`. A component Vue is still hydrating defers even after the latch has flipped, and adopts the live value only in its own `onMounted`, once it has hydrated: an async setup under `<Suspense>` can finish after the first caller's handover and still render against the server's markup, and it may call `useWriteEnabled()` before it awaits. Vue gives a hydrating component's vnode the server's element before setup runs (`getCurrentInstance()?.vnode.el`); a component that has mounted has one too, so a call from one of its hooks is not hydrating and reads through (`isMounted`) (M69, M86, M99). This is the Vue analog of React's pinned `getServerSnapshot` and Svelte's deferred store. `nextTick()` is **not** a valid substitute — a microtask still drains inside the hydration pass, which is exactly the mismatch being prevented. The flag is keyed on first call, not module init, because an awaited Nuxt plugin can run many macrotasks between import and mount.

4. **`refToWriteGrant`** — the write-grant analog of `refToLocaleSource`, and the Vue mirror of Svelte's `adaptWriteGrant`. A ref becomes a provider _function_, never a snapshot; strings and provider functions pass through by identity. Unlike `refToLocaleSource` it deliberately does **not** subscribe or read eagerly — the grant is pulled per request, so there is nothing to push, and a lazy read also keeps the grant ref from being tracked by whatever effect is running at `init()`. `init` and `setWriteGrant` both apply it, so consumers never call it directly.

5. **`useLocaleStore(initial)`** — creates one `Signal<string>` per `setup()` call (setup runs once per component instance, so no memoization dance is needed), subscribes with `useSignal`, and returns `{ locale, setLocale, store }`. Pass `store` to `init`; drive the locale with `setLocale`.

6. **`<Translate>` / `<Phrase>`** — render through the core's DOM-free block path, identically on the server and in the browser. `src/block-vnodes.ts` converts the default slot's vnodes into the core's `BlockNode[]` (elements, text, fragments; teleports set aside), the render calls `renderBlock` and stamps its `hostAttrs`, and the translated copy comes back as vnodes by cloning each original vnode through its integer `source` (pre-order index), so handlers, refs and directives survive markup the translation moved. `<Phrase>` renders its slot as a phrase-marked host node. Rendering registers nothing: the component calls `registerBlock(tree, { …, host })` on mount, whenever `t` changes, and after an update that changed its tree; an update that moves the slot onto the other path creates or drops the DOM class. A slot holding a component (other than `<DontTranslate>` and `<Phrase>`, read as the elements they render) or `v-html` falls back: `warnUnrenderedBlock(reason)`, source served with only an explicit id stamped, and the vanilla DOM class after mount. `class` reaches the host through Vue's native attribute fallthrough (no `className` prop).

## Public API

```typescript
// Main entry point — wraps init to accept a Signal<string>, delegates everything else
LangsysApp.init({ projectid, key, UserLocaleStore, apiUrl?, baseLocale?, debug?, ssrTokenStrategy?, initialTranslations?, initialTranslationsLocale?, writeGrant?, requireCredentials? })
// apiUrl points at another server, such as the contract forwarder; the core applies it inside init() before authorizing.
// Without a project id, key or locale store, init() resolves { status: false } and the client is unconfigured (WIRE-4):
// source renders, nothing is sent, a block registration resolves skipped 'not-configured', an explicit write throws
// LangsysConfigurationError; requireCredentials makes t() throw it too. LangsysApp.isConfigured() reports the state.
// LangsysAppAPI.setBaseUrl() only works BEFORE init() — afterwards it leaves the SDK permanently inert.
LangsysApp.t                     // current TFunction (snapshot — not reactive on its own; use useT())
LangsysApp.getCountries() / getCurrencies() / getDialCodes() / getLocales*() / ...
LangsysApp.detectPreferredLocale(acceptLanguageHeader?, supportedLocales?)
LangsysApp.refresh()
LangsysApp.setWriteGrant(grant)   // re-authorizes, then applies the new write_enabled; accepts a Ref too
LangsysApp.translationsLoadingPromise

// Composables (the reactive layer)
useT()                   -> Readonly<ShallowRef<TFunction>>   // updates on translations/locale change
useCurrentLocale()       -> Readonly<ShallowRef<string>>      // loaded locale (lags UserLocaleStore until fetch settles)
useTranslations()        -> Readonly<ShallowRef<iCategories>> // raw catalog
useLocaleStore(initial?) -> { locale, setLocale, store }
useWriteEnabled()        -> Readonly<ShallowRef<boolean | undefined>>  // TRI-STATE; undefined != false
useSignal(signal)        -> Readonly<ShallowRef<T>>           // low-level Signal → ref bridge

// Store factories + raw signals (advanced / direct subscription)
createLocaleStore(initial?)   // Signal<string> — the writable analog
refToLocaleSource(ref)        // adapt an existing Ref<string> (Pinia, useState) into a Signal<string>
refToWriteGrant(grant)        // Ref<string|null|undefined> -> provider function (never a snapshot)
setWriteGrant(grant)          // standalone alias for LangsysApp.setWriteGrant (Vue-flavored, accepts a Ref)
t, currentlyLoadedLocale, sTranslations  // raw Signals; prefer the composables in components
// writeEnabled is deliberately NOT re-exported — use useWriteEnabled(); see index.ts and write-enabled-absence.test.ts
createSignal                  // re-exported generic Signal factory
canonicalizeLocale(locale)    // re-exported locale normalizer; canonical form is LOWERCASE 'en-us' (WIRE-3)
inCategory(), isCategoryRef() // the core's (MOVE-1): t(phrase, inCategory('New', { previousCategory: 'Old' })); types CategoryRef, CategoryMoveOptions

// Route changes (HINT-13) and server messages (MSG-5)
syncNavigation(router)        // Vue Router afterEach → notifyNavigation(); returns the remover
notifyNavigation()            // the core entry point, for any other router
localeHeaders()               // FRM-6: { 'Accept-Language': <locale> } for the app's own API calls; the core's, read in the request scope (provided or run)
useServerMessage(category?)   -> Readonly<Ref<(entry: ServerMessage) => string>>  // core renderServerMessage, reactive
resolveServerMessages(body, { key } | { resolver }, pieces?), renderServerMessage(entry, category?)  // core, re-exported; resolve throws with neither

// Server rendering — `langsys-js-vue/server` (server-only entry, imports node:async_hooks)
provideRequestScope(app, scope)          // Nuxt: hand the request's scope to its Vue app (per-app injection)
renderInRequestScope(options, render)    // plain Vite SSR: open a scope, render inside scope.run
installRequestScopes()                   // give the core an AsyncLocalStorage (idempotent)
createRequestScope, currentRequestScope, setRequestScopeStorage, clearSharedCatalogs  // core, re-exported

// Build-time — `langsys-js-vue/compiler` (VAR-6)
langsysTransform              // compilerOptions.nodeTransforms entry: {{ x }} in <Translate>/<Phrase>, t(`…${x}`) → placeholders + params;
                              // inside translate="no"/data-notrans/<DontTranslate>, a data-ls-param marker instead (TOK-1)
nameVariables(exprs, taken?)  // VAR-2 names via the core's derivePlaceholderNames; expressionShape(expr); langsysCompilerOptions(opts?)

// Components
<Translate category? previousCategory? custom_id? label? tag? />  // class falls through; previousCategory (MOVE-1) never enters the id
<Phrase category? previousCategory? params? tag? />                // nested in a <Translate>, category unset takes the block's category and move (MOVE-4)
<DontTranslate tag? />

// Direct API client access (vanilla — no Vue concerns)
LangsysAppAPI
LangsysConfigurationError     // core, re-exported (WIRE-4): thrown by an explicit write without credentials, and by t() under requireCredentials

// Types — all sourced from langsys-js-typescript, re-exported for ergonomic imports
iLangsysInitConfig (the Vue-flavored one — UserLocaleStore is Signal<string>, writeGrant is WriteGrantSource)
iLangsysResponse, iCategories, iTranslations, iContentBlock, iCountry, iCountryDialCode, iCountryList,
iCurrency, iCurrencyList, iLanguageName, iLocaleData, iLocaleDefault, iLocaleFlat, iProject,
TFunction, TranslationParams, ParamPrimitive, ExtractParamKeys, ParamsFor, TArgs, Signal, WriteGrant
WriteGrantSource (the Vue-flavored one — WriteGrant | Ref<string | null | undefined>)
```

> Note on the `t()` signature: it is **`t(phrase, category?, params?)`** — phrase first.

## Essential commands

- `npm run dev` — Vite dev server with the demo in `example/`. Needs `.env` at the repo root with `VITE_LANGSYS_PROJECT_ID` and `VITE_LANGSYS_API_KEY` (see `.env.example`).
- `npm run typecheck` — `tsc --noEmit`. Should be clean before any commit. CI runs it.
- `npm ci` in a clean export (`git archive HEAD`, plus any uncommitted `package.json`/`package-lock.json`) — CI's and the publish workflow's first step. CI runs only on pushes to `main` and on pull requests, so a feature branch's lockfile meets `npm ci` at merge or release unless a gate runs it first: run it in every gate, with `typecheck` and `npm test -- --run` after it. The dev tools need Node 20.19 or later (22.12 or later on 22): Vite 7 and Vitest 4 declare it, and `.npmrc` sets `engine-strict`. The package's own `engines` is the runtime floor, Node 18, the base SDK's.
- `npm run build` — `tsup` → builds ESM + CJS + `.d.ts` to `dist/`.
- `npm run test` — Vitest's `unit` project (`vitest run --project unit`), node environment by default; DOM suites opt into jsdom per file. No API and no listening socket.
- `npm run test:contract` — the `contract` project: every `src/*-contract.test.ts`, one file at a time, against the SDK test clone through `contract-fixture/forwarder.mjs` (spec CONF-2). Needs `LANGSYS_CONTRACT_TARGET`, `LANGSYS_CONTRACT_CLONE_ROOT` and `NODE_EXTRA_CA_CERTS` (TESTING.md), and fails without them rather than skipping. The clone is shared by every SDK lane: ask SDK API on the `vue-sdk-test-clone` topic before every run, and never reseed it. `LANGSYS_CONTRACT_PASS=N` takes pass N of every file's worlds (default 0); a second run before a reseed takes the next pass.
- `npm run test:mutations` — re-applies every mutation `CONFORMANCE.md` cites and requires each to turn its check red. It runs in a temporary git worktree (HEAD plus the checkout's uncommitted changes, `node_modules` linked) and never writes to the checkout. By default it runs each mutation's unit files and lists the ones that need the clone; `-- --contract --pass N` runs those on the clone, the baseline at pass N and the j-th mutation naming a file at pass N + 1 + j of that file. Run it before claiming CONF-3, and after any edit to a file a mutation targets: a snippet that no longer matches exactly once fails the run as stale — including after Prettier rewraps a targeted line.
- `npm run test:nuxt` — packs the core (the build `node_modules/langsys-js-typescript` resolves to, or `LANGSYS_CORE=<dir>`) and this package, installs both with Nuxt into a temporary copy of `example/nuxt`, builds it, and serves it against the SDK test clone through the forwarder, as `_dev_/contract/seeds/nuxt.json`'s world in pass `LANGSYS_CONTRACT_PASS`: concurrent it/de isolation, a variable registered once as its placeholder, blocks registered from the server, the payload seed marking them `collected`. Needs the clone's variables and the network for the Nuxt install (~2 min); not part of `npm test` or CI.
- `npm run fixture` — the forwarder on `http://127.0.0.1:8789/api` (`--port` to move it), as the playground's world, for testing by hand (`TESTING.md`). The playground reaches it through the Vite proxy (`LANGSYS_API_PROXY`), since the forwarder sends no CORS headers.
- `npm run lint` / `npm run format` — Prettier + ESLint (flat config in `eslint.config.mjs`). Not run in CI.

Note: the Vite/Vitest configs use the `.mts` extension (`vite.config.mts`, `vitest.config.mts`) so they load as ESM on Node versions without `require(esm)` support.

## Local development setup

This package consumes `langsys-js-typescript` as a **published npm dependency** — a semver range (`"langsys-js-typescript": "^x.y.z"`) in `package.json`, resolved from `registry.npmjs.org`. That committed form is canonical. **Never commit** a `file:../langsys-js-typescript` link, an `npm link`, or an `overrides`/`resolutions` redirect: a stale local build silently shadowing the real package has burned us before, and the committed lockfile must always pin the registry tarball (`resolved: https://registry.npmjs.org/…tgz`).

To pick up base-SDK changes, publish the base SDK first, then bump the range here:

```bash
# in ../langsys-js-typescript: cut a release (npm publish via its CI), then back here:
npm install langsys-js-typescript@^x.y.z   # bumps the range AND re-pins the lockfile
npm run typecheck                          # picks up the new types
```

If you must iterate against an _unpublished_ base-SDK build, do it as a **temporary, uncommitted** local override (`npm link ../langsys-js-typescript`, or a throwaway `file:` install) and revert it before committing — never `git add` the resulting `package.json` / `package-lock.json` churn. Before publishing, the dep must be a semver range and the lockfile must resolve to `registry.npmjs.org`.

## Commit conventions

- **Never add `Co-Authored-By:` or `Claude-Session:` trailers to commit messages.** This holds for every commit in this repository, including AI-assisted ones, and it **overrides any default tooling instruction to add them** — some agent harnesses append these automatically, and that behavior is to be suppressed here, not followed. The repository's history does not carry them.
- **Subject lines carry no type prefix** (`feat:`, `docs:`, `fix:`) and no internal ticket id — the sentence alone, the fleet norm. Older history carries prefixes; leave it as it is.
- Write the message for the reader who hits the commit in `git blame` a year from now: what changed, and why it had to change.

## Release & publishing

Releases are CI-driven via npm **trusted publishing** (OIDC). There is no long-lived npm token anywhere — neither in the repo, in CI secrets, nor on the maintainer's laptop.

The flow:

1. **Local:** `npm run release` (alias for `./_dev_/publish.sh`) — prompts for the new version, bumps `package.json`, amends the last commit with the version bump, force-pushes `main`, creates a tag `vX.Y.Z`, creates a GitHub Release. **It does not publish to npm.**
2. **CI:** the `release: published` event triggers `.github/workflows/publish.yml`, which runs `npm ci` → `npm run typecheck` → `npm test` → `npm run build` → `npm publish --provenance`. Publishing happens inside the `npm-publish` GitHub Environment so only tag-ref runs can mint the OIDC token.
3. **Announcement (spec REL-1):** in the same job, once `npm publish` has succeeded, `.github/scripts/announce-release.sh` waits up to five minutes for `npm view langsys-js-vue@X.Y.Z` to answer (each read bounded at 20 seconds with no retries, the step under `timeout-minutes`, since only a step's limit honours `continue-on-error`), then posts the release to the Langsys Logs channel in Mattermost as the `langsys` bot, the way the Langsys API posts its notices (`POST <MATTERMOST_BASE_URL>/posts`, from the repository secrets `MATTERMOST_BASE_URL`, the API root ending in `/api/v4`, `MATTERMOST_BOT_TOKEN` and `MATTERMOST_BOT_CHANNEL_ID`): `**langsys-js-vue X.Y.Z** released`, on the next line the npm link and `https://github.com/langsys/langsys-js-vue/releases/tag/vX.Y.Z`, then, after a blank line, the release notes, cut at 3,000 code points and ending in `…` when cut; empty notes end the post at the links. It is marked `(pre-release)` when the version has a semver pre-release part, and only then: neither GitHub's pre-release flag nor an npm dist-tag decides it, since a maintenance release on an older line goes out under another dist-tag and every app on that line installs it. The links come above the notes so that a code block or list the cut leaves open runs to the end of the post and holds only notes. Nothing is appended to close it: whether a cut leaves a block open depends on CommonMark's whole reading of list items (a fence on the marker line, lazy continuation, tabs), and a closing fence written where none was open opens a block instead. Every `@all`, `@channel` and `@here`, in any letter case and with no word boundary, gets a zero-width space after the `@`, so a release never notifies the whole channel. The release is read from the event file, or, in the dry run, with `gh api repos/langsys/langsys-js-vue/releases/{latest,tags/<tag>}` into a file as `{"release": …}` (a tag with no release reads as empty notes), so both read `release.tag_name` and `release.body` alike. The notes go from that file to jq and never through an environment variable or an argument, which Linux refuses over 128 KiB, and only the 3,000-character cut meets a regular expression, which jq 1.7 runs in quadratic time. A failed post is a warning and never fails the release; no secret is ever printed, and the URL and token reach curl in a config file only the runner's user can read, not as arguments. The dry run (`DRY_RUN=true`, **Release announcement (dry run)**, `announce-dry-run.yml`) runs the same script on every push and pull request against the latest release, and by hand for a tag: it is handed only whether each secret is set (`${{ secrets.X != '' }}`), never a value, prints the message between `::stop-commands::` markers with the channel as `<MATTERMOST_BOT_CHANNEL_ID>`, says which secrets are missing and whether npm lists the version, posts nothing, and fails when it cannot read the release or build the message. `src/announce-release.test.ts` runs the script with real bash and jq behind stand-ins for npm, gh and curl, the last a stand-in Mattermost that answers 201 only to a well-formed post, and renders posts cut inside fences and list items with both of Mattermost's renderers, its fork of marked on the web and desktop (`test/fixtures/mattermost-marked.cjs`) and CommonMark in the mobile apps (`commonmark`, a dev dependency for this alone), to check the links render as links in both. `publish.yml` installs npm 11 and names no `--tag`, and npm 11 publishes without one only a plain version above every published one: it refuses a version with a pre-release part, and a maintenance release below `latest`.
4. **PR/push gate:** `.github/workflows/ci.yml` runs `typecheck` + `test` on every PR and every push to `main`, independent of the release flow.

The three trust-handshake strings must stay in sync, or CI will fail at the publish step:

- GitHub Environment name: `npm-publish`
- npm trusted publisher config: Environment name `npm-publish`, workflow filename `publish.yml`
- `.github/workflows/publish.yml`: `environment: npm-publish`

## When making changes

- **Do not reimplement base-SDK behavior here.** API client, lookup logic, missing-token flow, persistence, SSR strategies all belong in `langsys-js-typescript`. If you need to extend any of that, the change goes in the base package and we re-export.
- **Keep the components to mount/destroy glue.** The DOM walking lives in the vanilla classes in `langsys-js-typescript`. Don't fork the tokenizer here.
- **Type re-exports go through `index.ts`.** Consumers shouldn't have to reach into `langsys-js-typescript` for routine types.
- **The composables' reactivity story** depends on the base SDK re-emitting a fresh `TFunction` closure on every translations/locale change _and_ returning a stable reference between changes. If components don't update after a locale change, look at the `tSignal` subscriber wiring in `langsys-js-typescript`'s `Translations` class.
- **Always `shallowRef`, never `ref`, for signal payloads.** A deep proxy over `TFunction` or the catalog breaks identity and wastes reactivity overhead.
- **The canonical locale form is LOWERCASE `xx-yy` (WIRE-3), not `'en-US'`.** `canonicalizeLocale()`, `useCurrentLocale()` and `detectPreferredLocale()` all emit lowercase (the core's `locale.ts`). A comparison against `'en-US'` never matches, and the page renders base language, which is indistinguishable from an untranslated locale. Do not reintroduce an uppercase canonical claim anywhere in docs, doc comments, or test comments.
- **Never turn `LangsysApp` back into an enumerating wrapper.** It is a `Proxy` with exactly two overrides; enumerating methods silently drops whatever the core adds next. `src/surface.test.ts` derives the core's public surface from the resolved `.d.ts` and asserts every member is reachable, rather than naming today's methods.
- **Keep forwarded methods bound, and keep the bind cache.** `const { getCountries } = LangsysApp` worked in `0.2.1` and must keep working (`src/destructuring.test.ts`); an unbound forward throws on `this`. The cache is not an optimization — `.bind()` mints a new function per property read, so without it `LangsysApp.foo !== LangsysApp.foo` and any consumer memoizing on function identity churns silently.
- **Bind methods only, never an accessor's computed value.** `get t()` returns a `TFunction` closure that needs no receiver, and the composables' reactivity depends on its identity. Pinned by a mutation: binding accessor values too reddens the suite.
- **Never re-export the raw `writeEnabled` signal.** It is withheld on purpose (fleet ruling, applied to this binding and react together): the raw signal has no SSR or hydration protection, so handing it to consumers makes the mismatch `useWriteEnabled()` prevents reachable again. `src/write-enabled-absence.test.ts` fails if it comes back. Consumers who need the unguarded signal import it from `langsys-js-typescript` directly.
- **Never collapse `writeEnabled`'s tri-state.** `undefined` means "the server hasn't answered yet", not "read-only". Defaulting it to `false` tells a write-enabled session it can't write, which is unrecoverable without a reload, and upstream it converts "hold these misses" into "drop them". This applies to our own code as much as to consumers' — don't add a `?? false` anywhere in the read path.
- **`useWriteEnabled`'s hydration latch must stay a macrotask.** `setTimeout(0)`, not `nextTick()` / `queueMicrotask` / `Promise.resolve()`. A microtask drains inside the same hydration pass, so it reintroduces the mismatch. `src/composables.test.ts` pins this with a test that fails on a microtask latch.
- **Keep `refToWriteGrant` lazy and non-subscribing.** It must return a provider that reads on every call. Snapshotting the ref produces a grant that can never refresh — and since grants are short-lived, that passes every test that doesn't specifically check for it and then expires in production.
- **A served `<Translate>` host carries its explicit `custom_id`, and the DOM class re-creates after Vue patches.** The core stamps `data-ls-contentblock` only on mount, which never happens during SSR, so the binding stamps an explicit id in `h()` with the core's exported `CONTENT_BLOCK_MARKER_ATTR`; `marker-ssr.test.ts` checks the served attribute against the one the core's class writes. Keep the re-create watcher on `flush: 'post'`: pre-flush, switching explicit→derived let Vue's patch remove the stamp the core had just written.
- **The client hand-off is `seedCatalog(seed.catalog, seed.locale, seed)` — synchronous, before the app mounts.** `init({ initialTranslations })` applies its catalog only after an authorization round trip, so it can never seed the first client render. On the server, each request renders inside its own request scope, which holds that request's locale and catalog, so concurrent renders in different locales stay apart; a `seedCatalog()` call on the server would set process state that every request shares.
- **The app's `custom_id` goes to the core as `id`, never `customId`.** `id` renders and registers under it; `customId` adopts a stamp and registers nothing, so an explicit-id block the catalog lacks would never register (M39).
- **A translated clone is diffed in full** (`patchFlag` BAIL in `translatedToVNodes`). Its children and attributes are the translation's, not what the compiler marked dynamic; kept, a TEXT flag makes Vue patch the new children array as text, and a block holding a compiled value shows `[object Object]` after a locale or catalog change (M77).
- **Re-attach translated elements through `source`; never rebuild them from the translated copy.** The core's tree cannot carry handlers, refs or directives, and a translation can move markup (M38).
- **Every tree-path block hands the core its host when it registers, which claims it.** `registerBlock(tree, { host })` claims the host before anything else, so the DOM class of a block it is nested in never takes it over with that block's params (after hydration, an attribute value became `Foto di {name}`); the nested block registers itself, once (SRV-5, M24). A block holding a compiled variable hands its host over as a read, `register: false` (M76).
- **The template transform runs once, on the ROOT node.** Vue runs user `nodeTransforms` after its own, and its server compiler copies a component's slot children when it reaches the component; a per-element rewrite leaves the value in that copy, which is what `<Translate>` renders on the server (M42).
- **Never register a value Vue marks dynamic** (VAR-7). A slot whose compiled vnodes carry `PatchFlags.TEXT`, or `PROPS`/`FULL_PROPS` on a translatable attribute, converts with `variable: true`: rendered from the catalog through `renderBlock`, no DOM class, no registration on the server or the client, and the core's `warnUnregistered(UNREGISTERED_REASON)` (M43, M46, M51, M52). It is not a fallback: `warnUnrenderedBlock` is for component and `v-html` slots only. Raw HTML alone is content and falls back to the DOM class, which registers it; beside a compiled variable the block is served as written and registers nothing, so the slot walk never stops at a fallback (M53, M54). On the client such a block still hands the core its host, with `register: false`: a read, which claims the host, registers nothing and never rejects under `requireCredentials` (M76).
- **An author's exclusion is opaque, and a value inside one is marked, never a placeholder** (TOK-1, VAR-3). `slotToBlockNodes` reads `<DontTranslate>` (matched by identity) as the element it renders, its slot's compiled flags kept, whether `h()` gave it a slot or the children themselves (M79, M103), and `translatedToVNodes` renders the original component around the children the core rendered for it — its source, with a phrase's params filled — never its own slot, which would leave them unfilled and render a teleport twice (M87). A compiled value inside an excluded element — the core's `isTranslationExcluded`, or `NON_TRANSLATABLE_ELEMENTS` — is reported as `excluded`, apart from `variable`: `<Phrase>` registers, keyed `{m0o}{m0c}`; `<Translate>` registers nothing, because a block's content keeps excluded text as written (M80, M82). Inside a `data-ls-param` element a compiled value is marked, not a variable (M83), but only when the core's reader takes the element as a marker: `isValueMarker` asks the core's `tokenizeTree` (a marker alone in an element is its own `{NAME}` token) over the shape the block sends — the attribute as sent, no comment but a marker's, no teleport — rather than re-reading the grammar here (M90, M101, M105, M106). The transform never rewrites a value inside `translate="no"`, `data-notrans` or `<DontTranslate>` to `%name%`: it wraps it in `<span data-ls-param="NAME">`, named after the sentence's values with those names taken, so the sentence's names never move; inside code and notation, inside SVG or MathML and inside an element that holds text only (`textarea`, `title`, `option`), none of which can hold the `<span>`, and inside an element whose `translate` or `data-notrans` is bound, or that binds an object (`v-bind="attrs"`) or a dynamic argument, either of which can carry them, it leaves the value as written for the runtime to read (M81, M88, M89, M100, M102). Never copy the exclusion predicate here; read the core's.
- **A `<Phrase>` nested in a `<Translate>` is a unit of its own** (MARK-4, VAR-2). `slotToBlockNodes` reads it (by identity) as the phrase host it renders: phrase-marked, its category and previous category marked with the core's `CATEGORY_MARKER_ATTR` and `PREVIOUS_CATEGORY_MARKER_ATTR` exactly as the `<Phrase>` resolves them for itself (see the next rule), so the core's registration of the block's nested hosts records the phrase where the component does, its own params on the tree node, and its slot's content (M91, M95, M117). `translatedToVNodes` re-emits the `<Phrase>` itself, which renders and registers its own phrase (M94); a teleport inside it is its own, not the block's (M96). A compiled value it excludes is the phrase's, never the block's (M97); a translatable attribute bound on it is the block's exclusion, since the block's content keeps a nested host's attributes (M104). The transform rewrites each host in its own name space: a nested `<Phrase>` neither blocks the block's rewrite nor lends it its values (M92, M93), but what inside it would stop the block's slot walk — `v-html`, `v-text`, an `innerHTML`/`textContent` bound by name or written as a static attribute, a component, a `<slot>` — blocks the block too, since the walk enters it; its conditionals and lists are its own to render and block nothing (M107, M108). An element that sets `innerHTML` or `textContent` — bound, bound with `.camel`, or written as a static attribute, all of which Vue sets as the property — blocks a block anywhere, as `v-html` does (M109–M111); one an object or a dynamic argument binds is not seen at build time. The slot walk falls back on the property under either build's key (`innerHTML`, or a client build's `.innerHTML` or `^innerHTML`), so server and client take the same path (M112). A `<Translate>` nested in a `<Translate>` still falls back.
- **A unit that names no category takes the enclosing unit's** (MOVE-4). `<Translate>` and `<Phrase>` resolve their category through `useUnitCategory` (`components/unit-category.ts`) and provide the result to the units nested in them, through components in between: a unit whose `category` prop is absent takes the enclosing unit's category and, unless it names a `previousCategory` of its own, that unit's previous category; one that names its own category, `''` included, takes neither (M116, M118, M119). The prop's default is `undefined` for that reason; outside any unit, absent is `''`. A nested `<Phrase>` on the tree path is marked the same way by `phraseHost`, which applies `resolveUnitCategory`: unmarked when it inherits both, so the core's walk gives it the block's, and marked with the block's category beside a previous category of its own (M117). A unit nested in a block that falls back registers itself with the resolved category; the core's DOM class leaves a host the unit has claimed alone.
- **The server entry passes a scope's options to the core unchanged**, `credentials` included, so a request's render sends under its own project id and key (SRV-2, M98).
- **The init override passes `requireCredentials` through untouched.** Without credentials the app boots and renders source; with the option, `t()` throws at first use, never at boot (M84, M85).
- **Placeholder names are the core's `derivePlaceholderNames()`.** `compiler.ts` only maps a template expression onto the core's `ExpressionShape`; never name values here. The shared `var-naming-vectors.json` runs through both halves (M44). Every expression goes to the core in order, one name per occurrence, and callers take names by position: never merge expressions by source text first. A value that names itself is one placeholder wherever it repeats; an unnameable one is its own placeholder each time (`{{ a + b }}` twice is `{value}` and `{value_2}`), since its source cannot say it evaluates alike twice (M75). A call whose callee cannot be spelled (`getA()(n)`, `fmt[a](x)`) maps to a call with callee `''`, named from its arguments (M78).
- **Inside a server request scope, the components register during render.** The core defers it to `close()` and marks the block `collected` in the seed; the client, seeded with `seedCatalog(catalog, locale, seed)`, never sends it again (M47). `onMounted` never runs on a server.
- **Bindings write no console output.** A block that falls back calls the core's `warnUnrenderedBlock(reason)`.
- **`<Phrase>` lays the core's rendered host attributes over its host.** A phrase translated from the catalog comes back with `data-ls-resolved` on its host; dropped, a `<Translate>` around it that falls back takes the host over with its DOM class and registers the translation as source (M62).
- **`register()` returns the core's `registerBlock` promise, and every hook and watcher that calls it returns it too.** Vue routes a promise a lifecycle hook or watcher returns to the app's `errorHandler`, attributed to the component; under `requireCredentials` with no credentials the core rejects that promise with `LangsysConfigurationError`. Floated, it becomes an unhandled rejection (M71, M72).
- **A tree-path block registers only while its host is in the page.** `register()` returns unless `host.isConnected`: a block `<KeepAlive>` has cached would otherwise record misses at every later navigation (HINT-13; M63, M64). `onActivated(register)` registers what it shows when it comes back, which a `<KeepAlive>` toggled without a navigation needs (M65, M66).
- **Translated attributes are laid over under the vnode's own spelling, and only where changed** (`changedAttrs` in `block-vnodes.ts`). The core reads attribute names lowercased, as HTML does, so laying its copy over as returned serves an SVG's `viewBox` twice (M68). The vnode's own key can also carry a prefix: a client build keys a `.prop` binding `.title` and an `.attr` binding `^title`, where a server build keys both `title`. The walk reads every prop under its attribute name, so a server render and its hydration see the same element and a value bound that way is still a variable, and the translation goes back under the vnode's own key (M112–M114).
- **A rewritten `t()` with one non-literal extra argument decides at run time.** A string literal is the category and an object literal is params at build time; anything else is read as the core's `t()` reads it, a string as the category and an object as params, unless the object is an `inCategory()` ref, through an inline arrow whose parameters shadow nothing (M67, M123). The arrow names no global a Vue 3.4 template cannot reach, which reads one off the component: the ref's brand, the registry symbol `langsys.category`, is found through `Object.getOwnPropertySymbols` and the symbol's own constructor, never the `Symbol` global, which only Vue 3.5 allows (M129, M130).
- **Components hand the core the host that is in the page.** `registerBlock(tree, { host })` walks up from `host.parentElement` to find `data-ls-resolved`; without the host it sees no ancestor and registers already-translated text (M24, M25).
- **`syncNavigation` only times the core's `notifyNavigation()`.** It decides nothing else (BIND-1). Keep it on `afterEach`, after the URL has moved; a call before the move records misses at the old URL.
- **On the server, composables never subscribe.** Vue's server renderer never stops a component's effect scope, so a subscription made during a server render is never released; `useSignal` reads once when there is no `window` (`ssr-subscriptions.test.ts`, M33).
- **On the server, `useT`, `useCurrentLocale` and `useTranslations` read the request scope.** The scope provided to the app first (the Nuxt path, which has no async context), then the one current in the async context. Without the provided-scope read, a Nuxt render would fall back to process state, which is another visitor's (M35, M36). `REQUEST_SCOPE_KEY` is `Symbol.for(...)` because the main and server entries are separate bundles.
- **Call `scope.enter()` only in the function that renders, never in an async function the renderer awaits** — a helper, or a Nuxt plugin. Entered there, it does not reach the render: interleaved Italian and German requests serve the Italian one German (`ssr-scope.test.ts`, the pinned hazard; M37 moves a working `enter()` into a helper and turns red). Nuxt uses `provideRequestScope`.
- **Server-side `renderBlock`/`registerBlock` run inside `scope.run()`.** The core's block functions read only the async-context scope; a scope provided to the app (Nuxt) is invisible to them, and the render would serve the process catalog, another visitor's (M50). On a server outside every scope the core's `registerBlock` registers nothing, so a registration made before entering the scope is lost (M73, M74); a render with no scope never calls it.
- **A rewritten template expression drops Vue's parse of it (`exp.ast = undefined`).** With `prefixIdentifiers` — an inlined `<script setup>`, any server build — Vue has already parsed the expression and slices the new text at the old offsets, which emits broken code (M49). Function-mode compiles attach no AST, so only the inline and SSR tests catch it.
- **`useServerMessage` never reads the catalog itself.** The fallback decision is the core's `renderServerMessage()`; the composable only adds the dependency on `useT()` so a mounted list re-renders. Never pass `entry.message` as a key.
- **Anything that asks the core for the locale or catalog on the server runs inside `serverScope()`.** The core resolves the scope from the async context only; a scope provided to the app (Nuxt) is invisible to it. `useServerMessage` renders and `localeHeaders()` answers inside `scope.run` (M59, M60). `serverScope()` reads the provided scope wherever Vue can inject (`hasInjectionContext()`), so code Nuxt runs in the app's context finds it too (M61). `LangsysApp.localeHeaders()` stays the core's: the proxy keeps exactly two overrides.
- **Every phrase a developer reads is written flat (ICU-7).** The README, README-SSR, TESTING, `_dev_/*.md` and every file under `example/` write the sentence with `{placeholders}` and never a `plural`, `select` or `selectordinal`; Langsys makes the forms. ICU appears there only as what the catalog returns, as MIG-4's conversion, or as a counter-example marked `❌` beside its flat phrase, and each such passage is named in `EXEMPT` in `src/docs-icu7.test.ts`, so a new one fails `npm test` until someone names it (M115). CHANGELOG, CONFORMANCE and this file are outside the scan.
- **`contract-fixture/` and the files in `test/fixtures/` are vendored byte-exact.** Never edit or reformat them (all are in `.prettierignore`); refresh by copying from the source repo at a cited commit and re-deriving the tree id and blob.
- **Every mutation `CONFORMANCE.md` cites lives in `_dev_/mutations.mjs`.** A mutation that exists only in a commit message is a memory, not evidence (CONF-2).
- **A contract file's seed file holds a pass for every run between reseeds.** What a run writes stays on the clone, so `test:contract`, its retries, the mutation baseline and each mutation naming the file each take a pass of their own; `src/seed-files.test.ts` fails when a file's `passes` is under 3 plus the mutations naming it. A new contract file gets a seed module named after it and an index of its own (1–20). The clone reads `_dev_/contract/seeds/` as it stands at anyone's reseed, so one unchecked file there can stop every SDK's reseed: render a new or changed file outside the folder first, send it to SDK API for its dry run, and copy it in (or run `-u`) only after its OK. Until then, run the unit project with `CI=true`: otherwise Vitest writes a seed file missing from the folder as a new file snapshot, and the clone reads it. The clone takes the file at the next reseed.
- **Keep `refToLocaleSource`'s watcher on `flush: 'sync'`, in a detached effect scope.** The base SDK's Signal contract is synchronous notification; async flushes make locale changes lag a tick and can reorder against `translationsLoadingPromise` reads. The core subscribes inside `init()`, which an app may call from a component; a watcher owned by that component's scope stops when it unmounts and the SDK stops following the locale (M55).
- **`<Translate>` and `<Phrase>` re-sync with their slot after every update (`onUpdated`).** A slot can change path or content after mount: one that now converts drops any DOM class and registers its new tree; one that now falls back gets the DOM class. Rendering registers nothing, so without this a `v-if` swap or a component appearing in the slot is never registered, and a slot that turns into a component is never translated (M56–M58). Re-registration is keyed on the serialized tree, so a re-render that changes nothing sends nothing.

## Testing approach

Vitest in a `node` environment. `adapters.test.ts` covers the store/adapter contracts (including effect-scope disposal via `effectScope`); `composables.test.ts` covers `useWriteEnabled` — SSR non-subscription, hydration deferral, the tri-state, and scope teardown — by mocking only `writeEnabled` out of the base SDK and re-importing Vue through the same `vi.resetModules()` registry as the module under test (a scope from the test file's own copy of Vue would be invisible to a freshly-reset `composables.ts`, and every disposal assertion would silently pass while testing nothing); `components.test.ts` asserts the server-rendered structural contract (host tags, `translate="no"`, `data-ls-phrase`) via `vue/server-renderer` — server rendering doesn't run `onMounted`, so the vanilla handlers stay unmounted by design. DOM-level suites run under jsdom per file: `rendered.test.ts` and `route-reentry.test.ts` (real `vue-router`, including `<KeepAlive>` and param-only navigation), `marker-ssr.test.ts` (served HTML vs the core's own stamp on a plain element), and the SRV-4 hydration pair, which hydrates real server output and captures Vue's own mismatch warnings. Any case that calls `init()` gets its own file, because a second `init()` in one process is a no-op and would let the case pass without init running. The contract suites (each `*-contract.test.ts`) run against the SDK test clone, a real Langsys API, through the vendored forwarder; each takes its world with `seeds.take()`, confirms with `fx.use()` that the clone holds it as seeded, and asserts on what the API's read routes return: the catalog, each block's stored content as the project's owner reads it, and the hints the clone stored. Each absence there is paired with a presence the API stored in the same file, from a session the API accepts the action from. A clause that the SDK sends nothing, or sends something once, is counted at the transport seam beside them (CONF-2). Unit suites that need an API answer to boot use `stub-api.ts`, whose answers are evidence of nothing a server does. The live reactive path is also exercised by the `example/` playground.

**A route re-entry verdict counts only behind two controls.** Every case in `route-reentry.test.ts` first asserts that the URL moved to the new route and that a component inside `<RouterView>` re-entered `t()` at that URL; the fake `t()` records `window.location.href` per call for exactly this. Without them, a memory history (the URL never moves, so a correct re-entry captures the old URL) or a read before `router.push()` settles (nothing has re-rendered) turns a correct binding into "does not re-enter". Keep a history that moves `window.location`, keep the settle, and keep M22 and M23 red.

**Every new test must demonstrate its failing case before its passing one** — a check that cannot fail is not evidence. In practice that means either an inline positive control (adapt the same input with the naive/wrong implementation and assert it produces the bug) or a verified mutation of the implementation. The `refToWriteGrant` and `useWriteEnabled` suites do the former inline; both were additionally mutation-checked (naive `useSignal` passthrough, microtask latch, `undefined`→`false`, snapshotting adapter, eager-read adapter) and each mutation fails the suite.
