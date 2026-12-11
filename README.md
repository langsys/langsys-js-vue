# Langsys SDK - Vue

[![npm](https://img.shields.io/npm/v/langsys-js-vue.svg?style=flat)](https://www.npmjs.com/package/langsys-js-vue)
[![build](https://img.shields.io/github/actions/workflow/status/langsys/langsys-js-vue/ci.yml?style=flat)](https://github.com/langsys/langsys-js-vue/actions)
[![last commit](https://img.shields.io/github/last-commit/langsys/langsys-js-vue.svg?style=flat)](https://github.com/langsys/langsys-js-vue/commits)
[![commit activity](https://img.shields.io/github/commit-activity/m/langsys/langsys-js-vue.svg?style=flat)](https://github.com/langsys/langsys-js-vue/pulse)
[![bundle size](https://img.shields.io/bundlejs/size/langsys-js-vue?style=flat)](https://bundlejs.com/?q=langsys-js-vue)
[![types](https://img.shields.io/npm/types/langsys-js-vue.svg?style=flat)](https://www.npmjs.com/package/langsys-js-vue)
[![downloads](https://img.shields.io/npm/dm/langsys-js-vue.svg?style=flat)](https://www.npmjs.com/package/langsys-js-vue)
[![license](https://img.shields.io/npm/l/langsys-js-vue.svg?style=flat)](./LICENSE)

Langsys revolutionizes localization for apps with easy to integrate, realtime, continuous translations. Read more about Langsys Translation Manager [at the website](https://Langsys.dev/).

Integrate the Langsys Translation Manager into your Vue 3, Nuxt, or Vite applications using this SDK.

## Requirements

- **Vue 3.4+** (the reactive layer is built on `shallowRef` + effect-scope disposal).

## How it's layered

`langsys-js-vue` is a thin Vue binding over the framework-agnostic [`langsys-js-typescript`](https://github.com/langsys/langsys-js-typescript) package — which owns the API client, translation lifecycle, token discovery, DOM tokenizer, and SSR-aware token strategies. This package adds only the Vue-native concerns:

- A `LangsysApp` whose `init` accepts a `Signal<string>` (made with `createLocaleStore`, or adapted from a ref with `refToLocaleSource`) for the user locale
- Composables — `useT`, `useCurrentLocale`, `useTranslations`, `useLocaleStore` — that update components when translations or the loaded locale change
- Components — `<Translate>` (HTML content blocks), `<Phrase>` (markup-bearing phrases for pluralization), `<DontTranslate>` (never-translated regions)

If you need the SDK outside Vue (a Node script, a non-Vue web app), import from `langsys-js-typescript` directly.

## Install

```bash
npm install langsys-js-vue
```

`langsys-js-typescript` is installed automatically as a transitive dependency. `vue` is a peer dependency you already have.

## Creating a Langsys project

Visit [Langsys.dev](https://Langsys.dev/) to create your account, then create your project. Take note of your project ID and API key.

### API key permissions

- **Write key** (development): the SDK auto-creates new translation tokens and content blocks as they appear in your app.
- **Read-only key** (production): the SDK fetches translations only — no token creation, no content-block writes.

**The server decides, not the SDK, and it decides per session.** Authorization returns a `write_enabled` flag that the SDK applies; the same key can come back write-enabled from one IP and read-only from another, so the answer isn't derivable from the key you hold. Read it with [`useWriteEnabled()`](#write-gating), and note that it is _tri-state_ — there is a window before authorization lands where the answer is genuinely unknown.

A read-only session isn't necessarily silent: depending on the key's auto-discovery permission the SDK may still report the page URL so the phrases can be picked up server-side. A read-only key with discovery disallowed reports nothing at all. That lane is entirely internal to the base SDK — there is nothing to wire up here.

## Initialization

Initialize once, high in your tree. Create the user-locale store with `useLocaleStore` and pass it to `LangsysApp.init`:

```vue
<!-- src/LangsysGate.vue -->
<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { LangsysApp, useLocaleStore } from 'langsys-js-vue';

const { store } = useLocaleStore('en-US');
const ready = ref(false);
const error = ref<string | null>(null);

onMounted(() => {
    LangsysApp.init({
        projectid: import.meta.env.VITE_LANGSYS_PROJECT_ID,
        key: import.meta.env.VITE_LANGSYS_API_KEY,
        UserLocaleStore: store,
        baseLocale: 'en-US',
        debug: false,
        ssrTokenStrategy: 'client',
        // For a local/self-hosted server or a test double: apiUrl: 'http://localhost:8000/api'.
    }).then((res) => {
        if (res.status) ready.value = true;
        else error.value = res.errors?.join(', ') ?? 'Init failed';
    });
});
</script>

<template>
    <p v-if="error">Langsys init failed: {{ error }}</p>
    <p v-else-if="!ready">Loading…</p>
    <slot v-else />
</template>
```

`UserLocaleStore` is a `Signal<string>` — switch it with `setLocale(...)` (from the same `useLocaleStore` call) or `store.set('fr-FR')`, and the SDK reacts. If you'd rather keep the locale store at module scope, `const localeStore = createLocaleStore('en-US')` works too. And if your app already owns the locale in a `ref` (Pinia state, Nuxt's `useState`), adapt it with `refToLocaleSource(localeRef)` instead.

Locale identifiers are canonicalized by the base SDK: mixed-case input like `'en-US'` still works, but the canonical form is **lowercase `xx-yy`** — the form the API itself uses — so `useCurrentLocale()` and `detectPreferredLocale()` always return `'en-us'`. Compare against the lowercase form, or normalize your own values with the re-exported `canonicalizeLocale()`. Comparing a returned locale against a hard-coded `'en-US'` never matches.

> **A malformed locale tag fails silently.** `canonicalizeLocale()` can't reject bad input — it falls back to best-effort casing and returns a string either way, so a typo like `'en-USA'` or `'english'` sails through, misses the catalog, and renders base language. That looks identical to a locale you simply haven't translated yet, which is why it survives testing. Since base SDK `0.6.5`, running with `debug: true` warns when a tag isn't valid BCP 47 (silent in production). If a locale renders untranslated and you can't see why, check the tag before checking the catalog.

### Pointing the SDK at a different API server

By default the SDK talks to `https://api.langsys.dev/api`. To point it at a local instance, a staging host, or a test double, pass `apiUrl` to `init()`:

```typescript
import { LangsysApp } from 'langsys-js-vue';

await LangsysApp.init({
    projectid,
    key,
    UserLocaleStore: store,
    apiUrl: 'http://localhost:8000/api',
});
```

`apiUrl` is applied inside `init()`, **before** it authorizes, in the same call that consumes it — so there is no ordering to get wrong. Prefer it.

`LangsysAppAPI.setBaseUrl()` still exists, but it only works **before** `init()`. Called afterwards, it leaves the SDK permanently inert: `init()` has already authorized against the default host and failed, nothing throws, and no later change recovers it.

### Without credentials

`init()` without a project id, a key or a locale store resolves `{ status: false }` and leaves the client unconfigured; `LangsysApp.isConfigured()` reports it. The page still renders: `useT()`, `<Translate>` and `<Phrase>` show the text as written, and nothing is sent. A block registration resolves skipped with the reason `not-configured`, and an explicit write through `LangsysAppAPI` throws `LangsysConfigurationError`.

To fail loudly instead, pass `requireCredentials: true`: `t()`, and so every `useT()` call in a template, throws `LangsysConfigurationError`, which reaches your `app.config.errorHandler`. `<Translate>` and `<Phrase>` never throw from a render: they show the text as written and report the same error to `app.config.errorHandler` when their registration fails. A block whose slot holds a component or `v-html`, which the base SDK's DOM class translates, reports it as a rejected promise.

### SSR token strategy

`ssrTokenStrategy` (default `'client'`) controls when missing tokens are sent during server rendering:

- `'client'` — tokens collected on the server are flushed from the client after hydration. Best for performance.
- `'server'` — tokens are registered from the server when the request scope closes, when the key may write. Best for reliability and immediate registration.
- `'auto'` — registered from the server when there are fewer than 5; otherwise left to the client.

## Write gating

`useWriteEnabled()` reports whether the current session may register content, as computed by the server:

```vue
<script setup lang="ts">
import { useWriteEnabled } from 'langsys-js-vue';

const writeEnabled = useWriteEnabled();
</script>

<template>
    <span v-if="writeEnabled === undefined">Checking…</span>
    <span v-else-if="writeEnabled">Editing enabled</span>
    <span v-else>Read-only</span>
</template>
```

### The tri-state is load-bearing

| Value       | Meaning                                                                                                     |
| ----------- | ----------------------------------------------------------------------------------------------------------- |
| `undefined` | Authorization hasn't landed yet. **Not** the same as read-only.                                             |
| `false`     | Read-only session. The SDK may report the page URL instead, subject to the key's auto-discovery permission. |
| `true`      | This session registers content directly.                                                                    |

> **Never write `writeEnabled ?? false`, `!writeEnabled`, or `v-if="!writeEnabled"` against this value.** Collapsing `undefined` into `false` tells a write-enabled session it is read-only, and it is unrecoverable without a full reload — nothing re-runs the decision. It also discards tokens: upstream, `undefined` means "hold these misses until we know", so treating it as `false` drops phrases that would have registered a moment later. Branch on all three states, or gate on `writeEnabled === true` and render a neutral state for the rest.

The composable is SSR-safe. During server rendering it reports `undefined` without subscribing (the underlying signal is a process-wide singleton, and it is only ever written client-side); during hydration it publishes `undefined` — matching what the server rendered — and adopts the real value on the next macrotask, so a Nuxt app whose authorization resolves in an awaited plugin doesn't hydrate into a mismatch. Components mounted later, after a client-side navigation, read through immediately with no flash.

`useWriteEnabled()` is the only access path this package provides. The core's raw `writeEnabled` signal is **deliberately not re-exported**: it has none of the SSR or hydration protection described above, so reading it directly reintroduces exactly the mismatch the composable exists to prevent. If you genuinely need the unguarded signal, import it from `langsys-js-typescript` directly and take on that timing yourself.

### Write grants (login-walled apps)

If writes should only be possible once a user has authenticated, pass a short-lived grant. It travels as an `X-Write-Grant` header and the server folds it into the `write_enabled` decision.

```typescript
import { ref } from 'vue';
import { LangsysApp, setWriteGrant } from 'langsys-js-vue';

const grant = ref<string | null>(null);

await LangsysApp.init({
    projectid,
    key,
    UserLocaleStore: store,
    writeGrant: grant, // a ref, a provider function, or a bare token string
});

// After login — the ref form needs no further call:
grant.value = tokenFromLogin;

// Or set it imperatively, which re-authorizes and awaits the new decision:
await LangsysApp.setWriteGrant(tokenFromLogin);
```

**Prefer the ref or the provider function over a bare string.** Grants are short-lived. A ref or a function is read fresh for every request, so rotating the token takes effect on the very next call; a string is a snapshot captured at `init()` and will eventually expire mid-session. A ref is adapted into a provider for you by `refToWriteGrant` — the write-grant analog of `refToLocaleSource`.

`setWriteGrant()` re-authorizes so the server re-evaluates the session, then applies the returned `write_enabled`. `await` it if you need to know the session flipped. Misses that occur after it lands register directly; earlier ones were already handled by the discovery lane.

## Using translations

### `useT()` — the everyday API

`useT()` returns the current translation function as a reactive ref, updating the component whenever translations or the loaded locale change.

```vue
<script setup lang="ts">
import { useT } from 'langsys-js-vue';

const t = useT();
</script>

<template>
    <h1>{{ t('Welcome to my app', 'UI') }}</h1>
    <p>{{ t('Hello, {name}!', 'UI', { name: 'Sarah' }) }}</p>
</template>
```

In templates the ref auto-unwraps, so `t(...)` calls the function directly. In script code, call `t.value(...)`.

The translation function signature is **`t(phrase, category?, params?)`**:

```typescript
t('Save'); // no category, no params
t('Save', 'UI'); // categorized
t('Hello, {name}!', { name: 'X' }); // no category, with params
t('Hello, {name}!', 'Greetings', { name: 'X' }); // category + params
```

The **phrase itself is the lookup key** _and_ the base-language default — there's no separate keys file to maintain. The first render of a phrase registers it in the Translation Manager (when using a write key); from then on, translations are fetched and rendered automatically as locales change.

#### Interpolation

Curly-brace placeholders are substituted from the params argument:

```typescript
t('You have {count} new messages', 'Notifications', { count: 3 });
```

Placeholder names are extracted from the phrase at compile time and **type-checked**: omitting a required key or adding an extra one is a TypeScript error.

```typescript
t('You have {count} new messages', 'Notifications', {});
// ❌ Property 'count' is missing in type '{}'

t('You have {count} new messages', 'Notifications', { count: 3, extra: 'x' });
// ❌ Object literal may only specify known properties, and 'extra' does not exist
```

Allowed value types: `string | number | Date | boolean`. Values are locale-formatted: numbers go through `Intl.NumberFormat` (`1234.5` → `1.234,5` in `de-DE`) and `Date` values through `Intl.DateTimeFormat` with the medium date style. Pass a string to opt out of formatting. Formatting always uses the catalog locale (falling back to `en`), never the host's default locale, so server and client render identically.

#### Plurals and gender: write the sentence flat

**Never write ICU.** Write the sentence as it reads, with the count or the name as a `{placeholder}`, and pass the value as a param. Langsys makes each language's plural and gender forms, the base language included:

```typescript
t('You have {count} new messages', 'Inbox', { count }); // ✅
t('{count, plural, one {# new message} other {# new messages}}', 'Inbox', { count }); // ❌ ICU written by hand
```

Langsys makes the forms once it has checked the phrase: a translation run checks its own phrases, and an hourly check covers any phrase a run missed. Until then the base language shows the sentence as written. The catalog holds the forms as ICU MessageFormat. Every request carries `X-Langsys-Capabilities: icu`, and `t()` renders the form the count selects with the plural rules of the loaded catalog's locale (Russian's four categories, Arabic's six). Your code passes the same params in every language. A count and the noun it inflects belong in one phrase, or no plural form can reach the noun. Numbers format the same inside a form as outside one.

A sentence that says something different at zero is its own phrase, chosen in code, and so is a sentence that differs in the source language itself:

```vue
<p>{{ count === 0 ? t('Your inbox is empty.', 'Inbox') : t('You have {count} new messages', 'Inbox', { count }) }}</p>
```

In a language with grammatical gender, Langsys can turn a plain `{name}` into `{name_gender, select, …}` in the translation. Pass `name_gender` (`'female'`, `'male'` or `'other'`) beside `name` when you know it. `t()` types it as an optional param for every placeholder, `<Translate>` and `<Phrase>` take it in `params` as it is, and without it the `other` form renders:

```typescript
t('{name} has been invited', 'Team', { name: 'Ana', name_gender: 'female' });
```

#### Categorization disambiguates context

Different categories give the _same_ phrase different translations:

```vue
<strong>{{ t('Home', 'Main Menu') }}</strong>
<!-- "Inicio" in Spanish -->
<strong>{{ t('Home', 'Home repairs') }}</strong>
<!-- "Hogar" in Spanish -->
```

Without categorization, "Home" would only have one translation — which can't work for both contexts. Langsys's philosophy is _translate once, use everywhere_; categorize when the same phrase legitimately means different things.

A good rule for category names: the module or feature the phrase lives in (`Account`, `Errors`, `Checkout`, `UI`).

### `<Translate>` — HTML content blocks

For larger blocks of HTML where the structure should be preserved for the translator:

```vue
<script setup lang="ts">
import { Translate } from 'langsys-js-vue';
</script>

<template>
    <Translate category="Blog" tag="article">
        <h1 class="title">My article title</h1>
        <p>My content <strong>is the best</strong> when internationalized by Langsys.</p>
        <p>Translators see this exactly as users do — same styling, same structure.</p>
    </Translate>
</template>
```

The component:

- Recursively tokenizes text nodes and translatable attributes: user-visible text (`placeholder`, `alt`, `title`, `label`), the ARIA strings a screen reader speaks (`aria-label`, `aria-placeholder`, `aria-description`, `aria-valuetext`, `aria-roledescription`) — worth knowing these exist, since an untranslated `aria-label` has no visible symptom and won't be caught by looking at the page — and form validation messages (`data-error`, `data-error-message`, `data-validation-message`, `data-invalid-message`, `data-required-message`, `data-pattern-message`). Those come from `TRANSLATABLE_ATTRIBUTES` in `langsys-js-typescript`, which grows over time — treat the list as illustrative, not exhaustive.
- Translates `value` only where it is a label rather than data: on `<button>`, and on `<input type="submit">` / `<input type="button">`. Every other input type is left alone, so a text field's value is never rewritten. This is a separate mechanism from the attribute list above (`VALUE_TRANSLATABLE_ELEMENTS` / `VALUE_TRANSLATABLE_INPUT_TYPES`) — `value` does **not** appear in `TRANSLATABLE_ATTRIBUTES`.
- Translates `<option>` text.
- Captures semantic CSS so translators see the styled appearance in the Translation Manager.
- Registers the whole thing as a **content block** that translators handle as one unit while still translating the individual phrases inside.
- Auto re-translates on locale change.

`<Translate>` renders its content through the base SDK's block renderer, the same way on the server and in the browser: the served HTML carries the translation and the block's id, and the browser takes it over without a hydration mismatch. Keep its children plain markup — prose, marketing copy, CMS-rendered articles, forms with placeholders. A slot holding a component (other than `<DontTranslate>` and `<Phrase>`, which are read as the elements they render) or `v-html` cannot be rendered that way: it is served as source text, with only an explicit `custom_id` stamped, and translated in the browser after mount (the base SDK logs a warning once). For dynamic per-string values that Vue owns, use `useT()`.

```vue
<!-- CMS content goes through Translate as-is -->
<Translate category="News" tag="div">
    <div v-html="article?.content ?? ''" />
</Translate>
```

#### Runtime values with `params` — write placeholders as `%name%`

`<Translate>` accepts a `params` prop for runtime interpolation across its content — text nodes, translatable attributes, and `<select>` options. In markup, **write placeholders with percent delimiters (`%name%`), not `{name}`**:

```vue
<Translate category="Dashboard" tag="section" :params="{ name: user.name, count: unread }">
    <p>Welcome back, %name%. You have %count% new messages.</p>
</Translate>
```

Why `%name%`: the base SDK normalizes `%name%` back to canonical `{name}` at capture time, so **translators still only ever see `{name}`** and both spellings register the same content block. A single `{name}` actually works in Vue markup (Vue only consumes `{{ }}`, not single braces) — but `%name%` is the portable form the React/Svelte bindings require too, and it avoids the `{{ }}` collision entirely. Only identifiers between the percents match (`%[A-Za-z_][A-Za-z0-9_]*%`), so literal `%` in prose ("50% off", "width: 100%") is left untouched. To keep a _literal_ `%WORD%` (e.g. a Windows env var like `%PATH%` in docs text), wrap it in `<DontTranslate>`. The `params` prop is reactive — a changed `count` re-renders via the base SDK's `setParams()`. Placeholders inside `$t()` stay single-brace `{name}` (they live in a JS string, no collision).

**Debug mode catches the `{{ name }}` mistake.** The trap in Vue is reaching for the interpolation you use everywhere else:

```vue
<!-- WRONG — Vue substitutes {{ name }} before Langsys ever sees the text -->
<Translate :params="{ name: user.name }">
    <p>Welcome back, {{ name }}.</p>
</Translate>
```

Slot content is compiled by the **parent** component's template compiler, so `{{ name }}` is already replaced with its value by the time `<Translate>` mounts and hands the DOM to the SDK. The token registers with the name baked in, no placeholder survives, and `params` silently does nothing. With `debug: true` the base SDK (≥ 0.4.3) now flags it:

```
<Translate> received params with no matching placeholder in its content: %name%.
If you wrote {name} or {{ name }} in markup, your framework's template compiler
substituted it before Langsys saw the text — write %name% instead.
```

The check fires for `<Translate>` and `<Phrase>`, counts a param as used where its `{name}` or `%name%` appears (and a `name_gender` param wherever `{name}` does), re-runs only when the params _key set_ changes (a ticking count won't spam), and is silent in production. Note the warning names both brace spellings because it's shared across bindings — in Vue only `{{ }}` is eaten; a single `{name}` survives and works, so it never trips this warning.

`<Translate>` props: `category?`, `previousCategory?` ([moving content](#moving-content-to-another-category)), `custom_id?`, `label?`, `tag?` (defaults to `translate`), `params?`. `class` and other attributes fall through to the host element.

### `<Phrase>` — markup-bearing phrases (pluralization)

Keeps a run that contains inline markup as **one** translatable phrase — so a count variable stays next to the noun it pluralizes, and the translator sees the whole sentence:

```vue
<script setup lang="ts">
import { Phrase } from 'langsys-js-vue';
</script>

<template>
    <Phrase category="ProductCard" :params="{ n: reviewCount }"> Based on %n% <strong>reviews</strong> </Phrase>
</template>
```

The inline elements never reach the translator — they're replaced with neutral markup tokens (`{m0o}`…`{m0c}`) and the real framework-owned elements are reconstituted around the translated text at render. This is also what lets reordering languages move emphasis correctly (`<span>White</span> House` → `Casa <span>Blanca</span>`). Pass interpolation values via `params`; keep the markup children static.

> Write the placeholder as `%n%` (the base SDK normalizes it to `{n}` at capture). A single `{n}` also passes through in Vue templates since Vue only consumes `{{ }}` — but `%n%` is the portable form shared with the React/Svelte bindings. Writing `{{ n }}` here fails the same way it does in `<Translate>`, and [debug mode flags it](#runtime-values-with-params--write-placeholders-as-name).

`<Phrase>` props: `category?`, `previousCategory?` ([moving content](#moving-content-to-another-category)), `params?`, `tag?` (defaults to `span`). `class` falls through to the host.

### `<DontTranslate>` — never-translated regions

Marks content that must be preserved verbatim (brand names, domains, code):

```vue
Built with
<DontTranslate>Kangen®</DontTranslate>
on
<DontTranslate>langsys.dev</DontTranslate>
```

Renders the host with `translate="no"`, which the base SDK's tokenizer and renderer already honor — the content is never tokenized, registered, or replaced.

A value printed inside it, or inside any `translate="no"` or `data-notrans` element, is no part of the sentence around it:

```vue
<Phrase category="Account">Signed in as <DontTranslate>{{ user.email }}</DontTranslate> today</Phrase>
<!-- registers "Signed in as {m0o}{m0c} today" for every user, and shows each user's address -->
```

A `<Phrase>` keys the excluded element as an empty markup pair, whatever it holds, and renders its content as written. In a `<Translate>`, the [compiler transform](#variables-in-text) marks the value, so the block stores `{email}` in its content instead of the address; without the transform a block holding such a value registers nothing, since its content keeps excluded text as written.

`<DontTranslate>` props: `tag?` (defaults to `span`). `class` falls through to the host.

### Moving content to another category

A category is part of what identifies a phrase or a block, so text moved into a better category would register as new content and be translated, and charged for, again. Name the category it was registered under before, and its translations follow it instead:

```vue
<script setup lang="ts">
import { inCategory, useT } from 'langsys-js-vue';
const t = useT();
</script>

<template>
    <button>{{ t('Buy now', inCategory('Checkout', { previousCategory: 'Header' })) }}</button>

    <Translate category="Checkout" previous-category="Header"><p>Free returns for 30 days</p></Translate>
    <Phrase category="Checkout" previous-category="Header">Read the <a href="/terms">terms</a></Phrase>
</template>
```

`inCategory()` goes where the category goes in `t()`; `<Translate>` and `<Phrase>` take `previousCategory` as a prop, and so does a `<Phrase>` nested in a `<Translate>`. `previousCategory: ''` says the content had no category before; unset or `null` says it did not move. It is sent once, on the registration of the content under its new category: Langsys copies the old item's translations instead of translating it again, and retires the old item (still served to app versions that ask for it, left out of the Translation Manager and stats). Until the catalog holds the content under its new category, the old category's translation renders, and the host says so with `data-ls-previous-contentblock` (a block) or `data-ls-previous-category` (a phrase). The previous category never changes a block's id. Once the content is in the catalog under its new category the option does nothing and can be deleted.

A `<Phrase>` or `<Translate>` nested in a `<Translate>` (or in a `<Phrase>`) that names no `category` of its own takes the enclosing one's category and previous category: it moves with the block. One that names its own category, `category=""` included, takes neither and moves only with its own `previousCategory`. One that names a `previousCategory` but no category takes the block's category and its own previous category. This holds through components in between, on the server and in the browser.

```vue
<Translate category="Checkout" previous-category="Header">
    <p>Free returns for 30 days</p>
    <Phrase>Read the <a href="/terms">terms</a></Phrase>
    <!-- registers under Checkout, moved from Header -->
    <Phrase category="Legal">Read the <a href="/privacy">privacy policy</a></Phrase>
    <!-- registers under Legal, unmoved -->
</Translate>
```

Naming a previous category moves every use of that text in that category, so move them all in the same release.

### Already-translated regions — `data-ls-resolved`

When a server has already rendered part of a page in the visitor's locale, mark that region so the SDK does not mistake the translated text for new source phrases:

```vue
<div data-ls-resolved="es-es">
    <!-- server-rendered, already in Spanish -->
    <Translate category="Marketing"><p>{{ serverText }}</p></Translate>
</div>
```

`<Translate>` and `<Phrase>` inside a marked element register nothing and report nothing; the nearest marked ancestor decides, so the marker can sit anywhere above them. `data-ls-resolved="false"` on a nearer element opts a region back out. A block keeps its `custom_id` and still translates on a later render — the marker says the text is not source, not that it is untranslatable (that is `<DontTranslate>`).

The marker governs DOM content — `<Translate>`, `<Phrase>` and content blocks. `useT()` is outside it by design: a `t()` call's argument is source text your code supplies, not text a server rendered, so it is discovered wherever the component renders. Render server-translated text through `<Translate>` or `<Phrase>`. The project setting that stops discovery on pages loaded in a translated locale covers `t()` too.

## Variables in text

A value from a variable is a `{placeholder}` in the phrase, never part of it: `Hello {name}` is one phrase for every user, and langsys can give it plural and gendered forms. A compiled template hands `<Translate>` the text with the value already in it, so turn on the compiler transform — one line:

```ts
// vite.config.ts
import vue from '@vitejs/plugin-vue';
import { langsysTransform } from 'langsys-js-vue/compiler';

export default { plugins: [vue({ template: { compilerOptions: { nodeTransforms: [langsysTransform] } } })] };
```

```ts
// nuxt.config.ts
import { langsysTransform } from 'langsys-js-vue/compiler';

export default defineNuxtConfig({ vue: { compilerOptions: { nodeTransforms: [langsysTransform] } } });
```

It rewrites each `{{ … }}` inside `<Translate>` and `<Phrase>`, and each ``t(`…${x}…`)`` in a template, into a placeholder and a param:

```vue
<Translate category="Cart"><p>You have {{ items.length }} items</p></Translate>
<!-- registers "You have {items_count} items", params { items_count: items.length } -->
```

The other arguments of such a `t()` call keep their meaning, written literally or held in a variable: a string is the category, an object is params laid over the derived ones.

Names come from the expression, derived by the base SDK so every Langsys SDK names a value alike: `firstName` → `first_name`, `user.name` → `name`, `items.length` → `items_count`, `price.value` → `price`, `formatDate(order.date)` → `date`, `getA()(n)` → `n`; clashing names take their previous segment (`a_name`, `b_name`). An expression with no name — `a + b`, a ternary — becomes `value` with a build-time warning; name it yourself with `%name%` and `:params`, which always win. A block holding `v-if`, `v-for`, `v-html` (or `innerHTML` or `textContent` bound by name or written as a static attribute), a component or a `<slot>` is left as written.

**Without the transform**, a block whose compiled template puts a value into its text, or into a translatable attribute such as `:alt` or `:title`, registers nothing: it renders what the catalog already holds for its text, on the server and in the browser, and the base SDK notes it once in debug mode, naming the transform to enable. Raw HTML is content, not a variable: a block whose only dynamic part is `v-html`, a CMS field say, registers that HTML's text after mount, with or without the transform; one that also interpolates a value registers nothing. Nothing per-user is ever registered. Render functions written by hand (`h()`, JSX) carry no such signal, so write the placeholder and pass the param yourself: `h(Translate, { params: { name } }, () => 'Hello %name%')`, and `t('Hello {name}', { name })` in script. A value inside a `translate="no"` element is marked rather than named: `h('span', { 'data-ls-param': 'email' }, email)`.

Inside `translate="no"`, `data-notrans` or `<DontTranslate>`, the transform wraps a value in that marker instead of a placeholder, named after the sentence's own values so their names never change: `Hi {{ name }}, or <span translate="no">{{ name }}</span>` registers `Hi {name}, or` and stores `{name_2}` in the excluded span. Inside code and notation (`<math>`, `<script>`), inside SVG, inside an element that holds text only (`<textarea>`, `<option>`), and inside an element whose `translate` is bound (`:translate="mode"`), or that binds an object (`v-bind="attrs"`) or a dynamic argument, either of which can carry it, a value is left as written, and a block holding one registers nothing; a phrase still registers when the element turns out excluded.

## Asking your own API for the user's language

`localeHeaders()` returns the request header for the locale the user chose, `{ 'Accept-Language': 'es-es' }`, so your own API calls ask for that language rather than the browser's default. On the server it names the request scope's locale. In Nuxt, where the scope is provided to the app, call it in `setup()` or in code Nuxt runs in the app's context, such as a plugin or route middleware.

```typescript
import { localeHeaders } from 'langsys-js-vue';

await fetch('/api/orders', { headers: { ...localeHeaders() } });
```

It is also `LangsysApp.localeHeaders()`, which on the server sees only a scope the render runs in (`renderInRequestScope`, `scope.run`), not one provided to the app.

## Route changes (Vue Router)

A component that stays mounted across a navigation — a header, a nav, a footer, or a child of a route component that Vue Router reuses when only a param changes — does not re-render, so it never records its untranslated phrases against the new page. Wire the router once so every navigation re-enters the SDK:

```ts
import { createRouter, createWebHistory } from 'vue-router';
import { syncNavigation } from 'langsys-js-vue';

const router = createRouter({ history: createWebHistory(), routes });
syncNavigation(router);
```

`syncNavigation` calls the base SDK's `notifyNavigation()` from `router.afterEach`, once the URL has moved, and skips failed or aborted navigations. It returns the hook's remover. With another router, call `notifyNavigation()` from its after-navigation hook yourself.

## Migrating from i18n keys

An app on vue-i18n or i18next (`t('checkout.submit')`) can move to Langsys without rewriting its call sites. Keep the source-language file and hand it to `LangsysApp.init` as `legacyKeys`:

```ts
import en from './locales/en.json';

LangsysApp.init({
    projectid,
    key,
    UserLocaleStore: store,
    legacyKeys: [{ name: 'en.json', format: 'vue-i18n', data: en }],
});
```

```vue
<template>
    <button>{{ t('checkout.submit') }}</button>
    <!-- "Pay now", registered under the category "checkout" -->
    <p>{{ t('Welcome back!') }}</p>
    <!-- not a key: literal source text, as always -->
</template>
```

`t()` resolves its argument as a key first. A key the file holds becomes its value, and that value, never the key, is the phrase Langsys registers and translates, so a later codemod can inline the English and delete the file without moving an id. The key's first segment is the category unless the call passes one. An argument the file doesn't hold is literal source text.

Values are converted to Langsys syntax as they are read: `{{name}}` becomes `{name}`, and vue-i18n's `car | cars` and i18next's `items_one` / `items_other` keys become plurals, whose argument is `count`, so pass `{ count }`. Formats are `i18next`, `vue-i18n` and `plain` (the default); any other makes `init()` throw a `LegacyFormatError` naming the file. A value the conversion can't express registers exactly as written and logs a warning naming the file and key. `namespace` makes a per-namespace file answer only keys under that prefix, with the namespace as their category, and with several files the first that holds a key answers. Leave `legacyKeys` unset once the migration is done, and `t()` does no key lookup at all. The full rules are in [langsys-js-typescript's README](https://github.com/langsys/langsys-js-typescript#migrating-from-i18n-keys).

**Numbers are formatted for the locale.** vue-i18n and i18next print a number param as it is; Langsys formats it with the locale's grouping, so `t('footer.copyright', { year: 2026 })` on `© {year} …` shows `© 2,026` in English and `© 2 026` in French. Pass a year, an ID or an order number as a string (`{ year: '2026' }`) to keep it as written.

**Keep the translations you already have.** Before deleting `es.json`, `fr.json` and the rest, import them once, so they show in the Translation Manager as human translations instead of being machine-translated again. The import runs in Node, in a build step or a shell, because it needs a key that can write, which never belongs in a browser:

```sh
# LANGSYS_PROJECT_ID and LANGSYS_API_KEY come from the environment: a CI secret, or an env file the shell loads.
npx -p langsys-js-typescript langsys-import \
    --source src/locales/en.json --target es-es=src/locales/es.json --target fr-fr=src/locales/fr.json --format vue-i18n
```

Each key registers as the phrase `t()` registers for it, with each target file's value for the same key as its translation. A target value the conversion can't express, and anything past the organization's human-translation word limit, is left for machine translation, and the command lists or counts it. `--dry-run` lists what would be sent, with no key and no request. The same import is `importLegacyTranslations()` from `langsys-js-typescript/import`, and [langsys-js-typescript's README](https://github.com/langsys/langsys-js-typescript#keeping-the-translations-you-already-have) has the rest of its options.

## Server messages

Validation errors and system messages stay in your framework's own error format. A Langsys server SDK attaches translatable entries beside them — `{ template, params?, message, field?, code? }` — under a key you configure (the Laravel binding uses `langsys_errors`). Render them with `useServerMessage()`:

```vue
<script setup lang="ts">
import { resolveServerMessages, useServerMessage } from 'langsys-js-vue';

const props = defineProps<{ body: unknown }>();
const render = useServerMessage();
</script>

<template>
    <p v-for="(entry, i) in resolveServerMessages(body, { key: 'langsys_errors' })" :key="i">{{ render(entry) }}</p>
</template>
```

`render(entry)` shows the template's translation, filled from `entry.params` (a count param selects its plural branch), when the catalog has one, and the server's own `entry.message` otherwise — no SDK initialized, no catalog loaded, a template not translated yet, or an entry that carries only a message. It re-renders on locale and catalog changes. `entry.field` and `entry.code` are your framework's own, passed through unchanged; branch on them, never on the text.

`resolveServerMessages(body, { key })` reads the entries only from the dotted path you name, and never searches the rest of the body; pass `{ resolver }` instead to map a body yourself, and `pieces` if your entries use other names for their pieces. It throws when given neither `key` nor `resolver`, and never changes the body. Templates are looked up under the `messagesCategory` passed to `init()` (default `Errors`), which must match the category the server registers them under; `useServerMessage(category)` overrides it per call.

**Inertia.** A server binding that redirects after a failed form keeps the entries in the session and shares them as a page prop beside the framework's own `errors`, which it leaves untouched. The destination page resolves them from its props by the same key:

```vue
<script setup lang="ts">
import { usePage } from '@inertiajs/vue3';
import { resolveServerMessages, useServerMessage } from 'langsys-js-vue';

const page = usePage();
const render = useServerMessage();
</script>

<template>
    <p v-for="(entry, i) in resolveServerMessages(page.props, { key: 'langsys_errors' })" :key="i">
        {{ render(entry) }}
    </p>
</template>
```

## Composables & reactive primitives

| Export                                          | Type                                                    | Notes                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `useT()`                                        | `() => Readonly<ShallowRef<TFunction>>`                 | Updates on translations/locale change. Template: `{{ t('Phrase', 'Cat', params?) }}`; script: `t.value(...)`.                                                                                                                                                                                                                                                                             |
| `useCurrentLocale()`                            | `() => Readonly<ShallowRef<string>>`                    | The locale whose translations are currently loaded (lags the user-selected locale until the fetch completes).                                                                                                                                                                                                                                                                             |
| `useTranslations()`                             | `() => Readonly<ShallowRef<iCategories>>`               | Raw translation catalog. Rarely needed in app code.                                                                                                                                                                                                                                                                                                                                       |
| `useLocaleStore(initial?)`                      | `() => { locale, setLocale, store }`                    | Creates a user-locale `Signal<string>`, reads it reactively, returns a setter. Pass `store` to `init`.                                                                                                                                                                                                                                                                                    |
| `useWriteEnabled()`                             | `() => Readonly<ShallowRef<boolean \| undefined>>`      | Server-computed write capability. **Tri-state** — `undefined` means "not yet known", never read it as `false`. SSR- and hydration-safe. See [Write gating](#write-gating).                                                                                                                                                                                                                |
| `useSignal(signal)`                             | `<T>(s: Signal<T>) => Readonly<ShallowRef<T>>`          | Low-level: subscribe the current scope to any base-SDK signal.                                                                                                                                                                                                                                                                                                                            |
| `createLocaleStore(initial?)`                   | `(s?: string) => Signal<string>`                        | Make a user-locale store outside components (module scope).                                                                                                                                                                                                                                                                                                                               |
| `refToLocaleSource(ref)`                        | `(r: Ref<string>) => Signal<string>`                    | Adapt an existing Vue ref (Pinia, `useState`) into the SDK's locale-store contract.                                                                                                                                                                                                                                                                                                       |
| `refToWriteGrant(ref)`                          | `(g?: WriteGrantSource) => WriteGrant \| undefined`     | Adapt a Vue ref holding a write grant into the provider the SDK reads per request. Applied for you by `init` / `setWriteGrant`.                                                                                                                                                                                                                                                           |
| `useServerMessage(category?)`                   | `() => Readonly<Ref<(entry: ServerMessage) => string>>` | Render server message entries; the template's translation or the server's `message`. See [Server messages](#server-messages).                                                                                                                                                                                                                                                             |
| `syncNavigation(router)`                        | `(r: NavigationSource) => () => void`                   | Re-enter the SDK after every Vue Router navigation. See [Route changes](#route-changes-vue-router).                                                                                                                                                                                                                                                                                       |
| `setWriteGrant(grant)`                          | `(g?: WriteGrantSource) => Promise<void>`               | Supply or replace the grant after `init()`; re-authorizes and applies the new decision. Also available as `LangsysApp.setWriteGrant`.                                                                                                                                                                                                                                                     |
| `t` / `currentlyLoadedLocale` / `sTranslations` | `Signal<…>`                                             | Raw signals for direct subscription outside Vue. In components, prefer the composables. **`t` is a `Signal<TFunction>`, not a callable** — it is the base SDK's `tSignal` re-exported under the name `t`, so call it as `t.get()('Phrase', 'Cat', params?)`. A bare `t('Phrase')` throws `t is not a function`. `writeEnabled` is **not** among them — see [Write gating](#write-gating). |
| `canonicalizeLocale(locale)`                    | `(s: string) => string`                                 | Normalize a locale identifier to the canonical **lowercase** wire form (`'en-US'` → `'en-us'`) — the same normalization the SDK applies internally.                                                                                                                                                                                                                                       |

## Server-Side Rendering (Nuxt)

Each server request renders inside its own request scope from the base SDK, so concurrent requests in different locales never see each other's text. The server helpers are in `langsys-js-vue/server`: `provideRequestScope(app, scope)` for Nuxt, `renderInRequestScope(options, render)` for plain Vite SSR. Hand the client `scope.seed()` and call `LangsysApp.seedCatalog(seed.catalog, seed.locale, seed)` **synchronously, before the app mounts**, so the first client render matches the served HTML. `<Translate>` and `<Phrase>` serve their translations too, except a block whose slot holds a component or `v-html`, which is served as source text and translated in the browser.

📖 **See [README-SSR.md](./README-SSR.md)** for a complete Nuxt walkthrough.

## Utilities

`LangsysApp` exposes localized helpers (call them from lifecycle hooks / event handlers):

```typescript
import { LangsysApp, type iCountryList, type iCurrencyList, type iLocaleDefault } from 'langsys-js-vue';

const countries: iCountryList = await LangsysApp.getCountries(); // [{ code: "US", label: "United States" }, ...]
const dialCodes = await LangsysApp.getDialCodes(); // [{ country_code: "US", dial_code: "+1", name: "United States" }, ...]
const currencies: iCurrencyList = await LangsysApp.getCurrencies(); // [{ code: "USD", name: "US Dollar", symbol: "$", ... }, ...]
const locales: iLocaleDefault = await LangsysApp.getLocales(); // { "English": [{ code: "en-US", name: "English (US)" }, ...], ... }
const localeName = await LangsysApp.getLocaleNameWithLookup('es-ES', true, 'fr-FR'); // "espagnol"
```

`getLocaleName()` (the synchronous variant) only reads an in-memory cache, populated once `await LangsysApp.getLocalesData(inLocale)` — or a `getLocaleNameWithLookup()` call — has settled for that display locale. Called before that, it warns and returns `''`; prefer `getLocaleNameWithLookup()` unless you've already loaded the data.

### Detecting the user's preferred locale

```typescript
// Browser: navigator.languages → fallback to navigator.language
const locale = LangsysApp.detectPreferredLocale();
// Returns 'en-us', 'fr', etc. (lowercase), or false only when nothing can be detected at all

// SSR (server route / middleware): parses Accept-Language
const locale = LangsysApp.detectPreferredLocale(event.node.req.headers['accept-language']);

// Matched against your app's supported locales
const supportedLocales = (await LangsysApp.getLocalesFlat()).map((l) => l.code);
const locale = LangsysApp.detectPreferredLocale(acceptLanguage, supportedLocales);
```

The matcher tries exact match first (e.g. `en-us`), then language-only (`en` matches `en-gb`), and is script-aware via CLDR likely-subtags (base SDK 0.3.0+): `zh-TW` matches `zh-Hant` and never falls back to `zh-Hans`. Matching is casing-insensitive on input, and results are always returned in the canonical lowercase form.

**On no match, it does _not_ return `false`.** `false` is returned in exactly one case: no user preference could be detected at all (empty `Accept-Language`, no `navigator.languages`). When you pass `supportedLocales` and none of the user's preferences match, it falls back to **the user's own top preference**, canonicalized — an unsupported locale. So this is a trap:

```typescript
// WRONG — the || branch only fires when nothing was detected, never on a no-match,
// so an unsupported locale propagates silently.
const locale = LangsysApp.detectPreferredLocale(header, supported) || 'en-us';
```

Guard the result against your own list instead:

```typescript
import { canonicalizeLocale } from 'langsys-js-vue';

// Canonicalize BOTH sides. `detected` comes back lowercase, so testing it against a
// list holding `'en-US'` never matches and every user silently gets the fallback.
const supported = supportedLocales.map(canonicalizeLocale);
const detected = LangsysApp.detectPreferredLocale(header, supported);
const locale = detected && supported.includes(detected) ? detected : 'en-us';
```

Without a `supportedLocales` list, it returns the user's first preference, or `false` when none can be detected.

### Waiting for translations to load

When changing locale mid-session, you may want to re-run dependent code after the new translations arrive:

```typescript
watch(locale, () => {
    LangsysApp.translationsLoadingPromise.then(() => {
        // re-render content / regenerate UI here
    });
});
```

## License

MIT © Langsys
